// SIGN-CORRECT-1 A2 (LOCKED 2026-12-10) — pause signing while the sender corrects.
import { describe, expect, it, vi } from 'vitest';

import {
  CORRECTION_FINISHED_EVENT,
  CORRECTION_PAUSE_ENDED_EVENT,
  CORRECTION_STARTED_EVENT,
  CorrectionNotAllowedError,
  CorrectionPauseEndedError,
  CorrectionPausedByOtherError,
  EXPIRY_EXTENDED_AFTER_CORRECTION_EVENT,
  adminEndPause,
  cancelPause,
  endTimedOutPause,
  heartbeatPause,
  releaseOnSave,
  startPause,
} from '../lib/correction-pause.js';
import { EsignRepository } from '../lib/esign.repository.js';
import { EnvelopeCorrectionInProgressError } from '../lib/domain/errors.js';

const T = '11111111-1111-1111-1111-111111111111';
const E = '22222222-2222-2222-2222-222222222222';
const ME = '33333333-3333-3333-3333-333333333333';
const OTHER = '44444444-4444-4444-4444-444444444444';
const NOW = new Date('2026-12-10T15:00:00.000Z');
const min = (n: number) => new Date(NOW.getTime() + n * 60_000);
const hours = (n: number) => new Date(NOW.getTime() + n * 3_600_000);

type Pause = { envelope_id: string; tenant_id: string; paused_by: string; paused_at: Date; expires_at: Date };

// An in-memory transaction over the pause table and the envelope row.
function world(opts: { status?: string; mode?: string; pause?: Pause | null; expires_at?: Date | null } = {}) {
  let pause: Pause | null = opts.pause ?? null;
  let expires: Date | null = opts.expires_at === undefined ? hours(48) : opts.expires_at;
  const events: Array<{ event_type: string; payload?: unknown; actor_ref?: string }> = [];
  const locks: string[] = [];
  const match = (where: Record<string, unknown>) => {
    if (pause === null) return false;
    if (where['paused_by'] !== undefined && where['paused_by'] !== pause.paused_by) return false;
    const exp = where['expires_at'] as { gt?: Date; lte?: Date } | undefined;
    if (exp?.gt !== undefined && !(pause.expires_at.getTime() > exp.gt.getTime())) return false;
    if (exp?.lte !== undefined && !(pause.expires_at.getTime() <= exp.lte.getTime())) return false;
    return true;
  };
  const tx = {
    signatureEnvelope: {
      findFirst: vi.fn(async () => ({ envelope_mode: opts.mode ?? 'SEND', expires_at: expires })),
      update: vi.fn(async ({ data }: { data: { expires_at: Date } }) => {
        expires = data.expires_at;
      }),
    },
    signEnvelopeCorrectionPause: {
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => (match(where) ? pause : null)),
      create: vi.fn(async ({ data }: { data: Pause }) => {
        pause = data;
      }),
      update: vi.fn(async ({ data }: { data: { expires_at: Date } }) => {
        if (pause !== null) pause = { ...pause, expires_at: data.expires_at };
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: { expires_at: Date } }) => {
        if (!match(where)) return { count: 0 };
        pause = { ...(pause as Pause), expires_at: data.expires_at };
        return { count: 1 };
      }),
      deleteMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        if (!match(where)) return { count: 0 };
        pause = null;
        return { count: 1 };
      }),
    },
  };
  const deps = {
    lockEnvelope: vi.fn(async () => {
      locks.push('lock');
      return opts.status ?? 'IN_PROGRESS';
    }),
    appendEvent: vi.fn(async (_tx: unknown, e: { event_type: string; payload?: unknown; actor_ref?: string }) => {
      events.push(e);
      return 'h';
    }),
  };
  return { tx, deps, events, locks, pause: () => pause, expires: () => expires };
}

const mine = (exp = min(10)): Pause => ({ envelope_id: E, tenant_id: T, paused_by: ME, paused_at: min(-5), expires_at: exp });
const theirs = (exp = min(10)): Pause => ({ ...mine(exp), paused_by: OTHER });

describe('start (D-1: the editor opens)', () => {
  it('pauses an open envelope under the envelope lock for 15 minutes and records it', async () => {
    const w = world();
    const p = await startPause(w.tx, w.deps, { tenant_id: T, envelope_id: E, actor_ref: ME, now: NOW });
    expect(w.locks).toEqual(['lock']);
    expect(p.expires_at).toEqual(min(15));
    expect(w.pause()).toMatchObject({ paused_by: ME, expires_at: min(15) });
    expect(w.events.map((e) => e.event_type)).toEqual([CORRECTION_STARTED_EVENT]);
  });

  it('renews the caller’s own pause without a second event', async () => {
    const w = world({ pause: mine(min(2)) });
    await startPause(w.tx, w.deps, { tenant_id: T, envelope_id: E, actor_ref: ME, now: NOW });
    expect(w.pause()?.expires_at).toEqual(min(15));
    expect(w.events).toHaveLength(0);
  });

  it('D-3 — refuses while someone else holds a live pause; a stale one is replaced', async () => {
    const held = world({ pause: theirs() });
    await expect(startPause(held.tx, held.deps, { tenant_id: T, envelope_id: E, actor_ref: ME, now: NOW })).rejects.toBeInstanceOf(CorrectionPausedByOtherError);
    const stale = world({ pause: theirs(min(-1)) });
    await startPause(stale.tx, stale.deps, { tenant_id: T, envelope_id: E, actor_ref: ME, now: NOW });
    expect(stale.pause()?.paused_by).toBe(ME);
  });

  it('refuses a finished, draft or self-sign envelope', async () => {
    for (const o of [{ status: 'COMPLETED' }, { status: 'DRAFT' }, { status: 'SENT', mode: 'SELF' }]) {
      const w = world(o);
      await expect(startPause(w.tx, w.deps, { tenant_id: T, envelope_id: E, actor_ref: ME, now: NOW })).rejects.toBeInstanceOf(CorrectionNotAllowedError);
    }
  });
});

describe('heartbeat, cancel and admin end', () => {
  it('a heartbeat keeps the caller’s live pause alive; no event, no envelope write', async () => {
    const w = world({ pause: mine(min(1)) });
    expect(await heartbeatPause(w.tx, { tenant_id: T, envelope_id: E, actor_ref: ME, now: NOW })).toEqual(min(15));
    expect(w.events).toHaveLength(0);
    expect(w.tx.signatureEnvelope.update).not.toHaveBeenCalled();
  });

  it('a heartbeat after the pause ended (timed out, or not the caller’s) is refused', async () => {
    for (const p of [mine(min(-1)), theirs(), null]) {
      const w = world({ pause: p });
      await expect(heartbeatPause(w.tx, { tenant_id: T, envelope_id: E, actor_ref: ME, now: NOW })).rejects.toBeInstanceOf(CorrectionPauseEndedError);
    }
  });

  it('cancel ends the caller’s pause and records it; nothing else changes', async () => {
    const w = world({ pause: mine() });
    await cancelPause(w.tx, w.deps, { tenant_id: T, envelope_id: E, actor_ref: ME, now: NOW });
    expect(w.pause()).toBeNull();
    expect(w.events.map((e) => e.event_type)).toEqual(['CORRECTION_CANCELLED']);
    expect(w.expires()).toEqual(hours(48));
  });

  it('an admin ends anyone’s pause, recorded with the reason', async () => {
    const w = world({ pause: theirs() });
    expect(await adminEndPause(w.tx, w.deps, { tenant_id: T, envelope_id: E, actor_ref: ME, now: NOW })).toBe(true);
    expect(w.pause()).toBeNull();
    expect(w.events[0]).toMatchObject({ event_type: CORRECTION_PAUSE_ENDED_EVENT, payload: { reason: 'admin', paused_by: OTHER } });
  });
});

describe('Save (release) and D-4 expiry', () => {
  it('another sender’s live pause refuses the save', async () => {
    const w = world({ pause: theirs() });
    await expect(releaseOnSave(w.tx, w.deps, { tenant_id: T, envelope_id: E, actor_ref: ME, now: NOW })).rejects.toBeInstanceOf(CorrectionPausedByOtherError);
  });

  it('ends the caller’s pause; an end date more than 24 hours away is unchanged', async () => {
    const w = world({ pause: mine(), expires_at: hours(72) });
    await releaseOnSave(w.tx, w.deps, { tenant_id: T, envelope_id: E, actor_ref: ME, now: NOW });
    expect(w.pause()).toBeNull();
    expect(w.expires()).toEqual(hours(72));
    expect(w.events.map((e) => e.event_type)).toEqual([CORRECTION_FINISHED_EVENT]);
  });

  it('an end date 2 hours away, or already passed during the pause, moves to 24 hours after the save', async () => {
    for (const end of [hours(2), min(-5)]) {
      const w = world({ pause: mine(), expires_at: end });
      await releaseOnSave(w.tx, w.deps, { tenant_id: T, envelope_id: E, actor_ref: ME, now: NOW });
      expect(w.expires()).toEqual(hours(24));
      expect(w.events.at(-1)).toMatchObject({ event_type: EXPIRY_EXTENDED_AFTER_CORRECTION_EVENT, payload: { from: end.toISOString(), to: hours(24).toISOString() } });
    }
  });

  it('a save without a pause (an older app) still works and applies D-4', async () => {
    const w = world({ pause: null, expires_at: hours(1) });
    await releaseOnSave(w.tx, w.deps, { tenant_id: T, envelope_id: E, actor_ref: ME, now: NOW });
    expect(w.expires()).toEqual(hours(24));
    expect(w.events.map((e) => e.event_type)).toEqual([EXPIRY_EXTENDED_AFTER_CORRECTION_EVENT]);
  });
});

describe('timed-out pauses', () => {
  it('end under the envelope lock and are recorded "timed out"; a renewed one is left alone', async () => {
    const stale = world({ pause: mine(min(-1)) });
    expect(await endTimedOutPause(stale.tx, stale.deps, { envelope_id: E, tenant_id: T }, NOW)).toBe(true);
    expect(stale.locks).toEqual(['lock']);
    expect(stale.events[0]).toMatchObject({ event_type: CORRECTION_PAUSE_ENDED_EVENT, payload: { reason: 'timed_out' } });
    const renewed = world({ pause: mine(min(10)) });
    expect(await endTimedOutPause(renewed.tx, renewed.deps, { envelope_id: E, tenant_id: T }, NOW)).toBe(false);
    expect(renewed.pause()).not.toBeNull();
  });
});

describe('signer actions while paused (EsignRepository.assertNotPaused)', () => {
  it('refuses while a live pause exists; a pause past its end is no pause', async () => {
    const repo = new EsignRepository({} as never);
    const live = { $queryRaw: vi.fn(async () => [{ expires_at: min(10) }]) };
    await expect(repo.assertNotPaused(live as never, T, E, NOW)).rejects.toBeInstanceOf(EnvelopeCorrectionInProgressError);
    const none = { $queryRaw: vi.fn(async () => []) };
    await expect(repo.assertNotPaused(none as never, T, E, NOW)).resolves.toBeUndefined();
  });

  it('lockSignableEnvelope (every fill / sign / complete / disclosure) checks the pause after the lock', async () => {
    const repo = new EsignRepository({} as never);
    const calls: string[] = [];
    const tx = {
      $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
        const sql = strings.join('?');
        if (sql.includes('FOR UPDATE')) {
          calls.push('lock');
          return [{ status: 'IN_PROGRESS' }];
        }
        calls.push('pause');
        return [{ expires_at: min(10) }];
      }),
    };
    await expect(repo.lockSignableEnvelope(tx as never, T, E)).rejects.toBeInstanceOf(EnvelopeCorrectionInProgressError);
    expect(calls).toEqual(['lock', 'pause']);
  });
});

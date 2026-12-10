// SIGN-CORRECT-1 A2 (LOCKED 2026-12-10) — the signer's answer while paused, and the expiry sweep.
import { describe, expect, it, vi } from 'vitest';
import { EnvelopeCorrectionInProgressError, EsignService } from '@aramo/sign';
import { CORRECTION_IN_PROGRESS_COPY } from '@aramo/sign-client';

import { toHttp } from '../app/esign-http.controller.js';

describe('signer answer while the sender corrects', () => {
  it('423 with reason correction_in_progress, the shared message and when to retry', () => {
    const until = new Date('2026-12-10T15:15:00.000Z');
    const e = toHttp(new EnvelopeCorrectionInProgressError('e1', until), 'r1');
    expect(e.statusCode).toBe(423);
    expect(e.message).toBe(CORRECTION_IN_PROGRESS_COPY);
    expect(e.context.details).toMatchObject({ reason: 'correction_in_progress', retry_after: until.toISOString() });
  });
});

describe('expiry sweep (D-4)', () => {
  const NOW = new Date('2026-12-10T15:00:00.000Z');
  function svcWith(env: { expires_at: Date | null; sent_at: Date | null }, paused: boolean) {
    const transitions: string[] = [];
    const tx = {
      signatureEnvelope: { findFirst: vi.fn(async () => env) },
      signEnvelopeCorrectionPause: { findFirst: vi.fn(async () => (paused ? { envelope_id: 'e' } : null)) },
    };
    const prisma = {
      $transaction: async (fn: (t: unknown) => unknown) => fn(tx),
      signatureEnvelope: { findMany: vi.fn(async () => [{ id: 'e', tenant_id: 't' }]) },
    };
    const svc = Object.create(EsignService.prototype) as EsignService;
    Object.assign(svc, {
      prisma,
      repo: {
        lockEnvelope: vi.fn(async () => 'IN_PROGRESS'),
        transitionEnvelopeIn: vi.fn(async (_tx: unknown, i: { envelope_id: string }) => {
          transitions.push(i.envelope_id);
        }),
      },
    });
    return { svc, transitions };
  }

  it('expires a due envelope that is not paused', async () => {
    const s = svcWith({ expires_at: new Date(NOW.getTime() - 60_000), sent_at: new Date('2026-11-10T00:00:00Z') }, false);
    expect(await s.svc.expireDueEnvelopes(NOW)).toEqual([{ tenant_id: 't', envelope_id: 'e' }]);
    expect(s.transitions).toEqual(['e']);
  });

  it('skips a paused envelope (expiry waits for the pause to end)', async () => {
    const s = svcWith({ expires_at: new Date(NOW.getTime() - 60_000), sent_at: new Date('2026-11-10T00:00:00Z') }, true);
    expect(await s.svc.expireDueEnvelopes(NOW)).toEqual([]);
    expect(s.transitions).toEqual([]);
  });

  it('skips an envelope a Save extended after the sweep read it (re-checked under the lock)', async () => {
    const s = svcWith({ expires_at: new Date(NOW.getTime() + 24 * 3_600_000), sent_at: new Date('2026-11-10T00:00:00Z') }, false);
    expect(await s.svc.expireDueEnvelopes(NOW)).toEqual([]);
  });
});

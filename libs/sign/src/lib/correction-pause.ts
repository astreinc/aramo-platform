// SIGN-CORRECT-1 A2 (LOCKED 2026-12-10) — pause signing while the sender corrects.
//
//   start      the correction editor opens: under the envelope row lock (so it serializes with
//              every signer action) the envelope must be open for signing and not self-sign; a
//              live pause held by someone else is refused (D-3); the caller's own pause is renewed.
//   heartbeat  the open editor keeps its own live pause alive (no ledger event, and no envelope
//              row update, so the revision the editor will send with Save does not move).
//   cancel     the editor leaves without saving: the caller's pause ends.
//   adminEnd   a Sign Admin / Owner ends anyone's pause (D-3).
//   release    Save: the correction transaction ends the pause and applies D-4 (expiry +24 h).
//   sweep      the expiry worker ends pauses whose editor went away (one locked step each) and
//              records the timeout.
//
// A pause row past its expires_at is no pause (EsignRepository.assertNotPaused). Ledger events:
// CORRECTION_STARTED, CORRECTION_CANCELLED, CORRECTION_PAUSE_ENDED (admin or timed out),
// CORRECTION_FINISHED, EXPIRY_EXTENDED_AFTER_CORRECTION.
import { correctionPauseEnd, expiryAfterCorrection } from '@aramo/sign-client';

export const CORRECTION_STARTED_EVENT = 'CORRECTION_STARTED';
export const CORRECTION_CANCELLED_EVENT = 'CORRECTION_CANCELLED';
export const CORRECTION_PAUSE_ENDED_EVENT = 'CORRECTION_PAUSE_ENDED';
export const CORRECTION_FINISHED_EVENT = 'CORRECTION_FINISHED';
export const EXPIRY_EXTENDED_AFTER_CORRECTION_EVENT = 'EXPIRY_EXTENDED_AFTER_CORRECTION';

/** A live pause held by someone else (D-3). */
export class CorrectionPausedByOtherError extends Error {
  constructor(public readonly pausedBy: string, public readonly until: Date) {
    super('Another sender is correcting this envelope');
    this.name = 'CorrectionPausedByOtherError';
  }
}

/** Heartbeat / cancel on a pause that is no longer the caller's (timed out or ended). */
export class CorrectionPauseEndedError extends Error {
  constructor() {
    super('The correction pause has ended');
    this.name = 'CorrectionPauseEndedError';
  }
}

/** The envelope cannot be corrected now (not open for signing, or a self-sign envelope). */
export class CorrectionNotAllowedError extends Error {
  constructor(public readonly status: string) {
    super(`An envelope in status ${status} cannot be corrected`);
    this.name = 'CorrectionNotAllowedError';
  }
}

export interface PauseView {
  readonly paused_by: string;
  readonly paused_at: Date;
  readonly expires_at: Date;
}

// The Prisma transaction client (structural).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tx = any;

export interface PauseDeps {
  lockEnvelope(tx: Tx, tenant_id: string, envelope_id: string): Promise<string>;
  appendEvent(tx: Tx, e: { tenant_id: string; envelope_id: string; event_type: string; actor_type: string; actor_ref?: string; payload?: unknown }): Promise<string>;
}

async function livePause(tx: Tx, tenant_id: string, envelope_id: string, now: Date): Promise<PauseView | null> {
  const row = await tx.signEnvelopeCorrectionPause.findFirst({ where: { envelope_id, tenant_id } });
  return row !== null && row.expires_at.getTime() > now.getTime() ? row : null;
}

export async function startPause(tx: Tx, deps: PauseDeps, input: { tenant_id: string; envelope_id: string; actor_ref: string; now: Date }): Promise<PauseView> {
  const { tenant_id, envelope_id, actor_ref, now } = input;
  const status = await deps.lockEnvelope(tx, tenant_id, envelope_id);
  const env = await tx.signatureEnvelope.findFirst({ where: { id: envelope_id, tenant_id }, select: { envelope_mode: true } });
  if ((status !== 'SENT' && status !== 'IN_PROGRESS') || env === null || env.envelope_mode === 'SELF') throw new CorrectionNotAllowedError(status);
  const live = await livePause(tx, tenant_id, envelope_id, now);
  if (live !== null && live.paused_by !== actor_ref) throw new CorrectionPausedByOtherError(live.paused_by, live.expires_at);
  const expires_at = correctionPauseEnd(now);
  if (live !== null) {
    await tx.signEnvelopeCorrectionPause.update({ where: { envelope_id }, data: { expires_at } });
    return { paused_by: actor_ref, paused_at: live.paused_at, expires_at };
  }
  // A stale row (its editor went away) is replaced.
  await tx.signEnvelopeCorrectionPause.deleteMany({ where: { envelope_id } });
  await tx.signEnvelopeCorrectionPause.create({ data: { envelope_id, tenant_id, paused_by: actor_ref, paused_at: now, expires_at } });
  await deps.appendEvent(tx, { tenant_id, envelope_id, event_type: CORRECTION_STARTED_EVENT, actor_type: 'SERVICE', actor_ref, payload: { until: expires_at.toISOString() } });
  return { paused_by: actor_ref, paused_at: now, expires_at };
}

/** Keeps the caller's own live pause alive. No ledger event and no envelope row write. */
export async function heartbeatPause(tx: Tx, input: { tenant_id: string; envelope_id: string; actor_ref: string; now: Date }): Promise<Date> {
  const expires_at = correctionPauseEnd(input.now);
  const n = await tx.signEnvelopeCorrectionPause.updateMany({
    where: { envelope_id: input.envelope_id, tenant_id: input.tenant_id, paused_by: input.actor_ref, expires_at: { gt: input.now } },
    data: { expires_at },
  });
  if (n.count === 0) throw new CorrectionPauseEndedError();
  return expires_at;
}

/** The caller leaves the editor without saving. Ending an already-ended pause is not an error. */
export async function cancelPause(tx: Tx, deps: PauseDeps, input: { tenant_id: string; envelope_id: string; actor_ref: string; now: Date }): Promise<void> {
  await deps.lockEnvelope(tx, input.tenant_id, input.envelope_id);
  const n = await tx.signEnvelopeCorrectionPause.deleteMany({ where: { envelope_id: input.envelope_id, tenant_id: input.tenant_id, paused_by: input.actor_ref } });
  if (n.count > 0) {
    await deps.appendEvent(tx, { tenant_id: input.tenant_id, envelope_id: input.envelope_id, event_type: CORRECTION_CANCELLED_EVENT, actor_type: 'SERVICE', actor_ref: input.actor_ref });
  }
}

/** D-3 — a Sign Admin / Owner ends anyone's pause (the caller checks the scope). */
export async function adminEndPause(tx: Tx, deps: PauseDeps, input: { tenant_id: string; envelope_id: string; actor_ref: string; now: Date }): Promise<boolean> {
  await deps.lockEnvelope(tx, input.tenant_id, input.envelope_id);
  const row = await tx.signEnvelopeCorrectionPause.findFirst({ where: { envelope_id: input.envelope_id, tenant_id: input.tenant_id } });
  if (row === null) return false;
  await tx.signEnvelopeCorrectionPause.deleteMany({ where: { envelope_id: input.envelope_id } });
  await deps.appendEvent(tx, {
    tenant_id: input.tenant_id, envelope_id: input.envelope_id, event_type: CORRECTION_PAUSE_ENDED_EVENT, actor_type: 'SERVICE', actor_ref: input.actor_ref,
    payload: { reason: 'admin', paused_by: row.paused_by },
  });
  return true;
}

/**
 * Inside the Save transaction (envelope row already locked): a live pause held by someone else
 * refuses the save; the caller's own pause (or none: an older app without a pause) ends, and D-4
 * moves an end date that is less than 24 hours away, or already passed, to 24 hours after now.
 */
export async function releaseOnSave(tx: Tx, deps: PauseDeps, input: { tenant_id: string; envelope_id: string; actor_ref: string; now: Date }): Promise<void> {
  const { tenant_id, envelope_id, actor_ref, now } = input;
  const live = await livePause(tx, tenant_id, envelope_id, now);
  if (live !== null && live.paused_by !== actor_ref) throw new CorrectionPausedByOtherError(live.paused_by, live.expires_at);
  const n = await tx.signEnvelopeCorrectionPause.deleteMany({ where: { envelope_id } });
  if (n.count > 0) await deps.appendEvent(tx, { tenant_id, envelope_id, event_type: CORRECTION_FINISHED_EVENT, actor_type: 'SERVICE', actor_ref });
  const env = await tx.signatureEnvelope.findFirst({ where: { id: envelope_id, tenant_id }, select: { expires_at: true } });
  const current: Date | null = env?.expires_at ?? null;
  const next = expiryAfterCorrection(current, now);
  if (current !== null && next !== null && next.getTime() !== current.getTime()) {
    await tx.signatureEnvelope.update({ where: { id: envelope_id }, data: { expires_at: next } });
    await deps.appendEvent(tx, {
      tenant_id, envelope_id, event_type: EXPIRY_EXTENDED_AFTER_CORRECTION_EVENT, actor_type: 'SERVICE', actor_ref,
      payload: { from: current.toISOString(), to: next.toISOString() },
    });
  }
}

/** The expiry worker: the pauses whose editor went away (expired rows), oldest first. */
export async function stalePauses(tx: Tx, now: Date, limit = 100): Promise<Array<{ envelope_id: string; tenant_id: string }>> {
  return tx.signEnvelopeCorrectionPause.findMany({ where: { expires_at: { lte: now } }, select: { envelope_id: true, tenant_id: true }, orderBy: { expires_at: 'asc' }, take: limit });
}

/**
 * Ends one timed-out pause under the envelope row lock (the ledger is hash-chained per envelope,
 * so every writer holds that lock). A pause renewed meanwhile is left alone.
 */
export async function endTimedOutPause(tx: Tx, deps: PauseDeps, p: { envelope_id: string; tenant_id: string }, now: Date): Promise<boolean> {
  await deps.lockEnvelope(tx, p.tenant_id, p.envelope_id);
  const row = await tx.signEnvelopeCorrectionPause.findFirst({ where: { envelope_id: p.envelope_id, tenant_id: p.tenant_id, expires_at: { lte: now } } });
  if (row === null) return false;
  await tx.signEnvelopeCorrectionPause.deleteMany({ where: { envelope_id: p.envelope_id } });
  await deps.appendEvent(tx, { tenant_id: p.tenant_id, envelope_id: p.envelope_id, event_type: CORRECTION_PAUSE_ENDED_EVENT, actor_type: 'SYSTEM', payload: { reason: 'timed_out', paused_by: row.paused_by } });
  return true;
}

/** The live pause of an envelope, for the sender detail (`correction`), or null. */
export async function pauseOf(tx: Tx, tenant_id: string, envelope_id: string, now: Date): Promise<PauseView | null> {
  return livePause(tx, tenant_id, envelope_id, now);
}

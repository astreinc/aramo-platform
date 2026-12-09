// SIGN-CORRECT-1 A2 (LOCKED 2026-12-10) — the shared pause rules. Runs under vitest and mobile
// Jest (globals only).
import { CORRECTION_HEARTBEAT_SECONDS, CORRECTION_IN_PROGRESS_COPY, CORRECTION_PAUSE_MINUTES, correctionPauseEnd, correctionPausedByOtherCopy, expiryAfterCorrection, refusalMessage } from '../index.js';

describe('correction pause rules', () => {
  const now = new Date('2026-12-10T15:00:00.000Z');
  const h = (n: number) => new Date(now.getTime() + n * 3_600_000);

  it('D-2 — a pause lasts 15 minutes after the last heartbeat (every 60 s)', () => {
    expect(CORRECTION_PAUSE_MINUTES).toBe(15);
    expect(CORRECTION_HEARTBEAT_SECONDS).toBe(60);
    expect(correctionPauseEnd(now)).toEqual(new Date('2026-12-10T15:15:00.000Z'));
  });

  it('D-4 — a saved correction leaves at least 24 hours; a later end is never moved', () => {
    expect(expiryAfterCorrection(h(2), now)).toEqual(h(24));
    expect(expiryAfterCorrection(h(-0.1), now)).toEqual(h(24));
    expect(expiryAfterCorrection(h(72), now)).toEqual(h(72));
    expect(expiryAfterCorrection(null, now)).toBeNull();
  });

  it('signers and second editors get one wording on web and app', () => {
    expect(refusalMessage({ code: 'ENVELOPE_ILLEGAL_TRANSITION', reason: 'correction_in_progress' })).toBe(CORRECTION_IN_PROGRESS_COPY);
    expect(refusalMessage({ code: 'ENVELOPE_ILLEGAL_TRANSITION', reason: 'correction_paused_by_other', details: { paused_by_name: 'Priya Nair' } })).toBe('Priya Nair is correcting this envelope. Try again when they finish.');
    expect(correctionPausedByOtherCopy(null)).toBe('Someone else is correcting this envelope. Try again when they finish.');
  });
});

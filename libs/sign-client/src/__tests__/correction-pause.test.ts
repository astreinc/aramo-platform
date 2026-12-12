// SIGN-CORRECT-1 A2 (LOCKED 2026-12-10) — the shared pause rules. Runs under vitest and mobile
// Jest (globals only).
import { CORRECTION_ENDED_COPY, END_CORRECTION_COPY, mayEndCorrection, CORRECTION_HEARTBEAT_SECONDS, CORRECTION_IDLE_WARNING_COPY, CORRECTION_IDLE_WARNING_MINUTES, CORRECTION_IN_PROGRESS_COPY, CORRECTION_KEEP_COPY, correctionHeartbeatDue, correctionIdleWarningDue, CORRECTION_PAUSE_MINUTES, correctionPauseEnd, correctionPausedByOtherCopy, expiryAfterCorrection, refusalMessage } from '../index.js';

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

// SIGN-CORRECT-1 A3 (LOCKED eeefb38c) — activity holds the pause; a warning at 13 idle minutes.
describe('A3 — an idle editor stops holding the pause', () => {
  const MIN = 60_000;

  it('a heartbeat is due only after activity since the last one', () => {
    expect(correctionHeartbeatDue(1_000, 500)).toBe(true);
    expect(correctionHeartbeatDue(500, 1_000)).toBe(false);
    expect(correctionHeartbeatDue(1_000, 1_000)).toBe(false);
  });

  it('the warning shows after 13 idle minutes, not before', () => {
    expect(CORRECTION_IDLE_WARNING_MINUTES).toBe(13);
    expect(correctionIdleWarningDue(0, 12 * MIN + 59_999)).toBe(false);
    expect(correctionIdleWarningDue(0, 13 * MIN)).toBe(true);
    expect(CORRECTION_IDLE_WARNING_COPY).toBe('Signing resumes in about 2 minutes unless you keep correcting.');
    expect(CORRECTION_KEEP_COPY).toBe('Keep correcting');
  });

  it('idle until the pause ends: the warning is due before the 15-minute end', () => {
    expect(CORRECTION_IDLE_WARNING_MINUTES).toBeLessThan(CORRECTION_PAUSE_MINUTES);
  });
});

// UAT 2026-12-12 — the app had no "End correction": web and app now read this one rule.
describe('who may end a correction (D-3, web + app)', () => {
  const pause = { paused_by_name: 'Deepika', until: '2026-12-12T00:15:00Z' };

  it('a Sign admin / owner may end a live pause', () => {
    expect(mayEndCorrection(pause, true)).toBe(true);
  });

  it('a sender without manage_all may not; nothing to end without a pause', () => {
    expect(mayEndCorrection(pause, false)).toBe(false);
    expect(mayEndCorrection(pause, undefined)).toBe(false);
    expect(mayEndCorrection(null, true)).toBe(false);
    expect(mayEndCorrection(undefined, true)).toBe(false);
  });

  it('one wording on web and app', () => {
    expect(END_CORRECTION_COPY).toBe('End correction');
    expect(CORRECTION_ENDED_COPY).toBe('Correction ended. Signing can continue.');
  });
});

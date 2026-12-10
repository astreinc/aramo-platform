// Client Rule Consolidation C2-5 — runs under vitest and mobile Jest (globals only).
// Audit row 1: the terminal / open envelope status sets (ES-1).
import { ENVELOPE_TRANSITIONS, SIGNABLE_ENVELOPE_STATUSES, TERMINAL_ENVELOPE_STATUSES, isTerminalEnvelopeStatus, predecessorsOf, isExpiringSoon, expiresInLabel, EXPIRING_SOON_DAYS } from '../index.js';

describe('envelope status sets', () => {
  it.each([
    ['DRAFT', false],
    ['SENT', false],
    ['IN_PROGRESS', false],
    ['COMPLETED', true],
    ['DECLINED', true],
    ['VOIDED', true],
    ['EXPIRED', true],
    ['UNKNOWN', false],
  ])('isTerminalEnvelopeStatus(%s) = %s', (status, expected) => {
    expect(isTerminalEnvelopeStatus(status)).toBe(expected);
  });

  it('a terminal status has no outgoing transition; every other one has', () => {
    for (const [from, next] of Object.entries(ENVELOPE_TRANSITIONS)) {
      expect(next.length === 0).toBe(TERMINAL_ENVELOPE_STATUSES.includes(from));
    }
  });

  it('the signable statuses are SENT and IN_PROGRESS', () => {
    expect([...SIGNABLE_ENVELOPE_STATUSES]).toEqual(['SENT', 'IN_PROGRESS']);
  });

  it.each([
    ['SENT', ['DRAFT']],
    ['IN_PROGRESS', ['SENT']],
    ['COMPLETED', ['IN_PROGRESS']],
    ['VOIDED', ['DRAFT', 'SENT', 'IN_PROGRESS']],
    ['EXPIRED', ['SENT', 'IN_PROGRESS']],
    ['DRAFT', []],
  ])('predecessorsOf(%s)', (to, expected) => {
    expect(predecessorsOf(to)).toEqual(expected);
  });
});

// UAT 2026-12-09 — "Expiring soon" is the envelope's own expiry, never a lapsed signing link.
describe('Expiring soon', () => {
  const now = new Date(2026, 11, 9, 18, 0); // Dec 9, 6 pm local
  it('lists an envelope from now up to 3 days ahead; never one already past', () => {
    expect(EXPIRING_SOON_DAYS).toBe(3);
    expect(isExpiringSoon(new Date(2026, 11, 11, 23, 0), now)).toBe(true);
    expect(isExpiringSoon(new Date(2026, 11, 12, 19, 0), now)).toBe(false);
    // The UAT case: link lapsed Nov 18 (sent Nov 11) — that date is past, so it is not "today".
    expect(isExpiringSoon(new Date(2026, 10, 18, 23, 0), now)).toBe(false);
  });
  it('labels by calendar day: today, tomorrow, N days left', () => {
    expect(expiresInLabel(new Date(2026, 11, 9, 23, 0), now)).toBe('today');
    expect(expiresInLabel(new Date(2026, 11, 10, 1, 0), now)).toBe('tomorrow');
    expect(expiresInLabel(new Date(2026, 11, 11, 23, 0), now)).toBe('2 days left');
  });
});

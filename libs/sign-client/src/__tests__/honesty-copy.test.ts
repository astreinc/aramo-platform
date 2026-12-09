// P0-HONESTY-1 (LOCKED 2026-12-10) — the one true wording (web + app). Runs under vitest and
// mobile Jest (globals only).
import { AUDIT_COPY, NOTIFICATIONS_EMAIL_COPY, PRIVACY_REPLY_COPY, PRIVACY_STATUS_COPY, PUSH_UNAVAILABLE_COPY, recipientVerificationCopy } from '../index.js';

describe('P0-HONESTY-1 copy', () => {
  it('H-1 names the server link validity and every per-recipient check that ships', () => {
    const c = recipientVerificationCopy(7);
    expect(c.link).toBe('Every recipient gets a secure link that stays valid for 7 days.');
    for (const x of ['access code', 'code sent to their email', 'code sent by text', 'ID check']) expect(c.options).toContain(x);
  });
  it('no copy promises a proposal or something unsaved', () => {
    for (const s of [recipientVerificationCopy(7).link, recipientVerificationCopy(7).options, NOTIFICATIONS_EMAIL_COPY, PUSH_UNAVAILABLE_COPY, AUDIT_COPY.activity, AUDIT_COPY.org, PRIVACY_REPLY_COPY, PRIVACY_STATUS_COPY]) {
      expect(s).not.toMatch(/proposal|coming soon|nothing here is saved|can’t be changed yet/i);
    }
  });
  it('H-6 says who replies and from where', () => {
    expect(PRIVACY_REPLY_COPY).toBe('The Aramo privacy team replies by email from privacy@aramo.ai.');
  });
});

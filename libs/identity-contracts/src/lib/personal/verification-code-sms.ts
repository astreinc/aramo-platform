// SIGNUP-SMS-ORG-1 (LOCKED c7ec0497) R-4 + Amendment A1-2 (LOCKED 67b9c83b) — the ONE text of an Aramo
// account verification code, used by both senders: org-service (the signup code) and Aramo Sign (the
// sender's own send-time phone step). It is the 10DLC campaign's messageSample1, word for word (AC-6).
// Moved here from @aramo/sign-client so neither service imports the other's library. Signer code texts
// and invitation / reminder texts are NOT this text: they belong to the second campaign (A1-2).

/** The account verification code text. `{code}` and `{ttl}` are filled by verificationCodeSmsText. */
export const VERIFICATION_CODE_SMS_TEXT = 'Your Aramo verification code is {code}. It expires in {ttl} minutes. Do not share it.';

export function verificationCodeSmsText(code: string, ttl_minutes: number): string {
  return VERIFICATION_CODE_SMS_TEXT.replace('{code}', code).replace('{ttl}', String(ttl_minutes));
}

import { phoneRegion } from '../util/personal-eligibility.js';

// PHONE-AT-SIGNUP-1 (LOCKED 31706c5d) — the ONE place for the signup phone rule (A1), its
// switch (A8) and the countries Aramo texts (B2). Every new account (the Personal account
// holder, the Business owner) verifies a mobile number by a texted code at signup when SMS
// can reach that number; a number SMS cannot reach is recorded unverified and signup goes on
// (A5). Nobody is sent to operator review for lack of SMS.
//
//   SIGN_SIGNUP_PHONE_VERIFY  exactly `1` = on. Unset (the shipped default) = signup behaves
//                             exactly as before this directive (A8).
//   SIGN_SMS_AWS_COUNTRIES    the ISO countries the AWS sender texts (default `US`; B2). Empty or
//                             malformed = `US`, never "all". `IN` is never served by AWS (India
//                             needs DLT: MSG91), even if listed.

export const SIGNUP_PHONE_VERIFY_ENV = 'SIGN_SIGNUP_PHONE_VERIFY';
export const SMS_AWS_COUNTRIES_ENV = 'SIGN_SMS_AWS_COUNTRIES';
export const DEFAULT_SMS_AWS_COUNTRIES: readonly string[] = ['US'];

/** A8 — the dark switch: on only when exactly `1`. */
export function signupPhoneVerifyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[SIGNUP_PHONE_VERIFY_ENV]?.trim() === '1';
}

/** B2 — the countries the AWS sender texts (upper-case ISO alpha-2; never `IN`; never empty). */
export function smsAwsCountries(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const raw = env[SMS_AWS_COUNTRIES_ENV];
  if (raw === undefined || raw.trim() === '') return DEFAULT_SMS_AWS_COUNTRIES;
  const codes = raw
    .split(',')
    .map((c) => c.trim().toUpperCase())
    .filter((c) => /^[A-Z]{2}$/.test(c) && c !== 'IN');
  return codes.length === 0 ? DEFAULT_SMS_AWS_COUNTRIES : [...new Set(codes)];
}

/**
 * B2 — does the AWS sender text this number? Only when its country (libphonenumber: a
 * Canadian or Caribbean +1 is never `US`) is in the list.
 */
export function awsSmsServes(e164: string, countries: readonly string[]): boolean {
  const region = phoneRegion(e164);
  return region !== null && region !== 'IN' && countries.includes(region);
}

/**
 * A1 — the signup phone step for one number:
 *   'off'        the switch is off: signup behaves as before (A8);
 *   'verify'     SMS can reach the number and it is not verified yet: a code must be checked;
 *   'verified'   a correct code was already checked;
 *   'unverified' SMS cannot reach the number: it is recorded unverified and signup goes on (A5).
 */
export type SignupPhoneStep = 'off' | 'verify' | 'verified' | 'unverified';

export function signupPhoneStep(input: { enabled: boolean; reachable: boolean; verified: boolean }): SignupPhoneStep {
  if (!input.enabled) return 'off';
  if (input.verified) return 'verified';
  return input.reachable ? 'verify' : 'unverified';
}

// ── B1 — the one sender ────────────────────────────────────────────────────────
// Signup (platform-admin) texts through the SAME sender as the send-time phone step and
// signer texts (sign-service), so one country rule, one opt-out list and one set of AWS
// settings apply. platform-admin binds this port to sign-service's internal route.

export const SIGNUP_SMS_SENDER = Symbol('SIGNUP_SMS_SENDER');

/** What the one sender did with a verification code. */
export type SignupSmsOutcome = 'sent' | 'opted_out' | 'unreachable' | 'failed';

export interface SignupSmsSender {
  /** Can a text reach this number now (a configured provider serves its country)? Throws when unknown. */
  reachable(to_e164: string): Promise<boolean>;
  /** Text the verification code (the shared wording). Never throws. */
  sendCode(input: { to_e164: string; code: string; ttl_minutes: number; reference: string }): Promise<SignupSmsOutcome>;
}

/**
 * "+14155550123" → "+1•••••••23". Shown in the console, the ledger and the certificate, and in the signup
 * phone step. Moved from libs/sign (D-7(b) D-5) so Sign and org-service's signup mask with ONE definition.
 */
export function maskPhone(e164: string): string {
  const digits = e164.slice(1);
  if (digits.length < 4) return '+••';
  return `+${digits[0]}${'•'.repeat(digits.length - 3)}${digits.slice(-2)}`;
}

// PHONE-AT-SIGNUP-1 (LOCKED 31706c5d) A6 — the ONE copy of the signup phone wording, shown by
// sign-web (Personal and Business signup) and the app (Personal signup), and the one text of
// an account verification code (the signup code and the sender's own phone-step code; the
// 10DLC campaign sample). The server decides every step; these are only its words.
import { PHONE_STEP_UP_COPY } from './phone-step-up.js';

/** The account verification code text (signup + send-time phone step). The campaign sample. */
export const VERIFICATION_CODE_SMS_TEXT = 'Your Aramo Sign verification code is {code}. It expires in {ttl} minutes. Do not share it.';

export function verificationCodeSmsText(code: string, ttl_minutes: number): string {
  return VERIFICATION_CODE_SMS_TEXT.replace('{code}', code).replace('{ttl}', String(ttl_minutes));
}

export const SIGNUP_PHONE_COPY = {
  stepLabel: 'Verify phone',
  title: 'Verify your phone',
  /** Before the code is sent: the number and what happens next. */
  intro: (masked: string): string => `We’ll text a 6-digit code to ${masked} to confirm it’s your number.`,
  /** The 10DLC opt-in disclosure, next to the button every time (the same words as the send-time step). */
  smsDisclosure: PHONE_STEP_UP_COPY.smsDisclosure,
  sendCode: PHONE_STEP_UP_COPY.sendCode,
  sending: 'Sending a code to your phone…',
  sentTo: (masked: string): string => `We texted a 6-digit code to ${masked}. It expires in 10 minutes.`,
  submit: 'Verify phone',
  sendFailed: 'We couldn’t send a code to your phone',
  tryAgain: 'Try again',
  /** A5 — SMS cannot reach the number: it is recorded and signup goes on. */
  notReachable: 'We can’t text this number yet, so we’ve skipped this step. You can still create your account.',
  /** The Business owner's own number (A3), separate from the organization's billing phone. */
  ownerPhoneLabel: 'Mobile number',
  ownerPhoneHelp: 'Your own mobile number. We’ll text a code to confirm it.',
  ownerPhoneRequired: 'Enter your mobile number.',
  ownerPhoneVerified: (masked: string): string => `Mobile ${masked}, verified`,
  ownerPhoneUnverified: (masked: string): string => `Mobile ${masked}`,
} as const;

/** What a signup account is held for once created (the done step). */
export const SIGNUP_HELD_COPY = {
  review: {
    title: 'We’re reviewing your account',
    note: 'Your account is being reviewed. You can sign in, but sending is paused until the review is done (usually within 1 business day).',
  },
  // P-7 — no longer "temporarily unavailable": the phone code is asked when the account first sends.
  phone_verification_required: {
    title: 'Sending needs a verified phone',
    note: 'To send documents you’ll need to verify your phone. We’ll text you a code when you send.',
  },
} as const;

/** The signup phone refusals (Personal and Business), by stable details.reason. */
export const SIGNUP_PHONE_REFUSAL_COPY: Readonly<Record<string, string>> = {
  phone_not_verified: 'Verify your mobile number to continue.',
  owner_phone_required: SIGNUP_PHONE_COPY.ownerPhoneRequired,
  invalid_phone: 'Enter a valid mobile number.',
  phone_opted_out: 'This number has turned off texts from Aramo. Reply START to the last text from Aramo, then try again.',
  signup_sms_not_sent: 'We couldn’t send the text. Try again in a few minutes.',
  signup_sms_unavailable: 'We couldn’t check your number right now. Try again in a few minutes.',
  personal_code_rate_limited: 'Wait a minute before asking for another code.',
};

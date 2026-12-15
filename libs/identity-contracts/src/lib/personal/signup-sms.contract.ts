// PHONE-AT-SIGNUP-1 (LOCKED) B1 — the wire contract of sign-service's internal signup-SMS route,
// ONE definition for the caller (apps/org-service, which hosts signup since D-7(b) D-5) and the server
// (apps/sign-service). Moved here from libs/sign so the caller imports no Sign-owned lib.
// Signed with the aramo-sign-s2s-v1 scheme (@aramo/documents-contracts) keyed by
// SIGN_SIGNUP_SMS_SECRET; the body is bound by the signed `body_sha256` query parameter.

export const SIGNUP_SMS_SECRET_ENV = 'SIGN_SIGNUP_SMS_SECRET';
export const SIGNUP_SMS_PATH = '/v1/sign/s2s/signup-sms';

export const SIGNUP_SMS_OUTCOMES = ['sent', 'opted_out', 'unreachable', 'failed'] as const;
export type SignupSmsSendOutcome = (typeof SIGNUP_SMS_OUTCOMES)[number];

export interface SignupSmsReachRequest {
  to_e164: string;
}
export interface SignupSmsReachResponse {
  reachable: boolean;
}
export interface SignupSmsSendRequest {
  to_e164: string;
  code: string;
  ttl_minutes: number;
  reference: string;
}
export interface SignupSmsSendResponse {
  outcome: SignupSmsSendOutcome;
}

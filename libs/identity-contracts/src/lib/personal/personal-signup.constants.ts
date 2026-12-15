// Aramo-Sign-Personal-Free-Launch-Directive-v1_1 (LOCKED) §3 / §7 / §10 — the Personal signup
// timing and retention constants. D-7(b) (LOCKED) R-7 S0: database-free, so they live in
// libs/identity-contracts; the signup store (libs/identity PersonalSignupRepository) reads them.

export const PERSONAL_SIGNUP_TTL_MS = 24 * 60 * 60 * 1000;
export const PERSONAL_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const PERSONAL_UNBOUND_LAPSE_DAYS = 7;
// Signup-attempt cleanup (PO decision 2026-10-22; Lead ruling 2026-10-22 "guarded
// expiry cleanup for unbound or refused signup attempts without destroying
// retained security evidence"). Two guarded rules, one hourly run:
//   (a) abandoned attempts — PENDING / EMAIL_VERIFIED / FAILED, never bound to a
//       tenant, never accepted — are deleted 3 days after the attempt EXPIRED
//       (expires_at = created_at + 24 h, never extended; no step advances an
//       expired attempt, so none can be completed once it is due);
//   (b) refused attempts (REFUSED) are security evidence — the only record of the
//       risk signals behind a refusal (no audit event is written at refusal) — and
//       are kept 180 days from creation, then deleted.
// PROVISIONING, PROVISIONED and LAPSED attempts are never deleted.
export const PERSONAL_ABANDONED_PURGE_DAYS = 3;
export const PERSONAL_REFUSED_RETENTION_DAYS = 180;
export const PERSONAL_ABANDONED_STATUSES = ['PENDING', 'EMAIL_VERIFIED', 'FAILED'] as const;
// A PROVISIONING claim older than this is stale (the process died mid-saga): a
// retry may re-claim it, and it no longer holds a pilot-cap slot.
export const PERSONAL_PROVISIONING_STALE_MS = 5 * 60 * 1000;

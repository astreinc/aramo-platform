// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 / S5 — the verified-email facts libs/sign
// reads for saved marks (M-A15 §3.2), reuse values and inbox discovery (W2 rule 1). They join the account
// (org-owned User) with sign-in link evidence (ExternalIdentity / ExternalIdentityIdp — moving to
// auth-service, R-2 / R-5) and Personal signup evidence (PersonalSignupRequest — decision D-5 (a), the signup
// flow moving into org-service). S4b part 2: sign-service binds it to the owners' contracts
// (ContractSignVerifiedEmailAdapter: org-service users/{id} + verified-by-email, auth-service email-proof; PO
// ruling 2026-12-15). libs/sign itself reads no identity or auth_storage table.

export const SIGN_VERIFIED_EMAIL_PORT = 'SIGN_VERIFIED_EMAIL_PORT';

// W-1 / W-2 (Lead C1, C2) — the signed-in user's proof of control of the CURRENT account
// email: `email` is that email normalized (lower(btrim)), `proven_at` the created_at of the
// earliest qualifying link. A qualifying link is a federated link with a recorded provider
// (google | microsoft | apple — Apple Go-Live R-6) whose verified email at link time equals the current account email.
// The link time marks the start of recorded verification only; envelopes sent before it are
// never discovered. Null when the user is inactive or deactivated or holds no such link.
export interface VerifiedEmailProof {
  email: string;
  proven_at: Date;
}

export interface SignVerifiedEmailPort {
  /**
   * M-A15 §3.2 — the ONE active Aramo user whose email (lower(btrim)) equals `email` AND is verified by (a) a
   * federated link whose email_snapshot equals it, or (b) a Personal signup with email_verified_at whose owner
   * is that user — with the user's own tenant. Null when none, or when more than one qualifies.
   */
  verifiedUserByEmail(email: string): Promise<{ user_id: string; tenant_id: string } | null>;
  /**
   * W2 rule 1 — see VerifiedEmailProof. `user_tenant_id` is the user's own tenant (IC-1; the signed-in session's
   * tenant): org-service's user read is tenant-keyed (D-7(b) R-3).
   */
  verifiedEmailProof(user_id: string, user_tenant_id: string): Promise<VerifiedEmailProof | null>;
}

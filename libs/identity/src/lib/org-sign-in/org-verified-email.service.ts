import { Inject, Injectable, Optional } from '@nestjs/common';
import type { OrgVerifiedByEmailV1 } from '@aramo/org-connections';

import { IdentityRepository } from '../identity.repository.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 / R-6, S4b part 2 — PO ruling 2026-12-15 (the
// verified-email lookup): org-service's answer to POST /internal/org/users/verified-by-email (caller sign). The
// semantics are EXACTLY the statement sign-service ran before (interim-sign-verified-email.adapter.ts,
// verifiedUserByEmail), split by owner:
//   - org-service (here): the accounts holding the email — lower(btrim(User.email)) equals the normalized email, the user
//     is active and not deactivated — and the Personal signup evidence (a PersonalSignupRequest the user owns,
//     with email_verified_at set and lower(btrim(email)) equal to the user's);
//   - auth-service: the federated-link evidence, asked through its signed email-matches route (caller org):
//     a link with a recorded provider google | microsoft | apple whose email snapshot equals the user's email.
// Exactly ONE qualifying user ⇒ { user_id, tenant_id }; none, two or more, or a user without an owning tenant
// ⇒ null. Nothing else of the account leaves org-service. auth-service unreachable ⇒ the port throws and the
// route answers an error (the Sign binding treats that as no match).

/** The link evidence org-service needs from auth-service (bound to AuthSignInLinksHttpClient, caller org). */
export const VERIFIED_EMAIL_SIGN_IN_LINKS = 'VERIFIED_EMAIL_SIGN_IN_LINKS';
export interface VerifiedEmailSignInLinks {
  emailMatches(req: { user_ids: string[]; email: string; request_id: string }): Promise<{ user_ids: string[] }>;
}

/** The most users one auth-service email-matches request may name (AUTH_SIGN_IN_EMAIL_MATCHES_USERS_MAX). */
const MATCHES_CHUNK = 20;

@Injectable()
export class OrgVerifiedEmailService {
  constructor(
    private readonly identityRepo: IdentityRepository,
    @Optional() @Inject(VERIFIED_EMAIL_SIGN_IN_LINKS) private readonly links?: VerifiedEmailSignInLinks,
  ) {}

  async verifiedUserByEmail(email: string, request_id: string): Promise<OrgVerifiedByEmailV1> {
    const normalized = email.trim().toLowerCase();
    if (normalized.length === 0) return { match: null };
    const accounts = await this.identityRepo.verifiedEmailAccounts(normalized);
    if (accounts.length === 0) return { match: null };
    const verified = new Set(accounts.filter((c) => c.signup_verified).map((c) => c.user_id));
    if (verified.size > 1) return { match: null };
    const pending = accounts.filter((c) => !c.signup_verified).map((c) => c.user_id);
    if (pending.length > 0) {
      if (this.links === undefined) throw new Error('verified-email lookup: the sign-in link port (VERIFIED_EMAIL_SIGN_IN_LINKS) is not bound');
      for (let i = 0; i < pending.length && verified.size < 2; i += MATCHES_CHUNK) {
        const chunk = pending.slice(i, i + MATCHES_CHUNK);
        const r = await this.links.emailMatches({ user_ids: chunk, email: normalized, request_id });
        for (const u of r.user_ids) if (chunk.includes(u)) verified.add(u);
      }
    }
    if (verified.size !== 1) return { match: null };
    const only = accounts.find((c) => verified.has(c.user_id));
    if (only === undefined || only.tenant_id === null) return { match: null };
    return { match: { user_id: only.user_id, tenant_id: only.tenant_id } };
  }
}

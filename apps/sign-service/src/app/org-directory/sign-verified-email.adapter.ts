import { randomUUID } from 'node:crypto';

import { Inject, Injectable, Logger } from '@nestjs/common';
import { AUTH_SIGN_IN_LINKS, type AuthSignInLinks } from '@aramo/auth-connections';
import { ORG_IDENTITY_DIRECTORY, ORG_VERIFIED_EMAIL_DIRECTORY, type OrgIdentityDirectory, type OrgVerifiedEmailDirectory } from '@aramo/org-connections';
import type { SignVerifiedEmailPort, VerifiedEmailProof } from '@aramo/sign';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 / S5 → S4b part 2 — SignVerifiedEmailPort, bound
// to the owners' contracts (the interim in-process adapter that joined identity."User", the sign-in link tables
// and identity."PersonalSignupRequest" on Sign's own login is deleted, R-7 "no leftover paths"):
//
//   verifiedEmailProof   org-service users/{id} (the account's CURRENT email, active and not deactivated, in
//                        the signed-in user's own tenant) + auth-service POST /internal/auth/sign-in-links/
//                        email-proof (caller sign): the created_at of the earliest federated link whose email
//                        snapshot equals that email. Same answer as the former statement.
//   verifiedUserByEmail  PO ruling 2026-12-15 (the verified-email lookup): org-service POST
//                        /internal/org/users/verified-by-email (caller sign), which owns the account and
//                        Personal signup evidence and asks auth-service for the link evidence. Same answer as
//                        the former statement: exactly one qualifying active user ⇒ { user_id, tenant_id }.
//
// Failure behaviour. verifiedEmailProof raises (as a failed database read did), so each caller keeps its own
// handling (the sender list and envelope view tolerate it with .catch(() => null); the inbox answers an error).
// verifiedUserByEmail FAILS CLOSED to "no match" (typed divergence S4B2-DV-3): its two callers
// (guest-saved-marks.repository.ts:98 and signer-reuse-values.repository.ts:82) let a thrown error propagate,
// so a failed database read used to fail the signer's whole request; now org-service or auth-service being
// unreachable means only that no saved marks / reuse values are offered, and the signing page still works.

@Injectable()
export class ContractSignVerifiedEmailAdapter implements SignVerifiedEmailPort {
  private readonly logger = new Logger(ContractSignVerifiedEmailAdapter.name);

  constructor(
    @Inject(ORG_VERIFIED_EMAIL_DIRECTORY) private readonly verified: OrgVerifiedEmailDirectory,
    @Inject(ORG_IDENTITY_DIRECTORY) private readonly org: OrgIdentityDirectory,
    @Inject(AUTH_SIGN_IN_LINKS) private readonly links: AuthSignInLinks,
  ) {}

  async verifiedUserByEmail(email: string): Promise<{ user_id: string; tenant_id: string } | null> {
    const normalized = email.trim().toLowerCase();
    if (normalized.length === 0) return null;
    try {
      const r = await this.verified.verifiedUserByEmail({ email: normalized, request_id: `sign-verified-email-${randomUUID()}` });
      return r.match;
    } catch (err) {
      this.logger.warn(`verified-email lookup unavailable, treated as no match (no offer): ${(err as Error).message}`);
      return null;
    }
  }

  async verifiedEmailProof(user_id: string, user_tenant_id: string): Promise<VerifiedEmailProof | null> {
    const requestId = `sign-email-proof-${randomUUID()}`;
    const user = await this.org.user({ tenant_id: user_tenant_id, user_id }, requestId);
    if (user === null || !user.is_active || user.deactivated_at !== null) return null;
    const email = user.email.trim().toLowerCase();
    if (email.length === 0) return null;
    const proof = await this.links.emailProof({ user_id, email, request_id: requestId });
    if (proof.proven_at === null) return null;
    return { email, proven_at: new Date(proof.proven_at) };
  }
}

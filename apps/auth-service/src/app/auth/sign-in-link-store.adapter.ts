import { Injectable } from '@nestjs/common';
import { IdentityProviderPolicyService, IdentityRepository, type FederatedIdp } from '@aramo/identity';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-2 / R-5 — auth-service's sign-in link data
// (ExternalIdentity, ExternalIdentityIdp, PendingIdentityLink) is auth-service's own: org-service never reads
// it, and every organization fact a sign-in needs comes from org-service's sign-in contracts keyed by the
// Aramo user_id. This port is the ONE place auth-service's principal directory touches its link data.
//
// The tables still sit in the `identity` schema until the R-5 move to `auth_storage` (typed divergence
// D7B-S4-DV-5: the physical move is held — its other readers, Personal signup (S3b, D-5), account retirement
// (S3b, PO ruling H1) and libs/sign raw SQL (S5), must move first, or the drop breaks them). Until then the
// binding below reads and writes them through @aramo/identity's link methods; at the move it is replaced by
// an auth_storage implementation of the same port, and nothing else in auth-service changes.

export const SIGN_IN_LINK_STORE = 'SIGN_IN_LINK_STORE';

export interface SignInLinkStore {
  /** The user a federated (provider, subject) is linked to, or null (resolve-by-sub miss). */
  userIdBySubject(args: { provider: string; provider_subject: string }): Promise<string | null>;
  /**
   * Link a federated subject to a user. Reached only on a resolve-by-sub MISS; an existing (provider, subject)
   * link is never re-pointed (account-takeover guard).
   */
  link(args: { user_id: string; provider: string; provider_subject: string; email_snapshot: string }): Promise<{ id: string }>;
  /** Record the provider that authenticated a newly created link (idempotent). */
  recordLinkIdp(link_id: string, idp: FederatedIdp): Promise<void>;
  /** W2 C1 — record a returning link's provider when it has none (pre-R2 legacy). True when written. */
  recordReturningLinkIdp(args: { user_id: string; provider: string; provider_subject: string; idp: FederatedIdp }): Promise<boolean>;
  /** The providers recorded on the user's links. */
  recordedIdps(user_id: string): Promise<string[]>;
  /** Whether the user holds a link without a recorded provider. */
  hasUnrecordedLink(user_id: string): Promise<boolean>;
  /**
   * PO ruling H1 — account retirement (org-service orchestrates): every sign-in link of the user removed in one
   * transaction (provider records, links, pending links naming the user), with the counts. Idempotent.
   */
  removeAllForUser(user_id: string): Promise<{ external_identities: number; external_identity_idps: number; pending_links: number }>;
  /** M-A8 §3.2 (c) — the retirement dependency check's sign-in facts (Cognito subject, shared-identity users). */
  retirementFacts(user_id: string, emails: readonly string[]): Promise<{ cognito_sub: string | null; links: number; shared_identity_users: number }>;
}

/** The interim binding (link tables in `identity` until the R-5 move; see above). */
@Injectable()
export class IdentitySchemaSignInLinkStore implements SignInLinkStore {
  constructor(
    private readonly identityRepo: IdentityRepository,
    private readonly linkIdps: IdentityProviderPolicyService,
  ) {}

  async userIdBySubject(args: { provider: string; provider_subject: string }): Promise<string | null> {
    const link = await this.identityRepo.findExternalIdentity(args);
    return link === null ? null : link.user_id;
  }

  async link(args: { user_id: string; provider: string; provider_subject: string; email_snapshot: string }): Promise<{ id: string }> {
    const row = await this.identityRepo.linkExternalIdentity(args);
    return { id: row.id };
  }

  recordLinkIdp(link_id: string, idp: FederatedIdp): Promise<void> {
    return this.linkIdps.recordLinkIdp(link_id, idp);
  }

  recordReturningLinkIdp(args: { user_id: string; provider: string; provider_subject: string; idp: FederatedIdp }): Promise<boolean> {
    return this.linkIdps.recordReturningLinkIdp(args);
  }

  recordedIdps(user_id: string): Promise<string[]> {
    return this.linkIdps.recordedIdpsOf(user_id);
  }

  hasUnrecordedLink(user_id: string): Promise<boolean> {
    return this.linkIdps.hasUnrecordedLink(user_id);
  }

  removeAllForUser(user_id: string): Promise<{ external_identities: number; external_identity_idps: number; pending_links: number }> {
    return this.identityRepo.removeSignInLinksOfUser(user_id);
  }

  retirementFacts(user_id: string, emails: readonly string[]): Promise<{ cognito_sub: string | null; links: number; shared_identity_users: number }> {
    return this.identityRepo.signInLinkFacts(user_id, emails);
  }
}

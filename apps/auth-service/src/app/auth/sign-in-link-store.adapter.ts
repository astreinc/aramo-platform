import { Injectable } from '@nestjs/common';
import { SignInLinkRepository } from '@aramo/auth-storage';
import type { FederatedIdp } from '@aramo/identity-contracts';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-2 / R-5 — auth-service's sign-in link data
// (ExternalIdentity, ExternalIdentityIdp, PendingIdentityLink) is auth-service's own: org-service never reads
// it, and every organization fact a sign-in needs comes from org-service's sign-in contracts keyed by the
// Aramo user_id. This port is the ONE place auth-service's principal directory and its signed
// /internal/auth/sign-in-links/* routes touch the link data.
//
// S4b part 2 — the tables are in auth_storage now (migration 20261215140000_d7b_sign_in_links_to_auth_storage),
// read and written through @aramo/auth-storage's SignInLinkRepository on auth-service's own login. The interim
// binding over the identity schema (IdentitySchemaSignInLinkStore, typed divergence D7B-S4-DV-5) is gone.

export const SIGN_IN_LINK_STORE = 'SIGN_IN_LINK_STORE';

export interface SignInLinkStore {
  /** The user a federated (provider, subject) is linked to, or null (resolve-by-sub miss). */
  userIdBySubject(args: { provider: string; provider_subject: string }): Promise<string | null>;
  /**
   * Link a federated subject to a user. An existing (provider, subject) link is never re-pointed
   * (account-takeover guard): the existing row comes back with its own user_id and created=false.
   */
  link(args: { user_id: string; provider: string; provider_subject: string; email_snapshot: string | null }): Promise<{ id: string; user_id: string; created: boolean }>;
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
  /** W2 rule 1 — when the user's earliest federated link proving `email` was made, or null. */
  emailProvenAt(user_id: string, email: string): Promise<Date | null>;
  /** M-A15 §3.2 (a) — which of the users hold a federated link proving `email`. */
  usersWithFederatedEmailLink(user_ids: readonly string[], email: string): Promise<string[]>;
}

/** The auth_storage binding (S4b part 2). */
@Injectable()
export class AuthStorageSignInLinkStore implements SignInLinkStore {
  constructor(private readonly repo: SignInLinkRepository) {}

  userIdBySubject(args: { provider: string; provider_subject: string }): Promise<string | null> {
    return this.repo.userIdBySubject(args);
  }

  link(args: { user_id: string; provider: string; provider_subject: string; email_snapshot: string | null }): Promise<{ id: string; user_id: string; created: boolean }> {
    return this.repo.link(args);
  }

  recordLinkIdp(link_id: string, idp: FederatedIdp): Promise<void> {
    return this.repo.recordLinkIdp(link_id, idp);
  }

  recordReturningLinkIdp(args: { user_id: string; provider: string; provider_subject: string; idp: FederatedIdp }): Promise<boolean> {
    return this.repo.recordReturningLinkIdp(args);
  }

  recordedIdps(user_id: string): Promise<string[]> {
    return this.repo.recordedIdps(user_id);
  }

  hasUnrecordedLink(user_id: string): Promise<boolean> {
    return this.repo.hasUnrecordedLink(user_id);
  }

  removeAllForUser(user_id: string): Promise<{ external_identities: number; external_identity_idps: number; pending_links: number }> {
    return this.repo.removeAllForUser(user_id);
  }

  retirementFacts(user_id: string, emails: readonly string[]): Promise<{ cognito_sub: string | null; links: number; shared_identity_users: number }> {
    return this.repo.retirementFacts(user_id, emails);
  }

  emailProvenAt(user_id: string, email: string): Promise<Date | null> {
    return this.repo.emailProvenAt(user_id, email);
  }

  usersWithFederatedEmailLink(user_ids: readonly string[], email: string): Promise<string[]> {
    return this.repo.usersWithFederatedEmailLink(user_ids, email);
  }
}

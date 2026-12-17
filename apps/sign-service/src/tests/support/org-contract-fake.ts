import { EFFECTIVE_AUTHORIZATION_RESOLVER } from '@aramo/auth';
import { AUTH_SIGN_IN_LINKS, type AuthSignInLinks } from '@aramo/auth-connections';
import { FakePrivacyStore, InMemoryCommerceService, InMemoryOrgService, fakeOrgPrivacyRequests, seededGrants, type OrgContractFakeOptions } from '@aramo/common';
import { PLATFORM_ROLE_KEYS, filterScopesForConsumer, normalizePrivacyReference } from '@aramo/identity-contracts';
import {
  ORG_IDENTITY_COMMANDS,
  ORG_IDENTITY_DIRECTORY,
  ORG_PRIVACY_REQUESTS,
  ORG_SIGN_RETENTION_DIRECTORY,
  ORG_VERIFIED_EMAIL_DIRECTORY,
  type OrgPrivacyRequests,
} from '@aramo/org-connections';
import type { SignOrgFactsPort } from '@aramo/sign';
import { ORG_BRANDING_READER, ORG_USER_DISPLAY_NAME_READER, type OrgBrandingReader, type OrgUserDisplayNameReader } from '@aramo/template-fill';

import { SIGN_CURRENT_AUTHORIZATION } from '../../app/integrations/user-grant-token.service.js';
import { SignOrgFactsAdapter } from '../../app/org-directory/sign-org-facts.js';
// eslint-disable-next-line @nx/enforce-module-boundaries -- test-only: the real commerce-service in-process (COMMERCE-OWNER-1 S7 R-14)
import { type CommerceOwner, commerceOwnerOrgOverrides, startCommerceOwner } from '../../../../commerce-service/src/testing/commerce-owner.js';
import { ORG_AUDIT_WRITER_FOR_SIGN } from '../../app/personal/personal-risk-internal.controller.js';

// TEST SUPPORT ONLY — Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-8 (S7).
//
// sign-service's resolver-override harness, rebuilt on the ONE shared contract fake (@aramo/common
// InMemoryOrgService). A spec that boots the AppModule seeds organization facts (tenants, users, memberships,
// roles, the `sign` capability, legal holds) into ONE fake and binds every org-service contract the booted
// AppModule would otherwise call over HTTP to it:
//
//   EFFECTIVE_AUTHORIZATION_RESOLVER + SIGN_CURRENT_AUTHORIZATION   R-1 (consumer scope policy applied)
//   ORG_IDENTITY_DIRECTORY        R-3 users, tenants, memberships, roster, seats, idp policy
//   ORG_IDENTITY_COMMANDS         R-4 roles/replace, the Sign custom roles (caller sign)
//   ORG_PRIVACY_REQUESTS          D-8 privacy records, subject, retirement (caller sign; one FakePrivacyStore)
//   ORG_SIGN_RETENTION_DIRECTORY  R-6 legal holds, user lifecycle
//   COMMERCE_PLAN_ACCESS          every plan read (COMMERCE-OWNER-1 F-14: one tenant state with R-1)
//   ORG_VERIFIED_EMAIL_DIRECTORY  verified-email lookup
//   ORG_BRANDING_READER           organization branding
//   ORG_USER_DISPLAY_NAME_READER  users/display-name
//   ORG_AUDIT_WRITER_FOR_SIGN     the audit-events command (caller sign; the fake runs the caller allowlist)
//
// plus auth-service's AUTH_SIGN_IN_LINKS (the recorded sign-in providers and the email proof, which are
// auth-service's, not org-service's) answered from `signInLinks`. SIGN_ORG_FACTS_PORT and
// SIGN_VERIFIED_EMAIL_PORT stay the production adapters over these bindings. Oracles: `org.calls`,
// `org.auditEvents` / `org.auditOf(type)`, `privacy.retirements` and the fake's state maps.
//
// Composed here over the fake's public state (S7 fake gaps, reported to the lead):
//   - privacy `dependencies`: (a) excludes BOTH Sign-only capabilities (`core`, `sign`) as org-service does,
//     (c) and the Cognito subject come from auth-service's link facts (`signInLinks`), (d) is the subject's
//     PLATFORM_ROLE_KEYS roles;
//   - privacy `retireAccount` step `complete`: the sign-in links are removed through auth-service
//     (`signInLinks.removeForUser`) and the counts reported, as org-service does;
//   - privacy `find` by reference: the typed reference normalized (case, spaces) as org-service does;
//   - privacy `recordEvent` / `assign`: the event stamped with the request's current status
//     (from_status = to_status), as org-service records it.

/** auth-service's sign-in link facts a spec seeds (user id → recorded providers / email proof time). */
export class FakeSignInLinks implements AuthSignInLinks {
  readonly idps = new Map<string, string[]>();
  readonly emailProofs = new Map<string, Date>();
  /** The Cognito subject linked to the user (facts.cognito_sub). */
  readonly cognitoSubs = new Map<string, string>();
  /** Other users sharing a federated subject or holding a provider-recorded link for the user's email (facts). */
  readonly sharedIdentityUsers = new Map<string, number>();
  readonly removed: string[] = [];

  /** The user's link count (the old ExternalIdentity rows: one link, its providers). */
  links(user_id: string): number {
    return this.cognitoSubs.has(user_id) || (this.idps.get(user_id)?.length ?? 0) > 0 ? 1 : 0;
  }

  async removeForUser(req: { user_id: string }) {
    this.removed.push(req.user_id);
    const external_identities = this.links(req.user_id);
    const external_identity_idps = this.idps.get(req.user_id)?.length ?? 0;
    this.idps.delete(req.user_id);
    this.cognitoSubs.delete(req.user_id);
    this.emailProofs.delete(req.user_id);
    return { user_id: req.user_id, external_identities, external_identity_idps, pending_links: 0 };
  }

  async facts(req: { user_id: string }) {
    return { user_id: req.user_id, cognito_sub: this.cognitoSubs.get(req.user_id) ?? null, links: this.links(req.user_id), shared_identity_users: this.sharedIdentityUsers.get(req.user_id) ?? 0 };
  }

  async recordedIdps(q: { user_id: string }) {
    return { user_id: q.user_id, idps: [...new Set(this.idps.get(q.user_id) ?? [])] };
  }

  async emailProof(req: { user_id: string }) {
    const at = this.emailProofs.get(req.user_id);
    return { user_id: req.user_id, proven_at: at === undefined ? null : at.toISOString() };
  }

  async emailMatches(req: { user_ids: string[] }) {
    return { user_ids: req.user_ids.filter((id) => this.emailProofs.has(id)).sort() };
  }

  async createLink(req: { user_id: string; provider: string }) {
    const list = this.idps.get(req.user_id) ?? [];
    const outcome = list.includes(req.provider) ? ('already_linked' as const) : ('linked' as const);
    if (outcome === 'linked') this.idps.set(req.user_id, [...list, req.provider]);
    return { user_id: req.user_id, outcome };
  }
}

export interface SignOrgContractFake {
  org: InMemoryOrgService;
  privacy: FakePrivacyStore;
  signInLinks: FakeSignInLinks;
  /**
   * The spec's fake commerce-service over `org` (COMMERCE-OWNER-1 S7 R-14): plan reads answer from the org fake's
   * capability sets UNION the spec database's seeded entitlement rows (seededGrants, DV-S7-1); subscriptions,
   * allowances, capacity, templates, free Personal, accounts, legal records and usage are seeded on it.
   */
  commerce: InMemoryCommerceService;
  /**
   * Set by startSignCommerceOwner: the REAL commerce-service runs in-process on the spec's database and every commerce
   * port but plan access reaches it over the signed wire (a spec whose fixtures are commerce rows: subscriptions,
   * allowance usage, legal records). Typed divergence DV-S7-2.
   */
  commerceOwner?: CommerceOwner;
}

/**
 * COMMERCE-OWNER-1 S7 (R-14, DV-S7-2) — starts the real commerce-service in-process on DATABASE_URL (set it first), its
 * org-service reads answered by the same fake; call BEFORE withSignOrgContractFake, close with fake.commerceOwner.
 */
export async function startSignCommerceOwner(fake: SignOrgContractFake): Promise<CommerceOwner> {
  fake.commerceOwner = await startCommerceOwner({ overrides: commerceOwnerOrgOverrides(fake.org) });
  return fake.commerceOwner;
}

/** The commerce contract tokens sign-service binds. */
export const SIGN_COMMERCE_PORTS = [
  'planAccess',
  'accounts',
  'templatePlans',
  'freePersonal',
  'allowances',
  'capacity',
  'legalAcceptances',
  'legalNotices',
  'usage',
] as const;

const SIGN_ONLY_CAPABILITIES: ReadonlySet<string> = new Set(['core', 'sign']);
const PLATFORM_ROLES: ReadonlySet<string> = new Set<string>(PLATFORM_ROLE_KEYS);

/** ORG_PRIVACY_REQUESTS over the fake, as `caller`, with the dependency and retirement facts composed above. */
export function signOrgPrivacyRequests(fake: SignOrgContractFake, caller: 'sign' | 'platform' = 'sign'): OrgPrivacyRequests {
  const { org, signInLinks } = fake;
  const base = fakeOrgPrivacyRequests(org, caller, fake.privacy);
  const stampLastEvent = (id: string): void => {
    const r = fake.privacy.requests.get(id);
    const list = fake.privacy.events.get(id) ?? [];
    const last = list[list.length - 1];
    if (r !== undefined && last !== undefined) Object.assign(last, { from_status: r.status, to_status: r.status });
  };
  return {
    ...base,
    find: async (req) => base.find(req.reference === undefined ? req : { ...req, reference: normalizePrivacyReference(req.reference) ?? req.reference }),
    recordEvent: async (req) => {
      const r = await base.recordEvent(req);
      stampLastEvent(req.id);
      return r;
    },
    assign: async (req) => {
      const r = await base.assign(req);
      stampLastEvent(req.id);
      return r;
    },
    dependencies: async (req) => {
      const d = await base.dependencies(req);
      const t = org.tenants.get(req.tenant_id);
      const facts = await signInLinks.facts({ user_id: req.user_id });
      const roles = org.memberships.filter((m) => m.user_id === req.user_id).flatMap((m) => m.role_keys);
      return {
        ...d,
        a_other_products: [...(t?.capabilities ?? [])].filter((c) => !SIGN_ONLY_CAPABILITIES.has(c)).sort(),
        c_shared_identity_users: facts.shared_identity_users,
        d_platform_roles: [...new Set(roles.filter((k) => PLATFORM_ROLES.has(k)))].sort(),
        cognito_sub: facts.cognito_sub,
      };
    },
    retireAccount: async (req) => {
      const r = await base.retireAccount(req);
      if (r.step !== 'complete') return r;
      const user_id = fake.privacy.requests.get(req.id)?.subject_user_id;
      if (user_id === null || user_id === undefined) return r;
      const removed = await signInLinks.removeForUser({ user_id });
      return { ...r, external_identities_removed: removed.external_identities, external_identity_idps_removed: removed.external_identity_idps, pending_links_removed: removed.pending_links };
    },
  };
}

/** ONE in-memory org-service for a sign-service spec (the R-1 answer runs the consumer scope policy). */
export function signOrgContractFake(options: Omit<OrgContractFakeOptions, 'consumerScopes'> = {}): SignOrgContractFake {
  const org = new InMemoryOrgService({ portalScopes: [], ...options, consumerScopes: filterScopesForConsumer });
  return {
    org,
    privacy: new FakePrivacyStore(),
    signInLinks: new FakeSignInLinks(),
    commerce: new InMemoryCommerceService(org, undefined, seededGrants()),
  };
}

/**
 * libs/sign's organization facts for a DB-backed spec that builds the repositories directly (no AppModule):
 * the production SignOrgFactsAdapter over the fake's directory and retention reads.
 */
export function signOrgFactsFrom(org: InMemoryOrgService): SignOrgFactsPort {
  return new SignOrgFactsAdapter(org.directory, org.signRetention);
}

/** The structural slice of @nestjs/testing's TestingModuleBuilder this helper uses. */
export interface SignOrgFakeOverridable<B> {
  overrideProvider(token: unknown): { useValue(value: unknown): B };
}

/** The org-service bindings of a booted sign-service AppModule, answered by `fake`. */
export function signOrgContractBindings(fake: SignOrgContractFake): Array<[unknown, unknown]> {
  const { org } = fake;
  const displayNames: OrgUserDisplayNameReader = { displayName: async (user_id) => (await org.displayName.read(user_id))?.display_name ?? null };
  const branding: OrgBrandingReader = { read: (tenant_id) => org.branding.read(tenant_id) };
  return [
    [EFFECTIVE_AUTHORIZATION_RESOLVER, org.authorization],
    [SIGN_CURRENT_AUTHORIZATION, org.authorization],
    [ORG_IDENTITY_DIRECTORY, org.directory],
    [ORG_IDENTITY_COMMANDS, org.commands('sign')],
    [ORG_PRIVACY_REQUESTS, signOrgPrivacyRequests(fake)],
    [ORG_SIGN_RETENTION_DIRECTORY, org.signRetention],
    [ORG_VERIFIED_EMAIL_DIRECTORY, org.verifiedEmail],
    [ORG_BRANDING_READER, branding],
    [ORG_USER_DISPLAY_NAME_READER, displayNames],
    [ORG_AUDIT_WRITER_FOR_SIGN, org.audit('sign')],
    [AUTH_SIGN_IN_LINKS, fake.signInLinks],
    ...fake.commerce.bindings(fake.commerceOwner === undefined ? SIGN_COMMERCE_PORTS : ['planAccess']).map((b): [unknown, unknown] => [b.provide, b.useValue]),
  ];
}

/** Overrides every org-service binding of the AppModule under test with `fake`. */
export function withSignOrgContractFake<B extends SignOrgFakeOverridable<B>>(builder: B, fake: SignOrgContractFake): B {
  let b = builder;
  for (const [token, value] of signOrgContractBindings(fake)) b = b.overrideProvider(token).useValue(value);
  return b;
}

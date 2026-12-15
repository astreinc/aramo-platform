import type { Provider } from '@nestjs/common';
import {
  AuthorizationVersionService,
  IdentityAuditService,
  IdentityProviderPolicyService,
  IdentityService,
  OrgSignInService,
  RoleService,
  TenantEntitlementReader,
  TenantService,
} from '@aramo/identity';
import { ORG_SIGN_IN_DIRECTORY, type OrgSignInDirectory } from '@aramo/org-connections';

import { IdentityAuditSinkAdapter } from '../app/auth/identity-audit-sink.adapter.js';
import { IdentityHostContextAdapter } from '../app/auth/identity-host-context.adapter.js';
import { IdentityPrincipalDirectoryAdapter } from '../app/auth/identity-principal-directory.adapter.js';
import { SIGN_IN_LINK_STORE, type SignInLinkStore } from '../app/auth/sign-in-link-store.adapter.js';

// TEST SUPPORT ONLY — Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-2 / S4.
//
// The principal directory, audit sink and host-context adapters now take org-service's sign-in contracts
// (OrgSignInDirectory) and auth-service's own link store (SignInLinkStore). The unit specs keep their
// identity/tenant/role/audit/version/entitlement/provider-policy mocks: this builds the SAME OrgSignInService
// org-service's sign-in controllers call over those mocks (so its rules run, not a re-statement of them),
// and a link store over the same mocks. Unset collaborators fall back to permissive defaults.
//
// A link whose subject resolves (resolveUser mock) answers that user for the by-id read, so a spec that
// stubs only resolveUser keeps its meaning.

type AnyFn = (...args: never[]) => unknown;
type Bag = Record<string, unknown>;

export interface OrgSignInMocks {
  identity?: unknown;
  tenant?: unknown;
  role?: unknown;
  audit?: unknown;
  authzVersions?: unknown;
  entitlements?: unknown;
  idpPolicy?: unknown;
}

const fn = (bag: unknown, name: string): AnyFn | undefined => {
  const f = (bag as Bag | undefined)?.[name];
  return typeof f === 'function' ? (f as AnyFn).bind(bag) : undefined;
};
const call = async <T>(bag: unknown, name: string, fallback: T, ...args: unknown[]): Promise<T> => {
  const f = fn(bag, name);
  return f === undefined ? fallback : ((await (f as (...a: unknown[]) => unknown)(...args)) as T);
};

export function orgSignInFromMocks(m: OrgSignInMocks): { org: OrgSignInDirectory; links: SignInLinkStore } {
  const resolved = new Map<string, Bag>();
  const identityRepo = {
    findUserById: async (id: string) => {
      const r = resolved.get(id);
      if (r !== undefined) return { email: null, is_active: true, ...r };
      return call<Bag | null>(m.identity, 'findUserById', { id, email: null, is_active: true }, id);
    },
    findMembership: (q: Bag) => call(m.identity, 'findMembership', { id: 'mem-1', user_id: q['user_id'], tenant_id: q['tenant_id'], is_active: true }, q),
    findRoleKeysForMembership: (id: string) => call(m.identity, 'findRoleKeysForMembership', ['tenant_owner'], id),
  };
  const identity = {
    findUserByEmail: (email: string) => call(m.identity, 'findUserByEmail', null, email),
    activateAcceptedMembershipsOnSession: (a: Bag) => call(m.identity, 'activateAcceptedMembershipsOnSession', { activated: 0 }, a),
  };
  const tenantRepo = { findById: async (id: string) => ({ id, status: 'PROVISIONED' }) };
  const tenants = {
    getTenantsByUser: (a: Bag) => call(m.tenant, 'getTenantsByUser', [], a),
    findActiveBySlug: (slug: string) => call(m.tenant, 'findActiveBySlug', null, slug),
    transitionTenantStatus: (a: Bag) => call(m.tenant, 'transitionTenantStatus', { changed: true }, a),
  };
  const roles = {
    findActiveMembershipSite: (a: Bag) => call(m.role, 'findActiveMembershipSite', null, a),
    getScopesByUserAndTenant: (a: Bag) => call(m.role, 'getScopesByUserAndTenant', [], a),
    getScopesByUserTenantAndSite: (a: Bag) => call(m.role, 'getScopesByUserTenantAndSite', [], a),
    getSignCustomRoleScopes: (a: Bag) => call(m.role, 'getSignCustomRoleScopes', [], a),
  };
  const versions = { getCurrentVersion: (a: Bag) => call(m.authzVersions, 'getCurrentVersion', 1, a) };
  const entitlements = {
    getCapabilities: (id: string) => call(m.entitlements, 'getCapabilities', new Set(['core', 'ats', 'sign', 'portal']), id),
  };
  const policy = {
    isActiveMember: (u: string, t: string) => call(m.idpPolicy, 'isActiveMember', true, u, t),
    // A mock that still states the decision as `evaluate` answers it for the one rule.
    decide: (req: Bag) =>
      fn(m.idpPolicy, 'decide') !== undefined
        ? call(m.idpPolicy, 'decide', { ok: true, pinned_now: false }, req)
        : call(m.idpPolicy, 'evaluate', { ok: true, pinned_now: false }, req),
  };
  const svc = new OrgSignInService(
    identityRepo as never,
    identity as never,
    tenantRepo as never,
    tenants as never,
    roles as never,
    versions as never,
    entitlements as never,
    policy as never,
  );

  const org: OrgSignInDirectory = {
    userById: (id) => svc.userById(id),
    userByEmail: (email) => svc.userByEmail(email),
    tenantsOfUser: (id) => svc.tenantsOfUser(id),
    mint: (q) => svc.mint(q),
    hostBySlug: (slug) => svc.hostBySlug(slug),
    idpPolicy: (req) => svc.idpDecision(req, req.request_id),
    // S4b part 2 — the account-link facts (no account-link interaction in these unit suites: fail closed).
    linkAttachPolicy: async (req) => ({ user_id: req.user_id, active: false, account_email: null, idp_permitted: false }),
    activateAccepted: (req) => svc.activateAccepted(req),
    transitionTenantStatus: (req) => svc.transitionTenantStatus('auth', req, req.request_id),
    recordAudit: async (e) => {
      const payload = e.event_payload;
      if (e.tenant_id === null) {
        await call(m.audit, 'writeGlobalEvent', undefined, { event_type: e.event_type, actor_type: e.actor_type, actor_id: e.actor_id, subject_id: e.subject_id, payload });
      } else {
        await call(m.audit, 'writeEvent', undefined, { event_type: e.event_type, actor_type: e.actor_type, actor_id: e.actor_id, tenant_id: e.tenant_id, subject_id: e.subject_id, payload });
      }
      return { id: 'audit-1' };
    },
  };

  const links: SignInLinkStore = {
    userIdBySubject: async (a) => {
      const u = await call<Bag | null>(m.identity, 'resolveUser', null, a);
      if (u === null || u === undefined) return null;
      const id = String(u['id']);
      resolved.set(id, u);
      return id;
    },
    link: async (a) => {
      const row = await call<Bag>(m.identity, 'linkExternalIdentity', { id: 'ext-1' }, a);
      return { id: String(row?.['id'] ?? 'ext-1'), user_id: String(row?.['user_id'] ?? a.user_id), created: true };
    },
    recordLinkIdp: (id, idp) => call(m.idpPolicy, 'recordLinkIdp', undefined, id, idp),
    recordReturningLinkIdp: (a) => call(m.idpPolicy, 'recordReturningLinkIdp', false, a),
    recordedIdps: (id) => call(m.idpPolicy, 'recordedIdpsOf', [], id),
    hasUnrecordedLink: (id) => call(m.idpPolicy, 'hasUnrecordedLink', false, id),
    removeAllForUser: (id) => call(m.identity, 'removeSignInLinksOfUser', { external_identities: 0, external_identity_idps: 0, pending_links: 0 }, id),
    retirementFacts: (id, emails) => call(m.identity, 'signInLinkFacts', { cognito_sub: null, links: 0, shared_identity_users: 0 }, id, emails),
    emailProvenAt: async () => null,
    usersWithFederatedEmailLink: async () => [],
  };
  return { org, links };
}

/** The principal directory over the mocks (positional order of the pre-R-2 constructor). */
export function principalsFromMocks(
  identity: unknown,
  tenant: unknown,
  role: unknown,
  audit: unknown,
  authzVersions: unknown,
  entitlements: unknown,
  idpPolicy?: unknown,
): IdentityPrincipalDirectoryAdapter {
  const { org, links } = orgSignInFromMocks({ identity, tenant, role, audit, authzVersions, entitlements, idpPolicy });
  return new IdentityPrincipalDirectoryAdapter(org, links);
}

/** The audit sink over an audit mock (writeEvent for a tenant event, writeGlobalEvent otherwise). */
export function auditSinkFromMocks(audit: unknown): IdentityAuditSinkAdapter {
  return new IdentityAuditSinkAdapter(orgSignInFromMocks({ audit }).org);
}

/** The host-context adapter over a tenant mock (findActiveBySlug). */
export function hostContextFromMocks(tenant: unknown): IdentityHostContextAdapter {
  return new IdentityHostContextAdapter(orgSignInFromMocks({ tenant }).org);
}

const MOCK_SIGN_IN = Symbol('MOCK_SIGN_IN');

/**
 * For a hand-composed testing module whose IdentityService / TenantService / RoleService / entitlement
 * reader are stubbed with overrideProvider: binds ORG_SIGN_IN_DIRECTORY and SIGN_IN_LINK_STORE over the
 * (overridden) instances, so the stubs keep answering exactly what they answered before R-2.
 */
export function orgSignInMockProviders(): Provider[] {
  return [
    {
      provide: MOCK_SIGN_IN,
      useFactory: (identity: unknown, tenant: unknown, role: unknown, audit: unknown, authzVersions: unknown, entitlements: unknown, idpPolicy: unknown) =>
        orgSignInFromMocks({ identity, tenant, role, audit, authzVersions, entitlements, idpPolicy }),
      inject: [IdentityService, TenantService, RoleService, IdentityAuditService, AuthorizationVersionService, TenantEntitlementReader, IdentityProviderPolicyService],
    },
    { provide: ORG_SIGN_IN_DIRECTORY, useFactory: (m: { org: OrgSignInDirectory }) => m.org, inject: [MOCK_SIGN_IN] },
    { provide: SIGN_IN_LINK_STORE, useFactory: (m: { links: SignInLinkStore }) => m.links, inject: [MOCK_SIGN_IN] },
  ];
}

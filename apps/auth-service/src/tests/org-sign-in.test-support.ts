import type { Mock } from 'vitest';
import { AramoError } from '@aramo/common';
import {
  isTenantStatus,
  normalizeEmail,
  requiredCapabilityForConsumer,
  SYSTEM_SERVICE_ACCOUNT_ID,
  TENANT_ACTIVATING_OWNER_ROLE_KEYS,
} from '@aramo/identity-contracts';
import {
  ORG_TENANT_STATUS_TRANSITION_CALLER_POLICY_V1,
  type OrgSignInDirectory,
  type OrgSignInMintV1,
} from '@aramo/org-connections';

import { IdentityAuditSinkAdapter } from '../app/auth/identity-audit-sink.adapter.js';
import { IdentityHostContextAdapter } from '../app/auth/identity-host-context.adapter.js';
import { IdentityPrincipalDirectoryAdapter } from '../app/auth/identity-principal-directory.adapter.js';
import type { SignInLinkStore } from '../app/auth/sign-in-link-store.adapter.js';

// TEST SUPPORT ONLY — Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-2 / S4, R-8 (S7).
//
// The principal directory, audit sink and host-context adapters take org-service's sign-in contracts
// (OrgSignInDirectory) and auth-service's own link store (SignInLinkStore). The UNIT specs keep their
// per-case collaborator mocks (the user / tenant / role / audit / version / entitlement / provider-policy
// method bags they stub with vi.fn); this translates those mocks into the R-2 contract answers, composed in
// the order org-service answers them (libs/identity OrgSignInService — owner coverage lives in org-service's
// sign-in specs), and a link store over the same mocks. Unset collaborators fall back to permissive defaults.
// S7: no @aramo/identity import — the mock bags are typed structurally (the *Mock types below).
//
// A link whose subject resolves (resolveUser mock) answers that user for the by-id read, so a spec that
// stubs only resolveUser keeps its meaning.

// The collaborator mocks a unit spec hands in, typed by the methods this translation reads (each a vi.fn;
// a spec stubs only what its case needs — an unset method answers the permissive default).
export interface IdentityMock {
  resolveUser: Mock;
  findUserByEmail: Mock;
  findUserById: Mock;
  linkExternalIdentity: Mock;
  activateAcceptedMembershipsOnSession: Mock;
  findMembership: Mock;
  findRoleKeysForMembership: Mock;
  removeSignInLinksOfUser: Mock;
  signInLinkFacts: Mock;
}
export interface TenantMock {
  getTenantsByUser: Mock;
  findActiveBySlug: Mock;
  transitionTenantStatus: Mock;
}
export interface RoleMock {
  findActiveMembershipSite: Mock;
  getScopesByUserAndTenant: Mock;
  getScopesByUserTenantAndSite: Mock;
  getSignCustomRoleScopes: Mock;
}
export interface AuditMock {
  writeEvent: Mock;
  writeGlobalEvent: Mock;
}
export interface AuthzVersionsMock {
  getCurrentVersion: Mock;
}
export interface EntitlementsMock {
  getCapabilities: Mock;
}
export interface IdpPolicyMock {
  decide: Mock;
  evaluate: Mock;
  isActiveMember: Mock;
  recordLinkIdp: Mock;
  recordReturningLinkIdp: Mock;
  recordedIdpsOf: Mock;
  hasUnrecordedLink: Mock;
}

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
    findMembership: (q: Bag) => call<Bag | null>(m.identity, 'findMembership', { id: 'mem-1', user_id: q['user_id'], tenant_id: q['tenant_id'], is_active: true }, q),
    findRoleKeysForMembership: (id: string) => call<string[]>(m.identity, 'findRoleKeysForMembership', ['tenant_owner'], id),
  };
  const identity = {
    findUserByEmail: (email: string) => call<Bag | null>(m.identity, 'findUserByEmail', null, email),
    activateAcceptedMembershipsOnSession: (a: Bag) => call<Bag>(m.identity, 'activateAcceptedMembershipsOnSession', { activated: 0 }, a),
  };
  const tenantRepo = { findById: async (id: string): Promise<{ id: string; status: string }> => ({ id, status: 'PROVISIONED' }) };
  const tenants = {
    getTenantsByUser: (a: Bag) => call<Bag[]>(m.tenant, 'getTenantsByUser', [], a),
    findActiveBySlug: (slug: string) => call<Bag | null>(m.tenant, 'findActiveBySlug', null, slug),
    transitionTenantStatus: (a: Bag) => call<Bag>(m.tenant, 'transitionTenantStatus', { changed: true }, a),
  };
  const roles = {
    findActiveMembershipSite: (a: Bag) => call<string | null>(m.role, 'findActiveMembershipSite', null, a),
    getScopesByUserAndTenant: (a: Bag) => call<string[]>(m.role, 'getScopesByUserAndTenant', [], a),
    getScopesByUserTenantAndSite: (a: Bag) => call<string[]>(m.role, 'getScopesByUserTenantAndSite', [], a),
    getSignCustomRoleScopes: (a: Bag) => call<string[]>(m.role, 'getSignCustomRoleScopes', [], a),
  };
  const versions = { getCurrentVersion: (a: Bag) => call<number>(m.authzVersions, 'getCurrentVersion', 1, a) };
  const entitlements = {
    getCapabilities: (id: string) => call<ReadonlySet<string>>(m.entitlements, 'getCapabilities', new Set(['core', 'ats', 'sign', 'portal']), id),
  };
  const policy = {
    isActiveMember: (u: string, t: string) => call<boolean>(m.idpPolicy, 'isActiveMember', true, u, t),
    // A mock that still states the decision as `evaluate` answers it for the one rule.
    decide: (req: Bag) =>
      fn(m.idpPolicy, 'decide') !== undefined
        ? call(m.idpPolicy, 'decide', { ok: true, pinned_now: false }, req)
        : call(m.idpPolicy, 'evaluate', { ok: true, pinned_now: false }, req),
  };
  const refused = (requestId: string, reason: string, extra: Record<string, unknown> = {}): AramoError =>
    new AramoError('INSUFFICIENT_PERMISSIONS', 'This sign-in change is not allowed', 403, { requestId, details: { reason, ...extra } });

  const mint = async (q: { tenant_id: string; user_id: string; consumer: string }): Promise<OrgSignInMintV1 | null> => {
    const membership = await identityRepo.findMembership({ user_id: q.user_id, tenant_id: q.tenant_id });
    if (membership === null) return null;
    const base = { tenant_id: q.tenant_id, user_id: q.user_id };
    const requirement = requiredCapabilityForConsumer(q.consumer);
    if (requirement.kind === 'unsupported') return { status: 'not_supported', ...base };
    if (requirement.kind === 'capability') {
      let capabilities: ReadonlySet<string>;
      try {
        capabilities = await entitlements.getCapabilities(q.tenant_id);
      } catch {
        return { status: 'not_entitled', ...base };
      }
      if (!capabilities.has(requirement.capability)) return { status: 'not_entitled', ...base };
    }
    const site_id = await roles.findActiveMembershipSite({ user_id: q.user_id, tenant_id: q.tenant_id });
    const scopes =
      site_id === null
        ? await roles.getScopesByUserAndTenant({ user_id: q.user_id, tenant_id: q.tenant_id })
        : await roles.getScopesByUserTenantAndSite({ user_id: q.user_id, tenant_id: q.tenant_id, site_id });
    const all =
      q.consumer === 'sign'
        ? [...new Set([...scopes, ...(await roles.getSignCustomRoleScopes({ user_id: q.user_id, tenant_id: q.tenant_id, ...(site_id !== null ? { site_id } : {}) }))])]
        : scopes;
    const authz_version = await versions.getCurrentVersion({ tenant_id: q.tenant_id, principal_id: q.user_id });
    return { status: 'ok', ...base, site_id, scopes: all, authz_version };
  };

  const org: OrgSignInDirectory = {
    userById: async (id) => {
      const u = await identityRepo.findUserById(id);
      return u === null ? null : { user_id: String(u['id']), email: u['email'] as string, is_active: u['is_active'] as boolean };
    },
    userByEmail: async (email) => {
      const u = await identity.findUserByEmail(normalizeEmail(email));
      return u === null ? null : { user_id: String(u['id']), email: u['email'] as string, is_active: u['is_active'] as boolean };
    },
    tenantsOfUser: async (user_id) => {
      const rows = await tenants.getTenantsByUser({ user_id });
      return { user_id, tenants: rows.map((t) => ({ tenant_id: t['id'] as string, kind: t['kind'] as string, status: t['status'] as string })) };
    },
    mint,
    hostBySlug: async (slug) => {
      const t = await tenants.findActiveBySlug(slug);
      return t === null ? null : { tenant_id: t['id'] as string, identity_provider: (t['identity_provider'] as string | null | undefined) ?? null };
    },
    idpPolicy: async (req) => {
      if (req.tenant_id !== null && !(await policy.isActiveMember(req.user_id, req.tenant_id))) throw refused(req.request_id, 'tenant_not_member');
      return (await policy.decide({
        user_id: req.user_id,
        tenant_id: req.tenant_id,
        idp: req.idp,
        linking: req.linking,
        recorded_idps: req.recorded_idps,
        has_unrecorded_link: req.has_unrecorded_link,
      })) as Awaited<ReturnType<OrgSignInDirectory['idpPolicy']>>;
    },
    // S4b part 2 — the account-link facts (no account-link interaction in these unit suites: fail closed).
    linkAttachPolicy: async (req) => ({ user_id: req.user_id, active: false, account_email: null, idp_permitted: false }),
    activateAccepted: async (req) => {
      const r = await identity.activateAcceptedMembershipsOnSession({ user_id: req.user_id });
      return { user_id: req.user_id, activated: r['activated'] as number };
    },
    transitionTenantStatus: async (req) => {
      const p = ORG_TENANT_STATUS_TRANSITION_CALLER_POLICY_V1.auth;
      if (p === undefined) throw refused(req.request_id, 'caller_has_no_status_policy', { caller: 'auth' });
      if (!p.to.includes(req.to) || !isTenantStatus(req.to) || !p.sources.includes(req.source)) throw refused(req.request_id, 'transition_not_allowed', { to: req.to, source: req.source });
      const tenant = await tenantRepo.findById(req.tenant_id);
      if (!p.from.includes(tenant.status)) return { tenant_id: req.tenant_id, status: tenant.status, changed: false };
      const membership = await identityRepo.findMembership({ user_id: req.user_id, tenant_id: req.tenant_id });
      if (membership === null || membership['is_active'] !== true) throw refused(req.request_id, 'membership_not_active');
      const keys = await identityRepo.findRoleKeysForMembership(membership['id'] as string);
      if (!keys.some((k) => p.requires_any_held.includes(k) && TENANT_ACTIVATING_OWNER_ROLE_KEYS.includes(k))) throw refused(req.request_id, 'owner_role_required');
      const r = await tenants.transitionTenantStatus({
        tenant_id: req.tenant_id,
        to: req.to,
        actor_id: SYSTEM_SERVICE_ACCOUNT_ID,
        actor_type: p.actor_type,
        source: req.source,
        request_id: req.request_id,
        related: { membershipId: membership['id'], userId: req.user_id },
      });
      return { tenant_id: req.tenant_id, status: req.to, changed: r['changed'] as boolean };
    },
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

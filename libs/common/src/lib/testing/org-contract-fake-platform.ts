import { createHash, randomUUID } from 'node:crypto';

import type {
  OrgDomainClaimOperatorViewV1,
  OrgPlatformCommands,
  OrgPlatformConsole,
  OrgPlatformDashboardV1,
  OrgPlatformTenantListRowV1,
} from '@aramo/org-connections';

import { orgFakeRefusal, type FakeTenant, type InMemoryOrgService } from './org-contract-fake.js';

// TEST SUPPORT ONLY — Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 + R-4 + D-7 (a), R-8.
//
// platform-admin's ORG_PLATFORM_CONSOLE (reads) and ORG_PLATFORM_COMMANDS (writes) over the shared contract
// fake's in-memory state (org-contract-fake.ts). The commercial commands (role change, platform-owner
// bootstrap) are the CCP's: a spec that applies them binds COMMERCIAL_ROLE_CHANGE_COMMAND itself, and passes
// `commercial` here when it wants ORG_PLATFORM_COMMANDS to forward them.

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

function listRow(t: FakeTenant): OrgPlatformTenantListRowV1 {
  return {
    id: t.tenant_id,
    name: t.name,
    kind: t.kind,
    slug: t.slug,
    status: t.status,
    status_reason_code: t.status_reason_code,
    status_changed_at: t.status_changed_at.toISOString(),
    is_active: t.is_active,
    created_at: t.created_at.toISOString(),
    activated_at: iso(t.activated_at),
    suspended_at: iso(t.suspended_at),
  };
}

/** ORG_PLATFORM_CONSOLE over the fake. */
export function fakeOrgPlatformConsole(org: InMemoryOrgService): OrgPlatformConsole {
  const tenant = (id: string): FakeTenant | undefined => org.tenants.get(id);
  const emailTaken = (email: string): boolean => [...org.users.values()].some((u) => u.email.toLowerCase() === email.trim().toLowerCase());
  return {
    me: async (q) => {
      org.calls.push({ port: 'platformConsole', method: 'me', args: q });
      const u = org.users.get(q.user_id);
      const t = tenant(q.tenant_id);
      const m = org.memberships.find((x) => x.tenant_id === q.tenant_id && x.user_id === q.user_id && x.is_active);
      if (u === undefined || t === undefined || m === undefined) return null;
      return { user_id: u.user_id, tenant_id: t.tenant_id, email: u.email, display_name: u.display_name, tenant_name: t.name, tenant_display_name: t.display_name, role_keys: [...m.role_keys] };
    },
    tenants: async (q) => {
      org.calls.push({ port: 'platformConsole', method: 'tenants', args: q });
      const needle = q.q?.trim().toLowerCase();
      const rows = [...org.tenants.values()]
        .filter((t) => q.status === undefined || t.status === q.status)
        .filter((t) => needle === undefined || needle.length === 0 || t.name.toLowerCase().includes(needle) || (t.slug ?? '').includes(needle))
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
        .map(listRow);
      return { tenants: rows };
    },
    dashboard: async (): Promise<OrgPlatformDashboardV1> => {
      org.calls.push({ port: 'platformConsole', method: 'dashboard', args: {} });
      const counts = new Map<string, number>();
      for (const t of org.tenants.values()) counts.set(t.status, (counts.get(t.status) ?? 0) + 1);
      return {
        status_counts: [...counts.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([status, count]) => ({ status, count })),
        onboarding: [...org.tenants.values()]
          .filter((t) => t.status === 'PROVISIONED')
          .map((t) => ({ tenant_id: t.tenant_id, name: t.name, created_at: t.created_at.toISOString(), invited: t.owner_invite_sent })),
        recent_activity: org.auditEvents
          .filter((e) => e.event_type.startsWith('tenant.'))
          .slice()
          .reverse()
          .map((e) => ({
            event_type: e.event_type,
            tenant_id: e.tenant_id,
            tenant_name: e.tenant_id === null ? null : (tenant(e.tenant_id)?.name ?? null),
            actor_type: e.actor_type,
            reason_code: typeof e.event_payload['reason_code'] === 'string' ? e.event_payload['reason_code'] : null,
            created_at: e.created_at.toISOString(),
          })),
      };
    },
    tenantDetail: async (q) => {
      org.calls.push({ port: 'platformConsole', method: 'tenantDetail', args: q });
      const t = tenant(q.tenant_id);
      if (t === undefined) return null;
      return {
        tenant: {
          id: t.tenant_id,
          name: t.name,
          is_active: t.is_active,
          created_at: t.created_at.toISOString(),
          updated_at: t.updated_at.toISOString(),
          identity_provider: t.identity_provider,
          status: t.status,
          kind: t.kind,
          slug: t.slug,
        },
      };
    },
    tenantAudit: async (q) => {
      org.calls.push({ port: 'platformConsole', method: 'tenantAudit', args: q });
      if (tenant(q.tenant_id) === undefined) return null;
      const events = org.auditEvents
        .filter((e) => e.tenant_id === q.tenant_id && e.event_type.startsWith('tenant.'))
        .slice()
        .reverse()
        .map((e) => ({ event_type: e.event_type, created_at: e.created_at.toISOString(), actor_type: e.actor_type, actor_id: e.actor_id, event_payload: { ...e.event_payload } }));
      return { tenant_id: q.tenant_id, events };
    },
    tenantDomain: async (q) => {
      org.calls.push({ port: 'platformConsole', method: 'tenantDomain', args: q });
      return tenant(q.tenant_id) === undefined ? null : (org.domainClaims.get(q.tenant_id) ?? { tenant_id: q.tenant_id, domain_claim: null, exceptions: [] });
    },
    ownerInvite: async (q) => {
      org.calls.push({ port: 'platformConsole', method: 'ownerInvite', args: q });
      const t = tenant(q.tenant_id);
      if (t === undefined) return null;
      const owner = org.ownerOf(t.tenant_id);
      const u = owner === null ? undefined : org.users.get(owner);
      return { tenant_id: t.tenant_id, status: t.status, owner: u === undefined ? null : { user_id: u.user_id, email: u.email }, owner_invite_sent: t.owner_invite_sent };
    },
    tenantsByIds: async (ids) => {
      org.calls.push({ port: 'platformConsole', method: 'tenantsByIds', args: ids });
      return [...new Set(ids)]
        .map((id) => tenant(id))
        .filter((t): t is FakeTenant => t !== undefined)
        .map((t) => ({ tenant_id: t.tenant_id, name: t.name, display_name: t.display_name, slug: t.slug, kind: t.kind, status: t.status }));
    },
    usersByIds: async (ids) => {
      org.calls.push({ port: 'platformConsole', method: 'usersByIds', args: ids });
      return [...new Set(ids)]
        .map((id) => org.users.get(id))
        .filter((u) => u !== undefined)
        .map((u) => ({ user_id: u.user_id, email: u.email, display_name: u.display_name }));
    },
    operators: async (q) => {
      org.calls.push({ port: 'platformConsole', method: 'operators', args: q });
      const want = q.user_ids === null ? null : new Set(q.user_ids);
      const ids = [...new Set(org.memberships.filter((m) => m.tenant_id === q.tenant_id && m.site_id === null && m.is_active && m.role_keys.length > 0).map((m) => m.user_id))]
        .filter((id) => org.users.get(id)?.is_active !== false)
        .filter((id) => want === null || want.has(id))
        .sort();
      return { tenant_id: q.tenant_id, operators: ids.map((user_id) => ({ user_id, role_keys: org.roleKeysOf(q.tenant_id, user_id), scope_keys: org.scopesOf(q.tenant_id, user_id) })) };
    },
    provisionPrecheck: async (req) => {
      org.calls.push({ port: 'platformConsole', method: 'provisionPrecheck', args: req });
      if ([...org.tenants.values()].some((t) => t.name.toLowerCase() === req.name.trim().toLowerCase())) throw orgFakeRefusal('TENANT_ALREADY_EXISTS', 'A tenant with this name already exists', 409, {}, req.request_id);
      if (req.slug !== null && [...org.tenants.values()].some((t) => t.slug === req.slug)) throw orgFakeRefusal('VALIDATION_ERROR', 'This subdomain is not available', 409, { reason: 'subdomain_unavailable' }, req.request_id);
      if (emailTaken(req.owner_email)) throw orgFakeRefusal('INVITATION_ALREADY_EXISTS', 'This email cannot be used', 409, {}, req.request_id);
      return { passed: true };
    },
    invitePrecheck: async (req) => {
      org.calls.push({ port: 'platformConsole', method: 'invitePrecheck', args: req });
      const u = [...org.users.values()].find((x) => x.email.toLowerCase() === req.email.trim().toLowerCase());
      if (u === undefined) return { tenant_id: req.tenant_id, ownership: 'unregistered', user_id: null, membership_id: null, same_role_set: null };
      const m = org.memberships.find((x) => x.tenant_id === req.tenant_id && x.user_id === u.user_id && x.site_id === null);
      if (m === undefined) return { tenant_id: req.tenant_id, ownership: 'other_tenant', user_id: null, membership_id: null, same_role_set: null };
      const same = [...m.role_keys].sort().join(',') === [...req.role_keys].sort().join(',');
      return { tenant_id: req.tenant_id, ownership: 'same_tenant', user_id: u.user_id, membership_id: m.membership_id, same_role_set: same };
    },
    personalReviewEvidence: async (ids) => {
      org.calls.push({ port: 'platformConsole', method: 'personalReviewEvidence', args: ids });
      return [...new Set(ids)].map((id) => {
        const t = tenant(id);
        const owner = org.ownerOf(id);
        return { tenant_id: id, tenant_name: t?.name ?? null, tenant_status: t?.status ?? null, owner_email: owner === null ? null : (org.users.get(owner)?.email ?? null), geo: null, risk_points: null, decision: null, signals: [] };
      });
    },
    issuePersonalInvite: async (req) => {
      org.calls.push({ port: 'platformConsole', method: 'issuePersonalInvite', args: req });
      const code = randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase();
      org.personalInvites.push({ email: req.email, code_hash: createHash('sha256').update(code).digest('hex'), issued_by: req.issued_by });
      return { code, email: req.email, expires_at: new Date(org.now().getTime() + 14 * 86_400_000).toISOString() };
    },
  };
}

/** ORG_PLATFORM_COMMANDS over the fake (caller `platform`). */
export function fakeOrgPlatformCommands(
  org: InMemoryOrgService,
  commercial: Partial<Pick<OrgPlatformCommands, 'applyCommercialRoleChange' | 'bootstrapPlatformOwner'>> = {},
): OrgPlatformCommands {
  const tenantOr404 = (id: string, request_id: string): FakeTenant => {
    const t = org.tenants.get(id);
    if (t === undefined) throw orgFakeRefusal('NOT_FOUND', 'The tenant was not found', 404, { reason: 'tenant_not_found' }, request_id);
    return t;
  };
  const audit = (tenant_id: string, actor_id: string, event_type: string, event_payload: Record<string, unknown>, request_id: string): void => {
    org.auditEvents.push({ id: randomUUID(), caller: 'platform', tenant_id, actor_type: 'user', actor_id, event_type, subject_id: tenant_id, event_payload, request_id, created_at: org.now() });
  };
  const domainView = (tenant_id: string): OrgDomainClaimOperatorViewV1 => org.domainClaims.get(tenant_id) ?? { tenant_id, domain_claim: null, exceptions: [] };
  return {
    applyCommercialRoleChange: async (req) => {
      org.calls.push({ port: 'platformCommands', method: 'applyCommercialRoleChange', args: req });
      if (commercial.applyCommercialRoleChange === undefined) throw new Error('the commercial role change is the CCP command: pass `commercial.applyCommercialRoleChange`');
      return commercial.applyCommercialRoleChange(req);
    },
    bootstrapPlatformOwner: async (req) => {
      org.calls.push({ port: 'platformCommands', method: 'bootstrapPlatformOwner', args: req });
      if (commercial.bootstrapPlatformOwner === undefined) throw new Error('the platform-owner bootstrap is the CCP command: pass `commercial.bootstrapPlatformOwner`');
      return commercial.bootstrapPlatformOwner(req);
    },
    provisionTenant: async (req) => {
      org.calls.push({ port: 'platformCommands', method: 'provisionTenant', args: req });
      if ([...org.tenants.values()].some((t) => t.name.toLowerCase() === req.name.trim().toLowerCase())) throw orgFakeRefusal('TENANT_ALREADY_EXISTS', 'A tenant with this name already exists', 409, {}, req.request_id);
      const tenant_id = randomUUID();
      org.seedTenant({ tenant_id, name: req.name, kind: req.kind, slug: req.slug, status: 'PROVISIONED', owner_invite_sent: req.invitation_sent, capabilities: req.capabilities });
      const owner_user_id = randomUUID();
      org.seedUser({ user_id: owner_user_id, tenant_id, email: req.owner_email, display_name: req.owner_display_name, cognito_sub: req.provider_subject });
      const m = org.seedMembership({ tenant_id, user_id: owner_user_id, role_keys: ['tenant_owner'], invite_status: req.invitation_sent ? 'INVITED' : 'ACTIVE' });
      audit(tenant_id, req.actor_user_id, 'tenant.provisioned', { kind: req.kind }, req.request_id);
      return { tenant_id, kind: req.kind, owner_user_id, membership_id: m.membership_id };
    },
    deactivateTenant: async (req) => {
      org.calls.push({ port: 'platformCommands', method: 'deactivateTenant', args: req });
      const t = tenantOr404(req.tenant_id, req.request_id);
      t.is_active = false;
      t.updated_at = org.now();
      audit(t.tenant_id, req.actor_user_id, 'tenant.deactivated', { reason: req.reason }, req.request_id);
      return { tenant_id: t.tenant_id, deactivated: true };
    },
    transitionTenantLifecycle: async (req) => {
      org.calls.push({ port: 'platformCommands', method: 'transitionTenantLifecycle', args: req });
      const t = tenantOr404(req.tenant_id, req.request_id);
      const from = t.status;
      if (from === req.to) return { tenant_id: t.tenant_id, from, to: req.to, changed: false };
      if (from === 'CLOSED') throw orgFakeRefusal('VALIDATION_ERROR', 'A closed tenant cannot change status', 409, { reason: 'illegal_transition', from, to: req.to }, req.request_id);
      const at = org.now();
      t.status = req.to;
      t.status_changed_at = at;
      t.status_reason_code = req.reason_code;
      if (req.to === 'SUSPENDED') t.suspended_at = at;
      if (req.to === 'ACTIVE') t.activated_at = at;
      if (req.to === 'CLOSED') t.closed_at = at;
      audit(t.tenant_id, req.actor_user_id, `tenant.${req.to.toLowerCase()}`, { from, to: req.to, reason_code: req.reason_code, reason_text: req.reason_text }, req.request_id);
      return { tenant_id: t.tenant_id, from, to: req.to, changed: true };
    },
    setTenantSubdomain: async (req) => {
      org.calls.push({ port: 'platformCommands', method: 'setTenantSubdomain', args: req });
      const t = tenantOr404(req.tenant_id, req.request_id);
      if ([...org.tenants.values()].some((x) => x.slug === req.subdomain && x.tenant_id !== t.tenant_id)) throw orgFakeRefusal('VALIDATION_ERROR', 'This subdomain is not available', 409, { reason: 'subdomain_unavailable' }, req.request_id);
      t.slug = req.subdomain;
      return { subdomain: t.slug, host: `${t.slug}.aramo.ai`, suggestion: null, can_set: false };
    },
    recordOwnerInviteSent: async (req) => {
      org.calls.push({ port: 'platformCommands', method: 'recordOwnerInviteSent', args: req });
      const t = tenantOr404(req.tenant_id, req.request_id);
      t.owner_invite_sent = true;
      audit(t.tenant_id, req.actor_user_id, 'tenant.owner_invite_sent', { reason: req.reason, owner_user_id: req.owner_user_id }, req.request_id);
      return { tenant_id: t.tenant_id, recorded: true };
    },
    createUser: async (req) => {
      org.calls.push({ port: 'platformCommands', method: 'createUser', args: req });
      tenantOr404(req.tenant_id, req.request_id);
      if ([...org.users.values()].some((u) => u.email.toLowerCase() === req.email.trim().toLowerCase())) throw orgFakeRefusal('INVITATION_ALREADY_EXISTS', 'This email cannot be used', 409, {}, req.request_id);
      const user_id = randomUUID();
      org.seedUser({ user_id, tenant_id: req.tenant_id, email: req.email, display_name: req.display_name, cognito_sub: req.provider_subject });
      const m = org.seedMembership({ tenant_id: req.tenant_id, user_id, role_keys: [...req.role_keys], invite_status: 'INVITED' });
      return { tenant_id: req.tenant_id, user_id, membership_id: m.membership_id };
    },
    rejectCrossTenantInvitation: async (req) => {
      org.calls.push({ port: 'platformCommands', method: 'rejectCrossTenantInvitation', args: req });
      throw orgFakeRefusal('INVITATION_ALREADY_EXISTS', 'This email cannot be used', 409, {}, req.request_id);
    },
    releaseDomainClaim: async (req) => {
      org.calls.push({ port: 'platformCommands', method: 'releaseDomainClaim', args: req });
      const v = domainView(req.tenant_id);
      const next: OrgDomainClaimOperatorViewV1 = { ...v, domain_claim: v.domain_claim === null ? null : { ...v.domain_claim, claim: 'RELEASED', reason: req.reason } };
      org.domainClaims.set(req.tenant_id, next);
      return next;
    },
    promoteDomainClaim: async (req) => {
      org.calls.push({ port: 'platformCommands', method: 'promoteDomainClaim', args: req });
      const v = domainView(req.tenant_id);
      const next: OrgDomainClaimOperatorViewV1 = { ...v, domain_claim: v.domain_claim === null ? null : { ...v.domain_claim, claim: 'AUTHORITATIVE', expires_at: null } };
      org.domainClaims.set(req.tenant_id, next);
      const t = org.tenants.get(req.tenant_id);
      if (t !== undefined) t.domain_authoritative = true;
      return next;
    },
    grantDomainException: async (req) => {
      org.calls.push({ port: 'platformCommands', method: 'grantDomainException', args: req });
      const v = domainView(req.tenant_id);
      const next: OrgDomainClaimOperatorViewV1 = {
        ...v,
        exceptions: [
          ...v.exceptions,
          { id: randomUUID(), domain: v.domain_claim?.domain ?? '', justification: req.justification, evidence_ref: req.evidence_ref, granted_by_user_id: req.actor_user_id, granted_at: org.now().toISOString(), revoked_by_user_id: null, revoked_at: null },
        ],
      };
      org.domainClaims.set(req.tenant_id, next);
      return next;
    },
    revokeDomainException: async (req) => {
      org.calls.push({ port: 'platformCommands', method: 'revokeDomainException', args: req });
      const v = domainView(req.tenant_id);
      const next: OrgDomainClaimOperatorViewV1 = {
        ...v,
        exceptions: v.exceptions.map((e) => (e.revoked_at === null ? { ...e, revoked_by_user_id: req.actor_user_id, revoked_at: org.now().toISOString() } : e)),
      };
      org.domainClaims.set(req.tenant_id, next);
      return next;
    },
  };
}


import { describe, expect, it } from 'vitest';

import { AramoError } from '../lib/errors/aramo-error.js';
import { InMemoryOrgService } from '../lib/testing/org-contract-fake.js';
import { fakeOrgPlatformCommands, fakeOrgPlatformConsole } from '../lib/testing/org-contract-fake-platform.js';
import { FakePrivacyStore, fakeOrgPrivacyRequests } from '../lib/testing/org-contract-fake-privacy.js';

// D-7(b) (LOCKED) R-8 (S7) — the shared org contract fake keeps the rules consumers rely on.

const T = '01900000-0000-7000-8000-000000000001';
const U = '01900000-0000-7000-8000-0000000000a1';
const V = '01900000-0000-7000-8000-0000000000a2';

function world(): InMemoryOrgService {
  const org = new InMemoryOrgService({ portalScopes: ['portal:self'] });
  org.defineRoles({ recruiter: ['talent:read', 'talent:write'], esign_sender: ['esign:send'] });
  org.seedTenant({ tenant_id: T, name: 'Acme', slug: 'acme', capabilities: ['sign'] });
  org.seedMember({ tenant_id: T, user_id: U, role_keys: ['recruiter', 'tenant_owner'], email: 'u@acme.test', display_name: 'U' });
  return org;
}

describe('R-1 — effective authorization', () => {
  it('ok with the RBAC union at the current version; stale after a bump; unresolvable when unavailable', async () => {
    const org = world();
    const input = { tenant_id: T, principal_id: U, consumer_type: 'recruiter', token_authz_version: 1 };
    expect(await org.authorization.resolve(input)).toEqual({ status: 'ok', scopes: ['talent:read', 'talent:write'] });
    org.bumpAuthzVersion(T, U);
    expect(await org.authorization.resolve(input)).toEqual({ status: 'stale' });
    expect(await org.authorization.resolveCurrent(input)).toEqual({ status: 'ok', scopes: ['talent:read', 'talent:write'] });
    org.unavailable = true;
    expect(await org.authorization.resolve({ ...input, token_authz_version: 2 })).toEqual({ status: 'unresolvable' });
  });

  it('portal is fixed at version 1; sign adds custom role scopes and passes the live capability to the policy hook', async () => {
    const seen: boolean[] = [];
    const org = new InMemoryOrgService({ consumerScopes: (q) => (seen.push(q.tenantHasEsign), q.scopes) });
    org.seedTenant({ tenant_id: T, capabilities: ['sign'] });
    org.seedMember({ tenant_id: T, user_id: U, scopes: ['esign:read'] });
    org.seedSignCustomRole({ tenant_id: T, name: 'Reviewer', scope_keys: ['sign:review'], member_user_ids: [U] });
    expect(await org.authorization.resolve({ tenant_id: T, principal_id: U, consumer_type: 'portal', token_authz_version: 2 })).toEqual({ status: 'stale' });
    expect(await org.authorization.resolve({ tenant_id: T, principal_id: U, consumer_type: 'sign', token_authz_version: 1 })).toEqual({ status: 'ok', scopes: ['esign:read', 'sign:review'], capabilities: ['sign'] });
    expect(seen).toEqual([true]);
  });
});

describe('R-3 — reads', () => {
  it('answers users, tenants, memberships, roster, visibility and tenant status from the seeded state', async () => {
    const org = world();
    org.seedMember({ tenant_id: T, user_id: V, role_keys: ['esign_sender'], display_name: 'V' });
    org.addManagementEdge(T, U, V);
    const team = org.seedTeam({ tenant_id: T, member_user_ids: [U] });
    expect((await org.directory.user({ tenant_id: T, user_id: U }))?.email).toBe('u@acme.test');
    expect(await org.directory.user({ tenant_id: '01900000-0000-7000-8000-000000000999', user_id: U })).toBeNull();
    const t = await org.directory.tenantBySlug({ slug: 'acme' });
    expect(t?.owner_user_id).toBe(U);
    expect(t?.organization_name).toBe('Acme');
    expect((await org.directory.membership({ tenant_id: T, user_id: U }))?.role_keys).toEqual(['recruiter', 'tenant_owner']);
    expect((await org.directory.tenantUsers({ tenant_id: T, limit: 1 })).next_cursor).toBe('1');
    expect((await org.directory.seats({ tenant_id: T, product: 'sign' })).used).toBe(2);
    expect(await org.directory.visibility({ tenant_id: T, principal_id: U, max_depth: 10 })).toEqual({ tenant_id: T, principal_id: U, report_user_ids: [V], team_ids: [team.team_id] });
    expect(await org.tenantStatus.findLifecycleById(T)).toEqual({ id: T, status: 'ACTIVE', is_active: true });
  });
});

describe('R-4 — commands', () => {
  it('roles/replace writes, bumps the version and audits; an unknown membership is refused', async () => {
    const org = world();
    const r = await org.commands('commerce').replaceRoles({ tenant_id: T, user_id: U, role_keys: ['tenant_owner'], actor: { actor_type: 'user', actor_id: U }, request_id: 'r1' });
    expect(r.changed).toBe(true);
    expect(org.authzVersion(T, U)).toBe(2);
    expect(org.auditOf('identity.membership.roles_replaced')).toHaveLength(1);
    await expect(org.commands('commerce').replaceRoles({ tenant_id: T, user_id: V, role_keys: [], actor: { actor_type: 'system', actor_id: null }, request_id: 'r2' })).rejects.toBeInstanceOf(AramoError);
  });

  it('platform provisioning, lifecycle and console reads agree', async () => {
    const org = world();
    const cmd = fakeOrgPlatformCommands(org);
    const con = fakeOrgPlatformConsole(org);
    const p = await cmd.provisionTenant({ name: 'Beta', owner_email: 'o@beta.test', owner_display_name: null, provider_subject: 'sub', kind: 'BUSINESS', slug: null, invitation_sent: true, capabilities: ['sign'], actor_user_id: U, request_id: 'p1' });
    expect((await con.tenantDetail({ tenant_id: p.tenant_id }))?.tenant.status).toBe('PROVISIONED');
    expect((await cmd.transitionTenantLifecycle({ tenant_id: p.tenant_id, to: 'SUSPENDED', actor_user_id: U, reason_code: null, reason_text: null, retention_policy_code: null, close_at: null, request_id: 'p2' })).changed).toBe(true);
    expect((await con.tenantAudit({ tenant_id: p.tenant_id }))?.events.map((e) => e.event_type)).toEqual(['tenant.suspended', 'tenant.provisioned']);
    expect((await con.ownerInvite({ tenant_id: p.tenant_id }))?.owner?.email).toBe('o@beta.test');
  });

  it('privacy: create, caller event list, transition and account retirement', async () => {
    const org = world();
    const store = new FakePrivacyStore();
    const sign = fakeOrgPrivacyRequests(org, 'sign', store);
    const r = await sign.create({ product: 'SIGN', request_type: 'DELETION', subject_kind: 'ACCOUNT_HOLDER', channel: 'IN_APP', subject_user_id: U, subject_tenant_id: T, actor: { actor_type: 'SUBJECT', actor_id: U }, request_id: 'q1' });
    await expect(sign.recordEvent({ id: r.id, event_type: 'NOTE', actor: { actor_type: 'SYSTEM', actor_id: null }, request_id: 'q2' })).rejects.toBeInstanceOf(AramoError);
    expect((await sign.transition({ id: r.id, to: 'EXECUTING', actor: { actor_type: 'SYSTEM', actor_id: null }, request_id: 'q3' })).status).toBe('EXECUTING');
    expect((await fakeOrgPrivacyRequests(org, 'platform', store).list({ by: 'executing', product: 'SIGN', request_id: 'q4' })).items).toHaveLength(1);
    expect(await sign.retireAccount({ id: r.id, step: 'deactivate', request_id: 'q5' })).toEqual({ id: r.id, step: 'deactivate', memberships_deactivated: 1, users_deactivated: 1 });
    expect(await org.authorization.resolve({ tenant_id: T, principal_id: U, consumer_type: 'recruiter', token_authz_version: 1 })).toEqual({ status: 'ok', scopes: [] });
  });

  it('privacy: the WEB request from an email proof — the reference format, the copied contact, the proof linked; a reload answers the same request', async () => {
    const org = world();
    const store = new FakePrivacyStore();
    const sign = fakeOrgPrivacyRequests(org, 'sign', store);
    const issued = await sign.issueProof({ email: 'Web@Acme.test', request_type: 'DELETION', product: 'SIGN', request_id: 'w1' });
    const fresh = await sign.consumeProof({ token: issued.token, request_id: 'w2' });
    expect(fresh).toMatchObject({ kind: 'fresh', proof_id: issued.proof_id, email: 'web@acme.test' });
    // Consumed but not yet linked: no request to answer.
    expect(await sign.consumeProof({ token: issued.token, request_id: 'w3' })).toEqual({ kind: 'none' });
    const r = await sign.create({ product: 'SIGN', request_type: 'DELETION', subject_kind: 'GUEST_SIGNER', channel: 'WEB', email_proof_id: issued.proof_id, actor: { actor_type: 'SYSTEM', actor_id: null }, request_id: 'w4' });
    expect(r.reference).toMatch(/^PR-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(store.requests.get(r.id)?.contact_email).toBe('web@acme.test');
    expect(await sign.consumeProof({ token: issued.token, request_id: 'w5' })).toEqual({ kind: 'repeat', request_id: r.id });
    // A linked proof starts no second request.
    await expect(sign.create({ product: 'SIGN', request_type: 'DELETION', subject_kind: 'GUEST_SIGNER', channel: 'WEB', email_proof_id: issued.proof_id, actor: { actor_type: 'SYSTEM', actor_id: null }, request_id: 'w6' })).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe('COMMERCE_PLAN_ACCESS (F-14, shared tenant state)', () => {
  it("answers the tenant's seeded capabilities (an unknown tenant has none); fails closed when commerce is unavailable", async () => {
    const org = world();
    org.grantCapability(T, 'core');
    expect([...(await org.planAccess.getCapabilities(T))].sort()).toEqual(['core', 'sign']);
    expect((await org.planAccess.getCapabilities(V)).size).toBe(0);
    expect(await org.planAccess.listTenantIdsWithCapability('sign')).toEqual([T]);
    org.unavailable = true; // org down does not take commerce down
    expect((await org.planAccess.getCapabilities(T)).has('sign')).toBe(true);
    org.unavailable = false;
    org.commerceUnavailable = true;
    await expect(org.planAccess.getCapabilities(T)).rejects.toMatchObject({ statusCode: 503, code: 'COMMERCE_SERVICE_UNAVAILABLE' });
  });

  it('a grant adds to the same set R-1 reads; a held capability is already_held', async () => {
    const org = world();
    expect(await org.planAccess.grantCapabilities({ tenant_id: T, capabilities: ['ats', 'sign'], granted_source: 'SIGNUP' })).toEqual({ granted: ['ats'], already_held: ['sign'], withheld_revoked: [] });
    expect([...(await org.planAccess.getCapabilities(T))].sort()).toEqual(['ats', 'sign']);
  });
});

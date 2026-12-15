import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';
import { ORG_IDENTITY_DIRECTORY, OrgIdentityDirectoryHttpClient, type OrgMembershipV1, type OrgTenantV1, type OrgUserV1 } from '@aramo/org-connections';

import {
  SignOrgDirectoryModule,
  activeRoleKeysOf,
  signOrgDirectoryUnavailable,
  signTenantOf,
  signUserNames,
  tenantOwnerEmail,
} from '../app/org-directory/sign-org-directory.js';
import { templateGrantsOf } from '../app/sender/template-authority.js';
import { SmsConsentFacts } from '../app/messaging/sms-consent-rules.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 / S2 — sign-service reads users,
// tenants, memberships, the roster and Sign seats through org-service's read contracts
// (ORG_IDENTITY_DIRECTORY, signed as `sign`). These pin the binding and the Sign-side mappings.

const T = '01900000-0000-7000-8000-00000000d7b1';
const U1 = '01900000-0000-7000-8000-00000000d7c1';
const U2 = '01900000-0000-7000-8000-00000000d7c2';

const user = (user_id: string, over: Partial<OrgUserV1> = {}): OrgUserV1 => ({ user_id, tenant_id: T, email: `${user_id.slice(-4)}@acme.test`, display_name: null, is_active: true, deactivated_at: null, ...over });
const membership = (over: Partial<OrgMembershipV1> = {}): OrgMembershipV1 => ({
  membership_id: 'm1', user_id: U1, tenant_id: T, is_active: true, invite_status: 'ACCEPTED', deactivated_at: null, role_keys: ['tenant_owner'], scopes: ['document_template:author'], ...over,
});
const tenant = (over: Partial<OrgTenantV1> = {}): OrgTenantV1 => ({
  tenant_id: T, kind: 'PERSONAL', status: 'ACTIVE', is_active: true, name: 'h (Personal 1)', display_name: null, legal_name: null, organization_name: 'h (Personal 1)', slug: null,
  legal_hold: false, owner_user_id: U1, created_at: '2026-12-01T00:00:00.000Z',
  profile: { address_line1: null, address_line2: null, city: null, state_province: null, postal_code: null, country_code: null, primary_contact_email: null }, ...over,
});

describe('D-7(b) S2 — the sign-service binding', () => {
  it('ORG_IDENTITY_DIRECTORY is the org-service HTTP client (no in-process identity read)', async () => {
    const m = await Test.createTestingModule({ imports: [SignOrgDirectoryModule] }).compile();
    expect(m.get(ORG_IDENTITY_DIRECTORY)).toBeInstanceOf(OrgIdentityDirectoryHttpClient);
  });

  it('a failed read is 503 ORG_SERVICE_UNAVAILABLE (fail closed)', () => {
    expect(signOrgDirectoryUnavailable('timeout', 'r1')).toMatchObject({ code: 'ORG_SERVICE_UNAVAILABLE', statusCode: 503 });
  });

  it('an unconfigured key fails closed before any request', async () => {
    const fetchFn = vi.fn();
    const c = new OrgIdentityDirectoryHttpClient({ caller: 'sign', env: {}, fetchFn, unavailable: signOrgDirectoryUnavailable });
    await expect(c.user({ tenant_id: T, user_id: U1 })).rejects.toMatchObject({ code: 'ORG_SERVICE_UNAVAILABLE' });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('D-7(b) S2 — the loop sites read users in one batch', () => {
  it('one users/batch read for every id, non-user ids dropped, display name else email', async () => {
    const users = vi.fn(async () => [user(U1, { display_name: 'Ada' }), user(U2)]);
    const names = await signUserNames({ users }, T, [U1, U2, U1, null, 'api-client', undefined]);
    expect(users).toHaveBeenCalledTimes(1);
    expect(users).toHaveBeenCalledWith({ tenant_id: T, user_ids: [U1, U2] }, undefined);
    expect(names).toEqual(new Map([[U1, 'Ada'], [U2, `${U2.slice(-4)}@acme.test`]]));
  });

  it('no ids: no read; a failed read: no names (the per-id reads it replaces each tolerated a failure)', async () => {
    const users = vi.fn(async () => { throw new Error('org down'); });
    expect(await signUserNames({ users }, T, [null])).toEqual(new Map());
    expect(users).not.toHaveBeenCalled();
    expect(await signUserNames({ users }, T, [U1])).toEqual(new Map());
  });
});

describe('D-7(b) S2 — memberships: role keys and template grants', () => {
  it('role keys of an active membership; none for a disabled or missing one', async () => {
    expect(await activeRoleKeysOf({ membership: vi.fn(async () => membership()) }, T, U1)).toEqual(['tenant_owner']);
    expect(await activeRoleKeysOf({ membership: vi.fn(async () => membership({ is_active: false })) }, T, U1)).toEqual([]);
    expect(await activeRoleKeysOf({ membership: vi.fn(async () => null) }, T, U1)).toEqual([]);
  });

  it('template grants are the membership scopes (RoleService.getScopesByUserAndTenant semantics)', async () => {
    const m = (over: Partial<OrgMembershipV1> | null) => ({ membership: vi.fn(async () => (over === null ? null : membership(over))) });
    expect(await templateGrantsOf(m({ scopes: ['document_template:author'] }), U1, T)).toEqual({ author: true, manage: false });
    expect(await templateGrantsOf(m({ scopes: ['document_template:manage'] }), U1, T)).toEqual({ author: false, manage: true });
    // A disabled membership grants nothing (the in-process read filtered Membership.is_active).
    expect(await templateGrantsOf(m({ is_active: false, scopes: ['document_template:manage'] }), U1, T)).toEqual({ author: false, manage: false });
    expect(await templateGrantsOf(m(null), U1, T)).toEqual({ author: false, manage: false });
    expect(await templateGrantsOf(undefined, U1, T)).toEqual({ author: false, manage: false });
  });
});

describe('D-7(b) S2 — tenants', () => {
  it('maps the contract to the Sign tenant (created_at for the young-account rule; organization name)', () => {
    expect(signTenantOf(tenant({ kind: 'BUSINESS', display_name: 'Acme', organization_name: 'Acme', slug: 'acme' }))).toEqual({
      id: T, name: 'h (Personal 1)', is_active: true, status: 'ACTIVE', kind: 'BUSINESS', created_at: '2026-12-01T00:00:00.000Z', display_name: 'Acme', organization_name: 'Acme', slug: 'acme',
    });
  });

  it('the owner email: tenants/by-id owner_user_id then users/by-id; none without an owner', async () => {
    const org = { tenant: vi.fn(async () => tenant()), user: vi.fn(async () => user(U1)) };
    expect(await tenantOwnerEmail(org, T)).toEqual({ user_id: U1, email: `${U1.slice(-4)}@acme.test` });
    expect(org.user).toHaveBeenCalledWith({ tenant_id: T, user_id: U1 }, undefined);
    expect(await tenantOwnerEmail({ tenant: vi.fn(async () => tenant({ owner_user_id: null })), user: vi.fn() }, T)).toBeNull();
  });
});

describe('D-7(b) S2 — SMS consent (users/by-email, DV-4 accepted and narrowed by PO 2026-12-15)', () => {
  it('looks the signer up by email for the envelope tenant and uses only the user id and active flag', async () => {
    const repo = { signerEmail: vi.fn(async () => 'Signer@Example.test'), consentOf: vi.fn(async () => null) };
    // DV-4 narrowed: the answer is { user_id, is_active } only.
    const userByEmail = vi.fn(async () => ({ user_id: U2, is_active: true }));
    const facts = new SmsConsentFacts(repo as never, { userByEmail } as never);
    expect(await facts.consentedNumberOfSigner(T, 's1')).toBeNull();
    expect(userByEmail).toHaveBeenCalledWith({ tenant_id: T, email: 'signer@example.test' });
    expect(repo.consentOf).toHaveBeenCalledWith(U2);
  });

  it('an inactive account or a failed lookup: no number (the sender-typed number is used)', async () => {
    const repo = { signerEmail: vi.fn(async () => 'a@b.test'), consentOf: vi.fn() };
    expect(await new SmsConsentFacts(repo as never, { userByEmail: vi.fn(async () => ({ user_id: U2, is_active: false })) } as never).consentedNumberOfSigner(T, 's1')).toBeNull();
    expect(await new SmsConsentFacts(repo as never, { userByEmail: vi.fn(async () => { throw new Error('org down'); }) } as never).consentedNumberOfSigner(T, 's1')).toBeNull();
    expect(repo.consentOf).not.toHaveBeenCalled();
  });
});

describe('D-7(b) R-4 — sign-service re-raises org-service command refusals unchanged', () => {
  it('a known code keeps its code, status, message and details; an unknown code fails closed as unavailable', async () => {
    const { signOrgCommandRefused } = await import('../app/org-directory/sign-org-directory.js');
    const e = signOrgCommandRefused({ status: 409, code: 'SIGN_CUSTOM_ROLE_CONFLICT', message: 'In use', details: { reason: 'custom_role_in_use' } }, 'r-1');
    expect([e.code, e.statusCode, e.message, e.context]).toEqual(['SIGN_CUSTOM_ROLE_CONFLICT', 409, 'In use', { requestId: 'r-1', details: { reason: 'custom_role_in_use' } }]);
    const u = signOrgCommandRefused({ status: 400, code: 'NOT_A_REAL_CODE', message: 'x', details: {} }, 'r-2');
    expect([u.code, u.statusCode, u.context.details]).toEqual(['ORG_SERVICE_UNAVAILABLE', 503, { reason: 'org_refusal_unknown_code' }]);
  });
});

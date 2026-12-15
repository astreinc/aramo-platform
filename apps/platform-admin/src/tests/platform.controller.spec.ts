import 'reflect-metadata';

import type { AuthContextType } from '@aramo/auth';
import { REQUIRED_SCOPES_KEY } from '@aramo/authorization';
import { fakeOrgPlatformConsole } from '@aramo/common';
import { describe, expect, it } from 'vitest';

import { PlatformController } from '../app/platform/platform.controller.js';
import type { PlatformInvitationService } from '../app/platform/platform-invitation.service.js';

import { newPlatformOrgFake } from './support/org-contract-fake.js';

// PLATFORM-UX-1 B-1a / B-1b — unit proofs for GET /platform/me (caller-only
// identity read) and the additive `slug` on GET /platform/tenants/:tenant_id.
// The HTTP-level scope + tier gates are proven against real Postgres in
// platform-me.integration.spec.ts.

const SENTINEL = '01900000-0000-7000-8000-000000000100';
const CALLER = '019a0000-0000-7000-8000-0000000000c1';
const T = '019a0000-0000-7000-8000-0000000000aa';

const auth = (consumer_type: string, sub = CALLER, tenant_id = SENTINEL) =>
  ({ sub, tenant_id, scopes: ['platform:tenant:read'], consumer_type }) as unknown as AuthContextType;

// D-7(b) (LOCKED) R-3 / S7 — the reads are org contract reads (ORG_PLATFORM_CONSOLE); the controller is bound to the
// shared contract fake (support/org-contract-fake.ts) seeded with the operator, the sentinel tenant and Acme.
// org-service's own specs cover how it builds these answers from the identity rows (R-8).
function build(opts: {
  me?: { email: string; display_name: string | null; role_keys: string[]; tenant_name: string; tenant_display_name: string | null } | null;
  tenant?: boolean;
  slug?: string | null;
} = {}) {
  const org = newPlatformOrgFake();
  const me =
    opts.me === undefined
      ? { email: 'ops@aramo.ai', display_name: 'Ops Person', role_keys: ['super_admin', 'auditor'], tenant_name: 'Aramo Platform', tenant_display_name: null }
      : opts.me;
  org.seedTenant({ tenant_id: SENTINEL, name: me?.tenant_name ?? 'Aramo Platform', display_name: me?.tenant_display_name ?? null });
  if (me !== null) {
    org.seedUser({ user_id: CALLER, tenant_id: SENTINEL, email: me.email, display_name: me.display_name });
    org.seedMembership({ tenant_id: SENTINEL, user_id: CALLER, role_keys: me.role_keys });
  }
  if (opts.tenant !== false) {
    const at = new Date('2026-01-01T00:00:00.000Z');
    org.seedTenant({ tenant_id: T, name: 'Acme', slug: opts.slug === undefined ? 'acme' : opts.slug, created_at: at, updated_at: at });
  }
  const console = fakeOrgPlatformConsole(org);
  const c = new PlatformController({} as unknown as PlatformInvitationService, {} as never, console);
  const calls = (method: string) => org.calls.filter((x) => x.port === 'platformConsole' && x.method === method);
  return { c, org, calls };
}

describe('PlatformController — GET /platform/me (B-1a)', () => {
  it('declares platform:tenant:read', () => {
    const scopes = Reflect.getMetadata(REQUIRED_SCOPES_KEY, PlatformController.prototype.getMe);
    expect(scopes).toEqual(['platform:tenant:read']);
  });

  it("returns the caller's own identity, keyed only by the token sub + tenant_id", async () => {
    const { c, calls } = build();
    const res = await c.getMe(auth('platform'), 'r');
    expect(calls('me')).toHaveLength(1);
    expect(calls('me')[0]?.args).toEqual({ user_id: CALLER, tenant_id: SENTINEL });
    expect(res).toEqual({
      user_id: CALLER,
      email: 'ops@aramo.ai',
      display_name: 'Ops Person',
      tenant_id: SENTINEL,
      tenant_name: 'Aramo Platform',
      // Role KEYS (not display names), sorted.
      role_keys: ['auditor', 'super_admin'],
    });
    // Exactly the six fields: nothing else (no other principal, no scopes).
    expect(Object.keys(res).sort()).toEqual(
      ['display_name', 'email', 'role_keys', 'tenant_id', 'tenant_name', 'user_id'],
    );
  });

  it('prefers the tenant display name when set', async () => {
    const { c } = build({
      me: {
        email: 'ops@aramo.ai',
        display_name: null,
        role_keys: [],
        tenant_name: 'aramo-platform',
        tenant_display_name: 'Aramo Platform Ops',
      },
    });
    const res = await c.getMe(auth('platform'), 'r');
    expect(res.tenant_name).toBe('Aramo Platform Ops');
    expect(res.display_name).toBeNull();
    expect(res.role_keys).toEqual([]);
  });

  it('refuses a non-platform consumer (tier tripwire) before any identity read', async () => {
    const { c, org } = build();
    await expect(c.getMe(auth('recruiter'), 'r')).rejects.toMatchObject({
      code: 'INSUFFICIENT_PERMISSIONS',
      statusCode: 403,
      context: { details: { reason: 'tier_mismatch', consumer_type: 'recruiter' } },
    });
    expect(org.calls).toEqual([]);
  });

  it('404s when the caller has no membership in the token tenant', async () => {
    const { c } = build({ me: null });
    await expect(c.getMe(auth('platform'), 'r')).rejects.toMatchObject({
      code: 'NOT_FOUND',
      statusCode: 404,
    });
  });
});

describe('PlatformController — GET /platform/tenants/:tenant_id slug (B-1b)', () => {
  it('adds slug to the TenantDto shape (additive; every TenantDto field kept)', async () => {
    const { c, calls } = build({ slug: 'acme' });
    const res = await c.getTenant(T, auth('platform'), 'r');
    expect(calls('tenantDetail').map((x) => x.args)).toEqual([{ tenant_id: T }]);
    expect(res.tenant).toEqual({
      id: T,
      name: 'Acme',
      is_active: true,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
      identity_provider: null,
      status: 'ACTIVE',
      kind: 'BUSINESS',
      slug: 'acme',
    });
  });

  it('slug is null for a tenant with no subdomain', async () => {
    const { c } = build({ slug: null });
    const res = await c.getTenant(T, auth('platform'), 'r');
    expect(res.tenant.slug).toBeNull();
  });

  it('404s an unknown tenant (org-service answers no tenant; one read, nothing else)', async () => {
    const { c, org } = build({ tenant: false });
    await expect(c.getTenant(T, auth('platform'), 'r')).rejects.toMatchObject({
      code: 'NOT_FOUND',
      statusCode: 404,
    });
    expect(org.calls.map((x) => x.method)).toEqual(['tenantDetail']);
  });
});

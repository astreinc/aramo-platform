import { describe, expect, it, vi } from 'vitest';

import type { IdentityAuditService } from '../lib/audit/identity-audit.service.js';
import type { DomainClaimService } from '../lib/domain-claim/domain-claim.service.js';
import type { IdentityRepository } from '../lib/identity.repository.js';
import { TenantSubdomainService } from '../lib/tenant-subdomain/tenant-subdomain.service.js';
import { TenantService } from '../lib/tenant.service.js';
import type { TenantRepository } from '../lib/tenant.repository.js';

// SUBDOMAIN-1 (LOCKED) S-2 — the server rule for an organization's Aramo address.

const TENANT = '01900000-0000-7000-8000-000000000001';
const OTHER = '01900000-0000-7000-8000-0000000000b2';
const USER = '01900000-0000-7000-8000-000000000002';

function make(opts: { slug?: string | null; kind?: string; inUse?: boolean; holders?: string[]; setOutcome?: 'set' | 'already_set' | 'taken'; roles?: string[] } = {}) {
  const tenants = {
    findSubdomainState: vi.fn().mockResolvedValue({ slug: opts.slug ?? null, kind: opts.kind ?? 'BUSINESS', allowed_domain: 'manjal.co.in' }),
    isSlugInUse: vi.fn().mockResolvedValue(opts.inUse === true),
    setSlugIfUnset: vi.fn().mockResolvedValue(opts.setOutcome ?? 'set'),
  };
  const claims = { tenantsHoldingLabel: vi.fn().mockResolvedValue(opts.holders ?? []) };
  const identityRepo = {
    findMembership: vi.fn().mockResolvedValue({ id: 'm1', is_active: true }),
    findRoleKeysForMembership: vi.fn().mockResolvedValue(opts.roles ?? ['tenant_owner', 'tenant_admin']),
  };
  const writeEvent = vi.fn().mockResolvedValue(undefined);
  const service = new TenantSubdomainService(
    tenants as unknown as TenantRepository,
    claims as unknown as DomainClaimService,
    identityRepo as unknown as IdentityRepository,
    { writeEvent } as unknown as IdentityAuditService,
  );
  return { service, tenants, claims, writeEvent };
}

const set = (s: TenantSubdomainService, subdomain: string) =>
  s.setOnce({ tenant_id: TENANT, subdomain, actor_id: USER, actor_type: 'user', source: 'owner', request_id: 'rq' });

describe('TenantSubdomainService — availability', () => {
  it('available: well-formed, unused, not another organization’s domain', async () => {
    const { service } = make();
    await expect(service.availability(' Manjal ', TENANT)).resolves.toEqual({ subdomain: 'manjal', available: true, reason: null });
  });

  it('the format rule, the reserved list, taken, and held through a domain', async () => {
    expect((await make().service.availability('ab', TENANT)).reason).toBe('too_short');
    expect((await make().service.availability('sign', TENANT)).reason).toBe('reserved');
    expect((await make({ inUse: true }).service.availability('acme', TENANT)).reason).toBe('subdomain_taken');
    expect((await make({ holders: [OTHER] }).service.availability('acme', TENANT)).reason).toBe('subdomain_held_by_domain');
  });

  it('the organization’s OWN domain does not reserve the address against itself', async () => {
    expect((await make({ holders: [TENANT] }).service.availability('manjal', TENANT)).available).toBe(true);
  });
});

describe('TenantSubdomainService — status and suggestion (never the organization name)', () => {
  it('suggests the registrable name of the tenant’s domain while it has no address', async () => {
    await expect(make().service.status(TENANT, 'rq')).resolves.toEqual({ subdomain: null, host: null, suggestion: 'manjal', can_set: true });
  });

  it('no suggestion when that name is not available; nothing to set once an address exists', async () => {
    expect((await make({ inUse: true }).service.status(TENANT, 'rq')).suggestion).toBeNull();
    await expect(make({ slug: 'astre' }).service.status(TENANT, 'rq')).resolves.toEqual({ subdomain: 'astre', host: 'astre.aramo.ai', suggestion: null, can_set: false });
    expect((await make({ kind: 'PERSONAL' }).service.status(TENANT, 'rq')).can_set).toBe(false);
  });
});

describe('TenantSubdomainService — setOnce', () => {
  it('sets the normalized address once and audits it', async () => {
    const { service, tenants, writeEvent } = make();
    await expect(set(service, 'Manjal')).resolves.toMatchObject({ subdomain: 'manjal', host: 'manjal.aramo.ai', can_set: false });
    expect(tenants.setSlugIfUnset).toHaveBeenCalledWith(TENANT, 'manjal');
    expect(writeEvent).toHaveBeenCalledWith(expect.objectContaining({
      event_type: 'identity.tenant.subdomain.set', tenant_id: TENANT, subject_id: TENANT, payload: { subdomain: 'manjal', source: 'owner' },
    }));
  });

  it('typed refusals: 400 for the format, 409 TENANT_SUBDOMAIN_UNAVAILABLE otherwise; nothing is written', async () => {
    const cases: Array<[Parameters<typeof make>[0], string, number, string]> = [
      [{}, 'x', 400, 'invalid_slug'],
      [{ slug: 'astre' }, 'manjal', 409, 'subdomain_already_set'],
      [{ kind: 'PERSONAL' }, 'manjal', 409, 'subdomain_not_applicable'],
      [{ inUse: true }, 'manjal', 409, 'subdomain_taken'],
      [{ holders: [OTHER] }, 'manjal', 409, 'subdomain_held_by_domain'],
    ];
    for (const [opts, value, status, reason] of cases) {
      const { service, tenants, writeEvent } = make(opts);
      await expect(set(service, value)).rejects.toMatchObject({ statusCode: status, context: { details: expect.objectContaining({ reason }) } });
      expect(tenants.setSlugIfUnset).not.toHaveBeenCalled();
      expect(writeEvent).not.toHaveBeenCalled();
    }
  });

  it('a racing writer: the conditional update reports already_set or taken → the same 409, no audit', async () => {
    for (const outcome of ['already_set', 'taken'] as const) {
      const { service, writeEvent } = make({ setOutcome: outcome });
      await expect(set(service, 'manjal')).rejects.toMatchObject({
        code: 'TENANT_SUBDOMAIN_UNAVAILABLE', context: { details: { reason: outcome === 'taken' ? 'subdomain_taken' : 'subdomain_already_set' } },
      });
      expect(writeEvent).not.toHaveBeenCalled();
    }
  });

  it('isOwner reads the live membership: tenant_admin alone is not the owner', async () => {
    expect(await make().service.isOwner(USER, TENANT)).toBe(true);
    expect(await make({ roles: ['tenant_admin'] }).service.isOwner(USER, TENANT)).toBe(false);
  });
});

describe('TenantService.provisionTenant — SUBDOMAIN-1 S-2', () => {
  function provision(opts: { inUse?: boolean; holders?: string[]; createError?: unknown } = {}) {
    const created = { id: TENANT, name: 'Manjal', is_active: true, created_at: '2026-11-28T00:00:00.000Z', updated_at: '2026-11-28T00:00:00.000Z' };
    const createTenant = opts.createError === undefined ? vi.fn().mockResolvedValue(created) : vi.fn().mockRejectedValue(opts.createError);
    const repo = {
      findByNameCaseInsensitive: vi.fn().mockResolvedValue(null),
      isSlugInUse: vi.fn().mockResolvedValue(opts.inUse === true),
      createTenant,
      withTransaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({})),
    };
    const claims = {
      isDomainHeld: vi.fn().mockResolvedValue(false),
      claimForNewTenant: vi.fn().mockResolvedValue(undefined),
      tenantsHoldingLabel: vi.fn().mockResolvedValue(opts.holders ?? []),
    };
    const service = new TenantService(repo as unknown as TenantRepository, { writeEvent: vi.fn() } as unknown as IdentityAuditService, claims as unknown as DomainClaimService);
    return { service, createTenant, run: () => service.provisionTenant({ name: 'Manjal', owner_email: 'shop@manjal.co.in', actor_user_id: USER, slug: 'Manjal' }) };
  }

  it('creates the organization with its normalized address', async () => {
    const { run, createTenant } = provision();
    await run();
    expect(createTenant).toHaveBeenCalledWith(expect.objectContaining({ slug: 'manjal' }), expect.anything());
  });

  it('a taken or domain-held address is refused before anything is written', async () => {
    for (const [opts, reason] of [[{ inUse: true }, 'subdomain_taken'], [{ holders: [OTHER] }, 'subdomain_held_by_domain']] as const) {
      const { run, createTenant } = provision(opts);
      await expect(run()).rejects.toMatchObject({ code: 'TENANT_SUBDOMAIN_UNAVAILABLE', statusCode: 409, context: { details: { reason } } });
      expect(createTenant).not.toHaveBeenCalled();
    }
  });

  it('the unique index losing a race maps to the typed 409, never a 500', async () => {
    const { run } = provision({ createError: Object.assign(new Error('unique'), { code: 'P2002', meta: { target: ['slug'] } }) });
    await expect(run()).rejects.toMatchObject({ code: 'TENANT_SUBDOMAIN_UNAVAILABLE', context: { details: { reason: 'subdomain_taken' } } });
  });
});

describe('SUBDOMAIN-1 S-7 — invitation links on the organization’s own host', () => {
  it('swaps the configured tenant-host label for the organization’s address', async () => {
    const { onTenantHost } = await import('../lib/tenant-user/invite-emails.js');
    expect(onTenantHost('https://astre.aramo.ai/invitations/accept', 'manjal', 'aramo.ai')).toBe('https://manjal.aramo.ai/invitations/accept');
    expect(onTenantHost('https://astre.aramo.ai/login', 'manjal', 'aramo.ai')).toBe('https://manjal.aramo.ai/login');
  });

  it('leaves the URL unchanged without an address or for a non-tenant host', async () => {
    const { onTenantHost } = await import('../lib/tenant-user/invite-emails.js');
    expect(onTenantHost('https://astre.aramo.ai/invitations/accept', null, 'aramo.ai')).toBe('https://astre.aramo.ai/invitations/accept');
    expect(onTenantHost('http://localhost/invitations/accept', 'manjal', 'aramo.ai')).toBe('http://localhost/invitations/accept');
    expect(onTenantHost('https://aramo.ai/x', 'manjal', 'aramo.ai')).toBe('https://aramo.ai/x');
    expect(onTenantHost('https://a.b.aramo.ai/x', 'manjal', 'aramo.ai')).toBe('https://a.b.aramo.ai/x');
    expect(onTenantHost('https://evil.com/x', 'manjal', 'aramo.ai')).toBe('https://evil.com/x');
  });
});

describe('SUBDOMAIN-1 S-3 — TenantSubdomainController', () => {
  async function ctl(owner: boolean) {
    const { TenantSubdomainController } = await import('../lib/tenant-subdomain/tenant-subdomain.controller.js');
    const svc = {
      isOwner: vi.fn().mockResolvedValue(owner),
      setOnce: vi.fn().mockResolvedValue({ subdomain: 'manjal', host: 'manjal.aramo.ai', suggestion: null, can_set: false }),
      status: vi.fn().mockResolvedValue({ subdomain: null, host: null, suggestion: 'manjal', can_set: true }),
      availability: vi.fn().mockResolvedValue({ subdomain: 'manjal', available: true, reason: null }),
    };
    return { c: new TenantSubdomainController(svc as unknown as TenantSubdomainService), svc };
  }
  const auth = { sub: USER, tenant_id: TENANT } as never;

  it('only the owner sets the address, for the token’s own tenant', async () => {
    const owner = await ctl(true);
    await owner.c.set(auth, 'rq', { subdomain: 'manjal' });
    expect(owner.svc.setOnce).toHaveBeenCalledWith(expect.objectContaining({ tenant_id: TENANT, subdomain: 'manjal', source: 'owner', actor_id: USER }));
    const admin = await ctl(false);
    await expect(admin.c.set(auth, 'rq', { subdomain: 'manjal' })).rejects.toMatchObject({ statusCode: 403, context: { details: { reason: 'owner_required' } } });
    expect(admin.svc.setOnce).not.toHaveBeenCalled();
  });

  it('status says whether the caller is the owner; a body without a subdomain is a 400', async () => {
    const { c } = await ctl(false);
    expect(await c.getStatus(auth, 'rq')).toEqual({ subdomain: null, host: null, suggestion: 'manjal', can_set: true, owner: false });
    await expect(c.check(auth, 'rq', {})).rejects.toMatchObject({ statusCode: 400 });
  });
});

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import {
  ARAMO_POSTGRES_TEST_IMAGE, resolveIdentityMigrations } from '@aramo/common';
import type { EffectiveAuthorizationInput } from '@aramo/auth';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PrismaService } from '../lib/prisma/prisma.service.js';
import { RoleRepository } from '../lib/role.repository.js';
import { RoleService } from '../lib/role.service.js';
import { ProductAvailabilityService } from '../lib/authorization/product-availability.service.js';
import { AuthorizationVersionService } from '../lib/authorization-version.service.js';
import { bumpPrincipalsWithRoleVersion } from '../lib/authorization-version.ops.js';
import { IdentityRepository } from '../lib/identity.repository.js';
import { InMemoryScopeCache } from '../lib/authorization/in-memory-scope-cache.js';
import type { TenantEntitlementReader } from '../lib/tenant-entitlement-reader.service.js';
import {
  IdentityEffectiveAuthorizationResolver,
} from '../lib/authorization/identity-effective-authorization-resolver.js';

// HF-AUTH-1 — MODE B: the real identity-backed resolver against seeded RBAC.
//
// These prove the NEW server-side authorization authority actually works end to
// end — not merely that the token got smaller. Every acceptance-bar item that
// concerns authorization DERIVATION, VERSIONING, INVALIDATION, ISOLATION, CACHE,
// and FAIL-CLOSED is proven here with the production resolver path (RoleService +
// AuthorizationVersionService + the versioned cache) reading a real Postgres.

const MIGRATION_PATHS = resolveIdentityMigrations(resolve(__dirname, '../../../..'));

// Comment-aware AND single-quote-aware DDL splitter (the migration-comment-
// semicolon trap, plus — IC-1 PR-3 — the single-quoted plpgsql function body of
// the `user_tenant_immutable` trigger migration, whose body contains statement
// terminators that must NOT split the statement). A `''` inside a quoted string
// is the SQL escape for a literal quote and does not end the string.
function splitDdl(sql: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inLineComment = false;
  let inQuote = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (inLineComment) {
      cur += ch;
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inQuote) {
      cur += ch;
      if (ch === "'") {
        if (sql[i + 1] === "'") {
          cur += "'";
          i++;
        } else {
          inQuote = false;
        }
      }
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      inLineComment = true;
      cur += ch;
      continue;
    }
    if (ch === "'") {
      inQuote = true;
      cur += ch;
      continue;
    }
    if (ch === ';') {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur);
  return out;
}

const BASE_INPUT = { consumer_type: 'recruiter' as const, actor_kind: 'user' as const };

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')(
  'HF-AUTH-1 — authorization-version resolver (real Postgres 17, seeded RBAC)',
  () => {
    let container: StartedPostgreSqlContainer;
    let prisma: PrismaService;
    let roleService: RoleService;
    let versions: AuthorizationVersionService;
    let cache: InMemoryScopeCache;
    let resolver: IdentityEffectiveAuthorizationResolver;
    let identityRepo: IdentityRepository;
    // IC-2 PR-6 — the live entitlement read (controllable per test).
    const entitlementCaps = { current: new Set<string>(['core', 'ats', 'portal']) };
    const entitlementStub = { getCapabilities: async () => entitlementCaps.current } as unknown as TenantEntitlementReader;

    beforeAll(async () => {
      container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
      const url = container.getConnectionUri();
      const setup = new PrismaService(url);
      await setup.$connect();
      for (const p of MIGRATION_PATHS) {
        for (const stmt of splitDdl(readFileSync(p, 'utf8'))) {
          if (stmt.trim()) await setup.$executeRawUnsafe(stmt.trim());
        }
      }
      await setup.$disconnect();

      prisma = new PrismaService(url);
      await prisma.$connect();
      roleService = new RoleService(new RoleRepository(prisma));
      versions = new AuthorizationVersionService(prisma);
      cache = new InMemoryScopeCache();
      resolver = new IdentityEffectiveAuthorizationResolver(roleService, versions, cache, {
        portalScopes: ['portal:profile:read'],
        scopeCacheTtlSeconds: 300,
      }, entitlementStub);
      identityRepo = new IdentityRepository(prisma);
    }, 120_000);

    afterAll(async () => {
      await prisma?.$disconnect();
      await container?.stop();
    });

    // Seed a tenant + user + role (with the given scopes) + an active membership
    // assigning that role. Returns the ids + a resolver-input builder.
    async function seedPrincipal(scopeKeys: string[]): Promise<{
      tenant_id: string;
      user_id: string;
      role_id: string;
      membership_id: string;
      scopeIds: Record<string, string>;
      input(version: number, site_id?: string): EffectiveAuthorizationInput;
    }> {
      const tenant_id = randomUUID();
      const user_id = randomUUID();
      const role_id = randomUUID();
      const membership_id = randomUUID();
      await prisma.tenant.create({ data: { id: tenant_id, name: `T-${tenant_id.slice(0, 8)}` } });
      // IC-1 PR-3: a User is born OWNED by its (single) membership tenant.
      await prisma.user.create({ data: { id: user_id, email: `${user_id}@ex.test`, tenant_id } });
      await prisma.role.create({ data: { id: role_id, key: `role-${role_id.slice(0, 8)}` } });
      const scopeIds: Record<string, string> = {};
      for (const key of scopeKeys) {
        const sid = randomUUID();
        scopeIds[key] = sid;
        await prisma.scope.create({ data: { id: sid, key: `${key}-${sid.slice(0, 4)}` } });
        await prisma.roleScope.create({ data: { id: randomUUID(), role_id, scope_id: sid } });
      }
      await prisma.userTenantMembership.create({ data: { id: membership_id, user_id, tenant_id } });
      await prisma.userTenantMembershipRole.create({
        data: { id: randomUUID(), membership_id, role_id },
      });
      // Birth baseline (mirrors identity.repository's ensureBaseline).
      await versions.ensureBaseline(prisma, { tenant_id, principal_id: user_id });
      const input = (version: number, site_id?: string): EffectiveAuthorizationInput => ({
        tenant_id,
        principal_id: user_id,
        token_authz_version: version,
        ...BASE_INPUT,
        ...(site_id !== undefined ? { site_id } : {}),
      });
      return { tenant_id, user_id, role_id, membership_id, scopeIds, input };
    }

    it('version match → AuthContext.scopes resolved from canonical RBAC', async () => {
      const p = await seedPrincipal(['pipeline:read']);
      const v = await versions.getCurrentVersion({ tenant_id: p.tenant_id, principal_id: p.user_id });
      expect(v).toBe(1);
      const r = await resolver.resolve(p.input(1));
      expect(r.status).toBe('ok');
      if (r.status === 'ok') expect(r.scopes).toHaveLength(1);
    });

    it('grant ADD bumps the version → old authz_version STALE; new version resolves the added scope', async () => {
      const p = await seedPrincipal(['pipeline:read']);
      // Add a second scope to the role, then bump every holder of that role.
      const s2 = randomUUID();
      await prisma.scope.create({ data: { id: s2, key: `req-create-${s2.slice(0, 4)}` } });
      await prisma.roleScope.create({ data: { id: randomUUID(), role_id: p.role_id, scope_id: s2 } });
      await bumpPrincipalsWithRoleVersion(prisma, { role_id: p.role_id });

      const now = await versions.getCurrentVersion({ tenant_id: p.tenant_id, principal_id: p.user_id });
      expect(now).toBe(2);
      // The token minted at v1 is now STALE.
      expect((await resolver.resolve(p.input(1))).status).toBe('stale');
      // A token minted at the current version resolves the enlarged set.
      const r2 = await resolver.resolve(p.input(2));
      expect(r2.status).toBe('ok');
      if (r2.status === 'ok') expect(r2.scopes).toHaveLength(2);
    });

    it('grant REMOVE bumps the version → old token STALE; new version resolves the reduced set', async () => {
      const p = await seedPrincipal(['a:x', 'b:y']);
      // Remove one grant from the role.
      const someScopeId = Object.values(p.scopeIds)[0]!;
      await prisma.roleScope.deleteMany({ where: { role_id: p.role_id, scope_id: someScopeId } });
      await bumpPrincipalsWithRoleVersion(prisma, { role_id: p.role_id });
      const now = await versions.getCurrentVersion({ tenant_id: p.tenant_id, principal_id: p.user_id });
      expect((await resolver.resolve(p.input(1))).status).toBe('stale');
      const r = await resolver.resolve(p.input(now));
      expect(r.status).toBe('ok');
      if (r.status === 'ok') expect(r.scopes).toHaveLength(1);
    });

    it('ROLE change (replaceMembershipRoles) bumps the version → old token STALE, scopes reflect new roles', async () => {
      const p = await seedPrincipal(['x:1']);
      // Replace the membership's roles with an empty set → loses all scopes.
      await identityRepo.replaceMembershipRoles({ membership_id: p.membership_id, role_ids: [] });
      const now = await versions.getCurrentVersion({ tenant_id: p.tenant_id, principal_id: p.user_id });
      expect(now).toBeGreaterThan(1);
      expect((await resolver.resolve(p.input(1))).status).toBe('stale');
      const r = await resolver.resolve(p.input(now));
      expect(r.status).toBe('ok');
      if (r.status === 'ok') expect(r.scopes).toEqual([]);
    });

    it('MEMBERSHIP DISABLE bumps the version → old token STALE; disabled membership yields no scopes', async () => {
      const p = await seedPrincipal(['y:2']);
      await identityRepo.disableMembership({ user_id: p.user_id, tenant_id: p.tenant_id });
      const now = await versions.getCurrentVersion({ tenant_id: p.tenant_id, principal_id: p.user_id });
      expect(now).toBeGreaterThan(1);
      expect((await resolver.resolve(p.input(1))).status).toBe('stale');
      const r = await resolver.resolve(p.input(now));
      expect(r.status).toBe('ok');
      if (r.status === 'ok') expect(r.scopes).toEqual([]); // is_active=false → no scopes
    });

    it('CACHE: a hit returns the same set; a version MISMATCH is stale (never serves stale scopes)', async () => {
      const p = await seedPrincipal(['c:1', 'c:2']);
      const r1 = await resolver.resolve(p.input(1)); // miss → canonical → cached
      const r2 = await resolver.resolve(p.input(1)); // hit
      expect(r1.status).toBe('ok');
      expect(r2.status).toBe('ok');
      if (r1.status === 'ok' && r2.status === 'ok') expect(r2.scopes.sort()).toEqual(r1.scopes.sort());
      // A token carrying a version that is not current is denied.
      expect((await resolver.resolve(p.input(999))).status).toBe('stale');
    });

    // IC-1 PR-3 (Amendment A1 §1; IC-0 J-12 inversion): the former "same user id
    // in two tenants" fixture is now IMPOSSIBLE — Postgres refuses a second
    // membership for a User (UNIQUE user_id) and a membership whose tenant is not
    // the User's owning tenant (composite FK). Tenant isolation of the authz
    // version is proven with two DIFFERENT users, one per tenant.
    it('TENANT ISOLATION (PR-3): a second membership for the same user is REJECTED by the database; versions of different users in different tenants stay independent', async () => {
      const a = await seedPrincipal(['ta:1']);
      const tenant_b = randomUUID();
      await prisma.tenant.create({ data: { id: tenant_b, name: 'T-B' } });
      // The retired shape: a second membership for the SAME user in ANOTHER tenant.
      await expect(
        prisma.userTenantMembership.create({ data: { id: randomUUID(), user_id: a.user_id, tenant_id: tenant_b } }),
      ).rejects.toThrow(/UserTenantMembership_user_id_key|UserTenantMembership_user_id_tenant_id_fkey|Unique constraint|Foreign key constraint/);
      // Still exactly one membership, in the owning tenant.
      const memberships = await prisma.userTenantMembership.findMany({ where: { user_id: a.user_id } });
      expect(memberships).toHaveLength(1);
      expect(memberships[0]?.tenant_id).toBe(a.tenant_id);

      // Isolation across tenants: a DIFFERENT principal in tenant B.
      const b = await seedPrincipal(['tb:1']);
      const rA = await resolver.resolve(a.input(1));
      const rB = await resolver.resolve(b.input(1));
      expect(rA.status).toBe('ok');
      expect(rB.status).toBe('ok');
      if (rA.status === 'ok' && rB.status === 'ok') {
        expect(rA.scopes).toHaveLength(1);
        expect(rB.scopes).toHaveLength(1);
        expect(rA.scopes[0]).not.toBe(rB.scopes[0]); // no cross-tenant leak
      }
      // Bumping tenant B's principal does NOT stale tenant A's token.
      await bumpPrincipalsWithRoleVersion(prisma, { role_id: b.role_id });
      expect((await resolver.resolve(a.input(1))).status).toBe('ok');
      expect((await resolver.resolve(b.input(1))).status).toBe('stale');
    });

    it('SITE ISOLATION: a site-scoped membership resolves only under its site; tenant-wide token gets no site scopes', async () => {
      // Seed a site-scoped membership: the role scopes only apply under site S.
      const tenant_id = randomUUID();
      const user_id = randomUUID();
      const role_id = randomUUID();
      const scope_id = randomUUID();
      const site_id = randomUUID();
      await prisma.tenant.create({ data: { id: tenant_id, name: 'T-Site' } });
      await prisma.user.create({ data: { id: user_id, email: `${user_id}@ex.test`, tenant_id } });
      await prisma.$executeRawUnsafe(
        `INSERT INTO identity."Site" (id, tenant_id, name, updated_at) VALUES ('${site_id}','${tenant_id}','Site A', now())`,
      );
      await prisma.role.create({ data: { id: role_id, key: `rs-${role_id.slice(0, 6)}` } });
      await prisma.scope.create({ data: { id: scope_id, key: `site-scope-${scope_id.slice(0, 4)}` } });
      await prisma.roleScope.create({ data: { id: randomUUID(), role_id, scope_id } });
      const m = randomUUID();
      await prisma.userTenantMembership.create({ data: { id: m, user_id, tenant_id, site_id } });
      await prisma.userTenantMembershipRole.create({ data: { id: randomUUID(), membership_id: m, role_id } });
      await versions.ensureBaseline(prisma, { tenant_id, principal_id: user_id });

      const mk = (v: number, site?: string): EffectiveAuthorizationInput => ({
        tenant_id, principal_id: user_id, token_authz_version: v, ...BASE_INPUT,
        ...(site !== undefined ? { site_id: site } : {}),
      });
      // With the site → resolves the site-scoped scope.
      const withSite = await resolver.resolve(mk(1, site_id));
      expect(withSite.status).toBe('ok');
      if (withSite.status === 'ok') expect(withSite.scopes).toHaveLength(1);
      // Tenant-wide token (no site) → site authority does NOT leak.
      const tenantWide = await resolver.resolve(mk(1));
      expect(tenantWide.status).toBe('ok');
      if (tenantWide.status === 'ok') expect(tenantWide.scopes).toEqual([]);
    });

    // D-ORG Gate-6 V1 — App Home availability must match the access the product
    // session actually receives. A site-scoped recruiter resolves ATS scopes only
    // under the site-aware reader; the availability projection must say
    // ATS authorized=true for them (and must NOT for a member with no ATS role).
    it('D-ORG V1 PARITY: a site-scoped member is reported ATS-authorized exactly as the site-aware resolver authorizes them; a scope-less member is not', async () => {
      const tenant_id = randomUUID();
      const site_id = randomUUID();
      await prisma.tenant.create({ data: { id: tenant_id, name: 'T-Parity' } });
      await prisma.$executeRawUnsafe(
        `INSERT INTO identity."Site" (id, tenant_id, name, updated_at) VALUES ('${site_id}','${tenant_id}','Site P', now())`,
      );
      const role_id = randomUUID();
      // This spec seeds its own minimal RBAC rows (no catalog seed): an ATS-namespace
      // scope is any key outside esign:* / platform:* and the organization subset.
      const scope = await prisma.scope.upsert({ where: { key: 'talent:read' }, update: {}, create: { id: randomUUID(), key: 'talent:read' } });
      await prisma.role.create({ data: { id: role_id, key: `rp-${role_id.slice(0, 6)}` } });
      await prisma.roleScope.create({ data: { id: randomUUID(), role_id, scope_id: scope.id } });
      const seedMember = async (withRole: boolean): Promise<string> => {
        const user_id = randomUUID();
        await prisma.user.create({ data: { id: user_id, email: `${user_id}@ex.test`, tenant_id } });
        const m = randomUUID();
        await prisma.userTenantMembership.create({ data: { id: m, user_id, tenant_id, site_id } });
        if (withRole) await prisma.userTenantMembershipRole.create({ data: { id: randomUUID(), membership_id: m, role_id } });
        await versions.ensureBaseline(prisma, { tenant_id, principal_id: user_id });
        return user_id;
      };
      const recruiter = await seedMember(true);
      const nobody = await seedMember(false);
      const entitlements = { getCapabilities: async () => new Set(['core', 'ats', 'portal']) } as unknown as TenantEntitlementReader;
      const availability = new ProductAvailabilityService(new RoleService(new RoleRepository(prisma)), entitlements);

      // What the product session would carry: the site-aware resolver under the token's site claim.
      const session = await resolver.resolve({
        tenant_id, principal_id: recruiter, token_authz_version: 1, ...BASE_INPUT, consumer_type: 'recruiter', site_id,
      });
      expect(session.status).toBe('ok');
      if (session.status === 'ok') expect(session.scopes).toContain('talent:read');

      const v = await availability.forPrincipal({ user_id: recruiter, tenant_id });
      expect(v.products.find((p) => p.key === 'ats')).toMatchObject({ subscribed: true, authorized: true, available: true, entry_path: '/ats/' });
      const none = await availability.forPrincipal({ user_id: nobody, tenant_id });
      expect(none.products.find((p) => p.key === 'ats')).toMatchObject({ authorized: false, available: false, reason: 'not_authorized' });
    });

    it('FAIL CLOSED: canonical store unreachable → unresolvable (never trust the token, never expand privilege)', async () => {
      const p = await seedPrincipal(['z:1']);
      // A resolver whose RBAC read throws — must fail closed, not fall back to any
      // token-carried scopes (the compact token has none anyway).
      const throwingRole = {
        getScopesByUserTenantAndSite: async () => {
          throw new Error('db down');
        },
      } as unknown as RoleService;
      const failResolver = new IdentityEffectiveAuthorizationResolver(throwingRole, versions, new InMemoryScopeCache(), {
        portalScopes: [],
        scopeCacheTtlSeconds: 300,
      }, entitlementStub);
      expect((await failResolver.resolve(p.input(1))).status).toBe('unresolvable');

      // Version-authority unreachable → also unresolvable.
      const throwingVersions = {
        getCurrentVersion: async () => {
          throw new Error('version store down');
        },
      } as unknown as AuthorizationVersionService;
      const failResolver2 = new IdentityEffectiveAuthorizationResolver(roleService, throwingVersions, new InMemoryScopeCache(), {
        portalScopes: [],
        scopeCacheTtlSeconds: 300,
      }, entitlementStub);
      expect((await failResolver2.resolve(p.input(1))).status).toBe('unresolvable');
    });

    // IC-2 PR-6 — one identity, three consumers, three disjoint authorizations.
    it('IC-2 PR-6: ONE principal holding ATS + esign + platform scopes resolves a DISJOINT set per consumer; esign only while entitled', async () => {
      const p = await seedPrincipal(['talent:read', 'sign:envelope:send', 'platform:tenant:read']);
      const forConsumer = (c: EffectiveAuthorizationInput['consumer_type']) => ({ ...p.input(1), consumer_type: c });
      const recruiter = await resolver.resolve(forConsumer('recruiter'));
      expect(recruiter.status).toBe('ok');
      if (recruiter.status === 'ok') {
        expect(recruiter.scopes).toHaveLength(1);
        expect(recruiter.scopes[0]).toMatch(/^talent:read/);
      }
      const platform = await resolver.resolve(forConsumer('platform'));
      if (platform.status === 'ok') expect(platform.scopes.map((x) => x.split('-')[0])).toEqual(['platform:tenant:read']);
      // esign: NOT entitled → nothing; entitled → esign:* only; revoked again → nothing (no version bump needed).
      const before = await resolver.resolve(forConsumer('sign'));
      // COMMERCE-OWNER-1 S2 R-4 — the sign consumer also carries the tenant's capabilities.
      expect(before).toEqual({ status: 'ok', scopes: [], capabilities: ['ats', 'core', 'portal'] });
      entitlementCaps.current = new Set(['core', 'ats', 'portal', 'sign']);
      const entitled = await resolver.resolve(forConsumer('sign'));
      if (entitled.status === 'ok') expect(entitled.scopes.map((x) => x.split('-')[0])).toEqual(['sign:envelope:send']);
      entitlementCaps.current = new Set(['core', 'ats', 'portal']);
      expect(await resolver.resolve(forConsumer('sign'))).toEqual({ status: 'ok', scopes: [], capabilities: ['ats', 'core', 'portal'] });
    });

    it('PORTAL: fixed scopes, version pinned to 1 (independent of RBAC growth)', async () => {
      const input: EffectiveAuthorizationInput = {
        tenant_id: randomUUID(),
        principal_id: randomUUID(),
        token_authz_version: 1,
        consumer_type: 'portal',
        actor_kind: 'user',
      };
      const r = await resolver.resolve(input);
      expect(r.status).toBe('ok');
      if (r.status === 'ok') expect(r.scopes).toEqual(['portal:profile:read']);
      // A portal token at any other version is stale (portal authorization is fixed).
      expect((await resolver.resolve({ ...input, token_authz_version: 2 })).status).toBe('stale');
    });
  },
);

import type { Provider } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { ORG_PLATFORM_CONSOLE, type OrgPlatformConsole } from '@aramo/org-connections';

import { identityOwnerRef, type IdentityOwnerRef } from '../identity-owner-ref.testing.js';
import type { InProcessAuthorizationOverridable } from '../authorization/in-process-resolver.testing.js';

import { inProcessCommercialPlatformRoles, type InProcessCommercialPlatformRoles, type PlatformRolesSqlClient } from './commercial-platform-roles.js';
import { OrgPlatformConsoleReadsService, readOperatorRoster, type OperatorRosterClient } from './org-platform-console-reads.service.js';

// TEST SUPPORT ONLY — Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 + R-4 + D-7 (a).
//
// platform-admin binds ORG_PLATFORM_CONSOLE to org-service's /internal/org/platform/* routes
// (OrgPlatformConsoleHttpClient, signed as `platform`). A spec that boots platform-admin's AppModule against a seeded
// identity database, with no org-service to call, overrides the token with THIS: the same
// OrgPlatformConsoleReadsService org-service's controllers call, resolved lazily (identityOwnerRef: the app graph
// when it still imports IdentityCoreModule, otherwise one standalone IdentityCoreModule context). The answers are the
// endpoints' answers for the same rows; a refusal is the same AramoError the route would answer.
//
// Interim: the S7 shared contract fake (libs/common/src/lib/testing/, directive R-8) replaces this.

export class LazyInProcessPlatformConsole implements OrgPlatformConsole {
  private inner: OrgPlatformConsoleReadsService | undefined;

  constructor(private readonly ref: IdentityOwnerRef) {}

  private get c(): OrgPlatformConsoleReadsService {
    if (this.inner === undefined) {
      const found: OrgPlatformConsoleReadsService | undefined = this.ref.get(OrgPlatformConsoleReadsService, { strict: false });
      if (found === undefined) throw new Error('OrgPlatformConsoleReadsService is not in the application graph (IdentityCoreModule)');
      this.inner = found;
    }
    return this.inner;
  }

  me: OrgPlatformConsole['me'] = (q) => this.c.me(q);
  tenants: OrgPlatformConsole['tenants'] = (q) => this.c.tenants(q);
  dashboard: OrgPlatformConsole['dashboard'] = () => this.c.dashboard();
  tenantDetail: OrgPlatformConsole['tenantDetail'] = (q) => this.c.tenantDetail(q);
  tenantAudit: OrgPlatformConsole['tenantAudit'] = (q) => this.c.tenantAudit(q);
  tenantDomain: OrgPlatformConsole['tenantDomain'] = (q) => this.c.tenantDomain(q);
  ownerInvite: OrgPlatformConsole['ownerInvite'] = (q) => this.c.ownerInvite(q);
  tenantsByIds: OrgPlatformConsole['tenantsByIds'] = async (ids) => (ids.length === 0 ? [] : (await this.c.tenantsBatch({ tenant_ids: [...ids] })).tenants);
  usersByIds: OrgPlatformConsole['usersByIds'] = async (ids) => (ids.length === 0 ? [] : (await this.c.usersBatch({ user_ids: [...ids] })).users);
  operators: OrgPlatformConsole['operators'] = (q) => this.c.operators({ tenant_id: q.tenant_id, user_ids: q.user_ids === null ? null : [...q.user_ids] });
  provisionPrecheck: OrgPlatformConsole['provisionPrecheck'] = (req) => this.c.provisionPrecheck(req);
  invitePrecheck: OrgPlatformConsole['invitePrecheck'] = (req) => this.c.invitePrecheck(req);
  personalReviewEvidence: OrgPlatformConsole['personalReviewEvidence'] = async (ids) => (ids.length === 0 ? [] : (await this.c.personalReviewEvidence({ tenant_ids: [...ids] })).items);
  issuePersonalInvite: OrgPlatformConsole['issuePersonalInvite'] = (req) => this.c.issuePersonalInvite(req);
}

/** TEST SUPPORT ONLY — ORG_PLATFORM_CONSOLE bound to the in-process owner reads (for a hand-built test module). */
export function inProcessOrgPlatformConsoleProvider(): Provider {
  return { provide: ORG_PLATFORM_CONSOLE, useFactory: async (ref: ModuleRef) => new LazyInProcessPlatformConsole(await identityOwnerRef(ref)), inject: [ModuleRef] };
}

/** TEST SUPPORT ONLY — overrides ORG_PLATFORM_CONSOLE with the in-process owner reads. */
export function withInProcessOrgPlatformConsole<B extends InProcessAuthorizationOverridable<B>>(builder: B): B {
  return builder.overrideProvider(ORG_PLATFORM_CONSOLE).useFactory({
    factory: async (ref: ModuleRef) => new LazyInProcessPlatformConsole(await identityOwnerRef(ref)),
    inject: [ModuleRef],
  });
}

/**
 * TEST SUPPORT ONLY — the commercial organization directory (libs/subscription COMMERCIAL_ORG_DIRECTORY, structurally)
 * read in-process from a seeded identity database: what org-service answers for the same rows. For specs that build
 * the CCP services by hand (no Nest graph); the operator roster runs inside the caller's transaction when one is
 * given, FOR SHARE when `lock` (org-service's in-process binding). Interim: S7's shared contract fake replaces it.
 */
export function sqlCommercialOrgDirectory(client: OperatorRosterClient & PlatformRolesSqlClient): {
  tenants(ids: readonly string[]): Promise<Map<string, { tenant_id: string; name: string; slug: string | null; kind: string; status: string }>>;
  users(ids: readonly string[]): Promise<Map<string, { user_id: string; email: string; display_name: string | null }>>;
  operators(q: { platform_tenant_id: string; user_ids: readonly string[] | null; lock: boolean }, tx?: unknown): Promise<Array<{ user_id: string; role_keys: string[]; scope_keys: string[] }>>;
  platformRoles: InProcessCommercialPlatformRoles;
} {
  return {
    tenants: async (ids) => {
      const unique = [...new Set(ids)];
      if (unique.length === 0) return new Map();
      const rows = await client.$queryRawUnsafe<Array<{ tenant_id: string; name: string; slug: string | null; kind: string; status: string }>>(
        `SELECT id::text AS tenant_id, name, slug, kind::text AS kind, status::text AS status FROM identity."Tenant" WHERE id = ANY($1::uuid[])`,
        unique,
      );
      return new Map(rows.map((r) => [r.tenant_id, r]));
    },
    users: async (ids) => {
      const unique = [...new Set(ids)];
      if (unique.length === 0) return new Map();
      const rows = await client.$queryRawUnsafe<Array<{ user_id: string; email: string; display_name: string | null }>>(
        `SELECT id::text AS user_id, email, display_name FROM identity."User" WHERE id = ANY($1::uuid[])`,
        unique,
      );
      return new Map(rows.map((r) => [r.user_id, r]));
    },
    operators: (q, tx) => readOperatorRoster((tx as OperatorRosterClient | undefined) ?? client, q.platform_tenant_id, q.user_ids, q.lock),
    // R-6 — the platform-role port as org-service binds it in-process (the same production implementation).
    platformRoles: inProcessCommercialPlatformRoles(client),
  };
}

import { Inject, Injectable, Optional, OnModuleDestroy } from '@nestjs/common';
import { COMMERCE_PLAN_ACCESS, type CommercePlanAccess } from '@aramo/commerce-contracts';
import {
  ORG_IDENTITY_DIRECTORY,
  type OrgIdentityDirectory,
} from '@aramo/org-connections';
import { Pool, type PoolClient } from 'pg';

// ADR-0024 PR-4a-2 — startup coverage repository.
//
// D7b S2 — the identity side of this scan moved behind the org contract: the
// SQL below no longer joins "identity"."Tenant"; it returns the ATS-entitled
// tenant ids lacking an active package, and each one's is_active + name is read
// through ORG_IDENTITY_DIRECTORY (GET /internal/org/tenants/by-id).
//
// COMMERCE-OWNER-1 (LOCKED bddec0fe) S6 (R-13) — the entitlement side moved behind the commerce contract too:
// the ATS-entitled tenants (an unrevoked 'ats' grant — the same presence-as-entitled read EntitlementGuard gates
// every ATS route on) come from commerce-service (COMMERCE_PLAN_ACCESS.listTenantIdsWithCapability, GET
// /internal/commerce/capabilities/tenants, caller ats); ats-service holds no entitlement grant. The SQL below is
// a policy_store-only read: which of those tenants has NO active requisition-lifecycle policy package. A tenant
// without the ATS product (a Sign-only Business tenant, a Personal tenant) never reaches add-talent, so a missing
// package there is not a gap and is not reported. Implemented with `pg` directly (the ats-service policy_store
// read, as before). Read-only; never mutates.
//
// Lazy validation (mirrors cross-schema-consistency.repository + libs/consent's
// PrismaService): the constructor does NOT read process.env; the first query
// resolves DATABASE_URL, builds the Pool, and memoizes.

// The requisition-lifecycle package name. The canonical constant lives in
// @aramo/pipeline (the retrieval side); this raw-SQL predicate uses the literal.
const REQUISITION_LIFECYCLE_PACKAGE_NAME = 'requisition-lifecycle';
// The capability that marks a tenant as holding the ATS product.
const ATS_CAPABILITY = 'ats' as const;

// Active ATS tenants lacking an active requisition-lifecycle package. The
// active-window predicate mirrors libs/policy-store/src/lib/window.ts
// (effective_from <= now AND (effective_to IS NULL OR now < effective_to)).
const UNCOVERED_TENANTS_SQL =
  'SELECT t.tenant_id FROM unnest($2::uuid[]) AS t(tenant_id) ' +
  'WHERE NOT EXISTS (SELECT 1 FROM "policy_store"."StoredPolicyVersion" v ' +
  '                  WHERE v."tenant_id" = t.tenant_id ' +
  '                    AND v."package_name" = $1 ' +
  '                    AND v."effective_from" <= now() ' +
  '                    AND (v."effective_to" IS NULL OR now() < v."effective_to")) ' +
  'ORDER BY 1';

export interface UncoveredTenant {
  tenant_id: string;
  tenant_name: string;
}

@Injectable()
export class TenantPolicyCoverageRepository implements OnModuleDestroy {
  private readonly explicitUrl?: string;
  private pool: Pool | undefined;

  constructor(
    @Optional() databaseUrl?: string,
    @Optional()
    @Inject(ORG_IDENTITY_DIRECTORY)
    private readonly directory?: OrgIdentityDirectory,
    @Optional()
    @Inject(COMMERCE_PLAN_ACCESS)
    private readonly planAccess?: Pick<CommercePlanAccess, 'listTenantIdsWithCapability'>,
  ) {
    this.explicitUrl = databaseUrl;
  }

  async findUncoveredTenants(): Promise<UncoveredTenant[]> {
    if (this.directory === undefined) {
      // Fail closed: without the org directory the active-tenant filter cannot
      // be applied. The guard catches + logs this (never fail-boot).
      throw new Error('ORG_IDENTITY_DIRECTORY is not bound');
    }
    if (this.planAccess === undefined) {
      // Fail closed likewise: without commerce the ATS-entitled set is unknown.
      throw new Error('COMMERCE_PLAN_ACCESS is not bound');
    }
    const entitled = await this.planAccess.listTenantIdsWithCapability(ATS_CAPABILITY);
    if (entitled.length === 0) return [];
    const client = await this.acquireClient();
    let ids: string[];
    try {
      const { rows } = await client.query<{ tenant_id: string }>(
        UNCOVERED_TENANTS_SQL,
        [REQUISITION_LIFECYCLE_PACKAGE_NAME, entitled],
      );
      ids = rows.map((r) => r.tenant_id);
    } finally {
      client.release();
    }
    const out: UncoveredTenant[] = [];
    for (const tenant_id of ids) {
      const tenant = await this.directory.tenant({ tenant_id });
      if (tenant !== null && tenant.is_active) {
        out.push({ tenant_id, tenant_name: tenant.name });
      }
    }
    return out;
  }

  async onModuleDestroy(): Promise<void> {
    if (this.pool !== undefined) {
      await this.pool.end();
      this.pool = undefined;
    }
  }

  private async acquireClient(): Promise<PoolClient> {
    if (this.pool === undefined) {
      const url = this.explicitUrl ?? process.env['DATABASE_URL'];
      if (url === undefined || url.length === 0) {
        throw new Error('DATABASE_URL is not configured');
      }
      this.pool = new Pool({ connectionString: url });
    }
    return this.pool.connect();
  }
}

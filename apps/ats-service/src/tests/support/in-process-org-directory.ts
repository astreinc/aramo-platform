import { ModuleRef } from '@nestjs/core';
import {
  OrgIdentityReadsService,
  withInProcessOrgIdentityDirectory,
  type InProcessAuthorizationOverridable,
} from '@aramo/identity';
import { ORG_TENANT_STATUS_READER } from '@aramo/template-fill';

// TEST SUPPORT ONLY — Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 / S2.
//
// ats-service binds ORG_IDENTITY_DIRECTORY (users / tenants / memberships / roster / visibility /
// teams / me) and ORG_TENANT_STATUS_READER (the write-freeze lifecycle read) to org-service's signed
// contracts. A spec that boots AppModule against a seeded identity database has no org-service to
// call, so it routes both tokens to the in-process owner reads (OrgIdentityReadsService, the same
// service org-service answers the contracts from). One helper, applied to every AppModule boot.
//
// Interim: the S7 shared contract fake (directive R-8) replaces this.

class InProcessTenantStatus {
  constructor(private readonly ref: ModuleRef) {}

  private reads(): OrgIdentityReadsService {
    const found: OrgIdentityReadsService | undefined = this.ref.get(OrgIdentityReadsService, { strict: false });
    if (found === undefined) throw new Error('OrgIdentityReadsService is not in the application graph');
    return found;
  }

  async read(tenant_id: string): Promise<{ tenant_id: string; status: string; is_active: boolean } | null> {
    const t = await this.reads().tenant({ tenant_id });
    return t === null ? null : { tenant_id: t.tenant_id, status: t.status, is_active: t.is_active };
  }

  async findLifecycleById(tenant_id: string): Promise<{ id: string; status: string; is_active: boolean } | null> {
    const t = await this.read(tenant_id);
    return t === null ? null : { id: t.tenant_id, status: t.status, is_active: t.is_active };
  }
}

/** TEST SUPPORT ONLY — routes the ats org-directory tokens to the in-process owner reads. */
export function withAtsInProcessOrgDirectory<B extends InProcessAuthorizationOverridable<B>>(builder: B): B {
  return withInProcessOrgIdentityDirectory(builder)
    .overrideProvider(ORG_TENANT_STATUS_READER)
    .useFactory({ factory: (ref: ModuleRef) => new InProcessTenantStatus(ref), inject: [ModuleRef] });
}

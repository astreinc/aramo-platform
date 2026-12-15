import { Global, Inject, Injectable, Logger, Module } from '@nestjs/common';
import {
  ORG_IDENTITY_DIRECTORY,
  ORG_SIGN_RETENTION_DIRECTORY,
  ORG_UUID_RE,
  OrgSignRetentionDirectoryHttpClient,
  type OrgIdentityDirectory,
  type OrgSignRetentionDirectory,
} from '@aramo/org-connections';
import { SIGN_ORG_FACTS_PORT, type SignConvenienceLifecycle, type SignOrgFactsPort, type SignTenantUser } from '@aramo/sign';

import { signOrgDirectoryUnavailable } from './sign-org-directory.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 / S5 — the organization facts libs/sign's
// repositories (retention, purge, talent-erasure holds, saved marks, reuse values) read, bound to org-service's
// contracts as caller `sign` (never cached, fail closed 503 ORG_SERVICE_UNAVAILABLE):
//
//   tenantUnderLegalHold    R-3 tenants/by-id → legal_hold (404 → not held, as the identity read answered)
//   tenantsUnderLegalHold   R-6 tenants/legal-holds
//   activeUserEmail         R-3 users/by-id (the user's own tenant) → email when active and not deactivated
//   userEmails              R-3 users/batch
//   convenienceLifecycle    R-6 users/lifecycle (evaluated by org-service at the cutoff)
//
// @Global so EsignModule.forRoot's repositories and the AppModule-level retention / erasure repositories
// inject the same binding.

@Injectable()
export class SignOrgFactsAdapter implements SignOrgFactsPort {
  constructor(
    @Inject(ORG_IDENTITY_DIRECTORY) private readonly directory: OrgIdentityDirectory,
    @Inject(ORG_SIGN_RETENTION_DIRECTORY) private readonly retention: OrgSignRetentionDirectory,
  ) {}

  async tenantUnderLegalHold(tenant_id: string): Promise<boolean> {
    const t = await this.directory.tenant({ tenant_id });
    return t?.legal_hold === true;
  }

  tenantsUnderLegalHold(): Promise<string[]> {
    return this.retention.tenantsUnderLegalHold();
  }

  async activeUserEmail(q: SignTenantUser): Promise<string | null> {
    const u = await this.directory.user({ tenant_id: q.tenant_id, user_id: q.user_id });
    return u !== null && u.is_active && u.deactivated_at === null ? u.email : null;
  }

  async userEmails(q: { tenant_id: string; user_ids: readonly string[] }): Promise<Array<{ user_id: string; email: string }>> {
    const ids = q.user_ids.filter((id) => ORG_UUID_RE.test(id));
    if (ids.length === 0) return [];
    const users = await this.directory.users({ tenant_id: q.tenant_id, user_ids: ids });
    return users.map((u) => ({ user_id: u.user_id, email: u.email }));
  }

  async convenienceLifecycle(as_of: Date, pairs: readonly SignTenantUser[]): Promise<SignConvenienceLifecycle[]> {
    if (pairs.length === 0) return [];
    const items = await this.retention.usersLifecycle({ as_of, pairs });
    return items.map((i) => ({
      tenant_id: i.tenant_id,
      user_id: i.user_id,
      organization_closed: i.tenant_closed,
      user_removed: i.membership_inactive,
      user_deactivated: i.user_inactive,
    }));
  }
}

@Global()
@Module({
  providers: [
    {
      provide: ORG_SIGN_RETENTION_DIRECTORY,
      useFactory: (): OrgSignRetentionDirectory =>
        new OrgSignRetentionDirectoryHttpClient({
          unavailable: signOrgDirectoryUnavailable,
          onFailure: (what, reason) => new Logger('OrgSignRetentionDirectory').warn(`organization ${what} failed (fail closed): ${reason}`),
        }),
    },
    { provide: SIGN_ORG_FACTS_PORT, useClass: SignOrgFactsAdapter },
  ],
  exports: [ORG_SIGN_RETENTION_DIRECTORY, SIGN_ORG_FACTS_PORT],
})
export class SignOrgFactsModule {}

import { Global, Logger, Module } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import { ORG_IDENTITY_DIRECTORY, OrgIdentityDirectoryHttpClient } from '@aramo/org-connections';
import { ORG_TENANT_STATUS_READER, OrgTenantStatusHttpClient } from '@aramo/template-fill';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 — ats-service reads users, tenants,
// memberships, the tenant roster, visibility, teams and /v1/me from org-service's read contracts
// (signed aramo-org-s2s-v2 as `ats`, tenant-scoped, never cached), and the write freeze reads tenant
// status through the existing tenants/status contract (as documents-service already does). @Global so
// the libs ats composes (libs/visibility, libs/portal) inject the same binding. A failed read is
// 503 ORG_SERVICE_UNAVAILABLE (fail closed).
export function orgDirectoryUnavailable(reason: string, requestId: string): AramoError {
  return new AramoError('ORG_SERVICE_UNAVAILABLE', 'The organization details could not be read. Try again in a moment.', 503, { requestId, details: { reason } });
}

@Global()
@Module({
  providers: [
    {
      provide: ORG_IDENTITY_DIRECTORY,
      useFactory: () =>
        new OrgIdentityDirectoryHttpClient({
          caller: 'ats',
          unavailable: orgDirectoryUnavailable,
          onFailure: (what, reason) => new Logger('OrgIdentityDirectory').warn(`organization ${what} failed (fail closed): ${reason}`),
        }),
    },
    { provide: ORG_TENANT_STATUS_READER, useFactory: (): OrgTenantStatusHttpClient => new OrgTenantStatusHttpClient('ats') },
  ],
  exports: [ORG_IDENTITY_DIRECTORY, ORG_TENANT_STATUS_READER],
})
export class AtsOrgDirectoryModule {}

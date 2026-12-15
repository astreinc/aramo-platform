import { Global, Logger, Module } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import { ORG_IDENTITY_DIRECTORY, OrgIdentityDirectoryHttpClient } from '@aramo/org-connections';
import { COMPANY_AUDIT_SINK } from '@aramo/company';
import { ORG_AUDIT_EVENT_WRITER, ORG_TENANT_STATUS_READER, OrgAuditEventHttpClient, OrgTenantStatusHttpClient } from '@aramo/template-fill';

import { AtsOrgAuditWriter } from './ats-org-audit.writer.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 — ats-service reads users, tenants,
// memberships, the tenant roster, visibility, teams and /v1/me from org-service's read contracts
// (signed aramo-org-s2s-v2 as `ats`, tenant-scoped, never cached), and the write freeze reads tenant
// status through the existing tenants/status contract (as documents-service already does). @Global so
// the libs ats composes (libs/visibility, libs/portal) inject the same binding. A failed read is
// 503 ORG_SERVICE_UNAVAILABLE (fail closed). R-4 — the organization audit events ats-service records go
// through org-service's audit-events contract (AtsOrgAuditWriter, best-effort; also bound as libs/company's
// COMPANY_AUDIT_SINK).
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
    { provide: ORG_AUDIT_EVENT_WRITER, useFactory: (): OrgAuditEventHttpClient => new OrgAuditEventHttpClient('ats') },
    AtsOrgAuditWriter,
    { provide: COMPANY_AUDIT_SINK, useExisting: AtsOrgAuditWriter },
  ],
  exports: [ORG_IDENTITY_DIRECTORY, ORG_TENANT_STATUS_READER, ORG_AUDIT_EVENT_WRITER, AtsOrgAuditWriter, COMPANY_AUDIT_SINK],
})
export class AtsOrgDirectoryModule {}

import { ModuleRef } from '@nestjs/core';
import {
  IdentityAuditRepository,
  OrgIdentityReadsService,
  identityOwnerRef,
  withInProcessOrgIdentityDirectory,
  type IdentityOwnerRef,
  type InProcessAuthorizationOverridable,
} from '@aramo/identity';
import { orgAuditEventRequestProblem, type OrgAuditEventRequestV1 } from '@aramo/org-connections';
import { ORG_AUDIT_EVENT_WRITER, ORG_TENANT_STATUS_READER } from '@aramo/template-fill';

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
  constructor(private readonly ref: IdentityOwnerRef) {}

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

// D-7(b) S3a (R-4) — ORG_AUDIT_EVENT_WRITER: the same allowlist check org-service's audit-events route runs
// for caller `ats`, then the same IdentityAuditRepository.writeEvent its OrgDirectoryService.recordAudit calls.
class InProcessAtsAuditWriter {
  constructor(private readonly ref: IdentityOwnerRef) {}

  async write(event: OrgAuditEventRequestV1, requestId = 'unknown'): Promise<void> {
    const problem = orgAuditEventRequestProblem(event, 'ats');
    if (problem !== null) throw new Error(`invalid_audit_event: ${problem}`);
    const repo: IdentityAuditRepository | undefined = this.ref.get(IdentityAuditRepository, { strict: false });
    if (repo === undefined) throw new Error('IdentityAuditRepository is not in the application graph');
    await repo.writeEvent({
      tenant_id: event.tenant_id,
      actor_type: event.actor_type,
      actor_id: event.actor_id,
      event_type: event.event_type as Parameters<IdentityAuditRepository['writeEvent']>[0]['event_type'],
      subject_id: event.subject_id,
      event_payload: event.event_payload,
      requestId,
    });
  }
}

/** TEST SUPPORT ONLY — routes the ats org-directory tokens to the in-process owner reads (and audit writer). */
export function withAtsInProcessOrgDirectory<B extends InProcessAuthorizationOverridable<B>>(builder: B): B {
  return withInProcessOrgIdentityDirectory(builder)
    .overrideProvider(ORG_TENANT_STATUS_READER)
    .useFactory({ factory: async (ref: ModuleRef) => new InProcessTenantStatus(await identityOwnerRef(ref)), inject: [ModuleRef] })
    .overrideProvider(ORG_AUDIT_EVENT_WRITER)
    .useFactory({ factory: async (ref: ModuleRef) => new InProcessAtsAuditWriter(await identityOwnerRef(ref)), inject: [ModuleRef] });
}

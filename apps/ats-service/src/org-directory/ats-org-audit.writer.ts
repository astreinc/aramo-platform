import { Inject, Injectable, Logger } from '@nestjs/common';
import type { CompanyAuditSink } from '@aramo/company';
import { ORG_AUDIT_EVENT_WRITER, type OrgAuditEventWriter } from '@aramo/template-fill';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 — ats-service records its
// organization audit events (contact soft delete / restore, tenant setting update, the AUTHZ-D4a client
// assignment and pod ownership changes) through org-service's POST /internal/org/audit-events (signed
// aramo-org-s2s-v2 as `ats`, the versioned per-caller allowlist ORG_AUDIT_EVENT_TYPES_BY_CALLER_V1)
// instead of writing identity.IdentityAuditEvent. Best-effort, exactly the IdentityAuditService.writeEvent
// posture it replaces: the change it records already committed, so a failed write (org-service down, a
// refusal) is logged at warn level and swallowed — never rolled back, never surfaced to the person.
export type AtsOrgAuditEvent = Parameters<CompanyAuditSink['writeEvent']>[0];

@Injectable()
export class AtsOrgAuditWriter implements CompanyAuditSink {
  private readonly log = new Logger('AtsOrgAuditWriter');

  constructor(@Inject(ORG_AUDIT_EVENT_WRITER) private readonly org: OrgAuditEventWriter) {}

  async writeEvent(e: AtsOrgAuditEvent, requestId?: string): Promise<void> {
    try {
      await this.org.write(
        { tenant_id: e.tenant_id, actor_type: e.actor_type, actor_id: e.actor_id, event_type: e.event_type, subject_id: e.subject_id, event_payload: e.payload },
        requestId,
      );
    } catch (err) {
      this.log.warn(`organization audit write failed (best-effort): ${e.event_type} tenant ${e.tenant_id}: ${(err as Error).message}`);
    }
  }
}

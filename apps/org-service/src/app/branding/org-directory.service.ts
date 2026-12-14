import { Injectable } from '@nestjs/common';
import { IdentityAuditRepository, IdentityRepository, TenantRepository, type ActorType, type EventType } from '@aramo/identity';
import type { OrgAuditEventRequestV1, OrgTenantStatusV1, OrgUserDisplayNameV1 } from '@aramo/org-connections';

// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-9 / D-8 — org-service owns tenant
// identity, so it answers the user display name, tenant status and organization audit-event operations
// from the SAME stores the callers read and wrote in-process before A3-9:
//   - displayName  IdentityRepository.findUserById(..).display_name (the ATS's sending recruiter; Sign's
//                  Personal label);
//   - tenantStatus TenantRepository.findById (kind, status, is_active — documents-service's tenant checks
//                  and the write freeze);
//   - recordAudit  IdentityAuditRepository.writeEvent — the organization audit ledger Org Home reads (the
//                  ledger org-service already writes its own organization events to), NON-swallowing, with
//                  its event-type and tenant-mapping checks unchanged.
// Null when nothing is on record (the controller answers 404).
@Injectable()
export class OrgDirectoryService {
  constructor(
    private readonly identity: IdentityRepository,
    private readonly tenants: TenantRepository,
    private readonly audit: IdentityAuditRepository,
  ) {}

  async displayName(user_id: string): Promise<OrgUserDisplayNameV1 | null> {
    const u = await this.identity.findUserById(user_id);
    return u === null ? null : { user_id, display_name: u.display_name ?? null };
  }

  async tenantStatus(tenant_id: string): Promise<OrgTenantStatusV1 | null> {
    const t = await this.tenants.findById(tenant_id);
    return t === null ? null : { tenant_id, kind: t.kind, status: t.status, is_active: t.is_active };
  }

  async recordAudit(e: OrgAuditEventRequestV1, requestId: string): Promise<{ id: string }> {
    return this.audit.writeEvent({
      tenant_id: e.tenant_id,
      actor_type: e.actor_type as ActorType,
      actor_id: e.actor_id,
      event_type: e.event_type as EventType,
      subject_id: e.subject_id,
      event_payload: e.event_payload,
      requestId,
    });
  }
}

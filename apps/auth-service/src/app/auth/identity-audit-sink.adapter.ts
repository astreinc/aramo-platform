import { Inject, Injectable, Logger } from '@nestjs/common';
import { ORG_SIGN_IN_DIRECTORY, type OrgSignInDirectory } from '@aramo/org-connections';
import type { AuditRecord, AuditSink } from '@aramo/auth-core';

// Auth-Decoupling PR-4 (ADR-0021 §2) — the Aramo-side adapter implementing auth's
// AuditSink. `context_id` present → a tenant-scoped event; absent → a global event.
// actor_type is 'user' for every event auth emits (session issued/refreshed/reuse/
// revoked), matching the prior inline calls exactly.
//
// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-2 / R-4 — the organization audit ledger is
// org-service's: the event is recorded through POST /internal/org/audit-events (signed as `auth`, allowlist
// version 2). The ledger's own tenant mapping still decides (a session event is tenant-scoped; one sent
// without a tenant is refused and, as before, not written).
//
// R-P4-2 — record MUST NEVER THROW. A refused or failed write is logged and swallowed, so an audit failure
// never breaks a login/refresh/logout. This is the ONLY audit seam auth calls.
@Injectable()
export class IdentityAuditSinkAdapter implements AuditSink {
  private readonly logger = new Logger(IdentityAuditSinkAdapter.name);

  constructor(@Inject(ORG_SIGN_IN_DIRECTORY) private readonly org: OrgSignInDirectory) {}

  async record(event: AuditRecord): Promise<void> {
    try {
      await this.org.recordAudit({
        tenant_id: event.context_id ?? null,
        actor_type: 'user',
        actor_id: event.actor_id,
        event_type: event.event_type,
        subject_id: event.subject_id,
        event_payload: event.payload ?? {},
      });
    } catch (err) {
      // R-P4-2: never throw. Best-effort audit; a failure must not break the flow.
      this.logger.warn(`audit sink record failed (non-blocking): ${(err as Error).message}`);
    }
  }
}

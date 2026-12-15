import { v7 as uuidv7 } from 'uuid';

import type { EventType } from '../audit/identity-audit.repository.js';
import type { PrismaClient } from '../../../prisma/generated/client/client.js';

// Sign Personal (Free) Launch v1.1 (LOCKED) — the Personal signup's organization audit events
// (identity.personal.signup.* and the invite / cleanup events), inserted in the SAME transaction as the
// signup change (the DomainClaimService pattern). D-7(b) S4b: kept here when PersonalRiskService moved to
// @aramo/sign (its risk events reach this ledger through org-service's audit-events command instead).
export async function writePersonalAudit(
  tx: Pick<PrismaClient, 'identityAuditEvent'>,
  e: { event_type: EventType; tenant_id: string | null; subject_id: string; actor_id: string | null; payload: Record<string, unknown> },
): Promise<void> {
  await tx.identityAuditEvent.create({
    data: {
      id: uuidv7(),
      tenant_id: e.tenant_id,
      actor_id: e.actor_id,
      actor_type: e.actor_id === null ? 'system' : 'user',
      event_type: e.event_type,
      subject_id: e.subject_id,
      event_payload: e.payload as never,
    },
  });
}

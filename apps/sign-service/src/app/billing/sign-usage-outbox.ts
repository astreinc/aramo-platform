import { v7 as uuidv7 } from 'uuid';
import type { PrismaRawCapable } from '@aramo/usage-outbox';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-8 + PO ruling F-3 (S5) — the Sign usage outbox (Sign-owned: Domain Isolation
// V1 keeps SQL naming a Sign table in Sign code). One row per Sign metered unit; sign-service's UsageOutboxRelay
// (@aramo/usage-outbox) delivers it to commerce, which records it in the Sign usage ledger (kind ledger).

export const SIGN_USAGE_OUTBOX_TABLE = 'sign."UsageOutbox"';

export interface SignLedgerUsageInput {
  tenant_id: string;
  /** The metered unit (SIGN_USAGE_UNITS). */
  unit: string;
  quantity: number;
  /** Unique per billable unit — the ledger's idempotency key (a retried call must not count twice). */
  idempotency_key: string;
  /** Opaque source reference (never personal data). */
  source_ref: string;
  /** When the billable unit happened; omitted → the database NOW(). */
  occurred_at?: Date;
}

export function enqueueSignLedgerUsage<T extends PrismaRawCapable>(prisma: T, input: SignLedgerUsageInput): ReturnType<T['$executeRaw']> {
  const event_id = uuidv7();
  const occurred = input.occurred_at ?? null;
  return prisma.$executeRaw`
    INSERT INTO sign."UsageOutbox" (event_id, kind, tenant_id, event_type, quantity, occurred_at, idempotency_key, source_ref)
    VALUES (${event_id}::uuid, 'ledger', ${input.tenant_id}::uuid, ${input.unit}, ${input.quantity},
            COALESCE(${occurred}::timestamptz, NOW()), ${input.idempotency_key}, ${input.source_ref})
  ` as ReturnType<T['$executeRaw']>;
}


import { billingLockKey } from '@aramo/commerce-contracts';
// CCP-A6 (Conversion Rule §3.1, C-1, C-2, C-6, C-21) — the shared billing lock and the
// governed-subscription predicate, used by BOTH the self-service path
// (SubscriptionLifecycleService: checkout initiation and webhook application) and the governed
// path (CommercialApplyService), so console and provider writes for one tenant serialize.

type RawExecutor = { $executeRaw: (query: TemplateStringsArray, ...values: unknown[]) => Promise<number> };

/**
 * pg_advisory_xact_lock(hashtextextended('billing:' || tenant_id, 0)) — held until the caller's
 * transaction ends. Every billing write for the tenant takes it first.
 */
export async function takeBillingLock(tx: RawExecutor, tenant_id: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${billingLockKey(tenant_id)}, 0))`;
}

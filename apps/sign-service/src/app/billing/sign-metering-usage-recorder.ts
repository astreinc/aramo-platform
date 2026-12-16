import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService, type SignUsageRecord, type SignUsageRecorderPort } from '@aramo/sign';

import { enqueueSignLedgerUsage } from './sign-usage-outbox.js';

// Sign usage metering (Aramo-Sign-Feature-Parity-Program-Directive-v1_0-LOCKED §5 D-2; Amendment
// A1 §A1.1; Amendment A3 D1/D3) — binds the Sign engine's ONE usage port (SIGN_USAGE_RECORDER_PORT:
// SMS / WhatsApp signing links and SMS one-time passcodes from SignMessagingService, ID
// verification attempts from IdentityVerificationService) to the metering ledger.
//
// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-8 + PO ruling F-3 (S5): the ledger (subscription."UsageLedgerEntry") is
// commerce's. sign-service writes ONE row to its own usage outbox (sign."UsageOutbox", @aramo/usage-outbox) and its
// relay delivers it to commerce, which records it in the ledger — idempotent on the caller idempotency key, priced
// at occurred_at, exactly as the in-process ledger did. A ledger refusal (unit not sold, no subscription, closed
// period, …) is now logged by the relay with its stable reason (usage_outbox_refused); it never reaches the caller.
//
// DARK: while SIGN_USAGE_BILLING_ENABLED is not exactly '1' nothing is written (the ledger would refuse
// USAGE_BILLING_DISABLED anyway). A failed outbox write is logged and never thrown into the recipient's flow.

/** The raw-SQL surface the outbox write needs. */
type SignOutboxDb = Parameters<typeof enqueueSignLedgerUsage>[0];

/** Test seam: the env the flag is read from (production binds none). */
export const SIGN_METERING_RECORDER_ENV = 'SIGN_METERING_RECORDER_ENV';

/** The flag is read here (same name and meaning as libs/subscription usageBillingEnabled: on only when exactly '1'). */
export function signUsageBillingEnabled(env: NodeJS.ProcessEnv): boolean {
  return env['SIGN_USAGE_BILLING_ENABLED'] === '1';
}

/** The opaque source reference of a usage record (never personal data). */
export function usageSourceRef(u: Pick<SignUsageRecord, 'envelope_id' | 'unit'>): string {
  return u.envelope_id !== undefined ? `sign:envelope:${u.envelope_id}` : `sign:unit:${u.unit}`;
}

@Injectable()
export class SignMeteringUsageRecorder implements SignUsageRecorderPort {
  private readonly logger = new Logger(SignMeteringUsageRecorder.name);
  private readonly env: NodeJS.ProcessEnv;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(SIGN_METERING_RECORDER_ENV) env?: NodeJS.ProcessEnv,
  ) {
    this.env = env ?? process.env;
  }

  async record(u: SignUsageRecord): Promise<void> {
    if (!signUsageBillingEnabled(this.env)) return;
    try {
      // The lib PrismaService is a PrismaClient at runtime; its dist typing does not surface $executeRaw.
      await enqueueSignLedgerUsage(this.prisma as unknown as SignOutboxDb, {
        tenant_id: u.tenant_id,
        unit: u.unit,
        quantity: u.quantity,
        idempotency_key: u.idempotency_key,
        source_ref: usageSourceRef(u),
        ...(u.occurred_at === undefined ? {} : { occurred_at: u.occurred_at }),
      });
    } catch (e) {
      this.logger.warn(`usage not recorded (outbox write failed: ${(e as Error).message}) for ${u.unit} under ${u.idempotency_key}`);
    }
  }
}

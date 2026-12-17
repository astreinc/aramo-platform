import type { Logger } from '@nestjs/common';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) S4a — the billing webhooks moved to commerce-service (R-6) and keep the
// ONE vendor-webhook log shape of sign-service's webhook-log.ts (Aramo-Sign-Remaining-Work-Consolidated-
// Directive-v1_0-LOCKED §3 B9), so the production probe (deploy/monitoring/aramo-health-probe.sh,
// MON_RE_SIGN_WEBHOOK, which now also reads the commerce container) alerts on them with the same pattern:
//
//   sign_webhook.rejected source=<source> reason=<REASON>   the request failed authentication
//   sign_webhook.failed source=<source> error=<ErrorName>     an authentic request could not be processed
//
// Only the source, the reason code and the error class are logged: never a body, a header or a payload.

export type BillingWebhookSource = 'stripe_billing' | 'app_store_billing' | 'google_play_billing' | 'razorpay_billing';

const token = (v: string): string => (v.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64) || 'unknown');

export function logWebhookRejected(logger: Pick<Logger, 'warn'>, source: BillingWebhookSource, reason: string): void {
  logger.warn(`sign_webhook.rejected source=${source} reason=${token(reason)}`);
}

export function logWebhookFailed(logger: Pick<Logger, 'warn'>, source: BillingWebhookSource, err: unknown): void {
  const name = err instanceof Error ? err.name : typeof err;
  logger.warn(`sign_webhook.failed source=${source} error=${token(name)}`);
}

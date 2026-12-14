// Documents Amendment A3-4 — the ATS receiver for Aramo Sign's PUBLIC webhook
// (payload public-v1; SignPublicWebhookController). The raw request bytes must
// survive to the HMAC verifier, so main.ts mounts a route-scoped express.raw parser
// at this exact path. The private POST /v1/integrations/sign/events is retired.
export const SIGN_PUBLIC_WEBHOOK_ROUTE = '/v1/integrations/sign/webhooks';

// Events carry ids only (no bytes/PII), so the body is small.
export const SIGN_PUBLIC_WEBHOOK_MAX_BODY_BYTES = 64 * 1024;

// Replay-protection window: reject a signed request whose timestamp is more than
// this many seconds from now (in either direction).
export const ESIGN_WEBHOOK_TIMESTAMP_TOLERANCE_SEC = 300;

export const ESIGN_WEBHOOK_TIMESTAMP_HEADER = 'x-aramo-sign-timestamp';
export const ESIGN_WEBHOOK_SIGNATURE_HEADER = 'x-aramo-sign-signature';
// Sign's delivery headers (webhook-delivery.service.ts): the event id (equal to the
// payload's `id`) and the delivering subscription.
export const SIGN_PUBLIC_WEBHOOK_EVENT_ID_HEADER = 'x-aramo-sign-event-id';
export const SIGN_PUBLIC_WEBHOOK_SUBSCRIPTION_HEADER = 'x-aramo-sign-subscription-id';

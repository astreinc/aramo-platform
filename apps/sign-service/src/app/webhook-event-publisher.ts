import { createHmac } from 'node:crypto';

import { Injectable, Optional } from '@nestjs/common';
import {
  canonicalSignEventType,
  subscriptionWants,
  SignWebhookRepository,
  toPublicWebhookPayload,
  type EsignLifecycleEvent,
  type WebhookDeliveryPort,
  type WebhookDeliveryResult,
} from '@aramo/sign';

// E-Sign OC v2 — canonical outbound lifecycle-event delivery (Independent-Digital-
// Signature-Platform Directive sections 9, 12, 13B). Delivers the GENERIC event to
// the Core consumer-owned receiver over an HMAC-signed HTTPS webhook.
//
// The signature is HMAC-SHA256 over `${timestamp}.${rawBody}` where rawBody is the
// EXACT byte string POSTed (never a re-serialized object) — so Core verifies the
// bytes it actually received and can reject replays outside the timestamp window.
// Events carry ids only; the raw signing capability token never appears here.
export function computeEsignWebhookSignature(timestamp: string, rawBody: string, secret: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('base64');
}

// Sign Unified Product S-5 (directive §4.4.4) — routing. An envelope's events go
// to the webhook SUBSCRIPTIONS of its installation (and, for a first-party
// application, its application-level subscriptions): the event is fanned out into
// one delivery row per subscription (SignWebhookDeliveryService delivers them,
// each signed with that subscription's own secret).
//
// Documents Amendment A3-4 — the legacy single ATS target (SIGN_WEBHOOK_TARGET_URL,
// with its DOCUMENTS_API_URL fallback) and its shared secret are retired: the ATS
// receives Sign events ONLY through its own public-v1 webhook subscription, like any
// other application. An envelope with no subscription is delivered nowhere.
@Injectable()
export class HttpWebhookEventPublisher implements WebhookDeliveryPort {
  constructor(@Optional() private readonly webhooks?: SignWebhookRepository) {}

  async deliver(event: EsignLifecycleEvent): Promise<WebhookDeliveryResult> {
    if (this.webhooks === undefined) return { ok: true };
    const { subscriptions } = await this.webhooks.subscriptionsForEnvelope(event.tenant_id, event.envelope_id);
    if (subscriptions.length === 0) return { ok: true };
    // Public API Phase 1 (R-4) — "all" means the five original types for a pre-Phase-1
    // (internal-v0) subscription; a public-v1 subscription gets the documented payload.
    const type = canonicalSignEventType(event.event_type);
    const matching = subscriptions.filter((s) => subscriptionWants(s, type));
    await this.webhooks.enqueue(
      matching.map((s) => ({
        subscription_id: s.id,
        event_id: event.event_id,
        tenant_id: event.tenant_id,
        envelope_id: event.envelope_id,
        event_type: event.event_type,
        payload: (s.payload_version === 'public-v1' ? toPublicWebhookPayload(event) : event) as unknown as object,
      })),
    );
    return { ok: true };
  }
}

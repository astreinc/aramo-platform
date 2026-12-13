import { randomUUID } from 'node:crypto';

import type { EsignLifecycleEvent } from './ports/lifecycle-event.js';
import type { PrismaService } from './prisma/prisma.service.js';

// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-4 — the webhook event catalog.
//
// LEGACY types are the five published before Phase 1. A subscription that existed before
// Phase 1 (payload internal-v0) and subscribed to "all" keeps receiving only these, and the
// legacy single ATS target receives only these. PROGRESS types are new: written to the same
// transactional outbox, in the same transaction as the state change, and delivered to
// subscriptions that list them (or, for public-v1 subscriptions, that subscribe to "all").

export const LEGACY_WEBHOOK_EVENT_TYPES = [
  'sign.envelope.executed.v1',
  'sign.envelope.declined.v1',
  'sign.envelope.voided.v1',
  'sign.envelope.expired.v1',
  'sign.envelope.purge.v1',
] as const;

export const PROGRESS_WEBHOOK_EVENT_TYPES = ['sign.envelope.sent.v1', 'sign.recipient.viewed.v1', 'sign.recipient.signed.v1'] as const;

export const ALL_WEBHOOK_EVENT_TYPES = [...LEGACY_WEBHOOK_EVENT_TYPES, ...PROGRESS_WEBHOOK_EVENT_TYPES] as const;

export type WebhookPayloadVersion = 'internal-v0' | 'public-v1';

/** Whether a subscription receives an event type (an empty list = "all" for its payload version). */
export function subscriptionWants(sub: { event_types: readonly string[]; payload_version?: string }, event_type: string): boolean {
  if (sub.event_types.length > 0) return sub.event_types.includes(event_type);
  if (sub.payload_version === 'public-v1') return (ALL_WEBHOOK_EVENT_TYPES as readonly string[]).includes(event_type);
  return (LEGACY_WEBHOOK_EVENT_TYPES as readonly string[]).includes(event_type);
}

export const isLegacyWebhookEventType = (t: string): boolean => (LEGACY_WEBHOOK_EVENT_TYPES as readonly string[]).includes(t);

type OutboxTx = { outboxEvent: PrismaService['outboxEvent'] };

/** One progress event in the transactional outbox (refs only — no names, emails or bytes). */
export async function writeProgressEvent(tx: OutboxTx, input: { tenant_id: string; envelope_id: string; event_type: (typeof PROGRESS_WEBHOOK_EVENT_TYPES)[number]; recipient_id?: string }): Promise<void> {
  await tx.outboxEvent.create({
    data: {
      id: randomUUID(),
      tenant_id: input.tenant_id,
      event_type: input.event_type,
      event_payload: {
        envelope_id: input.envelope_id,
        correlation_id: randomUUID(),
        artifact_refs: { executed_document_ids: [], has_certificate: false },
        ...(input.recipient_id !== undefined ? { recipient_id: input.recipient_id } : {}),
      },
    },
  });
}

export interface PublicWebhookPayloadV1 {
  id: string;
  type: string;
  occurred_at: string;
  data: {
    envelope_id: string;
    recipient_id?: string;
    executed_document_ids?: string[];
    has_certificate?: boolean;
    purge?: unknown;
  };
}

/** The public payload (R-4.2): one documented shape, no internal fields. */
export function toPublicWebhookPayload(event: EsignLifecycleEvent): PublicWebhookPayloadV1 {
  return {
    id: event.event_id,
    type: event.event_type,
    occurred_at: event.occurred_at,
    data: {
      envelope_id: event.envelope_id,
      ...(event.recipient_id !== undefined ? { recipient_id: event.recipient_id } : {}),
      ...(event.event_type === 'sign.envelope.executed.v1'
        ? { executed_document_ids: [...event.artifact_refs.executed_document_ids], has_certificate: event.artifact_refs.has_certificate }
        : {}),
      ...(event.purge !== undefined ? { purge: event.purge } : {}),
    },
  };
}

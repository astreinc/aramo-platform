import { Controller, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { RequestId } from '@aramo/common';
import { ExecutedArtifactHashMismatchError } from '@aramo/ats-documents';
import { SignatureRoutingRepository } from '@aramo/signature-routing';

import { EsignWriteBackOrchestrator, EsignWriteBackUnmappableError } from '../../documents/esign-writeback.js';
import { EsignSigningEndedRecorder, signingEndedStatusFor } from '../../documents/esign-signing-ended.js';
import { EsignEnvelopePurgedError, EsignPurgeRecorder, isPurgeEvent, purgeFieldsOf } from '../../documents/esign-purge.js';

import {
  SIGN_PUBLIC_WEBHOOK_EVENT_ID_HEADER,
  ESIGN_WEBHOOK_SIGNATURE_HEADER,
  ESIGN_WEBHOOK_TIMESTAMP_HEADER,
  ESIGN_WEBHOOK_TIMESTAMP_TOLERANCE_SEC,
} from './esign-webhook.constants.js';
import { verifyEsignWebhookSignature } from './esign-webhook-signature.js';

// Documents Amendment A3-4 — the ATS receiver for Aramo Sign's PUBLIC webhook
// (payload public-v1), replacing the retired private POST /v1/integrations/sign/events.
// Aramo Sign is to the ATS what DocuSign is: an external provider reached through its
// public API. The ATS's own first-party webhook subscription (created by the Sign
// operator CLI `first-party-webhook aramo-ats <this url>`) delivers here.
//
// DELIBERATELY UN-GUARDED (like the platform's other signature-verified webhooks):
// the SOLE authority is the HMAC signature keyed by the ATS subscription's OWN secret
// (SIGN_EVENTS_SUBSCRIPTION_SECRET). There is no shared legacy secret and no Aramo
// session. The public payload carries no tenant: the tenant and the governed Document
// come from the ATS's OWN routing record for the envelope (SignatureRequestRoute) —
// an envelope the ATS never routed is acknowledged and ignored (no existence oracle,
// no cross-tenant write). Outcomes:
//   503 — subscription secret unset (dark by construction until provisioned)
//   401 — missing/stale/invalid signature (replay window enforced)
//   400 — malformed public-v1 payload
//   200 — ONLY after durable, idempotent acceptance (or acknowledged-and-ignored)
//   422 — non-retryable evidence failure (hash mismatch / unmappable bundle)
//   502 — transient downstream failure -> Sign redelivers from its own outbox
//
// Delivery is at-least-once; duplicates are harmless: the write-back is idempotent
// per (envelope, envelope_document), signing-ended never overwrites, and a purge fact
// is recorded once per Sign event id.
interface PublicWebhookEvent {
  id: string;
  type: string;
  occurred_at?: string;
  data: { envelope_id: string; purge?: unknown };
}

function parsePublicEvent(raw: Buffer): PublicWebhookEvent | null {
  let v: unknown;
  try {
    v = JSON.parse(raw.toString('utf8'));
  } catch {
    return null;
  }
  const e = v as { id?: unknown; type?: unknown; data?: { envelope_id?: unknown } } | null;
  if (e === null || typeof e !== 'object') return null;
  if (typeof e.id !== 'string' || e.id === '' || typeof e.type !== 'string' || e.type === '') return null;
  if (e.data === null || typeof e.data !== 'object' || typeof e.data.envelope_id !== 'string' || e.data.envelope_id === '') return null;
  return v as PublicWebhookEvent;
}

@Controller('v1/integrations/sign')
export class SignPublicWebhookController {
  constructor(
    private readonly routing: SignatureRoutingRepository,
    private readonly orchestrator: EsignWriteBackOrchestrator,
    // Pipeline & RTR Recon Remediation Directive v1.0 R2 (DEF-12) — declined / expired / voided.
    private readonly signingEnded: EsignSigningEndedRecorder,
    // Retention and Purge directive (ebd41d99) W11 — Sign's copy queued / dequeued / purged.
    private readonly purges: EsignPurgeRecorder,
  ) {}

  @Post('webhooks')
  async receive(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @RequestId() requestId: string,
  ): Promise<{ received: boolean; event_id?: string; ignored?: boolean } | undefined> {
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from([]);
    const verdict = verifyEsignWebhookSignature({
      rawBody,
      timestampHeader: firstHeader(req.headers[ESIGN_WEBHOOK_TIMESTAMP_HEADER]),
      signatureHeader: firstHeader(req.headers[ESIGN_WEBHOOK_SIGNATURE_HEADER]),
      secret: process.env['SIGN_EVENTS_SUBSCRIPTION_SECRET'],
      nowSec: Math.floor(Date.now() / 1000),
      toleranceSec: ESIGN_WEBHOOK_TIMESTAMP_TOLERANCE_SEC,
    });
    if (!verdict.ok) {
      res.status(verdict.reason === 'NO_SECRET' ? 503 : 401);
      return undefined;
    }

    const event = parsePublicEvent(rawBody);
    if (event === null) {
      res.status(400);
      return undefined;
    }
    // The delivery headers, when present, must agree with the signed body.
    const headerEventId = firstHeader(req.headers[SIGN_PUBLIC_WEBHOOK_EVENT_ID_HEADER]);
    if (headerEventId !== undefined && headerEventId !== event.id) {
      res.status(400);
      return undefined;
    }
    const envelope_id = event.data.envelope_id;

    // The purge payload is validated before any lookup (a malformed purge is a 400).
    const purgeFields = isPurgeEvent(event.type) ? purgeFieldsOf(event.data) : null;
    if (isPurgeEvent(event.type) && purgeFields === null) {
      res.status(400);
      return undefined;
    }

    let route: { tenant_id: string; document_id: string; document_revision_id: string } | null;
    try {
      route = await this.routing.findRouteByEnvelope('aramo_sign', envelope_id);
    } catch {
      res.status(502);
      return undefined;
    }
    if (route === null) {
      res.status(200);
      return { received: true, event_id: event.id, ignored: true };
    }
    const tenant_id = route.tenant_id;

    // R2 (DEF-12) — an envelope that ENDED without execution is recorded on its governed
    // Document. Idempotent; never overwrites EXECUTED.
    const ended = signingEndedStatusFor(event.type);
    if (ended !== null) {
      try {
        const outcome = await this.signingEnded.record({ tenant_id, envelope_id, status: ended, requestId });
        res.status(200);
        return { received: true, event_id: event.id, ...(outcome === 'unrouted' ? { ignored: true } : {}) };
      } catch {
        res.status(502);
        return undefined;
      }
    }

    // Retention and Purge W11 — a purge concerns Sign's copy only (idempotent per event id).
    if (purgeFields !== null) {
      try {
        const outcome = await this.purges.record({
          tenant_id,
          envelope_id,
          fact_key: event.id,
          purge_state: purgeFields.purge_state,
          reason: purgeFields.reason,
          purge_due_at: purgeFields.purge_due_at,
          requestId,
        });
        res.status(200);
        return { received: true, event_id: event.id, ...(outcome === 'unrouted' ? { ignored: true } : {}) };
      } catch {
        res.status(502);
        return undefined;
      }
    }

    // Only the executed fact drives write-back; progress facts are acknowledged and ignored.
    if (!isCompletionEvent(event.type)) {
      res.status(200);
      return { received: true, ignored: true, event_id: event.id };
    }

    try {
      await this.orchestrator.writeBackEnvelope({
        tenant_id,
        envelope_id,
        document_id: route.document_id,
        revision_id: route.document_revision_id,
        // The delivered event identifies the event-bound read grant.
        event_id: event.id,
        requestId,
      });
      res.status(200);
      return { received: true, event_id: event.id };
    } catch (e) {
      // A genuine hash mismatch, or a bundle that does not map to the routed revision,
      // is a hard, non-retryable evidence failure.
      if (e instanceof ExecutedArtifactHashMismatchError || e instanceof EsignWriteBackUnmappableError) {
        res.status(422);
        return undefined;
      }
      // Sign already purged its copy before the pull: terminal. Record and acknowledge.
      if (e instanceof EsignEnvelopePurgedError) {
        try {
          await this.purges.record({
            tenant_id,
            envelope_id,
            fact_key: `executed-pull-410:${event.id}`,
            purge_state: 'executed',
            reason: null,
            requestId,
          });
        } catch {
          res.status(502);
          return undefined;
        }
        res.status(200);
        return { received: true, event_id: event.id, ignored: true };
      }
      // Everything else (Sign pull / storage / transient) is retryable.
      res.status(502);
      return undefined;
    }
  }
}

function isCompletionEvent(eventType: string): boolean {
  return eventType.endsWith('envelope.executed.v1') || eventType.endsWith('envelope.completed.v1');
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

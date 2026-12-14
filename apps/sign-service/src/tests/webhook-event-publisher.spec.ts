import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EsignLifecycleEvent } from '@aramo/sign';

import { HttpWebhookEventPublisher, computeEsignWebhookSignature } from '../app/webhook-event-publisher.js';

const EVENT: EsignLifecycleEvent = {
  event_id: 'outbox-1',
  event_type: 'sign.envelope.executed.v1',
  event_version: 1,
  occurred_at: '2026-09-27T12:00:00.000Z',
  tenant_id: 't1',
  envelope_id: 'env-1',
  correlation_id: 'corr-1',
  artifact_refs: { executed_document_ids: ['d1'], has_certificate: true },
};

describe('HttpWebhookEventPublisher (subscriptions only — Documents Amendment A3-4)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env['SIGN_WEBHOOK_SIGNING_SECRET'];
    delete process.env['SIGN_WEBHOOK_TARGET_URL'];
    delete process.env['DOCUMENTS_API_URL'];
  });

  it('computeEsignWebhookSignature signs `timestamp.rawBody` deterministically', () => {
    const a = computeEsignWebhookSignature('1790550123', '{"x":1}', 'secret');
    const b = computeEsignWebhookSignature('1790550123', '{"x":1}', 'secret');
    expect(a).toBe(b);
    // A different timestamp or body changes the signature.
    expect(computeEsignWebhookSignature('1790550124', '{"x":1}', 'secret')).not.toBe(a);
    expect(computeEsignWebhookSignature('1790550123', '{"x":2}', 'secret')).not.toBe(a);
  });

  it('an ATS envelope with no subscription is delivered nowhere — the retired legacy target is never posted to', async () => {
    process.env['SIGN_WEBHOOK_SIGNING_SECRET'] = 'shhh';
    process.env['SIGN_WEBHOOK_TARGET_URL'] = 'http://core.local/v1/integrations/sign/events';
    process.env['DOCUMENTS_API_URL'] = 'http://core.local';
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const webhooks = { subscriptionsForEnvelope: vi.fn(async () => ({ envelope: { source_application: 'aramo-ats', installation_id: null }, subscriptions: [] })), enqueue: vi.fn() };
    await expect(new HttpWebhookEventPublisher(webhooks as never).deliver(EVENT)).resolves.toEqual({ ok: true });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(webhooks.enqueue).not.toHaveBeenCalled();
  });

  it('without the webhook repository nothing is posted anywhere', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(new HttpWebhookEventPublisher().deliver(EVENT)).resolves.toEqual({ ok: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the ATS public-v1 subscription gets the documented public payload', async () => {
    const webhooks = {
      subscriptionsForEnvelope: vi.fn(async () => ({
        envelope: { source_application: 'aramo-ats', installation_id: null },
        subscriptions: [{ id: 'sub-ats', event_types: [], payload_version: 'public-v1' }],
      })),
      enqueue: vi.fn(async () => undefined),
    };
    await expect(new HttpWebhookEventPublisher(webhooks as never).deliver(EVENT)).resolves.toEqual({ ok: true });
    expect(webhooks.enqueue).toHaveBeenCalledWith([
      expect.objectContaining({
        subscription_id: 'sub-ats',
        event_id: 'outbox-1',
        payload: { id: 'outbox-1', type: 'sign.envelope.executed.v1', occurred_at: '2026-09-27T12:00:00.000Z', data: { envelope_id: 'env-1', executed_document_ids: ['d1'], has_certificate: true } },
      }),
    ]);
  });
});

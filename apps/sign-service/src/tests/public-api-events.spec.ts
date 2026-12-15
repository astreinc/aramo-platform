import { ALL_WEBHOOK_EVENT_TYPES, LEGACY_WEBHOOK_EVENT_TYPES, subscriptionWants, toPublicWebhookPayload, type EsignLifecycleEvent } from '@aramo/sign';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SignWebhookDeliveryService } from '../app/integrations/webhook-delivery.service.js';
import { SignWebhookDisabledNotice } from '../app/integrations/webhook-disabled-notice.js';
import { HttpWebhookEventPublisher } from '../app/webhook-event-publisher.js';

import { orgDirectoryFrom } from './helpers/org-directory-from.js';

// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-4 — the event catalog, the public
// payload, legacy subscribers unchanged, and auto-disable with an email.

const TENANT = '11111111-1111-7111-8111-111111111111';
const ENV = '77777777-7777-7777-8777-777777777777';
const event = (event_type: string, over: Partial<EsignLifecycleEvent> = {}): EsignLifecycleEvent => ({
  event_id: '66666666-6666-7666-8666-666666666666',
  event_type,
  event_version: 1,
  occurred_at: '2026-12-13T10:00:00.000Z',
  tenant_id: TENANT,
  envelope_id: ENV,
  correlation_id: 'c',
  artifact_refs: { executed_document_ids: ['d1'], has_certificate: true },
  ...over,
});
const sub = (over: Record<string, unknown> = {}) => ({
  id: 'sub-1',
  application_id: 'app',
  installation_id: 'inst',
  tenant_id: TENANT,
  target_url: 'https://hooks.example.com/a',
  event_types: [] as string[],
  secret_ciphertext: 'x',
  status: 'ACTIVE',
  internal: false,
  created_by: null,
  created_at: new Date(),
  updated_at: new Date(),
  secret_rotated_at: null,
  payload_version: 'public-v1',
  consecutive_dead: 0,
  disabled_reason: null,
  ...over,
});

afterEach(() => vi.restoreAllMocks());

describe('event catalog (R-4.1)', () => {
  it('eight types; the five legacy ones first', () => {
    expect(ALL_WEBHOOK_EVENT_TYPES).toHaveLength(8);
    expect(ALL_WEBHOOK_EVENT_TYPES.slice(0, 5)).toEqual([...LEGACY_WEBHOOK_EVENT_TYPES]);
  });
  it('"all" means the legacy five for an internal-v0 subscription and all eight for public-v1', () => {
    expect(subscriptionWants({ event_types: [], payload_version: 'internal-v0' }, 'sign.recipient.signed.v1')).toBe(false);
    expect(subscriptionWants({ event_types: [], payload_version: 'internal-v0' }, 'sign.envelope.executed.v1')).toBe(true);
    expect(subscriptionWants({ event_types: [], payload_version: 'public-v1' }, 'sign.recipient.signed.v1')).toBe(true);
    expect(subscriptionWants({ event_types: ['sign.envelope.sent.v1'], payload_version: 'internal-v0' }, 'sign.envelope.sent.v1')).toBe(true);
  });
});

describe('public payload v1 (R-4.2)', () => {
  it('has id, type, occurred_at and data only — no tenant, correlation or internal fields', () => {
    const p = toPublicWebhookPayload(event('sign.envelope.executed.v1'));
    expect(p).toEqual({ id: '66666666-6666-7666-8666-666666666666', type: 'sign.envelope.executed.v1', occurred_at: '2026-12-13T10:00:00.000Z', data: { envelope_id: ENV, executed_document_ids: ['d1'], has_certificate: true } });
    expect(toPublicWebhookPayload(event('sign.recipient.viewed.v1', { recipient_id: 'r1' })).data).toEqual({ envelope_id: ENV, recipient_id: 'r1' });
  });
});

describe('publisher routing (R-4.3)', () => {
  it('existing subscribers keep the internal payload; new subscribers get public-v1', async () => {
    const enqueue = vi.fn(async () => undefined);
    const repo = { subscriptionsForEnvelope: vi.fn(async () => ({ envelope: { source_application: 'x', installation_id: 'inst' }, subscriptions: [sub({ id: 'old', payload_version: 'internal-v0' }), sub({ id: 'new' })] })), enqueue };
    await new HttpWebhookEventPublisher(repo as never).deliver(event('sign.envelope.executed.v1'));
    const rows = enqueue.mock.calls[0]?.[0] as unknown as { subscription_id: string; payload: Record<string, unknown> }[];
    expect(rows.find((r) => r.subscription_id === 'old')?.payload['tenant_id']).toBe(TENANT);
    expect(rows.find((r) => r.subscription_id === 'new')?.payload['type']).toBe('sign.envelope.executed.v1');
  });
  it('a new event type is not sent to an old "all" subscriber, nor anywhere for an ATS envelope without a subscription (no legacy target — A3-4)', async () => {
    const enqueue = vi.fn(async () => undefined);
    const repo = { subscriptionsForEnvelope: vi.fn(async () => ({ envelope: { source_application: 'x', installation_id: 'inst' }, subscriptions: [sub({ payload_version: 'internal-v0' })] })), enqueue };
    await new HttpWebhookEventPublisher(repo as never).deliver(event('sign.recipient.signed.v1'));
    expect(enqueue.mock.calls[0]?.[0]).toEqual([]);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const legacy = { subscriptionsForEnvelope: vi.fn(async () => ({ envelope: { source_application: 'aramo-ats', installation_id: null }, subscriptions: [] })), enqueue };
    await expect(new HttpWebhookEventPublisher(legacy as never).deliver(event('sign.envelope.sent.v1'))).resolves.toEqual({ ok: true });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('auto-disable (R-4.6)', () => {
  it('the delivery that disables a subscription sends the notice', async () => {
    const row = { id: 'd1', subscription_id: 'sub-1', event_id: 'e', attempt_count: 14, payload: {}, subscription: sub() };
    const repo = { claimDue: vi.fn(async () => [row]), markFailed: vi.fn(async () => ({ disabled_subscription_id: 'sub-1' })), markDelivered: vi.fn() };
    const notice = { send: vi.fn(async () => 1) };
    const svc = new SignWebhookDeliveryService(repo as never, notice as never);
    vi.spyOn(svc as never, 'deliverOne').mockResolvedValue({ ok: false, error_code: 'HTTP_500' } as never);
    await svc.deliverDueBatch();
    expect(repo.markFailed).toHaveBeenCalledWith('d1', 'HTTP_500', null);
    expect(notice.send).toHaveBeenCalledWith(row.subscription);
  });
  it('the notice goes to the active creator and the owner, once each, naming only the host', async () => {
    const mailer = { send: vi.fn(async () => ({ message_id: 'm' })) };
    const identity = {
      findUserById: vi.fn(async () => ({ id: 'u1', email: 'admin@example.com', is_active: true, deactivated_at: null })),
      findMembership: vi.fn(async () => ({ is_active: true })),
      findTenantOwner: vi.fn(async () => ({ email: 'owner@example.com' })),
    };
    const n = await new SignWebhookDisabledNotice(orgDirectoryFrom(undefined, identity) as never, mailer as never).send({ id: 'sub-1', tenant_id: TENANT, target_url: 'https://hooks.example.com/a?token=secret', created_by: 'u1' });
    expect(n).toBe(2);
    const body = (mailer.send.mock.calls[0]?.[0] as unknown as { text: string }).text;
    expect(body).toContain('hooks.example.com');
    expect(body).not.toContain('token=secret');
  });
});

import type { AuthContextType } from '@aramo/auth';
import { IdempotencyKeyReuseError, IdempotencyRequestInProgressError } from '@aramo/sign';
import { describe, expect, it, vi } from 'vitest';

import { SignApiIdempotency } from '../app/integrations/api-idempotency.js';
import type { SignIntegrationContext } from '../app/integrations/sign-api.guard.js';
import { SignApiService } from '../app/integrations/sign-api.service.js';

// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-3 — list, templates, create from a
// template, replace recipients, add a document, and Idempotency-Key on POSTs.

const TENANT = '11111111-1111-7111-8111-111111111111';
const USER = '22222222-2222-7222-8222-222222222222';
const INST = '44444444-4444-7444-8444-444444444444';
const ENV = '77777777-7777-7777-8777-777777777777';

const auth = (scopes: string[] = ['sign:envelope:read', 'sign:envelope:create', 'sign:envelope:send']): AuthContextType => ({
  sub: USER,
  consumer_type: 'sign',
  actor_kind: 'user',
  tenant_id: TENANT,
  scopes,
  iat: 0,
  exp: 0,
});
const integ = (over: Partial<SignIntegrationContext> = {}): SignIntegrationContext => ({
  application_key: 'example-app',
  application_kind: 'THIRD_PARTY',
  installation_id: INST,
  mode: 'USER',
  external_actor: null,
  external_role: null,
  grant_kind: 'STANDARD',
  bound_envelope_id: null,
  application_id: '33333333-3333-7333-8333-333333333333',
  ...over,
});
const envelope = (over: Record<string, unknown> = {}) => ({ id: ENV, tenant_id: TENANT, status: 'DRAFT', created_by: USER, installation_id: INST, source_application: 'example-app', ...over });

function harness(opts: { env?: ReturnType<typeof envelope>; rows?: unknown[] } = {}) {
  const repo = {
    getEnvelope: vi.fn(async () => opts.env ?? envelope()),
    listForIntegration: vi.fn(async () => opts.rows ?? []),
  };
  const provider = { getEnvelope: vi.fn(async () => ({ envelope_id: ENV, status: 'DRAFT' })) };
  const templates = { list: vi.fn(async () => ({ items: [] })), createEnvelope: vi.fn(async () => ({ envelope_id: ENV })) };
  const drafts = { replaceDraftRecipients: vi.fn(async () => undefined), addDraftDocument: vi.fn(async () => ({ id: 'doc-1' })) };
  const svc = new SignApiService(repo as never, provider as never, {} as never, {} as never, {} as never, undefined, undefined, templates as never, drafts as never);
  return { svc, repo, templates, drafts };
}
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return undefined;
  } catch (e) {
    const err = e as { code?: string; context?: { details?: { reason?: string } } };
    return err.context?.details?.reason ?? err.code;
  }
};

describe('GET /v1/sign/api/envelopes', () => {
  it('lists only this installation’s envelopes, the caller’s own unless read:all, with a cursor', async () => {
    const t = new Date('2026-12-13T10:00:00.000Z');
    const row = (id: string) => ({ id, subject: 's', status: 'SENT', created_by: USER, created_at: t, updated_at: t, sent_at: t, completed_at: null });
    const { svc, repo } = harness({ rows: [row('aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa'), row('bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb')] });
    const page = await svc.list(auth(), integ(), { status: 'sent,completed', limit: '1' }, 'r');
    expect(repo.listForIntegration).toHaveBeenCalledWith(expect.objectContaining({ installation_id: INST, application_key: 'example-app', created_by: USER, statuses: ['SENT', 'COMPLETED'], limit: 2 }));
    expect(page.items).toHaveLength(1);
    expect(page.next_cursor).not.toBeNull();
    await svc.list(auth(['sign:envelope:read', 'sign:envelope:read:all']), integ(), { cursor: page.next_cursor ?? '' }, 'r');
    const second = repo.listForIntegration.mock.calls[1]?.[0] as unknown as Record<string, unknown>;
    expect(second['created_by']).toBeUndefined();
    expect(second['after']).toEqual({ updated_at: t, id: 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa' });
  });
  it('refuses bad filters, cursors and an event-bound grant', async () => {
    const { svc } = harness();
    expect(await code(svc.list(auth(), integ(), { status: 'nonsense' }, 'r'))).toBe('VALIDATION_ERROR');
    expect(await code(svc.list(auth(), integ(), { limit: '500' }, 'r'))).toBe('VALIDATION_ERROR');
    expect(await code(svc.list(auth(), integ(), { cursor: '!!' }, 'r'))).toBe('VALIDATION_ERROR');
    expect(await code(svc.list(auth(), integ({ grant_kind: 'EVENT_ARTIFACT' }), {}, 'r'))).toBe('grant_restricted');
  });
});

describe('templates over the API', () => {
  it('lists with sign:envelope:create standing for template use', async () => {
    const { svc, templates } = harness();
    await svc.listTemplates(auth(), integ(), 'r');
    expect((templates.list.mock.calls[0]?.[0] as unknown as AuthContextType).scopes).toContain('document_template:read');
  });
  it('creates a draft as the user, stamped with this application’s provenance; APPLICATION mode refused', async () => {
    const { svc, templates } = harness();
    await svc.createFromTemplate(auth(), integ(), { template_id: 'x' } as never, 'r');
    expect(templates.createEnvelope.mock.calls[0]?.[3]).toEqual({ source_application: 'example-app', installation_id: INST, origin_actor_kind: 'USER' });
    expect(await code(svc.createFromTemplate(auth(), integ({ mode: 'APPLICATION' }), {} as never, 'r'))).toBe('user_mode_required');
  });
});

describe('draft editing over the API', () => {
  it('replaces recipients in signing order with the create rules', async () => {
    const { svc, drafts } = harness();
    await svc.replaceRecipients(auth(), integ(), ENV, { signers: [{ name: 'B', email: 'b@example.com', signing_order: 2 }, { name: 'A', email: 'a@example.com', signing_order: 1 }] }, 'r');
    expect(drafts.replaceDraftRecipients).toHaveBeenCalledWith({ tenant_id: TENANT, envelope_id: ENV, recipients: [{ name: 'A', email: 'a@example.com' }, { name: 'B', email: 'b@example.com' }] });
    expect(await code(svc.replaceRecipients(auth(), integ(), ENV, { signers: [{ name: 'A', email: 'a@example.com' }, { name: 'B', email: 'A@example.com' }] }, 'r'))).toBe('duplicate_signer_email');
  });
  it('only a draft of this installation, by its sender, can change', async () => {
    expect(await code(harness({ env: envelope({ status: 'SENT' }) }).svc.replaceRecipients(auth(), integ(), ENV, { signers: [{ name: 'A', email: 'a@example.com' }] }, 'r'))).toBe('not_draft');
    expect(await code(harness({ env: envelope({ installation_id: 'other' }) }).svc.replaceRecipients(auth(), integ(), ENV, { signers: [] }, 'r'))).toBe('ENVELOPE_NOT_FOUND');
    expect(await code(harness({ env: envelope({ created_by: 'someone-else' }) }).svc.addDocument(auth(['sign:envelope:read', 'sign:envelope:read:all']), integ(), ENV, {}, 'r'))).toBe('envelope_not_owned');
    expect(await code(harness().svc.addDocument(auth(), integ(), ENV, {}, 'r'))).toBe('VALIDATION_ERROR');
  });
});

describe('Idempotency-Key (R-3)', () => {
  const base = { tenant_id: TENANT, actor_id: USER, installation_id: INST, operation: 'envelopes.create', request: { a: 1 }, requestId: 'r', status: 201 };
  it('no key → runs; fresh → runs and stores; replay → first response', async () => {
    const repo = { begin: vi.fn(async () => ({ kind: 'fresh', id: 'k1' })), complete: vi.fn(async () => undefined), release: vi.fn(async () => undefined) };
    const idem = new SignApiIdempotency(repo as never);
    await expect(idem.run({ ...base, key: undefined }, async () => 'x')).resolves.toBe('x');
    expect(repo.begin).not.toHaveBeenCalled();
    await expect(idem.run({ ...base, key: 'key-12345' }, async () => 'y')).resolves.toBe('y');
    expect(repo.begin.mock.calls[0]?.[0]).toMatchObject({ operation: `api:${INST}:envelopes.create`, key: 'key-12345' });
    expect(repo.complete).toHaveBeenCalledWith('k1', 201, 'y');
    repo.begin.mockResolvedValueOnce({ kind: 'replay', status: 201, body: 'first' } as never);
    await expect(idem.run({ ...base, key: 'key-12345' }, async () => 'second')).resolves.toBe('first');
  });
  it('reuse with another request, or while running → 409; a failure releases the key', async () => {
    const repo = { begin: vi.fn(async () => { throw new IdempotencyKeyReuseError(); }), complete: vi.fn(), release: vi.fn(async () => undefined) };
    const idem = new SignApiIdempotency(repo as never);
    expect(await code(idem.run({ ...base, key: 'key-12345' }, async () => 'x'))).toBe('idempotency_key_reused');
    repo.begin.mockImplementationOnce(async () => { throw new IdempotencyRequestInProgressError(); });
    expect(await code(idem.run({ ...base, key: 'key-12345' }, async () => 'x'))).toBe('idempotency_request_in_progress');
    repo.begin.mockImplementationOnce(async () => ({ kind: 'fresh', id: 'k2' }) as never);
    await expect(idem.run({ ...base, key: 'key-12345' }, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(repo.release).toHaveBeenCalledWith('k2');
    expect(await code(idem.run({ ...base, key: 'bad key!' }, async () => 'x'))).toBe('invalid_idempotency_key');
  });
});

// Aramo-Sign-MCP-Phase-2-Directive-v1_0-LOCKED R-9 — one send rule for a person acting through an app.
describe('sending as a person applies the person’s sending conditions', () => {
  function sendHarness(refuse = false) {
    const repo = { getEnvelope: vi.fn(async () => envelope()) };
    const provider = { sendEnvelope: vi.fn(async () => ({ envelope_id: ENV, status: 'SENT' })) };
    const senders = {
      assertPersonMaySendViaApi: vi.fn(async () => {
        if (refuse) throw Object.assign(new Error('terms'), { code: 'INSUFFICIENT_PERMISSIONS', context: { details: { reason: 'legal_acceptance_required' } } });
      }),
    };
    const svc = new SignApiService(repo as never, provider as never, {} as never, {} as never, {} as never, undefined, undefined, undefined, undefined, senders as never);
    return { svc, provider, senders };
  }
  it('USER mode: checked before sending; a refusal sends nothing', async () => {
    const ok = sendHarness();
    await ok.svc.send(auth(), integ(), ENV, 'r');
    expect(ok.senders.assertPersonMaySendViaApi).toHaveBeenCalledTimes(1);
    expect(ok.provider.sendEnvelope).toHaveBeenCalledTimes(1);
    const no = sendHarness(true);
    expect(await code(no.svc.send(auth(), integ(), ENV, 'r'))).toBe('legal_acceptance_required');
    expect(no.provider.sendEnvelope).not.toHaveBeenCalled();
  });
  it('APPLICATION mode (an app acting alone, e.g. the ATS) is unchanged', async () => {
    const h = sendHarness(true);
    await h.svc.send(auth(), integ({ mode: 'APPLICATION' }), ENV, 'r');
    expect(h.senders.assertPersonMaySendViaApi).not.toHaveBeenCalled();
  });
});

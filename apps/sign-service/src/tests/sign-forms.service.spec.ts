import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AramoError } from '@aramo/common';
import type { AuthContextType } from '@aramo/auth';
import { hashPersonalOtp } from '@aramo/identity-contracts';
import { formEmailHash, formLinkToken, hashFormLinkToken, type SignFormRow } from '@aramo/sign';

import { SignFormsService, ELIGIBILITY_MESSAGE } from '../app/forms/sign-forms.service.js';
import { SignFeatureGate } from '../app/sign-feature.gate.js';

// Aramo-Sign-Forms-1-Directive-v1_0-LOCKED (b4154667) §5 — the Forms service: publishing (R-2) and the
// public flow (R-3) with every dependency stood in. The envelope path itself is the existing
// from-template create + send (their own specs); here: what is called, with what, and in what order.

const TENANT = '01900000-0000-7000-8000-0000000000a1';
const OWNER = '01900000-0000-7000-8000-0000000000b1';
const TEMPLATE = '01900000-0000-7000-8000-0000000000c1';
const VERSION = '01900000-0000-7000-8000-0000000000c2';
const FORM = '01900000-0000-7000-8000-0000000000d1';
const ENVELOPE = '01900000-0000-7000-8000-0000000000e1';
const SECRET = 'test-secret';
const NOW = new Date('2026-12-16T12:00:00Z');

const ON = new SignFeatureGate({ 'sign.forms': 'AVAILABLE', 'sign.templates': 'AVAILABLE' } as never);
const OFF = new SignFeatureGate({ 'sign.forms': 'NOT_AVAILABLE', 'sign.templates': 'AVAILABLE' } as never);
const SCOPES = ['sign:envelope:create', 'sign:envelope:send', 'document_template:read', 'sign:envelope:read'];

function auth(scopes = SCOPES, sub = OWNER): AuthContextType {
  return { sub, tenant_id: TENANT, scopes, consumer_type: 'sign', actor_kind: 'user', iat: 0, exp: 0 } as AuthContextType;
}

const SIGNING = {
  routing_mode: 'SEQUENTIAL',
  roles: [
    { role_key: 'hire', label: 'New hire', kind: 'SIGNER', order: 1 },
    { role_key: 'hr', label: 'HR', kind: 'SIGNER', order: 2 },
  ],
};
const ITEM = { template_id: TEMPLATE, name: 'Onboarding pack', version_id: VERSION, variables: [], signing: SIGNING, template_kind: 'EDITABLE' };
const RENDERED = {
  template_id: TEMPLATE,
  template_version_id: VERSION,
  signature_fields: [
    { role_key: 'hire', field_type: 'SIGNATURE' },
    { role_key: 'hr', field_type: 'SIGNATURE' },
  ],
  field_definitions: [],
};
const HR = { role_key: 'hr', name: 'Anita', email: 'anita@acme.test' };

function formRow(over: Partial<SignFormRow> = {}): SignFormRow {
  return {
    id: FORM,
    tenant_id: TENANT,
    owner_user_id: OWNER,
    name: 'Onboarding',
    template_ref: TEMPLATE,
    template_version_ref: VERSION,
    respondent_role_key: 'hire',
    preset_recipients: [HR],
    preset_cc: [],
    preset_values: {},
    routing_mode: 'SEQUENTIAL',
    max_responses: 100,
    responses_used: 0,
    valid_until: null,
    duplicate_window_days: 7,
    status: 'ACTIVE',
    pause_reason: null,
    paused_notice_at: null,
    link_nonce: 'n'.repeat(43),
    created_at: NOW,
    updated_at: NOW,
    ...over,
  };
}

const TOKEN = formLinkToken(SECRET, FORM, 'n'.repeat(43));

function harness(opts: { gate?: SignFeatureGate; form?: SignFormRow; scopes?: string[]; robot?: 'pass' | 'fail' | 'unavailable'; item?: object; slot?: boolean } = {}) {
  const form = opts.form ?? formRow();
  const forms = {
    create: vi.fn(async (input: Record<string, unknown>) => formRow({ ...(input as Partial<SignFormRow>) })),
    list: vi.fn(async () => [form]),
    get: vi.fn(async () => form),
    findByLinkHash: vi.fn(async (h: string) => (h === hashFormLinkToken(TOKEN) ? form : null)),
    lastResponseAt: vi.fn(async () => null as Date | null),
    codeHistory: vi.fn(async () => [] as Array<{ created_at: Date }>),
    codesSentForFormSince: vi.fn(async () => 0),
    createChallenge: vi.fn(async () => undefined),
    withdrawChallenge: vi.fn(async () => undefined),
    activeChallenge: vi.fn(async () => null as unknown),
    recordAttempt: vi.fn(async () => true),
    takeSlot: vi.fn(async () => opts.slot ?? true),
    releaseSlot: vi.fn(async () => undefined),
    createResponse: vi.fn(async () => 'resp-1'),
    autoPause: vi.fn(async () => true),
    responses: vi.fn(async () => []),
    setStatus: vi.fn(async () => undefined),
    repin: vi.fn(async () => undefined),
    replaceLink: vi.fn(async () => undefined),
    updateSettings: vi.fn(async () => form),
  };
  const context = {
    assertCanAuthor: vi.fn(async () => undefined),
    publicAccountName: vi.fn(async () => 'Acme'),
    activeUserEmail: vi.fn(async () => ({ email: 'owner@acme.test', name: 'Owner' })),
  };
  const templates = {
    assertMayUse: vi.fn(async () => undefined),
    createEnvelope: vi.fn(async () => ({
      envelope: { id: ENVELOPE, recipients: [{ id: 'signer-1', email: 'ravi@mail.test', signing_order: 1 }, { id: 'signer-2', email: HR.email, signing_order: 2 }] },
      template: { template_id: TEMPLATE, version_id: VERSION },
    })),
  };
  const envelopes = { send: vi.fn(async () => ({})), deleteDraft: vi.fn(async () => undefined) };
  const documents = {
    list: vi.fn(async () => ({ items: [opts.item ?? ITEM] })),
    render: vi.fn(async () => RENDERED),
  };
  const authorization = { resolveCurrent: vi.fn(async () => ({ status: 'ok' as const, scopes: opts.scopes ?? SCOPES })) };
  const robot = { verify: vi.fn(async () => ({ verdict: opts.robot ?? 'pass' })) };
  const engine = { issueFormSession: vi.fn(async () => ({ session_id: 's1', signer_id: 'signer-1', raw_token: 'raw-session', expires_at: new Date(NOW.getTime() + 1800_000) })) };
  const notifier = { notify: vi.fn(async () => ({ delivered: true })) };
  const svc = new SignFormsService(
    forms as never,
    opts.gate ?? ON,
    context as never,
    templates as never,
    envelopes as never,
    documents as never,
    authorization as never,
    robot as never,
    engine as never,
    notifier as never,
  );
  return { svc, forms, context, templates, envelopes, documents, authorization, robot, engine, notifier };
}

async function refusal(p: Promise<unknown>): Promise<{ status: number; reason: unknown; code: string }> {
  try {
    await p;
  } catch (e) {
    const err = e as AramoError;
    return { status: err.statusCode, reason: (err.context.details as { reason?: unknown } | undefined)?.reason, code: err.code };
  }
  throw new Error('expected a refusal');
}

beforeEach(() => {
  process.env['SIGN_WEBHOOK_SIGNING_SECRET'] = SECRET;
  process.env['ARAMO_SIGN_BASE_URL'] = 'https://sign.example.test';
});

describe('FORMS-1 publishing (R-2)', () => {
  it('dark: refused while sign.forms is NOT_AVAILABLE (F-D7)', async () => {
    const h = harness({ gate: OFF });
    expect((await refusal(h.svc.list(auth(), 'r'))).code).toBe('ESIGN_FEATURE_NOT_AVAILABLE');
  });

  it('a plan without templates (Free) is refused by the template gate', async () => {
    const h = harness();
    h.templates.assertMayUse.mockRejectedValueOnce(new AramoError('ESIGN_FEATURE_NOT_AVAILABLE', 'no', 403, { requestId: 'r', details: { reason: 'templates_not_in_plan' } }));
    expect((await refusal(h.svc.create(auth(), { name: 'x', template_id: TEMPLATE }, 'r'))).reason).toBe('templates_not_in_plan');
  });

  it('needs create and send', async () => {
    const h = harness();
    expect((await refusal(h.svc.list(auth(['document_template:read', 'sign:envelope:create']), 'r'))).code).toBe('INSUFFICIENT_PERMISSIONS');
  });

  it('publishes: pinned to the listed version, the respondent = the first signing role, the link derived', async () => {
    const h = harness();
    const v = await h.svc.create(auth(), { name: 'Onboarding', template_id: TEMPLATE, recipients: [HR] }, 'r', NOW);
    const input = h.forms.create.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(input).toMatchObject({ template_ref: TEMPLATE, template_version_ref: VERSION, respondent_role_key: 'hire', max_responses: 100, duplicate_window_days: 7, routing_mode: 'SEQUENTIAL', owner_user_id: OWNER });
    expect(input['link_token_hash']).toBe(hashFormLinkToken(formLinkToken(SECRET, input['id'] as string, input['link_nonce'] as string)));
    expect(v.link_url).toBe(`https://sign.example.test/f/${formLinkToken(SECRET, input['id'] as string, input['link_nonce'] as string)}`);
  });

  it('refuses a template that cannot be a form, with the reason (nothing stored)', async () => {
    const h = harness();
    const r = await refusal(h.svc.create(auth(), { name: 'Onboarding', template_id: TEMPLATE, recipients: [] }, 'r', NOW));
    expect(r).toMatchObject({ status: 422, reason: 'form_template_not_eligible' });
    expect(h.forms.create).not.toHaveBeenCalled();
  });

  it('FORMS-1-DV-2 — a template with fields the sender fills is refused', async () => {
    const h = harness();
    h.documents.render.mockResolvedValueOnce({ ...RENDERED, field_definitions: [{ field_key: 'salary', signer_role: 'hire', sender_filled: true }] } as never);
    const err = (await h.svc.create(auth(), { name: 'Onboarding', template_id: TEMPLATE, recipients: [HR] }, 'r', NOW).catch((e) => e)) as AramoError;
    expect((err.context.details as { eligibility?: string }).eligibility).toBe('sender_filled_fields');
    expect(err.message).toBe(ELIGIBILITY_MESSAGE.sender_filled_fields);
  });

  it('limits: max responses 1..10 000, duplicate window 0..90, expiry in the future', async () => {
    const h = harness();
    const base = { name: 'Onboarding', template_id: TEMPLATE, recipients: [HR] };
    expect((await refusal(h.svc.create(auth(), { ...base, max_responses: 0 }, 'r', NOW))).reason).toBe('max_responses_invalid');
    expect((await refusal(h.svc.create(auth(), { ...base, max_responses: 10_001 }, 'r', NOW))).reason).toBe('max_responses_invalid');
    expect((await refusal(h.svc.create(auth(), { ...base, duplicate_window_days: 91 }, 'r', NOW))).reason).toBe('duplicate_window_days_invalid');
    expect((await refusal(h.svc.create(auth(), { ...base, valid_until: '2026-12-01T00:00:00Z' }, 'r', NOW))).reason).toBe('valid_until_past');
  });

  it("another user's form reads as not found; a manage-all user may see it", async () => {
    const h = harness({ form: formRow({ owner_user_id: '01900000-0000-7000-8000-0000000000b9' }) });
    expect((await refusal(h.svc.get(auth(), FORM, 'r'))).status).toBe(404);
    const v = await h.svc.get(auth([...SCOPES, 'sign:envelope:manage:all']), FORM, 'r');
    expect(v.form.mine).toBe(false);
  });

  it('resume refuses while a newer template version exists (Update form first, R-5)', async () => {
    const h = harness({ form: formRow({ status: 'PAUSED', pause_reason: 'template_changed' }), item: { ...ITEM, version_id: '01900000-0000-7000-8000-0000000000c9' } });
    expect((await refusal(h.svc.resume(auth(), FORM, 'r'))).reason).toBe('form_template_changed');
  });
});

describe('FORMS-1 public flow (R-3)', () => {
  it('an unknown or closed link reads as not found; dark reads as paused', async () => {
    expect((await refusal(harness().svc.publicView('x'.repeat(43), 'r'))).status).toBe(404);
    expect((await refusal(harness({ form: formRow({ status: 'CLOSED' }) }).svc.publicView(TOKEN, 'r'))).status).toBe(404);
    expect((await harness({ gate: OFF }).svc.publicView(TOKEN, 'r', NOW)).state).toBe('paused');
    expect(await harness().svc.publicView(TOKEN, 'r', NOW)).toEqual({ form_name: 'Onboarding', account_name: 'Acme', state: 'open', robot_check: true });
  });

  it('start: the robot check is required (fail closed), then a code to the email', async () => {
    expect((await refusal(harness({ robot: 'fail' }).svc.start(TOKEN, { name: 'Ravi', email: 'ravi@mail.test' }, '1.2.3.4', 'r', NOW))).reason).toBe('robot_check_failed');
    expect((await refusal(harness({ robot: 'unavailable' }).svc.start(TOKEN, { name: 'Ravi', email: 'ravi@mail.test' }, '1.2.3.5', 'r', NOW))).status).toBe(503);
    const h = harness();
    const out = await h.svc.start(TOKEN, { name: 'Ravi', email: 'ravi@mail.test', robot_token: 't' }, '1.2.3.6', 'r', NOW);
    expect(out.sent).toBe(true);
    const sent = h.notifier.notify.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(sent).toMatchObject({ kind: 'FORM_EMAIL_CODE', to_email: 'ravi@mail.test', envelope_subject: 'Onboarding' });
    expect(String(sent['one_time_code'])).toMatch(/^\d{6}$/);
    // No envelope is touched at start.
    expect(h.templates.createEnvelope).not.toHaveBeenCalled();
  });

  it("start refuses a preset person's email, a duplicate within the window, and a full or paused form", async () => {
    expect((await refusal(harness().svc.start(TOKEN, { name: 'A', email: HR.email }, '1.2.4.1', 'r', NOW))).reason).toBe('form_email_in_use');
    const dup = harness();
    dup.forms.lastResponseAt.mockResolvedValueOnce(new Date(NOW.getTime() - 60_000));
    expect((await refusal(dup.svc.start(TOKEN, { name: 'R', email: 'ravi@mail.test' }, '1.2.4.2', 'r', NOW))).reason).toBe('form_duplicate_response');
    expect((await refusal(harness({ form: formRow({ responses_used: 100 }) }).svc.start(TOKEN, { name: 'R', email: 'r@m.test' }, '1.2.4.3', 'r', NOW))).reason).toBe('form_limit_reached');
    expect((await refusal(harness({ form: formRow({ status: 'PAUSED', pause_reason: 'manual' }) }).svc.start(TOKEN, { name: 'R', email: 'r@m.test' }, '1.2.4.4', 'r', NOW))).reason).toBe('form_paused');
  });

  it('start: an undelivered code is withdrawn and refused', async () => {
    const h = harness();
    h.notifier.notify.mockResolvedValueOnce({ delivered: false });
    expect((await refusal(h.svc.start(TOKEN, { name: 'R', email: 'r@m.test' }, '1.2.5.1', 'r', NOW))).reason).toBe('code_not_delivered');
    expect(h.forms.withdrawChallenge).toHaveBeenCalled();
  });

  function withCode(h: ReturnType<typeof harness>, code: string) {
    // The real code hash of `code`, bound to the challenge id (hashPersonalOtp(id, 'email', code)).
    h.forms.activeChallenge.mockResolvedValue({ id: 'ch-1', code_hash: hashPersonalOtp('ch-1', 'email', code), status: 'ACTIVE', attempts: 0, expires_at: new Date(NOW.getTime() + 600_000), created_at: NOW });
    return Promise.resolve();
  }

  it('verify: a wrong code creates nothing', async () => {
    const h = harness();
    await withCode(h, '123456');
    expect((await refusal(h.svc.verify(TOKEN, { name: 'Ravi', email: 'ravi@mail.test', code: '654321' }, '1.2.6.1', 'r', NOW))).reason).toBe('otp_mismatch');
    expect(h.templates.createEnvelope).not.toHaveBeenCalled();
    expect(h.forms.takeSlot).not.toHaveBeenCalled();
  });

  it('verify: the envelope is created and sent as the PUBLISHER, the respondent first and not emailed, then their FORM session', async () => {
    const h = harness();
    await withCode(h, '123456');
    const out = await h.svc.verify(TOKEN, { name: 'Ravi', email: 'ravi@mail.test', code: '123456' }, '9.9.9.9', 'r', NOW);
    expect(out).toMatchObject({ token: 'raw-session', signer_id: 'signer-1' });
    const [publisher, body] = h.templates.createEnvelope.mock.calls[0] as unknown as [AuthContextType, Record<string, unknown>];
    expect(publisher).toMatchObject({ sub: OWNER, tenant_id: TENANT, actor_kind: 'user' });
    expect(publisher.scopes).toEqual(SCOPES); // re-read from org-service (R-4), not assumed
    expect(body).toMatchObject({ template_id: TEMPLATE, routing_mode: 'SEQUENTIAL', recipients: [{ role_key: 'hire', name: 'Ravi', email: 'ravi@mail.test' }, HR] });
    expect(h.envelopes.send).toHaveBeenCalledWith(publisher, ENVELOPE, {}, 'r', { ip: '9.9.9.9', no_invitation_for: 'signer-1' });
    expect(h.forms.createResponse).toHaveBeenCalledWith({ tenant_id: TENANT, form_id: FORM, email_hash: formEmailHash(FORM, 'ravi@mail.test'), envelope_id: ENVELOPE });
    expect(h.engine.issueFormSession).toHaveBeenCalledWith(TENANT, ENVELOPE, 'signer-1', FORM, NOW);
    expect(h.forms.recordAttempt).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'VERIFIED' }));
  });

  it('verify: the publisher may no longer send → the form pauses (owner_unavailable), they are told, nothing is created', async () => {
    const h = harness({ scopes: ['sign:envelope:read'] });
    await withCode(h, '123456');
    expect((await refusal(h.svc.verify(TOKEN, { name: 'Ravi', email: 'ravi@mail.test', code: '123456' }, '1.2.7.1', 'r', NOW))).reason).toBe('form_paused');
    expect(h.forms.autoPause).toHaveBeenCalledWith(TENANT, FORM, 'owner_unavailable', NOW);
    expect(h.notifier.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'FORM_PAUSED', audience: 'SENDER', form_pause_reason: 'owner_unavailable' }));
    expect(h.templates.createEnvelope).not.toHaveBeenCalled();
  });

  it('verify: a newer template version → the form pauses (template_changed), nothing is created', async () => {
    const h = harness({ item: { ...ITEM, version_id: '01900000-0000-7000-8000-0000000000c9' } });
    await withCode(h, '123456');
    expect((await refusal(h.svc.verify(TOKEN, { name: 'Ravi', email: 'ravi@mail.test', code: '123456' }, '1.2.7.2', 'r', NOW))).reason).toBe('form_paused');
    expect(h.forms.autoPause).toHaveBeenCalledWith(TENANT, FORM, 'template_changed', NOW);
    expect(h.templates.createEnvelope).not.toHaveBeenCalled();
  });

  it('verify: no slot left → refused before any envelope', async () => {
    const h = harness({ slot: false });
    await withCode(h, '123456');
    expect((await refusal(h.svc.verify(TOKEN, { name: 'Ravi', email: 'ravi@mail.test', code: '123456' }, '1.2.7.3', 'r', NOW))).status).toBe(409);
    expect(h.templates.createEnvelope).not.toHaveBeenCalled();
  });

  it('verify: the allowance is used up at send → the draft is deleted, the slot released, the form pauses (R-6)', async () => {
    const h = harness();
    await withCode(h, '123456');
    h.envelopes.send.mockRejectedValueOnce(new AramoError('ESIGN_ALLOWANCE_EXHAUSTED', 'used up', 409, { requestId: 'r' }));
    expect((await refusal(h.svc.verify(TOKEN, { name: 'Ravi', email: 'ravi@mail.test', code: '123456' }, '1.2.7.4', 'r', NOW))).reason).toBe('form_paused');
    expect(h.envelopes.deleteDraft).toHaveBeenCalled();
    expect(h.forms.releaseSlot).toHaveBeenCalledWith(TENANT, FORM);
    expect(h.forms.autoPause).toHaveBeenCalledWith(TENANT, FORM, 'allowance_exhausted', NOW);
    expect(h.forms.createResponse).not.toHaveBeenCalled();
  });

  it('verify: any other send refusal (e.g. the Personal risk gate) reveals nothing and leaves nothing behind', async () => {
    const h = harness();
    await withCode(h, '123456');
    h.envelopes.send.mockRejectedValueOnce(new AramoError('ESIGN_SEND_BLOCKED', 'risk', 403, { requestId: 'r', details: { reason: 'risk_restricted' } }));
    const r = await refusal(h.svc.verify(TOKEN, { name: 'Ravi', email: 'ravi@mail.test', code: '123456' }, '1.2.7.5', 'r', NOW));
    expect(r).toMatchObject({ status: 503, reason: 'form_unavailable' });
    expect(h.envelopes.deleteDraft).toHaveBeenCalled();
    expect(h.forms.releaseSlot).toHaveBeenCalled();
  });
});

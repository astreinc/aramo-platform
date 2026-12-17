import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthContextType } from '@aramo/auth';
import { FEATURE_AVAILABILITY, type SignTemplateEntitlement } from '@aramo/commerce-contracts';
import {
  ESIGN_S2S_SIGNATURE_HEADER,
  ESIGN_S2S_TIMESTAMP_HEADER,
  documentsS2sBodyDigest,
  verifyEsignServiceRequest,
} from '@aramo/documents-contracts';
import { type FilledTemplateDocument } from '@aramo/template-fill';

import { DocumentTemplatesHttpAdapter, type DocumentTemplatesPort } from '../app/document-templates-http.adapter.js';
import { SIGN_TEMPLATES_FEATURE, SignFeatureGate } from '../app/sign-feature.gate.js';
import { SenderContextService } from '../app/sender/sender-context.service.js';
import { SenderTemplatesService } from '../app/sender/sender-templates.service.js';

import { orgDisplayNamesFrom } from './helpers/org-display-names.js';
import { orgDirectoryFrom } from './helpers/org-directory-from.js';

// DOC-TEMPLATE-LIB-1 T-5 — Implementation Directive v1.0 (LOCKED) §7.2–7.4.
//   - plan capability gate (sign.templates) in BOTH states (production registry =
//     AVAILABLE since the PO authorization of 2026-11-01; DARK test registry = NOT_AVAILABLE)
//   - the session must hold document_template:read (and sign:envelope:create for an
//     envelope) BEFORE any Documents call
//   - the envelope is a Sign console draft whose document is the template-made PDF Sign rendered
//     itself, stored OWNED like an upload (Documents Amendment A2-4); sign-service writes nothing
//     to Documents and never references a Documents revision (no CORE_REF)
//   - the S2S adapter signs every call, binds the POST body digest, fails closed.

const TENANT = '11111111-1111-7111-8111-111111111111';
const USER = '22222222-2222-7222-8222-222222222222';
const TEMPLATE = '33333333-3333-7333-8333-333333333333';
const AVAILABLE = { [SIGN_TEMPLATES_FEATURE]: 'AVAILABLE' as const };

function auth(scopes: string[]): AuthContextType {
  return { sub: USER, tenant_id: TENANT, scopes, consumer_type: 'sign' } as unknown as AuthContextType;
}
const SENDER_SCOPES = ['sign:envelope:read', 'sign:envelope:create', 'sign:envelope:send', 'sign:contact:read', 'document_template:read'];

// A2-3 / A2-4 — what Sign's own fill-in returns for "Use": the PDF bytes (stored OWNED) and the
// envelope inputs (formerly the documents-service render answer with its CORE_REF revision).
const RENDERED: FilledTemplateDocument = {
  bytes: new Uint8Array(Buffer.from('%PDF-1.7 template-made')),
  sha256: 'a'.repeat(64),
  title: 'Right to Represent',
  template_id: TEMPLATE,
  template_version_id: '66666666-6666-7666-8666-666666666666',
  version_number: 3,
  signature_fields: [
    { field_type: 'SIGNATURE', page_number: 0, x: 72, y: 120, width: 200, height: 40 },
    { field_type: 'SIGN_DATE', page_number: 0, x: 300, y: 120, width: 120, height: 20 },
  ],
  field_definitions: [],
  signing: null,
};

// Amendment M-A6 §3.2 — a template with two SIGNER roles and one CC role.
const SIGNING: NonNullable<FilledTemplateDocument['signing']> = {
  roles: [
    { role_key: 'client', label: 'Client', kind: 'SIGNER', order: 1 },
    { role_key: 'agency', label: 'Agency', kind: 'SIGNER', order: 2 },
    { role_key: 'hr_copy', label: 'HR copy', kind: 'CC', order: 3 },
  ],
  routing_mode: 'SEQUENTIAL',
  default_subject: 'Please sign the agreement',
  default_message: 'Template message',
};
const ROLE_FIELDS = (['client', 'agency'] as const).flatMap((role_key, i) =>
  (['SIGNATURE', 'SIGNER_NAME', 'SIGN_DATE'] as const).map((field_type, j) => ({ field_type, page_number: 0, x: 60 + j * 170, y: 300 - i * 90, width: 160, height: 20, role_key })),
);
const RENDERED_ROLES: FilledTemplateDocument = {
  ...RENDERED,
  signature_fields: ROLE_FIELDS,
  field_definitions: [
    { field_key: 'agency_initials', field_type: 'INITIALS', signer_role: 'agency', required: true, page_number: 0, x: 500, y: 40, width: 40, height: 20 },
    { field_key: 'unplaced', field_type: 'TEXT', signer_role: 'client', required: false, page_number: null, x: null, y: null, width: null, height: null },
    { field_key: 'cc_field', field_type: 'TEXT', signer_role: 'hr_copy', required: false, page_number: 0, x: 1, y: 1, width: 10, height: 10 },
  ],
  signing: SIGNING,
};
const LISTED = { template_id: TEMPLATE, signing: SIGNING };

function harness(opts: { registry?: Record<string, 'AVAILABLE' | 'NOT_AVAILABLE'>; kind?: string; roles?: boolean; plan?: SignTemplateEntitlement } = {}) {
  const documents: DocumentTemplatesPort = {
    list: vi.fn(async () => ({ items: opts.roles === true ? [LISTED as never] : [{ template_id: TEMPLATE, signing: null } as never], unavailable: [] })),
    preview: vi.fn(async () => ({}) as never),
    render: vi.fn(async () => (opts.roles === true ? RENDERED_ROLES : RENDERED)),
  };
  const gate = new SignFeatureGate(opts.registry);
  const context = {
    assertCanAuthor: vi.fn(async () => {
      if ((opts.kind ?? 'BUSINESS') !== 'BUSINESS') throw Object.assign(new Error('personal'), { code: 'INSUFFICIENT_PERMISSIONS' });
    }),
    tenantKind: vi.fn(async () => opts.kind ?? 'BUSINESS'),
    personalLabelOf: vi.fn(async () => 'Deepika — Personal'),
  };
  const repo = {
    createDraft: vi.fn(async () => ({ id: 'env-1', status: 'DRAFT', subject: 'Right to Represent' })),
    addDraftCoreRefDocument: vi.fn(async () => ({ id: 'edoc-core-ref', title: 'Right to Represent', ordinal: 0 })),
    bindTemplateDraft: vi.fn(async () => []),
  };
  const envelopes = {
    // A2-4 — the template-made PDF is stored like an upload (OWNED).
    attachTemplateDocument: vi.fn(async () => ({ id: 'edoc-1' })),
    replaceRecipients: vi.fn(async () => ({ recipients: [{ id: 'signer-1' }] })),
    replaceFields: vi.fn(async () => ({})),
    detail: vi.fn(async () => ({ id: 'env-1', status: 'DRAFT' })),
  };
  // Feature-Parity 1.1 — the plan (default: a paid plan that includes templates).
  const entitlements = { of: vi.fn(async (): Promise<SignTemplateEntitlement> => opts.plan ?? { kind: 'INCLUDED', plan_key: 'aramo-sign-standard-business-v1' }) };
  const svc = new SenderTemplatesService(documents, gate, context as never, repo as never, envelopes as never, entitlements as never);
  return { svc, documents, repo, envelopes, context, entitlements };
}

// PO authorization (R-8) 2026-11-01: sign.templates is AVAILABLE in production; the dark path uses DARK.
const DARK = { ...FEATURE_AVAILABILITY, 'sign.templates': 'NOT_AVAILABLE' as const };

describe('plan capability sign.templates — NOT_AVAILABLE (test registry)', () => {
  it('the production registry has sign.templates AVAILABLE (PO 2026-11-01)', () => {
    expect(new SignFeatureGate().isAvailable(SIGN_TEMPLATES_FEATURE)).toBe(true);
    expect(new SignFeatureGate(DARK).isAvailable(SIGN_TEMPLATES_FEATURE)).toBe(false);
  });

  it('refuses list / preview / from-template with ESIGN_FEATURE_NOT_AVAILABLE (403) and never calls Documents', async () => {
    const h = harness({ registry: DARK });
    const a = auth(SENDER_SCOPES);
    await expect(h.svc.list(a, 'r')).rejects.toMatchObject({ code: 'ESIGN_FEATURE_NOT_AVAILABLE', statusCode: 403 });
    await expect(h.svc.preview(a, TEMPLATE, {}, 'r')).rejects.toMatchObject({ code: 'ESIGN_FEATURE_NOT_AVAILABLE' });
    await expect(h.svc.createEnvelope(a, { template_id: TEMPLATE }, 'r')).rejects.toMatchObject({ code: 'ESIGN_FEATURE_NOT_AVAILABLE' });
    expect(h.documents.list).not.toHaveBeenCalled();
    expect(h.documents.preview).not.toHaveBeenCalled();
    expect(h.documents.render).not.toHaveBeenCalled();
    expect(h.repo.createDraft).not.toHaveBeenCalled();
  });
});

// Aramo Sign Feature-Parity 1.1 (Directive v1.0 LOCKED §5 D-1; Catalog v2 P-6) — after the
// launch gate and the session scope, the PLAN: Free never gets templates. Sign never creates a
// template (PO locked model): templates are adopted and approved in Org Home's Template Studio.
describe('Feature-Parity 1.1 — the plan includes templates (sign.templates AVAILABLE in a test registry)', () => {
  const a = () => auth(SENDER_SCOPES);
  it('P-6 — the Free plan is refused on list / preview / from-template before any Documents call', async () => {
    const h = harness({ registry: AVAILABLE, plan: { kind: 'NONE', plan_key: 'aramo-sign-free-personal-v1', reason: 'free_plan' } });
    for (const call of [() => h.svc.list(a(), 'r'), () => h.svc.preview(a(), TEMPLATE, {}, 'r'), () => h.svc.createEnvelope(a(), { template_id: TEMPLATE }, 'r')]) {
      await expect(call()).rejects.toMatchObject({
        code: 'ESIGN_FEATURE_NOT_AVAILABLE',
        statusCode: 403,
        context: { details: { feature_key: SIGN_TEMPLATES_FEATURE, reason: 'templates_not_in_plan', plan_key: 'aramo-sign-free-personal-v1' } },
      });
    }
    expect(h.documents.list).not.toHaveBeenCalled();
    expect(h.documents.preview).not.toHaveBeenCalled();
    expect(h.documents.render).not.toHaveBeenCalled();
    expect(h.repo.createDraft).not.toHaveBeenCalled();
  });

  it('no Sign subscription → ESIGN_NOT_SUBSCRIBED; a subscription that does not send → subscription_inactive', async () => {
    const none = harness({ registry: AVAILABLE, plan: { kind: 'NOT_SUBSCRIBED' } });
    await expect(none.svc.list(a(), 'r')).rejects.toMatchObject({ code: 'ESIGN_NOT_SUBSCRIBED', statusCode: 403 });
    const lapsed = harness({ registry: AVAILABLE, plan: { kind: 'NONE', plan_key: 'aramo-sign-standard-business-v1', reason: 'subscription_inactive' } });
    await expect(lapsed.svc.list(a(), 'r')).rejects.toMatchObject({ code: 'ESIGN_FEATURE_NOT_AVAILABLE', context: { details: { reason: 'subscription_inactive' } } });
    expect(none.documents.list).not.toHaveBeenCalled();
    expect(lapsed.documents.list).not.toHaveBeenCalled();
  });

  it('a paid plan (Standard, Business, Professional, Enterprise) is let through to the Documents library', async () => {
    const h = harness({ registry: AVAILABLE, plan: { kind: 'INCLUDED', plan_key: 'aramo-sign-standard-personal-v1' } });
    await h.svc.list(a(), 'r');
    expect(h.entitlements.of).toHaveBeenCalledWith(TENANT);
    expect(h.documents.list).toHaveBeenCalledTimes(1);
  });

  it('the launch gate is checked before the plan: NOT_AVAILABLE never reads the plan', async () => {
    const h = harness({ registry: DARK });
    await expect(h.svc.list(a(), 'r')).rejects.toMatchObject({ code: 'ESIGN_FEATURE_NOT_AVAILABLE' });
    expect(h.entitlements.of).not.toHaveBeenCalled();
  });
});

describe('plan capability sign.templates — AVAILABLE (test registry)', () => {
  it('lists through the Documents API with the session tenant only', async () => {
    const h = harness({ registry: AVAILABLE });
    await h.svc.list(auth(SENDER_SCOPES), 'r');
    expect(h.documents.list).toHaveBeenCalledWith({ tenant_id: TENANT, requestId: 'r' });
  });

  it('refuses a session without document_template:read BEFORE calling Documents', async () => {
    const h = harness({ registry: AVAILABLE });
    const a = auth(SENDER_SCOPES.filter((s) => s !== 'document_template:read'));
    await expect(h.svc.list(a, 'r')).rejects.toMatchObject({ code: 'INSUFFICIENT_PERMISSIONS', statusCode: 403 });
    await expect(h.svc.preview(a, TEMPLATE, {}, 'r')).rejects.toMatchObject({ code: 'INSUFFICIENT_PERMISSIONS' });
    await expect(h.svc.createEnvelope(a, { template_id: TEMPLATE }, 'r')).rejects.toMatchObject({ code: 'INSUFFICIENT_PERMISSIONS' });
    expect(h.documents.list).not.toHaveBeenCalled();
    expect(h.documents.preview).not.toHaveBeenCalled();
    expect(h.documents.render).not.toHaveBeenCalled();
  });

  // FIXED-PREVIEW-1 A1-2 — the app asks for the PDF; sent on only when true, refused when not a boolean.
  it('forwards include_pdf only when true and refuses a non-boolean before any Documents call', async () => {
    const h = harness({ registry: AVAILABLE });
    await h.svc.preview(auth(SENDER_SCOPES), TEMPLATE, { values: {}, include_pdf: true }, 'r');
    expect(h.documents.preview).toHaveBeenLastCalledWith({ tenant_id: TENANT, template_id: TEMPLATE, values: {}, include_pdf: true, actor_id: USER, requestId: 'r' });
    await h.svc.preview(auth(SENDER_SCOPES), TEMPLATE, { values: {}, include_pdf: false }, 'r');
    expect(h.documents.preview).toHaveBeenLastCalledWith({ tenant_id: TENANT, template_id: TEMPLATE, values: {}, include_pdf: false, actor_id: USER, requestId: 'r' });
    const calls = h.documents.preview.mock.calls.length;
    await expect(h.svc.preview(auth(SENDER_SCOPES), TEMPLATE, { include_pdf: 'yes' }, 'r')).rejects.toMatchObject({ statusCode: 400, context: { details: { field: 'include_pdf' } } });
    expect(h.documents.preview.mock.calls.length).toBe(calls);
  });

  // TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 5, L-2 — no internal account label in previews.
  // Documents Amendment A2-5 — the header is made by Sign's fill-in from the organization-branding
  // contract (a2-sign-template-fill.spec.ts proves the Personal label); the preview is returned as
  // the fill-in made it, with no identity read here.
  it('the preview is Sign\'s own fill-in, returned unchanged (no identity read for the header)', async () => {
    const personal = harness({ registry: AVAILABLE, kind: 'PERSONAL' });
    const filled = { title: 'T', letterhead: { organization_name: 'Deepika — Personal', logo_available: false } };
    vi.mocked(personal.documents.preview).mockResolvedValue(filled as never);
    expect(await personal.svc.preview(auth(SENDER_SCOPES), TEMPLATE, {}, 'r')).toBe(filled);
    expect(personal.context.personalLabelOf).not.toHaveBeenCalled();
  });

  it('refuses an envelope without sign:envelope:create (template read alone is not enough)', async () => {
    const h = harness({ registry: AVAILABLE });
    await expect(h.svc.createEnvelope(auth(['sign:envelope:read', 'document_template:read']), { template_id: TEMPLATE }, 'r')).rejects.toMatchObject({
      code: 'INSUFFICIENT_PERMISSIONS',
      context: { details: { missing_scopes: ['sign:envelope:create'] } },
    });
    expect(h.documents.render).not.toHaveBeenCalled();
  });

  it('refuses a PERSONAL tenant before rendering', async () => {
    const h = harness({ registry: AVAILABLE, kind: 'PERSONAL' });
    await expect(h.svc.createEnvelope(auth(SENDER_SCOPES), { template_id: TEMPLATE }, 'r')).rejects.toThrow();
    expect(h.documents.render).not.toHaveBeenCalled();
  });

  it('validates the request before rendering (no Document is created for a bad request)', async () => {
    const h = harness({ registry: AVAILABLE });
    const a = auth(SENDER_SCOPES);
    await expect(h.svc.createEnvelope(a, { template_id: 'nope' }, 'r')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(h.svc.createEnvelope(a, { template_id: TEMPLATE, values: { k: 1 } }, 'r')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(h.svc.createEnvelope(a, { template_id: TEMPLATE, signer: { name: 'A', email: 'bad' } }, 'r')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(h.svc.createEnvelope(a, { template_id: TEMPLATE, idempotency_key: 'x' }, 'r')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(h.documents.render).not.toHaveBeenCalled();
  });

  it('happy path — Sign renders; the draft holds the OWNED template-made PDF; the signer gets the signature area', async () => {
    const h = harness({ registry: AVAILABLE });
    const out = await h.svc.createEnvelope(
      auth(SENDER_SCOPES),
      { template_id: TEMPLATE, values: { 'talent.full_name': 'Jordan Signer' }, idempotency_key: 'client-key-0001', signer: { name: 'Jordan Signer', email: 'jordan@x.test' } },
      'r',
    );
    expect(h.documents.render).toHaveBeenCalledWith({
      tenant_id: TENANT,
      template_id: TEMPLATE,
      values: { 'talent.full_name': 'Jordan Signer' },
      actor_id: USER,
      requestId: 'r',
    });
    // M-A6 §3.6 — template provenance is recorded on every from-template draft.
    expect(h.repo.createDraft).toHaveBeenCalledWith({
      tenant_id: TENANT,
      subject: 'Right to Represent',
      created_by: USER,
      template_ref: TEMPLATE,
      template_version_ref: RENDERED.template_version_id,
    });
    // A2-4 — stored like an upload (OWNED, the exact rendered bytes); never a CORE_REF reference.
    expect(h.envelopes.attachTemplateDocument).toHaveBeenCalledWith(auth(SENDER_SCOPES), { envelope_id: 'env-1', title: 'Right to Represent', bytes: RENDERED.bytes }, 'r');
    expect(h.repo.addDraftCoreRefDocument).not.toHaveBeenCalled();
    const fields = (h.envelopes.replaceFields.mock.calls[0] as unknown[])[2] as { fields: Array<Record<string, unknown>> };
    expect(fields.fields).toEqual([
      { envelope_document_id: 'edoc-1', signer_id: 'signer-1', field_type: 'SIGNATURE', page_number: 0, x: 72, y: 120, width: 200, height: 40, required: true },
      { envelope_document_id: 'edoc-1', signer_id: 'signer-1', field_type: 'SIGN_DATE', page_number: 0, x: 300, y: 120, width: 120, height: 20, required: true },
    ]);
    expect(out.template).toEqual({ template_id: TEMPLATE, version_id: RENDERED.template_version_id, version_number: 3 });
    expect(out.suggested_fields).toHaveLength(2);
  });

  it('without a signer — no recipients or fields are written; the render gets the values and the actor only', async () => {
    const h = harness({ registry: AVAILABLE });
    await h.svc.createEnvelope(auth(SENDER_SCOPES), { template_id: TEMPLATE, subject: 'Custom subject' }, 'r');
    // A2-4 — no Documents row is written, so no idempotency key is sent anywhere.
    expect(h.documents.render).toHaveBeenCalledWith({ tenant_id: TENANT, template_id: TEMPLATE, values: {}, actor_id: USER, requestId: 'r' });
    expect(h.repo.createDraft).toHaveBeenCalledWith({
      tenant_id: TENANT,
      subject: 'Custom subject',
      created_by: USER,
      template_ref: TEMPLATE,
      template_version_ref: RENDERED.template_version_id,
    });
    expect(h.envelopes.replaceRecipients).not.toHaveBeenCalled();
    expect(h.envelopes.replaceFields).not.toHaveBeenCalled();
  });
});

describe('sender context — templates permission + feature availability', () => {
  const tenants = {
    findById: async () => ({ id: TENANT, name: 'Acme', kind: 'BUSINESS' }),
    findSlugById: async () => 'acme',
    findOrganizationNameById: async () => 'Acme',
  };
  const identity = { findUserById: async () => ({ email: 'u@x.test', display_name: 'U' }), findMembership: async () => null, findRoleKeysForMembership: async () => [] };
  it('production registry → features.templates true (PO 2026-11-01); permission follows document_template:read', async () => {
    const v = await new SenderContextService(orgDirectoryFrom(tenants, identity) as never, orgDisplayNamesFrom(identity)).context(auth(SENDER_SCOPES), 'r');
    // M-A5 §3.7 — sign.in_person_signing is AVAILABLE in the production registry.
    // Feature-Parity (Amendment A1) — sign.qes and sign.india_estamp stay NOT_AVAILABLE.
    // Sign Feature-Parity §1.21 — sign.custom_roles ships NOT_AVAILABLE (dark).
    // M-A5 §3.7 — sign.in_person_signing is AVAILABLE in the production registry;
    // Feature-Parity §1.17 / §1.9 — witness stays dark; delegate AVAILABLE (PO 2026-11-17, Business).
    // PO authorization (R-8) 2026-11-01 — templates, access code and reports are AVAILABLE;
    // SIGN-FREE-PARITY-1 S3 (FP-R4) — the email code is AVAILABLE on every plan.
    // FORMS-1 F-D7 — sign.forms ships dark (NOT_AVAILABLE) until the PO's switch.
    expect(v.features).toEqual({ templates: true, in_person_signing: true, witness_signing: false, delegate_signing: true, access_code: true, sms_delivery: false, whatsapp_delivery: false, sms_otp: false, email_otp: true, id_verification: false, kba: false, custom_roles: false, payments: false, qes: false, india_estamp: false, reports: true, forms: false });
    expect(v.permissions.templates).toBe(true);
  });
  it('AVAILABLE → features.templates true; no document_template:read → permission false', async () => {
    const v = await new SenderContextService(orgDirectoryFrom(tenants, identity) as never, orgDisplayNamesFrom(identity), new SignFeatureGate(AVAILABLE)).context(auth(['sign:envelope:read']), 'r');
    expect(v.features).toMatchObject({ templates: true });
    expect(v.permissions.templates).toBe(false);
  });
  it('Sign Feature-Parity §1.21 — features.custom_roles follows sign.custom_roles availability, BUSINESS only', async () => {
    const on = new SignFeatureGate({ ...AVAILABLE, 'sign.custom_roles': 'AVAILABLE' });
    expect((await new SenderContextService(orgDirectoryFrom(tenants, identity) as never, orgDisplayNamesFrom(identity), on).context(auth(SENDER_SCOPES), 'r')).features.custom_roles).toBe(true);
    const personal = { ...tenants, findById: async () => ({ id: TENANT, name: 'Me', kind: 'PERSONAL', status: 'ACTIVE' }) };
    expect((await new SenderContextService(orgDirectoryFrom(personal, identity) as never, orgDisplayNamesFrom(identity), on).context(auth(SENDER_SCOPES), 'r')).features.custom_roles).toBe(false);
  });
});

// Documents Amendment A2-1 — the approved-template answer for Sign's chosen template (an editable
// rtr-generated-v1 version without a letterhead).
const APPROVED = {
  template_id: TEMPLATE,
  template_version_id: '66666666-6666-7666-8666-666666666666',
  template_name: 'Right to Represent',
  version_number: 3,
  render_schema_version: 'rtr-generated-v1',
  content: { render_schema_version: 'rtr-generated-v1', title: 'Right to Represent', blocks: [{ type: 'TEXT', text: 'I, {{talent.full_name}}, agree.' }] },
  owner_scope: 'PLATFORM',
  source: 'PLATFORM_DEFAULT',
  letterhead: null,
  details: {
    template_kind: 'EDITABLE',
    document_type: { id: 'd0c50005-0000-7000-8000-000000000001', key: 'RIGHT_TO_REPRESENT', name: 'Right to Represent' },
    variable_catalog: [{ key: 'talent.full_name', label: 'Talent full name', group: 'Talent', sample: 'Jordan Sample', classification: 'SENDER' }],
    unresolvable_keys: [],
    field_definitions: [],
    fixed_form: null,
  },
};

describe('DocumentTemplatesHttpAdapter — the signed Documents channel', () => {
  const saved = { ...process.env };
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    process.env['SIGN_WEBHOOK_SIGNING_SECRET'] = 'unit-secret';
    // Phase 4a R-5 — the template adapters read DOCUMENTS_SERVICE_URL (documents-service).
    process.env['DOCUMENTS_SERVICE_URL'] = 'http://core.test';
    fetchMock = vi.fn(async () => new Response(JSON.stringify(APPROVED), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    process.env = { ...saved };
    vi.unstubAllGlobals();
  });

  it('fails closed without the secret — no request is sent', async () => {
    delete process.env['SIGN_WEBHOOK_SIGNING_SECRET'];
    await expect(new DocumentTemplatesHttpAdapter().list({ tenant_id: TENANT, requestId: 'r' })).rejects.toMatchObject({ code: 'ESIGN_SERVICE_AUTH_UNAVAILABLE', statusCode: 503 });
    await expect(new DocumentTemplatesHttpAdapter().approved({ tenant_id: TENANT, template_id: TEMPLATE, letterhead: true, actor_id: USER, requestId: 'r' })).rejects.toMatchObject({
      code: 'ESIGN_SERVICE_AUTH_UNAVAILABLE',
      statusCode: 503,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // A2-1 (D-1, D-10) — the ONE approved-template contract, product sign, Sign's existing signature.
  it('approved — signed (aramo-sign-s2s-v1) over the exact path + query, with the body bound by body_sha256', async () => {
    const out = await new DocumentTemplatesHttpAdapter().approved({ tenant_id: TENANT, template_id: TEMPLATE, letterhead: true, actor_id: USER, requestId: 'r' });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit & { headers: Record<string, string> }];
    const u = new URL(url);
    expect(u.pathname).toBe('/internal/documents/templates/approved');
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body).toEqual({ tenant_id: TENANT, document_type_id: null, product: 'sign', client_id: null, letterhead: true, actor_id: USER, template_id: TEMPLATE });
    expect(u.searchParams.get('body_sha256')).toBe(documentsS2sBodyDigest(body));
    const verdict = verifyEsignServiceRequest({
      method: 'POST',
      path: u.pathname,
      rawQuery: u.search,
      timestampHeader: init.headers[ESIGN_S2S_TIMESTAMP_HEADER],
      signatureHeader: init.headers[ESIGN_S2S_SIGNATURE_HEADER],
      secret: 'unit-secret',
      nowSec: Math.floor(Date.now() / 1000),
    });
    expect(verdict).toEqual({ ok: true });
    // Decoded with the shared fill-in library (content re-validated).
    expect(out).toMatchObject({ kind: 'EDITABLE', template: { template_id: TEMPLATE, version_number: 3 } });
  });

  it('passes a typed refusal through with its status', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: 'RTR_TEMPLATE_BINDING_MISSING', message: 'Fill in every template field', details: { binding_key: 'talent.full_name' } } }), { status: 422 }),
    );
    await expect(new DocumentTemplatesHttpAdapter().list({ tenant_id: TENANT, requestId: 'r' })).rejects.toMatchObject({
      code: 'RTR_TEMPLATE_BINDING_MISSING',
      statusCode: 422,
      context: { details: { binding_key: 'talent.full_name' } },
    });
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'TEMPLATE_NOT_FOUND', message: 'not available' } }), { status: 404 }));
    await expect(new DocumentTemplatesHttpAdapter().approved({ tenant_id: TENANT, template_id: TEMPLATE, letterhead: false, actor_id: USER, requestId: 'r' })).rejects.toMatchObject({
      code: 'TEMPLATE_NOT_FOUND',
      statusCode: 404,
    });
  });

  it('a refusal of sign-service itself (401/403) never reaches the browser as a session error', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'AUTH_REQUIRED', message: 'x' } }), { status: 401 }));
    await expect(new DocumentTemplatesHttpAdapter().list({ tenant_id: TENANT, requestId: 'r' })).rejects.toMatchObject({ code: 'INTERNAL_ERROR', statusCode: 502 });
  });

  // A2 acceptance 5 — documents-service down or answering something malformed: a clear 503, nothing made.
  it('documents-service unreachable or malformed ⇒ 503 DOCUMENTS_SERVICE_UNAVAILABLE', async () => {
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(new DocumentTemplatesHttpAdapter().approved({ tenant_id: TENANT, template_id: TEMPLATE, letterhead: true, actor_id: USER, requestId: 'r' })).rejects.toMatchObject({
      code: 'DOCUMENTS_SERVICE_UNAVAILABLE',
      statusCode: 503,
      context: { details: { reason: 'documents_unreachable' } },
    });
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ...APPROVED, details: { ...APPROVED.details, template_kind: 'FIXED_FORM' } }), { status: 200 }));
    await expect(new DocumentTemplatesHttpAdapter().approved({ tenant_id: TENANT, template_id: TEMPLATE, letterhead: true, actor_id: USER, requestId: 'r' })).rejects.toMatchObject({
      code: 'DOCUMENTS_SERVICE_UNAVAILABLE',
      context: { details: { reason: 'documents_malformed' } },
    });
    fetchMock.mockResolvedValueOnce(new Response('upstream', { status: 502 }));
    await expect(new DocumentTemplatesHttpAdapter().list({ tenant_id: TENANT, requestId: 'r' })).rejects.toMatchObject({ code: 'DOCUMENTS_SERVICE_UNAVAILABLE', statusCode: 503 });
  });
});

// Amendment M-A6 §3.5 — from-template with role binding.
describe('from-template — multi-role binding (M-A6 §3.5)', () => {
  const a = auth(SENDER_SCOPES);
  const recipients = [
    { role_key: 'agency', name: 'Agency Rep', email: 'agency@x.test' },
    { role_key: 'client', name: 'Client Signer', email: 'client@x.test' },
  ];
  const cc = [{ role_key: 'hr_copy', name: 'HR', email: 'hr@x.test' }];

  it('binds each SIGNER role once in role order, CC roles as copy recipients (ON_COMPLETION), fields through the internal path, provenance + template defaults', async () => {
    const h = harness({ registry: AVAILABLE, roles: true });
    const out = await h.svc.createEnvelope(a, { template_id: TEMPLATE, values: { 'requisition.title': 'Analyst' }, recipients, cc }, 'r');
    expect(h.repo.createDraft).toHaveBeenCalledWith({
      tenant_id: TENANT,
      subject: 'Please sign the agreement',
      created_by: USER,
      template_ref: TEMPLATE,
      template_version_ref: RENDERED.template_version_id,
    });
    const bind = (h.repo.bindTemplateDraft.mock.calls[0] as unknown[])[0] as {
      routing_mode: string;
      message: string | null;
      recipients: Array<Record<string, unknown>>;
      fields: Array<Record<string, unknown>>;
    };
    expect(bind.routing_mode).toBe('SEQUENTIAL');
    expect(bind.message).toBe('Template message');
    expect(bind.recipients).toEqual([
      { role_key: 'client', name: 'Client Signer', email: 'client@x.test', signing_order: 1, recipient_kind: 'SIGNER' },
      { role_key: 'agency', name: 'Agency Rep', email: 'agency@x.test', signing_order: 2, recipient_kind: 'SIGNER' },
      { role_key: 'hr_copy', name: 'HR', email: 'hr@x.test', signing_order: 3, recipient_kind: 'RECEIVES_COPY', copy_delivery: 'ON_COMPLETION' },
    ]);
    // 6 role-block placements (SIGNER_NAME included — not limited by the public whitelist)
    // + the placed INITIALS definition; the unplaced and the CC-role definitions are skipped.
    expect(bind.fields.map((f) => `${f['role_key']}:${f['field_type']}`)).toEqual([
      'client:SIGNATURE',
      'client:SIGNER_NAME',
      'client:SIGN_DATE',
      'agency:SIGNATURE',
      'agency:SIGNER_NAME',
      'agency:SIGN_DATE',
      'agency:INITIALS',
    ]);
    expect(h.envelopes.replaceRecipients).not.toHaveBeenCalled();
    expect(h.envelopes.replaceFields).not.toHaveBeenCalled();
    expect(out.signing).toEqual(SIGNING);
  });

  it('the request overrides the template routing mode, message and subject', async () => {
    const h = harness({ registry: AVAILABLE, roles: true });
    await h.svc.createEnvelope(a, { template_id: TEMPLATE, recipients, routing_mode: 'PARALLEL', message: '  Hello  ', subject: 'Own subject' }, 'r');
    const bind = (h.repo.bindTemplateDraft.mock.calls[0] as unknown[])[0] as { routing_mode: string; message: string | null };
    expect(bind).toMatchObject({ routing_mode: 'PARALLEL', message: 'Hello' });
    expect((h.repo.createDraft.mock.calls[0] as unknown[])[0]).toMatchObject({ subject: 'Own subject' });
  });

  it('refuses every binding error BEFORE the render (no Document is created)', async () => {
    const reason = async (body: Record<string, unknown>): Promise<unknown> => {
      const h = harness({ registry: AVAILABLE, roles: true });
      try {
        await h.svc.createEnvelope(a, { template_id: TEMPLATE, ...body }, 'r');
        return 'NO_ERROR';
      } catch (e) {
        expect(h.documents.render).not.toHaveBeenCalled();
        expect(h.repo.createDraft).not.toHaveBeenCalled();
        return (e as { context?: { details?: { reason?: unknown } } }).context?.details?.reason;
      }
    };
    expect(await reason({ recipients, signer: { name: 'A', email: 'a@x.test' } })).toBe('signer_and_recipients');
    expect(await reason({ recipients: [recipients[0]] })).toBe('role_unbound');
    expect(await reason({ recipients: [...recipients, { role_key: 'client', name: 'Again', email: 'again@x.test' }] })).toBe('role_bound_twice');
    expect(await reason({ recipients: [...recipients, { role_key: 'nobody', name: 'N', email: 'n@x.test' }] })).toBe('unknown_role');
    expect(await reason({ recipients: [recipients[0], { role_key: 'hr_copy', name: 'HR', email: 'hr@x.test' }] })).toBe('role_not_signer');
    expect(await reason({ recipients, cc: [{ role_key: 'client', name: 'C', email: 'c2@x.test' }] })).toBe('role_not_cc');
    expect(await reason({ recipients, cc: [{ role_key: 'hr_copy', name: 'HR', email: 'CLIENT@x.test' }] })).toBe('duplicate_email');
    expect(await reason({ recipients, routing_mode: 'RANDOM' })).toBe('routing_mode_invalid');
    expect(await reason({ recipients: [{ role_key: 'client', name: 'C', email: 'bad' }] })).toBe('email_invalid');
    expect(await reason({ template_id: TEMPLATE, routing_mode: 'PARALLEL' })).toBe('recipients_required');
    expect(await reason({ signer: { name: 'Solo', email: 'solo@x.test' } })).toBe('template_has_roles');
  });

  it('a template without roles refuses recipients (use signer); an unknown or foreign template is not found', async () => {
    const plain = harness({ registry: AVAILABLE });
    await expect(plain.svc.createEnvelope(a, { template_id: TEMPLATE, recipients }, 'r')).rejects.toMatchObject({ context: { details: { reason: 'template_has_no_roles' } } });
    const other = harness({ registry: AVAILABLE, roles: true });
    await expect(other.svc.createEnvelope(a, { template_id: '77777777-7777-7777-8777-777777777777', recipients }, 'r')).rejects.toMatchObject({
      code: 'TEMPLATE_NOT_FOUND',
      statusCode: 404,
    });
    expect(other.documents.render).not.toHaveBeenCalled();
  });

  it('a version whose roles changed between choice and render is refused, never re-bound', async () => {
    const h = harness({ registry: AVAILABLE, roles: true });
    (h.documents.render as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ...RENDERED_ROLES, signing: { ...SIGNING, roles: SIGNING.roles.slice(0, 1) } });
    await expect(h.svc.createEnvelope(a, { template_id: TEMPLATE, recipients }, 'r')).rejects.toMatchObject({
      code: 'TEMPLATE_VERSION_NOT_ACTIVE',
      context: { details: { reason: 'template_roles_changed' } },
    });
    expect(h.repo.createDraft).not.toHaveBeenCalled();
  });
});

// TEMPLATE-PRODUCT-1 (Implementation Directive v1.0 LOCKED) §7.4 — "Use" an Aramo fixed form: the
// frozen official PDF plus its placed fields mapped to recipients by role. A fixed form has no
// drawn signature block, so a field that cannot be placed — or a signing role with no field — is
// refused BEFORE the envelope is created (never silently dropped).
describe('from-template — Aramo fixed form (TEMPLATE-PRODUCT-1 §7.4)', () => {
  const a = auth(SENDER_SCOPES);
  const recipients = [
    { role_key: 'agency', name: 'Agency Rep', email: 'agency@x.test' },
    { role_key: 'client', name: 'Client Signer', email: 'client@x.test' },
  ];
  const def = (field_key: string, field_type: string, signer_role: string | null, over: Record<string, unknown> = {}) => ({
    field_key,
    field_type,
    signer_role,
    required: true,
    page_number: 0,
    x: 72,
    y: 72,
    width: 160,
    height: 24,
    ...over,
  });
  const FIXED: FilledTemplateDocument = {
    ...RENDERED_ROLES,
    signature_fields: [],
    field_definitions: [def('client_sig', 'SIGNATURE', 'client'), def('client_date', 'SIGN_DATE', 'client'), def('agency_sig', 'SIGNATURE', 'agency'), def('agency_box', 'CHECKBOX', 'agency', { required: false })],
    template_kind: 'FIXED_FORM',
  };

  it('maps every placed field to its role recipient (no drawn block)', async () => {
    const h = harness({ registry: AVAILABLE, roles: true });
    (h.documents.render as ReturnType<typeof vi.fn>).mockResolvedValueOnce(FIXED);
    await h.svc.createEnvelope(a, { template_id: TEMPLATE, recipients }, 'r');
    const bind = (h.repo.bindTemplateDraft.mock.calls[0] as unknown[])[0] as { fields: Array<Record<string, unknown>> };
    expect(bind.fields.map((f) => `${f['role_key']}:${f['field_type']}:${f['required']}`)).toEqual([
      'client:SIGNATURE:true',
      'client:SIGN_DATE:true',
      'agency:SIGNATURE:true',
      'agency:CHECKBOX:false',
    ]);
  });

  it('refuses an unplaceable field or a signing role without a field before the envelope exists', async () => {
    for (const [defs, reason] of [
      [[...FIXED.field_definitions, def('loose', 'TEXT', 'client', { page_number: null })], 'fixed_form_field_unplaceable'],
      [[...FIXED.field_definitions, def('img', 'IMAGE', 'client')], 'fixed_form_field_unplaceable'],
      [FIXED.field_definitions.filter((d) => d.signer_role !== 'agency'), 'fixed_form_role_without_field'],
    ] as const) {
      const h = harness({ registry: AVAILABLE, roles: true });
      (h.documents.render as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ...FIXED, field_definitions: defs });
      await expect(h.svc.createEnvelope(a, { template_id: TEMPLATE, recipients }, 'r')).rejects.toMatchObject({ code: 'TEMPLATE_VERSION_NOT_ACTIVE', context: { details: { reason } } });
      expect(h.repo.createDraft).not.toHaveBeenCalled();
    }
  });
});

// FIELD-PARITY-1 (Aramo-Sign-Field-Placement-Enterprise-Parity-Directive-v1_0-LOCKED) §4 P1-3 / P1-4
// — a template field carries its Sign settings onto the envelope field unchanged, and a signer
// field the template surface cannot carry is refused (409, named) before the envelope exists:
// never silently dropped.
describe('from-template — FIELD-PARITY-1 P1-4: settings carried, no silent drop', () => {
  const a = auth(SENDER_SCOPES);
  const recipients = [
    { role_key: 'agency', name: 'Agency Rep', email: 'agency@x.test' },
    { role_key: 'client', name: 'Client Signer', email: 'client@x.test' },
  ];
  const def = (field_key: string, field_type: string, signer_role: string | null, over: Record<string, unknown> = {}) => ({
    field_key,
    field_type,
    signer_role,
    required: true,
    page_number: 0,
    x: 72,
    y: 72,
    width: 160,
    height: 24,
    ...over,
  });
  const box = (field_key: string, over: Record<string, unknown> = {}) =>
    def(field_key, 'CHECKBOX', 'client', { required: false, label: `Option ${field_key}`, group_key: 'colour', group_rule: 'SELECT_ONE', min_selected: 1, ...over });
  const WITH_SETTINGS: FilledTemplateDocument = {
    ...RENDERED_ROLES,
    signature_fields: ROLE_FIELDS,
    field_definitions: [
      def('client_name_typed', 'SIGNER_NAME', 'client', { name_mode: 'SIGNER_ENTERED' }),
      def('agency_name', 'SIGNER_NAME', 'agency', { name_mode: null }),
      box('red'),
      box('blue'),
      // A value the renderer already printed (no signer role): never placed, never refused.
      def('notes', 'MULTILINE_TEXT', null, { page_number: null, x: null, y: null, width: null, height: null }),
    ],
  };
  const reasonOf = (e: unknown): unknown => (e as { context?: { details?: unknown } }).context?.details;

  it('multi-role: label, group, rule, minimum and name mode reach the envelope fields (NULL name mode = SIGNER_PROFILE)', async () => {
    const h = harness({ registry: AVAILABLE, roles: true });
    (h.documents.render as ReturnType<typeof vi.fn>).mockResolvedValueOnce(WITH_SETTINGS);
    await h.svc.createEnvelope(a, { template_id: TEMPLATE, recipients }, 'r');
    const bind = (h.repo.bindTemplateDraft.mock.calls[0] as unknown[])[0] as { fields: Array<Record<string, unknown>> };
    const placed = bind.fields.slice(ROLE_FIELDS.length);
    expect(placed).toEqual([
      expect.objectContaining({ role_key: 'client', field_type: 'SIGNER_NAME', name_mode: 'SIGNER_ENTERED', label: null, group_key: null }),
      expect.objectContaining({ role_key: 'agency', field_type: 'SIGNER_NAME', name_mode: 'SIGNER_PROFILE' }),
      expect.objectContaining({ role_key: 'client', field_type: 'CHECKBOX', label: 'Option red', group_key: 'colour', group_rule: 'SELECT_ONE', min_selected: 1, name_mode: null }),
      expect.objectContaining({ role_key: 'client', field_type: 'CHECKBOX', label: 'Option blue', group_key: 'colour', group_rule: 'SELECT_ONE', min_selected: 1, name_mode: null }),
    ]);
  });

  it('a field from a provider without settings maps exactly as before (all NULL; SIGNER_NAME → SIGNER_PROFILE)', async () => {
    const h = harness({ registry: AVAILABLE, roles: true });
    (h.documents.render as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ...RENDERED_ROLES, field_definitions: [def('n', 'SIGNER_NAME', 'client'), def('c', 'CHECKBOX', 'agency')] });
    await h.svc.createEnvelope(a, { template_id: TEMPLATE, recipients }, 'r');
    const bind = (h.repo.bindTemplateDraft.mock.calls[0] as unknown[])[0] as { fields: Array<Record<string, unknown>> };
    expect(bind.fields.slice(ROLE_FIELDS.length)).toEqual([
      expect.objectContaining({ field_type: 'SIGNER_NAME', label: null, group_key: null, group_rule: null, min_selected: null, name_mode: 'SIGNER_PROFILE' }),
      expect.objectContaining({ field_type: 'CHECKBOX', label: null, group_key: null, group_rule: null, min_selected: null, name_mode: null }),
    ]);
  });

  it('multi-role: a signer field of a type the template surface cannot carry is refused 409, naming it (was a silent drop)', async () => {
    // FIELD-PARITY-1 P3 — every catalog template type is carried now; PAYMENT never is (P1-6).
    for (const field_type of ['PAYMENT', 'STAMP']) {
      const h = harness({ registry: AVAILABLE, roles: true });
      (h.documents.render as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ...RENDERED_ROLES, field_definitions: [def('due', field_type, 'client')] });
      const e = await h.svc.createEnvelope(a, { template_id: TEMPLATE, recipients }, 'r').catch((x: unknown) => x);
      expect(e).toMatchObject({ code: 'TEMPLATE_VERSION_NOT_ACTIVE', statusCode: 409 });
      expect(reasonOf(e)).toEqual({ reason: 'template_field_type_unsupported', field_key: 'due', field_type });
      expect(h.repo.createDraft).not.toHaveBeenCalled();
      expect(h.repo.bindTemplateDraft).not.toHaveBeenCalled();
    }
  });

  it('FIELD-PARITY-1 P3 (R-9) — IMAGE is retired: a signer IMAGE field is refused 409 template_field_type_retired', async () => {
    const h = harness({ registry: AVAILABLE, roles: true });
    (h.documents.render as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ...RENDERED_ROLES, field_definitions: [def('logo', 'IMAGE', 'client')] });
    const e = await h.svc.createEnvelope(a, { template_id: TEMPLATE, recipients }, 'r').catch((x: unknown) => x);
    expect(e).toMatchObject({ code: 'TEMPLATE_VERSION_NOT_ACTIVE', statusCode: 409 });
    expect(reasonOf(e)).toEqual({ reason: 'template_field_type_retired', field_key: 'logo', field_type: 'IMAGE' });
    expect(h.repo.createDraft).not.toHaveBeenCalled();
  });

  it('FIELD-PARITY-1 P3 — every new type and setting survives template → envelope; CURRENCY → NUMBER (money), SIGNER_EMAIL → EMAIL', async () => {
    const h = harness({ registry: AVAILABLE, roles: true });
    const choices = [{ value: 'ny', label: 'New York' }];
    (h.documents.render as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ...RENDERED_ROLES,
      field_definitions: [
        def('due', 'DATE', 'client', { required: false, label: 'Due date', validation: 'date_range', options: { min_date: '2026-01-01' }, data_name: 'due_date', font_size: 9 }),
        def('city', 'DROPDOWN', 'client', { options: { choices }, placeholder: 'Pick one', tooltip: 'Where' }),
        def('vote_yes', 'RADIO', 'client', { required: false, label: 'Yes', group_key: 'vote', group_rule: 'SELECT_ONE' }),
        def('vote_no', 'RADIO', 'client', { required: false, label: 'No', group_key: 'vote', group_rule: 'SELECT_ONE' }),
        def('qty', 'NUMBER', 'client', { validation: 'number_range', options: { min: 1, max: 9 } }),
        def('notes', 'MULTILINE_TEXT', 'client', { validation: 'max_length', options: { max_length: 500 } }),
        def('ack', 'ACKNOWLEDGEMENT', 'client', { label: 'I have read it' }),
        def('fee', 'CURRENCY', 'client'),
        def('mail', 'SIGNER_EMAIL', 'client'),
        def('title', 'TITLE', 'agency'),
      ],
    });
    await h.svc.createEnvelope(a, { template_id: TEMPLATE, recipients }, 'r');
    const bind = (h.repo.bindTemplateDraft.mock.calls[0] as unknown[])[0] as { fields: Array<Record<string, unknown>> };
    const carried = bind.fields.slice(ROLE_FIELDS.length);
    expect(carried.map((f) => f['field_type'])).toEqual(['DATE', 'DROPDOWN', 'RADIO', 'RADIO', 'NUMBER', 'MULTILINE_TEXT', 'ACKNOWLEDGEMENT', 'NUMBER', 'EMAIL', 'TITLE']);
    expect(carried[0]).toMatchObject({ label: 'Due date', validation: 'date_range', options: { min_date: '2026-01-01' }, data_name: 'due_date', font_size: 9, required: false });
    expect(carried[1]).toMatchObject({ options: { choices }, placeholder: 'Pick one', tooltip: 'Where' });
    expect(carried[2]).toMatchObject({ label: 'Yes', group_key: 'vote', group_rule: 'SELECT_ONE', min_selected: null });
    expect(carried[4]).toMatchObject({ validation: 'number_range', options: { min: 1, max: 9 } });
    expect(carried[6]).toMatchObject({ label: 'I have read it' });
    expect(carried[7]).toMatchObject({ options: { format: 'money', currency: 'USD', decimals: 2 } });
    expect(carried[9]).toMatchObject({ role_key: 'agency' });
  });

  it('FIELD-PARITY-1 P3 S-5 — a sender-filled template field is refused while the flag is off, carried while it is on', async () => {
    const field_definitions = [def('ref', 'TEXT', 'client', { sender_filled: true, read_only: true })];
    const off = harness({ registry: AVAILABLE, roles: true });
    (off.documents.render as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ...RENDERED_ROLES, field_definitions });
    const e = await off.svc.createEnvelope(a, { template_id: TEMPLATE, recipients }, 'r').catch((x: unknown) => x);
    expect(reasonOf(e)).toMatchObject({ reason: 'template_field_setting_unsupported', field_key: 'ref', setting: 'sender_filled', setting_reason: 'sender_filled_not_available' });
    vi.stubEnv('SIGN_SENDER_FILLED_FIELDS_ENABLED', '1');
    try {
      const on = harness({ registry: AVAILABLE, roles: true });
      (on.documents.render as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ...RENDERED_ROLES, field_definitions });
      await on.svc.createEnvelope(a, { template_id: TEMPLATE, recipients }, 'r');
      const bind = (on.repo.bindTemplateDraft.mock.calls[0] as unknown[])[0] as { fields: Array<Record<string, unknown>> };
      expect(bind.fields.slice(ROLE_FIELDS.length)[0]).toMatchObject({ field_type: 'TEXT', sender_filled: true, read_only: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('multi-role: a setting the type does not take, or a broken check-box group, is refused 409 before the envelope exists', async () => {
    for (const [defs, details] of [
      [[def('t', 'TEXT', 'client', { group_key: 'x' })], { reason: 'template_field_setting_unsupported', field_key: 't', setting: 'group_key', setting_reason: 'field_config_not_applicable' }],
      // FIELD-PARITY-1 P3 — a dropdown without choices, a radio without a group, a radio mixed into a check-box group.
      [[def('d', 'DROPDOWN', 'client')], { reason: 'template_field_setting_unsupported', field_key: 'd', setting: 'options', setting_reason: 'dropdown_choices_invalid' }],
      [[def('r', 'RADIO', 'client', { label: 'Yes' })], { reason: 'template_field_setting_unsupported', field_key: 'r', setting: 'group_key', setting_reason: 'radio_group_required' }],
      [[box('red'), def('blue', 'RADIO', 'client', { required: false, group_key: 'colour', group_rule: 'SELECT_ONE' })], { reason: 'template_field_setting_unsupported', group_key: 'colour', setting_reason: 'checkbox_group_inconsistent' }],
      [[def('n', 'SIGNER_NAME', 'client', { name_mode: 'TYPED' })], { reason: 'template_field_setting_unsupported', field_key: 'n', setting: 'name_mode', setting_reason: 'name_mode_invalid' }],
      [[box('red'), box('blue', { signer_role: 'agency' })], { reason: 'template_field_setting_unsupported', group_key: 'colour', setting_reason: 'checkbox_group_inconsistent' }],
      [[box('red', { group_rule: 'SELECT_ANY', min_selected: 3 }), box('blue', { group_rule: 'SELECT_ANY', min_selected: 3 })], { reason: 'template_field_setting_unsupported', group_key: 'colour', setting_reason: 'checkbox_group_min_exceeds_size' }],
    ] as const) {
      const h = harness({ registry: AVAILABLE, roles: true });
      (h.documents.render as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ...RENDERED_ROLES, field_definitions: defs });
      const e = await h.svc.createEnvelope(a, { template_id: TEMPLATE, recipients }, 'r').catch((x: unknown) => x);
      expect(e).toMatchObject({ code: 'TEMPLATE_VERSION_NOT_ACTIVE', statusCode: 409 });
      expect(reasonOf(e)).toMatchObject(details);
      expect(h.repo.createDraft).not.toHaveBeenCalled();
    }
  });

  describe('self mode (M-A12 W1-A)', () => {
    function selfHarness(rendered: FilledTemplateDocument) {
      const h = harness({ registry: AVAILABLE, roles: true });
      (h.documents.render as ReturnType<typeof vi.fn>).mockResolvedValueOnce(rendered);
      Object.assign(h.envelopes, { selfRecipient: vi.fn(async () => ({ name: 'Me', email: 'me@x.test' })) });
      Object.assign(h.repo, { replaceDraftRecipients: vi.fn(async () => [{ id: 'signer-1' }]) });
      return h;
    }
    const ONE_ROLE: FilledTemplateDocument = {
      ...RENDERED_ROLES,
      signature_fields: [],
      field_definitions: [def('sig', 'SIGNATURE', 'client'), def('name', 'SIGNER_NAME', 'client', { name_mode: 'SIGNER_ENTERED' }), box('red'), box('blue'), def('plain', 'SIGNER_NAME', 'client')],
    };

    it('the sender fields carry the settings that are set (SIGNER_NAME with none → SIGNER_PROFILE)', async () => {
      const h = selfHarness(ONE_ROLE);
      await h.svc.createEnvelope(a, { template_id: TEMPLATE, mode: 'self' }, 'r');
      const body = (h.envelopes.replaceFields.mock.calls[0] as unknown[])[2] as { fields: Array<Record<string, unknown>> };
      expect(body.fields).toEqual([
        expect.objectContaining({ field_type: 'SIGNATURE' }),
        expect.objectContaining({ field_type: 'SIGNER_NAME', name_mode: 'SIGNER_ENTERED' }),
        expect.objectContaining({ field_type: 'CHECKBOX', label: 'Option red', group_key: 'colour', group_rule: 'SELECT_ONE', min_selected: 1 }),
        expect.objectContaining({ field_type: 'CHECKBOX', label: 'Option blue', group_key: 'colour', group_rule: 'SELECT_ONE', min_selected: 1 }),
        expect.objectContaining({ field_type: 'SIGNER_NAME', name_mode: 'SIGNER_PROFILE' }),
      ]);
      for (const k of ['label', 'group_key', 'group_rule', 'min_selected', 'name_mode']) expect(body.fields[0]).not.toHaveProperty(k);
      expect(body.fields[2]).not.toHaveProperty('name_mode');
    });

    it('FIELD-PARITY-1 P3 — the sender fields carry the new settings and the R-9 mapping (only what is set)', async () => {
      const h = selfHarness({
        ...ONE_ROLE,
        field_definitions: [def('sig', 'SIGNATURE', 'client'), def('fee', 'CURRENCY', 'client'), def('city', 'DROPDOWN', 'client', { options: { choices: [{ value: 'a', label: 'A' }] }, tooltip: 'Pick' })],
      });
      await h.svc.createEnvelope(a, { template_id: TEMPLATE, mode: 'self' }, 'r');
      const body = (h.envelopes.replaceFields.mock.calls[0] as unknown[])[2] as { fields: Array<Record<string, unknown>> };
      expect(body.fields[1]).toMatchObject({ field_type: 'NUMBER', options: { format: 'money', currency: 'USD', decimals: 2 } });
      expect(body.fields[2]).toMatchObject({ field_type: 'DROPDOWN', options: { choices: [{ value: 'a', label: 'A' }] }, tooltip: 'Pick' });
      for (const k of ['read_only', 'sender_filled', 'validation', 'font_size', 'data_name', 'placeholder']) expect(body.fields[2]).not.toHaveProperty(k);
    });

    it('a signer field of an unsupported type is refused 409 before the envelope exists (was a silent drop)', async () => {
      const h = selfHarness({ ...ONE_ROLE, field_definitions: [def('sig', 'SIGNATURE', 'client'), def('amount', 'PAYMENT', 'client')] });
      const e = await h.svc.createEnvelope(a, { template_id: TEMPLATE, mode: 'self' }, 'r').catch((x: unknown) => x);
      expect(e).toMatchObject({ code: 'TEMPLATE_VERSION_NOT_ACTIVE', statusCode: 409 });
      expect(reasonOf(e)).toEqual({ reason: 'template_field_type_unsupported', field_key: 'amount', field_type: 'PAYMENT' });
      expect(h.repo.createDraft).not.toHaveBeenCalled();
    });
  });
});

// FIELD-PARITY-2 §4.2 B-9 / B-10 — template → envelope: each field key is carried 1:1 (so a
// condition's trigger_key needs no translation), a condition whose trigger is not carried is
// refused (template_condition_trigger_missing), the carried set holds the one cross-field rule;
// self-sign carries no condition (C-7).
describe('from-template — FIELD-PARITY-2 conditions carried (B-9 / B-10)', () => {
  const a = auth(SENDER_SCOPES);
  const recipients = [
    { role_key: 'agency', name: 'Agency Rep', email: 'agency@x.test' },
    { role_key: 'client', name: 'Client Signer', email: 'client@x.test' },
  ];
  const def = (field_key: string, field_type: string, signer_role: string | null, over: Record<string, unknown> = {}) => ({
    field_key, field_type, signer_role, required: false, page_number: 0, x: 72, y: 72, width: 160, height: 24, ...over,
  });
  const agree = def('agree', 'CHECKBOX', 'client');
  const detail = def('detail', 'TEXT', 'client', { required: true, condition: { trigger_key: 'agree', when: 'checked' } });
  const reasonOf = (e: unknown): unknown => (e as { context?: { details?: unknown } }).context?.details;
  const run = async (defs: unknown[]) => {
    const h = harness({ registry: AVAILABLE, roles: true });
    (h.documents.render as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ...RENDERED_ROLES, signature_fields: ROLE_FIELDS, field_definitions: defs });
    const e = await h.svc.createEnvelope(a, { template_id: TEMPLATE, recipients }, 'r').catch((x: unknown) => x);
    return { h, e };
  };

  it('multi-role: the field key and the condition reach the envelope fields unchanged', async () => {
    const { h, e } = await run([agree, detail]);
    expect(e).not.toBeInstanceOf(Error);
    const bind = (h.repo.bindTemplateDraft.mock.calls[0] as unknown[])[0] as { fields: Array<Record<string, unknown>> };
    expect(bind.fields.slice(ROLE_FIELDS.length)).toEqual([
      expect.objectContaining({ field_key: 'agree', condition: null }),
      expect.objectContaining({ field_key: 'detail', condition: { trigger_key: 'agree', when: 'checked' } }),
    ]);
  });

  it('refuses a condition whose trigger is not carried (no position / another role unbound / absent) before the envelope exists', async () => {
    for (const defs of [[detail], [def('agree', 'CHECKBOX', 'client', { page_number: null, x: null, y: null, width: null, height: null }), detail], [def('agree', 'CHECKBOX', null), detail]]) {
      const { h, e } = await run(defs);
      expect(e).toMatchObject({ code: 'TEMPLATE_VERSION_NOT_ACTIVE', statusCode: 409 });
      expect(reasonOf(e)).toEqual({ reason: 'template_condition_trigger_missing', field_key: 'detail', trigger_key: 'agree' });
      expect(h.repo.createDraft).not.toHaveBeenCalled();
    }
  });

  it('refuses a carried set the cross-field rule refuses (another role\'s trigger)', async () => {
    const { h, e } = await run([def('agree', 'CHECKBOX', 'agency'), detail]);
    expect(reasonOf(e)).toEqual({ reason: 'template_field_setting_unsupported', field_key: 'detail', setting: 'condition', setting_reason: 'condition_cross_signer' });
    expect(h.repo.createDraft).not.toHaveBeenCalled();
  });

  it('C-6 — a conditional SIGNATURE is fine beside the drawn signature block of its role', async () => {
    const { e } = await run([agree, def('sig2', 'SIGNATURE', 'client', { condition: { trigger_key: 'agree', when: 'checked' } })]);
    expect(e).not.toBeInstanceOf(Error);
  });

  it('self mode carries the field key and drops the condition (C-7: every field shown)', async () => {
    const h = harness({ registry: AVAILABLE, roles: true });
    (h.documents.render as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ...RENDERED_ROLES, signature_fields: [], field_definitions: [def('sig', 'SIGNATURE', 'client'), agree, detail] });
    Object.assign(h.envelopes, { selfRecipient: vi.fn(async () => ({ name: 'Me', email: 'me@x.test' })) });
    Object.assign(h.repo, { replaceDraftRecipients: vi.fn(async () => [{ id: 'signer-1' }]) });
    await h.svc.createEnvelope(a, { template_id: TEMPLATE, mode: 'self' }, 'r');
    const body = (h.envelopes.replaceFields.mock.calls[0] as unknown[])[2] as { fields: Array<Record<string, unknown>> };
    expect(body.fields.map((f) => f['field_key'])).toEqual(['sig', 'agree', 'detail']);
    for (const f of body.fields) expect(f).not.toHaveProperty('condition');
  });
});

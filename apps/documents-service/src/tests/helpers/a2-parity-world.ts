import { createHash } from 'node:crypto';

import { AramoError } from '@aramo/common';
import { FIXED_FORM_SCHEMA_V1, type PublishedFixedForm, type TemplateVariableRow } from '@aramo/documents';
import { RtrTemplateResolverService } from '@aramo/documents-runtime';
import { RTR_HTML_V1, RTR_HTML_V3 } from '@aramo/template-content';
import { RTR_BINDING_CATALOG, TENANT_LOGO_ASSET } from '@aramo/template-html';
import type { OrgTenantBrandingV1 } from '@aramo/org-connections';
import { PDFDocument } from 'pdf-lib';

// Aramo-Documents-Service-Amendment-A2-Sign-Fills-Its-Own-Templates-v1_0-LOCKED — Acceptance 1. TEST-ONLY.
// The fixed inputs of the before/after parity proof (a2-sign-fill-parity.spec.ts): one in-memory
// "world" per case — template rows, versions, field rows, the variable catalog, the tenant's branding
// and logo, a fixed form's official PDF, object storage — answered by fakes shaped like the
// repositories documents-service reads. The SAME world fed the pre-A2 documents-service fill (preview /
// render routes, at main 319e88247) to record the golden outputs the spec pins, and feeds the post-A2
// path (the read-only approved-template contract + Aramo Sign's own fill-in) the spec runs.
//
// Cases cover the acceptance matrix: editable and fixed forms, single-signer and multi-role,
// Personal and Business, an Aramo default (tenant profile logo), a tenant template (frozen logo),
// fields placed in the text.

export const TENANT = '01900000-0000-7000-8000-00000000a201';
export const ACTOR = '01900000-0000-7000-8000-00000000a202';
export const RTR_TYPE = 'd0c50005-0000-7000-8000-000000000001';
export const FORM_TYPE = '01900000-0000-7000-8000-00000000a2f0';
const FROZEN_LOGO_ASSET = '01900000-0000-7000-8000-00000000a2a1';
const FORM_PDF_ASSET = '01900000-0000-7000-8000-00000000a2a2';
export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
const PNG_SHA = createHash('sha256').update(PNG).digest('hex');
const AT = new Date('2026-12-01T00:00:00.000Z');

export interface FieldRow {
  field_key: string;
  field_type: string;
  binding_key: string | null;
  signer_role: string | null;
  required: boolean;
  ordinal: number;
  page_number: number | null;
  x: number | null;
  y: number | null;
  width: number | null;
  height: number | null;
  label?: string | null;
  group_key?: string | null;
  group_rule?: string | null;
  min_selected?: number | null;
  name_mode?: string | null;
}

export interface ParityCase {
  readonly name: string;
  readonly tenant_kind: 'BUSINESS' | 'PERSONAL';
  readonly kind: 'EDITABLE' | 'FIXED_FORM';
  readonly owner_scope: 'PLATFORM' | 'TENANT';
  readonly template_id: string;
  readonly version_id: string;
  readonly render_schema_version: string;
  readonly field_schema: unknown;
  readonly fields: readonly FieldRow[];
  // tenant-profile: the tenant's current profile logo (an Aramo default); frozen: the version's own logo.
  readonly logo: 'tenant-profile' | 'frozen' | 'none';
  readonly render_values: Readonly<Record<string, string>>;
  readonly preview_values: Readonly<Record<string, string>>;
}

const SIGNING_2 = {
  roles: [
    { role_key: 'client', label: 'Client', kind: 'SIGNER', order: 1 },
    { role_key: 'agency', label: 'Agency', kind: 'SIGNER', order: 2 },
    { role_key: 'hr_copy', label: 'HR copy', kind: 'CC', order: 3 },
  ],
  routing_mode: 'SEQUENTIAL',
  default_subject: 'Please sign the agreement',
};
const SIGNING_EMPLOYEE = { roles: [{ role_key: 'employee', label: 'Employee', kind: 'SIGNER', order: 1 }], routing_mode: 'PARALLEL' };

const field = (f: Partial<FieldRow> & Pick<FieldRow, 'field_key' | 'field_type' | 'ordinal'>): FieldRow => ({
  binding_key: null,
  signer_role: null,
  required: true,
  page_number: null,
  x: null,
  y: null,
  width: null,
  height: null,
  ...f,
});

export const PARITY_CASES: readonly ParityCase[] = [
  {
    name: 'editable · Aramo default (rtr-generated-v1) · Business · tenant profile logo · single signer',
    tenant_kind: 'BUSINESS',
    kind: 'EDITABLE',
    owner_scope: 'PLATFORM',
    template_id: '01900000-0000-7000-8000-00000000a211',
    version_id: '01900000-0000-7000-8000-00000000a212',
    render_schema_version: 'rtr-generated-v1',
    field_schema: {
      render_schema_version: 'rtr-generated-v1',
      title: 'Right to Represent',
      blocks: [
        { type: 'HEADING', text: 'Right to Represent' },
        { type: 'TEXT', text: '{{organization.name}} of {{organization.city}} is authorized to represent {{talent.full_name}} for {{requisition.title}}.' },
      ],
    },
    fields: [],
    logo: 'tenant-profile',
    render_values: { 'talent.full_name': 'Jordan Signer', 'requisition.title': 'Business Analyst' },
    preview_values: { 'talent.full_name': 'Jordan Signer' },
  },
  {
    name: 'editable · tenant template (rtr-html-v1) · Business · frozen logo · multi-role (2 signers + CC)',
    tenant_kind: 'BUSINESS',
    kind: 'EDITABLE',
    owner_scope: 'TENANT',
    template_id: '01900000-0000-7000-8000-00000000a221',
    version_id: '01900000-0000-7000-8000-00000000a222',
    render_schema_version: RTR_HTML_V1,
    field_schema: {
      render_schema_version: RTR_HTML_V1,
      title: 'Mutual Agreement',
      html: `<div data-asset="${TENANT_LOGO_ASSET}"></div><h2>Mutual Agreement</h2><p>Between <span data-field="organization.name"></span> and the client, for <span data-field="requisition.title"></span>.</p><ul><li>Term one</li><li>Term two</li></ul>`,
      logo: { asset_id: FROZEN_LOGO_ASSET, sha256: PNG_SHA, mime: 'image/png' },
      signing: SIGNING_2,
    },
    fields: [],
    logo: 'frozen',
    render_values: { 'requisition.title': 'Analyst' },
    preview_values: {},
  },
  {
    name: 'editable · Aramo default (rtr-html-v3, fields in the text) · Personal · no logo · one signer role',
    tenant_kind: 'PERSONAL',
    kind: 'EDITABLE',
    owner_scope: 'PLATFORM',
    template_id: '01900000-0000-7000-8000-00000000a231',
    version_id: '01900000-0000-7000-8000-00000000a232',
    render_schema_version: RTR_HTML_V3,
    field_schema: {
      render_schema_version: RTR_HTML_V3,
      title: 'Employee Handbook',
      html:
        '<p>I, a member of <span data-field="organization.name"></span>, have read the handbook. Initials: <span data-sign-field="employee_initials"></span></p>' +
        '<p>Signed: <span data-sign-field="employee_signature"></span></p>',
      logo: null,
      signing: SIGNING_EMPLOYEE,
    },
    fields: [
      field({ field_key: 'employee_initials', field_type: 'INITIALS', signer_role: 'employee', ordinal: 0 }),
      field({ field_key: 'employee_signature', field_type: 'SIGNATURE', signer_role: 'employee', ordinal: 1 }),
    ],
    logo: 'none',
    render_values: {},
    preview_values: {},
  },
  {
    name: 'editable · Aramo default (rtr-generated-v1) · Personal · tenant profile logo · single signer',
    tenant_kind: 'PERSONAL',
    kind: 'EDITABLE',
    owner_scope: 'PLATFORM',
    template_id: '01900000-0000-7000-8000-00000000a241',
    version_id: '01900000-0000-7000-8000-00000000a242',
    render_schema_version: 'rtr-generated-v1',
    field_schema: {
      render_schema_version: 'rtr-generated-v1',
      title: 'Consent',
      blocks: [{ type: 'TEXT', text: '{{talent.full_name}} consents to {{organization.name}}.' }],
    },
    fields: [],
    logo: 'tenant-profile',
    render_values: { 'talent.full_name': 'Sam Signer' },
    preview_values: {},
  },
  {
    name: 'fixed form · Business · prefilled organization values · multi-role (2 signers)',
    tenant_kind: 'BUSINESS',
    kind: 'FIXED_FORM',
    owner_scope: 'PLATFORM',
    template_id: '01900000-0000-7000-8000-00000000a251',
    version_id: '01900000-0000-7000-8000-00000000a252',
    render_schema_version: FIXED_FORM_SCHEMA_V1,
    field_schema: null, // built in formSchema()
    fields: [
      field({ field_key: 'employee_sig', field_type: 'SIGNATURE', signer_role: 'employee', ordinal: 0, page_number: 0, x: 72, y: 120, width: 160, height: 32 }),
      field({ field_key: 'employee_date', field_type: 'SIGN_DATE', signer_role: 'employee', ordinal: 1, page_number: 0, x: 260, y: 120, width: 100, height: 20 }),
      field({ field_key: 'employer_sig', field_type: 'SIGNATURE', signer_role: 'employer', ordinal: 2, page_number: 0, x: 72, y: 60, width: 160, height: 32 }),
      field({ field_key: 'employer_name', field_type: 'TEXT', binding_key: 'organization.name', ordinal: 3, page_number: 0, x: 72, y: 600, width: 220, height: 18 }),
      field({ field_key: 'employer_city', field_type: 'TEXT', binding_key: 'organization.city', ordinal: 4, page_number: 0, x: 300, y: 600, width: 160, height: 18 }),
      field({ field_key: 'job_title', field_type: 'TEXT', binding_key: 'requisition.title', ordinal: 5, page_number: 0, x: 72, y: 560, width: 220, height: 18 }),
    ],
    logo: 'none',
    render_values: { 'requisition.title': 'Warehouse Lead' },
    preview_values: {},
  },
  {
    name: 'fixed form · Personal · prefilled holder name · single signer',
    tenant_kind: 'PERSONAL',
    kind: 'FIXED_FORM',
    owner_scope: 'PLATFORM',
    template_id: '01900000-0000-7000-8000-00000000a261',
    version_id: '01900000-0000-7000-8000-00000000a262',
    render_schema_version: FIXED_FORM_SCHEMA_V1,
    field_schema: null,
    fields: [
      field({ field_key: 'employee_sig', field_type: 'SIGNATURE', signer_role: 'employee', ordinal: 0, page_number: 0, x: 72, y: 120, width: 160, height: 32 }),
      field({ field_key: 'holder', field_type: 'TEXT', binding_key: 'organization.name', ordinal: 1, page_number: 0, x: 72, y: 600, width: 220, height: 18 }),
    ],
    logo: 'none',
    render_values: {},
    preview_values: {},
  },
];

const FORM_SIGNING = (c: ParityCase) =>
  c.fields.some((f) => f.signer_role === 'employer')
    ? { roles: [{ role_key: 'employee', label: 'Employee', kind: 'SIGNER', order: 1 }, { role_key: 'employer', label: 'Employer', kind: 'SIGNER', order: 2 }], routing_mode: 'SEQUENTIAL' }
    : SIGNING_EMPLOYEE;

/** The official PDF of a fixed form: deterministic bytes (fixed metadata dates). */
export async function formPdf(): Promise<Buffer> {
  const d = await PDFDocument.create();
  d.addPage([612, 792]);
  d.setCreationDate(new Date(0));
  d.setModificationDate(new Date(0));
  return Buffer.from(await d.save({ useObjectStreams: false }));
}

export function branding(kind: 'BUSINESS' | 'PERSONAL', withLogo: boolean): OrgTenantBrandingV1 {
  return kind === 'BUSINESS'
    ? {
        tenant_id: TENANT,
        name: 'acme-ws',
        kind: 'BUSINESS',
        display_name: 'Acme Branded Staffing',
        legal_name: 'Acme Staffing LLC',
        logo_url: withLogo ? 'https://cdn.acme.example/logo.png' : null,
        address_line1: '1 Main St',
        address_line2: null,
        city: 'Springfield',
        state_province: 'IL',
        postal_code: '62701',
        country_code: 'US',
        owner_display_name: 'Ada Owner',
      }
    : {
        tenant_id: TENANT,
        name: 'Deepika Rao (Personal 88df9551)',
        kind: 'PERSONAL',
        display_name: null,
        legal_name: null,
        logo_url: withLogo ? 'https://cdn.example/deepika.png' : null,
        address_line1: null,
        address_line2: null,
        city: null,
        state_province: null,
        postal_code: null,
        country_code: null,
        owner_display_name: 'Deepika Rao',
      };
}

// The variable catalog (TemplateVariable rows): the 15 seeded RTR keys, tagged for both products.
function catalogRows(): TemplateVariableRow[] {
  return RTR_BINDING_CATALOG.map((d, i) => ({
    id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
    key: d.key,
    label: d.label,
    group_label: d.group,
    data_type: 'TEXT',
    products: ['ATS', 'SIGN'],
    ats_binding_key: d.key,
    sample_value: d.sample,
    active: true,
    created_at: AT,
    updated_at: AT,
  }));
}

/** The in-memory world of one case: everything both the pre-A2 and the post-A2 paths read. */
export async function world(c: ParityCase) {
  const pdf = await formPdf();
  const pdfSha = createHash('sha256').update(pdf).digest('hex');
  const objects = new Map<string, Buffer>();
  const assets = new Map<string, { id: string; sha256: string; storage_locator: string }>();
  objects.set('logo/frozen.png', PNG);
  assets.set(FROZEN_LOGO_ASSET, { id: FROZEN_LOGO_ASSET, sha256: PNG_SHA, storage_locator: 'logo/frozen.png' });
  objects.set('forms/official.pdf', pdf);

  const brand = branding(c.tenant_kind, c.logo === 'tenant-profile');
  const field_schema =
    c.kind === 'FIXED_FORM'
      ? { render_schema_version: FIXED_FORM_SCHEMA_V1, title: 'Employment eligibility form', pdf: { asset_id: FORM_PDF_ASSET, sha256: pdfSha, byte_size: pdf.byteLength, page_count: 1, pages: [{ width: 612, height: 792 }] }, signing: FORM_SIGNING(c) }
      : c.field_schema;
  const typeId = c.kind === 'FIXED_FORM' ? FORM_TYPE : RTR_TYPE;
  const template = {
    id: c.template_id,
    tenant_id: c.owner_scope === 'TENANT' ? TENANT : null,
    owner_scope: c.owner_scope,
    document_type_id: typeId,
    name: c.kind === 'FIXED_FORM' ? 'Employment eligibility form' : 'Parity template',
    description: null,
    products: ['ats', 'sign'],
    status: 'ACTIVE',
    current_version_id: c.version_id,
    client_id: null,
    updated_at: AT,
    withdraw_effective_at: null,
  };
  const version = {
    id: c.version_id,
    template_id: c.template_id,
    version_number: 7,
    status: 'ACTIVE',
    render_schema_version: c.render_schema_version,
    field_schema,
    activated_at: AT,
  };
  const fields = c.fields.map((f) => ({ ...f }));

  const storage = {
    putArtifact: async (i: { storage_key: string; body: Buffer }) => {
      objects.set(i.storage_key, Buffer.from(i.body));
      return { storage_key: i.storage_key, sha256: createHash('sha256').update(i.body).digest('hex') };
    },
    getArtifact: async (i: { storage_key: string }) => {
      const b = objects.get(i.storage_key);
      if (b === undefined) throw new Error(`no object ${i.storage_key}`);
      return b;
    },
  };
  const templates = {
    findTemplateByIdOwnerAware: async (_t: string, id: string) => (id === c.template_id ? template : null),
    findVersionByIdOwnerAware: async (_t: string, id: string) => (id === c.version_id ? version : null),
    listUsableTemplatesForTenant: async (_t: string, type: string) => (type === typeId && c.kind === 'EDITABLE' ? [template] : []),
    listConfiguredTemplateTypes: async (kind: string) => (kind === 'EDITABLE' ? [{ id: RTR_TYPE, key: 'RIGHT_TO_REPRESENT', name: 'Right to Represent' }] : []),
    listFieldDefinitionsOwnerAware: async (_t: string, v: string) => (v === c.version_id ? fields : []),
    masterViewsForTenant: async () => new Map(),
    findAssetById: async (_t: string, id: string) => assets.get(id) ?? null,
    createAsset: async (i: { sha256: string; storage_locator: string }) => {
      const id = `01900000-0000-7000-8000-${String(assets.size + 900).padStart(12, '0')}`;
      assets.set(id, { id, sha256: i.sha256, storage_locator: i.storage_locator });
      return { id };
    },
    findDocumentTypeTemplateConfig: async (id: string) =>
      id === RTR_TYPE
        ? { id, active: true, type_class: 'TEMPLATE', template_kind: 'EDITABLE', products: ['ats', 'sign'] }
        : id === FORM_TYPE
          ? { id, active: true, type_class: 'TEMPLATE', template_kind: 'FIXED_FORM', products: ['sign'] }
          : null,
  };
  const formType = { id: FORM_TYPE, key: 'A2_PARITY_FORM', name: 'Parity form', products: ['sign'], category: 'Employment' };
  const published: PublishedFixedForm = {
    template: { ...template, products: ['sign'], current_version_id: c.version_id } as PublishedFixedForm['template'],
    version: { id: c.version_id, version_number: 7, activated_at: AT, field_schema },
    type: formType,
  };
  const forms = {
    listPublishedFixedForms: async (i: { template_id?: string }) => (c.kind === 'FIXED_FORM' && (i.template_id === undefined || i.template_id === c.template_id) ? [published] : []),
    listFixedFormTypes: async () => [formType],
    visibilityFor: async () => new Map<string, boolean>(),
    listFields: async (v: string) => (v === c.version_id ? fields : []),
    getPlatformTemplate: async (id: string) => {
      if (id !== c.template_id || c.kind !== 'FIXED_FORM') throw new Error('not a platform fixed form');
      return { id, document_type_id: FORM_TYPE };
    },
    isFixedFormType: async (id: string) => id === FORM_TYPE,
    findPlatformAsset: async (id: string) => (id === FORM_PDF_ASSET ? { id, sha256: pdfSha, storage_key: 'forms/official.pdf' } : null),
    writeFrozenRevision: async () => ({ revision_id: 'frozen' }),
  };
  const variables = { listActive: async () => catalogRows() };
  const tenantLogo = {
    info: async () => ({ available: (brand.logo_url ?? '').length > 0, tenant_name: brand.display_name }),
    fetchForPreview: async () => ({ bytes: PNG, sha256: PNG_SHA, mime: 'image/png' as const }),
    capture: async () => {
      const storage_locator = `documents/${TENANT}/template-assets/logo/${PNG_SHA}.png`;
      objects.set(storage_locator, PNG);
      return { sha256: PNG_SHA, mime: 'image/png' as const, storage_provider: 'aramo-s3', storage_locator, byte_size: PNG.byteLength };
    },
    read: async () => PNG,
  };
  const brandingReader = { read: async () => brand };
  // A3-9 — org-service's tenant-status contract (OrgTenantStatusReader).
  const tenants = { read: async (id: string) => (id === TENANT ? { tenant_id: id, kind: 'PERSONAL', status: 'ACTIVE', is_active: true } : null) };
  // No automatic per-type choice (every case is CHOSEN by id, like Sign's "Use"): the shared resolver
  // pins the chosen version; resolveActive reports "not configured".
  const resolver = new RtrTemplateResolverService(templates as never);
  (resolver as unknown as { resolveActive: () => Promise<never> }).resolveActive = async () => {
    throw new AramoError('RTR_TEMPLATE_NOT_CONFIGURED', 'not configured', 409, { requestId: 'parity' });
  };
  return { brand, objects, assets, storage, templates, forms, variables, tenantLogo, brandingReader, tenants, resolver, catalogRows };
}

/** sha256 hex of bytes / of a value's canonical JSON. */
export const sha = (b: Uint8Array | Buffer): string => createHash('sha256').update(b).digest('hex');
export function jsonSha(v: unknown): string {
  const canon = (x: unknown): string => {
    if (x === null || typeof x !== 'object') return JSON.stringify(x) ?? 'null';
    if (Array.isArray(x)) return `[${x.map(canon).join(',')}]`;
    return `{${Object.keys(x as Record<string, unknown>)
      .filter((k) => (x as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon((x as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  };
  return sha(Buffer.from(canon(v), 'utf8'));
}

/** What Aramo Sign shows / builds from, as comparable digests (old answer or new fill-in). */
export function previewDigest(p: Record<string, unknown>): { json: string; pdf: string | null } {
  const { pdf_base64, ...rest } = p;
  return { json: jsonSha(rest), pdf: typeof pdf_base64 === 'string' ? sha(Buffer.from(pdf_base64, 'base64')) : null };
}
export function renderDigest(bytes: Uint8Array, r: Record<string, unknown>): { pdf: string; json: string } {
  const pick = ['title', 'template_id', 'template_version_id', 'version_number', 'signature_fields', 'field_definitions', 'signing', 'inline_fields', 'template_kind'];
  return { pdf: sha(bytes), json: jsonSha(Object.fromEntries(pick.filter((k) => r[k] !== undefined).map((k) => [k, r[k]]))) };
}

/** Sign's preview header (as sign-service makes it): a PERSONAL account's Personal workspace label. */
export function personalLabel(owner: string | null): string {
  const name = (owner ?? '').trim();
  return name.length > 0 ? `${name} — Personal` : 'Personal';
}

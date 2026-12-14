import { createHash } from 'node:crypto';

import { AramoError } from '@aramo/common';
import {
  inlineRowOf,
  isApprovedTemplateDetailsV1,
  type ApprovedTemplateCatalogEntryV1,
  type ApprovedTemplateDetailsV1,
  type ApprovedTemplateFieldV1,
  type ApprovedTemplateResponseV1,
  type SignTemplateFieldDefinition,
  type SignTemplateInlineField,
  type SignTemplatePreviewResponse,
  type SignTemplateSignatureField,
  type SignTemplateSigning,
  type SignTemplateVariable,
} from '@aramo/documents-contracts';
import { stampFixedFormValues, type DocumentRenderingPort, type LetterheadModel, type RenderModel } from '@aramo/documents-rendering';
import { allowsInlineFields, isHtmlContentVersion } from '@aramo/template-content';
import { isHtmlContent, parseSigningConfig, signerRoles, type RtrTemplateContent } from '@aramo/template-html';

import { approvedTemplateFromResponse } from './approved-template.decode.js';
import { type TemplateProvidedBindingService } from './provided-binding.js';
import { samplePreviewOf } from './sample-preview.js';
import { type ResolvedRtrTemplate } from './template-content-parse.js';

// Aramo-Documents-Service-Amendment-A2-Sign-Fills-Its-Own-Templates-v1_0-LOCKED A2-3 / A2-4 — the
// Aramo Sign template fill-in: preview and "Use" of an editable template or an Aramo fixed form, from
// the ONE approved-template contract's answer (A2-1) and the organization-branding contract's values
// (A2-5). Moved, rule for rule, out of apps/documents-service (SignTemplateLibraryService preview /
// render, SignFixedFormsService preview / render), so the same template with the same values gives
// the same PDF bytes; only WHERE it runs changed (sign-service) and the result is no longer frozen as
// a `documents` row — the product stores the PDF itself (Sign: an OWNED sign.EnvelopeDocument).
//
// Pure apart from the renderer: no repository, no storage, no network.

// Variables whose value is the tenant's own profile (ORGANIZATION when on record).
export const ORGANIZATION_KEYS: ReadonlySet<string> = new Set([
  'organization.name',
  'organization.address_line1',
  'organization.address_line2',
  'organization.city',
  'organization.region',
  'organization.postal_code',
  'organization.country',
  'recruiting_company.name',
]);

/** A2-1 — the catalog classification of a variable key (the approved-template contract carries it). */
export function variableClassOf(key: string): 'ORGANIZATION' | 'SENDER' {
  return ORGANIZATION_KEYS.has(key) ? 'ORGANIZATION' : 'SENDER';
}

const MAX_VALUE_LENGTH = 2000;
const MAX_VALUES = 100;

function invalid(message: string, requestId: string, details: Record<string, unknown>): AramoError {
  return new AramoError('VALIDATION_ERROR', message, 422, { requestId, details });
}

// ── The answer, decoded ────────────────────────────────────────────────────────────────────────

/** An approved-template answer as the fill-in reads it (content re-validated, bytes sha-verified). */
export type ApprovedForFill =
  | {
      readonly kind: 'EDITABLE';
      readonly template: ResolvedRtrTemplate;
      readonly letterhead: LetterheadModel | undefined;
      readonly details: ApprovedTemplateDetailsV1;
    }
  | {
      readonly kind: 'FIXED_FORM';
      readonly template_id: string;
      readonly template_version_id: string;
      readonly version_number: number;
      readonly pdf: Uint8Array;
      readonly details: ApprovedTemplateDetailsV1;
    };

/** Null when the answer does not hold (the caller fails closed, DOCUMENTS_SERVICE_UNAVAILABLE). */
export function approvedForFill(r: ApprovedTemplateResponseV1): ApprovedForFill | null {
  const details = r.details;
  if (details === undefined || !isApprovedTemplateDetailsV1(details)) return null;
  if (details.template_kind === 'FIXED_FORM') {
    const ff = details.fixed_form;
    if (ff === null) return null;
    const pdf = Buffer.from(ff.pdf_base64, 'base64');
    if (pdf.byteLength === 0 || createHash('sha256').update(pdf).digest('hex') !== ff.pdf_sha256) return null;
    return { kind: 'FIXED_FORM', template_id: r.template_id, template_version_id: r.template_version_id, version_number: r.version_number, pdf: new Uint8Array(pdf), details };
  }
  const decoded = approvedTemplateFromResponse(r);
  if (decoded === null) return null;
  return { kind: 'EDITABLE', template: decoded.template, letterhead: decoded.letterhead, details };
}

// ── Variables ──────────────────────────────────────────────────────────────────────────────────

/**
 * The template's variables: label / group from the type's catalog, the tenant-profile value for an
 * ORGANIZATION-classified key the profile has (organization-branding contract), SENDER otherwise.
 */
export function templateVariablesOf(
  keys: readonly string[],
  catalog: readonly ApprovedTemplateCatalogEntryV1[],
  org: ReadonlyMap<string, string>,
): SignTemplateVariable[] {
  const byKey = new Map(catalog.map((c) => [c.key, c]));
  return keys.map((key) => {
    const c = byKey.get(key);
    const organization = (c?.classification ?? variableClassOf(key)) === 'ORGANIZATION';
    const value = organization ? (org.get(key) ?? null) : null;
    return { key, label: c?.label ?? key, group: c?.group ?? '', source: value !== null ? 'ORGANIZATION' : 'SENDER', value };
  });
}

/** A2-5 — a list item's variables (keys only from documents-service) filled from the tenant's branding. */
export function fillListedVariables(variables: readonly SignTemplateVariable[], org: ReadonlyMap<string, string>): SignTemplateVariable[] {
  return variables.map((v) => {
    const value = v.source === 'ORGANIZATION' ? (org.get(v.key) ?? null) : null;
    return { key: v.key, label: v.label, group: v.group, source: value !== null ? 'ORGANIZATION' : 'SENDER', value };
  });
}

/** The catalog keys an editable version uses, in the catalog's (menu) order, then by key. */
export function editableTemplateKeys(
  content: RtrTemplateContent,
  catalog: ReadonlyArray<{ readonly key: string }>,
  binding: Pick<TemplateProvidedBindingService, 'usedKeys'>,
  requestId: string,
): string[] {
  const used = binding.usedKeys(content, requestId);
  const order = new Map(catalog.map((c, i) => [c.key, i]));
  return [...used].sort((a, b) => (order.get(a) ?? 1e6) - (order.get(b) ?? 1e6) || (a < b ? -1 : 1));
}

/** The variables a fixed form's prefilled text fields print (field order, each key once). */
export function fixedFormTemplateKeys(fields: readonly Pick<ApprovedTemplateFieldV1, 'binding_key'>[]): string[] {
  return [...new Set(fields.map((x) => x.binding_key).filter((k): k is string => k !== null))];
}

// Sender values: only SENDER variables of this template, plain strings, bounded.
export function senderValuesOf(variables: readonly SignTemplateVariable[], raw: Readonly<Record<string, string>>, requestId: string): Map<string, string> {
  const sender = new Set(variables.filter((v) => v.source === 'SENDER').map((v) => v.key));
  const known = new Set(variables.map((v) => v.key));
  const entries = Object.entries(raw ?? {});
  if (entries.length > MAX_VALUES) throw invalid('too many values', requestId, { reason: 'too_many_values' });
  const out = new Map<string, string>();
  for (const [key, value] of entries) {
    if (typeof value !== 'string') throw invalid(`value for ${key} must be text`, requestId, { reason: 'value_not_text', key });
    if (!known.has(key)) throw invalid(`${key} is not a field of this template`, requestId, { reason: 'unknown_variable', key });
    if (!sender.has(key)) {
      throw invalid(`${key} comes from your organization profile`, requestId, { reason: 'variable_not_sender_fillable', key });
    }
    const v = value.trim();
    if (v.length > MAX_VALUE_LENGTH) throw invalid(`value for ${key} is too long`, requestId, { reason: 'value_too_long', key });
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)) throw invalid(`value for ${key} has control characters`, requestId, { reason: 'value_invalid', key });
    if (v.length > 0) out.set(key, v);
  }
  return out;
}

/** Organization profile values on record, then the sender's (the sender's win). */
export function knownValuesOf(variables: readonly SignTemplateVariable[], sender: ReadonlyMap<string, string>): Map<string, string> {
  const values = new Map<string, string>();
  for (const v of variables) if (v.source === 'ORGANIZATION' && v.value !== null) values.set(v.key, v.value);
  for (const [k, v] of sender) values.set(k, v);
  return values;
}

function assertAllFilled(variables: readonly SignTemplateVariable[], values: ReadonlyMap<string, string>, requestId: string): void {
  const missing = variables.filter((v) => !values.has(v.key)).map((v) => v.key);
  if (missing.length > 0) {
    throw new AramoError('RTR_TEMPLATE_BINDING_MISSING', 'Fill in every template field before creating the envelope', 422, {
      requestId,
      details: { binding_key: missing[0], missing_keys: missing },
    });
  }
}

// ── Render-result helpers (formerly the frozen revision's manifest readers) ───────────────────────

// The renderer-drawn signature block. Without roles: SIGNATURE + SIGN_DATE of the single block (the
// talent's printed name is drawn text), exactly as before. M-A6 §3.3 — with roles: every placement of
// every role block, SIGNER_NAME included, each carrying its role_key.
export function signatureFields(manifest: unknown, withRoles = false): SignTemplateSignatureField[] {
  const raw = (manifest as { signature_fields?: unknown } | null)?.signature_fields;
  if (!Array.isArray(raw)) return [];
  const out: SignTemplateSignatureField[] = [];
  for (const f of raw as Array<Record<string, unknown>>) {
    const type = f['field_type'];
    if (type !== 'SIGNATURE' && type !== 'SIGN_DATE' && !(withRoles && type === 'SIGNER_NAME')) continue;
    const [page, x, y, width, height] = [f['page_number'], f['x'], f['y'], f['width'], f['height']];
    if (typeof page !== 'number' || typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number') continue;
    const role_key = f['role_key'];
    if (withRoles) {
      if (typeof role_key !== 'string') continue;
      out.push({ field_type: type, page_number: page, x, y, width, height, role_key });
    } else {
      out.push({ field_type: type, page_number: page, x, y, width, height });
    }
  }
  return out;
}

// TEMPLATE-FIELDS-1 F-10 — the inline field positions a render recorded (inline_fields), by key, in
// drawing order.
export function inlinePlacements(manifest: unknown): Map<string, SignTemplateInlineField> {
  const raw = (manifest as { inline_fields?: unknown } | null)?.inline_fields;
  const out = new Map<string, SignTemplateInlineField>();
  if (!Array.isArray(raw)) return out;
  for (const f of raw as Array<Record<string, unknown>>) {
    const [key, page, x, y, width, height] = [f['field_key'], f['page_number'], f['x'], f['y'], f['width'], f['height']];
    if (typeof key !== 'string' || typeof page !== 'number' || typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number') continue;
    if (!out.has(key)) out.set(key, { field_key: key, page_number: page, x, y, width, height });
  }
  return out;
}

// M-A6 §3.2 — the signing roles of a content version (null without `signing`), from either the parsed
// content or a raw stored field_schema (re-validated; invalid ⇒ null).
export function signingOf(content: RtrTemplateContent | unknown): SignTemplateSigning | null {
  const raw = (content as { render_schema_version?: unknown; signing?: unknown } | null) ?? null;
  if (raw === null || !isHtmlContentVersion(raw.render_schema_version) || raw.signing === undefined) return null;
  const parsed = parseSigningConfig(raw.signing);
  return 'issue' in parsed ? null : parsed.signing;
}

export function signerCount(content: RtrTemplateContent): number {
  return isHtmlContent(content) ? signerRoles(content).length : 1;
}

/** A field definition as Sign receives it (geometry overridable by a render's placement). */
export function fieldDefinitionOf(
  f: ApprovedTemplateFieldV1,
  geometry?: { page_number: number | null; x: number | null; y: number | null; width: number | null; height: number | null },
): SignTemplateFieldDefinition {
  return {
    field_key: f.field_key,
    field_type: f.field_type,
    signer_role: f.signer_role,
    required: f.required,
    ...(geometry ?? { page_number: f.page_number, x: f.x, y: f.y, width: f.width, height: f.height }),
    // FIELD-PARITY-1 P1-4 — the settings travel with the field (no silent drop).
    label: f.label ?? null,
    group_key: f.group_key ?? null,
    group_rule: f.group_rule ?? null,
    min_selected: f.min_selected ?? null,
    name_mode: f.name_mode ?? null,
    // FIELD-PARITY-1 P3 §6.2 — every other setting travels too.
    tooltip: f.tooltip ?? null,
    placeholder: f.placeholder ?? null,
    read_only: f.read_only === true,
    sender_filled: f.sender_filled === true,
    validation: f.validation ?? null,
    font_size: f.font_size ?? null,
    data_name: f.data_name ?? null,
    options: (f.options ?? null) as Readonly<Record<string, unknown>> | null,
    // FIELD-PARITY-2 B-2 — the condition travels too (the carry translates its trigger, B-9).
    condition: (f.condition ?? null) as SignTemplateFieldDefinition['condition'],
  };
}

/** A fixed form's prefilled text fields with a known value, as stamps (field order) + their keys. */
export function fixedFormStampsOf(
  fields: readonly ApprovedTemplateFieldV1[],
  values: ReadonlyMap<string, string>,
): { stamps: Array<{ page_number: number; x: number; y: number; width: number; height: number; text: string }>; prefilled_keys: string[] } {
  const prefilled = fields.filter(
    (x): x is ApprovedTemplateFieldV1 & { binding_key: string; page_number: number; x: number; y: number; width: number; height: number } =>
      x.binding_key !== null && x.page_number !== null && x.x !== null && x.y !== null && x.width !== null && x.height !== null && (values.get(x.binding_key) ?? '').length > 0,
  );
  return {
    stamps: prefilled.map((x) => ({ page_number: x.page_number, x: x.x, y: x.y, width: x.width, height: x.height, text: values.get(x.binding_key) ?? '' })),
    prefilled_keys: [...new Set(prefilled.map((x) => x.binding_key))],
  };
}

// ── The fill-in ────────────────────────────────────────────────────────────────────────────────

/** The template-made document "Use" produced: the PDF and what the envelope is built from. */
export interface FilledTemplateDocument {
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly title: string;
  readonly template_id: string;
  readonly template_version_id: string;
  readonly version_number: number;
  readonly signature_fields: SignTemplateSignatureField[];
  readonly field_definitions: SignTemplateFieldDefinition[];
  readonly signing: SignTemplateSigning | null;
  readonly inline_fields?: SignTemplateInlineField[];
  readonly template_kind?: 'FIXED_FORM';
}

export interface TemplateFillDeps {
  readonly binding: TemplateProvidedBindingService;
  readonly renderer: DocumentRenderingPort;
}

export class TemplateFill {
  constructor(private readonly d: TemplateFillDeps) {}

  /** The template's variables for the tenant (organization values from its branding). */
  variables(approved: ApprovedForFill, org: ReadonlyMap<string, string>, requestId: string): SignTemplateVariable[] {
    const keys =
      approved.kind === 'FIXED_FORM'
        ? fixedFormTemplateKeys(approved.details.field_definitions)
        : editableTemplateKeys(approved.template.content, approved.details.variable_catalog, this.d.binding, requestId);
    return templateVariablesOf(keys, approved.details.variable_catalog, org);
  }

  /**
   * The preview: the catalog samples with the organization's and the sender's values, and — for an
   * editable template when asked (FIXED-PREVIEW-1 A1-1), always for a fixed form (FP-1) — the PDF.
   * A missing value is never refused here. Writes nothing.
   */
  async preview(input: {
    approved: ApprovedForFill;
    values: Readonly<Record<string, string>>;
    include_pdf: boolean;
    org: ReadonlyMap<string, string>;
    // The letterhead header: the organization name (a PERSONAL tenant: its workspace label) and the logo flag.
    letterhead: { organization_name: string | null; logo_available: boolean };
    tenant_id: string;
    requestId: string;
  }): Promise<SignTemplatePreviewResponse> {
    const { approved, requestId } = input;
    const variables = this.variables(approved, input.org, requestId);
    const sender = senderValuesOf(variables, input.values, requestId);
    if (approved.kind === 'FIXED_FORM') {
      const ff = approved.details.fixed_form!;
      const { stamps } = fixedFormStampsOf(approved.details.field_definitions, knownValuesOf(variables, sender));
      return {
        template_id: approved.template_id,
        version_id: approved.template_version_id,
        version_number: approved.version_number,
        title: ff.title,
        blocks: [],
        html: null,
        letterhead: { organization_name: input.letterhead.organization_name, logo_available: false },
        variables,
        signing: ff.signing,
        template_kind: 'FIXED_FORM',
        pdf_base64: Buffer.from(await this.stamp(approved.pdf, stamps, requestId)).toString('base64'),
      };
    }
    const resolved = approved.template;
    const overrides: Record<string, string> = {};
    for (const v of variables) if (v.source === 'ORGANIZATION' && v.value !== null) overrides[v.key] = v.value;
    for (const [k, v] of sender) overrides[k] = v;
    const preview = samplePreviewOf(this.catalog(approved.details), {
      field_schema: resolved.content,
      render_schema_version: resolved.render_schema_version,
      requestId,
      sample_overrides: overrides,
    });
    return {
      template_id: resolved.template_id,
      version_id: resolved.template_version_id,
      version_number: resolved.version_number,
      title: preview.title,
      blocks: preview.blocks.map((b) => ({ type: b.type, text: b.text })),
      html: preview.html ?? null,
      letterhead: input.letterhead,
      variables,
      signing: signingOf(resolved.content),
      // FIXED-PREVIEW-1 FP-1 / A1-1 — an editable template's PDF only when asked for: the SAME binding
      // and renderer as "Use", from the values the html preview shows (a blank sample: its label).
      pdf_base64: input.include_pdf ? await this.previewPdf(approved, input.tenant_id, preview.sample_values ?? [], requestId) : null,
    };
  }

  /** "Use": every variable filled (organization profile, then the sender), the PDF made. Writes nothing. */
  async render(input: {
    approved: ApprovedForFill;
    values: Readonly<Record<string, string>>;
    org: ReadonlyMap<string, string>;
    tenant_id: string;
    requestId: string;
  }): Promise<FilledTemplateDocument> {
    const { approved, requestId } = input;
    const variables = this.variables(approved, input.org, requestId);
    const values = knownValuesOf(variables, senderValuesOf(variables, input.values, requestId));
    assertAllFilled(variables, values, requestId);
    if (approved.kind === 'FIXED_FORM') {
      const ff = approved.details.fixed_form!;
      const { stamps } = fixedFormStampsOf(approved.details.field_definitions, values);
      const bytes = await this.stamp(approved.pdf, stamps, requestId);
      return {
        bytes,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        title: ff.title,
        template_id: approved.template_id,
        template_version_id: approved.template_version_id,
        version_number: approved.version_number,
        signature_fields: [],
        // Only the fields a signer fills go to Sign; a prefilled text field is already printed.
        field_definitions: approved.details.field_definitions.filter((x) => x.binding_key === null).map((x) => fieldDefinitionOf(x)),
        signing: ff.signing,
        template_kind: 'FIXED_FORM',
      };
    }
    const resolved = approved.template;
    const model = await this.bind(approved, input.tenant_id, values, approved.letterhead, requestId);
    const out = await this.d.renderer.renderGenerated(model.render);
    const signing = signingOf(resolved.content);
    // TEMPLATE-FIELDS-1 F-10 (ruling R-3) — the rows of fields placed in the text (rtr-html-v3) take
    // their positions from THIS render (never stored on the version). A row the renderer did not place
    // fails, never a silent drop (field_not_placed).
    const inlineVersion = isHtmlContentVersion(resolved.render_schema_version) && allowsInlineFields(resolved.render_schema_version);
    const placed = inlineVersion ? inlinePlacements({ inline_fields: out.inline_fields }) : new Map<string, SignTemplateInlineField>();
    const defs = approved.details.field_definitions;
    if (inlineVersion) {
      const unplaced = defs.filter((f) => !placed.has(f.field_key)).map((f) => f.field_key);
      if (unplaced.length > 0) {
        throw new AramoError('DOCUMENT_RENDER_FAILED', 'A field in the template text was not placed', 422, {
          requestId,
          details: { reason: 'field_not_placed', keys: unplaced },
        });
      }
    }
    return {
      bytes: out.bytes,
      sha256: out.sha256,
      title: model.title,
      template_id: resolved.template_id,
      template_version_id: resolved.template_version_id,
      version_number: resolved.version_number,
      signature_fields: signatureFields({ signature_fields: out.signature_fields }, signing !== null),
      field_definitions: defs.map((f) => {
        const p = placed.get(f.field_key);
        return fieldDefinitionOf(f, p !== undefined ? { page_number: p.page_number, x: p.x, y: p.y, width: p.width, height: p.height } : undefined);
      }),
      signing,
      ...(placed.size > 0 ? { inline_fields: [...placed.values()] } : {}),
    };
  }

  // ── helpers ──

  private catalog(details: ApprovedTemplateDetailsV1): { allowed: ApprovedTemplateCatalogEntryV1[]; unresolvable: Set<string> } {
    return { allowed: details.variable_catalog, unresolvable: new Set(details.unresolvable_keys) };
  }

  // Closed catalog, supplied values only → a fully resolved RenderModel (bound_html dropped).
  // TEMPLATE-FIELDS-1 F-8 — the version's inline field rows give each marker its box size.
  private async bind(
    approved: Extract<ApprovedForFill, { kind: 'EDITABLE' }>,
    tenant_id: string,
    values: ReadonlyMap<string, string>,
    letterhead: LetterheadModel | undefined,
    requestId: string,
  ): Promise<{ render: RenderModel; title: string }> {
    const resolved = approved.template;
    const inline_fields =
      isHtmlContent(resolved.content) && allowsInlineFields(resolved.content.render_schema_version) ? approved.details.field_definitions.map(inlineRowOf) : [];
    const model = await this.d.binding.bindProvided({
      content: resolved.content,
      template_version_id: resolved.template_version_id,
      tenant_id,
      values,
      requestId,
      ...(letterhead !== undefined ? { letterhead } : {}),
      ...(inline_fields.length > 0 ? { inline_fields } : {}),
    });
    const render = { ...model };
    delete render.bound_html;
    return { render, title: (model.title ?? '').trim() || resolved.template_name };
  }

  private async previewPdf(
    approved: Extract<ApprovedForFill, { kind: 'EDITABLE' }>,
    tenant_id: string,
    sampleValues: ReadonlyArray<{ readonly key: string; readonly label: string; readonly value: string }>,
    requestId: string,
  ): Promise<string> {
    const values = new Map<string, string>();
    for (const s of sampleValues) values.set(s.key, s.value.trim().length > 0 ? s.value : s.label);
    const { render } = await this.bind(approved, tenant_id, values, approved.letterhead, requestId);
    return Buffer.from((await this.d.renderer.renderGenerated(render)).bytes).toString('base64');
  }

  private async stamp(pdf: Uint8Array, stamps: Parameters<typeof stampFixedFormValues>[1], requestId: string): Promise<Uint8Array> {
    try {
      return await stampFixedFormValues(pdf, stamps);
    } catch (e) {
      throw new AramoError('DOCUMENT_RENDER_FAILED', `the form could not be prepared: ${e instanceof Error ? e.message : String(e)}`, 500, { requestId });
    }
  }
}

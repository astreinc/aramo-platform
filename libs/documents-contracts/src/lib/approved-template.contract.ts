import {
  DOCUMENTS_S2S_BODY_DIGEST_PARAM,
  documentsS2sBodyDigest,
  signDocumentsServiceRequest,
} from './documents-s2s.js';
import { signEsignServiceRequest } from './esign-service-request-auth.js';
import { type SignTemplateSigning } from './sign-template-library.contract.js';

// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-2 — the ONE
// approved-template contract. documents-service owns templates; a product that sends a document gets
// the approved template only through this private contract, never by reading `documents` tables or
// template storage, and then fills it, renders the PDF and stores the result ITSELF (A1-1).
//
//   POST /internal/documents/templates/approved?body_sha256=<hex>
//     body { tenant_id, document_type_id, product, client_id, letterhead, actor_id }
//     → the resolved approved version and its content, the resolution source, and the letterhead
//       model with its frozen logo bytes (when `letterhead` is asked for).
//   GET  /internal/documents/templates/versions/{versionId}?tenant_id=<uuid>
//     → the name and version number of a version a product pinned earlier (its provenance), owner-
//       aware (a tenant may pin an Aramo default version). 404 TEMPLATE_NOT_FOUND when unknown.
//
// Callers: the ATS signs with `aramo-documents-s2s-v1` (DOCUMENTS_S2S_SIGNING_SECRET); Aramo Sign may
// call the same operations with its existing `aramo-sign-s2s-v1` signature, for product `sign` only.
// Private network only (no nginx location). Pact consumer `ats-documents-template`, verified by
// pact/provider/src/verify-documents.ts. A caller FAILS CLOSED (503 DOCUMENTS_SERVICE_UNAVAILABLE)
// on an unreachable, unconfigured or malformed answer; documents-service's own typed template
// refusals (RTR_TEMPLATE_NOT_CONFIGURED, TEMPLATE_SELECTION_REQUIRED, RTR_TEMPLATE_CONFIGURATION_
// INVALID) pass through unchanged.
//
// `letterhead: true` asks for the letterhead exactly as the send path always built it:
//   - an Aramo (PLATFORM) default: the tenant's CURRENT profile logo, captured now into a per-render
//     tenant template asset created by `actor_id` (a logo that cannot be captured ⇒ no letterhead);
//   - a TENANT template whose content names a logo: the version's FROZEN logo, sha-verified;
//   - otherwise none.
// The letterhead `name` is NOT carried: the product names it from the organization-branding contract
// (A1-3) through the shared fill-in library.
//
// Aramo-Documents-Service-Amendment-A2-Sign-Fills-Its-Own-Templates-v1_0-LOCKED A2-1 / A2-2 — the SAME
// one contract, extended (no Sign-only copy):
//   - `template_id` (optional): the user's chosen ACTIVE template for the product (one the product's
//     template list offers now; anything else ⇒ 404 TEMPLATE_NOT_FOUND). With it, `document_type_id`
//     may be null (the template names its type) or must name the template's type. Without it, the
//     automatic per-type choice applies, as before (the ATS body is unchanged).
//   - `details` in the answer: the template kind, its document type, the version's field definitions
//     (placement, inline fields, box sizes, settings), the variable catalog of the type (labels,
//     groups, preview samples and the SENDER / ORGANIZATION classification) and, for a fixed form, the
//     official PDF bytes (sha-verified) with its title and signing roles. Fields are read from the
//     catalog the field map names (binding_key).
//   - READ-ONLY (A2-2): the call writes nothing. An Aramo default's letterhead is the tenant's CURRENT
//     profile logo returned WITHOUT storing it (no per-render TemplateAsset, no S3 object); the product
//     keeps it inside its own document. `actor_id` stays required with `letterhead` (unchanged shape).

export const DOCUMENTS_APPROVED_TEMPLATE_PATH = '/internal/documents/templates/approved';
export const DOCUMENTS_TEMPLATE_VERSIONS_PATH = '/internal/documents/templates/versions';

export type ApprovedTemplateProduct = 'ats' | 'sign';
export type ApprovedTemplateSource = 'CLIENT_SELECTION' | 'TENANT_SELECTION' | 'PLATFORM_DEFAULT' | 'WITHDRAWAL_FALLBACK';

export interface ApprovedTemplateRequestV1 {
  tenant_id: string;
  // A2-1 — null only together with `template_id` (the chosen template names its type).
  document_type_id: string | null;
  product: ApprovedTemplateProduct;
  client_id: string | null;
  letterhead: boolean;
  // Required when `letterhead` is true (the acting user; A2-2: nothing is created on their behalf).
  actor_id: string | null;
  // A2-1 — the user's chosen ACTIVE template for the product; absent ⇒ the automatic choice.
  template_id?: string;
}

export type ApprovedTemplateKind = 'EDITABLE' | 'FIXED_FORM';
export type ApprovedTemplateVariableClass = 'SENDER' | 'ORGANIZATION';

// A2-1 — one binding of the document type's variable catalog (resolver order for an editable type).
export interface ApprovedTemplateCatalogEntryV1 {
  key: string;
  label: string;
  group: string;
  // The preview sample ('' when the catalog has none).
  sample: string;
  // ORGANIZATION: the tenant profile supplies it when on record (organization-branding contract);
  // SENDER: the sender fills it.
  classification: ApprovedTemplateVariableClass;
}

// A2-1 — one TemplateFieldDefinition row of the version (ordinal order). Geometry is null for a field
// placed in the text (positions come from the product's own render); binding_key names the catalog
// variable a fixed form's prefilled text field prints.
export interface ApprovedTemplateFieldV1 {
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
  label: string | null;
  group_key: string | null;
  group_rule: string | null;
  min_selected: number | null;
  name_mode: string | null;
  tooltip: string | null;
  placeholder: string | null;
  read_only: boolean;
  sender_filled: boolean;
  validation: string | null;
  font_size: number | null;
  data_name: string | null;
  options: Record<string, unknown> | null;
  condition: Record<string, unknown> | null;
}

// A2-1 — a fixed-form version: the official PDF (base64, its sha256 verified by documents-service on
// read), the form title and its signing roles.
export interface ApprovedTemplateFixedFormV1 {
  title: string;
  pdf_base64: string;
  pdf_sha256: string;
  signing: SignTemplateSigning | null;
}

export interface ApprovedTemplateDetailsV1 {
  template_kind: ApprovedTemplateKind;
  document_type: { id: string; key: string; name: string };
  variable_catalog: ApprovedTemplateCatalogEntryV1[];
  // Catalog keys of the type that have no resolver (the sample preview names them no_resolver).
  unresolvable_keys: string[];
  field_definitions: ApprovedTemplateFieldV1[];
  fixed_form: ApprovedTemplateFixedFormV1 | null;
}

export interface ApprovedTemplateLetterheadV1 {
  image_base64: string;
  image_format: 'PNG' | 'JPG';
  image_sha256: string;
}

export interface ApprovedTemplateResponseV1 {
  template_id: string;
  template_version_id: string;
  template_name: string;
  version_number: number;
  render_schema_version: string;
  // The version's content contract (rtr-generated-v1 or rtr-html-v1/v2/v3), already parsed and
  // re-sanitised by documents-service; the product re-validates it with the shared library.
  content: Record<string, unknown>;
  owner_scope: 'PLATFORM' | 'TENANT';
  source: ApprovedTemplateSource;
  letterhead: ApprovedTemplateLetterheadV1 | null;
  // A2-1 — the version's details (documents-service always answers them; an older stand-in may not).
  details?: ApprovedTemplateDetailsV1;
}

export interface TemplateVersionProvenanceV1 {
  template_id: string;
  template_name: string;
  version_number: number;
}

const SOURCES: readonly string[] = ['CLIENT_SELECTION', 'TENANT_SELECTION', 'PLATFORM_DEFAULT', 'WITHDRAWAL_FALLBACK'];

/**
 * Builds the signed approved-template request (the ATS client, Aramo Sign and the Pact consumers use
 * this). `scheme` 'sign' signs with Aramo Sign's existing aramo-sign-s2s-v1 (A2-1, D-10); default
 * 'documents' = aramo-documents-s2s-v1 (the ATS).
 */
export function buildApprovedTemplateRequest(input: {
  baseUrl: string;
  body: ApprovedTemplateRequestV1;
  secret: string;
  nowSec: number;
  scheme?: 'documents' | 'sign';
}): { url: string; method: 'POST'; headers: Record<string, string>; body: string } {
  const base = input.baseUrl.replace(/\/+$/, '');
  const url = `${base}${DOCUMENTS_APPROVED_TEMPLATE_PATH}?${DOCUMENTS_S2S_BODY_DIGEST_PARAM}=${documentsS2sBodyDigest(input.body)}`;
  const signed =
    input.scheme === 'sign'
      ? signEsignServiceRequest({ method: 'POST', url, secret: input.secret, nowSec: input.nowSec })
      : signDocumentsServiceRequest({ method: 'POST', url, secret: input.secret, nowSec: input.nowSec });
  return {
    url,
    method: 'POST',
    headers: { ...signed, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(input.body),
  };
}

/** Builds the signed pinned-version provenance read. */
export function buildTemplateVersionRequest(input: {
  baseUrl: string;
  tenant_id: string;
  template_version_id: string;
  secret: string;
  nowSec: number;
}): { url: string; method: 'GET'; headers: Record<string, string> } {
  const base = input.baseUrl.replace(/\/+$/, '');
  const url = `${base}${DOCUMENTS_TEMPLATE_VERSIONS_PATH}/${encodeURIComponent(input.template_version_id)}?tenant_id=${encodeURIComponent(input.tenant_id)}`;
  const signed = signDocumentsServiceRequest({ method: 'GET', url, secret: input.secret, nowSec: input.nowSec });
  return { url, method: 'GET', headers: { ...signed, accept: 'application/json' } };
}

export function isApprovedTemplateResponseV1(v: unknown): v is ApprovedTemplateResponseV1 {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  for (const f of ['template_id', 'template_version_id', 'template_name', 'render_schema_version'] as const) {
    if (typeof o[f] !== 'string') return false;
  }
  if (typeof o['version_number'] !== 'number' || !Number.isInteger(o['version_number'])) return false;
  if (typeof o['content'] !== 'object' || o['content'] === null || Array.isArray(o['content'])) return false;
  if (o['owner_scope'] !== 'PLATFORM' && o['owner_scope'] !== 'TENANT') return false;
  if (typeof o['source'] !== 'string' || !SOURCES.includes(o['source'])) return false;
  if (o['details'] !== undefined && !isApprovedTemplateDetailsV1(o['details'])) return false;
  const l = o['letterhead'];
  if (l === null) return true;
  if (typeof l !== 'object' || Array.isArray(l)) return false;
  const lh = l as Record<string, unknown>;
  return (
    typeof lh['image_base64'] === 'string' &&
    lh['image_base64'].length > 0 &&
    (lh['image_format'] === 'PNG' || lh['image_format'] === 'JPG') &&
    typeof lh['image_sha256'] === 'string' &&
    /^[0-9a-f]{64}$/.test(lh['image_sha256'])
  );
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const strOrNull = (v: unknown): boolean => v === null || typeof v === 'string';
const numOrNull = (v: unknown): boolean => v === null || (typeof v === 'number' && Number.isFinite(v));

function isFieldV1(v: unknown): boolean {
  if (!isObj(v)) return false;
  for (const f of ['field_key', 'field_type'] as const) if (typeof v[f] !== 'string') return false;
  for (const f of ['binding_key', 'signer_role', 'label', 'group_key', 'group_rule', 'name_mode', 'tooltip', 'placeholder', 'validation', 'data_name'] as const) {
    if (!strOrNull(v[f])) return false;
  }
  for (const f of ['page_number', 'x', 'y', 'width', 'height', 'min_selected', 'font_size'] as const) if (!numOrNull(v[f])) return false;
  if (typeof v['ordinal'] !== 'number') return false;
  for (const f of ['required', 'read_only', 'sender_filled'] as const) if (typeof v[f] !== 'boolean') return false;
  return (v['options'] === null || isObj(v['options'])) && (v['condition'] === null || isObj(v['condition']));
}

/** A2-1 — the details block of an approved-template answer (shape only; the product re-validates content). */
export function isApprovedTemplateDetailsV1(v: unknown): v is ApprovedTemplateDetailsV1 {
  if (!isObj(v)) return false;
  if (v['template_kind'] !== 'EDITABLE' && v['template_kind'] !== 'FIXED_FORM') return false;
  const t = v['document_type'];
  if (!isObj(t) || typeof t['id'] !== 'string' || typeof t['key'] !== 'string' || typeof t['name'] !== 'string') return false;
  const cat = v['variable_catalog'];
  if (
    !Array.isArray(cat) ||
    !cat.every(
      (c) =>
        isObj(c) &&
        typeof c['key'] === 'string' &&
        typeof c['label'] === 'string' &&
        typeof c['group'] === 'string' &&
        typeof c['sample'] === 'string' &&
        (c['classification'] === 'SENDER' || c['classification'] === 'ORGANIZATION'),
    )
  ) {
    return false;
  }
  if (!Array.isArray(v['unresolvable_keys']) || !v['unresolvable_keys'].every((k) => typeof k === 'string')) return false;
  if (!Array.isArray(v['field_definitions']) || !v['field_definitions'].every(isFieldV1)) return false;
  const ff = v['fixed_form'];
  if (ff === null) return v['template_kind'] === 'EDITABLE';
  return (
    v['template_kind'] === 'FIXED_FORM' &&
    isObj(ff) &&
    typeof ff['title'] === 'string' &&
    typeof ff['pdf_base64'] === 'string' &&
    ff['pdf_base64'].length > 0 &&
    typeof ff['pdf_sha256'] === 'string' &&
    /^[0-9a-f]{64}$/.test(ff['pdf_sha256']) &&
    (ff['signing'] === null || isObj(ff['signing']))
  );
}

export function isTemplateVersionProvenanceV1(v: unknown): v is TemplateVersionProvenanceV1 {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o['template_id'] === 'string' &&
    typeof o['template_name'] === 'string' &&
    typeof o['version_number'] === 'number' &&
    Number.isInteger(o['version_number'])
  );
}

// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-1 — the ONE added read of this
// internal contract. The ATS stores a document's type KEY (and name) with the document instead of an FK
// into `documents`; a write that only carries a document_type_id (the generic POST /v1/documents and
// POST /v1/document-requirements) learns them here, never from `documents` tables.
//   GET /internal/documents/document-types/{id}
//     → { id, key, name } of that document type (by id, as the old FK accepted any existing id).
//       404 DOCUMENT_TYPE_NOT_FOUND when documents-service does not know it.
// Signed aramo-documents-s2s-v1 (DOCUMENTS_S2S_SIGNING_SECRET), private network only. Pact consumer
// `ats-documents-template`, verified by pact/provider/src/verify-documents.ts.
export const DOCUMENTS_DOCUMENT_TYPES_PATH = '/internal/documents/document-types';

export interface DocumentTypeRefV1 {
  id: string;
  key: string;
  name: string;
}

/** Builds the signed document-type read. */
export function buildDocumentTypeRequest(input: {
  baseUrl: string;
  document_type_id: string;
  secret: string;
  nowSec: number;
}): { url: string; method: 'GET'; headers: Record<string, string> } {
  const base = input.baseUrl.replace(/\/+$/, '');
  const url = `${base}${DOCUMENTS_DOCUMENT_TYPES_PATH}/${encodeURIComponent(input.document_type_id)}`;
  const signed = signDocumentsServiceRequest({ method: 'GET', url, secret: input.secret, nowSec: input.nowSec });
  return { url, method: 'GET', headers: { ...signed, accept: 'application/json' } };
}

export function isDocumentTypeRefV1(v: unknown): v is DocumentTypeRefV1 {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return typeof o['id'] === 'string' && typeof o['key'] === 'string' && o['key'].length > 0 && typeof o['name'] === 'string';
}

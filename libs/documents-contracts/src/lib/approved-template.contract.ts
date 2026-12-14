import {
  DOCUMENTS_S2S_BODY_DIGEST_PARAM,
  documentsS2sBodyDigest,
  signDocumentsServiceRequest,
} from './documents-s2s.js';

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

export const DOCUMENTS_APPROVED_TEMPLATE_PATH = '/internal/documents/templates/approved';
export const DOCUMENTS_TEMPLATE_VERSIONS_PATH = '/internal/documents/templates/versions';

export type ApprovedTemplateProduct = 'ats' | 'sign';
export type ApprovedTemplateSource = 'CLIENT_SELECTION' | 'TENANT_SELECTION' | 'PLATFORM_DEFAULT' | 'WITHDRAWAL_FALLBACK';

export interface ApprovedTemplateRequestV1 {
  tenant_id: string;
  document_type_id: string;
  product: ApprovedTemplateProduct;
  client_id: string | null;
  letterhead: boolean;
  // Required when `letterhead` is true (the creator of a per-render captured logo asset).
  actor_id: string | null;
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
}

export interface TemplateVersionProvenanceV1 {
  template_id: string;
  template_name: string;
  version_number: number;
}

const SOURCES: readonly string[] = ['CLIENT_SELECTION', 'TENANT_SELECTION', 'PLATFORM_DEFAULT', 'WITHDRAWAL_FALLBACK'];

/** Builds the signed approved-template request (the ATS client and the Pact consumer use this). */
export function buildApprovedTemplateRequest(input: {
  baseUrl: string;
  body: ApprovedTemplateRequestV1;
  secret: string;
  nowSec: number;
}): { url: string; method: 'POST'; headers: Record<string, string>; body: string } {
  const base = input.baseUrl.replace(/\/+$/, '');
  const url = `${base}${DOCUMENTS_APPROVED_TEMPLATE_PATH}?${DOCUMENTS_S2S_BODY_DIGEST_PARAM}=${documentsS2sBodyDigest(input.body)}`;
  const signed = signDocumentsServiceRequest({ method: 'POST', url, secret: input.secret, nowSec: input.nowSec });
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

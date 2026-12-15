import { signOrgServiceRequest, type OrgS2sProductCaller } from './org-s2s.js';

// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-3 — the
// organization-branding contract. org-service owns tenant identity and branding; a product that
// fills a template (the ATS for an RTR, Aramo Sign for its own templates — Amendment A2-5 —,
// documents-service for template authoring and previews)
// reads a tenant's branding ONLY through this private read, never from identity tables.
//
//   GET /internal/org/tenants/branding?tenant_id=<uuid>   (aramo-org-s2s-v2, private network only;
//   Phase 3 Amendment A2-1: callers ats, sign and documents, each with its own key)
//
// The fields are returned AS STORED — the organization-name rule (display name → legal name → name;
// a Personal tenant's account holder name) stays in the shared fill-in library
// (@aramo/documents-runtime organizationNameOf), unchanged. The address fields are the source of the
// organization.address_* template variables (the same tenant-profile columns the template variables
// always read). An unknown tenant answers 404 NOT_FOUND (details.reason tenant_not_found), which a
// caller reads as "no branding on record" — exactly what the old in-process read returned (null).
//
// Pact consumers `ats-org-branding`, `documents-org-branding` and `sign-org-branding` pin this shape; verified by
// pact/provider/src/verify-org.ts. A caller FAILS CLOSED (503 ORG_SERVICE_UNAVAILABLE) on an
// unreachable, unconfigured or malformed answer.

export const ORG_TENANT_BRANDING_PATH = '/internal/org/tenants/branding';

export interface OrgTenantBrandingV1 {
  tenant_id: string;
  name: string;
  // 'BUSINESS' | 'PERSONAL' as stored on the tenant.
  kind: string;
  display_name: string | null;
  legal_name: string | null;
  logo_url: string | null;
  address_line1: string | null;
  address_line2: string | null;
  city: string | null;
  state_province: string | null;
  postal_code: string | null;
  country_code: string | null;
  // The tenant owner's display name as stored (the first active tenant_owner membership); null when
  // the tenant has no owner on record. Used for a PERSONAL tenant's organization name.
  owner_display_name: string | null;
}

const NULLABLE_STRING_FIELDS = [
  'display_name',
  'legal_name',
  'logo_url',
  'address_line1',
  'address_line2',
  'city',
  'state_province',
  'postal_code',
  'country_code',
  'owner_display_name',
] as const;

/** Builds the signed branding read (the ATS / Sign / documents-service clients and the Pact consumers use this). `secret` = the caller's key. */
export function buildOrgTenantBrandingRequest(input: {
  baseUrl: string;
  tenant_id: string;
  caller: OrgS2sProductCaller;
  secret: string;
  nowSec: number;
}): { url: string; method: 'GET'; headers: Record<string, string> } {
  const base = input.baseUrl.replace(/\/+$/, '');
  const url = `${base}${ORG_TENANT_BRANDING_PATH}?tenant_id=${encodeURIComponent(input.tenant_id)}`;
  const signed = signOrgServiceRequest({ method: 'GET', url, caller: input.caller, secret: input.secret, nowSec: input.nowSec });
  return { url, method: 'GET', headers: { ...signed, accept: 'application/json' } };
}

export function isOrgTenantBrandingV1(v: unknown): v is OrgTenantBrandingV1 {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if (typeof o['tenant_id'] !== 'string' || typeof o['name'] !== 'string' || typeof o['kind'] !== 'string') return false;
  for (const f of NULLABLE_STRING_FIELDS) {
    const x = o[f];
    if (x !== null && typeof x !== 'string') return false;
  }
  return true;
}

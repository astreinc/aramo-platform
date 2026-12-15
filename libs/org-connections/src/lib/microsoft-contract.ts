// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-2 … R-6 — the organization
// Microsoft 365 connection contracts. ONE module, shared by org-service (owner/writer), sign-service
// (reader, token client) and the web panel. Every shape here is versioned: a change is a v2, never
// an edit of v1 (the shape-pinning test freezes v1).

// ── R-2 data, R-4 read port ──────────────────────────────────────────────────────────────────────

export type OrgMicrosoftConnectionStatusV1 = 'PENDING' | 'CONNECTED' | 'REVOKED';

export interface OrgSharePointSiteV1 {
  site_id: string;
  site_url: string;
  display_name: string;
  /** true while the per-site Sites.Selected grant stands (revoked_at is null). */
  granted: boolean;
  granted_at: string | null;
  revoked_at: string | null;
}

export interface OrgMicrosoftConnectionV1 {
  status: OrgMicrosoftConnectionStatusV1;
  ms_tenant_id: string | null;
  sign_enabled: boolean;
  /** Stored, NOT read in Phase 3 (D-8). */
  ats_enabled: boolean;
  sites: OrgSharePointSiteV1[];
}

/** R-4 — the versioned read port. Amendment A2-2: sign-service binds it to the signed HTTP client of
 *  GET /internal/org/microsoft/connection (OrgMicrosoftConnectionClient); it never reads org_integration. */
export interface OrgMicrosoftReaderV1 {
  connection(tenant_id: string): Promise<OrgMicrosoftConnectionV1 | null>;
}

export const ORG_MICROSOFT_READER_V1 = Symbol('ORG_MICROSOFT_READER_V1');

// ── R-4 token endpoint (private network, aramo-org-s2s-v2, caller sign only) ────────────────────

export const ORG_MICROSOFT_TOKEN_PATH = '/internal/org/microsoft/token';

// ── Amendment A2-2 connection read (private network, aramo-org-s2s-v2, caller sign only) ─────────
//   GET /internal/org/microsoft/connection?tenant_id=<uuid> → OrgMicrosoftConnectionV1, or 404
//   NOT_FOUND details.reason not_connected when the tenant has no connection (the caller reads null).
export const ORG_MICROSOFT_CONNECTION_PATH = '/internal/org/microsoft/connection';

export interface OrgMicrosoftTokenRequestV1 {
  tenant_id: string;
  product: 'sign';
}

export interface OrgMicrosoftTokenResponseV1 {
  /** App-only Microsoft Graph token for that tenant (Sites.Selected). Never logged, never stored. */
  access_token: string;
  /** ISO-8601; the caller re-asks after it. */
  expires_at: string;
}

/** details.reason on a refused token request (HTTP 409 unless noted). */
export type OrgMicrosoftTokenRefusalV1 =
  | 'not_available' // ORG_MICROSOFT_ENABLED unset (503)
  | 'not_connected' // no CONNECTED connection for the tenant
  | 'product_not_enabled'; // sign_enabled false

// ── R-3 / R-6 the tenant-facing HTTP API (org-service, /v1/org/microsoft) ───────────────────────

export const ORG_MICROSOFT_BASE_PATH = '/v1/org/microsoft';
/** R-3 — the ONE fixed Microsoft redirect URI (admin consent and the one-time delegated site grant). */
export const ORG_MICROSOFT_CALLBACK_PATH = '/v1/org/microsoft/callback';

export interface OrgMicrosoftStatusResponseV1 {
  /** ORG_MICROSOFT_ENABLED on org-service. false ⇒ the panel shows "Not available yet". */
  available: boolean;
  /** The viewer holds tenant:admin:integrations (owners/admins). false ⇒ read-only status. */
  can_manage: boolean;
  connection: OrgMicrosoftConnectionV1 | null;
}

/** POST /v1/org/microsoft/connect → the Microsoft admin-consent URL to open. */
export interface OrgMicrosoftConnectResponseV1 {
  consent_url: string;
}

/** PATCH /v1/org/microsoft/products */
export interface OrgMicrosoftProductsRequestV1 {
  sign_enabled: boolean;
}

/** POST /v1/org/microsoft/sites — resolve the URL, then the admin signs in once to grant. */
export interface OrgMicrosoftAddSiteRequestV1 {
  site_url: string;
}
export interface OrgMicrosoftSiteSignInResponseV1 {
  /** The one-time delegated sign-in (PKCE) that makes (or removes) the per-site grant. */
  sign_in_url: string;
  site: Pick<OrgSharePointSiteV1, 'site_id' | 'site_url' | 'display_name'>;
}

/** DELETE /v1/org/microsoft/sites/:site_id — revoked in Aramo at once; sign_in_url removes the
 *  grant in Microsoft too (skipping it leaves the manual steps in `manual_removal`). */
export interface OrgMicrosoftRemoveSiteResponseV1 {
  revoked: true;
  sign_in_url: string;
  manual_removal: string;
}

/** POST /v1/org/microsoft/disconnect — REVOKED; Aramo cannot remove the Entra consent itself. */
export interface OrgMicrosoftDisconnectResponseV1 {
  status: 'REVOKED';
  manual_removal: string;
}

/** The scope that manages the connection (R-1; seeded for owner and admin). */
export const ORG_INTEGRATIONS_SCOPE = 'tenant:admin:integrations';
/** The org-service switch (R-8); not a CCP key. */
export const ORG_MICROSOFT_ENABLED_ENV = 'ORG_MICROSOFT_ENABLED';
/** Sign's plan key for SharePoint (R-8). */
export const SIGN_CLOUD_SHAREPOINT_FEATURE = 'sign.cloud_sharepoint';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-3 / R-6 — the panel's client for
// org-service's tenant-facing Microsoft API. The shapes are the FIXED v1 contracts in
// @aramo/org-connections, imported as TYPES ONLY: that lib also holds Node crypto code, so a value
// import would pull it into the browser bundle. The base path is therefore mirrored here and pinned
// to ORG_MICROSOFT_BASE_PATH by microsoft-api.spec.ts.
//
//   GET    /v1/org/microsoft                     -> OrgMicrosoftStatusResponseV1
//   POST   /v1/org/microsoft/connect             -> OrgMicrosoftConnectResponseV1   (consent_url)
//   PATCH  /v1/org/microsoft/products            -> OrgMicrosoftStatusResponseV1
//   POST   /v1/org/microsoft/sites               -> OrgMicrosoftSiteSignInResponseV1 (sign_in_url)
//   DELETE /v1/org/microsoft/sites/:site_id      -> OrgMicrosoftRemoveSiteResponseV1
//   POST   /v1/org/microsoft/disconnect          -> OrgMicrosoftDisconnectResponseV1
//
// Both hosts (the organization's Aramo address and sign.aramo.ai) route these paths to org-service,
// so the same relative calls work from Org Home and from Sign Settings. The server decides
// everything (available, can_manage, BUSINESS-only); the panel only shows and asks.

import { apiClient } from '@aramo/fe-foundation';
import type {
  OrgMicrosoftAddSiteRequestV1,
  OrgMicrosoftConnectResponseV1,
  OrgMicrosoftDisconnectResponseV1,
  OrgMicrosoftProductsRequestV1,
  OrgMicrosoftRemoveSiteResponseV1,
  OrgMicrosoftSiteSignInResponseV1,
  OrgMicrosoftStatusResponseV1,
} from '@aramo/org-connections';

/** Mirror of ORG_MICROSOFT_BASE_PATH (a type-only import cannot carry the value). */
export const MICROSOFT_API_BASE = '/v1/org/microsoft';

export interface MicrosoftApi {
  status(): Promise<OrgMicrosoftStatusResponseV1>;
  connect(): Promise<OrgMicrosoftConnectResponseV1>;
  setProducts(body: OrgMicrosoftProductsRequestV1): Promise<unknown>;
  addSite(body: OrgMicrosoftAddSiteRequestV1): Promise<OrgMicrosoftSiteSignInResponseV1>;
  removeSite(siteId: string): Promise<OrgMicrosoftRemoveSiteResponseV1>;
  disconnect(): Promise<OrgMicrosoftDisconnectResponseV1>;
}

export const microsoftApi: MicrosoftApi = {
  status: () => apiClient.get<OrgMicrosoftStatusResponseV1>(MICROSOFT_API_BASE),
  connect: () => apiClient.post<OrgMicrosoftConnectResponseV1>(`${MICROSOFT_API_BASE}/connect`, {}),
  setProducts: (body) => apiClient.patch<unknown>(`${MICROSOFT_API_BASE}/products`, body),
  addSite: (body) => apiClient.post<OrgMicrosoftSiteSignInResponseV1>(`${MICROSOFT_API_BASE}/sites`, body),
  removeSite: (siteId) => apiClient.delete<OrgMicrosoftRemoveSiteResponseV1>(`${MICROSOFT_API_BASE}/sites/${encodeURIComponent(siteId)}`),
  disconnect: () => apiClient.post<OrgMicrosoftDisconnectResponseV1>(`${MICROSOFT_API_BASE}/disconnect`, {}),
};

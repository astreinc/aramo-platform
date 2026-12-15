import { ATS_AUDIT_FINANCIALS_PATH } from './audit-financials-contract.js';
import { ORG_EFFECTIVE_AUTHORIZATION_PATH } from './effective-authorization-contract.js';
import { ORG_MICROSOFT_CONNECTION_PATH, ORG_MICROSOFT_TOKEN_PATH } from './microsoft-contract.js';
import { ORG_AUDIT_EVENTS_PATH, ORG_TENANT_STATUS_PATH, ORG_USER_DISPLAY_NAME_PATH } from './org-directory-contract.js';
import type { OrgS2sCaller } from './org-s2s.js';
import { ORG_TENANT_BRANDING_PATH } from './tenant-branding-contract.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Amendment-A2-Close-Out-v1_0-LOCKED A2-1 — who may call each
// internal route of the organization S2S family. The verifying guard (org-service OrgS2sRequestGuard,
// ats-service OrgServiceRequestGuard) looks the request path up here; a path that is not listed takes
// no caller (403). Each list was confirmed against the call sites (the Nest bindings of the
// @aramo/template-fill clients and the two Microsoft clients of sign-service):
//
//   token, connection     sign-service SharePoint (OrgMicrosoftTokenClient, OrgMicrosoftConnectionClient)
//   users/display-name    ats-service RTR / offer recruiter name, sign-service Personal workspace label
//   tenants/status        documents-service tenant checks and the write freeze
//   audit-events          documents-service organization-visible template audit events
//   tenants/branding      ats-service RTR, sign-service template fill-in, documents-service logo / previews
//   ats settings read     org-service (the financials-audit precondition), verified by ats-service
//   authorization         D-7(b) R-1: every service's JwtAuthGuard resolution (OrgEffectiveAuthorizationHttpClient)
//                         — ats-service, auth-service (/session), documents-service, platform-admin, sign-service
export const ORG_S2S_ROUTE_CALLERS: Readonly<Record<string, readonly OrgS2sCaller[]>> = {
  [ORG_MICROSOFT_TOKEN_PATH]: ['sign'],
  [ORG_MICROSOFT_CONNECTION_PATH]: ['sign'],
  [ORG_USER_DISPLAY_NAME_PATH]: ['ats', 'sign'],
  [ORG_TENANT_STATUS_PATH]: ['documents'],
  [ORG_AUDIT_EVENTS_PATH]: ['documents'],
  [ORG_TENANT_BRANDING_PATH]: ['ats', 'sign', 'documents'],
  [ATS_AUDIT_FINANCIALS_PATH]: ['org'],
  [ORG_EFFECTIVE_AUTHORIZATION_PATH]: ['ats', 'auth', 'documents', 'platform', 'sign'],
};

/** The callers a route takes (an unlisted path takes none). */
export function orgS2sRouteCallers(path: string): readonly OrgS2sCaller[] {
  return Object.prototype.hasOwnProperty.call(ORG_S2S_ROUTE_CALLERS, path) ? (ORG_S2S_ROUTE_CALLERS[path] ?? []) : [];
}

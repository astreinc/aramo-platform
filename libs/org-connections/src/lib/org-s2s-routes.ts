import { ATS_AUDIT_FINANCIALS_PATH } from './audit-financials-contract.js';
import { ORG_EFFECTIVE_AUTHORIZATION_PATH } from './effective-authorization-contract.js';
import {
  ORG_ACCOUNT_HOLDERS_PATH,
  ORG_ME_PATH,
  ORG_MEMBERSHIP_PATH,
  ORG_TEAMS_PATH,
  ORG_TENANT_BY_ID_PATH,
  ORG_TENANT_BY_SLUG_PATH,
  ORG_TENANT_SEATS_PATH,
  ORG_TENANT_USERS_PATH,
  ORG_USER_BY_EMAIL_PATH,
  ORG_USER_BY_ID_PATH,
  ORG_USERS_BATCH_PATH,
  ORG_VISIBILITY_PATH,
} from './identity-directory-contract.js';
import {
  ORG_ROLES_REPLACE_PATH,
  ORG_SIGN_CUSTOM_ROLE_ASSIGN_PATH,
  ORG_SIGN_CUSTOM_ROLE_CREATE_PATH,
  ORG_SIGN_CUSTOM_ROLE_DELETE_PATH,
  ORG_SIGN_CUSTOM_ROLE_MEMBERS_PATH,
  ORG_SIGN_CUSTOM_ROLE_UNASSIGN_PATH,
  ORG_SIGN_CUSTOM_ROLE_UPDATE_PATH,
  ORG_SIGN_CUSTOM_ROLES_PATH,
} from './identity-commands-contract.js';
import {
  ORG_INVITATIONS_ACTIVATE_ACCEPTED_PATH,
  ORG_SIGN_IN_HOST_PATH,
  ORG_SIGN_IN_IDP_POLICY_PATH,
  ORG_SIGN_IN_MINT_PATH,
  ORG_SIGN_IN_TENANTS_PATH,
  ORG_SIGN_IN_USER_BY_EMAIL_PATH,
  ORG_SIGN_IN_USER_BY_ID_PATH,
  ORG_TENANT_STATUS_TRANSITION_PATH,
} from './sign-in-directory-contract.js';
import { ORG_MICROSOFT_CONNECTION_PATH, ORG_MICROSOFT_TOKEN_PATH } from './microsoft-contract.js';
import { ORG_AUDIT_EVENTS_PATH, ORG_TENANT_STATUS_PATH, ORG_USER_DISPLAY_NAME_PATH } from './org-directory-contract.js';
import type { OrgS2sCaller } from './org-s2s.js';
import {
  ORG_COMMERCIAL_PLATFORM_OWNER_BOOTSTRAP_PATH,
  ORG_COMMERCIAL_ROLE_CHANGE_APPLY_PATH,
  ORG_DOMAIN_CLAIM_PROMOTE_PATH,
  ORG_DOMAIN_CLAIM_RELEASE_PATH,
  ORG_DOMAIN_EXCEPTION_GRANT_PATH,
  ORG_DOMAIN_EXCEPTION_REVOKE_PATH,
  ORG_INVITATION_REJECT_CROSS_TENANT_PATH,
  ORG_TENANT_DEACTIVATE_PATH,
  ORG_TENANT_LIFECYCLE_PATH,
  ORG_TENANT_OWNER_INVITE_RECORDED_PATH,
  ORG_TENANT_PROVISION_PATH,
  ORG_TENANT_SUBDOMAIN_PATH,
  ORG_USER_CREATE_PATH,
} from './platform-commands-contract.js';
import { ORG_TENANT_BRANDING_PATH } from './tenant-branding-contract.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Amendment-A2-Close-Out-v1_0-LOCKED A2-1 — who may call each
// internal route of the organization S2S family. The verifying guard (org-service OrgS2sRequestGuard,
// ats-service OrgServiceRequestGuard) looks the request path up here; a path that is not listed takes
// no caller (403). Each list was confirmed against the call sites (the Nest bindings of the
// @aramo/template-fill clients and the two Microsoft clients of sign-service):
//
//   token, connection     sign-service SharePoint (OrgMicrosoftTokenClient, OrgMicrosoftConnectionClient)
//   users/display-name    ats-service RTR / offer recruiter name, sign-service Personal workspace label
//   tenants/status        documents-service tenant checks and the write freeze; ats-service write freeze
//                         (D-7(b) S2, as documents-service already does)
//   audit-events          documents-service organization-visible template audit events; ats-service (D-7(b)
//                         R-4: contact, tenant-setting and client-ownership events) — per-caller allowlist
//                         ORG_AUDIT_EVENT_TYPES_BY_CALLER_V1
//   tenants/branding      ats-service RTR, sign-service template fill-in, documents-service logo / previews
//   ats settings read     org-service (the financials-audit precondition), verified by ats-service
//   authorization         D-7(b) R-1: every service's JwtAuthGuard resolution (OrgEffectiveAuthorizationHttpClient)
//                         — ats-service, auth-service (/session), documents-service, platform-admin, sign-service
//   D-7(b) R-3 reads      users by id / batch: ats (draft-email recruiter, Talent-360 names), sign (senders,
//                         recipients, report names); users by email: sign (signer SMS consent); tenants by id:
//                         ats (draft emails, portal, coverage, erasure legal hold), sign (kind/status/profile);
//                         tenants by slug: ats (Indeed webhook host); memberships: ats (task assignee), sign
//                         (owner / admin checks, template authority), documents (Studio template authority);
//                         tenant roster: ats (assignable pickers, roster validators), sign (in-app purchase);
//                         seats: sign; visibility, teams, me: ats; account holders: platform (legal notice)
//   D-7(b) R-4 commands   roles/replace: sign (subscribing-owner activation; per-caller change policy
//                         ORG_ROLES_REPLACE_CALLER_POLICY_V1); sign-custom-roles (reads + create / update /
//                         delete / assign / unassign): sign (the Sign workspace custom-role screens)
//   D-7(b) R-2 sign-in    users by id / email, tenants of a user, mint, host, identity-provider decision,
//                         accepted-membership activation, tenant status transition (per-caller policy
//                         ORG_TENANT_STATUS_TRANSITION_CALLER_POLICY_V1): auth (the compact-token minter's
//                         principal directory and host context); audit-events: auth (session + link
//                         events, allowlist version 2)
//   D-7(b) S3b commands   platform (the operator console; D-7 (a), no operator exception): commercial role-change
//                         apply + platform-owner bootstrap (PO ruling H2; the bootstrap CLI signs as platform),
//                         tenant provision / deactivate / lifecycle / subdomain / owner-invite record, user
//                         create, the audited cross-tenant invite refusal, domain-claim release / promote /
//                         exception grant / revoke; roles/replace gains `platform` (operator invite reconcile)
export const ORG_S2S_ROUTE_CALLERS: Readonly<Record<string, readonly OrgS2sCaller[]>> = {
  [ORG_MICROSOFT_TOKEN_PATH]: ['sign'],
  [ORG_MICROSOFT_CONNECTION_PATH]: ['sign'],
  [ORG_USER_DISPLAY_NAME_PATH]: ['ats', 'sign'],
  [ORG_TENANT_STATUS_PATH]: ['documents', 'ats'],
  [ORG_AUDIT_EVENTS_PATH]: ['documents', 'ats', 'auth'],
  [ORG_TENANT_BRANDING_PATH]: ['ats', 'sign', 'documents'],
  [ATS_AUDIT_FINANCIALS_PATH]: ['org'],
  [ORG_EFFECTIVE_AUTHORIZATION_PATH]: ['ats', 'auth', 'documents', 'platform', 'sign'],
  [ORG_USER_BY_ID_PATH]: ['ats', 'sign'],
  [ORG_USERS_BATCH_PATH]: ['ats', 'sign'],
  [ORG_USER_BY_EMAIL_PATH]: ['sign'],
  [ORG_TENANT_BY_ID_PATH]: ['ats', 'sign'],
  [ORG_TENANT_BY_SLUG_PATH]: ['ats'],
  [ORG_MEMBERSHIP_PATH]: ['ats', 'sign', 'documents'],
  [ORG_TENANT_USERS_PATH]: ['ats', 'sign'],
  [ORG_TENANT_SEATS_PATH]: ['sign'],
  [ORG_VISIBILITY_PATH]: ['ats'],
  [ORG_TEAMS_PATH]: ['ats'],
  [ORG_ME_PATH]: ['ats'],
  [ORG_ACCOUNT_HOLDERS_PATH]: ['platform'],
  [ORG_ROLES_REPLACE_PATH]: ['sign', 'platform'],
  [ORG_SIGN_CUSTOM_ROLES_PATH]: ['sign'],
  [ORG_SIGN_CUSTOM_ROLE_MEMBERS_PATH]: ['sign'],
  [ORG_SIGN_CUSTOM_ROLE_CREATE_PATH]: ['sign'],
  [ORG_SIGN_CUSTOM_ROLE_UPDATE_PATH]: ['sign'],
  [ORG_SIGN_CUSTOM_ROLE_DELETE_PATH]: ['sign'],
  [ORG_SIGN_CUSTOM_ROLE_ASSIGN_PATH]: ['sign'],
  [ORG_SIGN_CUSTOM_ROLE_UNASSIGN_PATH]: ['sign'],
  [ORG_SIGN_IN_USER_BY_ID_PATH]: ['auth'],
  [ORG_SIGN_IN_USER_BY_EMAIL_PATH]: ['auth'],
  [ORG_SIGN_IN_TENANTS_PATH]: ['auth'],
  [ORG_SIGN_IN_MINT_PATH]: ['auth'],
  [ORG_SIGN_IN_HOST_PATH]: ['auth'],
  [ORG_SIGN_IN_IDP_POLICY_PATH]: ['auth'],
  [ORG_INVITATIONS_ACTIVATE_ACCEPTED_PATH]: ['auth'],
  [ORG_TENANT_STATUS_TRANSITION_PATH]: ['auth'],
  [ORG_COMMERCIAL_ROLE_CHANGE_APPLY_PATH]: ['platform'],
  [ORG_COMMERCIAL_PLATFORM_OWNER_BOOTSTRAP_PATH]: ['platform'],
  [ORG_TENANT_PROVISION_PATH]: ['platform'],
  [ORG_TENANT_DEACTIVATE_PATH]: ['platform'],
  [ORG_TENANT_LIFECYCLE_PATH]: ['platform'],
  [ORG_TENANT_SUBDOMAIN_PATH]: ['platform'],
  [ORG_TENANT_OWNER_INVITE_RECORDED_PATH]: ['platform'],
  [ORG_USER_CREATE_PATH]: ['platform'],
  [ORG_INVITATION_REJECT_CROSS_TENANT_PATH]: ['platform'],
  [ORG_DOMAIN_CLAIM_RELEASE_PATH]: ['platform'],
  [ORG_DOMAIN_CLAIM_PROMOTE_PATH]: ['platform'],
  [ORG_DOMAIN_EXCEPTION_GRANT_PATH]: ['platform'],
  [ORG_DOMAIN_EXCEPTION_REVOKE_PATH]: ['platform'],
};

/** The callers a route takes (an unlisted path takes none). */
export function orgS2sRouteCallers(path: string): readonly OrgS2sCaller[] {
  return Object.prototype.hasOwnProperty.call(ORG_S2S_ROUTE_CALLERS, path) ? (ORG_S2S_ROUTE_CALLERS[path] ?? []) : [];
}

import { ATS_AUDIT_FINANCIALS_PATH } from './audit-financials-contract.js';
import { ORG_EFFECTIVE_AUTHORIZATION_PATH } from './effective-authorization-contract.js';
import {
  ORG_ACCOUNT_HOLDERS_PATH,
  ORG_ME_PATH,
  ORG_MEMBERSHIP_PATH,
  ORG_TEAMS_PATH,
  ORG_TENANT_BY_ID_PATH,
  ORG_TENANT_BY_SLUG_PATH,
  ORG_TENANT_IDP_POLICY_PATH,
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
  ORG_TENANT_BILLING_REGION_LOCK_PATH,
} from './identity-commands-contract.js';
import {
  ORG_INVITATIONS_ACTIVATE_ACCEPTED_PATH,
  ORG_SIGN_IN_HOST_PATH,
  ORG_SIGN_IN_IDP_POLICY_PATH,
  ORG_SIGN_IN_LINK_ATTACH_POLICY_PATH,
  ORG_SIGN_IN_MINT_PATH,
  ORG_SIGN_IN_TENANTS_PATH,
  ORG_SIGN_IN_USER_BY_EMAIL_PATH,
  ORG_SIGN_IN_USER_BY_ID_PATH,
  ORG_TENANT_STATUS_TRANSITION_PATH,
} from './sign-in-directory-contract.js';
import { ORG_MICROSOFT_CONNECTION_PATH, ORG_MICROSOFT_TOKEN_PATH } from './microsoft-contract.js';
import { ORG_TENANT_LEGAL_HOLDS_PATH, ORG_USERS_LIFECYCLE_PATH } from './sign-retention-directory-contract.js';
import { ORG_AUDIT_EVENTS_PATH, ORG_TENANT_STATUS_PATH, ORG_USER_DISPLAY_NAME_PATH } from './org-directory-contract.js';
import type { OrgS2sCaller } from './org-s2s.js';
import {
  ORG_PRIVACY_ASSIGN_PATH,
  ORG_PRIVACY_ATTEMPTS_PATH,
  ORG_PRIVACY_AVAILABILITY_PATH,
  ORG_PRIVACY_CLOSE_TENANT_PATH,
  ORG_PRIVACY_CONTACT_PATH,
  ORG_PRIVACY_CREATE_PATH,
  ORG_PRIVACY_DEPENDENCIES_PATH,
  ORG_PRIVACY_EVENT_PATH,
  ORG_PRIVACY_EVENTS_PATH,
  ORG_PRIVACY_FIND_PATH,
  ORG_PRIVACY_LIST_PATH,
  ORG_PRIVACY_PROOF_CONSUME_PATH,
  ORG_PRIVACY_PROOF_COUNT_PATH,
  ORG_PRIVACY_PROOF_ISSUE_PATH,
  ORG_PRIVACY_RETIRE_ACCOUNT_PATH,
  ORG_PRIVACY_SUBJECT_PATH,
  ORG_PRIVACY_TRANSITION_PATH,
} from './privacy-requests-contract.js';
import {
  ORG_COMMERCIAL_PLATFORM_OWNER_BOOTSTRAP_PATH,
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
import {
  ORG_PLATFORM_ME_PATH,
  ORG_PLATFORM_TENANTS_PATH,
  ORG_PLATFORM_DASHBOARD_PATH,
  ORG_PLATFORM_TENANT_DETAIL_PATH,
  ORG_PLATFORM_TENANT_AUDIT_PATH,
  ORG_PLATFORM_TENANT_DOMAIN_PATH,
  ORG_PLATFORM_TENANT_OWNER_INVITE_PATH,
  ORG_PLATFORM_TENANTS_BATCH_PATH,
  ORG_PLATFORM_USERS_BATCH_PATH,
  ORG_PLATFORM_OPERATORS_PATH,
  ORG_PLATFORM_PROVISION_PRECHECK_PATH,
  ORG_PLATFORM_INVITE_PRECHECK_PATH,
  ORG_PLATFORM_PERSONAL_REVIEW_EVIDENCE_PATH,
  ORG_PLATFORM_PERSONAL_INVITE_ISSUE_PATH,
} from './platform-console-contract.js';
import { ORG_USERS_VERIFIED_BY_EMAIL_PATH } from './verified-email-contract.js';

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
//                         seats: sign; visibility, teams, me: ats; account holders: platform (legal notice);
//                         tenants/idp-policy: sign ("Signed in with …", D-7(b) S3b)
//   D-7(b) R-4 commands   roles/replace: sign (subscribing-owner activation; per-caller change policy
//                         ORG_ROLES_REPLACE_CALLER_POLICY_V1); sign-custom-roles (reads + create / update /
//                         delete / assign / unassign): sign (the Sign workspace custom-role screens);
//                         tenants/billing-region/lock: sign (the Sign checkout's organization billing profile,
//                         per-caller policy ORG_BILLING_REGION_LOCK_CALLER_POLICY_V1)
//   D-7(b) R-2 sign-in    users by id / email, tenants of a user, mint, host, identity-provider decision,
//                         accepted-membership activation, tenant status transition (per-caller policy
//                         ORG_TENANT_STATUS_TRANSITION_CALLER_POLICY_V1): auth (the compact-token minter's
//                         principal directory and host context); audit-events: auth (session + link
//                         events, allowlist version 2); sign (the Personal risk events, D-7(b) S4b,
//                         allowlist version 3)
//   D-7(b) D-8 / H1       privacy-requests (S3b): create, transition, event, find, list, execution-attempts,
//                         availability, subject, dependencies: sign (Aramo Sign's privacy flows) + platform
//                         (the privacy-team console); assign, events, contact: platform; email-proofs
//                         (count / issue / consume), close-tenant, retire-account: sign (per-caller policy
//                         ORG_PRIVACY_CALLER_POLICY_V1 in org-service)
//   D-7(b) R-6 Sign jobs  tenants under legal hold, (tenant, user) lifecycle at an instant: sign (retention
//                         purge, convenience-data retention, talent-erasure hold check); the legal-hold read
//                         also ats (the ATS talent-erasure preflight hold guard — PO ruling 2026-12-15)
//   D-7(b) S4b part 2     sign-in/link-attach-policy: auth (proven account linking's organization facts);
//                         users/verified-by-email: sign ONLY (PO ruling 2026-12-15, the verified-email lookup
//                         of guest saved marks and signer reuse values)
//   COMMERCE-OWNER-1 S4a  commerce (the Sign billing flows moved from sign-service, R-6): authorization (the
//                         billing routes' JwtAuthGuard), users by id, tenants by id, memberships, tenant roster
//                         (in-app purchase), seats (moved: commerce ONLY), roles/replace (the subscribing-owner
//                         activation; moved from sign, policy ORG_ROLES_REPLACE_CALLER_POLICY_V1.commerce),
//                         tenants/billing-region/lock (moved: commerce ONLY); S4d (D-3): roles/replace also carries
//                         the governed CCP platform role change (governed platform mode, policy
//                         ORG_ROLES_REPLACE_PLATFORM_ROLE_POLICY_V1.commerce)
//   (retired)             tenants/capabilities — COMMERCE-OWNER-1 F-7 moved the Sign API / MCP token plan check
//                         to commerce-service (GET /internal/commerce/tenants/capabilities)
//   D-7(b) S3b commands   platform (the operator console; D-7 (a), no operator exception): the platform-owner
//                         bootstrap (PO ruling H2; the bootstrap CLI signs as platform; the commercial role-change
//                         apply route is retired — COMMERCE-OWNER-1 S4d, D-3),
//                         tenant provision / deactivate / lifecycle / subdomain / owner-invite record, user
//                         create, the audited cross-tenant invite refusal, domain-claim release / promote /
//                         exception grant / revoke; roles/replace gains `platform` (operator invite reconcile)
//   D-7(b) platform console  platform ONLY (the operator console and the CCP commercial reads; cross-tenant by purpose,
//                         typed divergence PU-DV-1): platform/me, tenants list / detail / audit / domain / owner-invite,
//                         dashboard, tenants and users batch, the operator roster, the provisioning and invite pre-checks,
//                         the Personal review evidence and the Personal pilot invite issue (ORG_PLATFORM_CONSOLE_PATHS)
//                         — COMMERCE-OWNER-1 S4c: users batch and the operator roster also take commerce (the CCP
//                         console's services moved there)
export const ORG_S2S_ROUTE_CALLERS: Readonly<Record<string, readonly OrgS2sCaller[]>> = {
  [ORG_MICROSOFT_TOKEN_PATH]: ['sign'],
  [ORG_MICROSOFT_CONNECTION_PATH]: ['sign'],
  [ORG_USER_DISPLAY_NAME_PATH]: ['ats', 'sign'],
  [ORG_TENANT_STATUS_PATH]: ['documents', 'ats'],
  [ORG_AUDIT_EVENTS_PATH]: ['documents', 'ats', 'auth', 'sign'],
  [ORG_TENANT_BRANDING_PATH]: ['ats', 'sign', 'documents'],
  [ATS_AUDIT_FINANCIALS_PATH]: ['org'],
  [ORG_EFFECTIVE_AUTHORIZATION_PATH]: ['ats', 'auth', 'documents', 'platform', 'sign', 'commerce'],
  [ORG_USER_BY_ID_PATH]: ['ats', 'sign', 'commerce'],
  [ORG_USERS_BATCH_PATH]: ['ats', 'sign'],
  [ORG_USER_BY_EMAIL_PATH]: ['sign'],
  [ORG_TENANT_BY_ID_PATH]: ['ats', 'sign', 'commerce'],
  [ORG_TENANT_BY_SLUG_PATH]: ['ats'],
  [ORG_MEMBERSHIP_PATH]: ['ats', 'sign', 'documents', 'commerce'],
  [ORG_TENANT_USERS_PATH]: ['ats', 'sign', 'commerce'],
  [ORG_TENANT_SEATS_PATH]: ['commerce'],
  [ORG_TENANT_IDP_POLICY_PATH]: ['sign'],
  [ORG_VISIBILITY_PATH]: ['ats'],
  [ORG_TEAMS_PATH]: ['ats'],
  [ORG_ME_PATH]: ['ats'],
  [ORG_ACCOUNT_HOLDERS_PATH]: ['platform'],
  [ORG_ROLES_REPLACE_PATH]: ['commerce', 'platform'],
  [ORG_SIGN_CUSTOM_ROLES_PATH]: ['sign'],
  [ORG_SIGN_CUSTOM_ROLE_MEMBERS_PATH]: ['sign'],
  [ORG_SIGN_CUSTOM_ROLE_CREATE_PATH]: ['sign'],
  [ORG_SIGN_CUSTOM_ROLE_UPDATE_PATH]: ['sign'],
  [ORG_SIGN_CUSTOM_ROLE_DELETE_PATH]: ['sign'],
  [ORG_SIGN_CUSTOM_ROLE_ASSIGN_PATH]: ['sign'],
  [ORG_SIGN_CUSTOM_ROLE_UNASSIGN_PATH]: ['sign'],
  [ORG_TENANT_BILLING_REGION_LOCK_PATH]: ['commerce'],
  [ORG_SIGN_IN_USER_BY_ID_PATH]: ['auth'],
  [ORG_SIGN_IN_USER_BY_EMAIL_PATH]: ['auth'],
  [ORG_SIGN_IN_TENANTS_PATH]: ['auth'],
  [ORG_SIGN_IN_MINT_PATH]: ['auth'],
  [ORG_SIGN_IN_HOST_PATH]: ['auth'],
  [ORG_SIGN_IN_IDP_POLICY_PATH]: ['auth'],
  [ORG_SIGN_IN_LINK_ATTACH_POLICY_PATH]: ['auth'],
  [ORG_USERS_VERIFIED_BY_EMAIL_PATH]: ['sign'],
  [ORG_INVITATIONS_ACTIVATE_ACCEPTED_PATH]: ['auth'],
  [ORG_TENANT_STATUS_TRANSITION_PATH]: ['auth'],
  [ORG_PRIVACY_CREATE_PATH]: ['sign', 'platform'],
  [ORG_PRIVACY_TRANSITION_PATH]: ['sign', 'platform'],
  [ORG_PRIVACY_EVENT_PATH]: ['sign', 'platform'],
  [ORG_PRIVACY_ASSIGN_PATH]: ['platform'],
  [ORG_PRIVACY_FIND_PATH]: ['sign', 'platform'],
  [ORG_PRIVACY_LIST_PATH]: ['sign', 'platform'],
  [ORG_PRIVACY_EVENTS_PATH]: ['platform'],
  [ORG_PRIVACY_ATTEMPTS_PATH]: ['sign', 'platform'],
  [ORG_PRIVACY_CONTACT_PATH]: ['platform'],
  [ORG_PRIVACY_AVAILABILITY_PATH]: ['sign', 'platform'],
  [ORG_PRIVACY_PROOF_COUNT_PATH]: ['sign'],
  [ORG_PRIVACY_PROOF_ISSUE_PATH]: ['sign'],
  [ORG_PRIVACY_PROOF_CONSUME_PATH]: ['sign'],
  [ORG_PRIVACY_SUBJECT_PATH]: ['sign', 'platform'],
  [ORG_PRIVACY_DEPENDENCIES_PATH]: ['sign', 'platform'],
  [ORG_PRIVACY_CLOSE_TENANT_PATH]: ['sign'],
  [ORG_PRIVACY_RETIRE_ACCOUNT_PATH]: ['sign'],
  [ORG_TENANT_LEGAL_HOLDS_PATH]: ['sign', 'ats'],
  [ORG_USERS_LIFECYCLE_PATH]: ['sign'],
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
  [ORG_PLATFORM_ME_PATH]: ['platform'],
  [ORG_PLATFORM_TENANTS_PATH]: ['platform'],
  [ORG_PLATFORM_DASHBOARD_PATH]: ['platform'],
  [ORG_PLATFORM_TENANT_DETAIL_PATH]: ['platform'],
  [ORG_PLATFORM_TENANT_AUDIT_PATH]: ['platform'],
  [ORG_PLATFORM_TENANT_DOMAIN_PATH]: ['platform'],
  [ORG_PLATFORM_TENANT_OWNER_INVITE_PATH]: ['platform'],
  [ORG_PLATFORM_TENANTS_BATCH_PATH]: ['platform'],
  // COMMERCE-OWNER-1 S4c (R-7) — the CCP console's services run in commerce-service: user names (decoration, the
  // audit export) and the live operator roster (approval eligibility, the roster read).
  [ORG_PLATFORM_USERS_BATCH_PATH]: ['platform', 'commerce'],
  [ORG_PLATFORM_OPERATORS_PATH]: ['platform', 'commerce'],
  [ORG_PLATFORM_PROVISION_PRECHECK_PATH]: ['platform'],
  [ORG_PLATFORM_INVITE_PRECHECK_PATH]: ['platform'],
  [ORG_PLATFORM_PERSONAL_REVIEW_EVIDENCE_PATH]: ['platform'],
  [ORG_PLATFORM_PERSONAL_INVITE_ISSUE_PATH]: ['platform'],
};

/** The callers a route takes (an unlisted path takes none). */
export function orgS2sRouteCallers(path: string): readonly OrgS2sCaller[] {
  return Object.prototype.hasOwnProperty.call(ORG_S2S_ROUTE_CALLERS, path) ? (ORG_S2S_ROUTE_CALLERS[path] ?? []) : [];
}

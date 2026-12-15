import type { CommercialActor, CommercialCallContext } from './commercial-change-request.service.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 + PO ruling H2 (2026-12-15) — the governed
// CCP role change (ROLE_GRANT / ROLE_REVOKE) is ONE org-service command: the whole apply (request lock and
// integrity, the NC-5 re-check, APPROVED → APPLYING → APPLIED, the UserTenantMembershipRole insert / delete,
// the AuthorizationVersion bump, the D9 attestation, the last-effective-platform_owner trigger, the audit
// event) runs in ONE transaction inside org-service (CommercialChangeRequestService.applyRoleChange there).
// Every other process — platform-admin's approval that completes the chain — reaches it through this port,
// bound to org-service's signed command (@aramo/org-connections OrgPlatformCommandsHttpClient,
// POST /internal/org/commercial/role-change/apply). Unbound: the apply is refused (fail closed), never run
// in-process.

export const COMMERCIAL_ROLE_CHANGE_COMMAND = 'COMMERCIAL_ROLE_CHANGE_COMMAND';

export interface CommercialRoleChangeCommandResult {
  applied: boolean;
  reason: string | null;
  detail: Record<string, unknown>;
}

export interface CommercialRoleChangeCommand {
  apply(input: { actor: CommercialActor; change_request_id: string; ctx: CommercialCallContext; request_id: string }): Promise<CommercialRoleChangeCommandResult>;
}

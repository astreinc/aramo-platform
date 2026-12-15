// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 — the organization audit ledger the
// AUTHZ-D4a writes (identity.user_client_assignment.created / removed, identity.team.client_ownership.added
// / removed) are recorded in. Bound by the app that composes CompanyModule (ats-service: org-service's
// POST /internal/org/audit-events, signed as `ats`, under its versioned per-caller allowlist); libs/company
// writes no identity table. Best-effort by contract (the former IdentityAuditService.writeEvent posture): an
// implementation swallows and logs a failed write, so an audit failure never undoes the committed change.
export const COMPANY_AUDIT_SINK = 'COMPANY_AUDIT_SINK';

export interface CompanyAuditSink {
  writeEvent(params: {
    event_type: string;
    actor_type: 'user' | 'system';
    actor_id: string;
    tenant_id: string;
    subject_id: string;
    payload: Record<string, unknown>;
  }): Promise<void>;
}

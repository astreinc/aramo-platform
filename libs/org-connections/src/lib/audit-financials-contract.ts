// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED M-4 — the ONE internal read the
// organization service makes of ATS data: whether a tenant has the financials audit enabled (the
// Settings S4 precondition for assigning the auditor-with-financials role). ats-service serves it;
// org-service calls it and fails closed. Pact consumer `org-ats-settings` pins this shape.

export const ATS_AUDIT_FINANCIALS_PATH = '/internal/ats/settings/audit-financials';

export interface AtsAuditFinancialsResponseV1 {
  enabled: boolean;
}

export function isAtsAuditFinancialsResponseV1(body: unknown): body is AtsAuditFinancialsResponseV1 {
  return typeof body === 'object' && body !== null && typeof (body as { enabled?: unknown }).enabled === 'boolean';
}

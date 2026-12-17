import { type CommercialAlertStatus, type CommercialAlertThresholds, type CommercialAlertType } from './commercial-alert.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of commercial-alert.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

export const COMMERCIAL_ALERT_SCAN_LOCK = 'ccp-d3:alert-scan';

/** Per-source read cap; a source at the cap is "truncated" and resolves nothing in that scan. */
export const COMMERCIAL_ALERT_SOURCE_CAP = 1000;

export interface CommercialAlertRow {
  id: string;
  alert_type: string;
  family: string;
  subject_kind: string;
  subject_id: string;
  tenant_id: string | null;
  product_key: string | null;
  status: string;
  detail: string;
  evidence: unknown;
  threshold_minutes: number | null;
  detection_count: number;
  first_detected_at: Date;
  last_detected_at: Date;
  resolved_at: Date | null;
  resolution_detail: string | null;
  updated_at: Date;
}

export type CommercialAlertSourceState = 'read' | 'truncated' | 'unavailable';

export interface CommercialAlertScanTally {
  skipped?: 'LOCKED';
  at: Date;
  raised: number;
  refreshed: number;
  resolved: number;
  open: number;
  sources: Record<CommercialAlertType, CommercialAlertSourceState>;
  thresholds: CommercialAlertThresholds;
  raised_alerts: CommercialAlertRow[];
  resolved_alerts: CommercialAlertRow[];
}

export interface CommercialAlertListQuery {
  status?: CommercialAlertStatus;
  alert_type?: string;
  tenant_id?: string;
  limit?: number;
  cursor?: string;
}

export class CommercialAlertQueryError extends Error {
  constructor(
    readonly code: 'INVALID_CURSOR' | 'INVALID_QUERY',
    message: string,
  ) {
    super(message);
    this.name = 'CommercialAlertQueryError';
  }
}

export interface BillingOperationsMetrics {
  as_of: Date;
  commands_by_state: Record<string, number>;
  commands_pending_provider_past_threshold: number;
  webhook_inbox_by_status: Record<string, number>;
  open_reconciliation_flags_by_reason: Record<string, number>;
  open_alerts_by_type: Record<string, number>;
  thresholds: CommercialAlertThresholds;
}

export interface ApprovalOperationsMetrics {
  as_of: Date;
  change_requests_by_state: Record<string, number>;
  pending_approval_nearing_expiry: number;
  pending_approval_past_expiry: number;
  open_alerts_by_type: Record<string, number>;
  thresholds: CommercialAlertThresholds;
}

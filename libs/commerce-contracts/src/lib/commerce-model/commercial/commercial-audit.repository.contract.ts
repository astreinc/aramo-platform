// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of commercial-audit.repository.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

// CCP-A2 — the append-only commercial audit stream, subscription."CommercialAuditEvent".
// The DB rejects UPDATE and DELETE unconditionally (trigger). This repository only
// appends and reads.
//
// Read = live keyset over (created_at DESC, id DESC). created_at is TIMESTAMPTZ(3), so the
// cursor's Date round-trips exactly. The cursor is opaque, versioned and pins a
// fingerprint of the filter set: replaying it under different filters is refused
// (precedent: apps/ats-service skill-review-queue.service.ts).

export const COMMERCIAL_AUDIT_EVENT_TYPE_PATTERN = /^[A-Z][A-Z0-9_]{2,99}$/;

export const COMMERCIAL_AUDIT_SUBJECT_PATTERN = /^[a-z][a-z0-9_]*:.+$/;

export const COMMERCIAL_AUDIT_DEFAULT_LIMIT = 50;

export const COMMERCIAL_AUDIT_MAX_LIMIT = 200;

export interface CommercialAuditEventRow {
  id: string;
  actor_id: string | null;
  actor_type: string;
  actor_role_keys: string[];
  event_type: string;
  is_exception: boolean;
  tenant_id: string | null;
  subject: string;
  change_request_id: string | null;
  policy_version_id: string;
  payload: unknown;
  correlation_id: string;
  created_at: Date;
}

export interface AppendCommercialAuditEventInput {
  actor: { id: string | null; type: 'user' | 'system'; role_keys: readonly string[] };
  event_type: string;
  is_exception?: boolean;
  tenant_id?: string | null;
  subject: string;
  change_request_id?: string | null;
  policy_version_id: string;
  payload?: Record<string, unknown>;
  correlation_id: string;
}

export interface CommercialAuditQuery {
  actor_id?: string;
  event_type?: string;
  tenant_id?: string;
  /** Inclusive lower bound on created_at. */
  from?: Date;
  /** Exclusive upper bound on created_at. */
  to?: Date;
  exception_only?: boolean;
  /** CCP-B5 (handoff §5.7 "Change request" filter). */
  change_request_id?: string;
  /** CCP-B5 (handoff §5.7 "Product" filter): `payload.product_key`. */
  product_key?: string;
  limit?: number;
  cursor?: string;
}

export interface CommercialAuditPage {
  events: CommercialAuditEventRow[];
  next_cursor: string | null;
}

export class CommercialAuditCursorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CommercialAuditCursorError';
  }
}

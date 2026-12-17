import { withholdAuditPayloadAmounts } from '../billing/finance-amount-withholding.js';

import { type CommercialAuditEventRow, type CommercialAuditQuery } from './commercial-audit.repository.contract.js';
import { canonicalJson } from './commercial-policy.js';
// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of commercial-audit-export.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

// CCP-B5 (handoff §5.7; PBD §5.3 B5 row "audit explorer with export"; pre-execution C-5) —
// the READ-ONLY CSV export of the commercial audit stream, "itself an audit event".
//
// The export reads the filtered CommercialAuditEvent rows (the A2 repository, newest first),
// renders them as CSV server-side, and then appends exactly ONE COMMERCIAL_AUDIT_EXPORTED
// event (who, when, which filters, how many rows, the SHA-256 of the file). It writes nothing
// else: no audit row is changed (the A2 trigger forbids it anyway) and no other table is
// touched. The export is bounded (COMMERCIAL_AUDIT_EXPORT_MAX_ROWS); a larger result is
// refused, never truncated silently.
//
// Columns (handoff §5.7): id,time_utc,event,actor,roles,tenant,product,change_request,
// exception,detail. The file is a record, not a rendering: `event` is the event code,
// `roles` the role keys at the time, `detail` the canonical JSON of the event payload. Every
// field is quoted; a field starting with = + - @ (or a tab / carriage return) is prefixed
// with an apostrophe so a spreadsheet never evaluates it (CSV formula injection).

export const COMMERCIAL_AUDIT_EXPORT_MAX_ROWS = 10_000;

export const COMMERCIAL_AUDIT_EXPORT_COLUMNS = ['id', 'time_utc', 'event', 'actor', 'roles', 'tenant', 'product', 'change_request', 'exception', 'detail'] as const;

export class CommercialAuditExportTooLargeError extends Error {
  constructor(readonly max_rows: number) {
    super(`the export would exceed ${max_rows} events; narrow the filters`);
    this.name = 'CommercialAuditExportTooLargeError';
  }
}

export interface CommercialAuditExportResult {
  export_id: string;
  exported_at: Date;
  row_count: number;
  filename: string;
  csv: string;
  csv_sha256: string;
}

/** Pure: one CSV field, always quoted, formula-safe. */
export function csvField(value: string | null | undefined): string {
  let v = value ?? '';
  if (/^[=+\-@\t\r]/.test(v)) v = `'${v}`;
  return `"${v.replace(/"/g, '""')}"`;
}

export interface AuditExportNames {
  /** user id → display name, else email. */
  actors: ReadonlyMap<string, string>;
  /** tenant id → tenant name. */
  tenants: ReadonlyMap<string, string>;
  /** CCP-R3 (CCP-A1 Amendment A1): the exporter holds platform:billing:read AND platform:billing:amount:read. */
  amount_access?: boolean;
}

export type CommercialAuditExportQuery = Omit<CommercialAuditQuery, 'limit' | 'cursor'>;

/** Pure: the CSV document (header + one line per event, CRLF line ends per RFC 4180). */
export function buildAuditCsv(rows: readonly CommercialAuditEventRow[], names: AuditExportNames): string {
  const lines = [COMMERCIAL_AUDIT_EXPORT_COLUMNS.join(',')];
  for (const r of rows) {
    // CCP-R3 (CCP-A1 Amendment A1, FA-1 "invoice exports", FA-5): the `detail` column carries a
    // tenant-specific amount only for a caller holding platform:billing:amount:read too.
    const payload = withholdAuditPayloadAmounts((r.payload ?? {}) as Record<string, unknown>, names.amount_access === true);
    const product = typeof payload['product_key'] === 'string' ? (payload['product_key'] as string) : '';
    const actor = r.actor_id === null ? r.actor_type : (names.actors.get(r.actor_id) ?? r.actor_id);
    const tenant = r.tenant_id === null ? '' : (names.tenants.get(r.tenant_id) ?? r.tenant_id);
    lines.push(
      [
        r.id,
        r.created_at.toISOString(),
        r.event_type,
        actor,
        [...r.actor_role_keys].join(' '),
        tenant,
        product,
        r.change_request_id ?? '',
        r.is_exception ? 'yes' : '',
        canonicalJson(payload),
      ]
        .map(csvField)
        .join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}

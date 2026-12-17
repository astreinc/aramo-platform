// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of legal-change-notice.repository.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

// Privacy Notice 1.1 remediation E-6 — the delivery-evidence store
// (subscription."LegalChangeNoticeRun" and "LegalChangeNoticeDelivery", migration
// 20261030020000_legal_change_notice_delivery). One delivery row per (document, version,
// channel, recipient user), so a re-run never sends twice; the claim is an
// INSERT … ON CONFLICT DO NOTHING, so two concurrent runs never both send to one person.
// Nothing here stores an address or an email body.

export type LegalNoticeChannel = 'EMAIL' | 'IN_SERVICE';

export type LegalNoticeDeliveryStatus = 'PENDING' | 'SENT' | 'FAILED' | 'SUPPRESSED';

export interface LegalNoticeRunCounts {
  eligible_count: number;
  sent_count: number;
  failed_count: number;
  suppressed_count: number;
  already_done_count: number;
  in_doubt_count: number;
}

export interface LegalNoticeIdentity {
  document_key: string;
  version: string;
  // YYYY-MM-DD
  effective_date: string;
}

export interface LegalNoticeTemplateRef {
  template_id: string;
  template_version: string;
  template_sha256: string;
}

/** The outcome of claiming one recipient for an email send. */
export type EmailClaim =
  | { kind: 'CLAIMED'; delivery_id: string; attempt: number }
  | { kind: 'ALREADY_DONE'; status: 'SENT' | 'SUPPRESSED' }
  | { kind: 'IN_DOUBT' };

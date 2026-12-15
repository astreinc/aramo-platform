// D-7(b) (PO ruling 2026-12-15) — account deletion's DELETE of the never-sent legacy archive rows
// (Documents Amendment A4-1, path 2) is authorized in Sign's code, not by the archive's guard reading the
// identity privacy-request ledger. Before the DELETE, sign-service re-reads the request and its subject from
// org-service (privacy-requests find + subject, caller sign) and this ONE rule decides:
//   - the request is an Aramo Sign DELETION request that is EXECUTING;
//   - its subject tenant is the tenant whose rows are deleted;
//   - that tenant is PERSONAL (the subject org-service resolves inside it).
// Anything else, or an unreadable answer, is a refusal (fail closed: the caller throws, the request stays
// EXECUTING and the worker retries). An admission is the only input SignLegacyRenderArchiveRepository
// .eraseUnenveloped accepts; it takes the transaction-scoped advisory lock below in the same transaction as
// the DELETE, and the guard (sign migration 20261215150000_sign_legacy_render_guard_lock) admits a never-sent
// row's DELETE only while that lock is held.
//
// Structural input types: libs/sign does not depend on @aramo/org-connections (no new nx edge); the caller
// passes org-service's OrgPrivacyRequestV1 / OrgPrivacySubjectV1, which satisfy them.

/** The advisory-lock namespace of the account-deletion path (the guard derives the same key). */
export const LEGACY_RENDER_ERASURE_LOCK_PREFIX = 'sign.legacy-render-erasure:';

/** The lock statement the repository runs first in the DELETE's transaction ($1 = the tenant id). */
export const LEGACY_RENDER_ERASURE_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('${LEGACY_RENDER_ERASURE_LOCK_PREFIX}' || $1::text, 0))`;

export interface LegacyRenderErasureRequestFacts {
  id: string;
  product: string;
  request_type: string;
  status: string;
  subject_tenant_id: string | null;
}

export interface LegacyRenderErasureSubjectFacts {
  tenant_id: string;
  tenant_kind: string;
}

export type LegacyRenderErasureRefusal =
  | 'request_not_found'
  | 'not_a_sign_deletion'
  | 'request_not_executing'
  | 'tenant_mismatch'
  | 'subject_not_found'
  | 'tenant_not_personal';

declare const ADMISSION: unique symbol;

/** Proof that the rule admitted the DELETE for this tenant (only decideLegacyRenderErasure makes one). */
export interface LegacyRenderErasureAdmission {
  readonly tenant_id: string;
  readonly request_id: string;
  readonly [ADMISSION]: true;
}

export type LegacyRenderErasureDecision =
  | { admitted: true; admission: LegacyRenderErasureAdmission }
  | { admitted: false; reason: LegacyRenderErasureRefusal };

export function decideLegacyRenderErasure(input: {
  tenant_id: string;
  request: LegacyRenderErasureRequestFacts | null;
  subject: LegacyRenderErasureSubjectFacts | null;
}): LegacyRenderErasureDecision {
  const { tenant_id, request, subject } = input;
  if (request === null) return { admitted: false, reason: 'request_not_found' };
  if (request.product !== 'SIGN' || request.request_type !== 'DELETION') return { admitted: false, reason: 'not_a_sign_deletion' };
  if (request.status !== 'EXECUTING') return { admitted: false, reason: 'request_not_executing' };
  if (request.subject_tenant_id === null || request.subject_tenant_id !== tenant_id) return { admitted: false, reason: 'tenant_mismatch' };
  if (subject === null) return { admitted: false, reason: 'subject_not_found' };
  if (subject.tenant_id !== tenant_id) return { admitted: false, reason: 'tenant_mismatch' };
  if (subject.tenant_kind !== 'PERSONAL') return { admitted: false, reason: 'tenant_not_personal' };
  return { admitted: true, admission: { tenant_id, request_id: request.id } as LegacyRenderErasureAdmission };
}

/** The refusal as the error the caller throws (the request stays EXECUTING; the worker retries). */
export function legacyRenderErasureRefused(reason: LegacyRenderErasureRefusal): Error {
  return Object.assign(new Error(`legacy render erasure refused: ${reason}`), { name: 'LegacyRenderErasureRefused', reason });
}

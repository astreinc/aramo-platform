// Closed subset of the locked 36-code error registry (API Contracts Phase 5).
// Drawn incrementally; adding a new code requires Architect approval per
// doc/02-claude-code-discipline.md Rule 4.
//
// This list MUST stay in sync with the ErrorCode enum in openapi/common.yaml.
// The CI gate `error-codes:check` (currently a placeholder) will enforce
// equality once it is wired in a later PR.
//
// INTERNAL_ERROR is the registry's catch-all for unexpected 5xx server
// failures (Phase 5 "System & Processing" category, aramo-API-contract.md
// line 1372). It is the default code emitted by AramoExceptionFilter for
// 5xx HttpExceptions and for any unhandled Error.
//
// PR-3.2 adds INVALID_SCOPE_COMBINATION (HTTP 422) for consent scope
// dependency violations on /consent/check (PR-4).
//
// PR-8.0a-Reground adds TENANT_SELECTION_REQUIRED (HTTP 409) for /callback
// when a user has >1 active membership (COMPATIBILITY_RESERVED since IC-2 PR-4:
// one User = one tenant, so it is never emitted; the registry is append-only),
// and REFRESH_TOKEN_INVALID (HTTP 401)
// for /refresh failures (cookie missing, token expired/revoked, consumer
// mismatch, reuse detected, rotation race). Total: 9 codes.
//
// M3 PR-8 adds INVALID_REQUEST (HTTP 400) for malformed match-list request
// input (job_id UUID, limit, cursor) and INSUFFICIENT_PERMISSIONS (HTTP
// 403) for per-route consumer_type checks on the recruiter-facing
// match-list endpoint. Both codes are named explicitly in the M3 PR-8
// directive §4.1 (matching the API Contracts error catalogue); Lead
// authority is the §2 Lead engineering basis. Total: 11 codes.
//
// M3 PR-9 adds NOT_FOUND (HTTP 404) for the portal self-profile endpoint
// when the talent has no per-tenant overlay (i.e., they exist as a Talent
// but are not associated with the JWT's tenant). M3 PR-9 directive §4.5
// authorizes the addition (matching the API Contracts error catalogue);
// Lead authority is the directive's §2 Ruling 3 (refusal verification —
// not-found vs. data leakage is the security-posture choice that
// PortalController makes). Total: 12 codes.
//
// M4 PR-2 adds SUBMITTAL_STRETCH_BLOCKED (HTTP 422) for the evidence-
// package builder's Stretch-tier refusal (R9 enforcement at the substrate
// layer per Plan v1.5 §M4 Track A item 4). Per Aramo-M4-PR-2-Directive-
// v1_0-LOCKED.md §4.3 the code registers at builder construction. The
// ErrorCode enum in openapi/common.yaml gets the matching value addition
// for tuple/yaml parity (the closed-list parity test in libs/common/src/
// tests/error-codes.spec.ts enforces this); no UnprocessableEntity
// response component is added at PR-2 — the consuming endpoint PR (F33
// submittal-create) adds that component when the endpoint emits the
// code. Lead authority is the directive's §2 Ruling 4 (Stretch-blocking
// lives in the builder). Total: 13 codes.
//
// M4 PR-3 adds JUSTIFICATION_REQUIRED (HTTP 422) for the future
// submittal-confirm endpoint (F34) enforcement of Worth Considering
// submittals (per Plan v1.5 §M4 Track B item 4 + Exit Criteria: "Worth
// Considering submittal requires justification text + failed criteria
// acknowledgment"). Per Aramo-M4-PR-3-Directive-v1_0-LOCKED.md §4.5 the
// code is pre-registered at PR-3 (the same pattern as
// SUBMITTAL_STRETCH_BLOCKED was pre-registered at PR-2) to avoid
// contention at the consuming PR. PR-3's create endpoint accepts
// `justification` + `failed_criterion_acknowledgments` as optional
// fields and persists them verbatim; it does NOT enforce. F34 enforces:
// missing on Worth Considering returns 422 JUSTIFICATION_REQUIRED. Lead
// authority is the directive's §2 Ruling 5. Total: 14 codes.
//
// M4 PR-4 adds three codes (parity-triple at the consuming PR per
// Aramo-M4-PR-4-Directive-v1_0-LOCKED.md §4.6):
//   - ATTESTATION_MISSING (HTTP 422) — submittal-confirm rejects when any
//     of the three recruiter attestations (talent_evidence_reviewed,
//     constraints_reviewed, submittal_risk_acknowledged) is not literally
//     true. Enforced manually in SubmittalController.confirmSubmittal
//     (step 4 per directive §4.3) rather than via @Equals(true) decorators
//     so the closed-list error vocabulary survives class-validator's
//     own VALIDATION_ERROR path.
//   - EXAMINATION_PINNED_OUTDATED (HTTP 409) — submittal-confirm refuses
//     when (a) the pinned examination row is gone, (b) its lifecycle_state
//     is no longer 'active', or (c) the latest examination for the
//     (tenant, talent, job) triple is a different row id. The recruiter
//     must refresh and re-pin to a current snapshot before confirm.
//   - SUBMITTAL_ALREADY_CONFLICTING wording in earlier drafts is replaced
//     by SUBMITTAL_ALREADY_CONFIRMED (HTTP 409) — submittal-confirm
//     refuses when the row is already in state='submitted'. The
//     column-scoped trigger permits only draft→submitted; confirm-on-
//     submitted is detected before the SQL UPDATE so the trigger is
//     never reached on the second call.
// Total: 17 codes.
//
// M4 PR-5 adds OVERRIDE_INVALID (HTTP 422) for the examination-override
// endpoint per Aramo-M4-PR-5-Directive-v1_0-LOCKED.md §4.7. The endpoint
// accepts override_type / target_field / justification; class-validator
// surfaces shape failures as VALIDATION_ERROR (400). OVERRIDE_INVALID is
// reserved for semantic refusals (e.g. invalid target_field for a given
// override_type) that future PRs may enforce. PR-5 registers the code at
// the consuming PR (the parity-triple precedent from M4 PR-4); no PR-5
// controller path emits it yet — same registration-ahead pattern as
// SUBMITTAL_STRETCH_BLOCKED at PR-2 and JUSTIFICATION_REQUIRED at PR-3.
// Total: 18 codes.
//
// M4 PR-7 adds REVOKE_NOT_ALLOWED (HTTP 422) for the submittal-revoke
// endpoint per Aramo-M4-PR-7-Directive-v1_0-LOCKED.md §4.6. The endpoint
// refuses with REVOKE_NOT_ALLOWED when the target submittal is not in
// state='submitted' — i.e. a draft (never confirmed) or already-revoked
// submittal. The 422 status pair mirrors OVERRIDE_INVALID's
// semantic-refusal posture; class-validator shape failures still surface
// as VALIDATION_ERROR (400). Total: 19 codes.
//
// M5 PR-2 adds SELECTION_EVENT_REF_NOT_FOUND (HTTP 422) for the
// evidence-package builder's cross-schema validator (Aramo-M5-PR-2-
// Directive-v1_0-LOCKED.md §4.8 + Ruling 7). When a BuildPackageInput
// carries selection_event_refs that include a UUID not present in the
// selection.TalentSelectionEvent table (or present but not visible
// in the input tenant per findByTenantAndId tenant-scoped lookup),
// buildPackage refuses with 422. The code is registered TS-first per
// M4 PR-2/3/4/5/7 register-ahead convention; the matching
// openapi/common.yaml ErrorCode enum entry is added in the same PR per
// Directive Amendment v1.1's parity-quad expansion (TS tuple + HTTP
// mapping + parity test + openapi/common.yaml). Total: 20 codes.
//
// M5 PR-3 adds two codes (parity-quad × 2 per Aramo-M5-PR-3-Directive-
// v1_0-LOCKED.md §4.5 + Ruling 8):
//   - SELECTION_REFERENCE_NOT_FOUND (HTTP 422) — SelectionRepository
//     .createSelection refuses when any of the 3 cross-schema validator
//     patterns fails: Pattern C (TalentRepository.findOverlayByTenant
//     returns null), Pattern A (JobDomainRepository.findRequisitionById
//     returns null or row.tenant_id mismatch), Pattern B (Examination
//     .findById returns null or row.tenant_id mismatch when
//     examination_id is provided). Three-pattern design per Amendment
//     v1.1 §2 (substrate-derived: TalentDto is tenant-agnostic so
//     overlay-existence is the tenant-visibility proxy; the other two
//     follow the M5 PR-2 evidence-builder app-layer tenant-check
//     precedent).
//   - SELECTION_STATE_INVALID (HTTP 422) — SelectionRepository
//     .transitionState refuses when canTransition(from, to) returns
//     false. Application-layer guard atop the M5 PR-1 column-scoped DB
//     trigger (defense-in-depth: the trigger would also reject, but the
//     application-layer guard returns a structured error before the SQL
//     UPDATE attempt).
// Total: 22 codes.
//
// M5 PR-6 adds two codes (parity-quad × 2 per Aramo-M5-PR-6-Directive-
// v1_0-LOCKED.md §4.8 + Rulings 1 + 6):
//   - AI_PROVIDER_UNAVAILABLE (HTTP 502) — SelectionController
//     .sendOutreach remaps AiDraftService INTERNAL_ERROR throws whose
//     context.details.kind is 'provider_unavailable' or
//     'provider_internal_error' (per the M5 PR-5 AnthropicProvider
//     error-translation table) to a stable HTTP-bearing code so the
//     recruiter ATS client can distinguish upstream LLM transport
//     failures from generic 5xx INTERNAL_ERROR.
//   - AI_RATE_LIMITED (HTTP 429) — SelectionController.sendOutreach
//     remaps AiDraftService INTERNAL_ERROR throws whose
//     context.details.kind is 'provider_rate_limited' (LLM rate-limit
//     response from the Anthropic adapter). 429 lets the client back
//     off; the underlying generic INTERNAL_ERROR catch-all would have
//     mapped to 500 instead.
// Total: 24 codes.
//
// M5 PR-8b2 adds SUBMITTAL_STATE_INVALID (HTTP 422) for
// SubmittalRepository.{markReady,confirmAts} +
// confirmSubmittal + revokeSubmittal canTransition guard. Application-
// layer guard atop the canonical 5-state DB trigger (defense-in-depth:
// the trigger would also reject, but the application-layer guard
// returns a structured error before the SQL UPDATE attempt). Mirrors
// the M5 PR-3 SELECTION_STATE_INVALID precedent verbatim at the
// submittal-side. Total: 25 codes.
//
// M5 PR-9b adds CONSENT_NOT_GRANTED_AT_SEND (HTTP 403) for
// SelectionController.sendOutreach Step 5.5 runtime consent-at-send
// enforcement (closes Plan v1.5 §M5 Track B item 3 + satisfies M5
// Exit Criteria "No outreach without runtime contacting consent").
// First consent-denial HTTP error code in the registry — the existing
// /v1/consent/check endpoint returns ConsentDecisionDto in a 200 body
// (no thrown denial), so PR-9b introduces the runtime-throw pattern.
// Single code per Ruling 7; the ConsentDecisionDto.reason_code field
// ('stale_consent' | 'scope_dependency_unmet' | 'channel_not_consented'
// | 'consent_state_unknown') is embedded in error.details.consent_decision
// for client-side fine-grained UX without growing the code registry.
// 'error' result-shape goes to INTERNAL_ERROR per Ruling 8 (substrate
// fault vs refusal). Total: 28 codes (PR-A1b added
// TENANT_CAPABILITY_NOT_ENTITLED for the EntitlementGuard refusal;
// PR-A5a adds INVALID_PIPELINE_TRANSITION for the pipeline
// state-machine refusal).
//
// REQUISITION_NO_OPENINGS (HTTP 409) was the pipeline-transition
// over-capacity refusal — RETIRED at T4-B2 §7: pipeline no longer owns
// requisition capacity (capacity is DERIVED from the active
// ContractAssignment population), so a `placed` transition never
// decrements openings and never refuses on over-capacity. The code is
// RESERVED / no longer emitted — kept in the registry for compatibility
// (still mapped by the ats-web pipeline error-message map). See
// doc/governance/history/Aramo-Architecture-Change-History.md.
//
// PR-A5b-2 adds TALENT_LINK_INVALID (HTTP 422) for the TalentRecord ↔
// PersonCluster linker's cross-schema validation refusal
// (distinguished by details.reason):
//   - 'cluster_not_found' — the given cluster_id does not resolve to a
//     PersonCluster in identity_index; the link is rejected.
// 422 (Unprocessable) fits — the request is well-formed (the id is a
// valid UUID), but the referenced data is invalid for domain reasons.
// Mirrors the M5 PR-3 SELECTION_REFERENCE_NOT_FOUND (422) and M4
// PR-4 EXAMINATION_PINNED_OUTDATED precedents for cross-schema
// validator rejections. The linker is ASSOCIATE-ONLY: it sets the
// ATS-side cluster pointer, never resolves or creates identity — this
// code is the refusal point when the caller's chosen id doesn't
// validate. Total: 30 codes.
//
// PR-A6 adds SAVED_LIST_ITEM_TYPE_MISMATCH (HTTP 422) for the saved-list
// homogeneity invariant: a SavedList's `item_type` (fixed at creation)
// constrains every entry's type. An add-entry request whose
// `item_type` differs from the parent list's `item_type` is rejected
// with this code. 422 (Unprocessable) fits — the request is
// well-formed but conflicts with the list's typed-polymorphism
// invariant. The calendar owner-or-admin predicate (the A3 shape)
// reuses NOT_FOUND (the A3 info-leak-closing precedent) rather than
// introducing a dedicated calendar code. Total: 31 codes.
//
// PR-A8-1 adds three codes for the import engine — the audited
// reversible batch + partial-commit model (parity-quad each per the
// M5 PR-2 precedent: TS tuple + HTTP map + openapi/common.yaml +
// parity test):
//   - IMPORT_THRESHOLD_EXCEEDED (HTTP 422) — the runImport batch's
//     failure_count exceeded the configured threshold; the entire
//     batch was rejected and ALL its rows rolled back (status:
//     'rejected'). The recruiter inspects details.failure_count /
//     details.row_count / details.threshold_pct, fixes the source
//     file, and re-imports. 422 (Unprocessable) fits: the request was
//     well-formed but the data quality failed the tenant's quality
//     gate. NOT a server-side fault — the engine's contract is to
//     refuse a too-dirty batch up-front rather than persist garbage.
//   - IMPORT_ALREADY_REVERTED (HTTP 409) — POST /v1/imports/:id/revert
//     refuses when the batch's status is already 'reverted' (or
//     'rejected'; rejected batches never persisted rows so there's
//     nothing to revert). 409 (Conflict) fits the
//     SUBMITTAL_ALREADY_CONFIRMED precedent: well-formed request,
//     conflict with current resource state.
//   - IMPORT_REVERT_WINDOW_EXPIRED (HTTP 409) — POST /v1/imports/:id/
//     revert refuses when the batch's created_at is older than the
//     configured revert window (default 7 days). Reversion is bounded
//     so a long-running import doesn't get yanked out from under
//     downstream consumers (selections, pipeline rows, talent links)
//     that may have accreted on the imported entities. The recruiter
//     who needs a late revert escalates to a manual delete.
// Total: 34 codes.
//
// T2-2a adds CANONICALIZATION_PAYLOAD_NOT_FOUND (HTTP 404) for the
// canonicalize service's RawPayloadReference lookup refusal. Mirrors the
// A3 not-found info-leak-closing precedent: cross-tenant access is
// ABSORBED into not-found (no enumeration of other-tenant payload ids).
// 404 fits the semantic — the payload either does not exist or is not
// visible to the calling tenant, indistinguishably. Total: 35 codes.

export const ERROR_CODES = [
  'AUTH_REQUIRED',
  'INVALID_TOKEN',
  'TENANT_ACCESS_DENIED',
  'VALIDATION_ERROR',
  'IDEMPOTENCY_KEY_CONFLICT',
  'INTERNAL_ERROR',
  'INVALID_SCOPE_COMBINATION',
  'TENANT_SELECTION_REQUIRED',
  'REFRESH_TOKEN_INVALID',
  'INVALID_REQUEST',
  'INSUFFICIENT_PERMISSIONS',
  'NOT_FOUND',
  'SUBMITTAL_STRETCH_BLOCKED',
  'JUSTIFICATION_REQUIRED',
  'ATTESTATION_MISSING',
  'EXAMINATION_PINNED_OUTDATED',
  'SUBMITTAL_ALREADY_CONFIRMED',
  'OVERRIDE_INVALID',  // M4 PR-5 — invalid override payload or non-overridable field
  'REVOKE_NOT_ALLOWED',  // M4 PR-7 / M5 PR-8b2 — submittal in terminal state (confirmed | revoked) cannot be revoked
  // T2-P3B — Selection workflow + Evidence error codes. The Selection-era
  // codes are fully superseded pre-GA: the two dead compat codes are removed
  // and the Evidence event-ref refusal is flipped to SELECTION_EVENT_REF_NOT_FOUND.
  'SELECTION_EVENT_REF_NOT_FOUND',  // Evidence cross-schema validator — selection_event_refs entry not found in tenant
  'SELECTION_REFERENCE_NOT_FOUND',  // createSelection cross-schema validator (Pattern A/B/C)
  'SELECTION_STATE_INVALID',  // transitionState canTransition guard failed
  'AI_PROVIDER_UNAVAILABLE',  // M5 PR-6 — outreach sendOutreach LLM transport / vendor-internal failure
  'AI_RATE_LIMITED',  // M5 PR-6 — outreach sendOutreach LLM rate-limit response
  'SUBMITTAL_STATE_INVALID',  // M5 PR-8b2 — submittal canTransition guard failed (mainline + sibling-revoke)
  'CONSENT_NOT_GRANTED_AT_SEND',  // M5 PR-9b — outreach-send runtime consent-at-send refusal (Plan v1.5 §M5 Track B item 3 closure)
  'TENANT_CAPABILITY_NOT_ENTITLED',  // PR-A1b — EntitlementGuard refusal when the tenant lacks the @RequireCapability the route demands (distinct from scope-axis INSUFFICIENT_PERMISSIONS per Ruling 1)
  'INVALID_PIPELINE_TRANSITION',  // PR-A5a — pipeline state-machine canTransition guard rejected an illegal status change; the load-bearing refusal of A5a (mirrors SUBMITTAL_STATE_INVALID / SELECTION_STATE_INVALID at the ATS-domain layer)
  'REQUISITION_NO_OPENINGS',  // RESERVED, no longer emitted — T4-B2 §7 retired the pipeline-transition over-capacity refusal (pipeline no longer decrements capacity; stored openings_available dropped in §6; over-capacity is now a representable DERIVED state, not a 409). Kept in the registry for compatibility (still referenced by the ats-web pipeline error-message map).
  'TALENT_LINK_INVALID',  // PR-A5b-2 — TalentRecord-to-PersonCluster linker cross-schema validator refusal; details.reason = 'cluster_not_found' (the keystone's ASSOCIATE-NOT-RESOLVE refusal point)
  'SAVED_LIST_ITEM_TYPE_MISMATCH',  // PR-A6 — saved-list add-entry homogeneity-invariant refusal: entry's item_type differs from parent SavedList.item_type (the typed-polymorphism A4-shape integrity check at the list-side)
  'IMPORT_THRESHOLD_EXCEEDED',  // PR-A8-1 — import batch's failure_count exceeded the configured threshold; the entire batch was rejected (no rows persisted) — the recruiter inspects details.{failure_count,row_count,threshold_pct}, fixes, re-imports
  'IMPORT_ALREADY_REVERTED',  // PR-A8-1 — POST /v1/imports/:id/revert refused: batch already in terminal state (reverted | rejected) — re-revert is a no-op rejection (the SUBMITTAL_ALREADY_CONFIRMED 409 precedent)
  'IMPORT_REVERT_WINDOW_EXPIRED',  // PR-A8-1 — POST /v1/imports/:id/revert refused: batch.created_at is older than the configured window (default 7 days) — reversion is bounded so downstream consumers don't get yanked out from under
  'CANONICALIZATION_PAYLOAD_NOT_FOUND',  // T2-2a — canonicalize() RawPayloadReference lookup refusal; cross-tenant ABSORBED into not-found (no enumeration of other-tenant payload ids — A3 info-leak-closing precedent)
  'OBJECT_STORAGE_UPLOAD_FAILED',  // A8-3a — presigned-URL generation OR upstream S3 PUT/GET failure at the ObjectStorageService boundary. HTTP 502 (upstream-dependency error class). Distinct from INTERNAL_ERROR so the recruiter UI can render an actionable "try again" vs. a generic 500.
  'TENANT_ALREADY_EXISTS',  // AUTHZ-2 — provisioning refusal: a Tenant with the requested name already exists (case-insensitive uniqueness over name). HTTP 409. Idempotent re-provision is rejected at the platform-tier boundary (Lead ruling 2 — same-name → 409, not silently aliased).
  'COGNITO_PROVISION_FAILED',  // AUTHZ-2 — Cognito AdminCreateUser upstream failure (Pattern A; the load-bearing external integration). HTTP 502. Distinct from INTERNAL_ERROR so the platform-admin UI can surface "Cognito unavailable, retry" vs. a generic 500. Mirrors OBJECT_STORAGE_UPLOAD_FAILED at the IdP boundary.
  'INVITATION_ALREADY_EXISTS',  // AUTHZ-2 — re-invite refusal for the (email, tenant_id) pair when the User already holds a membership in the tenant with the same role set. HTTP 409. Cognito is NOT re-created. Same-tenant-different-roles reconciles (roles_updated); Cognito-identity drift mirrors. IC-1 PR-1 (Amendment A1 §2): the former new-tenant case (membership_added) is RETIRED — an email owned by another tenant is refused with EMAIL_UNAVAILABLE.
  'MANAGEMENT_CYCLE_REJECTED',  // AUTHZ-D4a — set-management-edge refusal: the proposed (manager_user_id, report_user_id) edge would create a cycle in the management graph (e.g. A manages B; attempting B manages A, or the transitive A→B→C; attempting C→A). The cycle check walks upward from report_user_id; if manager_user_id appears in the ancestor set, the edge is rejected. HTTP 409 (mirrors SUBMITTAL_ALREADY_CONFIRMED / IMPORT_ALREADY_REVERTED for state-conflict refusals).
  'TALENT_RECORD_SUPERSEDED',  // TR-2a-B3a (DDR-3 §3) — outreach-send refusal: the selection's TalentRecord was superseded by a late-merge reconcile (record_status='superseded'); the surviving record speaks for the human, so the husk is non-operational. HTTP 422 (a state-invalid refusal — mirrors SELECTION_STATE_INVALID). Writer-less in B3a; the B3b reconcile writer produces the state.
  'TALENT_RECORD_DUPLICATE',  // B3/B4 — manual-create dedup refusal: an active TalentRecord with the same primary email already exists in the tenant. HTTP 409.
  'RESUME_EXTRACTION_DRAFT_ALREADY_REVIEWED',  // TI-1F-B — confirm/reject of a resume extraction draft that is no longer READY_FOR_REVIEW (already ACCEPTED/REJECTED, or a lost confirm race). HTTP 409.
  'RESUME_SOURCE_UNAUTHORIZED',  // TALENT-INTEL-1 (TI-1B, ruling 15) — resume-extraction source is not authorized for the request; refused BEFORE any object-storage access. HTTP 403. One code, details.reason discriminator: tenant_mismatch | not_aramo_resume_key | not_resume_namespace (CREATE fresh-upload key validation) | attachment_not_found_in_tenant | talent_ownership_mismatch | not_a_resume_attachment (EDIT owned-attachment resolution). A client-supplied raw storage_key is never the authorization anchor.
  'RESUME_DUPLICATE_ARTIFACT',  // Resume Revision Lifecycle §4 — exact-duplicate protection: an upload whose artifact byte SHA-256 already exists on this Talent is refused (never a new revision). HTTP 409. details carry the existing edition so the UI can offer "already on this Talent's profile — Revision N · [View existing]". Deterministic artifact equality only — never filename, never extracted text, never cross-tenant/cross-Talent.
  'INTAKE_DRAFT_SAVED_EDIT_ON_TALENT',  // ATI-SEP-1 D6 — PATCH /v1/talent-intake-drafts/:id refused: the draft's Save already created its TalentRecord (the Save is finishing its follow-ups), so a changed review value could no longer reach the Talent and would be silently lost. HTTP 409. details.talent_record_id lets the FE direct the recruiter to the Talent record. An unchanged autosave is not refused.
  'INTELLIGENCE_UNAVAILABLE',  // ATI-SEP-1 T8 — a gated Talent Intelligence call (portal identifier verification) could not reach TI (timeout / network / 5xx) or TI is not configured. HTTP 503. Never returned by an ATS create / update path (those never call TI).
  'IDENTIFIER_VERIFICATION_REFUSED',  // ATI-SEP-1 T8 — Talent Intelligence refused a portal identifier verification request / confirm. HTTP 422. details.reason = the TI refusal code (INVALID_CODE | VERIFICATION_EXPIRED | VERIFICATION_LOCKED | ALREADY_CONFIRMED | INVALID_REQUEST | …); details.attempts_remaining on INVALID_CODE.

  // TR-6 B2 (DDR D5 + PC Exit Accounting §5.1) — advisory-resolution domain refusal codes.
  // These REPLACE the AramoExceptionFilter status-collapse (409→IDEMPOTENCY_KEY_CONFLICT,
  // 400→VALIDATION_ERROR) on the advisory surface ONLY: the semantically-false generic
  // codes the PC-4b interactions pinned are corrected here (the exit accounting's
  // coordinated-by-design fix). Names derived from the actual refusals in
  // subject-resolution.service. The filter itself is untouched (other domains keep theirs).
  'ADVISORY_NOT_PENDING',  // 409 — approve/dismiss on an advisory not in PENDING_REVIEW (already MERGED/DISMISSED/REVERSED — cannot re-resolve).
  'ADVISORY_NOT_MERGED',  // 409 — reverse on an advisory not in MERGED status (nothing to un-merge).
  'ADVISORY_NO_MERGED_SUBJECT',  // 409 — reverse on a MERGED advisory whose merged_subject_id is absent (defensive; a MERGED advisory always records its pair).
  'MERGE_SUBJECT_NOT_ACTIVE',  // 409 — approve merge whose surviving/merged subject is not ACTIVE (already merged elsewhere; the R5 double-merge guard).
  'CONTRADICTION_OVERRIDE_REQUIRED',  // 400 — approve a has_contradiction advisory without override_acknowledged=true + a justification (R3 / F34 accountability).
  'REVERSAL_JUSTIFICATION_REQUIRED',  // 400 — reverse without a justification (R4 — a merge reversal is high-consequence, never silent).
  // TR-3 B2 (DDR §2.1) — the email-verification REQUEST consent gate. Fires when the
  // contacting/email consent check returns denied OR error/empty-ledger (the ruled
  // divergence from the selection send-gate, which maps empty-ledger to 500): a
  // voluntary enhancement fails CLOSED on unknown consent state. HTTP 403. (The
  // CONFIRM path is oracle-resistant and reuses the generic NOT_FOUND 404 for every
  // invalid/expired/consumed/revoked/rate-limited case — no verification-revealing code.)
  'VERIFICATION_CONSENT_REQUIRED',
  // TR-4 B1 (DDR §2.2) — the canonical claim-shape write gate. Evidence claiming a
  // REGISTERED assertion_type (EMPLOYMENT / SKILL / the IDENTITY contact shapes)
  // whose assertion_payload does not conform to that type's canonical contract is
  // refused at the write path. HTTP 422. Registering a type is the deliberate act
  // that buys comparability; UNregistered types stay @IsObject passthrough (the
  // OPEN-6 admission-open posture — admission open, registration = shape commitment).
  'CLAIM_SHAPE_INVALID',
  // TR-4 B3 (§3.3) — the resolve-contradiction endpoint's operational refusal:
  // resolveContradiction was called on an EvidenceRecord whose current_status is
  // not CONTRADICTED (a resolve is meaningful only against a standing
  // contradiction). HTTP 422.
  'EVIDENCE_NOT_CONTRADICTED',
  // Platform-Console Increment-2 PR-1 — tenant lifecycle mint-gate denials
  // (tenant-consumer session mint only; platform-consumer mints unaffected).
  'TENANT_SUSPENDED',  // 403 — a SUSPENDED tenant (reversible). New sessions refused; existing expire on the 15-min access TTL.
  'TENANT_CLOSED',  // 403 — a CLOSED tenant (terminal; disposition per counsel-gated retention).
  // TR-12 B1 (DDR §4) — the caseworker's dismiss-proposal refusal: dismissProposal
  // was called on a VerificationProposal not in OPEN status (already ACTED or
  // DISMISSED — a terminal proposal cannot be re-dismissed). HTTP 409 (the
  // state-conflict class — mirrors ADVISORY_NOT_PENDING at the proposal surface).
  'PROPOSAL_NOT_OPEN',
  // TR-15 B1 (DDR §2) — the dispute machinery's operational refusals.
  // EVIDENCE_NOT_DISPUTABLE: dispute() on a record that is neither VALID (the
  // only disputable status) nor already DISPUTED (a repeat is a no-op, not a
  // refusal) — e.g. STALE / CONTRADICTED / REVOKED / SUPERSEDED. HTTP 422.
  'EVIDENCE_NOT_DISPUTABLE',
  // EVIDENCE_NOT_DISPUTED: resolveDispute() on a record whose current_status is
  // not DISPUTED (a resolve is meaningful only against a standing dispute —
  // mirrors EVIDENCE_NOT_CONTRADICTED at the DISPUTED axis). HTTP 422.
  'EVIDENCE_NOT_DISPUTED',
  // DISPUTE_OUTCOME_INVALID: resolveDispute() outcome is neither 'upheld' nor
  // 'rejected' (the lenient DTO admits any string; the service is the gate).
  // HTTP 422.
  'DISPUTE_OUTCOME_INVALID',
  // Portal P3a — respond/act on a candidate PortalDispute that is no longer in a
  // non-terminal state (RESOLVED_* / WITHDRAWN); a closed dispute takes no
  // further talent statement. HTTP 422.
  'PORTAL_DISPUTE_NOT_OPEN',
  // Portal P3b — the single reinvestigation extension (+15d) was already taken.
  // HTTP 422.
  'PORTAL_DISPUTE_EXTENSION_USED',
  // ADR-0024 PR-3 — the requisition-lifecycle policy engine refused a governed
  // command (REQUISITION_TALENT · ADD). HTTP 403. The response carries the
  // policy reason_code ONLY; rule_id / policy_version / engine internals are
  // never leaked to the client. Distinct from the scope-axis
  // INSUFFICIENT_PERMISSIONS (authorization) — this is a business-policy
  // refusal that runs AFTER authorization.
  'POLICY_DENIED',
  // Charter §4 Amendment — Activity Redaction. ACTIVITY_NOT_REDACTABLE (HTTP
  // 422): redact refused because the activity is not a note (R3 — system
  // activity records what happened and is never redactable; mirrors
  // SUBMITTAL_STATE_INVALID). ACTIVITY_ALREADY_REDACTED (HTTP 409): the row is
  // already redacted and redaction is single-shot/irreversible (R5; mirrors
  // SUBMITTAL_ALREADY_CONFIRMED / IMPORT_ALREADY_REVERTED).
  'ACTIVITY_NOT_REDACTABLE',
  'ACTIVITY_ALREADY_REDACTED',
  // RN-1 (Requisition Enterprise Notes) — pin refused because the activity is
  // not a note, or a redacted note cannot be pinned (HTTP 422; mirrors
  // ACTIVITY_NOT_REDACTABLE / SUBMITTAL_STATE_INVALID).
  'ACTIVITY_NOT_PINNABLE',
  // DOC-1a (Documents core) — canonical document lifecycle errors. NOT_FOUND
  // variants are tenant-scoped (a cross-tenant id is NOT FOUND, never 403);
  // ILLEGAL_TRANSITION is a document state-machine refusal (409).
  'DOCUMENT_NOT_FOUND',
  'DOCUMENT_TYPE_NOT_FOUND',
  'DOCUMENT_ILLEGAL_TRANSITION',
  // DOC-2 (Templates + Requirements + Rendering) — template/requirement/render
  // errors. TEMPLATE_IMMUTABLE + *_NOT_ACTIVE are state refusals (409); render
  // + upload-safety failures are unprocessable (422). Same order as common.yaml.
  'TEMPLATE_NOT_FOUND',
  'TEMPLATE_VERSION_NOT_FOUND',
  'TEMPLATE_VERSION_NOT_ACTIVE',
  'TEMPLATE_IMMUTABLE',
  // DOC-TEMPLATE-ADMIN-RTR-1 (§44) — tenant template administration refusals.
  // ALREADY_EXISTS + PREVIEW_REQUIRED are state refusals (409); an unsupported
  // binding in draft content is unprocessable (422).
  'TEMPLATE_DRAFT_ALREADY_EXISTS',
  'TEMPLATE_PREVIEW_REQUIRED',
  'TEMPLATE_BINDING_UNSUPPORTED',
  // DOC-TEMPLATE-LIB-1 T-6 (§9; ADR-0034 D10) — the Aramo default for this document type
  // has been withdrawn (effective date passed) and the tenant has no approved template of
  // its own to fall back to: the tenant admin/owner must choose a template (409). Never a
  // silent wording swap.
  'TEMPLATE_SELECTION_REQUIRED',
  // DOC-TEMPLATE-LIB-1 T-6 (§9) — an Aramo default lifecycle write refused by state
  // (withdraw an unpublished/already-withdrawn default, cancel a withdrawal that is not
  // pending or already effective, publish/cancel while another live default exists for
  // the type). details.reason names the case (409).
  'TEMPLATE_PLATFORM_DEFAULT_CONFLICT',
  // TEMPLATE-PRODUCT-1 §2.6 — publishing an Aramo default that has no product tag (422).
  'TEMPLATE_PRODUCT_REQUIRED',
  // TEMPLATE-PRODUCT-1 §3.2 — deleting an Aramo default that was published or is still referenced (409, details.reasons).
  'TEMPLATE_IN_USE',
  // TEMPLATE-PRODUCT-1 §4.3 — a Platform Admin document type write refused by state (409, details.reason).
  'DOCUMENT_TYPE_CONFLICT',
  'DOCUMENT_REQUIREMENT_NOT_FOUND',
  'DOCUMENT_REQUIREMENT_ALREADY_SATISFIED',
  'DOCUMENT_RENDER_FAILED',
  'DOCUMENT_UPLOAD_UNSAFE',
  // DOC-3 (Native E-Sign Service Core) — envelope/signer/session lifecycle
  // errors. NOT_FOUND variants are tenant-scoped (404); illegal transitions +
  // incomplete/already-terminal are 409; capability-session failures are 401.
  'ENVELOPE_NOT_FOUND',
  'ENVELOPE_ILLEGAL_TRANSITION',
  'ENVELOPE_ALREADY_EXECUTED',
  // Retention and Purge directive (ebd41d99) — a purged envelope's documents are gone (410).
  'ENVELOPE_PURGED',
  'ESIGN_NOT_SUBSCRIBED',
  'ESIGN_ALLOWANCE_EXHAUSTED',
  'ESIGN_SEND_UNAVAILABLE',
  'ESIGN_BILLING_UNAVAILABLE',
  'ESIGN_BILLING_CONFLICT',
  'ESIGN_STORAGE_QUOTA_EXCEEDED',
  // Sign Unified Product S-1 — removing/demoting the organization's last Sign Owner (409).
  'ESIGN_LAST_OWNER',
  // ROLES-1 PR-1 (§4.1) — the write would leave an ACTIVE/PROVISIONED tenant with no active tenant_owner (409; DB-enforced).
  'TENANT_LAST_OWNER',
  // Sign Unified Product S-4 — an action on a revoked Sign installation (409).
  'ESIGN_INSTALLATION_REVOKED',
  // Sign Unified Product S-5 — webhook subscriptions need the service secret key (503).
  'ESIGN_WEBHOOKS_UNAVAILABLE',
  // Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-5 — per-installation / per-client limits.
  'ESIGN_RATE_LIMITED',
  // DOC-TEMPLATE-LIB-1 T-5 — the plan capability is not launched (libs/subscription feature availability) (403).
  'ESIGN_FEATURE_NOT_AVAILABLE',
  // Sign Feature-Parity §1.21 — a custom Sign role write that conflicts with the organization's
  // state: details.reason = name_taken | custom_role_in_use | custom_role_limit. HTTP 409.
  'SIGN_CUSTOM_ROLE_CONFLICT',
  // Aramo Sign 1.14 — the payment provider (Stripe Connect) could not be reached (503).
  'ESIGN_PAYMENTS_UNAVAILABLE',
  'SIGNER_NOT_FOUND',
  // Multi-Signer Amendment §4 — a SEQUENTIAL signer acting before every earlier signer has signed.
  'SIGNER_NOT_YET_ELIGIBLE',
  'SIGNING_SESSION_INVALID',
  'SIGNING_SESSION_EXPIRED',
  'DISCLOSURE_NOT_ACCEPTED',
  'SIGNATURE_FIELD_INCOMPLETE',
  // COMM-RECRUITER-W1 (W1-C) — RTR same-envelope reminder lookup/guard.
  // NOT_FOUND_FOR_DOCUMENT (404): no non-terminal envelope for the exact
  // (tenant, document_ref, document_revision_ref). AMBIGUOUS (409): >1 such
  // envelope (integrity ambiguity — fail closed, never pick latest).
  // REMINDER_NOT_ALLOWED (409): envelope not SENT/IN_PROGRESS or no incomplete signer.
  'ESIGN_ENVELOPE_NOT_FOUND_FOR_DOCUMENT',
  'ESIGN_ENVELOPE_AMBIGUOUS',
  'ESIGN_REMINDER_NOT_ALLOWED',
  // DOC-4 (R-4-7) — executed-artifact write-back integrity failure: the executed
  // or certificate bytes do not match the asserted sha256 (never stored).
  'DOCUMENT_EXECUTED_HASH_MISMATCH',
  // Track 1 T1-b (ruling R2) — optimistic-concurrency stale-write refusal on
  // requisition.Requisition. The PATCH (or any versioned update) supplied an
  // expected `version` that no longer matches the stored row: someone else
  // changed it since the caller read it. HTTP 409. A DISTINCT registered code,
  // never a generic 409 and never silent last-write-wins — the caller must be
  // able to tell "someone else changed this" from "your request was malformed"
  // (VALIDATION_ERROR) or "not found" (NOT_FOUND). Mirrors the state-conflict
  // 409 family (SUBMITTAL_ALREADY_CONFIRMED / IMPORT_ALREADY_REVERTED). ADDITIVE
  // this PR: fires ONLY when a caller opts in by supplying a version.
  'REQUISITION_VERSION_CONFLICT',
  // Track 1 T1-e (§2.3 / ruling R9) — a status-changing PATCH targeting a
  // subsystem-GATED RecruitingStatus (draft | pending_approval | archived) is
  // refused SERVER-SIDE, not by hiding the option in the UI. HTTP 422: the
  // request is well-formed but the target status's subsystem does not exist
  // yet. A DISTINCT registered code, never a generic 400 (VALIDATION_ERROR):
  // the recruiter must be able to learn the status EXISTS in the value space
  // but is not reachable today — details.status names the refused value.
  // Distinct also from POLICY_DENIED (a governed-transition refusal that runs
  // the policy engine); the gated set is unreachable by construction, so no
  // package rule expresses reaching it.
  'REQUISITION_STATUS_GATED',
  // Track 3 / E7 (ADR-0027) — ClientTalentRestriction refusals. R10-narrow,
  // client-scoped, never portable.
  // RESTRICTION_INVALID (422): a single refusal covering ALL
  // creation-validation cases (missing/invalid external asserter — R1's
  // asserted_by_type/source_system/source_reference; an ungoverned
  // source_reference / close_source_reference — free text rejected; an
  // unregistered restriction_type — the R10 closed-registry tripwire; and an
  // inconsistent effective window — scheduled_end_at not after effective_from
  // at create, or at close effective_to before effective_from / after a
  // scheduled end / closing an already naturally-expired restriction).
  // details.reason names the specific case. Per-field codes were REJECTED:
  // four parity surfaces each for no caller gain (PO ruling).
  'RESTRICTION_INVALID',
  // RESTRICTION_ALREADY_CLOSED (409): a close was attempted on a restriction
  // whose effective_to is already set. Closure provenance is written ONCE and
  // is immutable (E7 R4/R4b); a second close (or a trigger-rejected non-close
  // mutation) is a CONFLICT — distinct 409 caller semantics from the 422
  // validation refusal, never a silent last-write-wins.
  'RESTRICTION_ALREADY_CLOSED',
  // Track 3 / E1-a (PlacementProcess spine) — two distinct lifecycle refusals,
  // kept as TWO codes (not one + details.reason) because they differ on BOTH
  // axes the split-rule tests: HTTP status AND caller remedy — the same reason
  // RESTRICTION_INVALID (422) and RESTRICTION_ALREADY_CLOSED (409) stayed two.
  // PLACEMENT_STATE_INVALID (422): an illegal PlacementProcess state transition
  // — the from-state has no such outgoing edge (e.g. the prohibited
  // PRE_START → STARTED shortcut), or a non-state column mutation. Caller
  // remedy: correct the requested transition. Mirrors SUBMITTAL_STATE_INVALID /
  // SELECTION_STATE_INVALID (422). details.reason carries from_state/to_state.
  'PLACEMENT_STATE_INVALID',
  // PLACEMENT_ALREADY_LIVE (409): a second PlacementProcess was attempted for a
  // (tenant_id, submittal_id) that already has a LIVE attempt (any non-terminal
  // state, STARTED included as ENGAGED). A CONFLICT, not a validation error —
  // submittal_id is deliberately non-unique, so this is enforced by the BEFORE
  // INSERT guard, not a uniqueness constraint.
  'PLACEMENT_ALREADY_LIVE',
  // Track 3 / E2 (Pre-Start Requirement) — TWO codes, split on the E7 rule:
  // one validation code + one distinct fail-closed conflict a caller branches on.
  // PRE_START_REQUIREMENT_INVALID (422): every domain validation refusal on a
  // requirement or a definition set. details.reason discriminates:
  // requirement_type_invalid | status_move_invalid | waiver_justification_required
  // | definition_entry_invalid | definition_set_not_draft. Generic shape/missing-
  // field failures stay class-validator 400 VALIDATION_ERROR (the examination split).
  'PRE_START_REQUIREMENT_INVALID',
  // PRE_START_NOT_READY (409): the fail-closed PRE_START → READY_TO_START refusal
  // — a different OUTCOME, not a bad request. details.reason discriminates:
  // materialization_absent (no snapshot yet — subsumes missing definition set) |
  // blocking_unresolved (a blocking requirement is pending/failed). The one code
  // a caller must be able to branch on to decide whether to wait or act.
  'PRE_START_NOT_READY',
  // Lane 5 / L5-P2 — PRE_START_REQUIREMENT_CONFLICT (409): a governed requirement
  // status move (SATISFIED | FAILED | CANCELED | REOPENED | WAIVED, or IN_PROGRESS)
  // lost the state-guarded CAS — the instance moved out of the expected `from` status
  // under a concurrent writer between load and commit. A DISTINCT registered conflict,
  // never a silent last-write-wins (which would append two contradictory audit rows);
  // the caller re-reads and retries. Mirrors REQUISITION_VERSION_CONFLICT.
  'PRE_START_REQUIREMENT_CONFLICT',
  // Track 3 / E3 (Placement Fallthrough Reason Registry) — ONE reason-validation
  // refusal covering every governed terminal/fallthrough reason-evidence case,
  // discriminated by details.reason (the E7 RESTRICTION_INVALID precedent — per-
  // field codes were REJECTED for no caller gain). HTTP 422: the request is well-
  // formed but the reason evidence is invalid for the requested transition.
  // details.reason ∈ {
  //   reason_required           — a governed terminal target with no reason code;
  //   reason_unknown            — a code not in the canonical registry (a label is
  //                               never accepted as a code);
  //   reason_retired            — a code whose registry status is not active;
  //   reason_wrong_target       — a known code not allowed for this target state;
  //   detail_required           — REQUIRED-detail reason with absent/whitespace text;
  //   detail_prohibited         — PROHIBITED-detail reason supplied with detail text;
  //   detail_too_long           — normalised detail exceeds the registry maximum;
  //   reason_on_non_governed_target — reason input supplied for a non-governed edge.
  // }
  // Reason CODE is mandatory for every governed transition; reason DETAIL is
  // governed by that code's detail policy. Authorization (placement:terminate) is
  // enforced BEFORE this at the controller, so a recruiter lacking terminate is
  // refused 403 regardless of a valid reason.
  'PLACEMENT_REASON_INVALID',
  // Track 3 / E4 (Replacement Authorization) — ONE replacement-linkage refusal,
  // discriminated by details.reason (the E7 RESTRICTION_INVALID / E3 precedent —
  // per-field codes rejected). HTTP 422: the request is well-formed but the named
  // predecessor is not a valid one to replace. details.reason ∈ {
  //   predecessor_not_found     — no predecessor in this tenant+requisition with
  //                               that id (cross-tenant and cross-requisition both
  //                               fold here — least-visibility);
  //   predecessor_not_terminal  — the predecessor exists but is not in a pre-start
  //                               TERMINAL state (DUPLICATE_GUARD_INACTIVE).
  // }
  // Authorization (placement:create AND placement:replace, a conjunction) is
  // enforced BEFORE this at the controller, so a caller lacking placement:replace
  // is refused 403 regardless of predecessor validity.
  'PLACEMENT_REPLACEMENT_INVALID',
  // Track 4 / T4-A1 — a transition to STARTED refused because the caller supplied
  // no assignment org context (company_id). The STARTED edge materialises the
  // authoritative ContractAssignment, whose FORWARD provenance requires a company
  // snapshot (a DB CHECK). HTTP 422: the request is well-formed but cannot start
  // without the org snapshot. The snapshot is caller-supplied (§4 — placement
  // performs no cross-schema requisition read), so this is a boundary validation,
  // surfaced cleanly rather than as a raw check_violation rollback.
  'PLACEMENT_START_CONTEXT_REQUIRED',
  // Track 5 / T5-P1 — a FORWARD transition to STARTED was refused because the
  // required actual commercial terms (commercial_terms: pay/bill/currency/period)
  // were absent. HTTP 422: a started assignment must never exist without its
  // initial Assignment Rate Version (Amendment A1). Atomic refusal — ZERO
  // mutation. Mirrors PLACEMENT_START_CONTEXT_REQUIRED at the commercial layer.
  'PLACEMENT_START_COMMERCIAL_TERMS_REQUIRED',
  'PIPELINE_EPISODE_ALREADY_LIVE',  // Track 3 E6 — pipeline create refused: a LIVE episode already exists for (tenant, talent_record_id, requisition_id). Q-2 one-live invariant. HTTP 409. This is BOTH the deterministic application-guard refusal (the controller path returns it to the caller) AND the exact-name translation of a race-floor `Pipeline_live_episode_key` partial-index violation (§4.1 — never a generic P2002/23505 catch). The sourcing path catches THIS SAME code and returns an idempotent no-op. Mirrors PLACEMENT_ALREADY_LIVE at the pipeline-episode layer.
  'PIPELINE_RECONCILE_LIVE_CONFLICT',  // Track 3 E6 (A4, §5.2) — record reconciliation refused PRE-FLIGHT: the surviving and merged talent records BOTH hold a LIVE pipeline episode for the same requisition, so repointing would put two live episodes on one triple (Q-2 violation). HTTP 409. The refusal is ATOMIC — it runs before any sweep step, so NO domain and NO record is mutated; details.requisition_ids enumerates the conflicting requisitions for explicit human resolution. Distinct from PIPELINE_EPISODE_ALREADY_LIVE (a single-write refusal) — this is a merge-time refusal.
  'REQUISITION_EXTERNAL_IDENTITY_CONFLICT',  // Track 8 T8-P1 — a requisition write refused: another requisition already holds this external identity (tenant_id, source_system, external_req_id). HTTP 409. The canonical external identity is unique per tenant when BOTH provenance fields are present. This is the exact-name translation of a `Requisition_external_identity_key` partial-unique-index violation (T8-P1 migration) — NEVER a generic P2002/23505 catch. It is the T8-P1 REJECT contract; idempotent re-import resolution is a T8-P2 ingestion-engine concern, not this code. Mirrors PIPELINE_EPISODE_ALREADY_LIVE at the requisition-identity layer.
  'ASSIGNMENT_COMMERCIAL_REVISION_CONFLICT',  // Track 6 T6-B2 — a post-start commercial revision refused: the requested effective instant collides with an existing AssignmentRateVersion window for (tenant_id, contract_assignment_id). HTTP 409. ONE code for both DB arbitrations, distinguished by details.reason: `window_overlap` (btree_gist `AssignmentRateVersion_no_window_overlap_excl` 23P01) or `duplicate_effective_from` (`AssignmentRateVersion_tenant_assignment_effective_key` 23505 — fires even against a CANCELLED row, since the unique key is non-partial). Exact-name translation of the constraint violation — NEVER a generic P2002/23505/23P01 catch. Mirrors PIPELINE_EPISODE_ALREADY_LIVE / REQUISITION_EXTERNAL_IDENTITY_CONFLICT at the commercial-window layer.
  'ASSIGNMENT_EXTENSION_NOT_FORWARD',  // Slice #3 (Assignment-Extension, R-EXTEND-TXN) — an extend refused because new_expected_end_at is not strictly forward: not in the future, or not after the current expected end (or the actual start when none is set). HTTP 422. A business-rule refusal (never a DB-constraint translation) — details.reason: `not_future` or `not_forward`. An extension only ever moves the planned end forward; a backward/equal/past target is a correction (a future distinct operation), not an extension.
  // Track 7 / T7-P1 — the PermanentPlacement guarantee family. Six P1 codes,
  // appended (order preserved — the ordered-parity surfaces read positionally).
  // Falloff/remedy errors are T7-P2 and are deliberately NOT added here.
  // PERMANENT_PLACEMENT_NOT_FOUND (404): a guarantee read/transition addressed a
  // placement with no PermanentPlacement in this tenant. Mirrors NOT_FOUND at the
  // permanent-aggregate layer (a coherent absence on a read returns { permanent: null }
  // instead; this is the mutation-path not-found).
  'PERMANENT_PLACEMENT_NOT_FOUND',
  // PERMANENT_PLACEMENT_STATE_INVALID (422): an illegal guarantee-lifecycle
  // transition — the from-state has no such outgoing edge in the typed registry
  // (P1: only GUARANTEE_ACTIVE -> GUARANTEE_SATISFIED). Mirrors PLACEMENT_STATE_INVALID.
  'PERMANENT_PLACEMENT_STATE_INVALID',
  // PERMANENT_PLACEMENT_GUARANTEE_WINDOW_INVALID (422): the guarantee window is
  // invalid or its precondition is unmet. details.reason ∈ { start_date_invalid |
  // duration_not_positive_integer | end_not_after_start | guarantee_window_not_elapsed }.
  // The first three are activation-time (STARTED); the last is a premature satisfy
  // (satisfaction is allowed only on/after the guarantee end date, §5/§127).
  'PERMANENT_PLACEMENT_GUARANTEE_WINDOW_INVALID',
  // PERMANENT_PLACEMENT_TERMS_REQUIRED (422): a PERMANENT start with absent or
  // ambiguous governed guarantee terms. details.reason ∈ { guarantee_terms_required |
  // terms_source_required | remedy_policy_invalid }. Mirrors
  // PLACEMENT_START_COMMERCIAL_TERMS_REQUIRED at the guarantee layer (a permanent
  // placement must never activate without a determinate guarantee snapshot).
  'PERMANENT_PLACEMENT_TERMS_REQUIRED',
  // PERMANENT_PLACEMENT_EXPOSURE_INVALID (422): the governed guarantee exposure is
  // invalid. details.reason ∈ { exposure_amount_invalid | exposure_currency_invalid }.
  // Exposure is a governed INPUT on the direct-permanent path (no rate version is
  // minted — §3.2), so it is validated at the guarantee write boundary, not derived.
  'PERMANENT_PLACEMENT_EXPOSURE_INVALID',
  // PERMANENT_PLACEMENT_ALREADY_EXISTS (409): a PermanentPlacement already exists
  // for this originating PlacementProcess (the (tenant_id, placement_process_id)
  // unique key — the idempotency + branch-exclusivity floor). Exact-name translation
  // of a `PermanentPlacement_tenant_process_key` violation — NEVER a generic P2002
  // catch. The normal replay of a start is already refused earlier as an illegal
  // PlacementProcess edge; this is the race-floor conflict. Mirrors PLACEMENT_ALREADY_LIVE.
  'PERMANENT_PLACEMENT_ALREADY_EXISTS',
  // Track 7 / T7-P2 — the falloff + remedy family (appended in order — the ordered-parity
  // surfaces read positionally). Reuses P1 NOT_FOUND (404) + STATE_INVALID (422).
  // PERMANENT_PLACEMENT_FALLOFF_WINDOW_INVALID (422): the falloff effective date is not a
  // valid calendar date in the half-open guarantee window [start, end). details.reason ∈
  // { effective_date_invalid | effective_date_before_start | effective_date_on_or_after_end }.
  'PERMANENT_PLACEMENT_FALLOFF_WINDOW_INVALID',
  // PERMANENT_PLACEMENT_FALLOFF_REASON_INVALID (422): the falloff reason is not one of the
  // seven governed permanent-falloff codes (closed T7 registry, exact-match, no OTHER).
  'PERMANENT_PLACEMENT_FALLOFF_REASON_INVALID',
  // PERMANENT_PLACEMENT_REMEDY_INVALID (422): the remedy policy is unprovable from the
  // snapshot OR the remedy completion evidence is invalid. details.reason discriminates
  // (remedy_policy_invalid | replacement_placement_process_id_required | replacement_not_found
  // | replacement_wrong_requisition | replacement_not_permanent | replacement_not_started
  // | external_reference_required | ...). The E7/E3 one-code + details.reason precedent.
  'PERMANENT_PLACEMENT_REMEDY_INVALID',
  // PERMANENT_PLACEMENT_REMEDY_ALREADY_COMPLETED (409): a completion was attempted on a
  // remedy already resolved (completion facts are write-once). Mirrors PERMANENT_PLACEMENT_ALREADY_EXISTS.
  'PERMANENT_PLACEMENT_REMEDY_ALREADY_COMPLETED',
  // CONNECTOR_CONFIGURATION_INVALID (409): a connector connection management op
  // conflicts with the connection's current state — e.g. enabling a connection
  // with no configured credential, or an illegal lifecycle transition. T8-CONNECTOR-A;
  // narrowly scoped, deterministic, non-secret (directive §18).
  'CONNECTOR_CONFIGURATION_INVALID',
  // Track 7 / T7-P3 — the reusable guarantee-term-versioning family (appended in order — the
  // ordered-parity surfaces read positionally). Reuses P1 GUARANTEE_WINDOW_INVALID (422, bad
  // duration/policy) + EXPOSURE_INVALID (422, bad exposure/currency).
  // PERMANENT_PLACEMENT_TERMS_NOT_FOUND (404): no guarantee-term version is effective for the
  // requisition at the given as_of date, or there is no open version to revise.
  'PERMANENT_PLACEMENT_TERMS_NOT_FOUND',
  // PERMANENT_PLACEMENT_TERMS_WINDOW_INVALID (422): the effective window is invalid — bad
  // effective_from, a backdated revision, or a revision not after the current version's start.
  'PERMANENT_PLACEMENT_TERMS_WINDOW_INVALID',
  // PERMANENT_PLACEMENT_TERMS_OVERLAP (409): the effective window overlaps an existing version
  // for the (tenant, requisition) — the DB daterange EXCLUDE / effective_from unique floor.
  'PERMANENT_PLACEMENT_TERMS_OVERLAP',
  // PERMANENT_PLACEMENT_TERMS_AMBIGUOUS (500): more than one version resolves as effective for
  // the same as_of date — impossible under the EXCLUDE, so a fail-closed internal invariant.
  'PERMANENT_PLACEMENT_TERMS_AMBIGUOUS',
  // PERMANENT_PLACEMENT_TERMS_IMMUTABLE (409): a forbidden historical mutation of an
  // append-only guarantee-term version (only a governed effective_to first-close is allowed).
  'PERMANENT_PLACEMENT_TERMS_IMMUTABLE',
  // Lane L8-B1 — SubmittalEligibility gate refusals (all HTTP 409). The client
  // submittal window is a business-state gate, not a validation error.
  // SUBMITTALS_CLOSED (409): the submittal window is CLOSED/PAUSED (manual override, or a client/VMS close).
  'SUBMITTALS_CLOSED',
  // SUBMITTAL_WINDOW_PASSED (409): the submittal_deadline has passed.
  'SUBMITTAL_WINDOW_PASSED',
  // SUBMITTAL_LIMIT_REACHED (409): the supplier submittal slot limit is exhausted.
  'SUBMITTAL_LIMIT_REACHED',
  // TALENT_RESTRICTED_AT_CLIENT (409): an active ClientTalentRestriction bars this Talent at this client.
  'TALENT_RESTRICTED_AT_CLIENT',
  // COMM-C3 — engagement gate at client-submittal (all 409, R15). MISSING: no
  // effective published engagement policy resolves (fail-closed). INCOMPLETE: a
  // required engagement requirement is not satisfied. EVIDENCE_UNAVAILABLE: a
  // required channel's evidence read failed / cannot produce a trustworthy result
  // (distinct from "no evidence", R9).
  'CLIENT_SUBMITTAL_ENGAGEMENT_POLICY_MISSING',
  'CLIENT_SUBMITTAL_ENGAGEMENT_INCOMPLETE',
  'CLIENT_SUBMITTAL_ENGAGEMENT_EVIDENCE_UNAVAILABLE',
  // CSP PR-2 — CLIENT_SUBMITTAL_POLICY_INVALID (422): a domain-validation refusal on a
  // client-submittal-policy definition (malformed, checksum mismatch fail-closed, or a
  // FLOOR requirement weakened by a more-specific scope during resolution/publish).
  'CLIENT_SUBMITTAL_POLICY_INVALID',
  // DOC-5 (R-5-10, 409): the document-readiness gate found no EXECUTED
  // RIGHT_TO_REPRESENT jointly associated to this exact Talent + Requisition.
  'SUBMITTAL_RTR_NOT_EXECUTED',
  // DOC-TEMPLATE-ADMIN-RTR-1 (§29-32, 422): the Pipeline `qualified` transition was
  // refused because the client policy requires an RTR for this requisition and no
  // EXECUTED RIGHT_TO_REPRESENT exists for the exact (talent, requisition). Composed
  // at apps/ats-service (ADR-0029 wall) via DocumentReadinessGate; reuses the same
  // same-document predicate as SUBMITTAL_RTR_NOT_EXECUTED but gates the recruiting
  // `qualified` milestone (not the ATS submit). `qualifying` entry is NEVER gated.
  'PIPELINE_QUALIFY_REQUIRES_RTR',
  // COMM-C3 — engagement-policy publish/admin refusals (422). SCHEMA_INVALID:
  // typed/structural validation failed. NOT_ACTIVATABLE: a required channel has no
  // evidence producer yet (e.g. email today), so the policy cannot be activated (R7).
  'ENGAGEMENT_POLICY_SCHEMA_INVALID',
  'ENGAGEMENT_POLICY_NOT_ACTIVATABLE',
  // COMM-C2B — Microsoft delegated execution refusals (all 409). REAUTHORIZATION_
  // REQUIRED: the recruiter's Microsoft identity is unbound/revoked/expired and
  // must be (re)authorized. EMAIL_CONSENT_DENIED: contacting-consent blocks the
  // email. PROVIDER_NOT_CONFIGURED: the tenant has no usable Microsoft connection.
  'MICROSOFT_REAUTHORIZATION_REQUIRED',
  'COMMUNICATION_EMAIL_CONSENT_DENIED',
  'MICROSOFT_PROVIDER_NOT_CONFIGURED',
  // L8-B1 Amendment A1 — Submittal↔Pipeline authority-chain refusals (HTTP 409).
  // PIPELINE_SUBMIT_REQUIRES_SUBMITTAL (409): DEPRECATED/RESERVED — the Pipeline `submitted`
  // mirror was retired (L2-E) and the status value removed from the enum entirely
  // (Legacy-Pipeline-Canonicalization); no throw-site remains. Kept because the error-code
  // registry is APPEND-ONLY (see RESERVED_CODES in ci/scripts/verify-dead-error-codes.ts).
  'PIPELINE_SUBMIT_REQUIRES_SUBMITTAL',
  // SUBMITTAL_PIPELINE_LINK_INVALID (409): the submittal has no valid linked LIVE pipeline
  // episode to mirror (pipeline_id null, or the linked episode is not live / cannot transition).
  'SUBMITTAL_PIPELINE_LINK_INVALID',
  // SUBMITTAL_NO_LIVE_PIPELINE_EPISODE (409): SW-1 (R1-A) — a submittal CREATE was
  // refused because there is no live Pipeline episode for the (tenant, talent,
  // requisition) triple to derive the authoritative pipeline_id from (none created,
  // or every episode has reached a canonical terminal status). The caller never
  // supplies pipeline_id; it is derived server-side from the sole live episode. The
  // Talent must be in a live pipeline for the requisition before a submittal exists.
  'SUBMITTAL_NO_LIVE_PIPELINE_EPISODE',
  // SUBMITTAL_DELIVERY_CHANNEL_INVALID (422): SW-2 (R4-B) — the provided
  // delivery_channel is not acceptable. details.reason distinguishes: 'unknown_value'
  // (not a known channel), 'not_executable' (aramo_connector — no outbound connector in
  // V1), or 'authority_mismatch' (a CLIENT_VMS requisition requires manual_vms).
  'SUBMITTAL_DELIVERY_CHANNEL_INVALID',
  // SUBMITTAL_RESUME_SELECTION_REQUIRED (422): TALENT-INTEL-1 TI-1D-D — client
  // send requires an EXPLICIT current TalentRequisitionResume selection for the
  // (tenant, talent, requisition). No automatic Talent-default fallback: the exact
  // resume edition sent to the client must be a deliberate recruiter choice.
  'SUBMITTAL_RESUME_SELECTION_REQUIRED',
  // SUBMITTAL_RESUME_SELECTION_INELIGIBLE (422): Resume Revision Lifecycle §9 —
  // client send refused because the currently-selected resume revision is ARCHIVED
  // (or otherwise not active). The recruiter must select an ACTIVE revision first;
  // the system never silently switches to another revision. Shares its single
  // eligibility rule (resumeSelectionEligibility) with the Pipeline resume view's
  // "requires attention" signal — the UI warning and this refusal never diverge.
  // A historical Submittal that already froze its edition is unaffected (§7).
  'SUBMITTAL_RESUME_SELECTION_INELIGIBLE',
  // OFFER_ALREADY_LIVE (409): Offer Lifecycle — create refused because a live
  // (non-terminal) Offer already exists for (tenant_id, submittal_id). The
  // one-live invariant: at most one DRAFT/SENT/NEGOTIATION offer per submittal.
  // Exact-name translation of the offer.enforce_offer_lifecycle BEFORE INSERT
  // guard (check_violation) — never a generic catch. Mirrors PLACEMENT one-live.
  'OFFER_ALREADY_LIVE',
  // OFFER_ILLEGAL_TRANSITION (409): Offer Lifecycle — a PATCH transition refused
  // because (from,to) is not a legal edge of the offer state machine
  // (governingOfferAction returned null). The DB lifecycle trigger is the backstop.
  'OFFER_ILLEGAL_TRANSITION',
  // Slice #4 (Commercial Approval). Appended LAST — the ordered-parity surfaces
  // read positionally, so never renumber. COMMERCIAL_PROPOSAL_STATE_INVALID (422):
  // a CommercialRevisionProposal transition refused because (from,to) is not a
  // legal edge of the proposal state machine (governingCommercialProposalAction
  // returned null), or the addressed proposal is already terminal. The DB
  // transition trigger is the backstop. Mirrors OFFER_ILLEGAL_TRANSITION /
  // PERMANENT_PLACEMENT_STATE_INVALID at the commercial-proposal layer.
  'COMMERCIAL_PROPOSAL_STATE_INVALID',
  // COMMERCIAL_PROPOSAL_SELF_APPROVAL (403): a governed authority transition
  // (margin-approve / client-approve / apply / reject) refused because the actor
  // equals requested_by. Segregation-of-duties (R-SOD): the proposer may not
  // exercise commercial authority over their own proposal. Fail-closed at the
  // application boundary — a future LOCKED policy may authorize per-tenant
  // self-approval. Never a DB-constraint translation.
  'COMMERCIAL_PROPOSAL_SELF_APPROVAL',
  // COMMERCIAL_PROPOSAL_ALREADY_LIVE (409): propose refused because a live
  // (non-terminal) CommercialRevisionProposal already exists for (tenant_id,
  // contract_assignment_id). The one-live invariant: at most one non-terminal
  // proposal per assignment. Exact-name translation of the
  // CommercialRevisionProposal_one_live_idx partial-unique violation — never a
  // generic P2002/23505 catch (the raw partial index surfaces at
  // meta.driverAdapterError, not meta.target). Mirrors OFFER_ALREADY_LIVE.
  'COMMERCIAL_PROPOSAL_ALREADY_LIVE',
  // Requisition Lane 1-A (Create-Governance). Appended LAST — the ordered-parity
  // surfaces read positionally, so never renumber. REQUISITION_INITIAL_STATE_FORBIDDEN
  // (403): the initial-state authority gate refused a requisition establishment.
  // details.reason discriminates: `establishment_authority_required` (the creation
  // mode's authority scope is absent — MANUAL requesting non-draft without
  // requisition:create:establish, SYSTEM without it, or INTEGRATION without
  // requisition:import:write) | `initial_state_not_allowed_for_mode` (authority
  // present but the requested status is outside the mode's allowed set — e.g.
  // pending_approval/archived in any mode, or draft in INTEGRATION). Enum-invalid
  // status stays VALIDATION_ERROR (400) via the DTO @IsIn. Distinct from the
  // scope-axis INSUFFICIENT_PERMISSIONS: this is a create-time state-authority
  // refusal at the requisition establishment boundary.
  'REQUISITION_INITIAL_STATE_FORBIDDEN',
  // COMM-V1 (COMM-B2) — Communications/Voice read-skeleton error codes. Appended
  // LAST (never renumber). COMMUNICATION_INTERACTION_NOT_FOUND (404): a tenant-safe
  // miss on GET /v1/communications/interactions/{id}. COMMUNICATION_USER_NOT_MAPPED
  // (404): the caller has no provider-identity mapping on GET
  // /v1/communications/me/provider-identity. COMMUNICATION_PROVIDER_NOT_CONFIGURED
  // (409): the tenant has no active communications provider connection (GET
  // capabilities). Call-execution codes (CONTACT_NOT_ALLOWED / CALL_FAILED /
  // PHONE_NOT_AVAILABLE / INVALID_STATE / PROVIDER_UNAVAILABLE) land with their
  // routes in later slices (B5+).
  'COMMUNICATION_INTERACTION_NOT_FOUND',
  'COMMUNICATION_USER_NOT_MAPPED',
  'COMMUNICATION_PROVIDER_NOT_CONFIGURED',
  // Requisition Lane 1-C (Submittal-Status-Enforcement). Appended LAST — the
  // ordered-parity surfaces read positionally, so never renumber.
  // REQUISITION_NOT_OPEN (409): a client-submittal command was refused because
  // the target requisition's RecruitingStatus is not `open` (draft /
  // pending_approval / on_hold / submittals_closed / closed / canceled /
  // archived), OR the requisition row is absent. This is the D6 submit gate —
  // the THIRD gate alongside SubmittalEligibility + Talent-restriction, read
  // in-tx at the submit boundary. ONE stable code for every non-open state
  // (never a per-state code); details.status carries the current status (null
  // when the requisition is absent). Distinct from REQUISITION_STATUS_GATED
  // (the write-path gated-status refusal, a different axis) and from
  // SUBMITTALS_CLOSED (the eligibility-window refusal). 409 (Conflict): the
  // request is well-formed but conflicts with the requisition's current state.
  'REQUISITION_NOT_OPEN',
  // COMM-B3 — provider-identity mapping conflict: the target provider user is
  // already mapped to a different recruiter on this connection (409).
  'COMMUNICATION_PROVIDER_USER_ALREADY_MAPPED',
  // COMM-B5 — call initiation. CALL_CONSENT_DENIED (403): the stable refusal for
  // a non-allowed contacting-consent decision (an explicit denial AND a
  // fail-closed system failure both surface as this; the distinction is retained
  // in audit only, never leaked to the caller). CALL_NOT_INITIABLE (422):
  // business/precondition failures that are not provider-not-configured or
  // user-not-mapped (no dialable number, un-normalizable destination, or a
  // provider launch that fails before ringing).
  'COMMUNICATION_CALL_CONSENT_DENIED',
  'COMMUNICATION_CALL_NOT_INITIABLE',
  // COMM-B8 — provider-reference capture conflict (409): attaching a correlation
  // id that would REPLACE an already-populated provider_call_* field with a
  // DIFFERENT value is refused (webhook-correlation integrity). Convergent fills
  // (null → value) and same-value re-attach are no-ops, never a conflict.
  'COMMUNICATION_PROVIDER_REFERENCE_CONFLICT',
  // Lane 2 / L2-A — pipeline transition optimistic-concurrency conflict (409):
  // the caller's expected_version does not match the row's current version — a
  // concurrent transition already advanced it. Last-write-wins is closed: the
  // stale transition writes NO history/activity/metering row. details carry
  // current_status + current_version so the caller can refresh and retry.
  'PIPELINE_TRANSITION_CONFLICT',
  // Lane 2 / L2-C (D-5) — a second PipelineDisposition on one pipeline_id is
  // refused. HTTP 409. The exact-name translation of the UNIQUE(pipeline_id)
  // violation (driver-adapter shape, not meta.target) — never a generic
  // P2002/23505. Mirrors the PIPELINE_EPISODE_ALREADY_LIVE discipline.
  'PIPELINE_ALREADY_DISPOSITIONED',
  // Lane 2 / L2-C (D-5) — a disposition whose authority class / reason is invalid:
  // a recruiter DISPOSITION carrying a DOWNSTREAM_OUTCOME reason, or a
  // DOWNSTREAM_OUTCOME reason missing source_provenance. HTTP 422 (well-formed but
  // domain-invalid; mirrors OVERRIDE_INVALID).
  'PIPELINE_DISPOSITION_REASON_INVALID',
  // Lane 2 / L2-C (SB-3) — the system-only COMPLETE command was reached by a caller
  // lacking the pipeline:complete capability. HTTP 403. `completed` is a system
  // consequence of a downstream event carrying lineage, never a recruiter action.
  'PIPELINE_COMPLETE_SYSTEM_ONLY',
  // Accidental-Add Correction — VOID (remove from requisition) refused: the episode is
  // not in `no_contact` (strict v1 eligibility, §5). HTTP 422. VOID is an accidental-add
  // correction that may only run before any meaningful recruiting activity.
  'PIPELINE_VOID_NOT_ALLOWED_FROM_STATE',
  // Accidental-Add Correction — VOID refused: meaningful requisition-specific engagement
  // (email/voice) exists for this Talent + requisition (§7). HTTP 409. Removing an
  // accidentally-added Talent must never erase a real recruiting interaction.
  'PIPELINE_VOID_HAS_ENGAGEMENT',
  // Accidental-Add Correction — VOID refused: a downstream business record
  // (Submittal / ClientSelection / Offer / Placement / Pre-Start) exists for this
  // Talent + requisition (§6). HTTP 409. The episode has advanced past accidental-add.
  'PIPELINE_VOID_HAS_DOWNSTREAM_ACTIVITY',
  // Lane 2 / L2-I (D1) — a provider-disposition mapping row was authored with a target
  // that is NOT in the canonical author-time vocabulary (recruiter named actions +
  // non-system RECRUITER/TALENT/ENGAGEMENT disposition reasons). System-only COMPLETE and
  // DOWNSTREAM_OUTCOME reasons are rejected: an external provider observation can never
  // cross the authority partition. HTTP 422.
  'PIPELINE_PROVIDER_MAPPING_TARGET_INVALID',
  // Recruiting-Journey Evidence-Governed Milestones (§3/§7/§17, I1/I2) — a naked
  // transition into an EVIDENCE-BACKED stage (contacted / talent_responded) was
  // refused because it carried no grounded contact/response evidence provenance.
  // HTTP 422. These two milestones are established ONLY by the evidence-bearing
  // commands (recordContactEvidence / recordResponseEvidence), driven by the
  // email/voice orchestrators, the recruiter-attested response capture, or the
  // forward reconciler — never by the generic /transition or recruiter /actions
  // surfaces. The recruiter decision edges (qualifying / qualified) are unaffected.
  'PIPELINE_STAGE_REQUIRES_EVIDENCE',
  // Lane 2 / L2-F (F1) — the Client-Selection owner.
  'CLIENT_SELECTION_SUBMITTAL_INVALID', // the referenced Submittal is not valid for a new client-selection process — non-existent / cross-tenant, OR already owns a process (409)
  'CLIENT_SELECTION_TRANSITION_CONFLICT', // stale expected_version CAS conflict (409)
  'INVALID_CLIENT_SELECTION_TRANSITION', // illegal state-machine transition (422)
  // Lane 2 / L2-F (F2) — the InterviewSession child.
  'CLIENT_SELECTION_PROCESS_INVALID', // the parent process is not valid for scheduling — non-existent / cross-tenant / not-visible / terminal (409)
  'INTERVIEW_SESSION_TRANSITION_CONFLICT', // stale expected_version CAS conflict on a session (409)
  'INVALID_INTERVIEW_SESSION_TRANSITION', // illegal session state-machine transition (422)
  'INTERVIEW_ROUND_EXISTS', // L3-D — a session already exists for this (process, round); re-attempts use the next round (409)
  'OFFER_CLIENT_SELECTION_NOT_SELECTED', // L3-E — Offer creation requires the ClientSelectionProcess for the offer's submittal to be SELECTED (409)
  'CLIENT_SELECTION_WITHDRAW_REASON_INVALID', // L3-E(2) — a WITHDRAWN decision needs a valid closed reason_code so the Pipeline disposition is deterministic (422)
  // Lane 7 / L7-E — commercial-approval SoD stage separation. Appended LAST (never
  // renumber). COMMERCIAL_PROPOSAL_STAGE_CONFLICT (403): the same actor may not perform
  // consecutive authority stages on ONE proposal — the margin approver may not also
  // record client approval, and the client-approval recorder may not also APPLY. Distinct
  // from COMMERCIAL_PROPOSAL_SELF_APPROVAL (proposer != approver): this is approver-stage
  // separation. Fail-closed at the application boundary; details.reason discriminates
  // `margin_approver_is_client_approver` | `client_approver_is_applier`.
  'COMMERCIAL_PROPOSAL_STAGE_CONFLICT',
  // SKILL-TAX-1F-B2 — the platform skill-governance HTTP surface (3 codes).
  // SKILL_CONFLICT (409): a governed canonical write refused on a uniqueness
  // constraint — a duplicate normalized/canonical Skill name, an alias whose
  // normalized surface already maps to a Skill, or a duplicate relationship edge.
  // ONE code, details.constraint discriminates
  // (normalized_name | canonical_name | normalized_alias | source_target_type).
  // Exact-name translation of the partial-unique-index violation, never a generic
  // P2002 catch. Distinct from the tenant-tier conflicts — this is platform-global.
  'SKILL_CONFLICT',
  // SKILL_PROPOSAL_NOT_PENDING (409): accept/reject addressed a SkillGovernanceProposal
  // that is not PENDING (already ACCEPTED/REJECTED — terminal, no reopen). Mirrors
  // PROPOSAL_NOT_OPEN at the skill-governance proposal surface (a DISTINCT domain: the
  // canonical skills taxonomy, not the verification proposal machinery).
  'SKILL_PROPOSAL_NOT_PENDING',
  // SKILL_PROPOSAL_PAYLOAD_INVALID (422): an accepted proposal's stored payload does
  // not carry a valid spec for its proposal_type (missing/invalid alias or
  // relationship fields) — the canonical write cannot be materialized. A stored-state
  // refusal (422), distinct from a request-shape VALIDATION_ERROR (400).
  'SKILL_PROPOSAL_PAYLOAD_INVALID',
  // COMM-C4 (RCE-1) — requisition-contact email send refused because the target
  // Talent has no authoritative primary email (email1) on the live record (422).
  // The recipient is ALWAYS resolved server-side from the TalentRecord; the send
  // contract carries no client-supplied address, so a missing email1 is a
  // fail-closed precondition (Graph is not called and no CommunicationInteraction
  // is written). A cross-tenant/absent Talent likewise yields no address → this.
  'COMMUNICATION_EMAIL_RECIPIENT_UNAVAILABLE',
  // COMM-C4 (RCE-1) — requisition-contact DRAFT context refusal (422). One code,
  // details.reason discriminates: `requisition_not_found` (absent or cross-tenant
  // requisition) | `talent_not_associated_with_requisition` (no pipeline links the
  // Talent to the requisition in this tenant — includes a cross-tenant Talent,
  // which has no such pipeline). Fail-closed at the draft boundary; the send path
  // re-validates independently.
  'COMMUNICATION_REQUISITION_CONTACT_CONTEXT_INVALID',
  // COMM-RECRUITER-W1 (W1-A2) — General Talent Contact DRAFT context refusal
  // (422). details.reason=`talent_not_found` (absent or cross-tenant Talent).
  // Talent-only (no requisition); fail-closed at the draft boundary.
  'TALENT_CONTACT_CONTEXT_INVALID',
  // D-EMAIL-TPL-1 (ET-4) — reusable email-template management. NOT_FOUND (404):
  // tenant-safe absence (unknown id OR another tenant's row — no enumeration).
  // ALREADY_EXISTS (409): a tenant override for the (tenant, template_key) already
  // exists. INVALID_MERGE_TOKEN (422): a subject/body carries a token outside the
  // closed allowlist (save/preview rejected; no raw {{…}} can reach a recipient).
  'EMAIL_TEMPLATE_NOT_FOUND',
  'EMAIL_TEMPLATE_ALREADY_EXISTS',
  'EMAIL_TEMPLATE_INVALID_MERGE_TOKEN',
  // RTR-TEMPLATE-1 (§6, §31) — RTR template-resolution refusals. NOT_CONFIGURED
  // (409): no active tenant-wide RIGHT_TO_REPRESENT template exists for the tenant
  // (an admin must configure one; recruiter action cannot proceed). CONFIGURATION_
  // INVALID (422): a template is ACTIVE but its current version is unusable —
  // current_version_id null, version not ACTIVE / belongs to another template, or
  // an unrecognised render_schema_version. Fail closed; never select an arbitrary
  // version or fall back to inline content (INV-12).
  'RTR_TEMPLATE_NOT_CONFIGURED',
  'RTR_TEMPLATE_CONFIGURATION_INVALID',
  // RTR-TEMPLATE-1 (§9, §31) — a REQUIRED closed-catalog binding could not be
  // resolved to an authoritative value at RTR request time (422). Fail closed
  // BEFORE rendering: a raw {{token}} or empty value must never reach the PDF.
  'RTR_TEMPLATE_BINDING_MISSING',
  // RTR-TEMPLATE-1 (§16, §31) — the recruiter asked to preview an RTR that has no
  // frozen RENDERED_UNSIGNED artifact to show (409). The document exists but is
  // not in a previewable state (no revision rendered yet).
  'RTR_PREVIEW_NOT_AVAILABLE',
  // Offer & Start Journey (prereq hygiene §5.2) — Offer Lifecycle optimistic
  // concurrency: a governed PATCH transition lost the state-guarded CAS race
  // (updateMany WHERE state=<from> matched 0 rows) because a concurrent writer
  // already advanced the Offer. 409 — refresh and retry. Mirrors
  // CLIENT_SELECTION_TRANSITION_CONFLICT / PIPELINE_TRANSITION_CONFLICT. Appended
  // LAST / never renumber (ordered-parity with openapi/common.yaml + the
  // ERROR_CODE_TO_HTTP_STATUS map).
  'OFFER_TRANSITION_CONFLICT',
  // COMM-C2B Amendment A1 (M365-SCHED-1) — Outlook scheduling. Appended LAST /
  // never renumber (ordered-parity with openapi/common.yaml + ERROR_CODE_TO_HTTP_STATUS).
  // Ambiguous Graph create outcome: durable operation is `unresolved`, reconcile
  // before retrying — the retry re-uses the same transactionId (no blind duplicate).
  'MICROSOFT_SCHEDULING_UNRESOLVED',
  // The referenced scheduling meeting does not exist in the caller's tenant.
  'MICROSOFT_MEETING_NOT_FOUND',
  // Organizer-bound: only the organizing recruiter may modify this meeting (R2).
  'MICROSOFT_MEETING_NOT_ORGANIZER',
  // Optimistic-concurrency (CAS) conflict on reschedule/cancel — refresh and retry.
  'MICROSOFT_MEETING_VERSION_CONFLICT',
  // The meeting is a create-link-only Teams meeting, not an Outlook scheduling event.
  'MICROSOFT_MEETING_NOT_SCHEDULING',
  // The Talent/Requisition is not a valid recruiting association for scheduling (C-4).
  'MICROSOFT_MEETING_ASSOCIATION_INVALID',
  // Contacting consent does not permit a calendar invitation (R1, fail-closed).
  'COMMUNICATION_MEETING_CONSENT_DENIED',
  // A non-recoverable Microsoft Graph provider error (throttle/forbidden/permanent).
  'MICROSOFT_PROVIDER_ERROR',
  // The idempotency key was reused with a different tenant/organizer/Talent/Requisition
  // than the operation it is bound to; never an authorized replay (FIX_NOW-2).
  'MICROSOFT_SCHEDULING_IDEMPOTENCY_CONFLICT',
  // A concurrent scheduling attempt already holds the operation for this key; the
  // caller must not independently proceed (FIX_NOW-2).
  'MICROSOFT_SCHEDULING_IN_PROGRESS',
  // IC-1 PR-1 (D-AUTHZ-PLATFORM-INVITE-1 Amendment A1 §4) — invitation refusal
  // when the normalized email already belongs to an identity.User owned by a
  // DIFFERENT tenant (one User, one tenant). HTTP 409 at BOTH invite tiers;
  // the public envelope carries EXACTLY `details: {}` (no tenant/user/role/
  // Cognito ownership detail — the internal audit event
  // identity.invitation.rejected_cross_tenant retains the reason). Also the
  // governed mapping for a User.email P2002 lost race on the create path.
  'EMAIL_UNAVAILABLE',
  // ES-2 (Aramo-E-Sign-ES-2-Core-Service-Trust-Implementation-Authorization-v1_0)
  // — a Core route that only sign-service may call cannot authenticate the
  // service request because the shared signing secret is not configured. Fail
  // closed (503) in every mode; never served unauthenticated.
  'ESIGN_SERVICE_AUTH_UNAVAILABLE',
  // TIP-E2E INC-3 (ARAMO-TIP-E2E-INC-3-v1.0-LOCKED §9, D6) — a screening edit,
  // removal, void or confirm on a session that is not DRAFT (CONFIRMED/VOIDED
  // are terminal; the DB trigger also refuses). HTTP 422.
  'SCREENING_SESSION_STATE_INVALID',
  // TIP-E2E INC-3 — the session version (CAS token, held in the write predicate)
  // is stale, or the confirmed finding set does not match the session's. HTTP 409.
  'SCREENING_SESSION_VERSION_CONFLICT',
  // TIP-E2E INC-3 A1 (ARAMO-TIP-E2E-INC-3-A1-v1.0-LOCKED §B.6) — no tenant LLM
  // key is configured, surfaced honestly instead of a raw provider error. HTTP 422.
  'LLM_PROVIDER_NOT_CONFIGURED',
  // TIP-E2E INC-3 A1 §B.6 — a retryable model/provider failure during screening
  // AI assistance (question plan, follow-up, findings draft). HTTP 503.
  'SCREENING_AI_UNAVAILABLE',
  // TIP-E2E INC-3 A1 §B.6 — the client tenant's Microsoft 365 prerequisites
  // (§10.1) are not met, e.g. Graph transcript access disabled or the
  // meeting_artifacts capability not consented. HTTP 409.
  'MEETING_ARTIFACT_ACCESS_UNAVAILABLE',
  // Talent Lifecycle R1–R5 Impl Directive v1.2 §2.4 (S1, A1 AM-6 §7.3) — Qualified
  // refused: the effective RTR requirement is UNRESOLVED (no policy layer, or no
  // rtr_present key), or the RTR guard is unbound in this process. HTTP 422.
  'PIPELINE_QUALIFY_RTR_POLICY_UNRESOLVED',
  // v1.2 §2.4 (S1, A1 AM-6 §7.3 / D-5) — new client submittal refused: the effective
  // RTR requirement is UNRESOLVED. HTTP 409 (submit eligibility family).
  'SUBMITTAL_RTR_POLICY_UNRESOLVED',
  // v1.2 §2.2 T-3 — a lock wait timeout, deadlock or transaction timeout aborted the
  // command; nothing was written. The caller may retry (idempotency-safe). HTTP 409.
  'TRANSACTION_CONFLICT_RETRYABLE',
  // v1.2 §2.4 (S2, A1 AM-1 §2.2) — a Pipeline activity (add / requisition-scoped contact /
  // contact evidence / response / qualifying-qualified) is not permitted in the
  // requisition's current status (details.status, details.activity). HTTP 409.
  'REQUISITION_NOT_ADVANCEABLE',
  // v1.2 §2.4 (S2, A1 AM-2) — a status change was requested FROM a terminal requisition
  // (closed / canceled are terminal for the ordinary lifecycle). HTTP 409.
  'REQUISITION_STATUS_TERMINAL',
  // v1.2 §7.2 (S4, A1 AM-4) — the evidence an evidence-backed milestone was asked to rest on
  // is not admissible for that stage, could not be verified, or (a recruiter confirmation's
  // source) is not a substantive response. details.reason names which. HTTP 422.
  'PIPELINE_EVIDENCE_INADMISSIBLE',
  // Pipeline & RTR Recon Remediation Directive v1.0 R2 (DEF-7; RTR-1 AC-21) — an RTR is requested
  // or sent only from Talent responded onward; the Talent's episode is at an earlier stage. HTTP 409.
  'RTR_STAGE_NOT_ELIGIBLE',
  // Domain-Enforcement P3 (LOCKED) §3 — a new BUSINESS organization was refused because
  // another organization already holds this email domain (one organization per domain).
  // details.reason = 'organization_domain_taken'. HTTP 409.
  'TENANT_DOMAIN_UNAVAILABLE',
  // Domain-Enforcement P3 (LOCKED) precedence over P2b — the P2b token cannot be
  // re-issued (or verification delegated) once the domain is VERIFIED (VERIFIED is
  // sticky). details.reason = 'already_verified'. HTTP 409.
  'DOMAIN_ALREADY_VERIFIED',
  // CCP-A3 (Aramo-CCP-Program-Build-Directive-v1_0-LOCKED §5.1 row A3; Charter §6.3) — the
  // approval chain of this request cannot be fulfilled by independent, eligible, attested
  // humans (chain-satisfiability, never a user count). details.unfillable_steps. HTTP 409.
  'CCP_NOT_BOOTSTRAPPED',
  // CCP-A3 (Charter §6.4) — an approval or rejection refused by the eligibility engine;
  // details.refusal is one of NOT_PENDING | EXPIRED | NOT_HUMAN | SELF_APPROVAL |
  // USER_ALREADY_APPROVED | STEP_SCOPE_MISSING | OUT_OF_ORDER. HTTP 409.
  'COMMERCIAL_APPROVAL_REFUSED',
  // CCP-A3 — the change request cannot move (details.reason: state_invalid |
  // open_request_exists (Q14) | integrity). HTTP 409.
  'COMMERCIAL_CHANGE_REQUEST_CONFLICT',
  // CCP-A2/A3 — no valid ACTIVE CommercialPolicyVersion (missing, malformed or checksum
  // mismatch): no commercial decision proceeds (fail closed). HTTP 503.
  'COMMERCIAL_POLICY_UNAVAILABLE',
  // CCP-A9 (T2-F1-H3 Amendment A1 A1-4) — the write would leave the platform without its last
  // effective platform_owner (DB trigger identity.ccp_a9_assert_platform_keeps_owner, or the
  // governed ROLE_REVOKE pre-check). details.reason = 'platform_last_owner'. HTTP 409.
  'PLATFORM_LAST_OWNER',
  // CCP-D1 (PBD §5.4 row D1) — usage roll-ups are read-only until their totals reconcile to the
  // AllowanceUsage ledger (and the metering raw events): the consumption analytics read is
  // refused while the reconciliation status is NOT_RUN or NOT_RECONCILED (details.status,
  // details.mismatch_count). HTTP 409.
  'USAGE_ROLLUP_NOT_RECONCILED',
  // CCP-B2 (PBD §5.3 row B2; MP-A2 N-16) — a catalog draft write refused: the version is not a
  // DRAFT (a PUBLISHED or RETIRED version is never edited; a change of terms is a new version),
  // the plan already has a DRAFT, the draft changed since it was read, or the edit names a term
  // the version does not carry. details.reason = not_draft | draft_exists | stale | plan_mismatch
  // | contract_priced | term_missing. HTTP 409.
  'COMMERCIAL_CATALOG_CONFLICT',
  // Aramo-Sign-Feature-Parity-Program-Directive-v1_0-LOCKED §1.9 — the signing recipient has
  // a sender-set access code and this signing session has not entered it (details.reason
  // access_code_required), or the code entered was wrong (access_code_incorrect, with
  // details.attempts_remaining). HTTP 403.
  'SIGNER_ACCESS_CODE_REQUIRED',
  // §1.9 — too many wrong access codes: the recipient is locked out of the envelope until the
  // sender acts. HTTP 423.
  'SIGNER_ACCESS_CODE_LOCKED',
  // Aramo-Sign-Feature-Parity-Program-Directive-v1_0-LOCKED §1.9 — recipient identity
  // verification. REQUIRED (403): the recipient must verify their identity before the envelope
  // is shown (details.method ID_VERIFICATION | KBA). LOCKED (423): verification locked the
  // recipient out (details.reason name_mismatch | attempts_exhausted | locked). UNAVAILABLE (503):
  // no verification vendor is configured or it could not be reached (details.reason).
  'SIGNER_IDENTITY_VERIFICATION_REQUIRED',
  'SIGNER_IDENTITY_VERIFICATION_LOCKED',
  'ESIGN_IDENTITY_VERIFICATION_UNAVAILABLE',
  // CONTACTS-1 §5 SD-6 — a soft-deleted contact refused as the target of a new
  // link (hiring manager, billing contact, task owner, saved list, reports-to,
  // primary, activity). HTTP 422. details = { contact_id, field }.
  'CONTACT_DELETED',
  // SUBDOMAIN-1 (LOCKED) S-2 — an organization's Aramo address is not available. HTTP 409.
  // details.reason = subdomain_taken | subdomain_held_by_domain | subdomain_already_set |
  // subdomain_not_applicable.
  'TENANT_SUBDOMAIN_UNAVAILABLE',
  // Phase 3 (LOCKED) M-4 — an organization-service dependency (the ATS financials-audit read, or
  // the org S2S authentication) is unreachable or not configured; the change fails closed. HTTP 503.
  'ORG_SERVICE_UNAVAILABLE',
  // Phase 3 (LOCKED) R-8 — the organization Microsoft 365 connection is switched off on org-service
  // (ORG_MICROSOFT_ENABLED unset); every write and the token endpoint are refused. HTTP 503.
  // details.reason = not_available.
  'ORG_MICROSOFT_NOT_AVAILABLE',
  // Phase 3 (LOCKED) R-2 / R-3 / R-4 — the organization Microsoft 365 connection is not in a state
  // that allows the request. HTTP 409. details.reason = ms_tenant_already_connected |
  // already_connected | not_connected | product_not_enabled | site_not_granted.
  'ORG_MICROSOFT_CONFLICT',
  // Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-2 — documents-
  // service's approved-template contract is unreachable, not configured or answered malformed (or its
  // aramo-documents-s2s-v1 authentication is not configured); the send fails closed — nothing is sent
  // and nothing is stored. HTTP 503. details.reason = not_configured | documents_unreachable |
  // documents_malformed.
  'DOCUMENTS_SERVICE_UNAVAILABLE',
  // Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-5 — the ATS privacy read API
  // (platform-admin → ats-service, aramo-ats-privacy-s2s-v1) is unreachable, not configured or answered
  // malformed; the caller fails closed. HTTP 503. details.reason = not_configured | ats_unreachable |
  // ats_malformed.
  'ATS_SERVICE_UNAVAILABLE',
  // Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-2 / R-5 and PO ruling H1 — auth-service's
  // sign-in link contracts (aramo-auth-s2s-v1: org-service's account-retirement link facts and removal, Sign's
  // sign-in provider read) are unreachable, not configured or answered malformed; the caller fails closed.
  // HTTP 503. details.reason = not_configured | auth_unreachable | auth_malformed | timeout | status_<n>.
  'AUTH_SERVICE_UNAVAILABLE',
  // Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-5 (S4b) — sign-service's Personal risk
  // contract (aramo-sign-s2s-v1: org-service's signup risk-state port, platform-admin's operator console) is
  // unreachable, not configured or answered malformed; the caller fails closed. HTTP 503.
  // details.reason = not_configured | sign_unreachable | sign_malformed | timeout | status_<n>.
  'SIGN_SERVICE_UNAVAILABLE',
  // COMMERCE-OWNER-1 (LOCKED bddec0fe) R-2 / R-3 — a commerce contract (aramo-commerce-s2s-v1) is
  // unreachable, not configured or answered malformed; the caller fails closed. HTTP 503.
  // details.reason = not_configured | commerce_unreachable | commerce_malformed | timeout | status_<n>.
  'COMMERCE_SERVICE_UNAVAILABLE',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

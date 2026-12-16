import type { ErrorCode } from './error-codes.js';

export interface AramoErrorContext {
  requestId: string;
  details?: Record<string, unknown>;
  displayMessage?: string;
  logMessage?: string;
}

// Canonical HTTP-status mapping for each registered ErrorCode.
//
// Per M4 PR-2 directive §4.3: SUBMITTAL_STRETCH_BLOCKED maps to HTTP 422.
// The mapping is exhaustive over ERROR_CODES (TypeScript enforces this via
// the `Record<ErrorCode, number>` constraint — a missing entry is a build
// error). Existing call sites still pass `statusCode` at construction time
// for backwards compatibility; this constant records the canonical pairing
// each directive that introduced the code chose.
export const ERROR_CODE_TO_HTTP_STATUS: Readonly<Record<ErrorCode, number>> = {
  CONNECTOR_CONFIGURATION_INVALID: 409,
  AUTH_REQUIRED: 401,
  INVALID_TOKEN: 401,
  TENANT_ACCESS_DENIED: 403,
  VALIDATION_ERROR: 400,
  IDEMPOTENCY_KEY_CONFLICT: 409,
  INTERNAL_ERROR: 500,
  INVALID_SCOPE_COMBINATION: 422,
  TENANT_SELECTION_REQUIRED: 409,
  REFRESH_TOKEN_INVALID: 401,
  INVALID_REQUEST: 400,
  INSUFFICIENT_PERMISSIONS: 403,
  NOT_FOUND: 404,
  SUBMITTAL_STRETCH_BLOCKED: 422,
  JUSTIFICATION_REQUIRED: 422,
  ATTESTATION_MISSING: 422,
  EXAMINATION_PINNED_OUTDATED: 409,
  SUBMITTAL_ALREADY_CONFIRMED: 409,
  OVERRIDE_INVALID: 422,
  REVOKE_NOT_ALLOWED: 422,
  SELECTION_EVENT_REF_NOT_FOUND: 422,
  SELECTION_REFERENCE_NOT_FOUND: 422,
  SELECTION_STATE_INVALID: 422,
  AI_PROVIDER_UNAVAILABLE: 502,
  AI_RATE_LIMITED: 429,
  SUBMITTAL_STATE_INVALID: 422,
  CONSENT_NOT_GRANTED_AT_SEND: 403,
  TENANT_CAPABILITY_NOT_ENTITLED: 403,
  INVALID_PIPELINE_TRANSITION: 422,
  REQUISITION_NO_OPENINGS: 409,
  TALENT_LINK_INVALID: 422,
  SAVED_LIST_ITEM_TYPE_MISMATCH: 422,
  IMPORT_THRESHOLD_EXCEEDED: 422,
  IMPORT_ALREADY_REVERTED: 409,
  IMPORT_REVERT_WINDOW_EXPIRED: 409,
  CANONICALIZATION_PAYLOAD_NOT_FOUND: 404,
  OBJECT_STORAGE_UPLOAD_FAILED: 502,
  TENANT_ALREADY_EXISTS: 409,
  COGNITO_PROVISION_FAILED: 502,
  INVITATION_ALREADY_EXISTS: 409,
  MANAGEMENT_CYCLE_REJECTED: 409,
  TALENT_RECORD_SUPERSEDED: 422,
  TALENT_RECORD_DUPLICATE: 409,
  RESUME_EXTRACTION_DRAFT_ALREADY_REVIEWED: 409,
  RESUME_SOURCE_UNAUTHORIZED: 403,
  RESUME_DUPLICATE_ARTIFACT: 409,
  INTAKE_DRAFT_SAVED_EDIT_ON_TALENT: 409,
  INTELLIGENCE_UNAVAILABLE: 503,
  IDENTIFIER_VERIFICATION_REFUSED: 422,
  // TR-6 B2 — advisory-resolution domain codes (see error-codes.ts).
  ADVISORY_NOT_PENDING: 409,
  ADVISORY_NOT_MERGED: 409,
  ADVISORY_NO_MERGED_SUBJECT: 409,
  MERGE_SUBJECT_NOT_ACTIVE: 409,
  CONTRADICTION_OVERRIDE_REQUIRED: 400,
  REVERSAL_JUSTIFICATION_REQUIRED: 400,
  // TR-3 B2 — email-verification request consent gate (denied OR empty-ledger).
  VERIFICATION_CONSENT_REQUIRED: 403,
  // TR-4 B1 — registered assertion_type written with a non-canonical payload.
  CLAIM_SHAPE_INVALID: 422,
  // TR-4 B3 — resolveContradiction on a non-CONTRADICTED record.
  EVIDENCE_NOT_CONTRADICTED: 422,
  // Platform-Console Increment-2 PR-1 — tenant lifecycle mint-gate denials (403).
  TENANT_SUSPENDED: 403,
  TENANT_CLOSED: 403,
  // TR-12 B1 — dismissProposal on a non-OPEN proposal (already terminal).
  PROPOSAL_NOT_OPEN: 409,
  // TR-15 B1 — the dispute machinery's operational refusals (all 422).
  EVIDENCE_NOT_DISPUTABLE: 422,
  EVIDENCE_NOT_DISPUTED: 422,
  DISPUTE_OUTCOME_INVALID: 422,
  // Portal P3a — respond on a closed talent dispute.
  PORTAL_DISPUTE_NOT_OPEN: 422,
  // Portal P3b — reinvestigation extension already used.
  PORTAL_DISPUTE_EXTENSION_USED: 422,
  POLICY_DENIED: 403,
  // Charter §4 Amendment — activity redaction refusals.
  ACTIVITY_NOT_REDACTABLE: 422,
  ACTIVITY_ALREADY_REDACTED: 409,
  ACTIVITY_NOT_PINNABLE: 422,
  // DOC-1a (Documents core) — document lifecycle errors.
  DOCUMENT_NOT_FOUND: 404,
  DOCUMENT_TYPE_NOT_FOUND: 404,
  DOCUMENT_ILLEGAL_TRANSITION: 409,
  // DOC-2 (Templates + Requirements + Rendering) — template/requirement/render errors.
  TEMPLATE_NOT_FOUND: 404,
  TEMPLATE_VERSION_NOT_FOUND: 404,
  TEMPLATE_VERSION_NOT_ACTIVE: 409,
  TEMPLATE_IMMUTABLE: 409,
  TEMPLATE_DRAFT_ALREADY_EXISTS: 409,
  TEMPLATE_PREVIEW_REQUIRED: 409,
  TEMPLATE_BINDING_UNSUPPORTED: 422,
  // DOC-TEMPLATE-LIB-1 T-6 (§9) — withdrawn Aramo default with no tenant fallback / lifecycle conflict.
  TEMPLATE_SELECTION_REQUIRED: 409,
  TEMPLATE_PLATFORM_DEFAULT_CONFLICT: 409,
  // TEMPLATE-PRODUCT-1 §2.6 — publishing an Aramo default that has no product tag (422).
  TEMPLATE_PRODUCT_REQUIRED: 422,
  // TEMPLATE-PRODUCT-1 §3.2 — deleting an Aramo default that was published or is still referenced (409, details.reasons).
  TEMPLATE_IN_USE: 409,
  // TEMPLATE-PRODUCT-1 §4.3 — a Platform Admin document type write refused by state (409, details.reason).
  DOCUMENT_TYPE_CONFLICT: 409,
  DOCUMENT_REQUIREMENT_NOT_FOUND: 404,
  DOCUMENT_REQUIREMENT_ALREADY_SATISFIED: 409,
  DOCUMENT_RENDER_FAILED: 422,
  DOCUMENT_UPLOAD_UNSAFE: 422,
  // DOC-3 (Native E-Sign Service Core) — envelope/signer/session errors.
  ENVELOPE_NOT_FOUND: 404,
  ENVELOPE_ILLEGAL_TRANSITION: 409,
  ENVELOPE_ALREADY_EXECUTED: 409,
  ENVELOPE_PURGED: 410,
  // Multi-Provider directive §B — the Aramo Sign allowance refusals.
  ESIGN_NOT_SUBSCRIBED: 403,
  ESIGN_ALLOWANCE_EXHAUSTED: 409,
  // Multi-Provider directive §D — the canonical availability refusal (details.reason).
  ESIGN_SEND_UNAVAILABLE: 409,
  // Aramo Sign launch — self-service billing: provider not configured/reachable
  // (503), and a billing action that conflicts with the tenant's state (409,
  // details.reason ALREADY_SUBSCRIBED | NO_BILLING_ACCOUNT | governed_subscription_open
  // (CCP-A6: an open governed subscription; Conversion Rule C-1, C-4)).
  ESIGN_BILLING_UNAVAILABLE: 503,
  ESIGN_BILLING_CONFLICT: 409,
  // Commercial Plans Amendment A1 — the plan's storage allocation is full
  // (details: used, limit, requested). Nothing stored is removed.
  ESIGN_STORAGE_QUOTA_EXCEEDED: 409,
  // Sign Unified Product S-1 — the organization must keep at least one Sign Owner.
  ESIGN_LAST_OWNER: 409,
  // ROLES-1 PR-1 (§4.1) — the tenant must keep at least one active tenant_owner.
  TENANT_LAST_OWNER: 409,
  // Sign Unified Product S-4 — the installation was revoked by a Sign admin.
  ESIGN_INSTALLATION_REVOKED: 409,
  // Sign Unified Product S-5 — SIGN_WEBHOOK_SECRET_KEY is not configured.
  ESIGN_WEBHOOKS_UNAVAILABLE: 503,
  ESIGN_RATE_LIMITED: 429,
  // DOC-TEMPLATE-LIB-1 T-5 — a Sign plan capability that is not available (sign.templates).
  ESIGN_FEATURE_NOT_AVAILABLE: 403,
  // Sign Feature-Parity §1.21 — custom Sign role conflict (name_taken | custom_role_in_use | custom_role_limit).
  SIGN_CUSTOM_ROLE_CONFLICT: 409,
  // Aramo Sign 1.14 — Stripe Connect not reachable (network, rate limit, 5xx).
  ESIGN_PAYMENTS_UNAVAILABLE: 503,
  SIGNER_NOT_FOUND: 404,
  SIGNER_NOT_YET_ELIGIBLE: 409,
  SIGNING_SESSION_INVALID: 401,
  SIGNING_SESSION_EXPIRED: 401,
  DISCLOSURE_NOT_ACCEPTED: 409,
  SIGNATURE_FIELD_INCOMPLETE: 409,
  ESIGN_ENVELOPE_NOT_FOUND_FOR_DOCUMENT: 404,
  ESIGN_ENVELOPE_AMBIGUOUS: 409,
  ESIGN_REMINDER_NOT_ALLOWED: 409,
  // DOC-4 (R-4-7) — executed-artifact hash mismatch (integrity failure, 422).
  DOCUMENT_EXECUTED_HASH_MISMATCH: 422,
  // Track 1 T1-b (R2) — optimistic-concurrency stale-write on requisition (409).
  REQUISITION_VERSION_CONFLICT: 409,
  // Track 1 T1-e (§2.3 / R9) — status-changing PATCH into a subsystem-gated
  // status refused server-side (well-formed, target subsystem absent → 422).
  REQUISITION_STATUS_GATED: 422,
  RESTRICTION_INVALID: 422,
  RESTRICTION_ALREADY_CLOSED: 409,
  // Track 3 E1-a (PlacementProcess spine) — illegal transition (422) vs
  // duplicate live attempt (409).
  PLACEMENT_STATE_INVALID: 422,
  PLACEMENT_ALREADY_LIVE: 409,
  // Track 3 / E2 (Pre-Start Requirement) — one validation code (details.reason
  // discriminator) + one fail-closed READY_TO_START conflict a caller branches on.
  PRE_START_REQUIREMENT_INVALID: 422,
  PRE_START_NOT_READY: 409,
  PRE_START_REQUIREMENT_CONFLICT: 409,
  // Track 3 / E3 — governed terminal/fallthrough reason-evidence refusal (one
  // code, details.reason discriminator). Well-formed request, invalid reason.
  PLACEMENT_REASON_INVALID: 422,
  // Track 3 / E4 — replacement-linkage refusal (one code, details.reason
  // discriminator). Well-formed request, invalid predecessor to replace.
  PLACEMENT_REPLACEMENT_INVALID: 422,
  // Track 4 / T4-A1 — STARTED needs the assignment org snapshot (company_id) to
  // materialise the FORWARD ContractAssignment. Well-formed request, missing
  // start context. HTTP 422.
  PLACEMENT_START_CONTEXT_REQUIRED: 422,
  PLACEMENT_START_COMMERCIAL_TERMS_REQUIRED: 422,
  // Track 3 / E6 — pipeline one-live-episode refusal (Q-2). A live episode
  // already exists for the (tenant, talent, requisition) triple. HTTP 409
  // (state-conflict, mirrors PLACEMENT_ALREADY_LIVE).
  PIPELINE_EPISODE_ALREADY_LIVE: 409,
  // Track 3 / E6 (A4) — pre-flight reconciliation refusal: both records hold a
  // live episode for one requisition. HTTP 409 (merge-time state conflict).
  PIPELINE_RECONCILE_LIVE_CONFLICT: 409,
  // Track 8 / T8-P1 — external-requisition identity conflict: another
  // requisition already holds this (tenant_id, source_system, external_req_id).
  // HTTP 409 (write-time identity conflict).
  REQUISITION_EXTERNAL_IDENTITY_CONFLICT: 409,
  // Track 6 / T6-B2 — post-start commercial revision conflict: the requested
  // effective instant overlaps or duplicates an existing rate-version window for
  // (tenant, contract_assignment). HTTP 409 (details.reason: window_overlap |
  // duplicate_effective_from).
  ASSIGNMENT_COMMERCIAL_REVISION_CONFLICT: 409,
  // Slice #3 — Assignment-Extension forward-only refusal (business rule, 422).
  ASSIGNMENT_EXTENSION_NOT_FORWARD: 422,
  // Track 7 / T7-P1 — the PermanentPlacement guarantee family (same order as
  // ERROR_CODES). not-found (404) / illegal transition (422) / invalid window (422)
  // / terms required (422) / exposure invalid (422) / already-exists conflict (409).
  PERMANENT_PLACEMENT_NOT_FOUND: 404,
  PERMANENT_PLACEMENT_STATE_INVALID: 422,
  PERMANENT_PLACEMENT_GUARANTEE_WINDOW_INVALID: 422,
  PERMANENT_PLACEMENT_TERMS_REQUIRED: 422,
  PERMANENT_PLACEMENT_EXPOSURE_INVALID: 422,
  PERMANENT_PLACEMENT_ALREADY_EXISTS: 409,
  // Track 7 / T7-P2 — falloff + remedy family (same order as ERROR_CODES).
  PERMANENT_PLACEMENT_FALLOFF_WINDOW_INVALID: 422,
  PERMANENT_PLACEMENT_FALLOFF_REASON_INVALID: 422,
  PERMANENT_PLACEMENT_REMEDY_INVALID: 422,
  PERMANENT_PLACEMENT_REMEDY_ALREADY_COMPLETED: 409,
  // Track 7 / T7-P3 — guarantee-term-versioning family (same order as ERROR_CODES).
  PERMANENT_PLACEMENT_TERMS_NOT_FOUND: 404,
  PERMANENT_PLACEMENT_TERMS_WINDOW_INVALID: 422,
  PERMANENT_PLACEMENT_TERMS_OVERLAP: 409,
  PERMANENT_PLACEMENT_TERMS_AMBIGUOUS: 500,
  PERMANENT_PLACEMENT_TERMS_IMMUTABLE: 409,
  // Lane L8-B1 SubmittalEligibility gate + Amendment A1 authority-chain refusals.
  SUBMITTALS_CLOSED: 409,
  SUBMITTAL_WINDOW_PASSED: 409,
  SUBMITTAL_LIMIT_REACHED: 409,
  TALENT_RESTRICTED_AT_CLIENT: 409,
  // COMM-C3 — engagement gate (client-submittal denials 409, R15) + publish
  // validation (422).
  CLIENT_SUBMITTAL_ENGAGEMENT_POLICY_MISSING: 409,
  CLIENT_SUBMITTAL_ENGAGEMENT_INCOMPLETE: 409,
  CLIENT_SUBMITTAL_ENGAGEMENT_EVIDENCE_UNAVAILABLE: 409,
  CLIENT_SUBMITTAL_POLICY_INVALID: 422,
  // DOC-5 — document-readiness (RTR) denial (409).
  SUBMITTAL_RTR_NOT_EXECUTED: 409,
  ENGAGEMENT_POLICY_SCHEMA_INVALID: 422,
  ENGAGEMENT_POLICY_NOT_ACTIVATABLE: 422,
  MICROSOFT_REAUTHORIZATION_REQUIRED: 409,
  COMMUNICATION_EMAIL_CONSENT_DENIED: 409,
  MICROSOFT_PROVIDER_NOT_CONFIGURED: 409,
  PIPELINE_SUBMIT_REQUIRES_SUBMITTAL: 409,
  SUBMITTAL_PIPELINE_LINK_INVALID: 409,
  SUBMITTAL_NO_LIVE_PIPELINE_EPISODE: 409,
  SUBMITTAL_DELIVERY_CHANNEL_INVALID: 422,
  SUBMITTAL_RESUME_SELECTION_REQUIRED: 422,
  SUBMITTAL_RESUME_SELECTION_INELIGIBLE: 422,
  OFFER_ALREADY_LIVE: 409,
  OFFER_ILLEGAL_TRANSITION: 409,
  // Slice #4 — Commercial Approval (appended LAST). Illegal proposal transition
  // (422) / segregation-of-duties self-approval (403) / one-live conflict (409).
  COMMERCIAL_PROPOSAL_STATE_INVALID: 422,
  COMMERCIAL_PROPOSAL_SELF_APPROVAL: 403,
  COMMERCIAL_PROPOSAL_ALREADY_LIVE: 409,
  COMMERCIAL_PROPOSAL_STAGE_CONFLICT: 403,
  // Requisition Lane 1-A — the initial-state authority gate refusal (403):
  // establishment_authority_required | initial_state_not_allowed_for_mode.
  REQUISITION_INITIAL_STATE_FORBIDDEN: 403,
  // COMM-V1 (COMM-B2) — Communications/Voice read skeleton.
  COMMUNICATION_INTERACTION_NOT_FOUND: 404,
  COMMUNICATION_USER_NOT_MAPPED: 404,
  COMMUNICATION_PROVIDER_NOT_CONFIGURED: 409,
  // Requisition Lane 1-C — the D6 submit gate: a client submittal against a
  // non-open (or absent) requisition is refused (409, details.status).
  REQUISITION_NOT_OPEN: 409,
  COMMUNICATION_PROVIDER_USER_ALREADY_MAPPED: 409,
  // COMM-B5 — call initiation refusals.
  COMMUNICATION_CALL_CONSENT_DENIED: 403,
  COMMUNICATION_CALL_NOT_INITIABLE: 422,
  // COMM-B8 — provider-reference capture conflict.
  COMMUNICATION_PROVIDER_REFERENCE_CONFLICT: 409,
  // Lane 2 / L2-A — optimistic-concurrency conflict on a pipeline transition.
  PIPELINE_TRANSITION_CONFLICT: 409,
  // Lane 2 / L2-C — recruiter/disposition/complete refusals.
  PIPELINE_ALREADY_DISPOSITIONED: 409,
  PIPELINE_DISPOSITION_REASON_INVALID: 422,
  PIPELINE_COMPLETE_SYSTEM_ONLY: 403,
  // DOC-TEMPLATE-ADMIN-RTR-1 (§29-32) — `qualified` refused: RTR required + not executed.
  PIPELINE_QUALIFY_REQUIRES_RTR: 422,
  // Accidental-Add Correction — VOID refusals.
  PIPELINE_VOID_NOT_ALLOWED_FROM_STATE: 422,
  PIPELINE_VOID_HAS_ENGAGEMENT: 409,
  PIPELINE_VOID_HAS_DOWNSTREAM_ACTIVITY: 409,
  PIPELINE_PROVIDER_MAPPING_TARGET_INVALID: 422,
  // Recruiting-Journey Evidence-Governed Milestones (§3/§7/§17) — naked transition
  // into an evidence-backed milestone without grounding evidence.
  PIPELINE_STAGE_REQUIRES_EVIDENCE: 422,
  // Lane 2 / L2-F (F1) — Client-Selection owner refusals.
  CLIENT_SELECTION_SUBMITTAL_INVALID: 409,
  CLIENT_SELECTION_TRANSITION_CONFLICT: 409,
  INVALID_CLIENT_SELECTION_TRANSITION: 422,
  // Lane 2 / L2-F (F2) — InterviewSession refusals.
  CLIENT_SELECTION_PROCESS_INVALID: 409,
  INTERVIEW_SESSION_TRANSITION_CONFLICT: 409,
  INVALID_INTERVIEW_SESSION_TRANSITION: 422,
  INTERVIEW_ROUND_EXISTS: 409,
  OFFER_CLIENT_SELECTION_NOT_SELECTED: 409,
  CLIENT_SELECTION_WITHDRAW_REASON_INVALID: 422,
  // SKILL-TAX-1F-B2 — platform skill-governance surface.
  SKILL_CONFLICT: 409,
  SKILL_PROPOSAL_NOT_PENDING: 409,
  SKILL_PROPOSAL_PAYLOAD_INVALID: 422,
  COMMUNICATION_EMAIL_RECIPIENT_UNAVAILABLE: 422,
  COMMUNICATION_REQUISITION_CONTACT_CONTEXT_INVALID: 422,
  TALENT_CONTACT_CONTEXT_INVALID: 422,
  EMAIL_TEMPLATE_NOT_FOUND: 404,
  EMAIL_TEMPLATE_ALREADY_EXISTS: 409,
  EMAIL_TEMPLATE_INVALID_MERGE_TOKEN: 422,
  // RTR-TEMPLATE-1 — RTR template-resolution refusals (fail-closed, INV-12).
  RTR_TEMPLATE_NOT_CONFIGURED: 409,
  RTR_TEMPLATE_CONFIGURATION_INVALID: 422,
  RTR_TEMPLATE_BINDING_MISSING: 422,
  RTR_PREVIEW_NOT_AVAILABLE: 409,
  OFFER_TRANSITION_CONFLICT: 409,
  // COMM-C2B Amendment A1 (M365-SCHED-1) — Outlook scheduling (appended LAST).
  MICROSOFT_SCHEDULING_UNRESOLVED: 409,
  MICROSOFT_MEETING_NOT_FOUND: 404,
  MICROSOFT_MEETING_NOT_ORGANIZER: 403,
  MICROSOFT_MEETING_VERSION_CONFLICT: 409,
  MICROSOFT_MEETING_NOT_SCHEDULING: 409,
  MICROSOFT_MEETING_ASSOCIATION_INVALID: 422,
  COMMUNICATION_MEETING_CONSENT_DENIED: 409,
  MICROSOFT_PROVIDER_ERROR: 502,
  MICROSOFT_SCHEDULING_IDEMPOTENCY_CONFLICT: 409,
  MICROSOFT_SCHEDULING_IN_PROGRESS: 409,
  // IC-1 PR-1 (Amendment A1 §4) — cross-tenant invitation refusal (both tiers).
  EMAIL_UNAVAILABLE: 409,
  // ES-2 — sign-service request authentication not configured (fail closed).
  ESIGN_SERVICE_AUTH_UNAVAILABLE: 503,
  // TIP-E2E INC-3 (directive §9, D6) — screening session lifecycle refusals.
  SCREENING_SESSION_STATE_INVALID: 422,
  SCREENING_SESSION_VERSION_CONFLICT: 409,
  // TIP-E2E INC-3 A1 (§B.6) — screening AI assistance and meeting-artifact access.
  LLM_PROVIDER_NOT_CONFIGURED: 422,
  SCREENING_AI_UNAVAILABLE: 503,
  MEETING_ARTIFACT_ACCESS_UNAVAILABLE: 409,
  // Talent Lifecycle R1–R5 Impl Directive v1.2 §2.4 (S1).
  PIPELINE_QUALIFY_RTR_POLICY_UNRESOLVED: 422,
  SUBMITTAL_RTR_POLICY_UNRESOLVED: 409,
  TRANSACTION_CONFLICT_RETRYABLE: 409,
  // Talent Lifecycle R1–R5 Impl Directive v1.2 §2.4 (S2).
  REQUISITION_NOT_ADVANCEABLE: 409,
  REQUISITION_STATUS_TERMINAL: 409,
  // Talent Lifecycle R1–R5 Impl Directive v1.2 §7.2 (S4).
  PIPELINE_EVIDENCE_INADMISSIBLE: 422,
  // Pipeline & RTR Recon Remediation Directive v1.0 R2 (DEF-7).
  RTR_STAGE_NOT_ELIGIBLE: 409,
  // Domain-Enforcement P3 §3 — email domain already held by another organization.
  TENANT_DOMAIN_UNAVAILABLE: 409,
  // Domain-Enforcement P3 — re-issue / delegation refused while VERIFIED.
  DOMAIN_ALREADY_VERIFIED: 409,
  // CCP-A3 — commercial change request + approval.
  CCP_NOT_BOOTSTRAPPED: 409,
  COMMERCIAL_APPROVAL_REFUSED: 409,
  COMMERCIAL_CHANGE_REQUEST_CONFLICT: 409,
  COMMERCIAL_POLICY_UNAVAILABLE: 503,
  // CCP-A9 — last-effective-platform_owner invariant.
  PLATFORM_LAST_OWNER: 409,
  // CCP-D1 — usage analytics refused until the roll-ups reconcile.
  USAGE_ROLLUP_NOT_RECONCILED: 409,
  // CCP-B2 — catalog draft writes (a published version is never edited).
  COMMERCIAL_CATALOG_CONFLICT: 409,
  // Sign Feature-Parity §1.9 — the per-recipient access code.
  SIGNER_ACCESS_CODE_REQUIRED: 403,
  SIGNER_ACCESS_CODE_LOCKED: 423,
  // Feature-Parity §1.9 — recipient identity verification.
  SIGNER_IDENTITY_VERIFICATION_REQUIRED: 403,
  SIGNER_IDENTITY_VERIFICATION_LOCKED: 423,
  ESIGN_IDENTITY_VERIFICATION_UNAVAILABLE: 503,
  // CONTACTS-1 §5 SD-6 — no new link to a soft-deleted contact.
  CONTACT_DELETED: 422,
  // SUBDOMAIN-1 S-2 — the address is taken, held through a domain, already set, or not applicable.
  TENANT_SUBDOMAIN_UNAVAILABLE: 409,
  // Phase 3 (LOCKED) M-4 — organization-service dependency unavailable (fail closed).
  ORG_SERVICE_UNAVAILABLE: 503,
  // Phase 3 (LOCKED) R-8 — the organization Microsoft 365 switch is off.
  ORG_MICROSOFT_NOT_AVAILABLE: 503,
  // Phase 3 (LOCKED) R-2 / R-3 / R-4 — the connection state refuses the request.
  ORG_MICROSOFT_CONFLICT: 409,
  // Documents-Service Amendment A1 (LOCKED) A1-2 — the approved-template contract is unavailable (fail closed).
  DOCUMENTS_SERVICE_UNAVAILABLE: 503,
  // Documents Amendment A3 (LOCKED) A3-5 — the ATS privacy read API is unavailable (fail closed).
  ATS_SERVICE_UNAVAILABLE: 503,
  // D-7(b) (LOCKED) R-2 / R-5, PO ruling H1 — auth-service's sign-in link contracts are unavailable (fail closed).
  AUTH_SERVICE_UNAVAILABLE: 503,
  SIGN_SERVICE_UNAVAILABLE: 503,
  COMMERCE_SERVICE_UNAVAILABLE: 503,
};

// Base error class. Thrown anywhere in the app where a structured response
// is required; converted to the locked Phase 5 envelope by AramoExceptionFilter.
export class AramoError extends Error {
  readonly code: ErrorCode;
  readonly statusCode: number;
  readonly context: AramoErrorContext;

  constructor(
    code: ErrorCode,
    message: string,
    statusCode: number,
    context: AramoErrorContext,
  ) {
    super(message);
    this.name = 'AramoError';
    this.code = code;
    this.statusCode = statusCode;
    this.context = context;
  }
}

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { ERROR_CODES } from '../lib/errors/error-codes.js';

// PR-8.0a-Reground §10 schema/catalog test 49: ErrorCode enum in
// openapi/common.yaml MUST match ERROR_CODES tuple exactly (same values,
// same declaration order). Drift between TS tuple and YAML enum is the
// failure mode this gate prevents.
describe('ErrorCode catalog parity (TS tuple ↔ openapi/common.yaml)', () => {
  it('ERROR_CODES tuple matches ErrorCode enum in openapi/common.yaml', () => {
    const here = resolve(fileURLToPath(import.meta.url), '..');
    const yamlPath = resolve(here, '..', '..', '..', '..', 'openapi', 'common.yaml');
    const yaml = readFileSync(yamlPath, 'utf8');

    // Walk the file line-by-line: find the ErrorCode block, locate its
    // enum: header, then collect subsequent indented "- VALUE" lines until
    // a sibling key at the same indent ends the block. Avoids pulling a
    // YAML parser into the libs/common test surface.
    const lines = yaml.split('\n');
    const errorCodeIdx = lines.findIndex((l) => /^\s{4}ErrorCode:\s*$/.test(l));
    expect(errorCodeIdx).toBeGreaterThanOrEqual(0);
    const enumIdx = lines.findIndex(
      (l, i) => i > errorCodeIdx && /^\s{6}enum:\s*$/.test(l),
    );
    expect(enumIdx).toBeGreaterThan(errorCodeIdx);

    const yamlValues: string[] = [];
    for (let i = enumIdx + 1; i < lines.length; i++) {
      const m = /^\s{8}-\s+([A-Z_]+)\s*$/.exec(lines[i]!);
      if (m === null) break;
      yamlValues.push(m[1]!);
    }
    expect(yamlValues).toEqual([...ERROR_CODES]);
  });

  it('ERROR_CODES contains the closed code set (Track8-T8P1-vms-external-identity + 3 T2-P3B-selection-evidence normalization + 1 Track6-T6B2-commercial-revision-conflict); the toEqual array below is the authoritative membership+order assertion', () => {
    expect(ERROR_CODES).toEqual([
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
      'OVERRIDE_INVALID',
      'REVOKE_NOT_ALLOWED',
      'SELECTION_EVENT_REF_NOT_FOUND',
      'SELECTION_REFERENCE_NOT_FOUND',
      'SELECTION_STATE_INVALID',
      'AI_PROVIDER_UNAVAILABLE',
      'AI_RATE_LIMITED',
      'SUBMITTAL_STATE_INVALID',
      'CONSENT_NOT_GRANTED_AT_SEND',
      'TENANT_CAPABILITY_NOT_ENTITLED',
      'INVALID_PIPELINE_TRANSITION',
      'REQUISITION_NO_OPENINGS',
      'TALENT_LINK_INVALID',
      'SAVED_LIST_ITEM_TYPE_MISMATCH',
      'IMPORT_THRESHOLD_EXCEEDED',
      'IMPORT_ALREADY_REVERTED',
      'IMPORT_REVERT_WINDOW_EXPIRED',
      'CANONICALIZATION_PAYLOAD_NOT_FOUND',
      'OBJECT_STORAGE_UPLOAD_FAILED',
      // AUTHZ-2 — 3 platform-tier codes.
      'TENANT_ALREADY_EXISTS',
      'COGNITO_PROVISION_FAILED',
      'INVITATION_ALREADY_EXISTS',
      // AUTHZ-D4a — 1 management-edge cycle code.
      'MANAGEMENT_CYCLE_REJECTED',
      // TR-2a-B3a — 1 record-supersession operational-refusal code.
      'TALENT_RECORD_SUPERSEDED',
      // B3/B4 — manual-create dedup refusal (duplicate primary email).
      'TALENT_RECORD_DUPLICATE',
      'RESUME_EXTRACTION_DRAFT_ALREADY_REVIEWED',
      // TALENT-INTEL-1 (TI-1B) — resume-extraction source authorization refusal.
      'RESUME_SOURCE_UNAUTHORIZED',
      // Resume Revision Lifecycle §4 — exact-artifact duplicate refusal (409).
      'RESUME_DUPLICATE_ARTIFACT',
      // ATI-SEP-1 D6 — an intake-draft edit after its Save created the Talent (409).
      'INTAKE_DRAFT_SAVED_EDIT_ON_TALENT',
      // ATI-SEP-1 T8 — gated Talent Intelligence portal verification (503 / 422).
      'INTELLIGENCE_UNAVAILABLE',
      'IDENTIFIER_VERIFICATION_REFUSED',
      // TR-6 B2 — 6 advisory-resolution domain refusal codes (replacing the
      // AramoExceptionFilter status-collapse on the advisory surface only).
      'ADVISORY_NOT_PENDING',
      'ADVISORY_NOT_MERGED',
      'ADVISORY_NO_MERGED_SUBJECT',
      'MERGE_SUBJECT_NOT_ACTIVE',
      'CONTRADICTION_OVERRIDE_REQUIRED',
      'REVERSAL_JUSTIFICATION_REQUIRED',
      // TR-3 B2 — 1 email-verification request consent gate (denied OR empty-ledger → 403).
      'VERIFICATION_CONSENT_REQUIRED',
      // TR-4 B1 — 1 canonical claim-shape write gate (registered type, non-canonical payload → 422).
      'CLAIM_SHAPE_INVALID',
      // TR-4 B3 — 1 resolve-contradiction refusal (non-CONTRADICTED record → 422).
      'EVIDENCE_NOT_CONTRADICTED',
      'TENANT_SUSPENDED',
      'TENANT_CLOSED',
      // TR-12 B1 — 1 dismiss-proposal refusal (non-OPEN proposal → 409).
      'PROPOSAL_NOT_OPEN',
      // TR-15 B1 — 3 dispute-machinery refusals (all 422).
      'EVIDENCE_NOT_DISPUTABLE',
      'EVIDENCE_NOT_DISPUTED',
      'DISPUTE_OUTCOME_INVALID',
      // Portal P3a — respond on a closed talent dispute (422).
      'PORTAL_DISPUTE_NOT_OPEN',
      // Portal P3b — reinvestigation extension already used (422).
      'PORTAL_DISPUTE_EXTENSION_USED',
      'POLICY_DENIED',
      // D3b — Charter §4 Amendment activity redaction (2).
      'ACTIVITY_NOT_REDACTABLE',
      'ACTIVITY_ALREADY_REDACTED',
      // RN-1 Requisition Enterprise Notes — pin refusal (non-note / redacted).
      'ACTIVITY_NOT_PINNABLE',
      // DOC-1a (Documents core) — canonical document lifecycle errors.
      'DOCUMENT_NOT_FOUND',
      'DOCUMENT_TYPE_NOT_FOUND',
      'DOCUMENT_ILLEGAL_TRANSITION',
      // DOC-2 (Templates + Requirements + Rendering) — template/requirement/render errors.
      'TEMPLATE_NOT_FOUND',
      'TEMPLATE_VERSION_NOT_FOUND',
      'TEMPLATE_VERSION_NOT_ACTIVE',
      'TEMPLATE_IMMUTABLE',
      'TEMPLATE_DRAFT_ALREADY_EXISTS',
      'TEMPLATE_PREVIEW_REQUIRED',
      'TEMPLATE_BINDING_UNSUPPORTED',
      // DOC-TEMPLATE-LIB-1 T-6 (§9) — withdrawal: no fallback (409) / lifecycle conflict (409).
      'TEMPLATE_SELECTION_REQUIRED',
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
      // DOC-3 (Native E-Sign Service Core) — envelope/signer/session errors.
      'ENVELOPE_NOT_FOUND',
      'ENVELOPE_ILLEGAL_TRANSITION',
      'ENVELOPE_ALREADY_EXECUTED',
      'ENVELOPE_PURGED',
      'ESIGN_NOT_SUBSCRIBED',
      'ESIGN_ALLOWANCE_EXHAUSTED',
      'ESIGN_SEND_UNAVAILABLE',
      'ESIGN_BILLING_UNAVAILABLE',
      'ESIGN_BILLING_CONFLICT',
      'ESIGN_STORAGE_QUOTA_EXCEEDED',
      // Sign Unified Product S-1 — removing/demoting the organization's last Sign Owner (409).
      'ESIGN_LAST_OWNER',
      // ROLES-1 PR-1 (§4.1) — removing a tenant's last active tenant_owner (409).
      'TENANT_LAST_OWNER',
      // Sign Unified Product S-4 — an action on a revoked Sign installation (409).
      'ESIGN_INSTALLATION_REVOKED',
      // Sign Unified Product S-5 — webhook subscriptions need the service secret key (503).
      'ESIGN_WEBHOOKS_UNAVAILABLE',
      'ESIGN_RATE_LIMITED',
      // DOC-TEMPLATE-LIB-1 T-5 — a Sign plan capability that is not available (403).
      'ESIGN_FEATURE_NOT_AVAILABLE',
      // Sign Feature-Parity §1.21 — custom Sign role conflict (409).
      'SIGN_CUSTOM_ROLE_CONFLICT',
      // Aramo Sign 1.14 — the payment provider could not be reached (503).
      'ESIGN_PAYMENTS_UNAVAILABLE',
      'SIGNER_NOT_FOUND',
      'SIGNER_NOT_YET_ELIGIBLE',
      'SIGNING_SESSION_INVALID',
      'SIGNING_SESSION_EXPIRED',
      'DISCLOSURE_NOT_ACCEPTED',
      'SIGNATURE_FIELD_INCOMPLETE',
      'ESIGN_ENVELOPE_NOT_FOUND_FOR_DOCUMENT',
      'ESIGN_ENVELOPE_AMBIGUOUS',
      'ESIGN_REMINDER_NOT_ALLOWED',
      // DOC-4 (R-4-7) — 1 executed-artifact write-back integrity failure (422).
      'DOCUMENT_EXECUTED_HASH_MISMATCH',
      // Track 1 T1-b — 1 optimistic-concurrency stale-write refusal on
      // requisition.Requisition (versioned update, version mismatch → 409).
      'REQUISITION_VERSION_CONFLICT',
      // Track 1 T1-e — 1 gated-status server-side refusal (status-changing
      // PATCH into draft | pending_approval | archived → 422).
      'REQUISITION_STATUS_GATED',
      'RESTRICTION_INVALID',
      'RESTRICTION_ALREADY_CLOSED',
      // Track 3 E1-a — 2 PlacementProcess lifecycle refusals (illegal
      // transition 422 + duplicate live attempt 409).
      'PLACEMENT_STATE_INVALID',
      'PLACEMENT_ALREADY_LIVE',
      // Track 3 E2 — 2 pre-start requirement refusals (domain validation 422 +
      // fail-closed READY_TO_START gate 409). Lane 5 L5-P2 adds the concurrent
      // status-move CAS conflict (409).
      'PRE_START_REQUIREMENT_INVALID',
      'PRE_START_NOT_READY',
      'PRE_START_REQUIREMENT_CONFLICT',
      // Track 3 E3 — 1 governed terminal/fallthrough reason-evidence refusal
      // (one code, details.reason discriminator; 422).
      'PLACEMENT_REASON_INVALID',
      // Track 3 E4 — 1 replacement-linkage refusal (one code, details.reason
      // discriminator: predecessor_not_found | predecessor_not_terminal; 422).
      'PLACEMENT_REPLACEMENT_INVALID',
      // Track 4 T4-A1 — 1 start-context refusal: STARTED needs the assignment org
      // snapshot (company_id) to materialise the FORWARD ContractAssignment (422).
      'PLACEMENT_START_CONTEXT_REQUIRED',
      // Track 5 T5-P1 — 1 commercial-terms-required refusal (STARTED without the
      // actual commercial terms; 422). Atomic — zero mutation.
      'PLACEMENT_START_COMMERCIAL_TERMS_REQUIRED',
      // Track 3 E6 — 1 pipeline one-live-episode refusal (Q-2; 409). Both the
      // deterministic app-guard refusal and the exact-name race-floor translation.
      'PIPELINE_EPISODE_ALREADY_LIVE',
      // Track 3 E6 — 1 pre-flight reconciliation live/live refusal (A4, §5.2; 409).
      'PIPELINE_RECONCILE_LIVE_CONFLICT',
      'REQUISITION_EXTERNAL_IDENTITY_CONFLICT',
      'ASSIGNMENT_COMMERCIAL_REVISION_CONFLICT',
      // Slice #3 — Assignment-Extension forward-only refusal (422).
      'ASSIGNMENT_EXTENSION_NOT_FORWARD',
      // Track 7 / T7-P1 — the PermanentPlacement guarantee family (appended in order).
      'PERMANENT_PLACEMENT_NOT_FOUND',
      'PERMANENT_PLACEMENT_STATE_INVALID',
      'PERMANENT_PLACEMENT_GUARANTEE_WINDOW_INVALID',
      'PERMANENT_PLACEMENT_TERMS_REQUIRED',
      'PERMANENT_PLACEMENT_EXPOSURE_INVALID',
      'PERMANENT_PLACEMENT_ALREADY_EXISTS',
      // Track 7 / T7-P2 — falloff + remedy family (appended in order).
      'PERMANENT_PLACEMENT_FALLOFF_WINDOW_INVALID',
      'PERMANENT_PLACEMENT_FALLOFF_REASON_INVALID',
      'PERMANENT_PLACEMENT_REMEDY_INVALID',
      'PERMANENT_PLACEMENT_REMEDY_ALREADY_COMPLETED',
      'CONNECTOR_CONFIGURATION_INVALID',
      // Track 7 / T7-P3 — guarantee-term-versioning family (appended in order).
      'PERMANENT_PLACEMENT_TERMS_NOT_FOUND',
      'PERMANENT_PLACEMENT_TERMS_WINDOW_INVALID',
      'PERMANENT_PLACEMENT_TERMS_OVERLAP',
      'PERMANENT_PLACEMENT_TERMS_AMBIGUOUS',
      'PERMANENT_PLACEMENT_TERMS_IMMUTABLE',
      'SUBMITTALS_CLOSED',
      'SUBMITTAL_WINDOW_PASSED',
      'SUBMITTAL_LIMIT_REACHED',
      'TALENT_RESTRICTED_AT_CLIENT',
      'CLIENT_SUBMITTAL_ENGAGEMENT_POLICY_MISSING',
      'CLIENT_SUBMITTAL_ENGAGEMENT_INCOMPLETE',
      'CLIENT_SUBMITTAL_ENGAGEMENT_EVIDENCE_UNAVAILABLE',
      'CLIENT_SUBMITTAL_POLICY_INVALID',
      'SUBMITTAL_RTR_NOT_EXECUTED',
      'PIPELINE_QUALIFY_REQUIRES_RTR',
      'ENGAGEMENT_POLICY_SCHEMA_INVALID',
      'ENGAGEMENT_POLICY_NOT_ACTIVATABLE',
      'MICROSOFT_REAUTHORIZATION_REQUIRED',
      'COMMUNICATION_EMAIL_CONSENT_DENIED',
      'MICROSOFT_PROVIDER_NOT_CONFIGURED',
      'PIPELINE_SUBMIT_REQUIRES_SUBMITTAL',
      'SUBMITTAL_PIPELINE_LINK_INVALID',
      'SUBMITTAL_NO_LIVE_PIPELINE_EPISODE',
      'SUBMITTAL_DELIVERY_CHANNEL_INVALID',
      'SUBMITTAL_RESUME_SELECTION_REQUIRED',
      'SUBMITTAL_RESUME_SELECTION_INELIGIBLE',
      'OFFER_ALREADY_LIVE',
      'OFFER_ILLEGAL_TRANSITION',
      'COMMERCIAL_PROPOSAL_STATE_INVALID',
      'COMMERCIAL_PROPOSAL_SELF_APPROVAL',
      'COMMERCIAL_PROPOSAL_ALREADY_LIVE',
      // Requisition Lane 1-A — 1 initial-state authority gate refusal (403;
      // details.reason: establishment_authority_required | initial_state_not_allowed_for_mode).
      'REQUISITION_INITIAL_STATE_FORBIDDEN',
      'COMMUNICATION_INTERACTION_NOT_FOUND',
      'COMMUNICATION_USER_NOT_MAPPED',
      'COMMUNICATION_PROVIDER_NOT_CONFIGURED',
      // Requisition Lane 1-C — 1 submit-gate refusal: a client submittal against
      // a non-open (or absent) requisition (409; details.status carries the
      // current RecruitingStatus, null when the requisition is absent).
      'REQUISITION_NOT_OPEN',
      'COMMUNICATION_PROVIDER_USER_ALREADY_MAPPED',
      // COMM-B5 — call initiation. CALL_CONSENT_DENIED (403) is the STABLE
      // client-facing refusal for a non-allowed contacting-consent decision
      // (both an explicit denial and a fail-closed system failure surface as
      // this code; the denied-vs-failure distinction is retained in audit/logs
      // only). CALL_NOT_INITIABLE (422) covers business/precondition failures
      // that are not provider-not-configured or user-not-mapped (e.g. no dialable
      // number on file, an un-normalizable destination, a provider launch that
      // fails before ringing).
      'COMMUNICATION_CALL_CONSENT_DENIED',
      'COMMUNICATION_CALL_NOT_INITIABLE',
      // COMM-B8 — provider-reference capture: attaching a provider correlation id
      // that would REPLACE an already-populated field with a different value is a
      // 409 conflict (protects webhook-correlation integrity; convergent fills +
      // same-value re-attach are no-ops, never a conflict).
      'COMMUNICATION_PROVIDER_REFERENCE_CONFLICT',
      // Lane 2 / L2-A — pipeline transition optimistic-concurrency conflict (409).
      'PIPELINE_TRANSITION_CONFLICT',
      // Lane 2 / L2-C — disposition uniqueness (409), disposition authority/reason
      // invalid (422), and system-only COMPLETE (403).
      'PIPELINE_ALREADY_DISPOSITIONED',
      'PIPELINE_DISPOSITION_REASON_INVALID',
      'PIPELINE_COMPLETE_SYSTEM_ONLY',
      'PIPELINE_VOID_NOT_ALLOWED_FROM_STATE',
      'PIPELINE_VOID_HAS_ENGAGEMENT',
      'PIPELINE_VOID_HAS_DOWNSTREAM_ACTIVITY',
      'PIPELINE_PROVIDER_MAPPING_TARGET_INVALID',
      'PIPELINE_STAGE_REQUIRES_EVIDENCE',
      'CLIENT_SELECTION_SUBMITTAL_INVALID',
      'CLIENT_SELECTION_TRANSITION_CONFLICT',
      'INVALID_CLIENT_SELECTION_TRANSITION',
      'CLIENT_SELECTION_PROCESS_INVALID',
      'INTERVIEW_SESSION_TRANSITION_CONFLICT',
      'INVALID_INTERVIEW_SESSION_TRANSITION',
      'INTERVIEW_ROUND_EXISTS',
      'OFFER_CLIENT_SELECTION_NOT_SELECTED',
      'CLIENT_SELECTION_WITHDRAW_REASON_INVALID',
      'COMMERCIAL_PROPOSAL_STAGE_CONFLICT',
      // SKILL-TAX-1F-B2 — 3 platform skill-governance codes (appended in order).
      'SKILL_CONFLICT',
      'SKILL_PROPOSAL_NOT_PENDING',
      'SKILL_PROPOSAL_PAYLOAD_INVALID',
      // COMM-C4 (RCE-1) — 1 requisition-contact recipient fail-closed refusal
      // (Talent has no authoritative email1; 422).
      'COMMUNICATION_EMAIL_RECIPIENT_UNAVAILABLE',
      // COMM-C4 (RCE-1) — 1 requisition-contact draft context refusal (422;
      // details.reason: requisition_not_found | talent_not_associated_with_requisition).
      'COMMUNICATION_REQUISITION_CONTACT_CONTEXT_INVALID',
      'TALENT_CONTACT_CONTEXT_INVALID',
      // D-EMAIL-TPL-1 (ET-4) — 3 reusable email-template codes (404 / 409 / 422).
      'EMAIL_TEMPLATE_NOT_FOUND',
      'EMAIL_TEMPLATE_ALREADY_EXISTS',
      'EMAIL_TEMPLATE_INVALID_MERGE_TOKEN',
      'RTR_TEMPLATE_NOT_CONFIGURED',
      'RTR_TEMPLATE_CONFIGURATION_INVALID',
      'RTR_TEMPLATE_BINDING_MISSING',
      'RTR_PREVIEW_NOT_AVAILABLE',
      'OFFER_TRANSITION_CONFLICT',
      // COMM-C2B Amendment A1 (M365-SCHED-1) — Outlook scheduling (appended LAST).
      'MICROSOFT_SCHEDULING_UNRESOLVED',
      'MICROSOFT_MEETING_NOT_FOUND',
      'MICROSOFT_MEETING_NOT_ORGANIZER',
      'MICROSOFT_MEETING_VERSION_CONFLICT',
      'MICROSOFT_MEETING_NOT_SCHEDULING',
      'MICROSOFT_MEETING_ASSOCIATION_INVALID',
      'COMMUNICATION_MEETING_CONSENT_DENIED',
      'MICROSOFT_PROVIDER_ERROR',
      'MICROSOFT_SCHEDULING_IDEMPOTENCY_CONFLICT',
      'MICROSOFT_SCHEDULING_IN_PROGRESS',
      // IC-1 PR-1 (Amendment A1 §4) — cross-tenant invitation refusal (appended LAST).
      'EMAIL_UNAVAILABLE',
      'ESIGN_SERVICE_AUTH_UNAVAILABLE',
      // TIP-E2E INC-3 (directive §9, D6) — screening session lifecycle refusals.
      'SCREENING_SESSION_STATE_INVALID',
      'SCREENING_SESSION_VERSION_CONFLICT',
      // TIP-E2E INC-3 A1 (§B.6).
      'LLM_PROVIDER_NOT_CONFIGURED',
      'SCREENING_AI_UNAVAILABLE',
      'MEETING_ARTIFACT_ACCESS_UNAVAILABLE',
      // Talent Lifecycle R1–R5 Impl Directive v1.2 §2.4 (S1).
      'PIPELINE_QUALIFY_RTR_POLICY_UNRESOLVED',
      'SUBMITTAL_RTR_POLICY_UNRESOLVED',
      'TRANSACTION_CONFLICT_RETRYABLE',
      // Talent Lifecycle R1–R5 Impl Directive v1.2 §2.4 (S2).
      'REQUISITION_NOT_ADVANCEABLE',
      'REQUISITION_STATUS_TERMINAL',
      // v1.2 §7.2 (S4).
      'PIPELINE_EVIDENCE_INADMISSIBLE',
      // Remediation Directive v1.0 R2.
      'RTR_STAGE_NOT_ELIGIBLE',
      // Domain-Enforcement P3 §3.
      'TENANT_DOMAIN_UNAVAILABLE',
      // Domain-Enforcement P3 (P2b precedence).
      'DOMAIN_ALREADY_VERIFIED',
      'CCP_NOT_BOOTSTRAPPED',
      'COMMERCIAL_APPROVAL_REFUSED',
      'COMMERCIAL_CHANGE_REQUEST_CONFLICT',
      'COMMERCIAL_POLICY_UNAVAILABLE',
      'PLATFORM_LAST_OWNER',
      'USAGE_ROLLUP_NOT_RECONCILED',
      'COMMERCIAL_CATALOG_CONFLICT',
      'SIGNER_ACCESS_CODE_REQUIRED',
      'SIGNER_ACCESS_CODE_LOCKED',
      // Feature-Parity §1.9 — recipient identity verification (403 / 423 / 503).
      'SIGNER_IDENTITY_VERIFICATION_REQUIRED',
      'SIGNER_IDENTITY_VERIFICATION_LOCKED',
      'ESIGN_IDENTITY_VERIFICATION_UNAVAILABLE',
      // CONTACTS-1 — soft-deleted contact refused as a new link target.
      'CONTACT_DELETED',
      // SUBDOMAIN-1 — an organization's Aramo address not available (409).
      'TENANT_SUBDOMAIN_UNAVAILABLE',
      'ORG_SERVICE_UNAVAILABLE',
      // Phase 3 (LOCKED) R-8 / R-2…R-4 — the organization Microsoft 365 connection (503 / 409).
      'ORG_MICROSOFT_NOT_AVAILABLE',
      'ORG_MICROSOFT_CONFLICT',
      // Documents-Service Amendment A1 (LOCKED) A1-2 — the approved-template contract is unavailable (503).
      'DOCUMENTS_SERVICE_UNAVAILABLE',
      // Documents Amendment A3 (LOCKED) A3-5 — the ATS privacy read API is unavailable (503).
      'ATS_SERVICE_UNAVAILABLE',
      // D-7(b) (LOCKED) R-2 / R-5, PO ruling H1 — auth-service's sign-in link contracts are unavailable (503).
      'AUTH_SERVICE_UNAVAILABLE',
      'SIGN_SERVICE_UNAVAILABLE',
      // COMMERCE-OWNER-1 (LOCKED) R-2 / R-3 — a commerce contract is unavailable (503).
      'COMMERCE_SERVICE_UNAVAILABLE',
    ]);
  });
});

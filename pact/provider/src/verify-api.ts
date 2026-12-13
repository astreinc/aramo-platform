import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';

import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { Test, type TestingModule } from '@nestjs/testing';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import { Client } from 'pg';
import { Verifier } from '@pact-foundation/pact';
import { afterAll, beforeAll, describe, it, vi } from 'vitest';
import {
  exportSPKI,
  generateKeyPair,
  SignJWT,
  type CryptoKey,
  type KeyObject,
} from 'jose';
import { AppModule } from '@aramo/ats-service';
import { EFFECTIVE_AUTHORIZATION_RESOLVER } from '@aramo/auth';
import { SECRETS_MANAGER_PORT, SECRETS_MANAGER_WRITER } from '@aramo/integration';
// ADR-0024 PR-4a — the /v1/pipelines + /v1/sourcing/pipeline replays now RETRIEVE
// the lifecycle package and fail closed without it, so the verifier publishes one
// for its tenant. The module-boundary wall forbids importing the apps/ats-service test
// helper across projects, so this uses @aramo-scope imports + an inline publish;
// a default-ALLOW package suffices (the interactions assert the view, not the
// provenance record) — the six-state matrix is the apps/ats-service seed DATA.
import { PolicyStore, PrismaService as PolicyStorePrismaService } from '@aramo/policy-store';
import { checksumDefinition } from '@aramo/client-submittal-policy';
// PC-6 — resume mock-infra: overrideProvider(Class) needs the concrete class
// (Gate-5 eslint amendment). Backends only; controllers stay live-verified.
import { ObjectStorageService } from '@aramo/object-storage';
import { ResumeParserService } from '@aramo/resume-parse';
// PC-7c — Symbol()-keyed ports the tenant-user lifecycle injects. Overriding a
// Symbol token requires the token itself (Gate-5 eslint amendment). MAILER_PORT
// is a plain string ('MAILER_PORT'), overridden by string literal below.
import { TENANT_COGNITO_PORT, AUDIT_FINANCIALS_GATE } from '@aramo/identity';
// Recruiting-Journey §5/§27 (email→CONTACT) — the recruiter email send replays the REAL
// provider-backed path. Both overridable symbols are LIB exports (no apps/ats-service-internal
// import; the module-boundary wall is honoured): MICROSOFT_GRAPH_PORT (string token) fakes
// the network Graph calls and DelegatedAuthorizationService (concrete lib class) fakes the
// bound-recruiter token resolution so no OAuth/token-store/provider-identity fixture is
// needed. The config resolver + consent gate + recipient resolver + pipeline + evidence
// store all stay REAL, exercising the legal send→evidence→no_contact→contacted convergence.
import { MICROSOFT_CALENDAR_PORT, MICROSOFT_GRAPH_PORT, DelegatedAuthorizationService } from '@aramo/microsoft-graph';
// M5 PR-9 §4.2 — hashCanonicalizedBody imported for idempotency
// replay/conflict state-handlers. The same hash function the controllers
// use computes the request_hash that the seeded IdempotencyKey row must
// match for replay; the conflict state-handler seeds an intentionally
// different hash. Single source of truth keeps the hash semantics
// aligned between seed + lookup.
import { hashCanonicalizedBody } from '@aramo/common';
import {
  ESIGN_S2S_SIGNATURE_HEADER,
  ESIGN_S2S_TIMESTAMP_HEADER,
  signEsignServiceRequest,
} from '@aramo/documents-contracts';

import { PactConfigurableResolver } from './auth-helpers.js';
import { TI_STUB_CLIENT_ID, TI_STUB_CLIENT_SECRET, TiStub, tiReferencePath, tiRefusal } from './support/ti-stub.js';

// M5 PR-6 §4.14 — string-DI-token literals overridden so the verify
// harness doesn't need real Anthropic API + AWS Secrets Manager +
// SES/SendGrid wiring. The strings here match the const values in
// libs/ai-draft/src/lib/providers/tokens.ts and libs/selection/src/lib/
// delivery/tokens.ts respectively. Per Ruling 13: provider verification
// with mocked adapters is the supported test posture for substrate
// that crosses external-service boundaries.
const PACT_DRAFT_PROVIDER_TOKEN = 'DRAFT_PROVIDER_TOKEN';
const PACT_DELIVERY_PROVIDER_TOKEN = 'DELIVERY_PROVIDER_TOKEN';

// PR-14 §4.7 + Amendment v1.0 §2 + PR-15 §4.2/§4.3 + M3 PR-8 §4.7 —
// Pact provider verifier for apps/ats-service.
//
// Scope:
//   - PR-14: ingestion-consumer (2 interactions) + prohibited-source-type
//     (1 interaction)
//   - (retired) tenant-console-consumer formerly contributed 5 consent
//     interactions (PR-15 §4.2, F10). Suite deleted in the console-FE
//     retirement (PO-attested dead surface); its two consumer-agnostic
//     given-states survive below, driven by the ats-web consent reads
//     (PC-7a).
//   - (retired) the thin recruiter consumer formerly contributed 23
//     consent + 4 match-list interactions plus the selection / submittal
//     / examination / outreach surface. Its pact was removed in the
//     Architecture-Realignment thin-consumer retirement; the dead consent,
//     selection, match-list and submittal state handlers + fixtures it
//     drove were deleted in the backlog-item-2 prune (directive + v1.1
//     amendment). 'a recruiter token' / 'no valid token' are retained
//     (still exercised by live examination / portal-thin pacts).
//   - M3 PR-9 §4.8: portal-thin (5 interactions; profile happy + 403 +
//     401, consent happy + 403). Portal fixtures seed the ATS TalentRecord.
//     New ingestion JWT signed for the consent-403 case.
//
// Migration set (per Gate 5 §4.7 inspection + PR-15 §3 + M3 PR-8 §4.7):
// consent + ingestion + examination init + examination live-list index +
// job-domain init. Examination + job-domain migrations are added by M3
// PR-8 so the match-list state handler can seed Requisition + ranked
// TalentJobExamination rows the new endpoint serves. The API-side
// AuthModule is a pure JWT validator with zero Prisma queries; identity /
// auth / auth-storage / common are NOT required. ConsentAuditEvent (audit
// schema) is created by the consent migration, which the decision-log
// interactions rely on.
//
// Auth — PR-14 Amendment §2.2: inline JWT signing with the production
// issuer 'Aramo Core Auth' so JwtAuthGuard accepts the token. Mirrors
// libs/consent/src/tests/cookie-auth.integration.spec.ts. The signing
// key is generated fresh at bootstrap; the public key is fed back via
// AUTH_PUBLIC_KEY before AppModule init.
//
// Request filter:
//   - ats-web (and formerly tenant-console-consumer) pacts ship Cookie:
//     aramo_access_token=eyJfake.access.token — rewritten to the real
//     JWT cookie.
//   - the retired thin-consumer pacts shipped Authorization: Bearer
//     eyJfake.token — rewritten to a real Bearer JWT. The literal
//     'Bearer not-a-jwt' was intentionally NOT rewritten so JwtAuthGuard
//     returns INVALID_TOKEN 401. (Both branches are now unexercised.)
//
// Run condition: ARAMO_RUN_PACT_PROVIDER=1 gating. Invoke via
// `npm run pact:provider`.

type SignKey = CryptoKey | KeyObject;

const ROOT = resolve(__dirname, '../../..');
const CONSENT_MIGRATION = resolve(
  ROOT,
  'libs/consent/prisma/migrations/20260429164414_initial_consent_schema/migration.sql',
);
// Step-5 consent re-key: renames TalentConsentEvent.talent_id → talent_record_id
// (a returned-shape change), so the migration must be registered here + the
// seedConsentEvent INSERT column below updated, or provider verification 500s.
const CONSENT_REKEY_MIGRATION = resolve(
  ROOT,
  'libs/consent/prisma/migrations/20260630170000_rekey_consent_to_talent_record/migration.sql',
);
const INGESTION_INIT_MIGRATION = resolve(
  ROOT,
  'libs/ingestion/prisma/migrations/20260516130715_init_ingestion_model/migration.sql',
);
const INGESTION_SURFACE_MIGRATION = resolve(
  ROOT,
  'libs/ingestion/prisma/migrations/20260516183528_add_skill_surface_forms/migration.sql',
);
// T2-2a additive — resolved_talent_id + resolution_method columns + the new
// ResolutionMethod enum. Without this migration, IngestionRepository.createPayload's
// Prisma RETURNING * fails because the generated client expects the new columns
// (the additive applied to schema.prisma forces the Prisma client to read them),
// surfacing as a 500 INTERNAL_ERROR on the ingestion-consumer pacts.
const INGESTION_T2_ADDITIVE_MIGRATION = resolve(
  ROOT,
  'libs/ingestion/prisma/migrations/20260603160100_add_resolved_talent_id_to_raw_payload_reference/migration.sql',
);
// Step 4b additive — resolved_cluster_id. Same RETURNING * reason as the
// T2-2a additive above: the regenerated ingestion client expects the column,
// so createPayload's RETURNING * 500s on the ingestion-consumer pacts without
// this migration applied.
const INGESTION_4B_ADDITIVE_MIGRATION = resolve(
  ROOT,
  'libs/ingestion/prisma/migrations/20260630120000_add_resolved_cluster_id_to_raw_payload_reference/migration.sql',
);
// Fix-Slice-2 additive — resolved_subject_id. Same RETURNING * reason: the
// regenerated ingestion client expects the column, so createPayload's
// RETURNING * 500s on the ingestion-consumer pacts without this migration.
const INGESTION_FS2_ADDITIVE_MIGRATION = resolve(
  ROOT,
  'libs/ingestion/prisma/migrations/20260704120000_add_resolved_subject_id_to_raw_payload_reference/migration.sql',
);
// Fix-Slice-Final-Drop — drops the husk resolved_talent_id (added then dropped;
// the regenerated ingestion client no longer selects it, so createPayload's
// RETURNING * must not encounter it).
const INGESTION_FS2_DROP_MIGRATION = resolve(
  ROOT,
  'libs/ingestion/prisma/migrations/20260704160000_drop_resolved_talent_id_from_raw_payload_reference/migration.sql',
);
// Cold-Ingest Extraction additive above: extraction_done_at + extraction_attempts.
// The regenerated ingestion client selects both columns, so createPayload's
// RETURNING * 500s on the ingestion-consumer pacts without this migration.
const INGESTION_EXTRACTION_MARKER_MIGRATION = resolve(
  ROOT,
  'libs/ingestion/prisma/migrations/20260704180000_add_extraction_marker_to_raw_payload_reference/migration.sql',
);
// TR-2a-B1 source_class additive above: the regenerated ingestion client selects
// source_class, so createPayload's RETURNING * 500s on the ingestion-consumer
// pacts without this migration applied.
const INGESTION_SOURCE_CLASS_MIGRATION = resolve(
  ROOT,
  'libs/ingestion/prisma/migrations/20260706170000_add_source_class_to_raw_payload_reference/migration.sql',
);
// TR-2a-B2 declared_name additive: the regenerated ingestion client selects it,
// so createPayload's RETURNING * 500s on the ingestion-consumer pacts without
// this migration applied.
const INGESTION_DECLARED_NAME_MIGRATION = resolve(
  ROOT,
  'libs/ingestion/prisma/migrations/20260706190000_add_declared_name_to_raw_payload_reference/migration.sql',
);
// TR-2a-B2 ResolutionMethod enum value add (confirmed_anchor_match). Keeps the
// DB enum in step with the regenerated client's widened type.
const INGESTION_CONFIRMED_METHOD_MIGRATION = resolve(
  ROOT,
  'libs/ingestion/prisma/migrations/20260706210000_add_confirmed_anchor_match_to_resolution_method/migration.sql',
);
const EXAMINATION_INIT_MIGRATION = resolve(
  ROOT,
  'libs/examination/prisma/migrations/20260517200000_init_examination_model/migration.sql',
);
const EXAMINATION_LIVE_LIST_MIGRATION = resolve(
  ROOT,
  'libs/examination/prisma/migrations/20260521120000_add_live_list_index/migration.sql',
);
// M4 PR-5 §4.10 — ExaminationOverride table + absolute-immutability trigger
// migration; required so the override-create state handlers can seed the
// referenced TalentJobExamination row and persist override rows at request
// time.
const EXAMINATION_OVERRIDE_MIGRATION = resolve(
  ROOT,
  'libs/examination/prisma/migrations/20260523180000_add_examination_override/migration.sql',
);
const JOB_DOMAIN_INIT_MIGRATION = resolve(
  ROOT,
  'libs/job-domain/prisma/migrations/20260519100000_init_job_domain_model/migration.sql',
);
// T1-a — drop the retired job_domain.Requisition table + enum (Job +
// GoldenProfile remain). Provider states seed requisition.Requisition instead.
const JOB_DOMAIN_DROP_REQUISITION_MIGRATION = resolve(
  ROOT,
  'libs/job-domain/prisma/migrations/20260801130000_drop_job_domain_requisition/migration.sql',
);
// The retired pre-Talent entity schema is gone; no provider state seeds or
// reads it, so its init migration is no longer applied.
// 4e-selection-key — selection.talent_id now references
// talent_record.TalentRecord.id, so the selection-create provider state
// (seedSelectionBasics) seeds a TalentRecord. The column-mutating
// talent-record migrations (whole files; pg parses them natively).
const TALENT_RECORD_MIGRATIONS = [
  'libs/talent-record/prisma/migrations/20260602120000_init_talent_record_model/migration.sql',
  'libs/talent-record/prisma/migrations/20260603020000_add_core_talent_link_to_talent_record/migration.sql',
  'libs/talent-record/prisma/migrations/20260603140100_add_import_batch_id_to_talent_record/migration.sql',
  'libs/talent-record/prisma/migrations/20260615000000_talent_stated_fields/migration.sql',
  'libs/talent-record/prisma/migrations/20260630140000_overlay_fold_cluster_id/migration.sql',
  // 4e-rest — drops the retired identity-link column (must run last so the
  // provider schema matches the regenerated Prisma client, which no longer projects it).
  'libs/talent-record/prisma/migrations/20260701120000_drop_core_talent_id/migration.sql',
  // Gate-1 G1-A — adds work_authorization (regenerated client projects it).
  'libs/talent-record/prisma/migrations/20260702120000_add_work_authorization_to_talent_record/migration.sql',
  // Promotion Gate Slice-B1 — the reconcile projection tables
  // (talent_record_field_provenance + talent_record_reconcile_contradiction). The
  // TI-1D-B field-state read model JOINS field_provenance for evidence linkage.
  'libs/talent-record/prisma/migrations/20260705130000_add_reconcile_projection_tables/migration.sql',
  // TR-2a-B3a (DDR-3 §3) — adds record_status / superseded_by_record_id /
  // superseded_at (the regenerated client projects them; the provider schema
  // must carry them or every TalentRecord read 500s). COUPLING FLAG: this file
  // is the TR-2a↔Pact coupling point — whichever of the TR-2a track / a
  // concurrent pact-consumer track lands SECOND rebases this list onto the other.
  'libs/talent-record/prisma/migrations/20260706210000_tr2a_b3a_talent_record_supersession/migration.sql',
  // B1+B2 — title + country columns (regenerated client projects them; the
  // provider schema must carry them or every TalentRecord read 500s).
  'libs/talent-record/prisma/migrations/20260910130000_add_talent_title_and_country/migration.sql',
  // TALENT-INTEL-1 TI-1D-A — talent_profile_field_state table (control state). The
  // TI-1D-B field-state read pact SELECTs it; the provider schema must carry it.
  'libs/talent-record/prisma/migrations/20260917120000_talent_intel_1d_a_profile_field_state/migration.sql',
  // TALENT-INTEL-1 TI-1D-B — resolution_status / resolution_reason / proposed_value
  // columns; the field-state read model projects them (500s without this migration).
  'libs/talent-record/prisma/migrations/20260918120000_talent_intel_1d_b_field_resolution/migration.sql',
  // Search PR-2 — the talent_resume_text table (+ generated tsvector + GIN).
  // TALENT-INTEL-1 TI-1H adds the per-edition resume-text READ pact
  // (GET :id/resume-editions/:editionId/text), whose provider state seeds a
  // talent_resume_text row — so the table (and its later column/uniqueness
  // migrations) must exist in the provider schema. Applied after TalentRecord
  // exists (init above) since the FK targets TalentRecord(id).
  'libs/talent-record/prisma/migrations/20260609130000_search_pr2_resume_text/migration.sql',
  // TI-1D-C — resume_edition_id column on talent_resume_text.
  'libs/talent-record/prisma/migrations/20260919120000_talent_intel_1d_c_resume_text_edition/migration.sql',
  // TI-1H — edition-aware uniqueness (drops UNIQUE(talent_record_id), adds the
  // per-edition key + the partial-unique transient key).
  'libs/talent-record/prisma/migrations/20260920160000_talent_intel_1h_resume_text_edition_history/migration.sql',
  // ATI-SEP-1 A2/A3 — phone_cell_normalized (create/update write it) + the
  // TalentEventOutbox written in every TalentRecord create/update/delete txn.
  'libs/talent-record/prisma/migrations/20261024130000_ati_sep_1_talent_event_outbox_phone_normalized/migration.sql',
].map((p) => resolve(ROOT, p));
// PR-A1b §4 sweep — entitlement schema applied for the pact verifier so
// the portal-thin pact interactions (5 interactions traversing the now
// class-level @RequireCapability('portal') gate) can pass through
// EntitlementGuard.
// T8-CONNECTOR-A — connector connection schema for the ats-web connector-
// management interactions (IntegrationController is @RequireCapability('ats')).
const INTEGRATION_INIT_MIGRATION = resolve(
  ROOT,
  'libs/integration/prisma/migrations/20260814170000_init_integration_connection/migration.sql',
);
// L1-D3-A — external-lifecycle-authority schema (creates RequisitionLifecycleMapping
// + the RequisitionLifecycleAuthorityMode enum) and the versioned mapping-set
// substrate (creates RequisitionLifecycleMappingSet, adds disposition /
// mapping_set_id + the R4 CHECK). Registered here (the curated init list does NOT
// auto-pick-up) so a mapping-admin consumer interaction can read/activate mapping
// sets. Applied AFTER the connection init (the mapping FKs the connection) and IN
// ORDER (the mapping-set migration ALTERs the table the authority migration creates).
const INTEGRATION_LIFECYCLE_AUTHORITY_MIGRATION = resolve(
  ROOT,
  'libs/integration/prisma/migrations/20260826120000_external_lifecycle_authority/migration.sql',
);
const INTEGRATION_MAPPING_SET_MIGRATION = resolve(
  ROOT,
  'libs/integration/prisma/migrations/20260827150000_l1d3a_mapping_set_versioning/migration.sql',
);
const ENTITLEMENT_INIT_MIGRATION = resolve(
  ROOT,
  'libs/entitlement/prisma/migrations/20260601120000_init_entitlement_model/migration.sql',
);
const COMMUNICATIONS_INIT_MIGRATION = resolve(
  ROOT,
  'libs/communications/prisma/migrations/20260825120000_init_communications/migration.sql',
);
// COMM-C2B — SEPARATE consts (a single resolve() per path; never extra args — a
// 2nd/3rd resolve() arg would concatenate into one nested path → ENOTDIR).
const COMMUNICATIONS_C2B_MIGRATION = resolve(
  ROOT,
  'libs/communications/prisma/migrations/20260905130000_comm_c2b_provider_identity_email_tenant/migration.sql',
);
const COMMUNICATIONS_C2B_MEETING_MIGRATION = resolve(
  ROOT,
  'libs/communications/prisma/migrations/20260905140000_comm_c2b_meeting_channel/migration.sql',
);
// COMM-C4 — SEPARATE const (single resolve() arg; a 2nd arg would concatenate
// into one nested path → ENOTDIR, per the warning above).
const COMMUNICATIONS_C4_MIGRATION = resolve(
  ROOT,
  'libs/communications/prisma/migrations/20260921170000_comm_c4_email_content_capture/migration.sql',
);
// D-EMAIL-TPL-1 (ET-1) — reusable email templates. SEPARATE const + apply-list
// entry (never an extra resolve() arg — ENOTDIR).
const COMMUNICATIONS_EMAIL_TEMPLATE_MIGRATION = resolve(
  ROOT,
  'libs/communications/prisma/migrations/20260928140000_email_template/migration.sql',
);
// D-EMAIL-TPL-1 (ET-8) — CommunicationInteraction template provenance. SEPARATE
// const (single resolve() arg — a 2nd arg would concatenate → ENOTDIR).
const COMMUNICATIONS_TEMPLATE_PROVENANCE_MIGRATION = resolve(
  ROOT,
  'libs/communications/prisma/migrations/20260929120000_comm_interaction_template_provenance/migration.sql',
);
// Recruiting-Journey §16 — CommunicationInteraction attested-response evidence
// (nullable integration_connection_id, evidence_authority enum, `recorded` status,
// `other` channel). SEPARATE const (single resolve() arg — a 2nd arg to the const
// above concatenated the two relative paths into one nested path → ENOTDIR, which
// crashed the whole apps/ats-service provider verification before any interaction ran).
const COMMUNICATIONS_ATTESTED_RESPONSE_MIGRATION = resolve(
  ROOT,
  'libs/communications/prisma/migrations/20261006160000_recruiting_journey_attested_response_evidence/migration.sql',
);
// M365-SCHED-1 A1 — Outlook scheduling persistence. SEPARATE const (single resolve()
// arg — a 2nd arg concatenates the two relative paths into one nested path → ENOTDIR,
// which crashed the whole apps/ats-service provider verification before any interaction ran).
const COMMUNICATIONS_SCHEDULING_MIGRATION = resolve(
  ROOT,
  'libs/communications/prisma/migrations/20261010120000_m365_sched_1_scheduling_persistence/migration.sql',
);
// M365-SCHED-1 A1 PR#918 final pass — mutation fence + fingerprint. SEPARATE const
// (single resolve() arg — a 2nd arg concatenates → ENOTDIR).
const COMMUNICATIONS_MUTATION_FENCE_MIGRATION = resolve(
  ROOT,
  'libs/communications/prisma/migrations/20261011120000_m365_sched_1_mutation_fence_and_fingerprint/migration.sql',
);
// M365-SCHED-1 A1 PR#918 reconciliation pass — durable mutation intent (pending
// operation + target window) so recovery verifies provider truth. SEPARATE const
// (single resolve() arg — a 2nd arg concatenates → ENOTDIR).
const COMMUNICATIONS_RECONCILIATION_MIGRATION = resolve(
  ROOT,
  'libs/communications/prisma/migrations/20261012120000_m365_sched_1_reconciliation_intent/migration.sql',
);
// TIP-E2E INC-3 A1-4 — additive: CommunicationSubjectType 'screening_session'
// and MeetingSchedulingOperation.requisition_id nullable (screening meetings only).
const COMMUNICATIONS_INC3_A1_SCREENING_MEETINGS_MIGRATION = resolve(
  ROOT,
  'libs/communications/prisma/migrations/20261016140000_inc3_a1_screening_meetings/migration.sql',
);
// Talent Lifecycle R1–R5 Impl Directive v1.2 §7.7 (S4) — the 2 additive communications
// migrations: the response_confirmed disposition value (its own migration — an enum value cannot
// be used in the transaction that adds it) and the nullable source_interaction_id column.
const COMMUNICATIONS_S4_RESPONSE_CONFIRMED_MIGRATION = resolve(
  ROOT,
  'libs/communications/prisma/migrations/20261021100000_s4_disposition_response_confirmed/migration.sql',
);
const COMMUNICATIONS_S4_SOURCE_INTERACTION_MIGRATION = resolve(
  ROOT,
  'libs/communications/prisma/migrations/20261021100100_s4_interaction_source_interaction_id/migration.sql',
);
// PR-A1c §4 sweep — metering schema applied because every selection +
// submittal state-transition write method (the methods the pact provider
// formerly exercised through the retired thin-consumer pacts) now emits
// an in-tx UsageEvent INSERT in the same $transaction array.
const METERING_INIT_MIGRATION = resolve(
  ROOT,
  'libs/metering/prisma/migrations/20260601150000_init_metering_model/migration.sql',
);
// M4 PR-1 + PR-3 — evidence + submittal migrations applied so the
// submittal-create pact verification can seed an examination (via
// seedSubmittalFixture below), trigger the SubmittalController which
// calls buildPackage (writes evidence schema) and then writes the
// submittal record (selection schema).
const EVIDENCE_INIT_MIGRATION = resolve(
  ROOT,
  'libs/evidence/prisma/migrations/20260522090000_init_evidence_model/migration.sql',
);
const SUBMITTAL_INIT_MIGRATION = resolve(
  ROOT,
  'libs/submittal/prisma/migrations/20260523120000_init_submittal_model/migration.sql',
);
// M4 PR-7 §4.9 — submittal revoke migration: extends SubmittalState
// with 'revoked', adds revoked_at / revoked_by / revocation_justification
// columns, and rewrites the column-scoped trigger function to encode
// both Transition A (draft→submitted) and Transition B (submitted→
// revoked). Required by the submittal-revoke pact verification so the
// state handlers can transition rows to 'submitted' / 'revoked' via
// raw SQL (the column-scoped trigger validates each transition).
const SUBMITTAL_REVOKE_MIGRATION = resolve(
  ROOT,
  'libs/submittal/prisma/migrations/20260523200000_add_submittal_revoke/migration.sql',
);
// M5 PR-8b1 §4.9 — TalentSubmittalEvent event-log substrate (enum +
// table + intra-schema FK + absolute-immutability trigger). Applied
// AFTER the submittal init + revoke migrations so the FK on
// TalentSubmittalRecord resolves. Substrate-only PR — no state
// handlers consume it yet (PR-8b2+ wires appendEvent into the
// existing repository write methods).
const SUBMITTAL_EVENT_LOG_MIGRATION = resolve(
  ROOT,
  'libs/submittal/prisma/migrations/20260526140602_add_submittal_event_log/migration.sql',
);
// M5 PR-8b2 §4.13 — submittal canonical rename + cutover migration.
// Replaces M4's 2-value subset (draft, submitted) plus PR-7's revoked
// sibling with the canonical 5-state machine (created -> handoff_draft
// -> ready_for_review -> submitted_to_client -> confirmed + revoked
// sibling). Closes F37. Applied AFTER the event-log substrate so the
// pre-rename event-log integrity is preserved across the rename.
// Required by the M5 PR-8b2 pact verification so the state handlers
// can transition rows to the canonical states via raw SQL (the
// rewritten 5-state-matrix trigger validates each transition).
const SUBMITTAL_RENAME_MIGRATION = resolve(
  ROOT,
  'libs/submittal/prisma/migrations/20260527000000_rename_submittal_state_canonical/migration.sql',
);
// M4 PR-3 — talent-evidence migration applied so the buildPackage
// rate_expectation lookup can find a TalentRateExpectation row when the
// optional rate_expectation_id is supplied (the pact happy-path body
// does NOT supply one, but the migration is harmless to apply).
const TALENT_EVIDENCE_INIT_MIGRATION = resolve(
  ROOT,
  'libs/talent-evidence/prisma/migrations/20260519170000_init_talent_evidence_model/migration.sql',
);
// TR-7 B1 — TalentEducationEntry + TalentCertificationEntry. The regenerated
// talent-evidence client knows these models; the examine reconcile (Step 4b) reads
// them, so the tables must exist or examine-exercising provider states 500.
const TALENT_EVIDENCE_TR7_MIGRATION = resolve(
  ROOT,
  'libs/talent-evidence/prisma/migrations/20260714120000_tr7_b1_education_certification/migration.sql',
);
const TALENT_EVIDENCE_HF1_MIGRATION = resolve(
  ROOT,
  'libs/talent-evidence/prisma/migrations/20260915120000_hf1_resume_provenance/migration.sql',
);
const TALENT_EVIDENCE_HF2_MIGRATION = resolve(
  ROOT,
  'libs/talent-evidence/prisma/migrations/20260915170000_hf2_experience_intelligence/migration.sql',
);
const TALENT_EVIDENCE_1G_MIGRATION = resolve(
  ROOT,
  'libs/talent-evidence/prisma/migrations/20260915180000_skill_tax_1g_canonical_reconciliation/migration.sql',
);
// TALENT-INTEL-1 TI-1A resume-edition substrate (TalentResumeEdition /
// TalentResumeDefault). Required so the TI-1D-C resume-editions pact interactions
// (GET/POST/PUT) can read/write editions against the provider DB.
const TALENT_EVIDENCE_TI1A_MIGRATION = resolve(
  ROOT,
  'libs/talent-evidence/prisma/migrations/20260916120000_talent_intel_1a_resume_edition/migration.sql',
);
// TALENT-INTEL-1 TI-1F-A — the ResumeExtractionDraft review-artifact table
// (additive new table + two enums; pre-confirmation review state).
const TALENT_EVIDENCE_TI1FA_MIGRATION = resolve(
  ROOT,
  'libs/talent-evidence/prisma/migrations/20260919120000_talent_intel_1f_a_resume_extraction_draft/migration.sql',
);
// TALENT-INTEL-1 TI-1G — the work-authorization temporal columns (asserted_at /
// effective_from / effective_to / expires_at); additive ALTER on
// TalentWorkAuthorization, applied after TI-1F-A.
const TALENT_EVIDENCE_TI1G_MIGRATION = resolve(
  ROOT,
  'libs/talent-evidence/prisma/migrations/20260920140000_talent_intel_1g_work_authorization_temporal/migration.sql',
);
// DOC-1a — the canonical documents schema (Document + Revision + Artifact +
// Association + Type + Event); applied BEFORE talent-evidence init because the
// DOC-1b writers/backfill target it.
const DOCUMENTS_INIT_MIGRATION = resolve(
  ROOT,
  'libs/documents/prisma/migrations/20260921180000_init_documents_model/migration.sql',
);
// DOC-2 — Templates + TemplateVersion + fields + assets + DocumentRequirement +
// Packets; adds the FKs onto the DOC-1a template_version_id columns; applied
// AFTER the documents init migration.
const DOCUMENTS_DOC2_MIGRATION = resolve(
  ROOT,
  'libs/documents/prisma/migrations/20260922130000_doc2_templates_rendering_requirements/migration.sql',
);
// DOC-TEMPLATE-ADMIN-RTR-1 — additive TemplateVersion columns (activated_by +
// content_fingerprint + previewed_fingerprint) + the one-DRAFT partial unique index.
// Changes the returned TemplateVersion shape, so it is registered (CLAUDE.md law);
// applied AFTER DOC-2. (The 20261004120000 RTR-TEMPLATE-1 default-template backfill is
// a DATA-only seed — no shape change — and depends on the unregistered DOC-5 RTR
// DocumentType seed, so it is intentionally NOT registered.)
const DOCUMENTS_TEMPLATE_ADMIN_MIGRATION = resolve(
  ROOT,
  'libs/documents/prisma/migrations/20261009120000_doc_template_admin_rtr_1_version_admin/migration.sql',
);
// Document Templates slice 1 (B1) — additive nullable TemplateVersion.internal_notes
// (≤500 CHECK). Changes the returned TemplateVersion shape → registered; after the
// DOC-TEMPLATE-ADMIN-RTR-1 migration.
const DOCUMENTS_TEMPLATE_INTERNAL_NOTES_MIGRATION = resolve(
  ROOT,
  'libs/documents/prisma/migrations/20261016160000_doc_template_version_internal_notes/migration.sql',
);
// Multi-Provider E-Sign §F — widens the DocumentArtifact role CHECK with
// PROVIDER_COMPLETION_EVIDENCE (a returned artifact_role value) → registered.
const DOCUMENTS_PROVIDER_EVIDENCE_MIGRATION = resolve(
  ROOT,
  'libs/documents/prisma/migrations/20261018140000_provider_completion_evidence_role/migration.sql',
);
// DOC-TEMPLATE-LIB-1 T-1 (ADR-0034) — DocumentTemplate owner_scope/products/withdraw_*
// + nullable tenant_id (template + version), TenantTemplateSelection, TemplateVariable
// catalog seed. Changes the returned DocumentTemplate shape (the regenerated client
// SELECTs the new columns) → registered (CLAUDE.md law); after the provider-evidence
// migration. Depends only on DOC-2 objects.
const DOCUMENTS_DOCLIB_T1_MIGRATION = resolve(
  ROOT,
  'libs/documents/prisma/migrations/20261021120000_doclib_t1_template_ownership_foundation/migration.sql',
);
// DOC-TEMPLATE-LIB-1 T-3 (§4.3) — the organization.* TemplateVariable catalog rows
// (additive data, products ATS+SIGN). Registered so the provider DB carries the same
// variable catalog the platform catalog routes return; after T-1 (needs TemplateVariable).
// (The T-3 RTR conversion 20261021140100_doclib_t3_rtr_platform_default is a DATA-only
// migration with no shape change that depends on the unregistered DOC-5 RTR DocumentType
// seed and the identity sentinel — it is intentionally NOT registered, the same rule as
// the 20261004120000 RTR backfill above.)
const DOCUMENTS_DOCLIB_T3_VARIABLES_MIGRATION = resolve(
  ROOT,
  'libs/documents/prisma/migrations/20261021140000_doclib_t3_organization_template_variables/migration.sql',
);
// Pipeline & RTR Recon Remediation Directive v1.0 R2 (DEF-12) — the Document status CHECK gains
// DECLINED (a returned status value) → registered; after the DOC-TEMPLATE-LIB-1 documents migrations (re-sequenced to 20261021170000 on merge).
const DOCUMENTS_R2_DECLINED_MIGRATION = resolve(
  ROOT,
  'libs/documents/prisma/migrations/20261021170000_r2_document_status_declined/migration.sql',
);
// ORG-UX-1 (LOCKED §5.1/§5.3) — DocumentTemplate.adopted_from_{template,version}_id +
// TenantTemplateSelection.legacy_platform (ADD-not-rename). Changes the returned
// DocumentTemplate / selection shapes (the regenerated client SELECTs the new columns) →
// registered (CLAUDE.md law); after R2. Its T-A data block skips without identity.Tenant.
const DOCUMENTS_ORG_UX_1_MIGRATION = resolve(
  ROOT,
  'libs/documents/prisma/migrations/20261022130000_org_ux_1_template_adoption_and_legacy_selection/migration.sql',
);
// M-A6 (LOCKED) §3.4/§4 — the TemplateFieldDefinition immutability trigger (refuses
// insert/update/delete unless the parent TemplateVersion is DRAFT). Registered per the
// amendment; after ORG-UX-1 (it only needs the DOC-2 tables).
const DOCUMENTS_M_A6_FIELD_DEFINITION_IMMUTABILITY_MIGRATION = resolve(
  ROOT,
  'libs/documents/prisma/migrations/20261028110000_doc_template_field_definition_immutability/migration.sql',
);
// TEMPLATE-PRODUCT-1 TP-1 (§2.4) — product tags lowercased to the capability keys (ats, sign)
// in DocumentTemplate.products + TemplateVariable.products. Data-only (no shape change);
// registered so the provider DB carries the same variable catalog values the platform
// catalog routes return, exactly as the T-3 variables migration above. After M-A6.
const DOCUMENTS_TP1_LOWERCASE_PRODUCT_KEYS_MIGRATION = resolve(
  ROOT,
  'libs/documents/prisma/migrations/20261103100000_template_product_1_lowercase_product_keys/migration.sql',
);
// TEMPLATE-PRODUCT-1 TP-3 (§4.1) — DocumentType gains type_class / template_kind / products /
// category (ADD-not-rename; RTR backfill, TALENT_* → UPLOAD) and the partial unique SYSTEM key
// index. Changes the returned DocumentType shape (GET/POST /v1/document-types return the
// row; the regenerated client SELECTs the new columns) → registered (CLAUDE.md law); after TP-1.
const DOCUMENTS_TP3_DOCUMENT_TYPE_CLASSES_MIGRATION = resolve(
  ROOT,
  'libs/documents/prisma/migrations/20261103110000_template_product_1_document_type_classes/migration.sql',
);
// TEMPLATE-PRODUCT-1 TP-5 (§6.1/§6.2) — tenant templates carry server-written product tags: the
// PLATFORM-only products CHECK is replaced (PLATFORM non-null), a BEFORE INSERT trigger copies the
// document type's products onto a row inserted without them, and the backfill tags the RTR
// default {ats,sign} and every tenant template with its type's products. Changes the returned
// DocumentTemplate shape (tenant rows now return products) → registered (CLAUDE.md law); after TP-3.
const DOCUMENTS_TP5_TENANT_PRODUCT_TAGS_MIGRATION = resolve(
  ROOT,
  'libs/documents/prisma/migrations/20261103120000_template_product_1_tenant_product_tags/migration.sql',
);
// TEMPLATE-PRODUCT-1 TP-6 (§7.1, §7.3) — the new PlatformTemplateAsset and
// TenantTemplateVisibility tables. The Sign S2S list / render now carry Aramo fixed forms
// (template_kind FIXED_FORM) read through them → registered (CLAUDE.md law); after TP-3.
const DOCUMENTS_TP6_PLATFORM_TEMPLATE_ASSET_MIGRATION = resolve(
  ROOT,
  'libs/documents/prisma/migrations/20261103140000_template_product_1_platform_template_asset/migration.sql',
);
const DOCUMENTS_TP6_TENANT_TEMPLATE_VISIBILITY_MIGRATION = resolve(
  ROOT,
  'libs/documents/prisma/migrations/20261103140100_template_product_1_tenant_template_visibility/migration.sql',
);
// FIELD-PARITY-1 P1-3 — TemplateFieldDefinition gains the Sign field settings (label, group_key,
// group_rule, min_selected, name_mode; ADD-not-rename, nullable, type-scoped CHECKs). Changes the
// returned shapes: the Sign S2S render field_definitions, the template field rows and the fixed-form
// field views now carry them (the regenerated client SELECTs the new columns) → registered
// (CLAUDE.md law); after TP-6.
const DOCUMENTS_FP1_TEMPLATE_FIELD_SETTINGS_MIGRATION = resolve(
  ROOT,
  'libs/documents/prisma/migrations/20261122100000_field_parity_1_template_field_settings/migration.sql',
);
// FIELD-PARITY-1 P3 (new field types and settings) — TemplateFieldDefinition's type CHECK widens
// (DROPDOWN, RADIO, ACKNOWLEDGEMENT, the profile types) and it gains eight setting columns
// (tooltip, placeholder, read_only, sender_filled, validation, font_size, data_name, options;
// ADD-not-rename, nullable or false-defaulted, type-scoped CHECKs; label now on every type).
// Changes the returned shapes: the Sign S2S render field_definitions, the template field rows and
// the fixed-form field views carry the new settings (the regenerated client SELECTs the new
// columns) → registered (CLAUDE.md law); after the P1-3 migration.
const DOCUMENTS_FP1_P3_TEMPLATE_FIELD_TYPES_SETTINGS_MIGRATION = resolve(
  ROOT,
  'libs/documents/prisma/migrations/20261122200000_field_parity_1_p3_template_field_types_settings/migration.sql',
);
// FIELD-PARITY-2 B-2 (conditional fields) — TemplateFieldDefinition gains `condition` (JSONB,
// nullable, ADD-not-rename, shape CHECK). Changes the returned shapes: the Sign S2S render
// field_definitions, the template field rows and the fixed-form field views now carry condition
// (the regenerated client SELECTs the new column) → registered (CLAUDE.md law); after the P3
// migration. The Sign SignatureField field_key / condition migrations are picked up by the
// verify-sign.ts directory scan.
const DOCUMENTS_FP2_TEMPLATE_FIELD_CONDITION_MIGRATION = resolve(
  ROOT,
  'libs/documents/prisma/migrations/20261123100100_field_parity_2_template_field_condition/migration.sql',
);
// TEMPLATE-SYNC-1 (Directive v1.0 LOCKED) S-1 — TemplateVersion.based_on_platform_version_id and
// DocumentTemplate.sync_kept_platform_version_id (ADD-not-rename, nullable UUID, no FK), the two
// lineage indexes and the based_on backfill for adopted versions. Changes the returned shapes:
// the template / version rows carry the new columns (the regenerated client SELECTs them) and the
// Sign S2S studio / library items carry the server-computed `master` object → registered
// (CLAUDE.md law); after the FIELD-PARITY-2 migration.
const DOCUMENTS_TEMPLATE_SYNC_1_MASTER_LINEAGE_MIGRATION = resolve(
  ROOT,
  'libs/documents/prisma/migrations/20261125120000_template_sync_1_master_lineage/migration.sql',
);
// FIELD-PARITY-1 P2-5 / P2-6 (fillable-PDF import, text tags) — NO migration: imported fields are
// ordinary TemplateFieldDefinition rows (the P1-3 columns above). The only returned-shape change is
// the optional `field_import` member of PUT …/fixed-form/pdf (openapi/platform.yaml
// FixedFormVersionView.field_import), present only when the request opts in with import_fields /
// apply_text_tags; without the flags the response is unchanged, so no interaction here changes.
// FIELD-PARITY-1 P2-4 (auto-detect suggestions) — NO migration and no changed shape: one NEW read
// route, GET …/fixed-form/field-suggestions (openapi/platform.yaml FixedFormFieldSuggestions), which
// no consumer pact records yet; every existing interaction's response is unchanged.
// FIELD-PARITY-2 A-4 (ruling C-9) — NO migration: a returned-shape change only. FixedFormVersionView
// (openapi/platform.yaml) gains the required boolean `sender_filled_fields_enabled`, read from the
// server flag through the one shared reader (@aramo/sign-fields senderFilledFieldsEnabled). It is
// returned only by the console /platform/document-templates/…/fixed-form* routes, which no consumer
// pact records; the sign-source fixed-form render interaction is a different shape and unchanged.
// FIELD-PARITY-2 A-5 — NO migration: FixedFormImportedField.options (inside the opt-in
// `field_import`) may now carry a PDF dropdown's choices, and FieldImportWarning gains two codes;
// no recorded interaction sends import_fields, so none changes.
// FIELD-PARITY-2 A-6 (ruling C-8) — NO migration: an apply_text_tags upload removes the used tags'
// text from the stored PDF (and still covers it); FieldImportWarning gains
// text_tag_text_not_removed. No recorded interaction sends the flag.
// R2 (DEF-12) — the signature-routing store (SignatureRequestRoute) the Sign lifecycle receiver
// reads to resolve an ended envelope's Document; without it the receiver cannot answer.
const SIGNATURE_ROUTING_INIT_MIGRATION = resolve(
  ROOT,
  'libs/signature-routing/prisma/migrations/20261018130000_init_signature_routing/migration.sql',
);
const SIGNATURE_ROUTING_OAUTH_STATE_MIGRATION = resolve(
  ROOT,
  'libs/signature-routing/prisma/migrations/20261018140500_provider_oauth_state/migration.sql',
);
// DOC-1b — the TalentDocument→documents.Document reconciliation (seed DocumentTypes
// + ADD document_id + backfill quartet + DROP generic columns); applied AFTER the
// talent-evidence migrations (it ALTERs TalentDocument and writes into documents).
const TALENT_EVIDENCE_DOC1B_MIGRATION = resolve(
  ROOT,
  'libs/talent-evidence/prisma/migrations/20260922120000_doc1b_talentdocument_reconciliation/migration.sql',
);
// Durable Async Résumé-First Talent Intake — the TalentIntakeDraft parent
// aggregate + TalentIntakeOutboxEvent (additive). Registered so the intake
// provider-state handlers can seed TalentIntakeDraft rows.
const TALENT_EVIDENCE_INTAKE_MIGRATION = resolve(
  ROOT,
  'libs/talent-evidence/prisma/migrations/20261006190000_durable_async_talent_intake/migration.sql',
);
// ADR-0033 — additive envelope + concurrency-safe lease + source-agnostic columns
// on the intake outbox/draft. Applied AFTER the intake init migration (it ALTERs
// those tables); the regenerated client SELECTs the new columns, so provider
// states that seed TalentIntakeDraft/TalentIntakeOutboxEvent require it.
const TALENT_EVIDENCE_INTAKE_ENVELOPE_LEASE_MIGRATION = resolve(
  ROOT,
  'libs/talent-evidence/prisma/migrations/20261007120000_talent_intake_envelope_lease_source_agnostic/migration.sql',
);
// Talent Draft Recovery (§22) — additive last_touched_at column (+ actor-scope
// staleness index) on TalentIntakeDraft. Applied AFTER the envelope-lease ALTER;
// the regenerated client SELECTs last_touched_at, which the intake draft view
// now projects, so provider states that seed TalentIntakeDraft require it.
const TALENT_EVIDENCE_INTAKE_LAST_TOUCHED_MIGRATION = resolve(
  ROOT,
  'libs/talent-evidence/prisma/migrations/20261008120000_talent_intake_actor_scope_last_touched/migration.sql',
);
// Resume Revision Lifecycle §4 — additive artifact byte-SHA-256 + per-Talent
// exact-duplicate uniqueness guard on TalentResumeEdition (depends only on the
// 1a resume_edition table; ALTER + CREATE UNIQUE INDEX, no documents dependency).
const TALENT_EVIDENCE_RESUME_SHA256_MIGRATION = resolve(
  ROOT,
  'libs/talent-evidence/prisma/migrations/20261006120000_resume_revision_lifecycle_artifact_sha256/migration.sql',
);
// ATS-QA-1 I-4 (L2) — the education edit lineage: EducationEntryRetirement +
// EducationEntryAuditEvent (additive side tables). The Talent 360 read
// (profile.education) and the education write responses read them, so the
// returned shape depends on this migration.
const TALENT_EVIDENCE_ATS_QA_1_EDUCATION_MIGRATION = resolve(
  ROOT,
  'libs/talent-evidence/prisma/migrations/20261022160000_ats_qa_1_education_edit_lineage/migration.sql',
);
// ATI-SEP-1 A2 — work-history assertions column + the resumable-Save columns on
// TalentIntakeDraft (+ the D6 payload hash). The intake draft view and the
// Talent 360 work-history read project them, so the returned shape depends on them.
const TALENT_EVIDENCE_ATI_SEP_1_MIGRATIONS = [
  'libs/talent-evidence/prisma/migrations/20261024110000_ati_sep_1_work_history_assertions/migration.sql',
  'libs/talent-evidence/prisma/migrations/20261024120000_ati_sep_1_intake_resumable_save/migration.sql',
  'libs/talent-evidence/prisma/migrations/20261024130000_ati_sep_1_intake_save_payload_hash/migration.sql',
].map((p) => resolve(ROOT, p));
// SKILL-TAX-1F-B2 — the canonical skills-taxonomy schema (Skill + Alias + Version +
// Relationship + AuditEvent) and the 1F governance substrate (merged_into +
// append-only audit trigger + SkillGovernanceProposal + SkillCorrectionTask). Applied
// in filename order so the platform-governance-consumer state handlers can seed
// skills_taxonomy rows (create-skill, PENDING proposal).
const SKILLS_TAXONOMY_INIT_MIGRATION = resolve(
  ROOT,
  'libs/skills-taxonomy/prisma/migrations/20260915140000_init_skill_registry/migration.sql',
);
const SKILLS_TAXONOMY_ALIAS_VERSION_MIGRATION = resolve(
  ROOT,
  'libs/skills-taxonomy/prisma/migrations/20260915150000_skill_alias_version/migration.sql',
);
const SKILLS_TAXONOMY_RELATIONSHIP_MIGRATION = resolve(
  ROOT,
  'libs/skills-taxonomy/prisma/migrations/20260915160000_skill_relationship/migration.sql',
);
const SKILLS_TAXONOMY_1F_GOVERNANCE_MIGRATION = resolve(
  ROOT,
  'libs/skills-taxonomy/prisma/migrations/20260917210000_skill_tax_1f_governance/migration.sql',
);
const SKILLS_TAXONOMY_1F_AUDIT_APPEND_ONLY_MIGRATION = resolve(
  ROOT,
  'libs/skills-taxonomy/prisma/migrations/20260917211000_skill_tax_1f_audit_append_only/migration.sql',
);
const SKILLS_TAXONOMY_1F_B_PROPOSAL_CORRECTION_MIGRATION = resolve(
  ROOT,
  'libs/skills-taxonomy/prisma/migrations/20260918120000_skill_tax_1f_b_governance_proposal_correction/migration.sql',
);
// ATI-SEP-1 A2 A-c (P1) — the platform-owned MatchingPolicy store (MatchingPolicyVersion +
// MatchingPolicyAuditEvent + the seeded ACTIVE version 1). The /platform/matching-policy
// returned shapes depend on it.
const SKILLS_TAXONOMY_MATCHING_POLICY_MIGRATION = resolve(
  ROOT,
  'libs/skills-taxonomy/prisma/migrations/20261023140000_matching_policy/migration.sql',
);
// SKILL-TAX-1D — the derived RequisitionSkillRequirement table (requisition schema),
// needed by the review-queue state handler to seed an UNRESOLVED requirement surface.
const REQUISITION_SKILL_REQUIREMENT_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260917120000_skill_tax_1d_requisition_skill_requirement/migration.sql',
);
// M5 PR-1 + PR-2 — selection schema migrations: TalentSelection
// init + TalentSelectionEvent event-log + absolute-immutability trigger.
// Required for M5 PR-4 selection-* pact interactions.
const SELECTION_INIT_MIGRATION = resolve(
  ROOT,
  'libs/selection/prisma/migrations/20260525120000_init_selection_model/migration.sql',
);
// M6 PR-2 §3 — selection schema OutboxEvent. Applied AFTER the event-log
// substrate (same schema namespace). Required by the selection-* pact
// interactions because the M6 emit points now write an outbox row inside
// the same $transaction as the selection state transition; without this
// migration, prisma.outboxEvent.create raises "relation does not exist".
// Outreach Draft/Preview Amendment v1.1 §3 — the outreach_drafted enum value.
// Required by the outreach draft + send pact interactions (the send path
// reads a seeded outreach_drafted event for the cross-event-ref check).
// M6 PR-2 §3 — submittal schema OutboxEvent (in its own `submittal` PG
// namespace; the migration includes CREATE SCHEMA IF NOT EXISTS). Applied
// after the submittal canonical-rename so the schema-creation step runs
// last in the submittal sequence. Required by submittal-* pact interactions
// because the M6 emit points write an outbox row inside the same
// $transaction as the submittal state transition.
const SUBMITTAL_OUTBOX_MIGRATION = resolve(
  ROOT,
  'libs/submittal/prisma/migrations/20260531000000_add_outbox_event/migration.sql',
);
// TR-2a-B3b — the four Group-2 immutability reconcile-re-key trigger amendments
// (GUC-gated exemption of the talent_id re-point). Behaviorally a no-op for the
// pact interactions (the app.reconcile GUC is never set outside the reconcile
// repoint methods), but registered so the provider carries the amended trigger
// fns. COUPLING FLAG: verify-api.ts is the TR-2a↔Pact coupling point — the second
// of {this track, a concurrent pact track} to land rebases (--force-with-lease).
// T2-P2 — relocate + rename the selection objects into the selection schema
// (existence-guarded; moves whatever objects the prior selection migrations
// created). The selection-* pact interactions now seed + run against
// selection."TalentSelection" / selection."TalentSelectionEvent".
const EXAMINATION_RECONCILE_REKEY_MIGRATION = resolve(
  ROOT,
  'libs/examination/prisma/migrations/20260706240000_tr2a_b3b_reconcile_rekey_exemption/migration.sql',
);
const SUBMITTAL_RECONCILE_REKEY_MIGRATION = resolve(
  ROOT,
  'libs/submittal/prisma/migrations/20260706240000_tr2a_b3b_reconcile_rekey_exemption/migration.sql',
);
// T2-P1 — relocate Submittal persistence selection -> submittal schema.
const SUBMITTAL_T2P1_MIGRATION = resolve(
  ROOT,
  'libs/submittal/prisma/migrations/20260812120000_t2p1_relocate_submittal_to_submittal_schema/migration.sql',
);
const SUBMITTAL_T2P1_L8B1_LINK_MIGRATION = resolve(
  ROOT,
  'libs/submittal/prisma/migrations/20260822130000_l8b1_submittal_pipeline_link/migration.sql',
);
// TI-1D-D — the frozen send-time resume snapshot column (resume_edition_id) +
// the reject_submittal_record_update trigger rewrite (enumerates resume_edition_id
// as one-time-pinnable at send, and closes the prior pipeline_id immutability gap).
// The regenerated submittal Prisma client SELECTs resume_edition_id on every
// submittal read, so without this migration the submittal pacts 500. Applied
// AFTER the L8B1 link migration (the last trigger-defining submittal migration).
const SUBMITTAL_TI1DD_RESUME_EDITION_MIGRATION = resolve(
  ROOT,
  'libs/submittal/prisma/migrations/20260920130000_talent_intel_1d_d_submittal_resume_edition/migration.sql',
);
// SW-2 — submitted_to_client rename + immutable submittal provenance columns + enum.
// SEPARATE const (never a 2nd path arg to resolve — that concatenates into the prior
// file path and ENOTDIRs; added as its own migration-list entry below).
const SUBMITTAL_SW2_PROVENANCE_MIGRATION = resolve(
  ROOT,
  'libs/submittal/prisma/migrations/20261002120000_sw2_submitted_to_client_provenance/migration.sql',
);
const EVIDENCE_RECONCILE_REKEY_MIGRATION = resolve(
  ROOT,
  'libs/evidence/prisma/migrations/20260706240000_tr2a_b3b_reconcile_rekey_exemption/migration.sql',
);
// M5 PR-6 §4.14 — ai-draft schema migration required by the outreach-send
// state handlers (AiDraftService writes audit-event rows even when the
// DraftProvider is mocked; without this migration, prisma.aiDraftEvent
// .create raises "table ai_draft.AiDraftEvent does not exist").
const AI_DRAFT_INIT_MIGRATION = resolve(
  ROOT,
  'libs/ai-draft/prisma/migrations/20260525170000_init/migration.sql',
);
// Settings S1 — the FIRST settings-schema migration into the api pact-verifier
// MIGRATIONS set (PL-95). AppModule wires SettingsModule (the GET /v1/tenant/
// settings endpoint) post-Settings-S1; the settings PrismaService is lazy
// (no boot-time DB hit per the post-PR-17 uniform pattern), so the pact
// contracts in this verifier do NOT currently target /v1/tenant/settings
// (no consumer yet). Applying the migration is harmless and keeps the
// verifier prepared for future settings-touching consumer pacts.
const SETTINGS_INIT_MIGRATION = resolve(
  ROOT,
  'libs/settings/prisma/migrations/20260605000000_init_settings_model/migration.sql',
);
// PC-7b — settings surface (tenant settings/profile/roles/audit/domain/sites).
// The FULL identity chain: the Prisma Tenant client SELECTs every column, so
// all Tenant-column migrations must apply (profile/allowed-domain/domain-
// verification/slug/idp) or a read 500s on a missing column. All self-contained
// (init CREATEs the schema), zero cross-schema FK (I1). IdentityAuditEvent is in
// init; Site + hierarchy in the site migrations; TenantSetting = settings init
// (already applied above).
const IDENTITY_INIT_MIGRATION = resolve(ROOT, 'libs/identity/prisma/migrations/20260512000000_init_identity_model/migration.sql');
const IDENTITY_SITE_AXIS_MIGRATION = resolve(ROOT, 'libs/identity/prisma/migrations/20260601000000_add_site_axis/migration.sql');
const IDENTITY_AUTHZ_TEAM_MIGRATION = resolve(ROOT, 'libs/identity/prisma/migrations/20260604000000_add_authz_team_models/migration.sql');
const IDENTITY_TENANT_PROFILE_MIGRATION = resolve(ROOT, 'libs/identity/prisma/migrations/20260619000000_add_tenant_profile/migration.sql');
const IDENTITY_SITE_HIERARCHY_MIGRATION = resolve(ROOT, 'libs/identity/prisma/migrations/20260620000000_add_site_hierarchy/migration.sql');
const IDENTITY_INVITATION_MIGRATION = resolve(ROOT, 'libs/identity/prisma/migrations/20260624000000_add_invitation_and_invite_status/migration.sql');
const IDENTITY_ALLOWED_DOMAIN_MIGRATION = resolve(ROOT, 'libs/identity/prisma/migrations/20260625000000_add_tenant_allowed_domain/migration.sql');
const IDENTITY_DOMAIN_VERIFICATION_MIGRATION = resolve(ROOT, 'libs/identity/prisma/migrations/20260626000000_add_tenant_domain_verification/migration.sql');
const IDENTITY_TENANT_SLUG_MIGRATION = resolve(ROOT, 'libs/identity/prisma/migrations/20260626120000_add_tenant_slug/migration.sql');
const IDENTITY_IDP_MIGRATION = resolve(ROOT, 'libs/identity/prisma/migrations/20260627000000_add_tenant_identity_provider/migration.sql');
const IDENTITY_IDP_MIGRATION_LC = resolve(ROOT, 'libs/identity/prisma/migrations/20260709130000_add_tenant_lifecycle_status/migration.sql');
// HF-AUTH-1 — the AuthorizationVersion table. The identity mutation paths exercised
// by the tenant-user lifecycle pacts (invite / disable / enable / role-change) WRITE
// a baseline/bump here, so the provider DB must create it or those routes 500.
const IDENTITY_AUTHZ_VERSION_MIGRATION = resolve(ROOT, 'libs/identity/prisma/migrations/20260901000000_hf_auth_1_authorization_version/migration.sql');
// IC-1 PR-2 — owning tenant on User. The regenerated identity client SELECTs
// User.tenant_id on every User read (the tenant-users directory, invite, audit actor
// resolution), so the provider DB must carry the expanded column; the backfill is
// applied too so the schema matches a post-migration production (it meets an empty
// User table here and is a no-op).
const IDENTITY_USER_TENANT_OWNER_EXPAND_MIGRATION = resolve(ROOT, 'libs/identity/prisma/migrations/20261015000000_ic1_user_tenant_owner_expand/migration.sql');
const IDENTITY_USER_TENANT_OWNER_BACKFILL_MIGRATION = resolve(ROOT, 'libs/identity/prisma/migrations/20261015000001_ic1_user_tenant_owner_backfill/migration.sql');
// IC-1 PR-3 — restrict (NOT NULL + UNIQUE(user_id) + composite FK) and the immutability
// trigger. The provider DB must match post-PR-3 production; every pact User seed below
// supplies tenant_id and holds at most one membership, in that tenant.
const IDENTITY_USER_TENANT_CARDINALITY_MIGRATION = resolve(ROOT, 'libs/identity/prisma/migrations/20261016000000_ic1_user_tenant_cardinality/migration.sql');
const IDENTITY_USER_TENANT_IMMUTABLE_MIGRATION = resolve(ROOT, 'libs/identity/prisma/migrations/20261016000001_ic1_user_tenant_immutable/migration.sql');
// IC-4 PR-9 — Tenant.kind (additive, defaulted); the client SELECTs it on every Tenant read.
const IDENTITY_TENANT_KIND_MIGRATION = resolve(ROOT, 'libs/identity/prisma/migrations/20261015000002_ic4_tenant_kind/migration.sql');
// Sign Signup Amendment A1 — the tenant-profile PATCH consults identity.TenantBillingRegionPolicy.
const IDENTITY_SIGN_SIGNUP_ORG_DETAILS_MIGRATION = resolve(ROOT, 'libs/identity/prisma/migrations/20261022100000_sign_signup_org_details/migration.sql');
// Domain-Enforcement P3 (LOCKED) — TenantDomainClaim (+ exception / delegation tables).
// GET /v1/tenant/domain-verification reads the tenant's claim (additive domain_claim field).
const IDENTITY_DOMAIN_ENFORCEMENT_P3_MIGRATION = resolve(ROOT, 'libs/identity/prisma/migrations/20261022110000_domain_enforcement_p3/migration.sql');
// PHONE-AT-SIGNUP-1 (LOCKED) A4 — User.phone_e164 / phone_verified_at (the SignupRequest owner phone
// is a separate migration; not read here; additive, nullable). The Prisma client SELECTs every User column.
const IDENTITY_PHONE_AT_SIGNUP_MIGRATION = resolve(ROOT, 'libs/identity/prisma/migrations/20261210120000_phone_at_signup/migration.sql');
// PC-4 — activity + pipeline schemas. GET /v1/talent-records runs the
// apps/ats-service TalentRecordEnrichmentInterceptor, which reads activity
// (last_activity_at) + pipeline (current_stage) + consent (consent_summary).
// consent is already applied; without activity + pipeline the enrichment
// SELECTs hit missing tables → 500 INTERNAL_ERROR on list/search. Both init
// migrations are self-contained (no external-schema FK refs); the tables stay
// empty (no seed) so the enrichment resolves to null / default.
const ACTIVITY_INIT_MIGRATION = resolve(
  ROOT,
  'libs/activity/prisma/migrations/20260602140000_init_activity_model/migration.sql',
);
// Charter §4 Amendment — additive redaction columns on activity.Activity. The
// regenerated activity client projects redacted_at / redacted_by /
// redaction_reason_code / redaction_reason on every Activity SELECT (the
// ats-web activity-list interaction runs findMany); absent in DB → 500 on the
// activity read. Applied after ACTIVITY_INIT_MIGRATION (it ALTERs that table).
const ACTIVITY_REDACTION_MIGRATION = resolve(
  ROOT,
  'libs/activity/prisma/migrations/20260801120000_add_activity_redaction_fields/migration.sql',
);
// RN-1 (LOCKED) + RN-1-A1 — ActivityNote extension (category/visibility/pin) +
// the append-only ActivityNoteEvent lifecycle ledger. The regenerated activity
// client projects the 1:1 `note` relation on every Activity SELECT (the ats-web
// activity-list/create interactions include it); absent in DB → 500 on the
// activity read. SEPARATE const + apply-list entry (never a 2nd resolve() arg —
// ENOTDIR trap). Applied after the redaction migration (it references Activity).
const ACTIVITY_NOTE_EXTENSION_MIGRATION = resolve(
  ROOT,
  'libs/activity/prisma/migrations/20260921160000_rn1_activity_note_extension/migration.sql',
);
const PIPELINE_INIT_MIGRATION = resolve(
  ROOT,
  'libs/pipeline/prisma/migrations/20260602150000_init_pipeline_model/migration.sql',
);
// Track 3 E6 — total unique -> live-scoped partial unique.
const PIPELINE_E6_MIGRATION = resolve(
  ROOT,
  'libs/pipeline/prisma/migrations/20260807100000_e6_pipeline_live_episode_unique/migration.sql',
);
// L2-A — additive `version` column. SEPARATE const + apply-list entry.
const PIPELINE_VERSION_MIGRATION = resolve(
  ROOT,
  'libs/pipeline/prisma/migrations/20260827120000_l2a_pipeline_version_column/migration.sql',
);
// L2-B — append-only status-history trigger. SEPARATE const + apply-list entry
// (ENOTDIR trap: never a 2nd resolve() arg).
const PIPELINE_HISTORY_APPEND_ONLY_MIGRATION = resolve(
  ROOT,
  'libs/pipeline/prisma/migrations/20260828100000_l2b_pipeline_history_append_only/migration.sql',
);
// L2-B — nullable status_from + ended_at/ended_by_id columns (the durable
// episode-close substrate). SEPARATE const + apply-list entry.
const PIPELINE_ENDED_AT_MIGRATION = resolve(
  ROOT,
  'libs/pipeline/prisma/migrations/20260828110000_l2b_pipeline_ended_at_nullable_status_from/migration.sql',
);
// L2-B — pipeline OutboxEvent table. SEPARATE const + apply-list entry.
const PIPELINE_OUTBOX_MIGRATION = resolve(
  ROOT,
  'libs/pipeline/prisma/migrations/20260828120000_l2b_pipeline_outbox_event/migration.sql',
);
// L2-C — SEPARATE consts + apply-list entries (never extra resolve() args — ENOTDIR).
const PIPELINE_L2C_ENUM_MIGRATION = resolve(
  ROOT,
  'libs/pipeline/prisma/migrations/20260828130000_l2c_pipeline_qualified_completed_enum/migration.sql',
);
const PIPELINE_L2C_LIVE_EPISODE_RECREATE_MIGRATION = resolve(
  ROOT,
  'libs/pipeline/prisma/migrations/20260828140000_l2c_pipeline_live_episode_recreate/migration.sql',
);
const PIPELINE_L2C_DISPOSITION_MIGRATION = resolve(
  ROOT,
  'libs/pipeline/prisma/migrations/20260828150000_l2c_pipeline_disposition/migration.sql',
);
// L2-D — SEPARATE const + apply-list entry (never extra resolve() args — ENOTDIR).
const PIPELINE_L2D_PROVENANCE_MIGRATION = resolve(
  ROOT,
  'libs/pipeline/prisma/migrations/20260828160000_l2d_pipeline_entry_provenance/migration.sql',
);
// Legacy-Pipeline-Canonicalization — 13-state enum -> canonical 7. SEPARATE const +
// apply-list entry (never an extra resolve() arg — that ENOTDIRs).
const PIPELINE_CANONICALIZE_ENUM_MIGRATION = resolve(
  ROOT,
  'libs/pipeline/prisma/migrations/20260831120000_pipeline_canonicalize_status_enum/migration.sql',
);
// Accidental-Add Correction — the `voided` enum ADD VALUE (own tx) + the 3-member live-index
// recreate. SEPARATE consts + apply-list entries (never an extra resolve() arg — that ENOTDIRs).
// Required so the provider DB carries the 8-value enum the regenerated client emits (the repo's
// live-episode check sends `status NOT IN (…,'voided')`).
const PIPELINE_VOID_ADD_ENUM_MIGRATION = resolve(
  ROOT,
  'libs/pipeline/prisma/migrations/20260925120000_pipeline_void_add_enum_value/migration.sql',
);
const PIPELINE_VOID_INDEX_MIGRATION = resolve(
  ROOT,
  'libs/pipeline/prisma/migrations/20260925120100_pipeline_void_live_index_recreate/migration.sql',
);
// TI-1D-D — the TalentRequisitionResume append-only working-selection table (+
// append-only trigger pair). The regenerated pipeline Prisma client SELECTs it
// on the GET/PUT /v1/pipelines/{id}/resume-edition routes the ats-web pipeline
// pact exercises; without this migration those replays 500 (relation absent).
const PIPELINE_TI1DD_REQUISITION_RESUME_MIGRATION = resolve(
  ROOT,
  'libs/pipeline/prisma/migrations/20260920120000_talent_intel_1d_d_requisition_resume/migration.sql',
);
// L8-B1 — the submit-to-client orchestrator touches the submittal_policy schema
// (RequisitionSubmittalPolicy / SubmittalConsumption / SubmittalPolicyEvent) and
// reads client_talent_restriction; both schemas must exist in the provider DB.
const SUBMITTAL_POLICY_INIT_MIGRATION = resolve(
  ROOT,
  'libs/submittal-eligibility/prisma/migrations/20260822120000_init_submittal_eligibility_model/migration.sql',
);
const CLIENT_TALENT_RESTRICTION_INIT_MIGRATION = resolve(
  ROOT,
  'libs/client-talent-restriction/prisma/migrations/20260803163000_init_client_talent_restriction_model/migration.sql',
);
// ADR-0024 PR-3 — the ats-web POST /v1/pipelines consumer interaction (201)
// replays through the policy call, which writes §D17a provenance into
// policy_store."PolicyDecisionRecord" in the create transaction. Provider
// verification needs the policy_store schema + table (init creates the schema).
const POLICY_STORE_INIT_MIGRATION = resolve(
  ROOT,
  'libs/policy-store/prisma/migrations/20260730120000_init_policy_store/migration.sql',
);
const POLICY_DECISION_RECORD_MIGRATION = resolve(
  ROOT,
  'libs/policy-store/prisma/migrations/20260730160000_add_policy_decision_record/migration.sql',
);
// PC-5a — ats-web Gate-2a desk (company + contact CRUD spine + D4a). The
// company schema (Company + CompanyDepartment + the two D4a join tables +
// the field-expansion columns CompanyView/the facets read) and the contact
// schema (Contact + list-surface fields). Order is init → additive ALTERs,
// each same-schema (init CREATEs the schema; nothing here has a cross-schema
// FK, so the list applies in isolation). The index-only Search PR-1 (pg_trgm
// GIN) migrations are OMITTED: the paged reads use ?paged=true with no ?q=,
// so no trigram path is exercised, and an index is never SELECTed by the
// Prisma client. No identity migrations are needed — company:read:all short-
// circuits the visibility resolver to zero reads, the D4a service reads only
// company.* tables, and its IdentityAuditService writes are best-effort
// (swallowed when the identity audit table is absent).
const COMPANY_INIT_MIGRATION = resolve(
  ROOT,
  'libs/company/prisma/migrations/20260601160000_init_company_model/migration.sql',
);
const COMPANY_IMPORT_BATCH_MIGRATION = resolve(
  ROOT,
  'libs/company/prisma/migrations/20260603140100_add_import_batch_id_to_company/migration.sql',
);
const COMPANY_AUTHZ_MIGRATION = resolve(
  ROOT,
  'libs/company/prisma/migrations/20260604000000_add_authz_assignment_ownership/migration.sql',
);
const COMPANY_FIELD_EXPANSION_MIGRATION = resolve(
  ROOT,
  'libs/company/prisma/migrations/20260611000000_add_company_field_expansion/migration.sql',
);
const COMPANY_ADDRESS_PLACE_REF_MIGRATION = resolve(
  ROOT,
  'libs/company/prisma/migrations/20260611120000_add_company_address_place_ref/migration.sql',
);
const COMPANY_OFF_LIMITS_MIGRATION = resolve(
  ROOT,
  'libs/company/prisma/migrations/20260616000000_add_company_off_limits/migration.sql',
);
const COMPANY_PARTY_ROLE_MIGRATION = resolve(
  ROOT,
  'libs/company/prisma/migrations/20260913120000_company_party_role_model/migration.sql',
);
const CONTACT_INIT_MIGRATION = resolve(
  ROOT,
  'libs/contact/prisma/migrations/20260601160000_init_contact_model/migration.sql',
);
const CONTACT_IMPORT_BATCH_MIGRATION = resolve(
  ROOT,
  'libs/contact/prisma/migrations/20260603140100_add_import_batch_id_to_contact/migration.sql',
);
const CONTACT_LIST_SURFACE_MIGRATION = resolve(
  ROOT,
  'libs/contact/prisma/migrations/20260618120000_add_contact_list_surface_fields/migration.sql',
);
const CONTACT_PRIMARY_FLAG_MIGRATION = resolve(
  ROOT,
  'libs/contact/prisma/migrations/20260914120000_add_contact_primary_flag/migration.sql',
);
// CONTACTS-1 — soft delete (deleted_at / deleted_by_id) + contact_kind. Every
// ContactView now returns these columns, so the contact reads need them.
const CONTACT_SOFT_DELETE_AND_KIND_MIGRATION = resolve(
  ROOT,
  'libs/contact/prisma/migrations/20261102120000_contacts_1_soft_delete_and_kind/migration.sql',
);
// PC-5b — ats-web Gate-2a desk (requisition spine + profile-confirm +
// assignments). Requisition init CREATEs the schema + Requisition +
// RequisitionAssignment + the RecruitingStatus enum; the additive ALTERs add
// the compensation / job-module / rate-type columns RequisitionView reads.
// All FKs are intra-schema (RequisitionAssignment -> Requisition); every
// cross-schema ref (company_id, golden_profile_id, …) is a plain UUID (§7.3),
// so the list applies in isolation. Search PR-1 (pg_trgm) omitted (index-
// only; no ?q= path — GET /v1/requisitions has no paged variant). profile-
// confirm writes job_domain.Job/GoldenProfile/Requisition, all created by the
// already-applied JOB_DOMAIN_INIT_MIGRATION.
const REQUISITION_INIT_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260602100000_init_requisition_model/migration.sql',
);
const REQUISITION_IMPORT_BATCH_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260603140100_add_import_batch_id_to_requisition/migration.sql',
);
const REQUISITION_COMPENSATION_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260605123400_add_compensation_fields_to_requisition/migration.sql',
);
const REQUISITION_JOB_MODULE_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260611220000_job_module_requisition_fields/migration.sql',
);
const REQUISITION_DROP_LEGACY_COMP_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260612120000_drop_legacy_requisition_comp/migration.sql',
);
const REQUISITION_RATE_TYPE_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260618120000_add_rate_type_subk_runmatch/migration.sql',
);
const REQUISITION_PUBLISH_SURFACE_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260721000000_add_publish_surface/migration.sql',
);
// PR-0c (§D17c) — the append-only RequisitionLifecycleEvent table + its
// RequisitionLifecycleOrigin enum (self-contained in the requisition schema,
// policy_decision_id is a bare UUID with no FK). T1-c wires create/update to
// write it, so provider interactions that drive POST/PATCH /requisitions would
// 500 without the table. The T1-c ALTER then widens previous_status to nullable
// (R1: a create event has no predecessor status).
const REQUISITION_LIFECYCLE_EVENT_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260731120000_add_requisition_lifecycle_event/migration.sql',
);
const REQUISITION_LIFECYCLE_NULLABLE_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260802120000_lifecycle_previous_status_nullable/migration.sql',
);
// Track 1 T1-b — additive `version` optimistic-concurrency column. The
// regenerated client SELECTs it on every requisition read/write served during
// verification; absent in DB → 500 (the hardcoded-migration-list footgun).
const REQUISITION_VERSION_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260801120000_add_version_to_requisition/migration.sql',
);
// PR-17 — additive `onsite_days_per_week` column. The regenerated client SELECTs
// it on every requisition read/write served during verification; absent in DB →
// 500 (the hardcoded-migration-list footgun).
const REQUISITION_ONSITE_DAYS_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260802140000_add_onsite_days_to_requisition/migration.sql',
);
// PR-15 — internal requisition_number (NOT NULL) + RequisitionNumberSequence
// allocator table. The regenerated client SELECTs requisition_number on every
// requisition read/write, and create allocates from the sequence table; both
// absent in DB → 500 (the hardcoded-migration-list footgun).
const REQUISITION_NUMBER_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260802180000_add_requisition_number/migration.sql',
);
const REQUISITION_USER_STATE_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260802160000_add_user_requisition_state/migration.sql',
);
// L1-F1 — DB-layer append-only enforcement (reject-UPDATE/DELETE triggers + the
// governed tenant-reset escape) on RequisitionLifecycleEvent. Trigger-only, no
// column, so provider verification is behaviorally unchanged; applied after the
// lifecycle-event table CREATE above.
const REQUISITION_LIFECYCLE_APPEND_ONLY_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260827120000_requisition_lifecycle_event_append_only/migration.sql',
);
// PC-5d — ats-web Gate-2a desk (task + attachment, the final increment). task
// init CREATEs the schema + Task + the TaskStatus enum ('open','done'); the
// workspace-fields migration ALTERs the enum (+in_progress/waiting/cancelled)
// and adds the source column. attachment init CREATEs the schema + Attachment +
// AttachmentOwnerType enum. All columns are logical UUIDs / TEXT / enums — no
// FK, so each applies in isolation. No index-only migrations to skip.
const TASK_INIT_MIGRATION = resolve(
  ROOT,
  'libs/task/prisma/migrations/20260609140000_init_task_model/migration.sql',
);
const TASK_WORKSPACE_MIGRATION = resolve(
  ROOT,
  'libs/task/prisma/migrations/20260617120000_task_workspace_fields/migration.sql',
);
// CRM-6 (§10) — the optional contextual requisition_id column.
const TASK_REQUISITION_CONTEXT_MIGRATION = resolve(
  ROOT,
  'libs/task/prisma/migrations/20261002120000_task_requisition_context/migration.sql',
);
const ATTACHMENT_INIT_MIGRATION = resolve(
  ROOT,
  'libs/attachment/prisma/migrations/20260602120000_init_attachment_model/migration.sql',
);
// ATI-SEP-1 T10 WP2/WP5 (Addenda A2 F-1 / A3) — the legacy talent_trust /
// platform_trust / identity_index schemas are DELETED (libs removed; the drop
// migration below). Sourcing, promotion and duplicate advisories run on ATS data:
// the sourced_talent arrival table (init + normalized-contact columns), the
// talent_record duplicate-advisory + sourced-arrival link tables, and the
// RawPayloadReference.sourced_talent_id anchor. saved_list (init + list_kind +
// visibility, below) stays the WRITE-CLOSURE of POST /v1/sourcing/bench.
const SOURCED_TALENT_MIGRATIONS = [
  'libs/sourced-talent/prisma/migrations/20260704000000_init_sourced_talent/migration.sql',
  'libs/sourced-talent/prisma/migrations/20260713160000_add_sourced_talent_normalized_contact/migration.sql',
].map((p) => resolve(ROOT, p));
// ATI-SEP-1 T10 WP2 — sourced_talent_id on RawPayloadReference. The regenerated
// ingestion client selects it, so createPayload's RETURNING * 500s on the
// ingestion-consumer pacts without this migration (same reason as the additives above).
const INGESTION_ATI_SEP_1_SOURCED_TALENT_MIGRATION = resolve(
  ROOT,
  'libs/ingestion/prisma/migrations/20261024160000_ati_sep_1_raw_payload_sourced_talent_id/migration.sql',
);
// ATI-SEP-1 T8 + T10 — talent_record additives: intelligence_link + the TI webhook
// inbox + the per-tenant sync policy + provenance source_kind (T8); the ATS
// duplicate advisory + sourced-arrival link (T10 WP2, the advisory / sourcing
// returned shapes); the legacy trust schema drop (T10 WP5 — a no-op on this fresh
// DB, applied so the provider schema matches HEAD).
const TALENT_RECORD_ATI_SEP_1_MIGRATIONS = [
  'libs/talent-record/prisma/migrations/20261024140000_ati_sep_1_intelligence_integration/migration.sql',
  'libs/talent-record/prisma/migrations/20261024160000_ati_sep_1_duplicate_advisory/migration.sql',
  'libs/talent-record/prisma/migrations/20261024170000_ati_sep_1_drop_legacy_trust_schemas/migration.sql',
].map((p) => resolve(ROOT, p));
// DOC-4 R-4-9 + Sign naming unification — the `esign` capability enum value, then its rename
// to `sign`. TEMPLATE-PRODUCT-1 §6.3 (TP-5/TP-7): the Personal Studio provider state grants
// `sign` to the Personal tenant (the library / adopt entitlement filter); without these two the
// verifier enum has no 'sign' label and the state's grant fails.
const ENTITLEMENT_ESIGN_CAPABILITY_MIGRATION = resolve(
  ROOT,
  'libs/entitlement/prisma/migrations/20260923173000_add_esign_capability/migration.sql',
);
const ENTITLEMENT_SIGN_NAMING_CAPABILITY_MIGRATION = resolve(
  ROOT,
  'libs/entitlement/prisma/migrations/20261020130000_sign_naming_capability/migration.sql',
);
// ATI-SEP-1 T9 — the `intelligence` capability enum value (default OFF). The
// TI-backed provider states grant it to the verifier tenant for ENABLED states.
const ENTITLEMENT_INTELLIGENCE_CAPABILITY_MIGRATION = resolve(
  ROOT,
  'libs/entitlement/prisma/migrations/20261024150000_add_intelligence_capability/migration.sql',
);
// CCP-A7 (PBD §5.1 row A7; Charter D1: "The migration SHALL be registered in
// pact/provider/src/verify-api.ts") — TenantEntitlement provenance + governed revoke columns,
// the TenantEntitlementEvent ledger and the resurrection guard. A returned-shape change for the
// EntitlementRepository reads (revoked_at filter) and writes (granted_source): without it every
// @RequireCapability guard read 500s against the verifier schema.
const ENTITLEMENT_CCP_A7_REVOKE_PROVENANCE_MIGRATION = resolve(
  ROOT,
  'libs/entitlement/prisma/migrations/20261026000000_ccp_a7_entitlement_revoke_provenance/migration.sql',
);
// TIP-E2E INC-3 — the technical_screening schema (sessions, findings, publication
// intents, events); the screening provider states query it.
const TECHNICAL_SCREENING_INIT_MIGRATION = resolve(
  ROOT,
  'libs/technical-screening/prisma/migrations/20261016120000_inc3_technical_screening_init/migration.sql',
);
// TIP-E2E INC-3 A1 — AI-assisted screening columns/tables (the regenerated
// client SELECTs ScreeningSession.requisition_id and the finding provenance).
const TECHNICAL_SCREENING_A1_MIGRATION = resolve(
  ROOT,
  'libs/technical-screening/prisma/migrations/20261016130000_inc3_a1_ai_assisted_screening/migration.sql',
);
// TIP-E2E INC-3 A1-5 — the screening session detail reads the CI screening-
// profile run status (conversation_intelligence schema: B2 init + B6 run +
// the additive A1-5 profile columns the regenerated client SELECTs).
const CI_REQUISITION_ANALYSIS_CONTEXT_INIT_MIGRATION = resolve(
  ROOT,
  'libs/conversation-intelligence/prisma/migrations/20260907130000_ci_requisition_analysis_context_init/migration.sql',
);
const CI_B6_PROCESSING_RUN_MIGRATION = resolve(
  ROOT,
  'libs/conversation-intelligence/prisma/migrations/20260909120000_ci_b6_processing_run/migration.sql',
);
const CI_INC3_A1_SCREENING_PROFILE_MIGRATION = resolve(
  ROOT,
  'libs/conversation-intelligence/prisma/migrations/20261016150000_inc3_a1_ci_screening_profile/migration.sql',
);
const SAVED_LIST_INIT_MIGRATION = resolve(
  ROOT,
  'libs/saved-list/prisma/migrations/20260602120000_init_saved_list_model/migration.sql',
);
const SAVED_LIST_LIST_KIND_MIGRATION = resolve(
  ROOT,
  'libs/saved-list/prisma/migrations/20260706130000_add_list_kind_tenant_bench/migration.sql',
);
// CRM-1 — visibility + purpose columns; the regenerated SavedList client SELECTs
// them, so apply after init + list_kind (backfill UPDATE references list_kind).
const SAVED_LIST_VISIBILITY_MIGRATION = resolve(
  ROOT,
  'libs/saved-list/prisma/migrations/20261001150000_add_saved_list_visibility_purpose/migration.sql',
);
// PC-7d — import model (ImportBatch + ImportFailure). The GET /v1/imports +
// :id/failures reads live-verify against these tables; only the import_batch_id
// FK COLUMNS were in-list previously, not the import schema itself.
const IMPORT_INIT_MIGRATION = resolve(
  ROOT,
  'libs/import/prisma/migrations/20260603140000_init_import_model/migration.sql',
);
// PC-7d — calendar model. GET /v1/dashboard's tenant_counts includes
// calendarRepository.count() → the read 500s without the schema.
const CALENDAR_INIT_MIGRATION = resolve(
  ROOT,
  'libs/calendar/prisma/migrations/20260602120000_init_calendar_model/migration.sql',
);
const INGESTION_PACT = resolve(
  ROOT,
  'pact/pacts/ingestion-consumer-aramo-core.json',
);
const PROHIBITED_PACT = resolve(
  ROOT,
  'pact/pacts/prohibited-source-type-aramo-core.json',
);
const PORTAL_THIN_PACT = resolve(ROOT, 'pact/pacts/portal-thin-aramo-core.json');
// PC-1 — ats-web consumer, selection domain (the only live FE, Lead R1).
const ATS_WEB_PACT = resolve(ROOT, 'pact/pacts/ats-web-aramo-core.json');
// T8-P2 — requisition-import consumer (the future T8-CONNECTOR ingestion side).
const REQUISITION_IMPORT_PACT = resolve(
  ROOT,
  'pact/pacts/requisition-import-consumer-aramo-core.json',
);
// SKILL-TAX-1F-B2 — platform skill-governance console consumer.
const PLATFORM_GOVERNANCE_PACT = resolve(
  ROOT,
  'pact/pacts/platform-governance-consumer-aramo-core.json',
);
// DOC-4C (R1 seam C) — sign-service → apps/ats-service source-document pull.
const ESIGN_SOURCE_PACT = resolve(ROOT, 'pact/pacts/sign-service-aramo-core.json');
// ATI-SEP-1 T8 — the TI webhook publisher (consumer intelligence-webhook).
const INTELLIGENCE_WEBHOOK_PACT = resolve(ROOT, 'pact/pacts/intelligence-webhook-aramo-core.json');

const ISSUER = 'Aramo Core Auth';
const AUDIENCE = 'aramo-pact-provider-api-audience';
const ALG = 'RS256';

const RECRUITER_ID = '00000000-0000-0000-0000-0000000000bb';
const TENANT_ID = '11111111-1111-7111-8111-111111111111';
// SKILL-TAX-1F-B2 — the platform-tier principal + the platform tenant sentinel
// (libs/auth PLATFORM_TENANT_SENTINEL_ID) for the platform-governance-consumer pact.
const PLATFORM_ADMIN_ID = '01900000-0000-7000-8000-0000000ac001';
const PLATFORM_TENANT_SENTINEL_ID = '01900000-0000-7000-8000-000000000100';
// SKILL-TAX-1F-B2 — ids the platform-governance-consumer pact addresses (the accept
// interaction targets PLATFORM_PROPOSAL_ID; its payload references PLATFORM_SKILL_ID).
const PLATFORM_SKILL_ID = '01900000-0000-7000-8000-0000000ab001';
// ATI-SEP-1 A2 A-c (P1) — MatchingPolicy fixtures. v1 = the migration seed (fixed id);
// v2 = the DRAFT the activate interaction targets.
const PLATFORM_MATCHING_POLICY_V1_ID = '019a0000-0000-7000-8000-00000000a001';
const PLATFORM_MATCHING_POLICY_V2_ID = '01900000-0000-7000-8000-0000000ab0a2';
const MATCHING_POLICY_V1_THRESHOLDS = {
  backend_engineer: { count: 2, requires_ingested: true },
  frontend_engineer: { count: 2, requires_ingested: true },
  fullstack_engineer: { count: 2, requires_ingested: true },
  devops_sre: { count: 2, requires_ingested: true },
  data_engineer: { count: 2, requires_ingested: true },
  architect: { count: 3, requires_ingested: true },
  qa_test_engineer: { count: 2, requires_ingested: true },
  product_project_manager: { count: 2, requires_ingested: false },
  business_analyst: { count: 2, requires_ingested: false },
};
async function resetMatchingPolicy(c: Client): Promise<void> {
  await c.query(
    'TRUNCATE TABLE skills_taxonomy."MatchingPolicyAuditEvent", skills_taxonomy."MatchingPolicyVersion"',
  );
  await c.query(
    `INSERT INTO skills_taxonomy."MatchingPolicyVersion"
       (id, version_number, status, evidence_thresholds, note, created_at, activated_at)
     VALUES ($1::uuid, 1, 'ACTIVE', $2::jsonb, 'Seed', now(), now())`,
    [PLATFORM_MATCHING_POLICY_V1_ID, JSON.stringify(MATCHING_POLICY_V1_THRESHOLDS)],
  );
}
const PLATFORM_PROPOSAL_ID = '01900000-0000-7000-8000-0000000ab002';
// M3 PR-9 §4.8 — portal-thin pact uses TALENT_SUB as the talent id; the
// portal JWT's `sub` claim carries this value, and the GET /v1/portal/*
// endpoints derive talent_id from authContext.sub. Must match the
// pact/consumers/portal-thin/src/portal-*.consumer.test.ts constant.
const PORTAL_TALENT_ID = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa';

// Portal P1 PR-2a — the portal_identity schema (PortalUser) so the OPEN-4 chain
// (portalJwt.sub = PortalUser.id → cluster_id) resolves in the provider. The
// portal-thin records/consent interactions seed a PortalUser via
// seedPortalUserFixture below.
const PORTAL_IDENTITY_MIGRATION = resolve(
  ROOT,
  'libs/portal-identity/prisma/migrations/20260714120000_init_portal_identity/migration.sql',
);

// E1-d — the placement schema (spine + offer/outbox + reason cols). The
// ats-web placement.consumer pact reads /v1/placements* whose regenerated
// client SELECTs these columns; all three apply here.
const PLACEMENT_INIT_MIGRATION = resolve(
  ROOT,
  'libs/placement/prisma/migrations/20260803180000_init_placement_model/migration.sql',
);
const PLACEMENT_OFFER_MIGRATION = resolve(
  ROOT,
  'libs/placement/prisma/migrations/20260805120000_placement_offer_and_outbox/migration.sql',
);
const PLACEMENT_REASON_MIGRATION = resolve(
  ROOT,
  'libs/placement/prisma/migrations/20260807120000_placement_fallthrough_reason/migration.sql',
);
// E4 — additive replacement-lineage column; the Prisma client now selects it.
const PLACEMENT_REPLACEMENT_MIGRATION = resolve(
  ROOT,
  'libs/placement/prisma/migrations/20260808120000_placement_replacement_link/migration.sql',
);
// Track 4 — ContractAssignment (the consumption authority) + its lifecycle. Post
// T4-B2 the requisition read DERIVES openings_available from the ACTIVE
// ContractAssignment count, so the provider DB must carry this table or the
// requisition GET (which the ats-web requisition pact verifies) would 500.
const PLACEMENT_CONTRACT_ASSIGNMENT_MIGRATION = resolve(
  ROOT,
  'libs/placement/prisma/migrations/20260809120000_placement_contract_assignment/migration.sql',
);
// Slice #3 — expected_end_at + AssignmentExtension. A SEPARATE const + apply-list
// entry (single-path resolve — never a 2nd resolve() arg → ENOTDIR).
const PLACEMENT_ASSIGNMENT_EXTENSION_MIGRATION = resolve(
  ROOT,
  'libs/placement/prisma/migrations/20260825120000_assignment_extension_horizon/migration.sql',
);
// Slice #4 — Commercial Approval: CommercialRevisionProposal aggregate + event log.
// A SEPARATE const + apply-list entry (single-path resolve — never a 2nd resolve() arg → ENOTDIR).
const PLACEMENT_COMMERCIAL_PROPOSAL_MIGRATION = resolve(
  ROOT,
  'libs/placement/prisma/migrations/20260826120000_commercial_revision_proposal/migration.sql',
);
const PLACEMENT_ASSIGNMENT_ENDED_MIGRATION = resolve(
  ROOT,
  'libs/placement/prisma/migrations/20260810100000_placement_assignment_ended_value/migration.sql',
);
const PLACEMENT_ASSIGNMENT_GUARD_MIGRATION = resolve(
  ROOT,
  'libs/placement/prisma/migrations/20260810110000_placement_assignment_aware_guard/migration.sql',
);
const PLACEMENT_ASSIGNMENT_END_REASON_MIGRATION = resolve(
  ROOT,
  'libs/placement/prisma/migrations/20260810120000_placement_assignment_end_reason/migration.sql',
);
// Track 5 / T5-P1 — the additive AssignmentRateVersion table. Applied so the
// provider schema carries it; the STARTED path INSERTs the initial rate version.
const PLACEMENT_ASSIGNMENT_RATE_VERSION_MIGRATION = resolve(
  ROOT,
  'libs/placement/prisma/migrations/20260810130000_t5_assignment_rate_version/migration.sql',
);
// Track 6 / T6-B1 — the effective-window substrate. Applied so the provider schema
// carries the cancelled_* columns the regenerated client selects, plus the interval
// CHECK, btree_gist overlap EXCLUDE, and governed effective_to first-close trigger.
const PLACEMENT_EFFECTIVE_WINDOW_MIGRATION = resolve(
  ROOT,
  'libs/placement/prisma/migrations/20260812140000_t6_b1_effective_window_substrate/migration.sql',
);
// Track 6 / T6-B3 — the commercial-cancellation substrate. Applied so the provider
// schema carries ContractAssignment.ended_at (the regenerated client selects it) and
// the extended ARV trigger (cancellation + future-only re-open branches), preserving
// the B1 first-close and tenant-reset DELETE behaviour.
const PLACEMENT_COMMERCIAL_CANCELLATION_MIGRATION = resolve(
  ROOT,
  'libs/placement/prisma/migrations/20260813130000_t6_b3_commercial_cancellation/migration.sql',
);
// Track 7 / T7-P1 — the PermanentPlacement substrate. Applied so the provider schema
// carries PlacementProcess.placement_kind (the regenerated client selects it on every
// PlacementProcess read) plus the PermanentPlacement table/enums the capacity union
// queries (SEPARATE const — never a 2nd resolve() arg, the ENOTDIR trap).
const PLACEMENT_PERMANENT_PLACEMENT_MIGRATION = resolve(
  ROOT,
  'libs/placement/prisma/migrations/20260814120000_t7_permanent_placement/migration.sql',
);
// Track 7 / T7-P2 — falloff + remedy substrate. Applied so the provider schema carries
// PermanentPlacement.falloff_* columns (the regenerated client selects them) + the
// PermanentPlacementRemedy table (SEPARATE const — never a 2nd resolve() arg, ENOTDIR).
const PLACEMENT_FALLOFF_REMEDY_MIGRATION = resolve(
  ROOT,
  'libs/placement/prisma/migrations/20260815120000_t7_p2_falloff_remedy/migration.sql',
);
// Track 7 / T7-P3 — guarantee-term-versioning substrate. Applied so the provider schema carries
// the PermanentPlacement.guarantee_terms_* provenance columns (the regenerated client selects
// them) + the PermanentPlacementGuaranteeTermVersion table (SEPARATE const — never a 2nd
// resolve() arg, ENOTDIR).
const PLACEMENT_GUARANTEE_TERMS_MIGRATION = resolve(
  ROOT,
  'libs/placement/prisma/migrations/20260816120000_t7_p3_guarantee_term_versioning/migration.sql',
);
// Track 7 / T7-PX — Contract-to-Permanent conversion substrate. Applied so the provider schema
// carries the CONVERTED_TO_PERMANENT enum value + the PermanentPlacementConversionLineage table
// (SEPARATE const — never a 2nd resolve() arg, ENOTDIR).
const PLACEMENT_CONVERSION_MIGRATION = resolve(
  ROOT,
  'libs/placement/prisma/migrations/20260817120000_t7_px_contract_to_permanent_conversion/migration.sql',
);
// Offer Lifecycle (D6) — the offer aggregate + the placement.offer_id column.
// Applied so the regenerated client's offer_id SELECT on PlacementProcess reads
// resolves (else the provider 500s). SEPARATE consts (never a 2nd resolve() arg).
const PLACEMENT_OFFER_INIT_MIGRATION = resolve(
  ROOT,
  'libs/placement/prisma/migrations/20260824120000_init_offer_model/migration.sql',
);
const PLACEMENT_OFFER_ID_MIGRATION = resolve(
  ROOT,
  'libs/placement/prisma/migrations/20260824130000_placement_offer_id/migration.sql',
);
// L4 P1 — Offer.comp_* columns (ADD nullable). Applied so the regenerated client's
// offer comp SELECT resolves (else the provider 500s). SEPARATE const (never a 2nd resolve() arg).
const OFFER_COMPENSATION_MIGRATION = resolve(
  ROOT,
  'libs/placement/prisma/migrations/20260901130000_offer_compensation_snapshot/migration.sql',
);
// L4-B / P2 — offer.OfferRevision append-only history table. SEPARATE const (ENOTDIR).
const OFFER_REVISION_MIGRATION = resolve(
  ROOT,
  'libs/placement/prisma/migrations/20260901140000_offer_revision_history/migration.sql',
);
// L4-0 — the fail-loud PlacementState collapse to 6 values. Applied LAST among the
// placement migrations (after the T4-C guard + offer_id) so the CREATE OR REPLACE of
// the two guard bodies lands on the final schema. SEPARATE const (never a 2nd resolve() arg — ENOTDIR).
const PLACEMENT_OFFER_STATE_COLLAPSE_MIGRATION = resolve(
  ROOT,
  'libs/placement/prisma/migrations/20260901120000_l4_placement_offer_state_collapse/migration.sql',
);
// Lane 2 / L2-I (D4b) — the client_selection schema (L2-F init + the InterviewSession table).
// The hiring-funnel read's INTERVIEW stage sources the FIRST interview per grain from
// client_selection."InterviewSession" (via the INTERVIEW_HISTORY_PORT adapter); without these
// the provider's regenerated client 500s on GET /v1/reports/hiring-funnel. SEPARATE consts
// (never a 2nd resolve() arg); applied in order (init creates the schema + parent the
// InterviewSession migration references).
const CLIENT_SELECTION_INIT_MIGRATION = resolve(
  ROOT,
  'libs/client-selection/prisma/migrations/20260829120000_l2f_init_client_selection/migration.sql',
);
const CLIENT_SELECTION_INTERVIEW_SESSION_MIGRATION = resolve(
  ROOT,
  'libs/client-selection/prisma/migrations/20260830120000_l2f2_interview_session/migration.sql',
);
// L3-D — SEPARATE const (never a 2nd resolve() arg — that ENOTDIRs).
const CLIENT_SELECTION_INTERVIEW_ROUND_MIGRATION = resolve(
  ROOT,
  'libs/client-selection/prisma/migrations/20260831130000_l3d_interview_round_unique/migration.sql',
);
// Calendar/Interview Slice B — additive scheduled_end_at + timezone. SEPARATE const
// (never a 2nd resolve() arg). Applied AFTER the session table + round index exist.
const CLIENT_SELECTION_INTERVIEW_SCHEDULING_MIGRATION = resolve(
  ROOT,
  'libs/client-selection/prisma/migrations/20260930120000_calint_b_interview_scheduling_fields/migration.sql',
);
// Calendar/Interview Slice C — additive meeting_interaction_id. SEPARATE const.
const CLIENT_SELECTION_INTERVIEW_MEETING_MIGRATION = resolve(
  ROOT,
  'libs/client-selection/prisma/migrations/20260930130000_calint_c_interview_meeting_link/migration.sql',
);
// Track 4 / T4-B2 §6 — the dedicated stored openings_available DROP. Applied here so
// the provider schema matches the retired-column reality; the requisition read is
// derived and does not depend on the physical column.
const REQUISITION_DROP_OPENINGS_AVAILABLE_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260811120000_t4b2_drop_openings_available/migration.sql',
);
// Track 8 / T8-P1 — the partial-unique external-identity index. Needed so the
// T8-P2 requisition-import interaction's createForImport path (and its
// conflict-on-replay behavior) matches production.
const REQUISITION_EXTERNAL_IDENTITY_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260812130000_t8p1_requisition_external_identity_unique/migration.sql',
);
// WL-B1 — additive canonical Requisition postal_code column (ADD-not-rename).
// Applied last (only needs the Requisition table to exist).
const REQUISITION_POSTAL_CODE_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260907120000_add_requisition_postal_code/migration.sql',
);
// Talent Lifecycle R1–R5 Impl Directive v1.2 §6.5 (S3) — additive hold-detail columns on the
// lifecycle event (needs the RequisitionLifecycleEvent table + nullable next_status).
const REQUISITION_S3_HOLD_DETAILS_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20261021090000_s3_requisition_hold_details/migration.sql',
);

// Constants used by the consent-read given-states (and formerly the retired
// thin consumer). The talent uuid matches the value the consumer tests
// use; the recruiter actor uuid matches the audit-row value the pacts
// assert with a regex matcher.
const PACT_TALENT_ID = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa';
// ATI-SEP-1 T8 — TEST-ONLY TI webhook secret + the marker the intelligence-webhook
// consumer records in place of a (time-bound) valid signature.
const PACT_INTELLIGENCE_WEBHOOK_SECRET = 'pact-test-intelligence-webhook-secret';
const PACT_WEBHOOK_VALID_SIGNATURE = 'pact-valid-signature';
// TIP-E2E INC-3 — fixed technical-screening fixture ids (mirrored in
// pact/consumers/ats-web/src/technical-screening.consumer.test.ts).
const PACT_SCREENING_SESSION_ID = '0192f3c0-0000-7000-8000-00000000c501';
const PACT_SCREENING_FINDING_ID = '0192f3c0-0000-7000-8000-00000000c502';
const PACT_RECRUITER_ACTOR_ID = '00000000-0000-7000-8000-000000000bb1';

// Migration files contain dollar-quoted PL/pgSQL bodies (the
// TalentConsentEvent immutability trigger), so the naive ;-split used by
// the auth-service verifier doesn't work here. pg's Client.query()
// accepts multi-statement strings via the simple query protocol — we
// hand each migration file in whole, which preserves the dollar quotes.

describe.skipIf(process.env['ARAMO_RUN_PACT_PROVIDER'] !== '1')(
  'pact provider verification — aramo-core (apps/ats-service)',
  () => {
    let container: StartedPostgreSqlContainer;
    let app: INestApplication;
    let module: TestingModule;
    let port = 0;
    let savedEnv: Partial<Record<string, string | undefined>> = {};
    let accessJwt: string;
    let portalJwt: string;
    // M3 PR-9 §4.8 — ingestion-typed JWT for the portal-thin 403 test
    // ("an ingestion-consumer token (non-portal)"); the controller's
    // per-route consumer_type check rejects it with 403.
    let ingestionJwt: string;
    // TR-15 B1 — a recruiter-tenant session that LACKS consent:decision-log:read
    // (a general authenticated principal), for the decision-log 403 refusal pact.
    let insufficientJwt: string;
    // T9-B4 — a recruiter session WITH report:read but WITHOUT
    // assignment:commercials:read, for the margin compound-gate 403 refusal pact
    // (§15: reporting access is not sufficient; the commercial scope is required).
    let reportOnlyJwt: string;
    // SKILL-TAX-1F-B2 — a PLATFORM-tier session (consumer_type=platform, tenant_id =
    // the platform sentinel) holding platform:skill:read + platform:skill:manage, for
    // the platform-governance-consumer happy-path interactions. A tenant-tier token
    // (accessJwt) is rewritten onto the tripwire 403 interaction instead.
    let platformJwt: string;
    // HF-AUTH-1 — the version-keyed configurable resolver bound over AppModule
    // (MODE A). Each token below is minted with an authz_version returned by
    // grant(...), which registers that token's scopes for server-side resolution.
    const pactAuthzResolver = new PactConfigurableResolver();
    // ATI-SEP-1 (ADR-0036 §3) — the in-process Talent Intelligence stub the ATS
    // IntelligenceClient calls (INTELLIGENCE_SERVICE_URL). resetAllRows resets it;
    // TI-backed states program it. `tiConfigured` backs the overridden integration
    // config's `configured` flag so a state can exercise NOT_CONFIGURED.
    const tiStub = new TiStub();
    const tiConfigured = { value: true };
    let tiStubUrl = '';
    // Assigned in beforeAll before any state handler runs; initialized empty
    // for strict null-checks compliance.
    let dbUrl = '';

    // M4 PR-5 §4.10 — state-isolation tracking for override-create
    // interactions. Each override state handler captures the pre-execution
    // TalentJobExamination row hash here keyed by examination_id; the
    // afterEach hook re-reads the row, computes the post-execution hash,
    // and asserts byte-identity. Mismatches are collected as violations
    // and asserted-empty after verifier.verifyProvider() returns so the
    // Pact verification fails when an override write mutates the
    // examination row. This is the FIRST Aramo Pact contract enforcing
    // a state-isolation invariant (directive §4.10).
    const overrideStateIsolation: {
      preHash: Map<string, string>;
      violations: string[];
    } = { preHash: new Map(), violations: [] };

    // M4 PR-7 §4.9 — state-isolation tracking for submittal-revoke
    // interactions. Each revoke state handler captures the pre-execution
    // TalentJobEvidencePackage row hash here (keyed by
    // evidence_package_id) when the submittal exists; the afterEach hook
    // re-reads the row, computes the post-execution hash, and asserts
    // byte-identity. Mismatches are collected as violations and
    // asserted-empty after verifier.verifyProvider() returns so the
    // Pact verification fails when a revoke write mutates the evidence
    // package row. Ruling 6 (refined) per directive §4.9: applies to
    // ALL 4 PR-7 interactions (1 success + 3 refusals); each
    // seedSubmittalRevokeFixture call captures preHash when
    // submittalExists is true; afterEach verifies byte-identity
    // regardless of whether the route succeeded or refused. Mirrors the
    // overrideStateIsolation pattern from M4 PR-5.
    const evidencePackageStateIsolation: {
      preHashes: Map<string, string>;
      violations: string[];
    } = { preHashes: new Map(), violations: [] };

    async function withClient<T>(fn: (c: Client) => Promise<T>): Promise<T> {
      const c = new Client({ connectionString: dbUrl });
      await c.connect();
      try {
        return await fn(c);
      } finally {
        await c.end();
      }
    }

    // DOC-1b — seed a TalentDocument as a projection over the canonical
    // documents.Document quartet (Document + Revision + Artifact + Association).
    // DocumentTypes are seeded by the DOC-1b migration; the reduced TalentDocument
    // is linked by document_id. The edition-read projection reads the generic
    // metadata (filename/mime/uploaded_at) back out of documents.
    const TALENT_DOC_TYPE_IDS: Record<string, string> = {
      resume: '01900000-0000-7000-8000-0000000002d1',
      cover_letter: '01900000-0000-7000-8000-0000000002d2',
      certification: '01900000-0000-7000-8000-0000000002d3',
      work_sample: '01900000-0000-7000-8000-0000000002d4',
      reference_letter: '01900000-0000-7000-8000-0000000002d5',
      other: '01900000-0000-7000-8000-0000000002d6',
    };
    async function seedTalentDocumentCanonical(
      c: Client,
      a: {
        talentDocumentId: string;
        talentId: string;
        tenantId: string;
        actorId: string;
        documentType: string;
        filename: string;
        storageRef: string;
        mimeType: string;
        sizeBytes: number;
        uploadedAt: string;
        isActive?: boolean;
      },
    ): Promise<void> {
      const { randomUUID } = require('node:crypto') as typeof import('node:crypto');
      const docId = randomUUID();
      const revId = randomUUID();
      const artId = randomUUID();
      const assocId = randomUUID();
      const active = a.isActive ?? true;
      await c.query(
        `INSERT INTO documents."Document" ("id","tenant_id","document_type_id","title","status","execution_mode","source_kind","created_by","created_at")
         VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5,'NO_SIGNATURE','UPLOADED',$6::uuid,$7::timestamptz)`,
        [docId, a.tenantId, TALENT_DOC_TYPE_IDS[a.documentType], a.filename, active ? 'EXECUTED' : 'VOIDED', a.actorId, a.uploadedAt],
      );
      await c.query(
        `INSERT INTO documents."DocumentRevision" ("id","tenant_id","document_id","revision_number","mime_type","byte_size","content_sha256","status","created_by","created_at","frozen_at")
         VALUES ($1::uuid,$2::uuid,$3::uuid,1,$4,$5,'unknown','FROZEN',$6::uuid,$7::timestamptz,$7::timestamptz)`,
        [revId, a.tenantId, docId, a.mimeType, a.sizeBytes, a.actorId, a.uploadedAt],
      );
      await c.query(
        `INSERT INTO documents."DocumentArtifact" ("id","tenant_id","revision_id","document_id","artifact_role","storage_provider","storage_locator","mime_type","byte_size","sha256","immutability_state","retention_class","created_at","created_by")
         VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,'SOURCE_UPLOAD','aramo-s3',$5,$6,$7,'unknown','FROZEN','TALENT_DOCUMENT',$8::timestamptz,$9::uuid)`,
        [artId, a.tenantId, revId, docId, a.storageRef, a.mimeType, a.sizeBytes, a.uploadedAt, a.actorId],
      );
      await c.query(
        `INSERT INTO documents."DocumentAssociation" ("id","tenant_id","document_id","resource_type","resource_id","relationship","created_at","created_by")
         VALUES ($1::uuid,$2::uuid,$3::uuid,'TALENT',$4::uuid,'SUBJECT',$5::timestamptz,$6::uuid)`,
        [assocId, a.tenantId, docId, a.talentId, a.uploadedAt, a.actorId],
      );
      await c.query(
        `INSERT INTO talent_evidence."TalentDocument" ("id","talent_id","tenant_id","parse_status","consent_scope_at_upload","retention_policy","is_active","document_id")
         VALUES ($1::uuid,$2::uuid,$3::uuid,'parsed'::"talent_evidence"."TalentDocumentParseStatus",ARRAY[]::text[],'default'::"talent_evidence"."TalentDocumentRetentionPolicy",$4,$5::uuid)`,
        [a.talentDocumentId, a.talentId, a.tenantId, active, docId],
      );
    }

    // Truncate every table the consent + ingestion pacts touch so each
    // interaction starts from a known-empty floor. The Pact verifier runs
    // interactions in sequence; without a reset a prior interaction's
    // rows would shadow the next.
    // ATS-QA-1 I-4 — education entries + their edit lineage, cleared so the
    // Talent 360 read pins education: [] regardless of interaction order.
    async function resetEducationRows(c: Client): Promise<void> {
      await c.query('TRUNCATE TABLE talent_evidence."TalentEducationEntry" CASCADE');
      await c.query('TRUNCATE TABLE talent_evidence."EducationEntryRetirement" CASCADE');
      await c.query('TRUNCATE TABLE talent_evidence."EducationEntryAuditEvent" CASCADE');
    }

    async function resetAllRows(c: Client): Promise<void> {
      await c.query('TRUNCATE TABLE ingestion."RawPayloadReference" CASCADE');
      await c.query('TRUNCATE TABLE consent."TalentConsentEvent" CASCADE');
      await c.query('TRUNCATE TABLE consent."IdempotencyKey" CASCADE');
      await c.query('TRUNCATE TABLE consent."OutboxEvent" CASCADE');
      await c.query('TRUNCATE TABLE audit."ConsentAuditEvent" CASCADE');
      // M365-SCHED-1 A1 — scheduling evidence/ledger/audit, so a prior interaction's
      // reschedule/cancel mutation never leaks into the next (the seeded-meeting state
      // uses ON CONFLICT DO NOTHING; without this a cancelled row would 409 a later
      // reschedule). CommunicationInteraction CASCADE clears its associations.
      await c.query('TRUNCATE TABLE communications."CommunicationInteraction" CASCADE');
      await c.query('TRUNCATE TABLE communications."MeetingSchedulingOperation" CASCADE');
      await c.query('TRUNCATE TABLE audit."MeetingSchedulingAuditEvent" CASCADE');
      // M3 PR-8 — match-list state handlers seed rows into these tables;
      // truncate them at the start of every interaction so a prior
      // interaction's data doesn't leak forward.
      await c.query('TRUNCATE TABLE examination."TalentJobExamination" CASCADE');
      // T1-a — job_domain.Requisition retired; the ATS requisition is truncated
      // with the rest of the requisition schema elsewhere in this reset.
      // The retired pre-Talent entity schema is dropped; no provider state
      // seeds it (nothing reads it).
      // 4e-selection-key — selection.talent_id references TalentRecord.
      await c.query('TRUNCATE TABLE talent_record."TalentRecord" CASCADE');
      // TIP-E2E INC-3 — technical screening (UUID-only refs → not cascaded by
      // TalentRecord). Truncate so a session opened by one interaction never
      // leaks into the next screening read.
      // INC-3 A1 — the A1 tables too, so a note added by one interaction never
      // leaks into another interaction's DRAFT detail.
      await c.query('TRUNCATE TABLE technical_screening."ScreeningEvent", technical_screening."ScreeningEvidencePublication", technical_screening."ScreeningFindingCitation", technical_screening."ScreeningAssistSuggestion", technical_screening."ScreeningNote", technical_screening."ScreeningQuestion", technical_screening."ScreeningAiGeneration", technical_screening."ScreeningTranscriptLink", technical_screening."ScreeningFinding", technical_screening."ScreeningSession"');
      // TALENT-INTEL-1 TI-1D-C — the resume-edition substrate (talent_evidence,
      // UUID-only refs → not cascaded by TalentRecord). Truncate so fixed-id
      // edition/document fixtures don't collide across interactions.
      await c.query('TRUNCATE TABLE talent_evidence."TalentResumeDefault" CASCADE');
      await c.query('TRUNCATE TABLE talent_evidence."TalentResumeEdition" CASCADE');
      // TI-1F — the resume-extraction review draft (fixed-id fixtures across the
      // confirm/reject interactions collide on the (tenant, source_kind, source_ref)
      // unique key unless reset between interactions).
      await c.query('TRUNCATE TABLE talent_evidence."ResumeExtractionDraft" CASCADE');
      // Durable Async Talent Intake — the durable intake parent + its outbox
      // (fixed-id fixtures collide on (tenant, storage_key) unless reset).
      await c.query('TRUNCATE TABLE talent_evidence."TalentIntakeDraft" CASCADE');
      await c.query('TRUNCATE TABLE talent_evidence."TalentIntakeOutboxEvent" CASCADE');
      // TI-1G — fixed-id work-auth fixtures must not collide across interactions.
      await c.query('TRUNCATE TABLE talent_evidence."TalentWorkAuthorization" CASCADE');
      await c.query('TRUNCATE TABLE talent_evidence."TalentDocument" CASCADE');
      // DOC-1b — the canonical documents backing TalentDocument (CASCADE clears
      // Revision/Artifact/Association/Event; the SYSTEM DocumentTypes seeded by
      // the DOC-1b migration are NOT truncated — the seeds reference them by id).
      await c.query('TRUNCATE TABLE documents."Document" CASCADE');
      // TI-1H — per-edition resume-text rows (the edition-text read state seeds a
      // fixed-id row; truncate so it does not collide across interactions).
      await c.query('TRUNCATE TABLE talent_record."talent_resume_text" CASCADE');
      // M4 PR-3 — submittal-create state handlers seed an examination
      // and trigger buildPackage which writes the evidence package +
      // submittal record. Truncate both tables so prior runs don't leak.
      // M5 PR-8b1 §4.9 — TalentSubmittalEvent has FK to TalentSubmittalRecord;
      // CASCADE on the parent truncates child rows, but explicit child
      // TRUNCATE here mirrors the selection-side pattern (line ~308)
      // for clarity. No PR-8b1 state handlers append rows to this table
      // yet (substrate-only PR).
      await c.query('TRUNCATE TABLE submittal."TalentSubmittalEvent" CASCADE');
      await c.query('TRUNCATE TABLE submittal."TalentSubmittalRecord" CASCADE');
      // L8-B1 — the submit-to-client orchestrator writes the pipeline mirror + the
      // submittal_policy consumption/provenance; truncate so a prior interaction's
      // pipeline episode or consumption fact never leaks into the next.
      await c.query('TRUNCATE TABLE pipeline."PipelineStatusHistory" CASCADE');
      // TI-1D-D — the append-only Requisition-context resume-selection history.
      // Must reset like every other pipeline table so a state seeding a fixed-id
      // selection row can run more than once (duplicate-PK otherwise).
      await c.query('TRUNCATE TABLE pipeline."TalentRequisitionResume" CASCADE');
      await c.query('TRUNCATE TABLE pipeline."Pipeline" CASCADE');
      await c.query('TRUNCATE TABLE submittal_policy."SubmittalConsumption" CASCADE');
      await c.query('TRUNCATE TABLE submittal_policy."SubmittalPolicyEvent" CASCADE');
      await c.query('TRUNCATE TABLE submittal_policy."RequisitionSubmittalPolicy" CASCADE');
      await c.query('TRUNCATE TABLE evidence."TalentJobEvidencePackage" CASCADE');
      // M4 PR-5 — override-create state handlers seed an examination and
      // the controller persists override rows at request time. Truncate
      // ExaminationOverride so prior runs don't leak.
      await c.query('TRUNCATE TABLE examination."ExaminationOverride" CASCADE');
      // M5 PR-4 — selection-* state handlers seed TalentSelection +
      // TalentSelectionEvent rows + the controller persists more on
      // create/transition. Truncate so prior runs don't leak.
      await c.query('TRUNCATE TABLE selection."TalentSelectionEvent" CASCADE');
      await c.query('TRUNCATE TABLE selection."TalentSelection" CASCADE');
      // M6 PR-2 §3 — selection + submittal OutboxEvent. Each state-
      // transition emit point now writes an outbox row inside the same
      // $transaction; truncate per interaction so prior runs don't leak.
      await c.query('TRUNCATE TABLE selection."OutboxEvent" CASCADE');
      await c.query('TRUNCATE TABLE submittal."OutboxEvent" CASCADE');
      // M5 PR-6 — outreach-send state handlers cause AiDraftService to
      // append audit-event rows for each generateDraft call. Truncate so
      // prior runs don't leak forward across pact interactions.
      await c.query('TRUNCATE TABLE ai_draft."AiDraftEvent" CASCADE');
      // PC-5a — company + contact desk. TRUNCATE Company CASCADE also clears
      // CompanyDepartment + UserClientAssignment + TeamClientOwnership (all
      // FK company_id ON DELETE CASCADE). Contact has no FK (company_id is a
      // logical ref) so it is truncated explicitly.
      await c.query('TRUNCATE TABLE company."Company" CASCADE');
      await c.query('TRUNCATE TABLE contact."Contact" CASCADE');
      // PC-5b — requisition spine. TRUNCATE Requisition CASCADE clears
      // RequisitionAssignment (FK requisition_id ON DELETE CASCADE). profile-
      // confirm writes job_domain.Job + GoldenProfile (job_domain.Requisition
      // is already truncated above); clear them so prior confirms don't leak.
      await c.query('TRUNCATE TABLE requisition."Requisition" CASCADE');
      await c.query('TRUNCATE TABLE job_domain."Job" CASCADE');
      await c.query('TRUNCATE TABLE job_domain."GoldenProfile" CASCADE');
      // PC-5c — pipeline + activity. TRUNCATE Pipeline CASCADE clears
      // PipelineStatusHistory (FK pipeline_id ON DELETE CASCADE); the
      // transition write also appends an activity + a history row, cleared
      // here per interaction. Activity is standalone (no FK).
      await c.query('TRUNCATE TABLE pipeline."Pipeline" CASCADE');
      await c.query('TRUNCATE TABLE activity."Activity" CASCADE');
      // E1-d — placement read pacts seed PlacementProcess + PlacementProcessEvent.
      // TRUNCATE PlacementProcess CASCADE also clears its event/outbox children
      // (FK placement_process_id). Cleared per interaction so a prior placement
      // state does not shadow the empty-collection / not-found interactions.
      await c.query('TRUNCATE TABLE placement."PlacementProcess" CASCADE');
      // Track 6 / T6-B2 — the assignment + rate-version tables are UUID-linked (no FK),
      // so the PlacementProcess CASCADE does not clear them. TRUNCATE bypasses the
      // AssignmentRateVersion append-only DELETE-reject trigger (a table-level op).
      await c.query('TRUNCATE TABLE placement."AssignmentRateVersion", placement."ContractAssignment" CASCADE');
      // Slice #4 — Commercial Approval: the CommercialRevisionProposal aggregate is
      // UUID-linked to the assignment (no FK), so the CASCADE above does not clear it.
      // TRUNCATE (CASCADE reaches its event-log child) bypasses the append-only trigger.
      await c.query('TRUNCATE TABLE placement."CommercialRevisionProposal" CASCADE');
      // Track 7 / T7-P5 — the permanent-placement aggregate + its children are
      // UUID-linked to PlacementProcess (NO FK), so the CASCADE above does not
      // clear them. PermanentPlacementRemedy + PermanentPlacementEvent FK to
      // PermanentPlacement, so TRUNCATE PermanentPlacement CASCADE clears them;
      // the guarantee-term-version table has no FK (a plain requisition_id axis),
      // so it needs its own TRUNCATE. A table-level TRUNCATE bypasses the
      // append-only DELETE-reject row triggers on the remedy + term-version tables
      // (the AssignmentRateVersion precedent above). Cleared per interaction so a
      // prior T7 state cannot shadow the null / empty / not-found interactions.
      await c.query(
        'TRUNCATE TABLE placement."PermanentPlacement", placement."PermanentPlacementGuaranteeTermVersion" CASCADE',
      );
      // PC-5d — task + attachment (no FK; standalone truncates). The
      // attachment 'talent' owner lives in talent_record."TalentRecord",
      // already truncated above.
      await c.query('TRUNCATE TABLE task."Task" CASCADE');
      await c.query('TRUNCATE TABLE attachment."Attachment" CASCADE');
      // ATI-SEP-1 T10 WP2 — the ATS-local sourcing / duplicate-advisory substrate.
      // talent_duplicate_advisory + talent_record_sourced_arrival + intelligence_link
      // FK TalentRecord (cleared by the CASCADE above); SourcedTalent (no FK, its own
      // schema) and the TI webhook inbox (no FK) are truncated explicitly.
      // SavedList CASCADE (below) clears SavedListEntry. RawPayloadReference (the
      // arrival's legal-basis source) is already truncated above (ingestion).
      await c.query('TRUNCATE TABLE sourced_talent."SourcedTalent" CASCADE');
      await c.query('TRUNCATE TABLE talent_record."talent_duplicate_advisory" CASCADE');
      await c.query('TRUNCATE TABLE talent_record."talent_record_sourced_arrival" CASCADE');
      await c.query('TRUNCATE TABLE talent_record."talent_intelligence_inbound_event" CASCADE');
      // ATI-SEP-1 — Talent Intelligence is OFF by default for every interaction:
      // drop the verifier tenant's `intelligence` capability and reset the TI stub;
      // a TI-backed state re-grants it (grantIntelligence) and programs the stub.
      await c.query(`DELETE FROM entitlement."TenantEntitlement" WHERE capability = 'intelligence'`);
      tiStub.reset();
      tiConfigured.value = true;
      // Portal P1 PR-2b — portal_identity.PortalUser (id = portalJwt sub) is
      // seeded by BOTH the no-records and one-record states; truncate so the
      // second state to run does not conflict on the primary key. UUID-only
      // cluster ref, no FK dependents.
      await c.query('TRUNCATE TABLE portal_identity."PortalUser" CASCADE');
      await c.query('TRUNCATE TABLE saved_list."SavedList" CASCADE');
      // PC-7b — identity + settings. TRUNCATE Tenant CASCADE clears Site (FK) +
      // memberships/teams; IdentityAuditEvent (nullable tenant_id, no FK) and
      // settings.TenantSetting are standalone.
      await c.query('TRUNCATE TABLE identity."Tenant" CASCADE');
      // Inc-3 PR-3.7 (Lead scope amendment — the write-freeze retrofit extends to
      // the pact provider harness) — the global TenantWriteFreezeInterceptor reads
      // identity.Tenant.status on EVERY authenticated mutation. Ensure the status
      // column exists (no-op once the pre-lifecycle-status list carries it) so
      // findLifecycleById can read it; a state handler's own tenant seed then
      // defaults to PROVISIONED (which writes normally), and the requestFilter
      // backfills an ACTIVE tenant for interactions that seed none. NOT seeded
      // here — seeding in resetAllRows would pre-empt a state handler's tenant
      // row (its ON CONFLICT DO NOTHING would skip, dropping e.g. allowed_domain).
      await c.query(
        `ALTER TABLE identity."Tenant" ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'PROVISIONED'`,
      );
      await c.query('TRUNCATE TABLE identity."IdentityAuditEvent" CASCADE');
      await c.query('TRUNCATE TABLE settings."TenantSetting" CASCADE');
      // PC-7c — User + Role are global (no tenant FK); CASCADE clears
      // memberships, membership-roles, team-memberships, edges, invitations.
      await c.query('TRUNCATE TABLE identity."User" CASCADE');
      await c.query('TRUNCATE TABLE identity."Role" CASCADE');
      // PC-7d — import model. TRUNCATE ImportBatch CASCADE; ImportFailure is
      // truncated explicitly (its import_batch_id FK is not declared ON DELETE
      // CASCADE) so a prior failures interaction's rows do not leak.
      await c.query('TRUNCATE TABLE import."ImportBatch" CASCADE');
      await c.query('TRUNCATE TABLE import."ImportFailure" CASCADE');
    }

    // 4e-rest-b — seed the portal talent's TalentRecord for the portal-thin
    // pacts. findSelfProfile re-homed OFF Core (Talent+overlay) ONTO the
    // TalentRecord heart, so the fixture now seeds one talent_record row.
    // The portal JWT's sub is PORTAL_TALENT_ID; the controller derives
    // talent_id from authContext.sub (= the TalentRecord id) and tenant_id
    // from authContext.tenant_id (TENANT_ID). tenant_status + source_channel
    // are set non-null so the reader's un-statused → 404 guard is satisfied
    // (the pact matches both as non-null). Both states ("profile P" and
    // "consent grants G") use the same fixture; consent grants are seeded
    // separately via seedConsentEvent.
    // Portal P1 PR-2a — seed a PortalUser whose id IS the portalJwt sub, with
    // cluster_id NULL, so the OPEN-4 chain resolves to an EMPTY record set (the
    // minimal-green portal-thin interactions: records 200-empty + consent
    // out-of-chain 404). PR-2b's deeper pact seeds the full chain.
    async function seedPortalUserWithNoRecords(c: Client): Promise<void> {
      await c.query(
        `INSERT INTO portal_identity."PortalUser"
           (id, email_normalized, cluster_id, created_at, updated_at)
         VALUES ($1, 'portal-thin@example.com', NULL, NOW(), NOW())`,
        [PORTAL_TALENT_ID],
      );
    }

    async function seedConsentEvent(
      c: Client,
      opts: {
        id: string;
        scope: string;
        action: 'granted' | 'revoked';
        occurredAt: string;
        createdAt?: string;
        expiresAt?: string | null;
      },
    ): Promise<void> {
      const createdAtSql = opts.createdAt ?? opts.occurredAt;
      await c.query(
        `INSERT INTO consent."TalentConsentEvent"
           (id, talent_record_id, tenant_id, scope, action, captured_by_actor_id,
            captured_method, consent_version, occurred_at, expires_at,
            created_at)
         VALUES ($1,$2,$3,$4,$5,$6,'recruiter_capture','v1',$7,$8,$9)`,
        [
          opts.id,
          PACT_TALENT_ID,
          TENANT_ID,
          opts.scope,
          opts.action,
          PACT_RECRUITER_ACTOR_ID,
          opts.occurredAt,
          opts.expiresAt ?? null,
          createdAtSql,
        ],
      );
    }

    async function seedAuditEvent(
      c: Client,
      opts: {
        id: string;
        actorId: string | null;
        actorType: 'recruiter' | 'system' | 'self';
        eventType: string;
        payload: Record<string, unknown>;
        createdAt: string;
      },
    ): Promise<void> {
      await c.query(
        `INSERT INTO audit."ConsentAuditEvent"
           (id, tenant_id, actor_id, actor_type, event_type, subject_id,
            event_payload, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)`,
        [
          opts.id,
          TENANT_ID,
          opts.actorId,
          opts.actorType,
          opts.eventType,
          PACT_TALENT_ID,
          JSON.stringify(opts.payload),
          opts.createdAt,
        ],
      );
    }

    // ===================================================================
    // PC-1 — ats-web selection domain live fixtures.
    //
    // NEW live seed helpers — deliberately NOT reusing the ats-thin-era
    // seedSelectionBasics / seedSelectionRow / seedIdempotencyKey (dead
    // code). Keeping these separate keeps the eventual dead-handler prune
    // (backlog item 2) clean and satisfies "derive from live DTOs, not the
    // retired ats-thin files". resetAllRows already truncates every table
    // these touch (job_domain.Requisition, talent_record.TalentRecord,
    // selection.TalentSelection / TalentSelectionEvent,
    // consent.IdempotencyKey), so NO new TRUNCATE lines are required.
    // ===================================================================
    const ATSW_JOB_ID = 'eeeeeeee-eeee-7eee-8eee-eeeeeeeeeeee';
    const ATSW_REQUISITION_ID = 'cccccccc-cccc-7ccc-8ccc-cccccccccccc';
    // Calendar/Interview fixtures — mirror pact/consumers/ats-web/src/interviews.consumer.test.ts.
    const ATSW_INTERVIEW_PROCESS_ID = '22222222-2222-7222-8222-222222222222';
    const ATSW_INTERVIEW_SESSION_ID = '33333333-3333-7333-8333-333333333333';
    const ATSW_INTERVIEW_SUBMITTAL_ID = '66666666-6666-7666-8666-666666666666';
    // Selection fixtures — one id per seeded state (mirror the consumer).
    const ATSW_SURFACED_ID = '00000000-0000-7000-8000-a00000000001';
    const ATSW_AWAITING_ID = '00000000-0000-7000-8000-a00000000002';
    const ATSW_RESPONDED_ID = '00000000-0000-7000-8000-a00000000003';
    const ATSW_ENGAGED_ID = '00000000-0000-7000-8000-a00000000004';
    const ATSW_ENGAGED_DRAFT_ID = '00000000-0000-7000-8000-a00000000005';
    const ATSW_ENGAGED_SEND_ID = '00000000-0000-7000-8000-a00000000006';
    const ATSW_EVENTS_ID = '00000000-0000-7000-8000-a00000000007';
    const ATSW_ENGAGED_SEND_NO_CONSENT_ID = '00000000-0000-7000-8000-a00000000008';
    const ATSW_OUTREACH_SENT_EVENT_ID = '00000000-0000-7000-8000-b00000000001';
    const ATSW_OUTREACH_DRAFTED_EVENT_ID = '00000000-0000-7000-8000-b00000000003';
    const ATSW_TRANSITION_EVENT_ID = '00000000-0000-7000-8000-e00000000001';
    // Idempotency keys (mirror the consumer).
    const ATSW_K_TRANSITION_REPLAY = '00000000-0000-7000-8000-d00000000101';
    const ATSW_K_TRANSITION_CONFLICT = '00000000-0000-7000-8000-d00000000102';
    const ATSW_K_RESPONSE_REPLAY = '00000000-0000-7000-8000-d00000000201';
    const ATSW_K_RESPONSE_CONFLICT = '00000000-0000-7000-8000-d00000000202';
    const ATSW_K_CONVERSATION_REPLAY = '00000000-0000-7000-8000-d00000000301';
    const ATSW_K_CONVERSATION_CONFLICT = '00000000-0000-7000-8000-d00000000302';
    const ATSW_K_DRAFT_REPLAY = '00000000-0000-7000-8000-d00000000401';
    const ATSW_K_DRAFT_CONFLICT = '00000000-0000-7000-8000-d00000000402';
    const ATSW_K_SEND_REPLAY = '00000000-0000-7000-8000-d00000000501';
    const ATSW_K_SEND_CONFLICT = '00000000-0000-7000-8000-d00000000502';
    // Request bodies — MUST byte-match the consumer bodies so
    // hashCanonicalizedBody produces the same request_hash (replay) or a
    // deliberate mismatch (conflict, via a literal non-hash string).
    const ATSW_TRANSITION_BODY = {
      to_state: 'evaluated',
      event_id: ATSW_TRANSITION_EVENT_ID,
    };
    const ATSW_RESPONSE_BODY = {
      response_received_at: '2026-05-25T11:00:00.000Z',
      outreach_event_ref_id: ATSW_OUTREACH_SENT_EVENT_ID,
    };
    const ATSW_CONVERSATION_BODY = {
      conversation_started_at: '2026-05-25T12:00:00.000Z',
    };
    const ATSW_DRAFT_BODY = { prompt: 'Reach out to the talent about the role.' };
    const ATSW_SEND_BODY = {
      draft_event_id: ATSW_OUTREACH_DRAFTED_EVENT_ID,
      final_text: 'Hello — we have a role that matches your background.',
    };
    // Canonical event payloads for the fixtures that need a prior event.
    const ATSW_DRAFTED_PAYLOAD = {
      draft_text: 'Mocked outreach draft for pact verification.',
      ai_draft_audit_record_id: '00000000-0000-7000-8000-b0000000000a',
      model_used: 'claude-sonnet-mock',
      input_tokens: 10,
      output_tokens: 20,
      duration_ms: 100,
      prompt: 'Reach out to the talent about the role.',
      max_tokens: 512,
    };
    const ATSW_SENT_PAYLOAD = {
      ai_draft_audit_record_id: '00000000-0000-7000-8000-b0000000000b',
      model_used: 'claude-sonnet-mock',
      input_tokens: 10,
      output_tokens: 20,
      duration_ms: 100,
      delivered_at: '2026-05-25T10:01:00.000Z',
      delivery_channel: 'email',
      delivery_id: '00000000-0000-7000-8000-b0000000000c',
    };
    // Cached response bodies for the idempotency-replay fixtures (returned
    // verbatim by the controller's idempotency.lookup replay branch).
    function atswSelectionBody(id: string, state: string): unknown {
      return {
        id,
        tenant_id: TENANT_ID,
        talent_id: PACT_TALENT_ID,
        requisition_id: ATSW_REQUISITION_ID,
        examination_id: null,
        state,
        created_at: '2026-05-25T00:00:00.000Z',
      };
    }
    function atswEventBody(id: string, selectionId: string, eventType: string): unknown {
      return {
        id,
        tenant_id: TENANT_ID,
        selection_id: selectionId,
        event_type: eventType,
        event_payload: {},
        created_at: '2026-05-25T00:00:00.000Z',
      };
    }

    async function seedAtsWebSelectionBasics(c: Client): Promise<void> {
      await c.query(
        `INSERT INTO talent_record."TalentRecord"
           (id, tenant_id, first_name, last_name, created_at, updated_at)
         VALUES ($1, $2, 'Pact', 'Talent', NOW(), NOW())
         ON CONFLICT (id) DO NOTHING`,
        [PACT_TALENT_ID, TENANT_ID],
      );
      await c.query(
        `INSERT INTO job_domain."Job" (id, tenant_id)
         VALUES ($1, $2)
         ON CONFLICT (id) DO NOTHING`,
        [ATSW_JOB_ID, TENANT_ID],
      );
      // T1-a — the ATS requisition the selection-create contract validates
      // (requisition_id = ATSW_REQUISITION_ID). $3::text/$4 are inert fixture
      // fillers (title/company_id); only id + tenant + active status matter.
      await c.query(
        `INSERT INTO requisition."Requisition"
           (id, tenant_id, title, company_id, status, requisition_number)
         VALUES ($1, $2, $3::text, $4, 'open'::requisition."RecruitingStatus",
                 (SELECT COALESCE(MAX(requisition_number), 999) + 1 FROM requisition."Requisition" WHERE tenant_id = $2))`,
        [ATSW_REQUISITION_ID, TENANT_ID, ATSW_JOB_ID, PACT_RECRUITER_ACTOR_ID],
      );
    }

    // Calendar/Interview — seed the ClientSelectionProcess (+ optionally its scheduled
    // InterviewSession) the interview pacts verify against. Idempotent per interaction
    // (DELETE then INSERT) so a mutating interaction (transition/associate/panel) never
    // leaks into the next. Requisition + talent come from seedAtsWebSelectionBasics.
    async function seedAtsWebInterview(
      c: Client,
      opts: { withInterview: boolean },
    ): Promise<void> {
      await seedAtsWebSelectionBasics(c);
      await c.query(
        `DELETE FROM client_selection."InterviewSession" WHERE tenant_id = $1`,
        [TENANT_ID],
      );
      await c.query(
        `DELETE FROM client_selection."ClientSelectionProcess" WHERE tenant_id = $1`,
        [TENANT_ID],
      );
      await c.query(
        `INSERT INTO client_selection."ClientSelectionProcess"
           (id, tenant_id, submittal_id, requisition_id, talent_id, state, version, created_at, updated_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid,
                 'CLIENT_REVIEW'::client_selection."ClientSelectionState", 0, NOW(), NOW())`,
        [
          ATSW_INTERVIEW_PROCESS_ID,
          TENANT_ID,
          ATSW_INTERVIEW_SUBMITTAL_ID,
          ATSW_REQUISITION_ID,
          PACT_TALENT_ID,
        ],
      );
      if (opts.withInterview) {
        await c.query(
          `INSERT INTO client_selection."InterviewSession"
             (id, tenant_id, client_selection_process_id, requisition_id, talent_record_id,
              interview_type, round, scheduled_at, interviewer_user_ids, state, version, created_at, updated_at)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid,
                   'onsite', 1, '2026-10-06T15:00:00.000Z'::timestamptz, '{}'::uuid[],
                   'SCHEDULED'::client_selection."InterviewSessionState", 0, NOW(), NOW())`,
          [
            ATSW_INTERVIEW_SESSION_ID,
            TENANT_ID,
            ATSW_INTERVIEW_PROCESS_ID,
            ATSW_REQUISITION_ID,
            PACT_TALENT_ID,
          ],
        );
      }
    }

    async function seedAtsWebSelection(
      c: Client,
      params: { id: string; state: string },
    ): Promise<void> {
      await c.query(
        `INSERT INTO selection."TalentSelection"
           (id, tenant_id, talent_id, requisition_id, examination_id, state, created_at)
         VALUES ($1, $2, $3, $4, NULL, $5::selection."SelectionState", NOW())`,
        [params.id, TENANT_ID, PACT_TALENT_ID, ATSW_REQUISITION_ID, params.state],
      );
    }

    async function seedAtsWebSelectionEvent(
      c: Client,
      params: {
        id: string;
        selectionId: string;
        eventType: string;
        payload: Record<string, unknown>;
      },
    ): Promise<void> {
      await c.query(
        `INSERT INTO selection."TalentSelectionEvent"
           (id, tenant_id, selection_id, event_type, event_payload, created_at)
         VALUES ($1, $2, $3, $4::selection."SelectionEventType", $5::jsonb, NOW())`,
        [
          params.id,
          TENANT_ID,
          params.selectionId,
          params.eventType,
          JSON.stringify(params.payload),
        ],
      );
    }

    async function seedAtsWebIdempotencyKey(
      c: Client,
      params: {
        id: string;
        key: string;
        requestHash: string;
        responseStatus?: number;
        responseBody?: unknown;
      },
    ): Promise<void> {
      await c.query(
        `INSERT INTO consent."IdempotencyKey"
           (id, tenant_id, key, request_hash, response_status, response_body)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [
          params.id,
          TENANT_ID,
          params.key,
          params.requestHash,
          params.responseStatus ?? 200,
          JSON.stringify(params.responseBody ?? { pact_seeded: true }),
        ],
      );
    }
    // Grants the 'contacting' scope (consent operation 'selection' maps to
    // 'contacting') so the draft soft-check + the send binding gate pass.
    async function seedAtsWebContactingConsent(c: Client): Promise<void> {
      await seedConsentEvent(c, {
        id: '00000000-0000-7000-8000-b0000000001a',
        scope: 'profile_storage',
        action: 'granted',
        occurredAt: '2026-05-25T00:00:00.000Z',
      });
      await seedConsentEvent(c, {
        id: '00000000-0000-7000-8000-b0000000001b',
        scope: 'matching',
        action: 'granted',
        occurredAt: '2026-05-25T00:00:00.000Z',
      });
      await seedConsentEvent(c, {
        id: '00000000-0000-7000-8000-b0000000001c',
        scope: 'contacting',
        action: 'granted',
        occurredAt: '2026-05-25T00:00:00.000Z',
      });
    }
    // Non-empty ledger with contacting UN-granted → resolveConsentState
    // returns result:'denied' (NOT the empty-ledger Decision K 'error' →
    // 500). This is what drives the send binding gate to 403
    // CONSENT_NOT_GRANTED_AT_SEND.
    async function seedAtsWebNoContactingConsent(c: Client): Promise<void> {
      await seedConsentEvent(c, {
        id: '00000000-0000-7000-8000-b0000000002a',
        scope: 'profile_storage',
        action: 'granted',
        occurredAt: '2026-05-25T00:00:00.000Z',
      });
      await seedConsentEvent(c, {
        id: '00000000-0000-7000-8000-b0000000002b',
        scope: 'matching',
        action: 'granted',
        occurredAt: '2026-05-25T00:00:00.000Z',
      });
    }

    // ===================================================================
    // PC-2 — ats-web submittal domain live fixtures.
    //
    // seedAtsWebExamination + seedAtsWebEvidencePackage are COMPOSABLE
    // NAMED helpers (Lead Gate-5 addition #2): PC-3 (examination domain)
    // imports them. Fresh live seeds — NOT the dead ats-thin
    // seedSubmittalFixture/insertExaminationRow (kept untouched). All
    // tables here are already truncated by resetAllRows (examination,
    // job_domain.Requisition, talent_record, submittal.TalentSubmittal*,
    // evidence.TalentJobEvidencePackage, consent.IdempotencyKey) → NO new
    // TRUNCATE lines.
    // ===================================================================
    const ATSW_SUB_JOB_ID = 'dddddddd-dddd-7ddd-8ddd-dddddddddddd';
    // INC-1b — the pipeline the lifecycle-authz chain (confirm / mark-ready /
    // confirm-ats / revoke) resolves for ATSW submittals (requisition_id = job_id).
    const ATSW_SUB_PIPELINE_ID = 'dddd9999-0000-7000-8000-0000000000dd';
    const ATSW_SUB_REQ_ID = '22222222-0000-7000-8000-0000000000dd';
    const ATSW_SUB_GOLDEN_ID = '22221111-0000-7000-8000-0000000000dd';
    const ATSW_SUB_EXAM_ID = '00000000-0000-7000-8000-5e0000000001';
    const ATSW_SUB_EXAM_NEWER_ID = '00000000-0000-7000-8000-5e0000000002';
    const ATSW_SUB_CREATED_ID = '00000000-0000-7000-8000-5a0000000001';
    const ATSW_SUB_HANDOFF_ID = '00000000-0000-7000-8000-5a0000000002';
    const ATSW_SUB_READY_ID = '00000000-0000-7000-8000-5a0000000003';
    const ATSW_SUB_SUBMITTED_ID = '00000000-0000-7000-8000-5a0000000004';
    const ATSW_SUB_CONFIRMED_ID = '00000000-0000-7000-8000-5a0000000005';
    const ATSW_SUB_STRETCH_ID = '00000000-0000-7000-8000-5a0000000006';
    const ATSW_SUB_WORTH_ID = '00000000-0000-7000-8000-5a0000000007';
    const ATSW_SUB_OUTDATED_ID = '00000000-0000-7000-8000-5a0000000008';
    const ATSW_SUB_EVIDENCE_ID = '00000000-0000-7000-8000-5c0000000001';
    // idempotency keys (mirror the consumer).
    const ATSW_SUB_K_CREATE_REPLAY = '00000000-0000-7000-8000-5d0000000101';
    const ATSW_SUB_K_CREATE_CONFLICT = '00000000-0000-7000-8000-5d0000000102';
    const ATSW_SUB_K_MARKREADY_REPLAY = '00000000-0000-7000-8000-5d0000000201';
    const ATSW_SUB_K_MARKREADY_CONFLICT = '00000000-0000-7000-8000-5d0000000202';
    const ATSW_SUB_K_SUBMIT_REPLAY = '00000000-0000-7000-8000-5d0000000301';
    const ATSW_SUB_K_SUBMIT_CONFLICT = '00000000-0000-7000-8000-5d0000000302';
    const ATSW_SUB_K_CONFIRM_REPLAY = '00000000-0000-7000-8000-5d0000000401';
    const ATSW_SUB_K_CONFIRM_CONFLICT = '00000000-0000-7000-8000-5d0000000402';
    const ATSW_SUB_K_CONFIRMATS_REPLAY = '00000000-0000-7000-8000-5d0000000501';
    const ATSW_SUB_K_CONFIRMATS_CONFLICT = '00000000-0000-7000-8000-5d0000000502';
    const ATSW_SUB_K_REVOKE_REPLAY = '00000000-0000-7000-8000-5d0000000601';
    const ATSW_SUB_K_REVOKE_CONFLICT = '00000000-0000-7000-8000-5d0000000602';
    // Request bodies — MUST byte-match the consumer bodies (hash parity).
    const ATSW_SUB_CREATE_BODY = {
      talent_id: PACT_TALENT_ID,
      job_id: ATSW_SUB_JOB_ID,
      examination_id: ATSW_SUB_EXAM_ID,
      talent_identity: { full_name: 'Pact Talent', location: 'Remote (US)' },
      contact_summary: { contact_available: true, channels_verified: ['email'] },
      capability_summary_overrides: {
        key_work_history: [
          { employer_name: 'Acme', role_title: 'Senior Engineer', start_date: '2020-01' },
        ],
      },
      recruiter_contribution: {
        conversation_summary: { recruiter_summary: 'Spoke with the talent about the role.' },
        talent_confirmed: { spoken_to_recruiter: true },
      },
    };
    const ATSW_SUB_EMPTY_BODY = {};
    const ATSW_SUB_ATTEST_OK = {
      attestations: {
        talent_evidence_reviewed: true,
        constraints_reviewed: true,
        submittal_risk_acknowledged: true,
      },
    };
    const ATSW_SUB_REVOKE_BODY = {
      revocation_justification: 'Role closed before the submittal advanced.',
    };

    // Cached response body for submittal idempotency-replay fixtures
    // (returned verbatim by the controller's idempotency.lookup replay).
    function atswSubmittalBody(
      id: string,
      state: string,
      opts: { confirmedAt?: boolean; revoked?: boolean } = {},
    ): unknown {
      return {
        id,
        tenant_id: TENANT_ID,
        talent_id: PACT_TALENT_ID,
        job_id: ATSW_SUB_JOB_ID,
        evidence_package_id: ATSW_SUB_EVIDENCE_ID,
        pinned_examination_id: ATSW_SUB_EXAM_ID,
        state,
        created_by: PACT_RECRUITER_ACTOR_ID,
        justification: null,
        failed_criterion_acknowledgments: null,
        created_at: '2026-05-25T00:00:00.000Z',
        confirmed_at: opts.confirmedAt ? '2026-05-25T00:00:00.000Z' : null,
        revoked_at: opts.revoked ? '2026-05-25T00:00:00.000Z' : null,
        revoked_by: opts.revoked ? PACT_RECRUITER_ACTOR_ID : null,
        revocation_justification: opts.revoked
          ? 'Role closed before the submittal advanced.'
          : null,
      };
    }

    // PC-4 — talent-record fixture id (list/search/update target).
    const ATSW_TALENT_ID = '00000000-0000-7000-8000-7a0000000001';

    // COMPOSABLE (PC-4, PC-5+ reuse): seed a talent-record row. Extracted
    // from seedAtsWebExamination's inline insert (behavior-preserving —
    // tenant_status/source_channel default to NULL when omitted, exactly the
    // prior columns; non-regression proven by the 61 existing interactions
    // staying green through pact:provider in CI).
    async function seedAtsWebTalentRecord(
      c: Client,
      params: {
        id: string;
        firstName: string;
        lastName: string;
        tenantStatus?: string;
        sourceChannel?: string;
      },
    ): Promise<void> {
      await c.query(
        `INSERT INTO talent_record."TalentRecord"
           (id, tenant_id, first_name, last_name, tenant_status, source_channel,
            created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,NOW(),NOW()) ON CONFLICT (id) DO NOTHING`,
        [
          params.id,
          TENANT_ID,
          params.firstName,
          params.lastName,
          params.tenantStatus ?? null,
          params.sourceChannel ?? null,
        ],
      );
    }

    // PC-5a — ats-web Gate-2a desk fixture ids. Shared with the consumer
    // files' local path constants (get/patch/delete targets); POST responses
    // carry provider-minted ids matched with uuid().
    const ATSW_COMPANY_ID = '00000000-0000-7000-8000-c00000000001';
    const ATSW_DEPT_ID = '00000000-0000-7000-8000-de0000000001';
    const ATSW_CONTACT_ID = '00000000-0000-7000-8000-c07ac0000001';
    const ATSW_ASSIGN_USER_ID = '00000000-0000-7000-8000-115e00000001';
    const ATSW_TEAM_ID = '00000000-0000-7000-8000-7ea000000001';
    const ATSW_ASSIGNMENT_ID = '00000000-0000-7000-8000-a55160000001';
    const ATSW_OWNERSHIP_ID = '00000000-0000-7000-8000-04e160000001';

    // COMPOSABLE (PC-5a+): seed a company row. Only the required columns
    // (tenant_id, name); everything else defaults (id/is_hot/status/tags/
    // off_limits/timestamps).
    async function seedAtsWebCompany(
      c: Client,
      params: { id: string; name: string },
    ): Promise<void> {
      await c.query(
        `INSERT INTO company."Company" (id, tenant_id, name)
         VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING`,
        [params.id, TENANT_ID, params.name],
      );
      // Company Party/Role (ADR-0032, R7) — every seeded pact company is an
      // ACTIVE CLIENT: this satisfies the CLIENT-workflow create guard and makes
      // the paged-list relationship_type/relationship_status facets non-empty.
      await c.query(
        `INSERT INTO company."CompanyRelationship"
           (id, tenant_id, company_id, type, status)
         VALUES (gen_random_uuid(), $1, $2, 'CLIENT', 'ACTIVE')
         ON CONFLICT (tenant_id, company_id, type) DO NOTHING`,
        [TENANT_ID, params.id],
      );
    }

    async function seedAtsWebCompanyDepartment(
      c: Client,
      params: { id: string; companyId: string; name: string },
    ): Promise<void> {
      await c.query(
        `INSERT INTO company."CompanyDepartment" (id, tenant_id, company_id, name)
         VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING`,
        [params.id, TENANT_ID, params.companyId, params.name],
      );
    }

    async function seedAtsWebUserClientAssignment(
      c: Client,
      params: { id: string; userId: string; companyId: string },
    ): Promise<void> {
      await c.query(
        `INSERT INTO company."UserClientAssignment" (id, tenant_id, user_id, company_id)
         VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING`,
        [params.id, TENANT_ID, params.userId, params.companyId],
      );
    }

    async function seedAtsWebTeamClientOwnership(
      c: Client,
      params: { id: string; teamId: string; companyId: string },
    ): Promise<void> {
      await c.query(
        `INSERT INTO company."TeamClientOwnership" (id, tenant_id, team_id, company_id)
         VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING`,
        [params.id, TENANT_ID, params.teamId, params.companyId],
      );
    }

    async function seedAtsWebContact(
      c: Client,
      params: {
        id: string;
        companyId: string;
        firstName: string;
        lastName: string;
        // CONTACTS-1 — seed a soft-deleted contact (the Deleted view,
        // include_deleted read and restore targets).
        deletedAt?: string;
      },
    ): Promise<void> {
      await c.query(
        `INSERT INTO contact."Contact"
           (id, tenant_id, company_id, first_name, last_name, deleted_at, deleted_by_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING`,
        [
          params.id,
          TENANT_ID,
          params.companyId,
          params.firstName,
          params.lastName,
          params.deletedAt ?? null,
          params.deletedAt === undefined ? null : ATSW_ASSIGN_USER_ID,
        ],
      );
    }

    // PC-5b — requisition spine fixture ids (list/get/patch/profile/confirm +
    // assignment targets). REQ_COMPANY_ID is a logical UUID ref (no FK), so no
    // company row is required for the requisition seeds.
    const ATSW_REQ_ID = '00000000-0000-7000-8000-4e9000000001';
    const ATSW_REQ_COMPANY_ID = '00000000-0000-7000-8000-c00000000001';
    const ATSW_REQ_ASSIGN_USER_ID = '00000000-0000-7000-8000-115e00000002';
    const ATSW_REQ_ASSIGNMENT_ID = '00000000-0000-7000-8000-a55160000002';

    // COMPOSABLE (PC-5b+): seed a requisition row. Only the required columns
    // (tenant_id, title, company_id); status defaults 'active', openings/
    // openings_available default 1, golden_profile_id stays null (profile-less
    // until confirm stamps it).
    async function seedAtsWebRequisition(
      c: Client,
      params: { id: string; title: string; companyId: string },
    ): Promise<void> {
      await c.query(
        `INSERT INTO requisition."Requisition" (id, tenant_id, title, company_id, requisition_number)
         VALUES ($1,$2,$3,$4,
                 (SELECT COALESCE(MAX(requisition_number), 999) + 1 FROM requisition."Requisition" WHERE tenant_id = $2))
         ON CONFLICT (id) DO NOTHING`,
        [params.id, TENANT_ID, params.title, params.companyId],
      );
    }

    async function seedAtsWebRequisitionAssignment(
      c: Client,
      params: { id: string; requisitionId: string; userId: string },
    ): Promise<void> {
      await c.query(
        `INSERT INTO requisition."RequisitionAssignment"
           (id, tenant_id, requisition_id, user_id)
         VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING`,
        [params.id, TENANT_ID, params.requisitionId, params.userId],
      );
    }

    // PC-5c — pipeline + activity fixture ids. talent_record_id and
    // requisition_id on Pipeline are logical UUID refs (no FK), so a basic
    // pipeline seed needs no parent rows. (T4-B2 §7: the former no-openings 409
    // case — which forced openings_available to 0 — was retired.)
    const ATSW_PIPE_ID = '00000000-0000-7000-8000-71be00000001';
    const ATSW_PIPE_OFFERED_ID = '00000000-0000-7000-8000-71be00000002';
    const ATSW_PIPE_TALENT_ID = '00000000-0000-7000-8000-7a1e00000001';
    const ATSW_PIPE_REQ_ID = '00000000-0000-7000-8000-4e9100000001';
    // The sourcing consumer's promote-to-pipeline requisition (sourcing.consumer.test.ts
    // REQ_ID). Add Talent fails closed on an unresolved requisition (Lane2-DDR RP-1), so the
    // promote-to-pipeline states seed it (defaults to `open`, an ADD-ALLOW lifecycle state).
    const ATSW_SOURCING_REQ_ID = '00000000-0000-7000-8000-4e9300000001';
    async function seedAtsWebSourcingRequisition(c: Client): Promise<void> {
      await seedAtsWebRequisition(c, {
        id: ATSW_SOURCING_REQ_ID,
        title: 'Sourcing Requisition',
        companyId: '00000000-0000-7000-8000-c0a000000001',
      });
    }
    const ATSW_PIPE_FULL_REQ_ID = '00000000-0000-7000-8000-4e9100000002';
    const ATSW_PIPE_HISTORY_ID = '00000000-0000-7000-8000-415700000001';
    // Recruiting-Journey §5/§27 (email→CONTACT) — the deterministic microsoft_graph
    // connection id the email-send state seeds; its SM secret id is the ONLY id the
    // secrets override returns a value for. Declared at describe scope so BOTH the
    // overrideProvider block (in beforeAll) and the state handler can reference it.
    const ATSW_MS_CONN_ID = '00000000-0000-7000-8000-a1c000000001';
    // TI-1D-D — resume-edition selection fixtures for the pipeline talent
    // (ATSW_PIPE_TALENT_ID owns the edition so the RESUME_EDITION_READER adapter
    // resolves it for GET/PUT /v1/pipelines/{id}/resume-edition).
    const ATSW_PIPE_RE_DOC = '00000000-0000-7000-8000-71be000000d1';
    const ATSW_PIPE_RE_ED = '00000000-0000-7000-8000-71be000000e1';
    const ATSW_PIPE_RE_SEL = '00000000-0000-7000-8000-71be000000f1';
    const ATSW_PIPE_RE_ACTOR = '00000000-0000-7000-8000-71be000000a1';
    // D7 — Offer Lifecycle discovery pact fixtures (offer.consumer.test.ts).
    const ATSW_OFFER_ID = '00000000-0000-7000-8000-0ffe00000001';
    const ATSW_OFFER_SUBMITTAL_ID = '00000000-0000-7000-8000-05b000000001';
    const ATSW_OFFER_REQ_ID = '00000000-0000-7000-8000-4e9200000001';
    const ATSW_OFFER_TALENT_ID = '00000000-0000-7000-8000-7a1e00000002';
    const ATSW_ACTIVITY_ID = '00000000-0000-7000-8000-ac7100000001';

    // COMPOSABLE (PC-5c+): seed a pipeline row. status defaults 'no_contact'
    // (the create-state) unless a specific canonical stage is passed (e.g.
    // 'qualifying').
    async function seedAtsWebPipeline(
      c: Client,
      params: {
        id: string;
        talentRecordId: string;
        requisitionId: string;
        status?: string;
      },
    ): Promise<void> {
      // Talent Lifecycle R1–R5 Impl Directive v1.2 §5.3 / §2.6 — Pipeline activity reads the
      // requisition's status (FOR SHARE) and refuses one that does not resolve. Every pipeline
      // fixture therefore carries its (open, by default) requisition — ON CONFLICT DO NOTHING,
      // so a state that seeds the requisition itself keeps its own status/company.
      await seedAtsWebRequisition(c, {
        id: params.requisitionId,
        title: 'Pact requisition',
        companyId: '00000000-0000-7000-8000-c0a000000001',
      });
      if (params.status === undefined) {
        await c.query(
          `INSERT INTO pipeline."Pipeline" (id, tenant_id, talent_record_id, requisition_id)
           VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING`,
          [params.id, TENANT_ID, params.talentRecordId, params.requisitionId],
        );
        return;
      }
      await c.query(
        `INSERT INTO pipeline."Pipeline"
           (id, tenant_id, talent_record_id, requisition_id, status)
         VALUES ($1,$2,$3,$4,$5::"pipeline"."PipelineStatus")
         ON CONFLICT (id) DO NOTHING`,
        [params.id, TENANT_ID, params.talentRecordId, params.requisitionId, params.status],
      );
    }

    async function seedAtsWebPipelineHistory(
      c: Client,
      params: {
        id: string;
        pipelineId: string;
        statusFrom: string;
        statusTo: string;
      },
    ): Promise<void> {
      await c.query(
        `INSERT INTO pipeline."PipelineStatusHistory"
           (id, tenant_id, pipeline_id, status_from, status_to)
         VALUES ($1,$2,$3,$4::"pipeline"."PipelineStatus",$5::"pipeline"."PipelineStatus")
         ON CONFLICT (id) DO NOTHING`,
        [params.id, TENANT_ID, params.pipelineId, params.statusFrom, params.statusTo],
      );
    }

    async function seedAtsWebActivity(
      c: Client,
      params: {
        id: string;
        type: string;
        subjectType?: string;
        subjectId?: string;
        notes?: string;
      },
    ): Promise<void> {
      await c.query(
        `INSERT INTO activity."Activity"
           (id, tenant_id, type, subject_type, subject_id, notes)
         VALUES ($1,$2,$3::"activity"."ActivityType",$4,$5,$6) ON CONFLICT (id) DO NOTHING`,
        [
          params.id,
          TENANT_ID,
          params.type,
          params.subjectType ?? null,
          params.subjectId ?? null,
          params.notes ?? null,
        ],
      );
      // RN-1 — a note carries a 1:1 ActivityNote extension (defaults: GENERAL /
      // TEAM / plain_text / not pinned) so the projected `note` relation is
      // present on the activity SELECT. Non-note kinds have no extension.
      if (params.type === 'note') {
        await c.query(
          `INSERT INTO activity."ActivityNote" (activity_id)
           VALUES ($1) ON CONFLICT (activity_id) DO NOTHING`,
          [params.id],
        );
      }
    }

    // PC-5d — task + attachment fixture ids. task owner_id / attachment
    // owner_id are logical UUID refs (no FK). The my-tasks list keys to the
    // recruiter (assignee_id = RECRUITER_ID); the attachment 'talent' owner is
    // a real talent_record.TalentRecord (validateOwner requires it on create).
    const ATSW_TASK_ID = '00000000-0000-7000-8000-7a5c00000001';
    const ATSW_TASK_OWNER_REQ_ID = '00000000-0000-7000-8000-4e9200000001';
    const ATSW_ATT_ID = '00000000-0000-7000-8000-a77ac0000001';
    const ATSW_ATT_TALENT_ID = '00000000-0000-7000-8000-7a1e00000002';

    // COMPOSABLE (PC-5d+): seed a task. created_by_user_id is required (set to
    // the recruiter); assignee defaults to the recruiter so the my-tasks list
    // (keyed to authContext.sub) returns it; status defaults 'open'.
    async function seedAtsWebTask(
      c: Client,
      params: {
        id: string;
        title: string;
        ownerType: string;
        ownerId: string;
        assigneeId?: string;
      },
    ): Promise<void> {
      await c.query(
        `INSERT INTO task."Task"
           (id, tenant_id, title, created_by_user_id, owner_type, owner_id, assignee_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING`,
        [
          params.id,
          TENANT_ID,
          params.title,
          RECRUITER_ID,
          params.ownerType,
          params.ownerId,
          params.assigneeId ?? RECRUITER_ID,
        ],
      );
    }

    async function seedAtsWebAttachment(
      c: Client,
      params: {
        id: string;
        ownerType: string;
        ownerId: string;
        fileName: string;
        mime: string;
        sizeBytes: number;
        storageKey: string;
      },
    ): Promise<void> {
      await c.query(
        `INSERT INTO attachment."Attachment"
           (id, tenant_id, owner_type, owner_id, file_name, mime, size_bytes, storage_key)
         VALUES ($1,$2,$3::"attachment"."AttachmentOwnerType",$4,$5,$6,$7,$8)
         ON CONFLICT (id) DO NOTHING`,
        [
          params.id,
          TENANT_ID,
          params.ownerType,
          params.ownerId,
          params.fileName,
          params.mime,
          params.sizeBytes,
          params.storageKey,
        ],
      );
    }

    // PC-4b → ATI-SEP-1 T10 — Promotion / Advisory / Sourcing / dossier fixture ids
    // (ATS-local sourcing + duplicate advisories; TI-stub-backed dossier/proposals).
    const ATSW_POOL_RECORD_ID = '00000000-0000-7000-8000-7a00000000b1';
    const ATSW_MINT_PAYLOAD_ID = '00000000-0000-7000-8000-a45000000001';
    const ATSW_DEFER_RECORD_ID = '00000000-0000-7000-8000-7a00000000b3';
    const ATSW_ADV_RECORD_A_ID = '00000000-0000-7000-8000-7a00000000a1';
    const ATSW_ADV_RECORD_B_ID = '00000000-0000-7000-8000-7a00000000a2';
    const ATSW_ADV_APPROVED_ID = '00000000-0000-7000-8000-adf000000002';
    const ATSW_TI_SUBJECT_ID = '00000000-0000-7000-8000-d05000000002';
    const ATSW_DOSSIER_EMAIL_ASSERTION_ID = '00000000-0000-7000-8000-d05000000006';
    const ATSW_TI_VERIFICATION_ID = '00000000-0000-7000-8000-7e0000000002';
    const ATSW_DETAIL_LIVE_ID = '00000000-0000-7000-8000-7a0000000010';
    const ATSW_DETAIL_SUPERSEDED_ID = '00000000-0000-7000-8000-7a0000000011';
    const ATSW_SUPERSEDED_BY_ID = '00000000-0000-7000-8000-7a0000000012';
    const ATSW_POOL_SUBJECT_ID = '00000000-0000-7000-8000-5b1000000001';
    const ATSW_POOL_ADVISORY_ID = '00000000-0000-7000-8000-adf000000009';
    const ATSW_MINT_ARRIVAL_ID = '00000000-0000-7000-8000-a44000000001';
    const ATSW_PROMOTED_ARRIVAL_ID = '00000000-0000-7000-8000-a44000000002';
    const ATSW_PROMOTED_TALENT_ID = '00000000-0000-7000-8000-7a0000000013';
    // TALENT-INTEL-1 TI-1D-B — field-state read model fixture ids.
    const ATSW_FIELD_STATE_ID = '00000000-0000-7000-8000-7a0000000015';
    const ATSW_FIELD_STATE_EV_ID = '00000000-0000-7000-8000-7a0000000016';
    // TALENT-INTEL-1 TI-1D-C — resume-edition fixture ids.
    const ATSW_RE_TALENT_ID = '00000000-0000-7000-8000-7a0000000017';
    const ATSW_RE_DOC_A = '00000000-0000-7000-8000-7d0000000001';
    const ATSW_RE_DOC_B = '00000000-0000-7000-8000-7d0000000002';
    const ATSW_RE_ED_A = '00000000-0000-7000-8000-7e0000000001';
    const ATSW_RE_ED_B = '00000000-0000-7000-8000-7e0000000002';
    const ATSW_RE_ATT_ID = '00000000-0000-7000-8000-7f0000000001';
    // TI-1F-B/C — the review draft bound to ATSW_RE_ED_A (confirm/reject state).
    const ATSW_RE_DRAFT_ID = '00000000-0000-7000-8000-7c0000000001';
    const ATSW_RE_DEFAULT_ID = '00000000-0000-7000-8000-7b0000000001';
    // TI-1G — work-authorization state read fixtures.
    const ATSW_WA_TALENT_ID = '00000000-0000-7000-8000-7a0000000018';
    const ATSW_WA_ID = '00000000-0000-7000-8000-7c0000000002';
    // TI-1H — per-edition resume-text read fixtures.
    const ATSW_RT_TALENT_ID = '00000000-0000-7000-8000-7a0000000019';
    const ATSW_RT_DOC = '00000000-0000-7000-8000-7d0000000003';
    const ATSW_RT_ED = '00000000-0000-7000-8000-7e0000000003';
    const ATSW_RT_TEXT_ID = '00000000-0000-7000-8000-7c0000000003';
    const ATSW_DEFER_ARRIVAL_ID = '00000000-0000-7000-8000-a44000000003';
    const ATSW_DEFER_ADVISORY_ID = '00000000-0000-7000-8000-adf00000000a';
    const ATSW_ADV_PENDING_ID = '00000000-0000-7000-8000-adf000000001';
    // TR-14 B2 — the trust dossier states.
    const ATSW_DOSSIER_RECORD_ID = '00000000-0000-7000-8000-d05000000001';
    const ATSW_DOSSIER_EVIDENCE_ID = '00000000-0000-7000-8000-d05000000004';
    const ATSW_DOSSIER_EMPTY_RECORD_ID = '00000000-0000-7000-8000-d05000000010';
    const ATSW_CONTRA_RECORD_ID = '00000000-0000-7000-8000-d05000000022';
    const ATSW_CONTRA_EVIDENCE_ID = '00000000-0000-7000-8000-d05000000023';
    // TR-12 B2 — the Trust Proposals worklist states.
    const ATSW_PROP_OPEN_ID = '00000000-0000-7000-8000-d12000000001';
    const ATSW_PROP_TERMINAL_ID = '00000000-0000-7000-8000-d12000000002';
    const ATSW_PROP_RECORD_ID = '00000000-0000-7000-8000-d12000000010';
    const ATSW_PROP_EVIDENCE_ID = '00000000-0000-7000-8000-d12000000020';

    // ATI-SEP-1 T10 WP2 — seed a sourced_talent arrival (raw + immutable: INSERT
    // only). The channel writer's parsed applicant fields live in provenance
    // .structured (read by describeSourcedArrival); provenance.ingestion_payload_id
    // names the RawPayloadReference whose source is the promotion's legal basis.
    async function seedAtsWebSourcedTalent(
      c: Client,
      params: {
        id: string;
        firstName: string;
        lastName: string;
        email?: string | null;
        phone?: string | null;
        ingestionPayloadId?: string | null;
        arrivedAt?: string;
      },
    ): Promise<void> {
      const structured: Record<string, string> = { first_name: params.firstName, last_name: params.lastName };
      if (params.email) structured['email'] = params.email;
      if (params.phone) structured['phone'] = params.phone;
      const provenance: Record<string, unknown> = { structured };
      if (params.ingestionPayloadId) provenance['ingestion_payload_id'] = params.ingestionPayloadId;
      await c.query(
        `INSERT INTO sourced_talent."SourcedTalent"
           (id, tenant_id, source_channel, external_source_id, provenance, legal_basis,
            arrived_at, normalized_email, normalized_phone)
         VALUES ($1::uuid,$2,'manual_capture',$8::text,$3::jsonb,$4::jsonb,$5,$6,$7) ON CONFLICT (id) DO NOTHING`,
        [
          params.id,
          TENANT_ID,
          JSON.stringify(provenance),
          JSON.stringify({ basis: 'talent_direct' }),
          params.arrivedAt ?? '2026-07-01T00:00:00Z',
          params.email ? params.email.toLowerCase() : null,
          params.phone ?? null,
          `pact-${params.id}`,
        ],
      );
    }

    // ATI-SEP-1 T10 WP2 — seed a within-tenant duplicate advisory (canonical pair
    // order a < b for a record pair; exactly one of record_b / sourced_talent).
    async function seedAtsWebDuplicateAdvisory(
      c: Client,
      params: {
        id: string;
        recordAId: string;
        recordBId?: string;
        sourcedTalentId?: string;
        status: string;
        survivingRecordId?: string;
        supersededRecordId?: string;
        mergeCompleted?: boolean;
      },
    ): Promise<void> {
      const decided = params.status !== 'PENDING_REVIEW';
      await c.query(
        `INSERT INTO talent_record."talent_duplicate_advisory"
           (id, tenant_id, talent_record_a_id, talent_record_b_id, sourced_talent_id, basis,
            shared_kinds, status, decided_by, decided_at, surviving_record_id,
            superseded_record_id, merge_state, merge_completed_at, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,ARRAY['EMAIL']::text[],$7,$8,$9,$10,$11,$12::jsonb,$13,
                 '2026-05-25T00:00:00Z', now()) ON CONFLICT (id) DO NOTHING`,
        [
          params.id,
          TENANT_ID,
          params.recordAId,
          params.recordBId ?? null,
          params.sourcedTalentId ?? null,
          params.sourcedTalentId !== undefined ? 'SOURCED_ARRIVAL' : 'EMAIL',
          params.status,
          decided ? RECRUITER_ID : null,
          decided ? new Date() : null,
          params.survivingRecordId ?? null,
          params.supersededRecordId ?? null,
          params.mergeCompleted ? JSON.stringify({ sweep_steps: [], collision_records: [] }) : null,
          params.mergeCompleted ? new Date() : null,
        ],
      );
    }

    // ATI-SEP-1 T10 WP2 — the sourced arrival → TalentRecord link (PROMOTED).
    async function seedAtsWebSourcedArrivalLink(
      c: Client,
      params: { sourcedTalentId: string; talentRecordId: string },
    ): Promise<void> {
      await c.query(
        `INSERT INTO talent_record."talent_record_sourced_arrival"
           (tenant_id, sourced_talent_id, talent_record_id, link_kind, linked_by)
         VALUES ($1,$2,$3,'PROMOTED',NULL) ON CONFLICT DO NOTHING`,
        [TENANT_ID, params.sourcedTalentId, params.talentRecordId],
      );
    }

    // ATI-SEP-1 T9 — grant the verifier tenant the `intelligence` capability
    // (resetAllRows removes it), so the ATS TI gate answers ENABLED and the
    // surfaces call the stub.
    async function grantAtsWebIntelligence(c: Client): Promise<void> {
      await c.query(
        `INSERT INTO entitlement."TenantEntitlement" (tenant_id, capability, granted_source)
         VALUES ($1::uuid, 'intelligence', 'PROVISIONING') ON CONFLICT DO NOTHING`,
        [TENANT_ID],
      );
    }

    // The L1 origin arrival (ingestion.RawPayloadReference) the promote basis
    // check reads: source MUST be a consent-source type (talent_direct). id
    // MUST equal the SOURCED_TALENT ref_id. updated_at is @updatedAt (no default
    // → supply it in the raw insert).
    async function seedAtsWebRawPayloadReference(
      c: Client,
      params: { id: string; source?: string },
    ): Promise<void> {
      await c.query(
        `INSERT INTO ingestion."RawPayloadReference"
           (id, tenant_id, source, source_class, storage_ref, sha256, content_type,
            captured_at, created_at, updated_at)
         VALUES ($1,$2,$3,'SELF','seed://arrival',
                 '0000000000000000000000000000000000000000000000000000000000000000',
                 'application/json',NOW(),NOW(),NOW()) ON CONFLICT (id) DO NOTHING`,
        [params.id, TENANT_ID, params.source ?? 'talent_direct'],
      );
    }

    // PC-7b — settings-surface fixture ids + seed helpers (identity + settings).
    const ATSW_SITE_ID = '00000000-0000-7000-8000-51e000000001';
    const ATSW_SITE_CHILD_ID = '00000000-0000-7000-8000-51e000000002';
    const ATSW_SITE_INACTIVE_ID = '00000000-0000-7000-8000-51e000000003';

    // The tenant row every settings/profile/domain endpoint scopes to. Only
    // id+name are required; later Tenant columns are nullable/defaulted.
    async function seedAtsWebTenant(
      c: Client,
      params: {
        domainStatus?: string;
        token?: string | null;
        tokenIssuedAt?: string | null;
        allowedDomain?: string | null;
      } = {},
    ): Promise<void> {
      await c.query(
        `INSERT INTO identity."Tenant"
           (id, name, domain_verification_status, domain_verification_token,
            domain_token_issued_at, allowed_domain, updated_at)
         VALUES ($1,'Astre Consulting',$2,$3,$4,$5,NOW()) ON CONFLICT (id) DO NOTHING`,
        [
          TENANT_ID,
          params.domainStatus ?? 'UNVERIFIED',
          params.token ?? null,
          params.tokenIssuedAt ?? null,
          params.allowedDomain ?? null,
        ],
      );
    }

    async function seedAtsWebSite(
      c: Client,
      params: { id: string; name: string; isActive?: boolean; parentSiteId?: string | null },
    ): Promise<void> {
      await c.query(
        `INSERT INTO identity."Site" (id, tenant_id, name, is_active, parent_site_id, updated_at)
         VALUES ($1,$2,$3,$4,$5,NOW()) ON CONFLICT (id) DO NOTHING`,
        [params.id, TENANT_ID, params.name, params.isActive ?? true, params.parentSiteId ?? null],
      );
    }

    async function seedAtsWebIdentityAuditEvent(
      c: Client,
      params: { id: string; eventType: string; subjectId: string; createdAt?: string },
    ): Promise<void> {
      await c.query(
        `INSERT INTO identity."IdentityAuditEvent"
           (id, tenant_id, actor_type, actor_id, event_type, subject_id, event_payload, created_at)
         VALUES ($1,$2,'user',$3,$4,$5,'{}'::jsonb,$6) ON CONFLICT (id) DO NOTHING`,
        [
          params.id,
          TENANT_ID,
          PACT_RECRUITER_ACTOR_ID,
          params.eventType,
          params.subjectId,
          params.createdAt ?? '2026-05-01T00:00:00.000Z',
        ],
      );
    }

    async function seedAtsWebTenantSetting(
      c: Client,
      params: { key: string; value: unknown },
    ): Promise<void> {
      await c.query(
        `INSERT INTO settings."TenantSetting" (tenant_id, key, value, updated_at)
         VALUES ($1,$2,$3::jsonb,NOW()) ON CONFLICT (tenant_id, key) DO NOTHING`,
        [TENANT_ID, params.key, JSON.stringify(params.value)],
      );
    }

    // PC-7c — identity-admin fixture ids + seed helpers. Tables with @updatedAt
    // (User/Role/Membership/Team/Invitation) must supply updated_at.
    const ATSW_USER_A = '00000000-0000-7000-8000-05e100000001';
    const ATSW_USER_B = '00000000-0000-7000-8000-05e100000002';
    // IC-1 PR-1 — a second tenant that OWNS a user (cross-tenant invite refusal).
    const ATSW_OTHER_TENANT_ID = '22222222-2222-7222-8222-222222222222';
    const ATSW_MEMBERSHIP_ID = '00000000-0000-7000-8000-33b000000001';
    const ATSW_ROLE_ID = '00000000-0000-7000-8000-401e00000001';
    const ATSW_ITEAM_ID = '00000000-0000-7000-8000-77ea00000001';
    const ATSW_TMEMBER_ID = '00000000-0000-7000-8000-77ee00000001';
    // PC-7d — import batch fixture id (list + failures target).
    const ATSW_IMPORT_BATCH_ID = '00000000-0000-7000-8000-1ba700000001';
    const ATSW_EDGE_ID = '00000000-0000-7000-8000-ed6e00000001';

    // IC-1 PR-3: every User is born OWNED (NOT NULL tenant_id); the owner defaults to
    // the pact tenant and must equal the tenant of the user's (single) membership.
    async function seedAtsWebUser(
      c: Client,
      params: { id: string; email: string; displayName?: string; tenantId?: string },
    ): Promise<void> {
      await c.query(
        `INSERT INTO identity."User" (id, email, display_name, tenant_id, updated_at)
         VALUES ($1,$2,$3,$4,NOW()) ON CONFLICT (id) DO NOTHING`,
        [params.id, params.email, params.displayName ?? null, params.tenantId ?? TENANT_ID],
      );
    }
    async function seedAtsWebMembership(
      c: Client,
      params: { id: string; userId: string; isActive?: boolean; inviteStatus?: string },
    ): Promise<void> {
      await c.query(
        `INSERT INTO identity."UserTenantMembership"
           (id, user_id, tenant_id, is_active, invite_status, updated_at)
         VALUES ($1,$2,$3,$4,$5,NOW()) ON CONFLICT (id) DO NOTHING`,
        [params.id, params.userId, TENANT_ID, params.isActive ?? true, params.inviteStatus ?? 'ACTIVE'],
      );
    }
    async function seedAtsWebRole(
      c: Client,
      params: { id: string; key: string },
    ): Promise<void> {
      await c.query(
        `INSERT INTO identity."Role" (id, key, updated_at)
         VALUES ($1,$2,NOW()) ON CONFLICT (id) DO NOTHING`,
        [params.id, params.key],
      );
    }
    async function seedAtsWebMembershipRole(
      c: Client,
      params: { id: string; membershipId: string; roleId: string },
    ): Promise<void> {
      await c.query(
        `INSERT INTO identity."UserTenantMembershipRole" (id, membership_id, role_id)
         VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING`,
        [params.id, params.membershipId, params.roleId],
      );
    }
    async function seedAtsWebIdentityTeam(
      c: Client,
      params: { id: string; name: string; ownerUserId: string },
    ): Promise<void> {
      await c.query(
        `INSERT INTO identity."Team" (id, tenant_id, name, owner_user_id, updated_at)
         VALUES ($1,$2,$3,$4,NOW()) ON CONFLICT (id) DO NOTHING`,
        [params.id, TENANT_ID, params.name, params.ownerUserId],
      );
    }
    async function seedAtsWebTeamMembership(
      c: Client,
      params: { id: string; teamId: string; userId: string },
    ): Promise<void> {
      await c.query(
        `INSERT INTO identity."TeamMembership" (id, tenant_id, team_id, user_id)
         VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING`,
        [params.id, TENANT_ID, params.teamId, params.userId],
      );
    }
    async function seedAtsWebManagementEdge(
      c: Client,
      params: { id: string; managerUserId: string; reportUserId: string },
    ): Promise<void> {
      await c.query(
        `INSERT INTO identity."ManagementEdge" (id, tenant_id, manager_user_id, report_user_id)
         VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING`,
        [params.id, TENANT_ID, params.managerUserId, params.reportUserId],
      );
    }
    async function seedAtsWebInvitation(
      c: Client,
      params: {
        id: string;
        userId: string;
        membershipId: string;
        tokenHash: string;
        // PC-7d — accept token-reason machine: `expired` stamps expires_at in
        // the past (→ 'expired'); revoked_at/accepted_at drive the other
        // reasons. All default to a valid, unconsumed invite.
        expired?: boolean;
      },
    ): Promise<void> {
      const expiresExpr = params.expired
        ? `NOW() - INTERVAL '1 day'`
        : `NOW() + INTERVAL '7 days'`;
      await c.query(
        `INSERT INTO identity."Invitation"
           (id, user_id, tenant_id, membership_id, token_hash, expires_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,${expiresExpr},NOW()) ON CONFLICT (id) DO NOTHING`,
        [params.id, params.userId, TENANT_ID, params.membershipId, params.tokenHash],
      );
    }
    // PC-7d — import batch/failure seeds (GET /v1/imports + :id/failures reads).
    async function seedAtsWebImportBatch(
      c: Client,
      params: {
        id: string;
        importedById: string;
        targetEntity: string;
        sourceFilename: string;
        rowCount?: number;
        successCount?: number;
        failureCount?: number;
        status?: string;
      },
    ): Promise<void> {
      await c.query(
        `INSERT INTO import."ImportBatch"
           (id, tenant_id, site_id, imported_by_id, target_entity, source_filename,
            row_count, success_count, failure_count, status, created_at)
         VALUES ($1,$2,NULL,$3,$4::import."ImportTargetEntity",$5,$6,$7,$8,
                 $9::import."ImportBatchStatus",NOW()) ON CONFLICT (id) DO NOTHING`,
        [
          params.id,
          TENANT_ID,
          params.importedById,
          params.targetEntity,
          params.sourceFilename,
          params.rowCount ?? 0,
          params.successCount ?? 0,
          params.failureCount ?? 0,
          params.status ?? 'pending',
        ],
      );
    }
    async function seedAtsWebImportFailure(
      c: Client,
      params: {
        id: string;
        importBatchId: string;
        rowNumber: number;
        failureReason: string;
        offendingFields: string[];
        originalRowData: Record<string, unknown>;
      },
    ): Promise<void> {
      await c.query(
        `INSERT INTO import."ImportFailure"
           (id, tenant_id, import_batch_id, row_number, failure_reason,
            offending_fields, original_row_data, created_at)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,NOW()) ON CONFLICT (id) DO NOTHING`,
        [
          params.id,
          TENANT_ID,
          params.importBatchId,
          params.rowNumber,
          params.failureReason,
          JSON.stringify(params.offendingFields),
          JSON.stringify(params.originalRowData),
        ],
      );
    }

    // COMPOSABLE (PC-3 reuse): seed requisition + talent + a tiered active
    // examination for (PACT_TALENT_ID, ATSW_SUB_JOB_ID).
    async function seedAtsWebExamination(
      c: Client,
      params: {
        examinationId: string;
        tier: 'ENTRUSTABLE' | 'WORTH_CONSIDERING' | 'STRETCH';
        computedAt: string;
      },
    ): Promise<void> {
      await c.query(
        `INSERT INTO job_domain."Job" (id, tenant_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
        [ATSW_SUB_JOB_ID, TENANT_ID],
      );
      // T1-a — the ATS requisition the match-list resolves. The GET
      // /v1/jobs/{job_id}/matches path value IS the shared-UUID job id
      // (ATSW_SUB_JOB_ID = examination.job_id), so the requisition id is that
      // same value (the retired mirror's distinct ATSW_SUB_REQ_ID is gone).
      await c.query(
        `INSERT INTO requisition."Requisition" (id, tenant_id, title, company_id, status, requisition_number)
         VALUES ($1,$2,$3::text,$4,'open'::requisition."RecruitingStatus",
                 (SELECT COALESCE(MAX(requisition_number), 999) + 1 FROM requisition."Requisition" WHERE tenant_id = $2)) ON CONFLICT DO NOTHING`,
        [ATSW_SUB_JOB_ID, TENANT_ID, ATSW_SUB_JOB_ID, PACT_RECRUITER_ACTOR_ID],
      );
      await seedAtsWebTalentRecord(c, {
        id: PACT_TALENT_ID,
        firstName: 'Pact',
        lastName: 'Talent',
      });
      await c.query(
        `INSERT INTO examination."TalentJobExamination"
           (id, tenant_id, talent_id, job_id, golden_profile_id, trigger,
            tier, rank_ordinal, why_matched_sentence, match_summary,
            expanded_reasoning, skill_match, experience_match,
            constraint_checks, strengths, gaps, risk_flags,
            confidence_indicators, freshness_indicator, delta_to_entrustable,
            examination_version, model_version, taxonomy_version,
            computed_at, lifecycle_state)
         VALUES ($1,$2,$3,$4,$5,'initial_match'::examination."ExaminationTrigger",
                 $6::examination."ExaminationTier",$7,$8,$9,
                 $10::jsonb,$11::jsonb,$12::jsonb,$13::jsonb,$14::jsonb,
                 $15::jsonb,$16::jsonb,$17::jsonb,$18::jsonb,$19::jsonb,
                 $20,$21,$22,$23,'active'::examination."ExaminationLifecycleState")`,
        [
          params.examinationId,
          TENANT_ID,
          PACT_TALENT_ID,
          ATSW_SUB_JOB_ID,
          ATSW_SUB_GOLDEN_ID,
          params.tier,
          1,
          'Strong critical-skill coverage',
          'baseline match summary',
          JSON.stringify([]),
          JSON.stringify({ matched_count: 5, missing_count: 0, per_skill: [] }),
          JSON.stringify({ years: 7, summary: 'Strong overlap' }),
          JSON.stringify({}),
          JSON.stringify(['typescript-expertise']),
          JSON.stringify([]),
          JSON.stringify([]),
          JSON.stringify({
            evidence_strength: { level: 'high', basis: 'ingested-evidence' },
            data_completeness: { level: 'high', basis: 'profile-complete' },
            constraint_confidence: { level: 'high', basis: 'verified' },
          }),
          JSON.stringify({ profile_age_days: 14 }),
          JSON.stringify(null),
          'v1',
          'v1',
          'v1',
          params.computedAt,
        ],
      );
    }

    // COMPOSABLE (PC-3 reuse): seed the immutable evidence package row,
    // back-linked to the submittal.
    async function seedAtsWebEvidencePackage(
      c: Client,
      params: { evidencePackageId: string; examinationId: string; submittalId: string },
    ): Promise<void> {
      await c.query(
        `INSERT INTO evidence."TalentJobEvidencePackage"
           (id, tenant_id, talent_id, job_id, examination_id, submittal_record_id,
            talent_identity, contact_summary, capability_summary,
            match_justification, recruiter_contribution, selection_event_refs)
         VALUES ($1,$2,$3,$4,$5,$6,
                 $7::jsonb,$8::jsonb,$9::jsonb,$10::jsonb,$11::jsonb,$12::jsonb)`,
        [
          params.evidencePackageId,
          TENANT_ID,
          PACT_TALENT_ID,
          ATSW_SUB_JOB_ID,
          params.examinationId,
          params.submittalId,
          JSON.stringify({ full_name: 'Pact Talent', location: 'Remote (US)' }),
          JSON.stringify({ contact_available: true, channels_verified: ['email'] }),
          JSON.stringify({
            key_work_history: [{ employer_name: 'Acme', role_title: 'Senior Engineer' }],
          }),
          JSON.stringify({ why_this_talent: 'Pact-seeded sample.' }),
          JSON.stringify({
            conversation_summary: { recruiter_summary: 'Discussed.' },
            talent_confirmed: { spoken_to_recruiter: true },
          }),
          JSON.stringify([]),
        ],
      );
    }

    // Seed a submittal record in a given state, pinned to an examination.
    async function seedAtsWebSubmittal(
      c: Client,
      params: {
        submittalId: string;
        evidencePackageId: string;
        examinationId: string;
        state: string;
        justification?: string | null;
        fca?: ReadonlyArray<Record<string, unknown>> | null;
        confirmedAt?: string | null;
        // L8-B1 — pipeline_id must be set AT INSERT (the submittal state-machine
        // trigger rejects a post-insert UPDATE that does not change state).
        pipelineId?: string | null;
      },
    ): Promise<void> {
      await c.query(
        `INSERT INTO submittal."TalentSubmittalRecord"
           (id, tenant_id, talent_id, job_id, evidence_package_id,
            pinned_examination_id, state, created_by,
            justification, failed_criterion_acknowledgments, confirmed_at, pipeline_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7::submittal."SubmittalState",$8,$9,$10::jsonb,$11,$12)`,
        [
          params.submittalId,
          TENANT_ID,
          PACT_TALENT_ID,
          ATSW_SUB_JOB_ID,
          params.evidencePackageId,
          params.examinationId,
          params.state,
          PACT_RECRUITER_ACTOR_ID,
          params.justification ?? null,
          params.fca === undefined || params.fca === null ? null : JSON.stringify(params.fca),
          params.confirmedAt ?? null,
          params.pipelineId ?? null,
        ],
      );
    }

    // Orchestrate the full chain (examination + evidence + submittal) in a
    // given state/tier, with optional newer-examination (pinned-outdated).
    async function seedAtsWebSubmittalChain(
      c: Client,
      params: {
        submittalId: string;
        state: string;
        tier?: 'ENTRUSTABLE' | 'WORTH_CONSIDERING' | 'STRETCH';
        justification?: string | null;
        seedNewer?: boolean;
        pipelineId?: string | null;
      },
    ): Promise<void> {
      await seedAtsWebExamination(c, {
        examinationId: ATSW_SUB_EXAM_ID,
        tier: params.tier ?? 'ENTRUSTABLE',
        computedAt: '2026-05-22T09:00:00.000Z',
      });
      if (params.seedNewer === true) {
        // A newer examination for the same (talent, job) → confirm's
        // findLatestByTenantTalentJob != pinned → EXAMINATION_PINNED_OUTDATED.
        await seedAtsWebExamination(c, {
          examinationId: ATSW_SUB_EXAM_NEWER_ID,
          tier: 'ENTRUSTABLE',
          computedAt: '2026-05-23T09:00:00.000Z',
        });
      }
      await seedAtsWebEvidencePackage(c, {
        evidencePackageId: ATSW_SUB_EVIDENCE_ID,
        examinationId: ATSW_SUB_EXAM_ID,
        submittalId: params.submittalId,
      });
      // Ruling 6: submit-to-client populates confirmed_at (NULL -> non-NULL);
      // it persists through 'confirmed'. A legitimately submitted_to_client /
      // confirmed row therefore ALWAYS carries confirmed_at — seed it so
      // the confirm-ats happy-path response projects a real timestamp
      // (direct-seed without it returned confirmed_at='' → pact regex fail).
      const confirmedAt =
        params.state === 'submitted_to_client' || params.state === 'confirmed'
          ? '2026-05-25T00:00:00.000Z'
          : null;
      // INC-1b — lifecycle authorization (confirm / mark-ready / confirm-ats / revoke)
      // resolves submittal → pipeline → requisition and fails closed on a missing link.
      // Default to a seeded pipeline (requisition_id = the submittal's job_id) so the
      // authorized chain resolves; an explicit `null` is preserved for a link-invalid
      // provider state, and an explicit id is honored + seeded.
      const effectivePipelineId =
        params.pipelineId === undefined ? ATSW_SUB_PIPELINE_ID : params.pipelineId;
      if (effectivePipelineId !== null) {
        await seedAtsWebPipeline(c, {
          id: effectivePipelineId,
          talentRecordId: PACT_TALENT_ID,
          requisitionId: ATSW_SUB_JOB_ID,
        });
      }
      await seedAtsWebSubmittal(c, {
        submittalId: params.submittalId,
        evidencePackageId: ATSW_SUB_EVIDENCE_ID,
        examinationId: ATSW_SUB_EXAM_ID,
        state: params.state,
        justification: params.justification ?? null,
        confirmedAt,
        pipelineId: effectivePipelineId,
      });
    }





    async function insertExaminationRow(
      c: Client,
      opts: {
        id: string;
        talentId: string;
        jobId: string;
        goldenId: string;
        tier: 'ENTRUSTABLE' | 'WORTH_CONSIDERING' | 'STRETCH';
        computedAt: string;
      },
    ): Promise<void> {
      await c.query(
        `INSERT INTO examination."TalentJobExamination"
           (id, tenant_id, talent_id, job_id, golden_profile_id, trigger,
            tier, rank_ordinal, why_matched_sentence, match_summary,
            expanded_reasoning, skill_match, experience_match,
            constraint_checks, strengths, gaps, risk_flags,
            confidence_indicators, freshness_indicator, delta_to_entrustable,
            examination_version, model_version, taxonomy_version,
            computed_at, lifecycle_state)
         VALUES ($1,$2,$3,$4,$5,'initial_match'::examination."ExaminationTrigger",
                 $6::examination."ExaminationTier",$7,$8,$9,
                 $10::jsonb,$11::jsonb,$12::jsonb,$13::jsonb,$14::jsonb,
                 $15::jsonb,$16::jsonb,$17::jsonb,$18::jsonb,$19::jsonb,
                 $20,$21,$22,$23,'active'::examination."ExaminationLifecycleState")`,
        [
          opts.id,
          TENANT_ID,
          opts.talentId,
          opts.jobId,
          opts.goldenId,
          opts.tier,
          1,
          'Strong critical-skill coverage',
          'baseline match summary',
          JSON.stringify([]),
          JSON.stringify({
            matched_count: 5,
            missing_count: 0,
            per_skill: [],
          }),
          JSON.stringify({ years: 7, summary: 'Strong overlap' }),
          JSON.stringify({}),
          JSON.stringify(['typescript-expertise']),
          JSON.stringify([]),
          JSON.stringify([]),
          JSON.stringify({
            evidence_strength: { level: 'high', basis: 'ingested-evidence' },
            data_completeness: { level: 'high', basis: 'profile-complete' },
            constraint_confidence: { level: 'high', basis: 'verified' },
          }),
          JSON.stringify({ profile_age_days: 14 }),
          JSON.stringify(null),
          'v1',
          'v1',
          'v1',
          opts.computedAt,
        ],
      );
    }

    // M4 PR-5 §4.10 — hashRowAsJson computes a deterministic content
    // hash of the TalentJobExamination row for state-isolation byte-
    // identity verification. Canonicalize JSON keys (sort) so any
    // ordering wobble from the Prisma adapter is normalized out, then
    // sha256 the result.
    function hashRowAsJson(row: Record<string, unknown>): string {
      const sortedKeys = Object.keys(row).sort();
      const canonical: Record<string, unknown> = {};
      for (const k of sortedKeys) {
        const v = row[k];
        // Date instances → ISO; everything else passes through. The
        // analytical jsonb columns come back as objects/arrays already.
        canonical[k] = v instanceof Date ? v.toISOString() : v;
      }
      const json = JSON.stringify(canonical);
      // Lazy require so the import surface above stays narrow.
      const { createHash } = require('node:crypto') as typeof import('node:crypto');
      return createHash('sha256').update(json).digest('hex');
    }

    // M4 PR-5 §4.10 — seed an examination + optional pre-execution row
    // hash for override state-isolation verification.
    //
    // params:
    //   - examinationExists: true → INSERT a TalentJobExamination row
    //     (used by the "happy" + "invalid type" interactions). false →
    //     no insert (used by the NOT_FOUND interaction).
    //   - examinationActive: true → lifecycle_state='active'. Only
    //     consulted when examinationExists=true.
    //
    // Returns the seeded examination_id (matching the consumer test's
    // path-param UUID) + tenant_id + the captured pre-execution hash
    // (when applicable). The hash is also recorded in the module-level
    // overrideStateIsolation.preHash map keyed by examination_id; the
    // afterEach hook re-reads + asserts byte-identity post-interaction.
    async function seedOverrideFixture(
      c: Client,
      params: {
        examinationExists: boolean;
        examinationActive: boolean;
        examinationId: string;
        talentId: string;
        jobId: string;
      },
    ): Promise<{
      examination_id: string;
      tenant_id: string;
      preExecutionExaminationHash?: string;
    }> {
      const result: {
        examination_id: string;
        tenant_id: string;
        preExecutionExaminationHash?: string;
      } = {
        examination_id: params.examinationId,
        tenant_id: TENANT_ID,
      };

      if (!params.examinationExists) {
        return result;
      }

      const goldenId = '55551111-0000-7000-8000-0000000000aa';
      // T1-a — the ATS requisition keyed on the shared-UUID job id (== the
      // examination's job_id), replacing the retired mirror.
      await c.query(
        `INSERT INTO requisition."Requisition"
           (id, tenant_id, title, company_id, status, requisition_number)
         VALUES ($1, $2, $3::text, $4, 'open'::requisition."RecruitingStatus",
                 (SELECT COALESCE(MAX(requisition_number), 999) + 1 FROM requisition."Requisition" WHERE tenant_id = $2))
         ON CONFLICT DO NOTHING`,
        [params.jobId, TENANT_ID, params.jobId, RECRUITER_ID],
      );
      await insertExaminationRow(c, {
        id: params.examinationId,
        talentId: params.talentId,
        jobId: params.jobId,
        goldenId,
        tier: params.examinationActive ? 'ENTRUSTABLE' : 'ENTRUSTABLE',
        computedAt: '2026-05-23T09:00:00.000Z',
      });
      if (!params.examinationActive) {
        await c.query(
          `UPDATE examination."TalentJobExamination"
             SET lifecycle_state = 'archived'::examination."ExaminationLifecycleState",
                 archived_at = '2026-05-23T10:00:00.000Z'
           WHERE id = $1`,
          [params.examinationId],
        );
      }

      // Capture pre-execution hash for state-isolation verification.
      const { rows } = await c.query(
        `SELECT * FROM examination."TalentJobExamination" WHERE id = $1`,
        [params.examinationId],
      );
      if (rows.length === 1) {
        const hash = hashRowAsJson(rows[0] as Record<string, unknown>);
        overrideStateIsolation.preHash.set(params.examinationId, hash);
        result.preExecutionExaminationHash = hash;
      }
      return result;
    }

    // M4 PR-5 §4.10 — afterEach state-isolation check. Runs after every
    // verified interaction (Pact-JS proxy registerAfterHook). For each
    // examination_id where the state handler captured a pre-execution
    // hash, re-read the TalentJobExamination row + compute post-hash +
    // assert byte-identity. On mismatch, record an explicit violation
    // message that the it() block asserts-empty post-verification.
    async function checkOverrideStateIsolation(): Promise<void> {
      if (overrideStateIsolation.preHash.size === 0) return;
      await withClient(async (c) => {
        for (const [examId, preHash] of overrideStateIsolation.preHash) {
          const { rows } = await c.query(
            `SELECT * FROM examination."TalentJobExamination" WHERE id = $1`,
            [examId],
          );
          if (rows.length !== 1) {
            // Row vanished — that's also an isolation violation.
            overrideStateIsolation.violations.push(
              `State-isolation invariant violated: TalentJobExamination row mutated by override creation. Expected hash: ${preHash}; got: <row not found>.`,
            );
            continue;
          }
          const postHash = hashRowAsJson(rows[0] as Record<string, unknown>);
          if (postHash !== preHash) {
            overrideStateIsolation.violations.push(
              `State-isolation invariant violated: TalentJobExamination row mutated by override creation. Expected hash: ${preHash}; got: ${postHash}.`,
            );
          }
        }
      });
      overrideStateIsolation.preHash.clear();
    }

    // M4 PR-7 §4.9 — seed helper for submittal-revoke pact verification.
    //
    // Seeds Requisition + TalentJobEvidencePackage + TalentSubmittalRecord
    // (when submittalExists=true) at the requested submittalState. The
    // chain walks the canonical 5-state mainline (created ->
    // handoff_draft -> ready_for_review -> submitted_to_client ->
    // confirmed) in order via raw SQL UPDATEs, each going through
    // the M5 PR-8b2-rewritten column-scoped trigger
    // (selection.reject_submittal_record_update). For
    // submittalState='revoked', sibling-revoke fires directly from
    // 'created' (legal Q3 transition) with all three revoke columns
    // populated atomically.
    //
    // When submittalExists=true, the pre-execution
    // TalentJobEvidencePackage row hash is captured and pushed into
    // evidencePackageStateIsolation.preHashes (keyed by
    // evidence_package_id). The afterEach hook re-reads + asserts
    // byte-identity post-interaction, mirroring the
    // overrideStateIsolation pattern from M4 PR-5.
    // M5 PR-8b2 recovery — fast direct INSERT for state-handler seeding
    // of the 3 new endpoints (mark-ready / submit-to-client / confirm-ats).
    // Unlike seedSubmittalRevokeFixture (which walks the full chain
    // including Requisition + Examination + EvidencePackage seeds), this
    // helper only INSERTs the TalentSubmittalRecord row directly at the
    // requested state. Justification: the new endpoints touch only
    // TalentSubmittalRecord (findById + canTransition + $transaction
    // update + appendEvent). No cross-schema FK traversal; no chain
    // walk needed. INSERT bypasses the UPDATE-only trigger (Ruling 7),
    // so the row can be inserted at any state directly.
    //
    // Confirmed_at is populated for submitted_to_client/confirmed seed
    // states (preserving M4 column semantic per Ruling 6); NULL
    // otherwise. revoke columns stay NULL (no revoke pre-state seeded
    // by this helper; revoke pre-states use seedSubmittalRevokeFixture
    // for the state-isolation pre-hash capture).
    async function seedSubmittalRowFast(
      c: Client,
      opts: {
        submittalId: string;
        evidencePackageId: string;
        examinationId: string;
        talentId: string;
        jobId: string;
        state: 'created' | 'handoff_draft' | 'ready_for_review' | 'submitted_to_client' | 'confirmed';
      },
    ): Promise<void> {
      const confirmedAt =
        opts.state === 'submitted_to_client' || opts.state === 'confirmed'
          ? "'2026-05-22T13:00:00Z'::timestamptz"
          : 'NULL';
      await c.query(
        `INSERT INTO submittal."TalentSubmittalRecord"
           (id, tenant_id, talent_id, job_id, evidence_package_id,
            pinned_examination_id, state, created_by,
            justification, failed_criterion_acknowledgments,
            confirmed_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid,
                 $6::uuid, $7::submittal."SubmittalState", $8::uuid,
                 NULL, NULL, ${confirmedAt})`,
        [
          opts.submittalId,
          TENANT_ID,
          opts.talentId,
          opts.jobId,
          opts.evidencePackageId,
          opts.examinationId,
          opts.state,
          RECRUITER_ID,
        ],
      );
    }


    // M4 PR-7 §4.9 — afterEach state-isolation check for evidence
    // packages. For each evidence_package_id where the state handler
    // captured a pre-execution hash, re-read the row + compute the
    // post-hash + assert byte-identity. On mismatch, record an
    // explicit violation message that the it() block asserts-empty
    // post-verification. Mirrors checkOverrideStateIsolation exactly.
    async function checkEvidencePackageStateIsolation(): Promise<void> {
      if (evidencePackageStateIsolation.preHashes.size === 0) return;
      await withClient(async (c) => {
        for (const [pkgId, preHash] of evidencePackageStateIsolation.preHashes) {
          const { rows } = await c.query(
            `SELECT * FROM evidence."TalentJobEvidencePackage" WHERE id = $1`,
            [pkgId],
          );
          if (rows.length !== 1) {
            evidencePackageStateIsolation.violations.push(
              `State-isolation invariant violated: TalentJobEvidencePackage row mutated by submittal revoke. Expected hash: ${preHash}; got: <row not found>.`,
            );
            continue;
          }
          const postHash = hashRowAsJson(rows[0] as Record<string, unknown>);
          if (postHash !== preHash) {
            evidencePackageStateIsolation.violations.push(
              `State-isolation invariant violated: TalentJobEvidencePackage row mutated by submittal revoke. Expected hash: ${preHash}; got: ${postHash}.`,
            );
          }
        }
      });
      evidencePackageStateIsolation.preHashes.clear();
    }

    async function seedIdempotencyKey(
      c: Client,
      opts: {
        id: string;
        key: string;
        requestHash: string;
        // M5 PR-9 §4.2 — optional response status + body so replay
        // state-handlers can seed an actual prior response that the
        // controller's idempotency.lookup returns verbatim. Defaults
        // preserve M3 PR-2 / M4 PR-3 / M5 PR-3 conflict-test callsites
        // (status=201, body={pact_seeded:true}) where only the
        // existence + request_hash matter (controller throws 409 on
        // hash mismatch before reading the cached body).
        responseStatus?: number;
        responseBody?: unknown;
      },
    ): Promise<void> {
      await c.query(
        `INSERT INTO consent."IdempotencyKey"
           (id, tenant_id, key, request_hash, response_status, response_body)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
        [
          opts.id,
          TENANT_ID,
          opts.key,
          opts.requestHash,
          opts.responseStatus ?? 201,
          JSON.stringify(opts.responseBody ?? { pact_seeded: true }),
        ],
      );
    }

    beforeAll(async () => {
      container = await new PostgreSqlContainer('postgres:17').start();
      const url = container.getConnectionUri();
      dbUrl = url;

      // Apply consent + ingestion migrations via raw SQL. Prisma 7 uses
      // driver adapters (PR-2 precedent surfaced) and its constructor
      // signature differs from the legacy datasourceUrl shape; using
      // node-postgres directly here keeps the migration apply small and
      // dependency-free of the consent module's PrismaService wrapper.
      const setup = new Client({ connectionString: url });
      await setup.connect();
      for (const migrationPath of [
        CONSENT_MIGRATION,
        CONSENT_REKEY_MIGRATION,
        INGESTION_INIT_MIGRATION,
        INGESTION_SURFACE_MIGRATION,
        INGESTION_T2_ADDITIVE_MIGRATION,
        INGESTION_4B_ADDITIVE_MIGRATION,
        INGESTION_FS2_ADDITIVE_MIGRATION,
        INGESTION_FS2_DROP_MIGRATION,
        INGESTION_EXTRACTION_MARKER_MIGRATION,
        INGESTION_SOURCE_CLASS_MIGRATION,
        INGESTION_DECLARED_NAME_MIGRATION,
        INGESTION_CONFIRMED_METHOD_MIGRATION,
        // ATI-SEP-1 T10 WP2 — RawPayloadReference.sourced_talent_id.
        INGESTION_ATI_SEP_1_SOURCED_TALENT_MIGRATION,
        EXAMINATION_INIT_MIGRATION,
        EXAMINATION_LIVE_LIST_MIGRATION,
        // M4 PR-5 §4.10 — ExaminationOverride table + immutability trigger
        // (applied after the prior examination migrations so the schema
        // search path is set up).
        EXAMINATION_OVERRIDE_MIGRATION,
        JOB_DOMAIN_INIT_MIGRATION,
        // T1-a — applied right after the job-domain init so the retired
        // Requisition table + enum are gone before any provider state runs.
        JOB_DOMAIN_DROP_REQUISITION_MIGRATION,
        // 4e-selection-key — talent_record schema (selection.talent_id).
        ...TALENT_RECORD_MIGRATIONS,
        // ATI-SEP-1 T8 + T10 — intelligence link/inbox/sync policy, the ATS duplicate
        // advisory + sourced-arrival link, and the legacy trust schema drop.
        ...TALENT_RECORD_ATI_SEP_1_MIGRATIONS,
        // M4 PR-3 §4.8 — evidence + talent-evidence + submittal
        // migrations applied so the submittal-create pact verification
        // can build the evidence package + persist the workflow record.
        DOCUMENTS_INIT_MIGRATION,
        DOCUMENTS_DOC2_MIGRATION,
        DOCUMENTS_TEMPLATE_ADMIN_MIGRATION,
        DOCUMENTS_TEMPLATE_INTERNAL_NOTES_MIGRATION,
        DOCUMENTS_PROVIDER_EVIDENCE_MIGRATION,
        DOCUMENTS_DOCLIB_T1_MIGRATION,
        DOCUMENTS_DOCLIB_T3_VARIABLES_MIGRATION,
        // R2 (DEF-12) — DECLINED status + the signature-routing store.
        DOCUMENTS_R2_DECLINED_MIGRATION,
        DOCUMENTS_ORG_UX_1_MIGRATION,
        DOCUMENTS_M_A6_FIELD_DEFINITION_IMMUTABILITY_MIGRATION,
        DOCUMENTS_TP1_LOWERCASE_PRODUCT_KEYS_MIGRATION,
        DOCUMENTS_TP3_DOCUMENT_TYPE_CLASSES_MIGRATION,
        DOCUMENTS_TP5_TENANT_PRODUCT_TAGS_MIGRATION,
        DOCUMENTS_TP6_PLATFORM_TEMPLATE_ASSET_MIGRATION,
        DOCUMENTS_TP6_TENANT_TEMPLATE_VISIBILITY_MIGRATION,
        DOCUMENTS_FP1_TEMPLATE_FIELD_SETTINGS_MIGRATION,
        DOCUMENTS_FP1_P3_TEMPLATE_FIELD_TYPES_SETTINGS_MIGRATION,
        DOCUMENTS_FP2_TEMPLATE_FIELD_CONDITION_MIGRATION,
        DOCUMENTS_TEMPLATE_SYNC_1_MASTER_LINEAGE_MIGRATION,
        SIGNATURE_ROUTING_INIT_MIGRATION,
        SIGNATURE_ROUTING_OAUTH_STATE_MIGRATION,
        TALENT_EVIDENCE_INIT_MIGRATION,
        TALENT_EVIDENCE_TR7_MIGRATION,
        TALENT_EVIDENCE_HF1_MIGRATION,
        TALENT_EVIDENCE_HF2_MIGRATION,
        TALENT_EVIDENCE_1G_MIGRATION,
        TALENT_EVIDENCE_TI1A_MIGRATION,
        TALENT_EVIDENCE_TI1FA_MIGRATION,
        TALENT_EVIDENCE_TI1G_MIGRATION,
        TALENT_EVIDENCE_DOC1B_MIGRATION,
        TALENT_EVIDENCE_RESUME_SHA256_MIGRATION,
        TALENT_EVIDENCE_INTAKE_MIGRATION,
        TALENT_EVIDENCE_INTAKE_ENVELOPE_LEASE_MIGRATION,
        TALENT_EVIDENCE_INTAKE_LAST_TOUCHED_MIGRATION,
        TALENT_EVIDENCE_ATS_QA_1_EDUCATION_MIGRATION,
        ...TALENT_EVIDENCE_ATI_SEP_1_MIGRATIONS,
        // SKILL-TAX-1F-B2 — canonical skills-taxonomy schema + 1F governance substrate
        // (platform-governance-consumer state handlers seed these tables).
        SKILLS_TAXONOMY_INIT_MIGRATION,
        SKILLS_TAXONOMY_ALIAS_VERSION_MIGRATION,
        SKILLS_TAXONOMY_RELATIONSHIP_MIGRATION,
        SKILLS_TAXONOMY_1F_GOVERNANCE_MIGRATION,
        SKILLS_TAXONOMY_1F_AUDIT_APPEND_ONLY_MIGRATION,
        SKILLS_TAXONOMY_1F_B_PROPOSAL_CORRECTION_MIGRATION,
        // ATI-SEP-1 A2 A-c (P1) — the MatchingPolicy store (platform-governance-consumer).
        SKILLS_TAXONOMY_MATCHING_POLICY_MIGRATION,
        EVIDENCE_INIT_MIGRATION,
        SUBMITTAL_INIT_MIGRATION,
        // M4 PR-7 §4.9 — submittal-revoke schema extension (enum +
        // columns + Transition B trigger). Applied AFTER the submittal
        // init migration so the ALTER TYPE / ALTER TABLE statements
        // hit the existing enum/table.
        SUBMITTAL_REVOKE_MIGRATION,
        // M5 PR-8b1 §4.9 — TalentSubmittalEvent event-log substrate.
        // Applied after the submittal init + revoke migrations so the
        // intra-schema FK on TalentSubmittalRecord resolves.
        SUBMITTAL_EVENT_LOG_MIGRATION,
        // M5 PR-8b2 §4.13 — submittal canonical rename + cutover.
        // Applied AFTER event-log substrate so the pre-rename event
        // log row integrity is preserved through the enum rename
        // (Postgres ALTER TYPE RENAME VALUE migrates by OID, so
        // existing event_payload JSON strings referencing M4 names
        // would not auto-rewrite — at this point in the pact-verify
        // sequence no rows exist yet, so the rename is clean).
        SUBMITTAL_RENAME_MIGRATION,
        // M6 PR-2 §3 — submittal schema OutboxEvent. Applied LAST in
        // the submittal sequence because it CREATEs the new `submittal`
        // PG namespace alongside its OutboxEvent table.
        SUBMITTAL_OUTBOX_MIGRATION,
        // M5 PR-4 — selection schema + event log for selection-*
        // pact verification.
        SELECTION_INIT_MIGRATION,
        // M6 PR-2 §3 — selection schema OutboxEvent. Applied after
        // the event-log substrate so the OutboxEvent table is in the
        // same `selection` namespace as the prior tables.
        // Outreach Draft/Preview Amendment v1.1 §3 — the outreach_drafted
        // enum value (the draft + send pact split).
        // TR-2a-B3b — the four immutability reconcile-re-key amendments (applied
        // AFTER each schema's trigger-defining migrations; CREATE OR REPLACE FUNCTION
        // redefines the final trigger fn — GUC-off behaviour is unchanged).
        // T2-P2 — after all selection-schema migrations; relocates + renames
        // the objects into the selection schema (existence-guarded).
        EXAMINATION_RECONCILE_REKEY_MIGRATION,
        SUBMITTAL_RECONCILE_REKEY_MIGRATION,
        SUBMITTAL_T2P1_MIGRATION,
        SUBMITTAL_T2P1_L8B1_LINK_MIGRATION,
        // TI-1D-D — resume_edition_id snapshot column + trigger rewrite. AFTER
        // the L8B1 link migration (the last submittal-record trigger migration).
        SUBMITTAL_TI1DD_RESUME_EDITION_MIGRATION,
        // SW-2 — submitted_to_client rename + provenance columns + delivery-channel
        // enum. AFTER the resume-edition migration (the last submittal trigger rewrite).
        SUBMITTAL_SW2_PROVENANCE_MIGRATION,
        EVIDENCE_RECONCILE_REKEY_MIGRATION,
        // M5 PR-6 §4.14 — ai-draft schema for outreach-send state
        // handlers. AiDraftService writes audit-event rows even when
        // the DraftProvider is mocked at AppModule bootstrap.
        AI_DRAFT_INIT_MIGRATION,
        // PR-A1b §4 — entitlement schema for the portal-thin pact
        // interactions; @RequireCapability('portal') on PortalController
        // requires the tenant to be entitled before RolesGuard runs.
        ENTITLEMENT_INIT_MIGRATION,
        // DOC-4 R-4-9 `esign`, renamed `sign` (TEMPLATE-PRODUCT-1 Personal Studio state).
        ENTITLEMENT_ESIGN_CAPABILITY_MIGRATION,
        ENTITLEMENT_SIGN_NAMING_CAPABILITY_MIGRATION,
        // ATI-SEP-1 T9 — the `intelligence` capability enum value.
        ENTITLEMENT_INTELLIGENCE_CAPABILITY_MIGRATION,
        // CCP-A7 — provenance, revoke, ledger, resurrection guard (after the enum additions).
        ENTITLEMENT_CCP_A7_REVOKE_PROVENANCE_MIGRATION,
        INTEGRATION_INIT_MIGRATION,
        // L1-D3-A — lifecycle-authority + versioned mapping-set schema (in order).
        INTEGRATION_LIFECYCLE_AUTHORITY_MIGRATION,
        INTEGRATION_MAPPING_SET_MIGRATION,
        COMMUNICATIONS_INIT_MIGRATION,
        COMMUNICATIONS_C2B_MIGRATION,
        COMMUNICATIONS_C2B_MEETING_MIGRATION,
        COMMUNICATIONS_C4_MIGRATION,
        COMMUNICATIONS_EMAIL_TEMPLATE_MIGRATION,
        COMMUNICATIONS_TEMPLATE_PROVENANCE_MIGRATION,
        COMMUNICATIONS_ATTESTED_RESPONSE_MIGRATION,
        // M365-SCHED-1 A1 — Outlook scheduling persistence (op ledger + CAS cols +
        // audit schema) for the calendar-meeting provider interactions.
        COMMUNICATIONS_SCHEDULING_MIGRATION,
        COMMUNICATIONS_MUTATION_FENCE_MIGRATION,
        COMMUNICATIONS_RECONCILIATION_MIGRATION,
        COMMUNICATIONS_INC3_A1_SCREENING_MEETINGS_MIGRATION,
        // v1.2 §7.7 (S4) — additive response_confirmed + source_interaction_id.
        COMMUNICATIONS_S4_RESPONSE_CONFIRMED_MIGRATION,
        COMMUNICATIONS_S4_SOURCE_INTERACTION_MIGRATION,
        // PR-A1c §4 — metering schema (in-tx UsageEvent INSERT in every
        // selection + submittal state-transition write method).
        METERING_INIT_MIGRATION,
        // Settings S1 — additive substrate for the GET /v1/tenant/settings
        // endpoint AppModule wires post-S1. No current consumer pact targets
        // /v1/tenant/settings; the migration applies harmlessly and keeps
        // the verifier ready for future settings-touching consumer pacts
        // (the S2 pricing-model write, S3 user-management, etc.).
        // PC-7b — full identity chain (Tenant + Site + IdentityAuditEvent +
        // all Tenant-column additions the Prisma client SELECTs).
        IDENTITY_INIT_MIGRATION,
        IDENTITY_SITE_AXIS_MIGRATION,
        IDENTITY_AUTHZ_TEAM_MIGRATION,
        IDENTITY_TENANT_PROFILE_MIGRATION,
        IDENTITY_SITE_HIERARCHY_MIGRATION,
        IDENTITY_INVITATION_MIGRATION,
        IDENTITY_ALLOWED_DOMAIN_MIGRATION,
        IDENTITY_DOMAIN_VERIFICATION_MIGRATION,
        IDENTITY_TENANT_SLUG_MIGRATION,
        IDENTITY_IDP_MIGRATION, IDENTITY_IDP_MIGRATION_LC,
        IDENTITY_AUTHZ_VERSION_MIGRATION,
        IDENTITY_USER_TENANT_OWNER_EXPAND_MIGRATION,
        IDENTITY_USER_TENANT_OWNER_BACKFILL_MIGRATION,
        IDENTITY_USER_TENANT_CARDINALITY_MIGRATION,
        IDENTITY_USER_TENANT_IMMUTABLE_MIGRATION,
        IDENTITY_TENANT_KIND_MIGRATION,
        IDENTITY_SIGN_SIGNUP_ORG_DETAILS_MIGRATION,
        IDENTITY_DOMAIN_ENFORCEMENT_P3_MIGRATION,
        IDENTITY_PHONE_AT_SIGNUP_MIGRATION,
        SETTINGS_INIT_MIGRATION,
        // PC-4 — activity + pipeline for the talent-records enrichment reads.
        ACTIVITY_INIT_MIGRATION,
        ACTIVITY_REDACTION_MIGRATION,
        ACTIVITY_NOTE_EXTENSION_MIGRATION,
        PIPELINE_INIT_MIGRATION,
        PIPELINE_E6_MIGRATION,
        PIPELINE_VERSION_MIGRATION,
        PIPELINE_HISTORY_APPEND_ONLY_MIGRATION,
        PIPELINE_ENDED_AT_MIGRATION,
        PIPELINE_OUTBOX_MIGRATION,
        PIPELINE_L2C_ENUM_MIGRATION,
        PIPELINE_L2C_LIVE_EPISODE_RECREATE_MIGRATION,
        PIPELINE_L2C_DISPOSITION_MIGRATION,
        PIPELINE_L2D_PROVENANCE_MIGRATION,
        PIPELINE_CANONICALIZE_ENUM_MIGRATION,
        PIPELINE_VOID_ADD_ENUM_MIGRATION,
        PIPELINE_VOID_INDEX_MIGRATION,
        // TI-1D-D — TalentRequisitionResume table + append-only triggers, applied
        // at the end of the pipeline sequence (independent new table).
        PIPELINE_TI1DD_REQUISITION_RESUME_MIGRATION,
        SUBMITTAL_POLICY_INIT_MIGRATION,
        CLIENT_TALENT_RESTRICTION_INIT_MIGRATION,
        POLICY_STORE_INIT_MIGRATION,
        POLICY_DECISION_RECORD_MIGRATION,
        // PC-5a — company + contact desk. Company init CREATEs the schema +
        // Company + CompanyDepartment; the authz migration adds the two D4a
        // join tables (UserClientAssignment, TeamClientOwnership); the field-
        // expansion / address-place-ref / off-limits ALTERs add the columns
        // CompanyView + the paged facets read. Contact init CREATEs the schema
        // + Contact; the list-surface migration adds relationship_role /
        // preference / last_activity_at. Search PR-1 (pg_trgm) omitted (index-
        // only; no ?q= path contracted).
        COMPANY_INIT_MIGRATION,
        COMPANY_IMPORT_BATCH_MIGRATION,
        COMPANY_AUTHZ_MIGRATION,
        COMPANY_FIELD_EXPANSION_MIGRATION,
        COMPANY_ADDRESS_PLACE_REF_MIGRATION,
        COMPANY_OFF_LIMITS_MIGRATION,
        COMPANY_PARTY_ROLE_MIGRATION,
        CONTACT_INIT_MIGRATION,
        CONTACT_IMPORT_BATCH_MIGRATION,
        CONTACT_LIST_SURFACE_MIGRATION,
        CONTACT_PRIMARY_FLAG_MIGRATION,
        CONTACT_SOFT_DELETE_AND_KIND_MIGRATION,
        // PC-5b — requisition spine (Requisition + RequisitionAssignment +
        // the comp/job-module/rate-type columns RequisitionView reads). init
        // CREATEs the schema + enum; all FKs intra-schema. job_domain (for
        // profile-confirm's Job/GoldenProfile/Requisition writes) is already
        // applied above. Search PR-1 (pg_trgm) omitted (index-only; no ?q=).
        REQUISITION_INIT_MIGRATION,
        REQUISITION_IMPORT_BATCH_MIGRATION,
        REQUISITION_COMPENSATION_MIGRATION,
        REQUISITION_JOB_MODULE_MIGRATION,
        REQUISITION_DROP_LEGACY_COMP_MIGRATION,
        REQUISITION_RATE_TYPE_MIGRATION,
        REQUISITION_PUBLISH_SURFACE_MIGRATION,
        // T1-c — lifecycle event table (CREATE); T1-b — version column; then the
        // T1-c ALTER (nullable previous_status) LAST so it follows the CREATE.
        REQUISITION_LIFECYCLE_EVENT_MIGRATION,
        REQUISITION_VERSION_MIGRATION,
        REQUISITION_ONSITE_DAYS_MIGRATION,
        REQUISITION_NUMBER_MIGRATION,
        REQUISITION_LIFECYCLE_NULLABLE_MIGRATION,
        REQUISITION_USER_STATE_MIGRATION,
        REQUISITION_LIFECYCLE_APPEND_ONLY_MIGRATION,
        // PC-5d — task + attachment (final desk increment). task init +
        // workspace-fields (enum extension + source column); attachment init.
        // All self-contained (CREATE SCHEMA in init), no FK.
        TASK_INIT_MIGRATION,
        TASK_WORKSPACE_MIGRATION,
        TASK_REQUISITION_CONTEXT_MIGRATION,
        ATTACHMENT_INIT_MIGRATION,
        // ATI-SEP-1 T10 WP2 — the ATS-local sourcing substrate (sourced_talent
        // arrivals) replaces the retired talent_trust L2 substrate.
        ...SOURCED_TALENT_MIGRATIONS,
        // TIP-E2E INC-3 — technical_screening (self-contained; no cross-schema FK).
        TECHNICAL_SCREENING_INIT_MIGRATION,
        TECHNICAL_SCREENING_A1_MIGRATION,
        CI_REQUISITION_ANALYSIS_CONTEXT_INIT_MIGRATION,
        CI_B6_PROCESSING_RUN_MIGRATION,
        CI_INC3_A1_SCREENING_PROFILE_MIGRATION,
        // Portal P1 PR-2a — portal_identity (PortalUser) for the OPEN-4 chain.
        PORTAL_IDENTITY_MIGRATION,
        SAVED_LIST_INIT_MIGRATION,
        SAVED_LIST_LIST_KIND_MIGRATION,
        SAVED_LIST_VISIBILITY_MIGRATION,
        IMPORT_INIT_MIGRATION,
        CALENDAR_INIT_MIGRATION,
        resolve(ROOT, 'libs/requisition/prisma/migrations/20260803120000_recruiting_status_supersession/migration.sql'),
        // E1-d — placement schema for the ats-web placement.consumer pacts.
        PLACEMENT_INIT_MIGRATION,
        PLACEMENT_OFFER_MIGRATION,
        PLACEMENT_REASON_MIGRATION,
        PLACEMENT_REPLACEMENT_MIGRATION,
        // Track 4 — ContractAssignment + lifecycle (the T4-B2 derived-capacity
        // consumption authority the requisition read now counts).
        PLACEMENT_CONTRACT_ASSIGNMENT_MIGRATION,
        PLACEMENT_ASSIGNMENT_EXTENSION_MIGRATION,
        PLACEMENT_COMMERCIAL_PROPOSAL_MIGRATION,
        PLACEMENT_ASSIGNMENT_ENDED_MIGRATION,
        PLACEMENT_ASSIGNMENT_GUARD_MIGRATION,
        PLACEMENT_ASSIGNMENT_END_REASON_MIGRATION,
        // Track 5 / T5-P1 — the additive AssignmentRateVersion table.
        PLACEMENT_ASSIGNMENT_RATE_VERSION_MIGRATION,
        // Track 6 / T6-B1 — effective-window substrate (after the ARV table exists).
        PLACEMENT_EFFECTIVE_WINDOW_MIGRATION,
        // Track 6 / T6-B3 — ended_at + cancellation/re-open trigger branches.
        PLACEMENT_COMMERCIAL_CANCELLATION_MIGRATION,
        // Track 7 / T7-P1 — PlacementProcess.placement_kind + PermanentPlacement substrate.
        PLACEMENT_PERMANENT_PLACEMENT_MIGRATION,
        PLACEMENT_FALLOFF_REMEDY_MIGRATION,
        PLACEMENT_GUARANTEE_TERMS_MIGRATION,
        PLACEMENT_CONVERSION_MIGRATION,
        // Offer Lifecycle (D6) — offer aggregate + placement.offer_id (client SELECTs it).
        PLACEMENT_OFFER_INIT_MIGRATION,
        OFFER_COMPENSATION_MIGRATION,
        OFFER_REVISION_MIGRATION,
        PLACEMENT_OFFER_ID_MIGRATION,
        // L4-0 — fail-loud PlacementState collapse to 6 values (LAST placement migration).
        PLACEMENT_OFFER_STATE_COLLAPSE_MIGRATION,
        // Lane 2 / L2-I (D4b) — client_selection schema so the hiring-funnel INTERVIEW stage
        // (client_selection."InterviewSession") resolves; init before the interview-session table.
        CLIENT_SELECTION_INIT_MIGRATION,
        CLIENT_SELECTION_INTERVIEW_SESSION_MIGRATION,
        CLIENT_SELECTION_INTERVIEW_ROUND_MIGRATION,
        // Calendar/Interview Slice B — additive scheduled_end_at + timezone (ALTER after
        // the session table + round index exist).
        CLIENT_SELECTION_INTERVIEW_SCHEDULING_MIGRATION,
        // Calendar/Interview Slice C — additive meeting_interaction_id (ALTER).
        CLIENT_SELECTION_INTERVIEW_MEETING_MIGRATION,
        // T4-B2 §6 — retire the stored openings_available column (derived-only).
        REQUISITION_DROP_OPENINGS_AVAILABLE_MIGRATION,
        // T8-P1 — the external-identity partial-unique index (applied last;
        // needs source_system/external_req_id columns from the job-module set).
        REQUISITION_EXTERNAL_IDENTITY_MIGRATION,
        // WL-B1 — canonical postal_code column (additive, applied last).
        REQUISITION_POSTAL_CODE_MIGRATION,
        // v1.2 §6.5 (S3) — hold-detail columns on the lifecycle event (additive).
        REQUISITION_S3_HOLD_DETAILS_MIGRATION,
        // SKILL-TAX-1D — derived RequisitionSkillRequirement table (needs the base
        // requisition schema above; the review-queue state handler seeds an
        // UNRESOLVED requirement surface here).
        REQUISITION_SKILL_REQUIREMENT_MIGRATION,
      ]) {
        await setup.query(readFileSync(migrationPath, 'utf8'));
      }

      // PR-A1b §4 — seed the pact-verifier tenant with the `portal`
      // capability. The migration's default-posture INSERT seeds only
      // SEED_IDS.tenant (01900000-...001); this verifier uses TENANT_ID
      // (11111111-...111), so an explicit row is required for the
      // portal-thin pact interactions to traverse EntitlementGuard.
      await setup.query(
        `INSERT INTO entitlement."TenantEntitlement" (tenant_id, capability, granted_source)
         VALUES ($1::uuid, 'portal', 'PROVISIONING') ON CONFLICT DO NOTHING`,
        [TENANT_ID],
      );
      // PC-4 — the 'ats' capability so TENANT_ID traverses EntitlementGuard
      // on the talent-record controller's @RequireCapability('ats'). Additive
      // (mirrors the 'portal' seed above); the selection/submittal/examination
      // interactions don't use EntitlementGuard, so this is inert for them.
      await setup.query(
        `INSERT INTO entitlement."TenantEntitlement" (tenant_id, capability, granted_source)
         VALUES ($1::uuid, 'ats', 'PROVISIONING') ON CONFLICT DO NOTHING`,
        [TENANT_ID],
      );
      // PC-4b — the 'core' capability so TENANT_ID traverses EntitlementGuard
      // on the sourcing + advisory-resolution controllers'
      // @RequireCapability('core'). Additive; inert for prior interactions.
      await setup.query(
        `INSERT INTO entitlement."TenantEntitlement" (tenant_id, capability, granted_source)
         VALUES ($1::uuid, 'core', 'PROVISIONING') ON CONFLICT DO NOTHING`,
        [TENANT_ID],
      );
      await setup.end();

      // ADR-0024 PR-4a — publish a default-ALLOW lifecycle package for the
      // verifier tenant so the retrieval-based add-talent policy resolves ALLOW
      // instead of failing closed on the /v1/pipelines + /v1/sourcing/pipeline
      // replays. Inline (module-boundary wall forbids the apps/ats-service helper here).
      // PR-7 — the requisition-update pact sets is_hot=true, which the write
      // floor now routes through REQUISITION·SET_PRIORITY; the registry must
      // declare that pair or evaluate() throws UNREGISTERED_RESOURCE (500).
      // rules stay empty so the stub resolves the default ALLOW (the pact
      // asserts a 200 success, not a specific matrix cell).
      const policyPrisma = new PolicyStorePrismaService(url);
      await policyPrisma.$connect();
      try {
        const policyStore = new PolicyStore(policyPrisma);
        if ((await policyStore.getActiveVersion(TENANT_ID, 'requisition-lifecycle')) === null) {
          await policyStore.publish({
            tenant_id: TENANT_ID,
            published_by: '00000000-0000-0000-0000-000000000000',
            definition: {
              name: 'requisition-lifecycle',
              version: '1.0.0',
              registry: { resources: ['REQUISITION_TALENT', 'REQUISITION'], actions: ['ADD', 'SET_PRIORITY'] },
              default_disposition: { decision: 'ALLOW', reason_code: 'PACT_LIFECYCLE_ALLOW' },
              rules: [],
            },
          });
        }
      } finally {
        await policyPrisma.onModuleDestroy();
      }

      // Talent Lifecycle R1–R5 Impl Directive v1.2 §4.1 — an absent client-submittal
      // policy is UNRESOLVED and refuses Qualified + client submit. The verifier tenant
      // gets an EXPLICIT TENANT-scope `rtr_present: NOT_REQUIRED` so the happy-path
      // submit-to-client / qualify replays resolve (the pacts assert their own outcomes,
      // not RTR). Seeded once with a valid checksum (decode is checksum fail-closed).
      {
        const cspDefinition = {
          requirements: [
            { key: 'rtr_present', disposition: 'NOT_REQUIRED', override_class: 'HARD_DENY', override_policy: 'DEFAULT' },
          ],
        };
        await withClient((c) =>
          c.query(
            `INSERT INTO "policy_store"."StoredPolicyVersion"
               ("id","tenant_id","package_name","version","definition","checksum","effective_from","effective_to","published_by","published_at")
             VALUES (gen_random_uuid(),$1::uuid,'client-submittal-policy','1.0.0',$2::jsonb,$3,'2020-01-01T00:00:00Z',NULL,$4::uuid,NOW())
             ON CONFLICT DO NOTHING`,
            [TENANT_ID, JSON.stringify(cspDefinition), checksumDefinition(cspDefinition as never), '00000000-0000-0000-0000-000000000000'],
          ),
        );
      }

      // Inline JWT signing per Amendment §2.2 — production issuer
      // 'Aramo Core Auth' so JwtAuthGuard accepts the token. Mirrors
      // libs/consent/src/tests/cookie-auth.integration.spec.ts.
      const kp = await generateKeyPair(ALG);
      const publicPem = await exportSPKI(kp.publicKey as never);
      const privateKey: SignKey = kp.privateKey as SignKey;

      savedEnv = {
        DATABASE_URL: process.env['DATABASE_URL'],
        AUTH_AUDIENCE: process.env['AUTH_AUDIENCE'],
        AUTH_PUBLIC_KEY: process.env['AUTH_PUBLIC_KEY'],
        MAILER_PROVIDER: process.env['MAILER_PROVIDER'],
      };
      process.env['DATABASE_URL'] = url;
      process.env['AUTH_AUDIENCE'] = AUDIENCE;
      process.env['AUTH_PUBLIC_KEY'] = publicPem;
      // T8-CONNECTOR-A — the connector credential-set derives an env-scoped SM id.
      process.env['ARAMO_ENV'] = process.env['ARAMO_ENV'] ?? 'pact';
      // TR-3 B2 — pin the STUB mailer so the email-verification request state's
      // MAILER_PORT.send is a no-op (never SES). MailerModule's useFactory reads
      // MAILER_PORT at binding; AppModule already imports it (via IdentityModule
      // and now directly for the verification flow), so this env must resolve.
      process.env['MAILER_PROVIDER'] = 'stub';
      // E-Sign OC v2 (B8) — the generic lifecycle webhook contract. The provider
      // (EsignEventsController) verifies HMAC over `${timestamp}.${raw body}` within
      // a STRICT (unchanged) window; the requestFilter below re-signs each replayed
      // webhook with a FRESH timestamp over the exact forwarded bytes, so production
      // tolerance is never weakened for Pact. TEST-ONLY secret; matches the value the
      // consumer/requestFilter sign with.
      process.env['SIGN_WEBHOOK_SIGNING_SECRET'] = 'pact-test-esign-webhook-secret';
      // ATI-SEP-1 T8 — the TI → ATS webhook (aramo-intelligence-webhook-v1). The
      // requestFilter re-signs the recorded valid delivery with a FRESH timestamp
      // over the exact forwarded bytes; the bad-signature delivery keeps its bogus
      // signature (fresh timestamp) so the STRICT receiver answers 401. TEST-ONLY.
      process.env['INTELLIGENCE_WEBHOOK_SIGNING_SECRET'] = PACT_INTELLIGENCE_WEBHOOK_SECRET;
      // ATI-SEP-1 — point the ATS TI client at the in-process stub.
      tiStubUrl = await tiStub.start();

      // PR-A1a §6 — recruiter accessJwt carries 'submittal:create'.
      // PR-A1a-2 §3 — adds 'submittal:approve' for the 5 newly-guarded
      // confirm/revoke/mark-ready/submit-to-client/confirm-ats routes that
      // the retired thin-consumer pacts exercised. The 'ingestion:write'
      // entry is preserved for the legacy ingestion-typed interactions
      // that still assert this scope shape. Recruiter role in the
      // PR-A1a-2 seed catalog carries the full operational scope set; the
      // provider mint reflects the subset those pacts required.
      accessJwt = await new SignJWT({
        sub: RECRUITER_ID,
        consumer_type: 'recruiter',
        actor_kind: 'user',
        tenant_id: TENANT_ID,
        // AUTHZ-D4b: pact-provider verifies the API CONTRACT (response
        // shapes / status codes), not visibility scoping. Add the
        // requisition:read:all bit so the D4b cascade short-circuits on
        // GET /v1/submittals/:id (otherwise the recruiter — no D4a
        // UserClientAssignment seeded in the pact state — gets 404 on
        // the visibility cascade). Same escalation pattern as the
        // submittal-get / submittal-evidence-package negative-shape
        // specs (D4b commit-plan §2 ruling 5 — vocab/contract tests).
        // HF-AUTH-1 — server-resolved scopes; the token carries this grant's version.
        authz_version: pactAuthzResolver.grant(TENANT_ID, RECRUITER_ID, [
          'ingestion:write',
          'submittal:create',
          'submittal:approve',
          'requisition:read:all',
          // R7 BE-prereq: selection endpoints now scope-gated.
          // requisition:read:all is already present above and bypasses
          // the D4b visibility check on selection endpoints (provider
          // tests verify the API contract, not visibility scoping).
          'selection:read',
          'selection:write',
          'selection:outreach',
          // PC-4 — talent-record CRUD scopes (RolesGuard @RequireScopes on
          // libs/talent-record/src/lib/talent-record.controller.ts). Additive;
          // existing interactions check their own scopes, so extra scopes are
          // inert for them (non-regression = 61 green in CI).
          'talent:read',
          'talent:create',
          'talent:edit',
          // Talent 360 composed read (GET /v1/talent-360/:id) — the documents
          // section is gated on document:read; the other Talent-360 section
          // scopes (pipeline/task/activity/communication:read) are already
          // granted above. Additive; inert for prior interactions.
          'document:read',
          // D7 — Offer Lifecycle. offer:create gates create; offer:transition gates
          // PATCH; L4/P5 offer:read gates read (list/get) and offer:read:financial
          // unmasks the Talent-facing compensation snapshot. Additive; inert for
          // prior interactions.
          'offer:create',
          'offer:transition',
          'offer:read',
          'offer:read:financial',
          // TIP-E2E INC-3 — Manual Technical Screening routes (screening:read gates
          // the list/detail reads; screening:create gates opening a session).
          // Additive; inert for prior interactions.
          'screening:read',
          'screening:create',
          'screening:edit',
          'screening:confirm',
          // PC-5a — Gate-2a desk (company + contact + D4a) RolesGuard
          // @RequireScopes. company:read:all additionally short-circuits the
          // VisibilityInterceptor resolver to zero reads on the company/
          // contact CRUD reads (contracts pin shapes, not the visibility-
          // restricted path — Gate-5 Q4 ruling). company:assign gates the
          // per-company assignment routes; team:manage gates the team-client
          // ownership routes. Additive; inert for prior interactions.
          'company:read',
          'company:read:all',
          'company:search',
          'company:create',
          'company:edit',
          'company:delete',
          'company:assign',
          // WL-B2 (R6/R14) — the /v1/address-lookup proxy repointed off
          // company:create onto the dedicated address:lookup scope. The
          // ats-web recruiter token holds it (recruiter is in the grant
          // union), so the degraded-mode contract still authorizes (R16).
          'address:lookup',
          'contact:read',
          'contact:search',
          'contact:create',
          'contact:edit',
          // CONTACTS-1 — soft delete, restore and the ?deleted=true list.
          'contact:delete',
          'team:manage',
          // PC-5b — requisition spine RolesGuard @RequireScopes. read:all
          // (already present above) short-circuits visibility; requisition:read
          // satisfies the GET routes' scope check; edit gates PATCH (the in-
          // service status/comp gate resolves 'edit' for a non-comp field like
          // is_hot); profile:generate gates profile-confirm; assign gates the
          // assignment routes. No compensation:view:*/requisition:view:
          // financials scopes — the masked comp/financial keys stay stripped
          // (contracts pin the non-commercial shape).
          'requisition:read',
          'requisition:create',
          'requisition:edit',
          'requisition:profile:generate',
          'requisition:assign',
          // T8-P2 — requisition-import consumer POSTs /v1/requisition-imports.
          // requisition:import:write gates the run route; read gates the GET
          // batch/list routes. Additive; inert for prior interactions.
          'requisition:import:read',
          'requisition:import:write',
          // T8-CONNECTOR-A — connector connection management (Settings →
          // Integrations). Additive; inert for prior interactions.
          'integration:read',
          'integration:write',
          // COMM-B2 — Communications/Voice read skeleton (communication:read gates
          // the /v1/communications reads). Additive; inert for prior interactions.
          'communication:read',
          'communication:voice:call',
          'communication:disposition:write',
          'communication:notes:write',
          // COMM-C4 — gates the requisition-contact email draft (and send).
          'communication:email:send',
          // PC-5c — pipeline state machine + activity RolesGuard
          // @RequireScopes. pipeline:change-status gates the transition
          // endpoint (the state machine); pipeline:remove omitted (DELETE is
          // EXCLUDE-R2). Visibility (resolveVisibleRequisitionIds /
          // resolveVisiblePipelineIds) short-circuits to zero reads under the
          // company:read:all / requisition:read:all bits already present.
          'pipeline:read',
          'pipeline:add',
          'pipeline:change-status',
          // TI-1D-D — the dedicated Requisition-context resume-selection mutation
          // scope gates PUT /v1/pipelines/{id}/resume-edition (@RequireScopes).
          'pipeline:resume:set',
          'activity:read',
          'activity:create',
          // Calendar/Interview (Slices A–D) — the interview read + command scopes the
          // ats-web FE now consumes. client-selection:read gates the calendar + detail
          // reads; interview:schedule/transition gate the writes; communication:meeting:create
          // gates the Teams meeting create that the create→associate flow reuses.
          'client-selection:read',
          'client-selection:interview:schedule',
          'client-selection:interview:transition',
          'communication:meeting:create',
          // M365-SCHED-1 A1 — Outlook scheduling read + mutation scopes the ats-web
          // FE consumes for the calendar-meeting endpoints.
          'communication:meeting:read',
          'communication:meeting:edit',
          'communication:meeting:cancel',
          // PC-5d — task + attachment RolesGuard @RequireScopes. task:write
          // gates create/patch/delete; attachment:create gates upload;
          // attachment:delete omitted (DELETE is EXCLUDE-R2). Task/attachment
          // visibility short-circuits (task) or is owner-scoped (attachment).
          'task:read',
          'task:write',
          'attachment:read',
          'attachment:create',
          // PC-4b — sourcing (talent:source) + advisory-resolution
          // (identity:resolve) RolesGuard scopes. talent:read (detail) already
          // present above. Sourcing/advisory are @RequireCapability('core')
          // (entitlement seeded above).
          'talent:source',
          'identity:resolve',
          // PC-7b — settings surface (@RequireCapability('core') seeded; these
          // 6 route scopes gate tenant settings/profile/roles/audit/domain/sites).
          'tenant:admin:settings',
          'tenant:admin:profile',
          'tenant:admin:user-manage',
          'audit:read',
          'tenant:admin:domain',
          'tenant:admin:sites',
          // PC-7c — identity-admin (tenant-users directory/assignable reads +
          // management edges). tenant:admin:user-manage + team:manage already
          // present above.
          'tenant:user:read:directory',
          'tenant:user:read:assignable',
          'org:manage',
          // PC-7d — reporting + export + import reads. @RequireCapability('ats')
          // ('ats' entitlement already seeded); /me needs 'core' + no scope;
          // POST /v1/invitations/accept is PUBLIC (no guard, no cookie).
          'dashboard:read',
          'report:read',
          'export:read',
          'import:read',
          // TR-15 B1 — the decision-log route is now scope-gated
          // (consent:decision-log:read). Recruiter is a valid holder (seed), so
          // the existing decision-log happy-path interaction stays green under
          // the new gate. Additive; inert for prior interactions. COUPLING FLAG.
          'consent:decision-log:read',
          // E1-d — placement read scope so the ats-web placement.consumer
          // interactions pass RolesGuard on GET /v1/placements*. requisition:
          // read:all (above) short-circuits the visibility resolver to see-all.
          // Additive; inert for prior interactions.
          'placement:read',
          // Track 6 / T6-B2 — the DEDICATED financial scopes for the commercial
          // version-series read and the governed post-start revision write, so the
          // ats-web commercial-revision interactions pass RolesGuard. Additive; inert
          // for prior interactions (they hit neither commercials route).
          'assignment:commercials:read',
          'assignment:commercials:write',
          // Lane 7 / L7-G — the commercial-approval AUTHORITY scope so the ats-web
          // commercial-proposal DECISION interactions (margin_approve/client_approve/
          // apply/reject + the SoD/policy refusals) pass RolesGuard. Additive; inert for
          // prior interactions (they hit no decision route).
          'assignment:commercials:approve',
          // Track 7 / T7-P5 — the permanent-placement guarantee scopes so the ats-web
          // permanent-placement.consumer interactions pass RolesGuard on GET permanent /
          // satisfy (transition) / falloff / remedy-complete / guarantee-terms create/list/
          // effective/revise. Additive; inert for prior interactions.
          'placement:permanent:read',
          'placement:permanent:transition',
          'placement:permanent:terms:write',
          'placement:remedy:resolve',
          // Track 7 / T7-PX — the conversion route requires the EXACT conjunction
          // assignment:end AND placement:permanent:transition; assignment:end is added here so
          // the ats-web convert-to-permanent interactions pass RolesGuard. Additive; inert for
          // prior interactions.
          'assignment:end',
          // AUTHZ-D5 field-mask — the AssignmentCommercialView carries the SAME field
          // names (pay_rate_amount / bill_rate_amount / margin_percent / markup_percent)
          // the global CompensationFieldMaskInterceptor masks. A commercials actor that
          // sees ALL figures is the see-all tier (tenant_admin / tenant_owner), which
          // holds the full compensation:view:* set — so the pact fixture carries it to
          // model that full-visibility commercials actor. (An account_manager sees pay
          // masked by design; the HTTP integration spec covers that dimension.)
          'compensation:view:pay',
          'compensation:view:bill',
          'compensation:view:revenue',
          'compensation:view:spread:amount',
          'compensation:view:spread:percent',
          'compensation:view:margin:percent',
        ]),
      })
        .setProtectedHeader({ alg: ALG })
        .setIssuedAt()
        .setIssuer(ISSUER)
        .setAudience(AUDIENCE)
        .setExpirationTime('1h')
        .sign(privateKey);

      // M3 PR-8 §4.7 — portal-consumer JWT (rejects on the recruiter-only
      // match-list endpoint with 403). M3 PR-9 §4.8 updates sub from
      // RECRUITER_ID to PORTAL_TALENT_ID: the portal session embodies the
      // talent (per directive Ruling 5), and PR-9's portal endpoints
      // derive talent_id from authContext.sub. The PR-8 match-list 403
      // test is unaffected (the controller rejects at consumer_type
      // before the sub value is consulted).
      // PR-A1a-2 §3 — portalJwt now carries portal:profile:read +
      // portal:consent:read so the RolesGuard at the newly-guarded
      // GET /v1/portal/profile and GET /v1/portal/consent routes passes
      // for the portal-thin 200 happy-path pact interactions. The
      // recruiter→portal and ingestion→portal 403 interactions use
      // accessJwt/ingestionJwt (which lack the portal scopes); RolesGuard
      // rejects with 403 INSUFFICIENT_PERMISSIONS — same contract surface
      // as the pre-A1a-2 consumer_type-check rejection.
      portalJwt = await new SignJWT({
        sub: PORTAL_TALENT_ID,
        consumer_type: 'portal',
        actor_kind: 'user',
        tenant_id: TENANT_ID,
        authz_version: pactAuthzResolver.grant(TENANT_ID, PORTAL_TALENT_ID, [
          'portal:profile:read',
          'portal:consent:read',
          // Portal P2 P2a — the candidate-actor consent write scope (grant/revoke).
          'portal:consent:write',
          // Portal P3a — verification view + dispute rights.
          'portal:verification:read',
          'portal:dispute:read',
          'portal:dispute:write',
        ]),
      })
        .setProtectedHeader({ alg: ALG })
        .setIssuedAt()
        .setIssuer(ISSUER)
        .setAudience(AUDIENCE)
        .setExpirationTime('1h')
        .sign(privateKey);

      // M3 PR-9 §4.8 — ingestion-typed JWT for the portal-thin 403 test
      // (an ingestion consumer hitting /v1/portal/consent — controller's
      // consumer_type check rejects with 403). Sub doesn't matter (the
      // rejection happens before sub is consulted), so RECRUITER_ID is
      // reused as an arbitrary user UUID.
      ingestionJwt = await new SignJWT({
        sub: RECRUITER_ID,
        consumer_type: 'ingestion',
        actor_kind: 'service_account',
        tenant_id: TENANT_ID,
        authz_version: pactAuthzResolver.grant(TENANT_ID, RECRUITER_ID, ['ingestion:write']),
      })
        .setProtectedHeader({ alg: ALG })
        .setIssuedAt()
        .setIssuer(ISSUER)
        .setAudience(AUDIENCE)
        .setExpirationTime('1h')
        .sign(privateKey);

      // TR-15 B1 — a valid recruiter-tenant session that holds an unrelated
      // scope but NOT consent:decision-log:read. JwtAuthGuard accepts it;
      // RolesGuard on the newly-gated decision-log route rejects with 403
      // INSUFFICIENT_PERMISSIONS — the general-authenticated-principal refusal.
      insufficientJwt = await new SignJWT({
        sub: RECRUITER_ID,
        consumer_type: 'recruiter',
        actor_kind: 'user',
        tenant_id: TENANT_ID,
        authz_version: pactAuthzResolver.grant(TENANT_ID, RECRUITER_ID, ['talent:read']),
      })
        .setProtectedHeader({ alg: ALG })
        .setIssuedAt()
        .setIssuer(ISSUER)
        .setAudience(AUDIENCE)
        .setExpirationTime('1h')
        .sign(privateKey);

      // T9-B4 — a valid recruiter session holding report:read (+ requisition:read
      // for visibility resolution) but NOT assignment:commercials:read. JwtAuthGuard
      // accepts it; RolesGuard on GET /v1/reports/margin rejects 403 because the
      // compound gate requires the commercial scope (§12/§15). ATS-entitled tenant.
      reportOnlyJwt = await new SignJWT({
        sub: RECRUITER_ID,
        consumer_type: 'recruiter',
        actor_kind: 'user',
        tenant_id: TENANT_ID,
        authz_version: pactAuthzResolver.grant(TENANT_ID, RECRUITER_ID, [
          'report:read',
          'requisition:read',
        ]),
      })
        .setProtectedHeader({ alg: ALG })
        .setIssuedAt()
        .setIssuer(ISSUER)
        .setAudience(AUDIENCE)
        .setExpirationTime('1h')
        .sign(privateKey);

      // SKILL-TAX-1F-B2 — the platform-tier governance session. consumer_type=platform
      // + tenant_id = the platform sentinel (never a real tenant) + platform:skill:*
      // scopes. Satisfies JwtAuthGuard + RolesGuard + the per-route
      // consumer_type==='platform' assertion on the SkillGovernanceController.
      platformJwt = await new SignJWT({
        sub: PLATFORM_ADMIN_ID,
        consumer_type: 'platform',
        actor_kind: 'user',
        tenant_id: PLATFORM_TENANT_SENTINEL_ID,
        authz_version: pactAuthzResolver.grant(PLATFORM_TENANT_SENTINEL_ID, PLATFORM_ADMIN_ID, [
          'platform:skill:read',
          'platform:skill:manage',
          // ATI-SEP-1 A2 A-c (P1) — the platform-owned MatchingPolicy interactions.
          'platform:matching_policy:read',
          'platform:matching_policy:write',
        ]),
      })
        .setProtectedHeader({ alg: ALG })
        .setIssuedAt()
        .setIssuer(ISSUER)
        .setAudience(AUDIENCE)
        .setExpirationTime('1h')
        .sign(privateKey);

      // M5 PR-6 §4.14 — mock DraftProvider + DeliveryProvider canned
      // results. The outreach-send happy-path interaction asserts
      // model_used + token counts + delivery_channel + delivery_id —
      // these fixtures must match the consumer pact body shape.
      // PC-6 — the draft-provider fake now branches (cycle-law-2: outreach
      // stays byte-identical). intake/profile system_messages carry
      // 'golden_profile' / 'nice_to_have_skills'; both completion parsers are
      // JSON-tolerant, so ONE merged JSON satisfies parseIntakeCompletion
      // (fields/jd_text/required_skills/nice_to_have_skills) AND
      // parseProfileCompletion (jd_text/golden_profile). Anything else (the
      // selection outreach draft) falls through to the original prose.
      const PACT_DRAFT_JSON = JSON.stringify({
        fields: {},
        jd_text: 'Senior Engineer — pact draft.',
        required_skills: [{ name: 'TypeScript' }],
        nice_to_have_skills: [{ name: 'GraphQL' }],
        golden_profile: {
          jd_text: 'Senior Engineer — pact draft.',
          required_skills: [{ name: 'TypeScript' }],
          preferred_skills: [{ name: 'GraphQL' }],
          critical_skills: [],
          experience: { industries: [] },
          constraints: {},
        },
      });
      const mockDraftProvider = {
        generate: async (input?: { system_message?: string }): Promise<{
          completion: string;
          model_used: string;
          input_tokens: number;
          output_tokens: number;
          provider_request_id: string;
        }> => {
          const sys = input?.system_message ?? '';
          const isStructuredDraft =
            sys.includes('golden_profile') || sys.includes('nice_to_have_skills');
          return {
            completion: isStructuredDraft
              ? PACT_DRAFT_JSON
              : 'Mocked outreach draft for pact verification.',
            model_used: 'claude-sonnet-mock',
            input_tokens: 10,
            output_tokens: 20,
            provider_request_id: 'pact-mock-provider-request-id',
          };
        },
      };
      // PC-6 — resume backends (deterministic; controllers map these to the
      // wire shape). Overriding ResumeParserService wholesale bypasses its
      // internal ObjectStorageService.createPresignedGet + real fetch.
      const mockObjectStorage = {
        createResumePresignedPut: async () => ({
          storage_key: 'resumes/pact-seed.pdf',
          presigned_url: 'https://mock-storage.local/put/pact-seed',
          expires_at: '2026-05-25T00:05:00.000Z',
        }),
        // Durable Async Talent Intake — complete-upload verifies the object +
        // clears the orphan-pending tag. External infra (already overridden here).
        headObject: async () => ({ byte_length: 1234, content_type: 'application/pdf' }),
        markResumeCommitted: async () => undefined,
        // DOC-4C (R1 seam C) — the source-PDF read the RevisionSourceService performs
        // (via AramoS3DocumentStorageAdapter.getArtifact → objectStorage.getObjectBytes)
        // for the sign-service source pull. Object storage is external infra (already
        // overridden here); returning fixed bytes exercises the HTTP seam without a
        // real bucket — no production/boundary change.
        getObjectBytes: async (): Promise<Buffer> => Buffer.from('%PDF-1.4 pact source bytes', 'utf8'),
        // DOC-TEMPLATE-LIB-1 T-5 — the frozen-revision write of the Sign template render
        // (RenderService → AramoS3DocumentStorageAdapter.putArtifact). External infra.
        putObjectBytes: async (input: { storage_key: string; body: Buffer }): Promise<{ storage_ref: string; sha256: string }> => ({
          storage_ref: input.storage_key,
          sha256: require('node:crypto').createHash('sha256').update(input.body).digest('hex') as string,
        }),
      };
      // PC-6 / TI-1F P0.2 — deterministic file→TEXT extraction is still valid and
      // used by the resume-editions POST (content_hash) + the governed draft
      // orchestrator. Resume FACT extraction is governed-LLM-only now, so the
      // retired heuristic parseFromStorageKey is no longer wired/stubbed.
      const mockResumeParser = {
        extractTextFromStorageKey: async () => 'Grace Hopper resume — pact-seed text.',
        // Resume Revision Lifecycle §4 — the add-edition path now resolves the
        // extracted text AND the artifact byte SHA-256 in a single fetch; the
        // confirmed-create path computes the byte hash alone. Deterministic seed.
        extractTextAndSha256FromStorageKey: async () => ({
          text: 'Grace Hopper resume — pact-seed text.',
          artifact_sha256:
            'f1e2d3c4b5a69788776655443322110000112233445566778899aabbccddeeff',
        }),
        computeArtifactSha256FromStorageKey: async () => ({
          artifact_sha256:
            'f1e2d3c4b5a69788776655443322110000112233445566778899aabbccddeeff',
        }),
      };
      const mockDeliveryProvider = {
        deliver: async (): Promise<{
          delivered: true;
          delivered_at: Date;
          delivery_id: string;
          delivery_channel: 'email';
        }> => ({
          delivered: true,
          delivered_at: new Date('2026-05-25T10:01:00.000Z'),
          delivery_id: '00000000-0000-7000-8000-ffff0d000001',
          delivery_channel: 'email',
        }),
      };
      // PC-7c — tenant-user lifecycle backends (deterministic; controllers +
      // DB stay live-verified). Cognito adminCreateUser returns a fixed sub;
      // disable/enable/delete are void. audit-gate pins the gated-ON shapes
      // (isFinancialsAuditEnabled → true). MAILER_PORT (string token) send
      // returns a fixed message_id.
      const mockTenantCognito = {
        adminCreateUser: async () => ({
          cognito_sub: '00000000-0000-7000-8000-c09000000001',
        }),
        adminDeleteUser: async () => undefined,
        adminDisableUser: async () => undefined,
        adminEnableUser: async () => undefined,
      };
      const mockAuditFinancialsGate = {
        isFinancialsAuditEnabled: async () => true,
      };
      const mockMailer = {
        send: async () => ({ message_id: 'pact-mock-message-id' }),
      };

      // Recruiting-Journey §5/§27 (email→CONTACT) — the fakes that stand in for the
      // network/credential layers of the recruiter email send. ATSW_MS_CONN_ID (describe
      // scope) is the connection id resolved by provider_key; its SM secret id
      // (aramo/<env>/connector/<tenant>/<conn>) is the ONLY id the secrets override below
      // returns a value for (everything else — e.g. TENANT-LLM — still throws not-found).
      const mockMicrosoftGraph = {
        // The service reads only `user_principal_name` off getMe.
        getMe: async () => ({
          ms_object_id: 'ms-oid-pact',
          ms_tenant_id: 'ms-tid-pact',
          user_principal_name: 'recruiter@contoso.example',
          display_name: 'Pact Recruiter',
        }),
        sendMail: async () => undefined,
        createOnlineMeeting: async () => {
          throw new Error('createOnlineMeeting not used by the email pact');
        },
      };
      // M365-SCHED-1 A1 — faked Graph CALENDAR port so the real scheduling service
      // (durable op → persist → audit; reschedule/cancel CAS) runs end-to-end without
      // touching Microsoft. Deterministic event id + join URL.
      const mockMicrosoftCalendar = {
        createCalendarEvent: async () => ({
          provider_event_id: 'evt-pact-0001',
          join_url: 'https://teams.microsoft.example/l/meetup-join/pact',
          web_link: 'https://outlook.office.example/calendar/item/pact',
          start_date_time: '2026-11-03T15:00:00',
          end_date_time: '2026-11-03T15:30:00',
        }),
        updateCalendarEvent: async () => ({
          provider_event_id: 'evt-pact-0001',
          start_date_time: '2026-11-04T16:00:00',
          end_date_time: '2026-11-04T16:30:00',
        }),
        cancelCalendarEvent: async () => undefined,
        getCalendarEvent: async () => null,
      };
      // Calendar-invitation consent gate (string token): allow — the pact exercises
      // the permitted scheduling path; denial behaviour is proven in the apps/ats-service suite.
      const mockCalendarInviteConsentGate = {
        assertInvitationAllowed: async () => undefined,
      };
      // Fake the bound-recruiter token resolution so no OAuth refresh / token-store /
      // provider-identity binding fixture is needed. The returned access_token is inert
      // (the Graph port is faked); the shape mirrors UsableToken.
      const mockDelegatedAuthorization = {
        getUsableAccessToken: async () => ({
          access_token: 'inert-pact-access-token',
          provider_identity_id: '00000000-0000-7000-8000-9de000000001',
          ms_object_id: 'ms-oid-pact',
        }),
      };
      // Email consent gate (EMAIL_CONSENT_GATE string token): allow — the pact exercises
      // the permitted send; consent-denial behaviour is proven in the apps/ats-service suite.
      const mockEmailConsentGate = {
        assertEmailContactAllowed: async () => undefined,
      };

      module = await Test.createTestingModule({
        imports: [AppModule],
      })
        .overrideProvider(PACT_DRAFT_PROVIDER_TOKEN)
        .useValue(mockDraftProvider)
        .overrideProvider(PACT_DELIVERY_PROVIDER_TOKEN)
        .useValue(mockDeliveryProvider)
        // PC-6 — resume mock-infra (backends only).
        .overrideProvider(ObjectStorageService)
        .useValue(mockObjectStorage)
        .overrideProvider(ResumeParserService)
        .useValue(mockResumeParser)
        // PC-7c — tenant-user lifecycle backends (Symbol + string tokens).
        .overrideProvider(TENANT_COGNITO_PORT)
        .useValue(mockTenantCognito)
        .overrideProvider(AUDIT_FINANCIALS_GATE)
        .useValue(mockAuditFinancialsGate)
        .overrideProvider('MAILER_PORT')
        .useValue(mockMailer)
        // T8-CONNECTOR-A — the write-only credential set must not hit AWS SM.
        .overrideProvider(SECRETS_MANAGER_WRITER)
        .useValue({ putSecretValue: async () => undefined })
        // TENANT-LLM-1 — the has-key status read (GET .../anthropic/status) calls
        // the reader port; in the credential-less verify env the real AWS adapter
        // would attempt the IMDS credential chain (timeout risk). Fake it to a
        // deterministic not-found — behaviour-identical to today's env (no reader
        // override existed and every connector interaction still passes), so the
        // has-key status resolves write-only to configured:false. NO secret value
        // is ever surfaced; the consumer contract type-matches `configured`.
        .overrideProvider(SECRETS_MANAGER_PORT)
        .useValue({
          // Recruiting-Journey §5 — the Microsoft email send resolves a client secret for
          // its connection id (aramo/<env>/connector/<tenant>/<MS_CONN_ID>). Return an inert
          // value for THAT id only so MicrosoftConfigResolver.resolveConfig returns instead
          // of throwing; every other id (e.g. TENANT-LLM's aramo/<env>/tenant-llm/...) still
          // throws not-found, preserving the configured:false status-read behaviour above.
          getSecretValue: async (id: string) => {
            if (
              typeof id === 'string' &&
              id.includes('/connector/') &&
              id.endsWith(ATSW_MS_CONN_ID)
            ) {
              return 'inert-pact-client-secret';
            }
            throw new Error('ResourceNotFoundException');
          },
        })
        // Recruiting-Journey §5/§27 (email→CONTACT) — fake the network Graph client + the
        // bound-recruiter token resolution + the consent gate so the REAL send/evidence/
        // convergence path runs without touching Microsoft or the token store.
        .overrideProvider(MICROSOFT_GRAPH_PORT)
        .useValue(mockMicrosoftGraph)
        .overrideProvider(MICROSOFT_CALENDAR_PORT)
        .useValue(mockMicrosoftCalendar)
        .overrideProvider(DelegatedAuthorizationService)
        .useValue(mockDelegatedAuthorization)
        .overrideProvider('EMAIL_CONSENT_GATE')
        .useValue(mockEmailConsentGate)
        .overrideProvider('CALENDAR_INVITE_CONSENT_GATE')
        .useValue(mockCalendarInviteConsentGate)
        // HF-AUTH-1 — bind the version-keyed configurable resolver (MODE A) so the
        // guard hydrates AuthContext.scopes from the per-token grants above; the
        // provider verifies contract shape, not RBAC derivation.
        .overrideProvider(EFFECTIVE_AUTHORIZATION_RESOLVER)
        .useValue(pactAuthzResolver)
        // ATI-SEP-1 — the ATS-side TI integration config (string DI token). Points
        // at the stub; `configured` is a live getter so a provider state can turn
        // Talent Intelligence NOT_CONFIGURED. Background syncs stay off (0).
        .overrideProvider('INTELLIGENCE_INTEGRATION_CONFIG')
        .useValue({
          get serviceUrl(): string | null {
            return tiConfigured.value ? tiStubUrl : null;
          },
          clientId: TI_STUB_CLIENT_ID,
          clientSecret: TI_STUB_CLIENT_SECRET,
          get configured(): boolean {
            return tiConfigured.value;
          },
          timeoutMs: 5000,
          verificationEnabled: false,
          entitlementSyncIntervalMs: 0,
          inboundSyncIntervalMs: 0,
        })
        .compile();

      app = module.createNestApplication();
      // Mirror apps/ats-service/src/main.ts: cookieParser() before ValidationPipe
      // so JwtAuthGuard sees request.cookies and class-validator runs at
      // the controller boundary with the same whitelist + transform
      // settings as production.
      app.use(cookieParser());
      // E-Sign OC v2 (B8) — mirror apps/ats-service/src/main.ts's route-scoped RAW body for
      // the E-Sign lifecycle webhook so the provider reads the EXACT signed bytes
      // (production parses this one route as a raw Buffer, not JSON). Registered
      // BEFORE app.init() so it precedes Nest's default json parser; scoped to the
      // one path, so no other pact interaction's body parsing changes.
      const expressForEsignRaw = require('express') as typeof import('express');
      app.use('/v1/integrations/sign/events', expressForEsignRaw.raw({ type: () => true }));
      // ATI-SEP-1 T8 — mirror main.ts's route-scoped RAW body for the TI webhook
      // (the HMAC covers the exact bytes).
      app.use('/v1/integrations/intelligence/events', expressForEsignRaw.raw({ type: () => true }));
      app.useGlobalPipes(
        new ValidationPipe({
          whitelist: true,
          forbidNonWhitelisted: true,
          transform: true,
        }),
      );
      await app.init();

      // (Removed) the extractResumeDraft spy — it existed only for the retired
      // synchronous draft-from-resume contract. Résumé-first creation is now the
      // durable async Talent Intake flow; extraction runs in the worker (not any
      // verified HTTP path), so no provider interaction invokes the governed
      // extractor synchronously.

      const server = await app.listen(0);
      const address = server.address() as AddressInfo;
      port = address.port;
    }, 180_000);

    afterAll(async () => {
      await app?.close();
      await tiStub.stop();
      await container?.stop();
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }, 60_000);

    // State handlers for the live consumer pacts (ingestion, portal-thin,
    // prohibited-source-type, ats-web). The retired thin-consumer dead
    // handlers were removed in the backlog-item-2 prune (see file header);
    // the retired tenant-console-consumer's exclusive handlers were removed
    // in the console retirement (its two shared given-states survive below,
    // driven by ats-web).
    // Each handler:
    //   1. Begins by truncating every table the pacts touch (resetAllRows),
    //      ensuring no prior interaction's rows leak forward.
    //   2. Seeds the rows the state name describes.
    //
    // Ordering note: the named-given strings below are the EXACT given()
    // arguments from the consumer tests. The PR-15 vocabulary rule
    // (§8.1-B token-free state-handler strings) is satisfied because none
    // of these strings are introduced by this harness — they ship with the
    // consumer pacts (no token-free re-authoring needed beyond what the
    // consumer tests already produced).
    // Track 6 / T6-B2 — seed a STARTED placement + its FORWARD/ACTIVE
    // ContractAssignment + the given non-/cancelled commercial versions. Fixture
    // UUIDs mirror pact/consumers/ats-web/src/placement.consumer.test.ts.
    const B2_PID = '00000000-0000-7000-8000-9ace00000001';
    const B2_AID = '00000000-0000-7000-8000-ca0000000001';
    const B2_REQ = '00000000-0000-7000-8000-4e9000000001';
    const B2_SUB = '00000000-0000-7000-8000-50b000000001';
    const B2_TAL = '00000000-0000-7000-8000-7a1e00000001';
    const B2_REC = '00000000-0000-7000-8000-4ec000000001';
    const B2_COMPANY = '00000000-0000-7000-8000-c0a000000001';
    async function seedActiveCommercialAssignment(
      c: Client,
      versions: Array<{ id: string; effective_from: string; effective_to: string | null; cancelled_at?: string | null }>,
    ): Promise<void> {
      await resetAllRows(c);
      await c.query(
        `INSERT INTO placement."PlacementProcess"
           (id, tenant_id, submittal_id, requisition_id, talent_record_id, state, offered_at, created_at)
         VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,'STARTED','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`,
        [B2_PID, TENANT_ID, B2_SUB, B2_REQ, B2_TAL],
      );
      await c.query(
        `INSERT INTO placement."ContractAssignment"
           (id, tenant_id, placement_process_id, submittal_id, requisition_id, talent_record_id, started_at, provenance, lifecycle_state, company_id)
         VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,'2026-01-01T00:00:00Z','FORWARD','ACTIVE',$7::uuid)`,
        [B2_AID, TENANT_ID, B2_PID, B2_SUB, B2_REQ, B2_TAL, B2_COMPANY],
      );
      for (const v of versions) {
        await c.query(
          `INSERT INTO placement."AssignmentRateVersion"
             (id, tenant_id, contract_assignment_id, requisition_id, talent_record_id, pay_rate_amount, bill_rate_amount, currency, rate_period, effective_from, effective_to, recorded_by, cancelled_at, change_reason)
           VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,80.00,120.00,'USD','HOURLY',$6::timestamptz,$7::timestamptz,$8::uuid,$9::timestamptz,'seed')`,
          [v.id, TENANT_ID, B2_AID, B2_REQ, B2_TAL, v.effective_from, v.effective_to, B2_REC, v.cancelled_at ?? null],
        );
      }
    }

    // ===== Lane 7 / L7-G — commercial-proposal DECISION seed helpers =====
    // The provider JWT subject (auth.sub / actor_id at the decide route) is
    // RECRUITER_ID. These seeds set requested_by / review_decided_by RELATIVE to
    // RECRUITER_ID so the SoD + stage-separation refusals fire deterministically:
    //   requested_by === RECRUITER_ID           → SELF_APPROVAL (throws before policy)
    //   PENDING_CLIENT_APPROVAL + review_decided_by === RECRUITER_ID
    //                                            → STAGE_CONFLICT (throws before policy)
    //   requested_by !== RECRUITER_ID + policy published  → authorized decision
    //   requested_by !== RECRUITER_ID + NO policy published → POLICY_DENIED (fail-closed)
    // The proposal-state trigger fires only on UPDATE (keys on OLD.state), so a
    // direct INSERT may seed any state. Test-only setup — production authorization,
    // SoD, and ADR-0024 policy resolution run exactly as in production; no backdoor.
    const PACT_COMM_PROPOSAL_ID = '00000000-0000-7000-8000-c0b000000001';
    const PACT_COMM_OPEN_VERSION_ID = '00000000-0000-7000-8000-a1e000000001';
    // A proposer distinct from RECRUITER_ID (the acting approver) — so an
    // authorized decision is NOT a self-approval.
    const PACT_COMM_OTHER_PROPOSER = '00000000-0000-7000-8000-4ec000000099';
    const COMMERCIAL_APPROVAL_PACKAGE = 'commercial-approval-lifecycle';

    async function seedCommercialProposal(
      c: Client,
      o: {
        state: string;
        requested_by: string;
        review_decided_by?: string | null;
        client_approval_recorded_by?: string | null;
      },
    ): Promise<void> {
      // An active assignment with a single open (current) rate version 80/120.
      await seedActiveCommercialAssignment(c, [
        { id: PACT_COMM_OPEN_VERSION_ID, effective_from: '2026-01-01T00:00:00Z', effective_to: null },
      ]);
      await c.query(
        `INSERT INTO placement."CommercialRevisionProposal"
           (id, tenant_id, contract_assignment_id, placement_process_id, requisition_id, talent_record_id,
            state, reference_rate_version_id, proposed_pay_rate_amount, proposed_bill_rate_amount,
            proposed_currency, proposed_rate_period, reason, requested_by,
            review_decided_by, review_decided_at, client_approval_recorded_by, client_approved_at, created_at)
         VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,
                 $7::placement."CommercialProposalState",$8::uuid,90.00,150.00,
                 'USD','HOURLY','rate uplift',$9::uuid,
                 $10::uuid,$11::timestamptz,$12::uuid,$13::timestamptz,'2026-02-01T00:00:00Z')`,
        [
          PACT_COMM_PROPOSAL_ID, TENANT_ID, B2_AID, B2_PID, B2_REQ, B2_TAL,
          o.state, PACT_COMM_OPEN_VERSION_ID, o.requested_by,
          o.review_decided_by ?? null,
          o.review_decided_by ? '2026-02-15T00:00:00Z' : null,
          o.client_approval_recorded_by ?? null,
          o.client_approval_recorded_by ? '2026-02-20T00:00:00Z' : null,
        ],
      );
    }

    // Publish (idempotently) an ALLOW commercial-approval policy package for the
    // pact tenant, so an authorized decision passes the ADR-0024 fail-closed gate.
    async function ensureCommercialApprovalPolicy(): Promise<void> {
      const policyPrisma = new PolicyStorePrismaService(dbUrl);
      await policyPrisma.$connect();
      try {
        const policyStore = new PolicyStore(policyPrisma);
        const active = await policyStore.getActiveVersion(TENANT_ID, COMMERCIAL_APPROVAL_PACKAGE);
        if (active === null) {
          await policyStore.publish({
            tenant_id: TENANT_ID,
            published_by: '00000000-0000-0000-0000-000000000000',
            definition: {
              name: COMMERCIAL_APPROVAL_PACKAGE,
              version: '1.0.0',
              registry: {
                resources: ['COMMERCIAL_REVISION_PROPOSAL'],
                actions: ['MARGIN_APPROVE', 'CLIENT_APPROVE', 'APPLY', 'REJECT'],
              },
              default_disposition: { decision: 'ALLOW', reason_code: 'PACT_COMMERCIAL_ALLOW' },
              rules: [],
            },
          });
        }
      } finally {
        await policyPrisma.onModuleDestroy();
      }
    }

    // Remove any published commercial-approval package for the pact tenant, so the
    // ADR-0024 gate resolves fail-closed (POLICY_DENIED) regardless of interaction
    // order. policy_store is a schema in the same DB, reachable via withClient.
    async function clearCommercialApprovalPolicy(c: Client): Promise<void> {
      await c.query(
        `DELETE FROM policy_store."StoredPolicyVersion" WHERE tenant_id = $1::uuid AND package_name = $2`,
        [TENANT_ID, COMMERCIAL_APPROVAL_PACKAGE],
      );
    }

    // ===== Track 7 / T7-P5 permanent-placement seed helpers + fixtures =====
    // The fixture UUIDs are byte-identical to those in
    // pact/consumers/ats-web/src/permanent-placement.consumer.test.ts (the shared
    // contract fixtures). Dates: today at authoring is 2026-08-15 — the "elapsed"
    // window ends 2026-04-01 (satisfy allowed); the "active" window ends 2027-01-01+
    // (satisfy premature → STATE_INVALID). All seeds run after resetAllRows (which
    // now TRUNCATEs the four PermanentPlacement* tables), so each interaction is
    // deterministic and self-contained.
    const T7_PLACEMENT_ID = '00000000-0000-7000-8000-7e1200000001';
    const T7_PERMANENT_ID = '00000000-0000-7000-8000-7e1200000002';
    const T7_REMEDY_ID = '00000000-0000-7000-8000-7e1200000003';
    const T7_REPLACEMENT_PID = '00000000-0000-7000-8000-7e1200000004';
    const T7_SUB = '00000000-0000-7000-8000-50b000000001';
    const T7_REQ = '00000000-0000-7000-8000-4e9000000001';
    const T7_TAL = '00000000-0000-7000-8000-7a1e00000001';
    const T7_REC = '00000000-0000-7000-8000-4ec000000001';
    const T7_TERM_CURRENT_ID = '00000000-0000-7000-8000-7e1200000011';
    const T7_TERM_HIST_ID = '00000000-0000-7000-8000-7e1200000012';

    // Seed a PlacementProcess parent (STARTED / PERMANENT) + its immutable
    // PermanentPlacement activation snapshot. `kind` NULL / 'CONTRACT' with no
    // snapshot models a legacy/contract placement (GET permanent → { permanent: null }).
    async function seedPermanentAggregate(
      c: Client,
      o: {
        placementId?: string;
        permanentId?: string;
        lifecycleState: string;
        startDate: string;
        durationDays: number;
        endDate: string;
        remedyPolicy: string;
        exposureAmount?: string;
        exposureCurrency?: string;
        createdAt?: string;
        falloffDate?: string | null;
        falloffReason?: string | null;
      },
    ): Promise<void> {
      const pid = o.placementId ?? T7_PLACEMENT_ID;
      const createdAt = o.createdAt ?? '2026-02-01T00:00:00Z';
      await c.query(
        `INSERT INTO placement."PlacementProcess"
           (id, tenant_id, submittal_id, requisition_id, talent_record_id, state, placement_kind, offered_at, created_at)
         VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,'STARTED','PERMANENT'::placement."PlacementKind",'2026-01-01T00:00:00Z',$6::timestamptz)`,
        [pid, TENANT_ID, T7_SUB, T7_REQ, T7_TAL, createdAt],
      );
      const falloffSet = o.falloffDate != null;
      await c.query(
        `INSERT INTO placement."PermanentPlacement"
           (id, tenant_id, placement_process_id, submittal_id, requisition_id, talent_record_id,
            lifecycle_state, guarantee_start_date, guarantee_duration_days, guarantee_end_date,
            remedy_policy, guarantee_exposure_amount, guarantee_exposure_currency, terms_source,
            recorded_by, created_at, falloff_effective_date, falloff_reason, falloff_recorded_by, falloff_recorded_at)
         VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,
                 $7::placement."PermanentPlacementState",$8::date,$9,$10::date,
                 $11::placement."RemedyPolicy",$12,$13,'MANUAL',
                 $14::uuid,$15::timestamptz,$16::date,$17,$18::uuid,$19::timestamptz)`,
        [
          o.permanentId ?? T7_PERMANENT_ID, TENANT_ID, pid, T7_SUB, T7_REQ, T7_TAL,
          o.lifecycleState, o.startDate, o.durationDays, o.endDate,
          o.remedyPolicy, o.exposureAmount ?? '10000.00', o.exposureCurrency ?? 'USD',
          T7_REC, createdAt,
          falloffSet ? o.falloffDate : null, falloffSet ? o.falloffReason : null,
          falloffSet ? T7_REC : null, falloffSet ? createdAt : null,
        ],
      );
    }

    // Seed a PermanentPlacementRemedy obligation row. REPLACEMENT ⇒ amount/currency NULL;
    // REFUND/PRORATED_CREDIT ⇒ both set. A completed remedy carries the coherent completion
    // field set (monetary → completion_reference; replacement → replacement id).
    async function seedPermanentRemedyRow(
      c: Client,
      o: {
        remedyType: string;
        calculatedAmount?: string | null;
        currency?: string | null;
        remainingDays?: number | null;
        falloffDate: string;
        dueAt: string;
        completedAt?: string | null;
        completionReference?: string | null;
        replacementPid?: string | null;
      },
    ): Promise<void> {
      const completed = o.completedAt != null;
      await c.query(
        `INSERT INTO placement."PermanentPlacementRemedy"
           (id, tenant_id, permanent_placement_id, requisition_id, talent_record_id, remedy_type,
            calculated_amount, currency, exposure_amount_snapshot, duration_days_snapshot, remaining_days,
            falloff_effective_date, created_by, due_at, completed_at, completed_by, completion_reference, replacement_placement_process_id)
         VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::placement."RemedyPolicy",
                 $7,$8,'10000.00',90,$9,$10::date,$11::uuid,$12::timestamptz,$13::timestamptz,$14::uuid,$15,$16::uuid)`,
        [
          T7_REMEDY_ID, TENANT_ID, T7_PERMANENT_ID, T7_REQ, T7_TAL, o.remedyType,
          o.calculatedAmount ?? null, o.currency ?? null, o.remainingDays ?? null,
          o.falloffDate, T7_REC, o.dueAt,
          o.completedAt ?? null, completed ? T7_REC : null,
          o.completionReference ?? null, o.replacementPid ?? null,
        ],
      );
    }

    // Seed a reusable requisition-level guarantee-term version (distinct from the
    // per-placement snapshot). An open current version has effective_to = null.
    async function seedGuaranteeTermVersionRow(
      c: Client,
      o: { id: string; effectiveFrom: string; effectiveTo?: string | null; recordedAt?: string },
    ): Promise<void> {
      await c.query(
        `INSERT INTO placement."PermanentPlacementGuaranteeTermVersion"
           (id, tenant_id, requisition_id, effective_from, effective_to, guarantee_duration_days,
            remedy_policy, guarantee_exposure_amount, currency, source_type, source_reference, source_version,
            recorded_by, recorded_at, supersedes_version_id, correlation_id)
         VALUES ($1::uuid,$2::uuid,$3::uuid,$4::date,$5::date,90,
                 'REPLACEMENT'::placement."RemedyPolicy",'10000.00','USD','MANUAL',NULL,NULL,
                 $6::uuid,$7::timestamptz,NULL,NULL)`,
        [o.id, TENANT_ID, T7_REQ, o.effectiveFrom, o.effectiveTo ?? null, T7_REC, o.recordedAt ?? '2026-01-01T00:00:00Z'],
      );
    }

    // ===== Track 7 / T7-PX Contract-to-Permanent conversion seed helper + fixtures =====
    // Fixture UUIDs are byte-identical to pact/consumers/ats-web/src/contract-conversion.consumer.test.ts.
    const PX_SRC_ID = '00000000-0000-7000-8000-c01200000001';
    const PX_SRC_NO_ASSIGN = '00000000-0000-7000-8000-c01200000002';
    const PX_SRC_NO_TERMS = '00000000-0000-7000-8000-c01200000003';
    const PX_SRC_CONVERTED = '00000000-0000-7000-8000-c01200000004';

    // Seed a STARTED CONTRACT placement with an ACTIVE ContractAssignment + initial ARV, and
    // (optionally) an effective guarantee-term version for the requisition — i.e. a convertible
    // source. Uses the shared T7 submittal/requisition/talent/recorder fixtures.
    async function seedConvertibleContract(
      c: Client,
      o: { placementId: string; assignmentId: string; rateVersionId: string; termId?: string },
    ): Promise<void> {
      await c.query(
        `INSERT INTO placement."PlacementProcess"
           (id, tenant_id, submittal_id, requisition_id, talent_record_id, state, placement_kind, offered_at, created_at)
         VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,'STARTED','CONTRACT'::placement."PlacementKind",'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`,
        [o.placementId, TENANT_ID, T7_SUB, T7_REQ, T7_TAL],
      );
      await c.query(
        `INSERT INTO placement."ContractAssignment"
           (id, tenant_id, placement_process_id, submittal_id, requisition_id, talent_record_id, started_at, provenance, lifecycle_state, company_id)
         VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,'2026-01-01T00:00:00Z','FORWARD','ACTIVE',$7::uuid)`,
        [o.assignmentId, TENANT_ID, o.placementId, T7_SUB, T7_REQ, T7_TAL, T7_REC],
      );
      await c.query(
        `INSERT INTO placement."AssignmentRateVersion"
           (id, tenant_id, contract_assignment_id, requisition_id, talent_record_id, pay_rate_amount, bill_rate_amount, currency, rate_period, effective_from, effective_to, recorded_by, cancelled_at, change_reason)
         VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,80.00,120.00,'USD','HOURLY','2026-01-01T00:00:00Z',NULL,$6::uuid,NULL,'seed')`,
        [o.rateVersionId, TENANT_ID, o.assignmentId, T7_REQ, T7_TAL, T7_REC],
      );
      if (o.termId !== undefined) {
        await seedGuaranteeTermVersionRow(c, { id: o.termId, effectiveFrom: '2026-01-01', effectiveTo: null });
      }
    }

    const stateHandlers: Record<string, () => Promise<void>> = {
      // ===== Calendar/Interview (Slices A–D) interview command/read pacts =====
      // A scheduled interview (+ its process, requisition, talent) so the calendar read,
      // detail read, transition, meeting-association, and participant-update interactions
      // resolve. Reset per interaction so a mutating call never leaks into the next.
      'an ats-web recruiter and a scheduled interview exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebInterview(c, { withInterview: true });
        });
      },
      // A non-terminal process with NO interview at round 1, so the schedule command
      // creates round 1 (201) rather than tripping INTERVIEW_ROUND_EXISTS.
      'an ats-web recruiter and a schedulable client-selection process exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebInterview(c, { withInterview: false });
        });
      },
      // Talent 360 composed read — the MINIMAL authoritative graph that
      // exercises the response contract: a TalentRecord (header + always-present
      // profile/relationship compose) + granted contacting-consent (so
      // contactability = contactable). No pipelines / documents / communications
      // are seeded, so every scope-gated section composes AUTHORIZED-EMPTY
      // ([] / 0) rather than null — pinning the null-vs-empty contract from the
      // authorized side. Composes existing seedAtsWeb* helpers (no second
      // mini-platform).
      'an ats-web recruiter and a Talent 360 record with no downstream activity exist':
        async () => {
          await withClient(async (c) => {
            await resetEducationRows(c);
            await seedAtsWebTalentRecord(c, {
              id: PACT_TALENT_ID,
              firstName: 'Divya',
              lastName: 'Vasudevan',
            });
            await seedAtsWebContactingConsent(c);
          });
        },
      // TIP-E2E INC-3 — Manual Technical Screening: a live TalentRecord with ONE
      // DRAFT session holding ONE recruiter-observed finding (fixed ids, so the
      // detail read resolves). The create-session interaction reuses the record.
      'an ats-web recruiter and a Talent with a draft technical screening exist':
        async () => {
          await withClient(async (c) => {
            await seedAtsWebTalentRecord(c, {
              id: PACT_TALENT_ID,
              firstName: 'Divya',
              lastName: 'Vasudevan',
            });
            await c.query(
              `INSERT INTO technical_screening."ScreeningSession" (id, tenant_id, talent_record_id, state, version, created_by_actor_id)
               VALUES ($1::uuid,$2::uuid,$3::uuid,'DRAFT',2,$4::uuid) ON CONFLICT (id) DO NOTHING`,
              [PACT_SCREENING_SESSION_ID, TENANT_ID, PACT_TALENT_ID, RECRUITER_ID],
            );
            await c.query(
              `INSERT INTO technical_screening."ScreeningFinding" (id, tenant_id, session_id, skill_raw, basis, observation_raw)
               VALUES ($1::uuid,$2::uuid,$3::uuid,'Kubernetes','RECRUITER_OBSERVED','Explained pod disruption budgets.') ON CONFLICT (id) DO NOTHING`,
              [PACT_SCREENING_FINDING_ID, TENANT_ID, PACT_SCREENING_SESSION_ID],
            );
          });
        },
      // ===== DOC-4C seam C — sign-service → apps/ats-service source-document pull =====
      // Seed a frozen Document + revision + SOURCE_UPLOAD artifact so
      // RevisionSourceService.getSourceBase64 resolves (object storage is the mock
      // above, returning fixed bytes). Fixed ids + ON CONFLICT ⇒ idempotent.
      'a frozen document revision with a source artifact exists': async () => {
        await withClient(async (c) => {
          const TENANT = '11111111-1111-7111-8111-111111111111';
          const DOC_ID = 'd0c4c000-0000-7000-8000-000000000010';
          const REV_ID = 'd0c4c000-0000-7000-8000-000000000001';
          const ART_ID = 'd0c4c000-0000-7000-8000-000000000020';
          const ACTOR = 'd0c4c000-0000-7000-8000-0000000000ac';
          const TYPE_ID = '01900000-0000-7000-8000-0000000002d6'; // DOC-1b-seeded 'other'
          const NOW = '2026-05-25T00:00:00.000Z';
          await c.query(
            `INSERT INTO documents."Document" ("id","tenant_id","document_type_id","title","status","execution_mode","source_kind","created_by","created_at")
             VALUES ($1::uuid,$2::uuid,$3::uuid,'Offer Letter','EXECUTED','NO_SIGNATURE','UPLOADED',$4::uuid,$5::timestamptz) ON CONFLICT ("id") DO NOTHING`,
            [DOC_ID, TENANT, TYPE_ID, ACTOR, NOW],
          );
          await c.query(
            `INSERT INTO documents."DocumentRevision" ("id","tenant_id","document_id","revision_number","mime_type","byte_size","content_sha256","status","created_by","created_at","frozen_at")
             VALUES ($1::uuid,$2::uuid,$3::uuid,1,'application/pdf',26,'unknown','FROZEN',$4::uuid,$5::timestamptz,$5::timestamptz) ON CONFLICT ("id") DO NOTHING`,
            [REV_ID, TENANT, DOC_ID, ACTOR, NOW],
          );
          await c.query(
            `INSERT INTO documents."DocumentArtifact" ("id","tenant_id","revision_id","document_id","artifact_role","storage_provider","storage_locator","mime_type","byte_size","sha256","immutability_state","retention_class","created_at","created_by")
             VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,'SOURCE_UPLOAD','aramo-s3','pact/doc4c-source.pdf','application/pdf',26,'unknown','FROZEN','CONTRACT_RECORD',$5::timestamptz,$6::uuid) ON CONFLICT ("id") DO NOTHING`,
            [ART_ID, TENANT, REV_ID, DOC_ID, NOW, ACTOR],
          );
        });
      },
      // A revision id with no source artifact ⇒ getSourceBase64 → null → 404. No seed.
      'a document revision without a source artifact exists': async () => undefined,
      // ===== DOC-TEMPLATE-LIB-1 T-5 — sign-service → apps/ats-service template library =====
      // Seed the SYSTEM Right to Represent DocumentType (the DOC-5 seed is not registered
      // here) and an Aramo (PLATFORM) RTR default with one ACTIVE rtr-generated-v1 version
      // (the RTR-TEMPLATE-1 default content: only {{talent.full_name}}). The tenant has no
      // selection, so it resolves to this default. Fixed ids + ON CONFLICT ⇒ idempotent;
      // documents."IdempotencyKey" rows of the tenant are cleared so the render key is new.
      'an Aramo default template is resolvable for the tenant': async () => {
        await withClient(async (c) => {
          const TPL = 'd0c4c000-0000-7000-8000-0000000000d1';
          const VER = 'd0c4c000-0000-7000-8000-0000000000d2';
          const RTR_TYPE = 'd0c50005-0000-7000-8000-000000000001';
          const ACTOR = 'd0c4c000-0000-7000-8000-0000000000ac';
          await c.query(
            // TEMPLATE-PRODUCT-1 §5.1/§5.4 — Sign renders only configured EDITABLE types tagged
            // `sign`: the type carries its §4.1 backfill (EDITABLE, {ats,sign}, Recruiting), which
            // the TP-3 migration applies only to a row that exists when it runs.
            `INSERT INTO documents."DocumentType" ("id","tenant_id","key","name","description","scope","execution_mode_default","retention_class","system_defined","active","type_class","template_kind","products","category")
             VALUES ($1::uuid,NULL,'RIGHT_TO_REPRESENT','Right to Represent','Talent authorization (pact seed).','SYSTEM','SINGLE_SIGNATURE','CONTRACT_RECORD',true,true,'TEMPLATE','EDITABLE',ARRAY['ats','sign'],'Recruiting')
             ON CONFLICT ("id") DO UPDATE SET "type_class" = 'TEMPLATE', "template_kind" = 'EDITABLE', "products" = ARRAY['ats','sign'], "active" = true`,
            [RTR_TYPE],
          );
          await c.query(`DELETE FROM documents."IdempotencyKey" WHERE "tenant_id" = $1::uuid`, [TENANT_ID]);
          await c.query(
            `INSERT INTO documents."DocumentTemplate" ("id","tenant_id","owner_scope","document_type_id","client_id","name","description","template_kind","status","current_version_id","products","created_by","updated_at")
             VALUES ($1::uuid,NULL,'PLATFORM',$2::uuid,NULL,'Standard Right to Represent','Aramo default (pact seed).','GENERATED','ACTIVE',NULL,ARRAY['ats','sign'],$3::uuid,now())
             ON CONFLICT ("id") DO NOTHING`,
            [TPL, RTR_TYPE, ACTOR],
          );
          await c.query(
            `INSERT INTO documents."TemplateVersion" ("id","tenant_id","template_id","version_number","status","render_schema_version","field_schema","created_by","activated_at")
             VALUES ($1::uuid,NULL,$2::uuid,1,'ACTIVE','rtr-generated-v1',
               '{"render_schema_version":"rtr-generated-v1","title":"Right to Represent","blocks":[{"type":"HEADING","text":"Right to Represent"},{"type":"TEXT","text":"This authorizes representation of {{talent.full_name}} to the associated client for the associated requisition."}]}'::jsonb,
               $3::uuid,now())
             ON CONFLICT ("id") DO NOTHING`,
            [VER, TPL, ACTOR],
          );
          await c.query(`UPDATE documents."DocumentTemplate" SET "current_version_id" = $2::uuid WHERE "id" = $1::uuid AND "current_version_id" IS NULL`, [TPL, VER]);
          // ORG-UX-1 (LOCKED §5.3, T-A) — gallery-first: a tenant resolves an Aramo default ONLY
          // through a grandfathered (legacy_platform) selection, exactly as the 20261022130000
          // migration writes one for a tenant that relied on the default. Without it the state
          // would mean "must adopt first" (409 TEMPLATE_SELECTION_REQUIRED).
          await c.query(
            `INSERT INTO documents."TenantTemplateSelection" ("id","tenant_id","document_type_id","client_id","template_id","selected_by","updated_at","legacy_platform")
             VALUES (gen_random_uuid(),$1::uuid,$2::uuid,NULL,$3::uuid,$4::uuid,now(),true)
             ON CONFLICT ("tenant_id","document_type_id","client_id") DO UPDATE SET "template_id" = EXCLUDED."template_id", "legacy_platform" = true`,
            [TENANT_ID, RTR_TYPE, TPL, ACTOR],
          );
        });
      },
      // TEMPLATE-PRODUCT-1 TP-6 (§7.4) — a published Aramo fixed form tagged `sign` under its OWN
      // tenant: a FIXED_FORM type, a PLATFORM default whose ACTIVE version carries the official
      // PDF (a PlatformTemplateAsset, recorded while the version was DRAFT, as the trigger
      // requires) and one SIGNATURE field for the `employee` role. The mocked object storage
      // returns '%PDF-1.4 pact source bytes' for every read, so the asset records that digest;
      // with no prefilled field the frozen revision is those bytes. A fixed form is visible to
      // every entitled tenant, so the state hides it from the tenants of the two states above
      // (TenantTemplateVisibility) — their lists stay exactly as contracted.
      'an Aramo fixed form tagged sign is visible to the tenant': async () => {
        await withClient(async (c) => {
          const FORM_TENANT = '11111111-1111-7111-8111-1111111111f6';
          const TYPE = 'd0c4c000-0000-7000-8000-0000000000f0';
          const TPL = 'd0c4c000-0000-7000-8000-0000000000f1';
          const VER = 'd0c4c000-0000-7000-8000-0000000000f2';
          const ASSET = 'd0c4c000-0000-7000-8000-0000000000f3';
          const ACTOR = 'd0c4c000-0000-7000-8000-0000000000ac';
          const SHA = (require('node:crypto') as typeof import('node:crypto')).createHash('sha256').update(Buffer.from('%PDF-1.4 pact source bytes', 'utf8')).digest('hex');
          await c.query(`ALTER TABLE identity."Tenant" ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'PROVISIONED'`);
          await c.query(
            `INSERT INTO identity."Tenant" (id, name, status, is_active, updated_at) VALUES ($1::uuid, 'pact-tp6-fixed-form', 'ACTIVE', true, now()) ON CONFLICT (id) DO NOTHING`,
            [FORM_TENANT],
          );
          await c.query(
            `INSERT INTO documents."DocumentType" ("id","tenant_id","key","name","description","scope","execution_mode_default","retention_class","system_defined","active","type_class","template_kind","products","category")
             VALUES ($1::uuid,NULL,'PACT_FIXED_FORM','Pact fixed form','Fixed legal form (pact seed).','SYSTEM','SINGLE_SIGNATURE','CONTRACT_RECORD',false,true,'TEMPLATE','FIXED_FORM',ARRAY['sign'],'Employment')
             ON CONFLICT ("id") DO NOTHING`,
            [TYPE],
          );
          await c.query(`DELETE FROM documents."IdempotencyKey" WHERE "tenant_id" = $1::uuid`, [FORM_TENANT]);
          const exists = await c.query(`SELECT 1 FROM documents."DocumentTemplate" WHERE "id" = $1::uuid`, [TPL]);
          if (exists.rowCount === 0) {
            await c.query(
              `INSERT INTO documents."DocumentTemplate" ("id","tenant_id","owner_scope","document_type_id","client_id","name","description","template_kind","status","current_version_id","products","created_by","updated_at")
               VALUES ($1::uuid,NULL,'PLATFORM',$2::uuid,NULL,'Employment eligibility form',NULL,'UPLOADED_PDF','DRAFT',NULL,ARRAY['sign'],$3::uuid,now())`,
              [TPL, TYPE, ACTOR],
            );
            await c.query(
              `INSERT INTO documents."TemplateVersion" ("id","tenant_id","template_id","version_number","status","render_schema_version","field_schema","created_by")
               VALUES ($1::uuid,NULL,$2::uuid,1,'DRAFT','fixed-form-pdf-v1',$3::jsonb,$4::uuid)`,
              [
                VER,
                TPL,
                JSON.stringify({
                  render_schema_version: 'fixed-form-pdf-v1',
                  title: 'Employment eligibility form',
                  pdf: { asset_id: ASSET, sha256: SHA, byte_size: 26, page_count: 1, pages: [{ width: 612, height: 792 }] },
                  signing: { roles: [{ role_key: 'employee', label: 'Employee', kind: 'SIGNER', order: 1 }], routing_mode: 'PARALLEL' },
                }),
                ACTOR,
              ],
            );
            await c.query(
              `INSERT INTO documents."PlatformTemplateAsset" ("id","template_version_id","storage_key","mime","sha256","byte_size","page_count","created_by")
               VALUES ($1::uuid,$2::uuid,$3,'application/pdf',$4,26,1,$5::uuid)`,
              [ASSET, VER, `documents/platform/template-assets/${VER}/${SHA}.pdf`, SHA, ACTOR],
            );
            await c.query(
              `INSERT INTO documents."TemplateFieldDefinition" ("id","template_version_id","field_key","field_type","binding_key","required","page_number","x","y","width","height","signer_role","ordinal")
               VALUES (gen_random_uuid(),$1::uuid,'employee_signature','SIGNATURE',NULL,true,0,72,72,160,32,'employee',0)`,
              [VER],
            );
            await c.query(`UPDATE documents."TemplateVersion" SET "status" = 'ACTIVE', "activated_at" = now() WHERE "id" = $1::uuid`, [VER]);
            await c.query(`UPDATE documents."DocumentTemplate" SET "status" = 'ACTIVE', "current_version_id" = $2::uuid WHERE "id" = $1::uuid`, [TPL, VER]);
          }
          for (const other of [TENANT_ID, '11111111-1111-7111-8111-1111111111a6']) {
            await c.query(
              `INSERT INTO documents."TenantTemplateVisibility" ("tenant_id","template_id","hidden","updated_by","updated_at") VALUES ($1::uuid,$2::uuid,true,$3::uuid,now())
               ON CONFLICT ("tenant_id","template_id") DO UPDATE SET "hidden" = true`,
              [other, TPL, ACTOR],
            );
          }
        });
      },
      // Amendment M-A6 §3 — a TENANT rtr-html-v1 template with signing roles (2 SIGNER + 1 CC)
      // under its OWN tenant (so the lists of the default-template state never include it).
      // No selection: it is usable but not the automatic per-type choice (resolution AVAILABLE).
      'a tenant template with signing roles is usable for the tenant': async () => {
        await withClient(async (c) => {
          const ROLES_TENANT = '11111111-1111-7111-8111-1111111111a6';
          const TPL = 'd0c4c000-0000-7000-8000-0000000000a1';
          const VER = 'd0c4c000-0000-7000-8000-0000000000a2';
          const RTR_TYPE = 'd0c50005-0000-7000-8000-000000000001';
          const ACTOR = 'd0c4c000-0000-7000-8000-0000000000ac';
          await c.query(`ALTER TABLE identity."Tenant" ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'PROVISIONED'`);
          await c.query(
            `INSERT INTO identity."Tenant" (id, name, status, is_active, updated_at) VALUES ($1::uuid, 'pact-m-a6-roles', 'ACTIVE', true, now()) ON CONFLICT (id) DO NOTHING`,
            [ROLES_TENANT],
          );
          await c.query(
            // TEMPLATE-PRODUCT-1 §5.1/§5.4 — Sign renders only configured EDITABLE types tagged
            // `sign`: the type carries its §4.1 backfill (EDITABLE, {ats,sign}, Recruiting), which
            // the TP-3 migration applies only to a row that exists when it runs.
            `INSERT INTO documents."DocumentType" ("id","tenant_id","key","name","description","scope","execution_mode_default","retention_class","system_defined","active","type_class","template_kind","products","category")
             VALUES ($1::uuid,NULL,'RIGHT_TO_REPRESENT','Right to Represent','Talent authorization (pact seed).','SYSTEM','SINGLE_SIGNATURE','CONTRACT_RECORD',true,true,'TEMPLATE','EDITABLE',ARRAY['ats','sign'],'Recruiting')
             ON CONFLICT ("id") DO UPDATE SET "type_class" = 'TEMPLATE', "template_kind" = 'EDITABLE', "products" = ARRAY['ats','sign'], "active" = true`,
            [RTR_TYPE],
          );
          await c.query(`DELETE FROM documents."IdempotencyKey" WHERE "tenant_id" = $1::uuid`, [ROLES_TENANT]);
          await c.query(
            // TEMPLATE-PRODUCT-1 §6.1/§6.3 — a tenant template carries its type's tags (server-
            // written); Sign lists only templates tagged `sign`.
            `INSERT INTO documents."DocumentTemplate" ("id","tenant_id","owner_scope","document_type_id","client_id","name","description","template_kind","status","current_version_id","products","created_by","updated_at")
             VALUES ($1::uuid,$2::uuid,'TENANT',$3::uuid,NULL,'Mutual Agreement','Two-party agreement (pact seed).','GENERATED','ACTIVE',NULL,ARRAY['ats','sign'],$4::uuid,now())
             ON CONFLICT ("id") DO UPDATE SET "products" = ARRAY['ats','sign']`,
            [TPL, ROLES_TENANT, RTR_TYPE, ACTOR],
          );
          await c.query(
            `INSERT INTO documents."TemplateVersion" ("id","tenant_id","template_id","version_number","status","render_schema_version","field_schema","created_by","activated_at")
             VALUES ($1::uuid,$2::uuid,$3::uuid,1,'ACTIVE','rtr-html-v1',$4::jsonb,$5::uuid,now())
             ON CONFLICT ("id") DO NOTHING`,
            [
              VER,
              ROLES_TENANT,
              TPL,
              JSON.stringify({
                render_schema_version: 'rtr-html-v1',
                title: 'Mutual Agreement',
                html: '<p>Agreement for <span data-field="requisition.title"></span>.</p>',
                logo: null,
                signing: {
                  roles: [
                    { role_key: 'client', label: 'Client', kind: 'SIGNER', order: 1 },
                    { role_key: 'agency', label: 'Agency', kind: 'SIGNER', order: 2 },
                    { role_key: 'hr_copy', label: 'HR copy', kind: 'CC', order: 3 },
                  ],
                  routing_mode: 'SEQUENTIAL',
                },
              }),
              ACTOR,
            ],
          );
          await c.query(`UPDATE documents."DocumentTemplate" SET "current_version_id" = $2::uuid WHERE "id" = $1::uuid AND "current_version_id" IS NULL`, [TPL, VER]);
        });
      },
      // ===== TEMPLATE-FIELDS-1 F-19 — an editable template with fields placed in its text =====
      // A tenant template (tagged `sign` only: F-17) whose ACTIVE rtr-html-v3 version carries two
      // inline markers and their TemplateFieldDefinition rows (NULL geometry: positions are computed
      // per render, F-10). "Use" returns the rows with this render's positions + inline_fields. Its
      // own tenant, so it never shows in the other lists. Rows are written while the version is a
      // DRAFT (the M-A6 §3.4 immutability trigger), then it is activated.
      'a tenant template with fields in its text is usable for the tenant': async () => {
        await withClient(async (c) => {
          const FIELDS_TENANT = '11111111-1111-7111-8111-1111111111c3';
          const TPL = 'd0c4c000-0000-7000-8000-0000000000c1';
          const VER = 'd0c4c000-0000-7000-8000-0000000000c2';
          const RTR_TYPE = 'd0c50005-0000-7000-8000-000000000001';
          const ACTOR = 'd0c4c000-0000-7000-8000-0000000000ac';
          await c.query(`ALTER TABLE identity."Tenant" ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'PROVISIONED'`);
          await c.query(
            `INSERT INTO identity."Tenant" (id, name, status, is_active, updated_at) VALUES ($1::uuid, 'pact-template-fields-1', 'ACTIVE', true, now()) ON CONFLICT (id) DO NOTHING`,
            [FIELDS_TENANT],
          );
          await c.query(
            `INSERT INTO documents."DocumentType" ("id","tenant_id","key","name","description","scope","execution_mode_default","retention_class","system_defined","active","type_class","template_kind","products","category")
             VALUES ($1::uuid,NULL,'RIGHT_TO_REPRESENT','Right to Represent','Talent authorization (pact seed).','SYSTEM','SINGLE_SIGNATURE','CONTRACT_RECORD',true,true,'TEMPLATE','EDITABLE',ARRAY['ats','sign'],'Recruiting')
             ON CONFLICT ("id") DO UPDATE SET "type_class" = 'TEMPLATE', "template_kind" = 'EDITABLE', "products" = ARRAY['ats','sign'], "active" = true`,
            [RTR_TYPE],
          );
          await c.query(`DELETE FROM documents."IdempotencyKey" WHERE "tenant_id" = $1::uuid`, [FIELDS_TENANT]);
          const exists = await c.query(`SELECT 1 FROM documents."DocumentTemplate" WHERE "id" = $1::uuid`, [TPL]);
          if (exists.rowCount === 0) {
            await c.query(
              `INSERT INTO documents."DocumentTemplate" ("id","tenant_id","owner_scope","document_type_id","client_id","name","description","template_kind","status","current_version_id","products","created_by","updated_at")
               VALUES ($1::uuid,$2::uuid,'TENANT',$3::uuid,NULL,'Employee Handbook','Handbook acknowledgement (pact seed).','GENERATED','ACTIVE',NULL,ARRAY['sign'],$4::uuid,now())`,
              [TPL, FIELDS_TENANT, RTR_TYPE, ACTOR],
            );
            await c.query(
              `INSERT INTO documents."TemplateVersion" ("id","tenant_id","template_id","version_number","status","render_schema_version","field_schema","created_by")
               VALUES ($1::uuid,$2::uuid,$3::uuid,1,'DRAFT','rtr-html-v3',$4::jsonb,$5::uuid)`,
              [
                VER,
                FIELDS_TENANT,
                TPL,
                JSON.stringify({
                  render_schema_version: 'rtr-html-v3',
                  title: 'Employee Handbook',
                  html:
                    '<p>I have read the Employee Handbook. Initials: <span data-sign-field="employee_initials"></span></p>' +
                    '<p>Signed: <span data-sign-field="employee_signature"></span></p>',
                  logo: null,
                  signing: { roles: [{ role_key: 'employee', label: 'Employee', kind: 'SIGNER', order: 1 }], routing_mode: 'PARALLEL' },
                }),
                ACTOR,
              ],
            );
            for (const [key, type, ordinal] of [
              ['employee_initials', 'INITIALS', 0],
              ['employee_signature', 'SIGNATURE', 1],
            ] as const) {
              await c.query(
                `INSERT INTO documents."TemplateFieldDefinition" ("id","template_version_id","field_key","field_type","binding_key","required","page_number","x","y","width","height","signer_role","ordinal")
                 VALUES (gen_random_uuid(),$1::uuid,$2,$3,NULL,true,NULL,NULL,NULL,NULL,NULL,'employee',$4)`,
                [VER, key, type, ordinal],
              );
            }
            await c.query(`UPDATE documents."TemplateVersion" SET "status" = 'ACTIVE', "activated_at" = now() WHERE "id" = $1::uuid`, [VER]);
            await c.query(`UPDATE documents."DocumentTemplate" SET "current_version_id" = $2::uuid WHERE "id" = $1::uuid`, [TPL, VER]);
          }
        });
      },
      // ===== TEMPLATE-PRODUCT-1 §8.3 / §8.5 — sign-service → apps/ats-service Studio + "Use as it is" =====
      // The T-5 Aramo RTR default (tagged {ats,sign}) + a PERSONAL tenant whose owner holds
      // document_template:author + :manage through a live role grant (the Studio reads the
      // person's grants, never a token). The tenant's own templates are cleared first, so every
      // interaction starts with nothing adopted (Use as it is / adopt are 201, not 409).
      'a personal account may adopt and use Aramo templates tagged sign': async () => {
        await stateHandlers['an Aramo default template is resolvable for the tenant']!();
        await withClient(async (c) => {
          const PERSONAL = '11111111-1111-7111-8111-1111111111b7';
          const OWNER = 'd0c4c000-0000-7000-8000-0000000000b7';
          const ROLE = 'd0c4c000-0000-7000-8000-0000000000b8';
          await c.query(`ALTER TABLE identity."Tenant" ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'PROVISIONED'`);
          await c.query(
            `INSERT INTO identity."Tenant" (id, name, status, is_active, updated_at, kind) VALUES ($1::uuid, 'pact-tp7-personal', 'ACTIVE', true, now(), 'PERSONAL')
             ON CONFLICT (id) DO UPDATE SET kind = 'PERSONAL', status = 'ACTIVE'`,
            [PERSONAL],
          );
          // TEMPLATE-PRODUCT-1 §6.3 (TP-5) — the Studio drives the same library / adopt code as
          // Org Home, which offers only defaults whose products ∩ E ≠ ∅: a Sign account holds
          // `sign` (a sign session requires it).
          await c.query(
            `INSERT INTO entitlement."TenantEntitlement" (tenant_id, capability, granted_source)
             VALUES ($1::uuid, 'sign', 'PROVISIONING') ON CONFLICT DO NOTHING`,
            [PERSONAL],
          );
          await c.query(`UPDATE documents."DocumentTemplate" SET "products" = ARRAY['ats','sign'] WHERE "id" = 'd0c4c000-0000-7000-8000-0000000000d1'::uuid`);
          await c.query(
            `DELETE FROM documents."TemplateFieldDefinition" WHERE "template_version_id" IN (SELECT "id" FROM documents."TemplateVersion" WHERE "tenant_id" = $1::uuid)`,
            [PERSONAL],
          );
          await c.query(`DELETE FROM documents."TenantTemplateSelection" WHERE "tenant_id" = $1::uuid`, [PERSONAL]);
          await c.query(`UPDATE documents."DocumentTemplate" SET "current_version_id" = NULL WHERE "tenant_id" = $1::uuid`, [PERSONAL]);
          await c.query(`DELETE FROM documents."TemplateVersion" WHERE "tenant_id" = $1::uuid`, [PERSONAL]);
          await c.query(`DELETE FROM documents."DocumentTemplate" WHERE "tenant_id" = $1::uuid`, [PERSONAL]);
          await c.query(
            `INSERT INTO identity."User" (id, email, display_name, tenant_id, updated_at) VALUES ($1::uuid, 'pact-tp7-owner@example.test', 'Pat Pact', $2::uuid, now()) ON CONFLICT (id) DO NOTHING`,
            [OWNER, PERSONAL],
          );
          await c.query(
            `INSERT INTO identity."UserTenantMembership" (id, user_id, tenant_id, is_active, updated_at) VALUES (gen_random_uuid(), $1::uuid, $2::uuid, true, now()) ON CONFLICT (user_id) DO NOTHING`,
            [OWNER, PERSONAL],
          );
          await c.query(`INSERT INTO identity."Role" (id, key, description, is_active, updated_at) VALUES ($1::uuid, 'pact_tp7_personal_owner', 'TP-7 pact role', true, now()) ON CONFLICT (key) DO NOTHING`, [ROLE]);
          for (const key of ['document_template:read', 'document_template:author', 'document_template:manage']) {
            await c.query(`INSERT INTO identity."Scope" (id, key, description) VALUES (gen_random_uuid(), $1, 'TP-7 pact scope') ON CONFLICT (key) DO NOTHING`, [key]);
            await c.query(
              `INSERT INTO identity."RoleScope" (id, role_id, scope_id)
               SELECT gen_random_uuid(), r.id, s.id FROM identity."Role" r, identity."Scope" s WHERE r.key = 'pact_tp7_personal_owner' AND s.key = $1
               ON CONFLICT (role_id, scope_id) DO NOTHING`,
              [key],
            );
          }
          await c.query(
            `INSERT INTO identity."UserTenantMembershipRole" (id, membership_id, role_id)
             SELECT gen_random_uuid(), m.id, r.id FROM identity."UserTenantMembership" m, identity."Role" r WHERE m.user_id = $1::uuid AND r.key = 'pact_tp7_personal_owner'
             ON CONFLICT (membership_id, role_id) DO NOTHING`,
            [OWNER],
          );
        });
      },
      // ===== TEMPLATE-SYNC-1 (Directive v1.0 LOCKED) S-15 — the `master` object on the Studio =====
      // The Personal account of the state above + an ADOPTED copy of the T-5 Aramo default (d1). So
      // that a newer master version exists without moving the shared default's current version
      // (d2, v1 — other interactions pin it), the copy is based on an earlier RETIRED version
      // (version_number 0) of the same default, added here. Idempotent (fixed ids, ON CONFLICT).
      'a personal account has an adopted copy of an Aramo template with a newer version': async () => {
        await stateHandlers['a personal account may adopt and use Aramo templates tagged sign']!();
        await withClient(async (c) => {
          const PERSONAL = '11111111-1111-7111-8111-1111111111b7';
          const OWNER = 'd0c4c000-0000-7000-8000-0000000000b7';
          const DEFAULT = 'd0c4c000-0000-7000-8000-0000000000d1';
          const RTR_TYPE = 'd0c50005-0000-7000-8000-000000000001';
          const OLD_MASTER_VERSION = 'd0c4c000-0000-7000-8000-0000000000f0';
          const COPY = 'd0c4c000-0000-7000-8000-0000000000f1';
          const COPY_VERSION = 'd0c4c000-0000-7000-8000-0000000000f2';
          await c.query(
            `INSERT INTO documents."TemplateVersion" ("id","tenant_id","template_id","version_number","status","render_schema_version","field_schema","created_by","activated_at","retired_at")
             VALUES ($1::uuid,NULL,$2::uuid,0,'RETIRED','rtr-generated-v1',
               '{"render_schema_version":"rtr-generated-v1","title":"Right to Represent","blocks":[{"type":"TEXT","text":"An earlier version (pact seed)."}]}'::jsonb,
               $3::uuid,now(),now())
             ON CONFLICT ("id") DO NOTHING`,
            [OLD_MASTER_VERSION, DEFAULT, OWNER],
          );
          await c.query(
            `INSERT INTO documents."DocumentTemplate" ("id","tenant_id","owner_scope","document_type_id","client_id","name","description","template_kind","status","current_version_id","products","created_by","updated_at","adopted_from_template_id","adopted_from_version_id")
             VALUES ($1::uuid,$2::uuid,'TENANT',$3::uuid,NULL,'Standard Right to Represent',NULL,'GENERATED','ACTIVE',NULL,ARRAY['ats','sign'],$4::uuid,now(),$5::uuid,$6::uuid)`,
            [COPY, PERSONAL, RTR_TYPE, OWNER, DEFAULT, OLD_MASTER_VERSION],
          );
          await c.query(
            `INSERT INTO documents."TemplateVersion" ("id","tenant_id","template_id","version_number","status","render_schema_version","field_schema","created_by","activated_at","based_on_platform_version_id")
             VALUES ($1::uuid,$2::uuid,$3::uuid,1,'ACTIVE','rtr-html-v1',$4::jsonb,$5::uuid,now(),$6::uuid)`,
            [
              COPY_VERSION,
              PERSONAL,
              COPY,
              JSON.stringify({ render_schema_version: 'rtr-html-v1', title: 'Right to Represent', html: '<p>Our wording.</p>', logo: null }),
              OWNER,
              OLD_MASTER_VERSION,
            ],
          );
          await c.query(`UPDATE documents."DocumentTemplate" SET "current_version_id" = $2::uuid WHERE "id" = $1::uuid`, [COPY, COPY_VERSION]);
          // Sign Field-Test Batch 1 (Directive v1.0 LOCKED) F15-4 — the copy's open DRAFT (the version
          // the Personal Studio opens for its owner) with inline field rows, so the Studio fields read
          // returns labelled rows. A DRAFT keeps the rows deletable by the state above (the M-A6 trigger
          // freezes rows of a non-DRAFT version), and the `master` object reads the current version
          // first, so the TEMPLATE-SYNC-1 interaction is unchanged.
          const COPY_DRAFT = 'd0c4c000-0000-7000-8000-0000000000f4';
          await c.query(
            `INSERT INTO documents."TemplateVersion" ("id","tenant_id","template_id","version_number","status","render_schema_version","field_schema","created_by","based_on_platform_version_id")
             VALUES ($1::uuid,$2::uuid,$3::uuid,2,'DRAFT','rtr-html-v3',$4::jsonb,$5::uuid,$6::uuid)`,
            [
              COPY_DRAFT,
              PERSONAL,
              COPY,
              JSON.stringify({
                render_schema_version: 'rtr-html-v3',
                title: 'Right to Represent',
                html: '<p>Our wording.</p><p>Signed: <span data-sign-field="client_signature"></span> on <span data-sign-field="client_sign_date"></span></p>',
                logo: null,
                signing: { roles: [{ role_key: 'client', label: 'Client', kind: 'SIGNER', order: 1 }], routing_mode: 'PARALLEL' },
              }),
              OWNER,
              OLD_MASTER_VERSION,
            ],
          );
          for (const [key, type, label, ordinal] of [
            ['client_signature', 'SIGNATURE', 'Client signature', 0],
            ['client_sign_date', 'SIGN_DATE', 'Date signed', 1],
          ] as const) {
            await c.query(
              `INSERT INTO documents."TemplateFieldDefinition" ("id","template_version_id","field_key","field_type","binding_key","required","page_number","x","y","width","height","signer_role","ordinal","label")
               VALUES (gen_random_uuid(),$1::uuid,$2,$3,NULL,true,NULL,NULL,NULL,NULL,NULL,'client',$4,$5)`,
              [COPY_DRAFT, key, type, ordinal, label],
            );
          }
        });
      },
      // E-Sign OC v2 (B8) — generic lifecycle webhook. Self-contained/no-op: the
      // contracted interaction is a NON-completion event the receiver authenticates
      // and acknowledges WITHOUT any write-back (no seed needed). The full
      // completion→write-back path is proven by the OC-6 E2E, not here.
      'aramo-core can receive an E-Sign lifecycle webhook': async () => undefined,

      // ===== SKILL-TAX-1F-B2 platform skill-governance pacts =====
      // The canonical taxonomy is platform-global (no tenant scope). TRUNCATE the
      // skills_taxonomy tables (bypasses the SkillAuditEvent BEFORE-DELETE append-only
      // trigger, which a DELETE would trip) so each interaction starts from a known
      // empty registry.
      'a platform operator may govern the canonical skills taxonomy': async () => {
        await withClient(async (c) => {
          await c.query(
            'TRUNCATE TABLE skills_taxonomy."SkillAuditEvent", skills_taxonomy."SkillCorrectionTask", skills_taxonomy."SkillRelationship", skills_taxonomy."SkillVersion", skills_taxonomy."SkillAlias", skills_taxonomy."SkillGovernanceProposal", skills_taxonomy."Skill" CASCADE',
          );
        });
      },
      'the skill review queue has an unresolved surface with cross-domain occurrences': async () => {
        await withClient(async (c) => {
          await c.query('TRUNCATE TABLE talent_evidence."TalentSkillEvidence" CASCADE');
          await c.query('TRUNCATE TABLE requisition."RequisitionSkillRequirement" CASCADE');
          // One UNRESOLVED talent evidence row (tenant A) + one UNRESOLVED requisition
          // requirement row (tenant B), both normalizing to the same surface → the
          // service merges them: occurrence_count = 2, exact tenant_count = 2.
          await c.query(
            `INSERT INTO talent_evidence."TalentSkillEvidence"
               (id, talent_id, tenant_id, skill_id, surface_form, source, canonicalization_status, source_refs, created_at)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'Kubernetes', 'declared', 'UNRESOLVED', ARRAY[]::text[], now())`,
            [
              '01900000-0000-7000-8000-0000000ad001',
              '01900000-0000-7000-8000-0000000ad002',
              '11111111-1111-7111-8111-111111111111',
              '01900000-0000-7000-8000-0000000ad003',
            ],
          );
          await c.query(
            `INSERT INTO requisition."RequisitionSkillRequirement"
               (id, tenant_id, requisition_id, golden_profile_id, requirement_type, raw_surface_form, canonicalization_status, created_at, updated_at)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'required', 'kubernetes', 'UNRESOLVED', now(), now())`,
            [
              '01900000-0000-7000-8000-0000000ae001',
              '22222222-2222-7222-8222-222222222222',
              '01900000-0000-7000-8000-0000000ae002',
              '01900000-0000-7000-8000-0000000ae003',
            ],
          );
        });
      },
      'a PENDING alias proposal exists for a canonical skill': async () => {
        await withClient(async (c) => {
          await c.query(
            'TRUNCATE TABLE skills_taxonomy."SkillAuditEvent", skills_taxonomy."SkillCorrectionTask", skills_taxonomy."SkillRelationship", skills_taxonomy."SkillVersion", skills_taxonomy."SkillAlias", skills_taxonomy."SkillGovernanceProposal", skills_taxonomy."Skill" CASCADE',
          );
          await c.query(
            `INSERT INTO skills_taxonomy."Skill"
               (id, canonical_name, normalized_name, status, created_at, updated_at)
             VALUES ($1::uuid, 'Kubernetes', 'kubernetes', 'active', now(), now())`,
            [PLATFORM_SKILL_ID],
          );
          await c.query(
            `INSERT INTO skills_taxonomy."SkillGovernanceProposal"
               (id, proposal_type, source, status, payload, proposed_at)
             VALUES ($1::uuid, 'ALIAS', 'AI_RECOMMENDED', 'PENDING', $2::jsonb, now())`,
            [
              PLATFORM_PROPOSAL_ID,
              JSON.stringify({ skill_id: PLATFORM_SKILL_ID, alias: 'K8s', alias_type: 'ABBREVIATION' }),
            ],
          );
        });
      },
      // SKILL-TAX-1F-B3 — a canonical skill with one alias + one version + one active
      // relationship (to a second skill), for the four governance detail-read pacts.
      'a canonical skill with an alias, a version, and a relationship exists': async () => {
        await withClient(async (c) => {
          await c.query(
            'TRUNCATE TABLE skills_taxonomy."SkillAuditEvent", skills_taxonomy."SkillCorrectionTask", skills_taxonomy."SkillRelationship", skills_taxonomy."SkillVersion", skills_taxonomy."SkillAlias", skills_taxonomy."SkillGovernanceProposal", skills_taxonomy."Skill" CASCADE',
          );
          const targetSkillId = '01900000-0000-7000-8000-0000000ac021';
          await c.query(
            `INSERT INTO skills_taxonomy."Skill" (id, canonical_name, normalized_name, status, created_at, updated_at)
             VALUES ($1::uuid, 'Kubernetes', 'kubernetes', 'active', now(), now()),
                    ($2::uuid, 'Container Runtime', 'container runtime', 'active', now(), now())`,
            [PLATFORM_SKILL_ID, targetSkillId],
          );
          await c.query(
            `INSERT INTO skills_taxonomy."SkillAlias" (id, skill_id, alias, normalized_alias, alias_type, status, created_at, updated_at)
             VALUES ($1::uuid, $2::uuid, 'K8s', 'k8s', 'ABBREVIATION', 'active', now(), now())`,
            ['01900000-0000-7000-8000-0000000ab003', PLATFORM_SKILL_ID],
          );
          await c.query(
            `INSERT INTO skills_taxonomy."SkillVersion" (id, skill_id, version, normalized_version, status, created_at, updated_at)
             VALUES ($1::uuid, $2::uuid, '1.29', '1.29', 'active', now(), now())`,
            ['01900000-0000-7000-8000-0000000ac010', PLATFORM_SKILL_ID],
          );
          await c.query(
            `INSERT INTO skills_taxonomy."SkillRelationship" (id, source_skill_id, target_skill_id, relationship_type, directionality, status, source, created_at, updated_at)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'BUILT_ON', 'DIRECTED', 'active', 'ADMIN_CURATED', now(), now())`,
            ['01900000-0000-7000-8000-0000000ac020', PLATFORM_SKILL_ID, targetSkillId],
          );
        });
      },
      // ===== ATI-SEP-1 A2 A-c (P1) platform MatchingPolicy pacts =====
      // TRUNCATE (bypasses the append-only row triggers) then re-seed the migration's
      // ACTIVE version 1 so each interaction starts from the post-migration state.
      'the platform matching policy holds the seeded version 1': async () => {
        await withClient(async (c) => {
          await resetMatchingPolicy(c);
        });
      },
      'a DRAFT matching policy version 2 exists': async () => {
        await withClient(async (c) => {
          await resetMatchingPolicy(c);
          await c.query(
            `INSERT INTO skills_taxonomy."MatchingPolicyVersion"
               (id, version_number, status, evidence_thresholds, note, created_by, created_at)
             VALUES ($1::uuid, 2, 'DRAFT', $2::jsonb, 'raise architect', $3::uuid, now())`,
            [PLATFORM_MATCHING_POLICY_V2_ID, JSON.stringify(MATCHING_POLICY_V1_THRESHOLDS), PLATFORM_ADMIN_ID],
          );
        });
      },
      // ===== Track 7 / T7-P5 permanent-placement pacts (ats-web permanent-placement.consumer) =====
      // Deterministic T7 states for the ats-web permanent-placement + guarantee-terms +
      // guarantee-exposure interactions. Each seeds via the helpers above after resetAllRows.
      'an ats-web reader and a permanent placement exists': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedPermanentAggregate(c, {
            lifecycleState: 'GUARANTEE_ACTIVE',
            startDate: '2026-06-01', durationDays: 365, endDate: '2027-06-01',
            remedyPolicy: 'REPLACEMENT', createdAt: '2026-06-01T00:00:00Z',
          });
        });
      },
      'an ats-web reader and a contract placement without a permanent aggregate exists': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          // A CONTRACT/legacy placement: PlacementProcess only, no PermanentPlacement snapshot.
          await c.query(
            `INSERT INTO placement."PlacementProcess"
               (id, tenant_id, submittal_id, requisition_id, talent_record_id, state, placement_kind, offered_at, created_at)
             VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,'STARTED','CONTRACT'::placement."PlacementKind",'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`,
            [T7_PLACEMENT_ID, TENANT_ID, T7_SUB, T7_REQ, T7_TAL],
          );
        });
      },
      'an ats-web writer and a permanent placement whose guarantee window has elapsed exists': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedPermanentAggregate(c, {
            lifecycleState: 'GUARANTEE_ACTIVE',
            startDate: '2026-01-01', durationDays: 90, endDate: '2026-04-01',
            remedyPolicy: 'REPLACEMENT', createdAt: '2026-01-01T00:00:00Z',
          });
        });
      },
      'an ats-web writer and a permanent placement still within its guarantee window exists': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedPermanentAggregate(c, {
            lifecycleState: 'GUARANTEE_ACTIVE',
            startDate: '2026-06-01', durationDays: 365, endDate: '2027-06-01',
            remedyPolicy: 'REPLACEMENT', createdAt: '2026-06-01T00:00:00Z',
          });
        });
      },
      'an ats-web writer and an active permanent placement within its guarantee window exists': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          // Window [2026-01-01, 2027-01-01): a falloff date of 2026-06-01 is valid;
          // 2027-06-01 (>= end) is out-of-window (FALLOFF_WINDOW_INVALID).
          await seedPermanentAggregate(c, {
            lifecycleState: 'GUARANTEE_ACTIVE',
            startDate: '2026-01-01', durationDays: 365, endDate: '2027-01-01',
            remedyPolicy: 'REPLACEMENT', createdAt: '2026-01-01T00:00:00Z',
          });
        });
      },
      'an ats-web resolver and a permanent placement with an open replacement obligation exists': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedPermanentAggregate(c, {
            lifecycleState: 'REPLACEMENT_DUE',
            startDate: '2026-01-01', durationDays: 365, endDate: '2027-01-01',
            remedyPolicy: 'REPLACEMENT', createdAt: '2026-01-01T00:00:00Z',
            falloffDate: '2026-06-01', falloffReason: 'CLIENT_TERMINATED_PERFORMANCE',
          });
          await seedPermanentRemedyRow(c, {
            remedyType: 'REPLACEMENT', falloffDate: '2026-06-01', dueAt: '2026-09-01T00:00:00Z',
          });
          // A valid replacement candidate: same tenant + requisition, PERMANENT + STARTED, a
          // DIFFERENT placement (distinct submittal + talent) than the original.
          await c.query(
            `INSERT INTO placement."PlacementProcess"
               (id, tenant_id, submittal_id, requisition_id, talent_record_id, state, placement_kind, offered_at, created_at)
             VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,'STARTED','PERMANENT'::placement."PlacementKind",'2026-07-01T00:00:00Z','2026-07-01T00:00:00Z')`,
            [
              T7_REPLACEMENT_PID,
              TENANT_ID,
              '00000000-0000-7000-8000-50b000000002',
              T7_REQ,
              '00000000-0000-7000-8000-7a1e00000002',
            ],
          );
        });
      },
      'an ats-web resolver and a permanent placement with an open refund obligation exists': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedPermanentAggregate(c, {
            lifecycleState: 'REFUND_DUE',
            startDate: '2026-01-01', durationDays: 365, endDate: '2027-01-01',
            remedyPolicy: 'REFUND', createdAt: '2026-01-01T00:00:00Z',
            falloffDate: '2026-06-01', falloffReason: 'TALENT_RESIGNED',
          });
          await seedPermanentRemedyRow(c, {
            remedyType: 'REFUND', calculatedAmount: '5863.01', currency: 'USD',
            falloffDate: '2026-06-01', dueAt: '2026-09-01T00:00:00Z',
          });
        });
      },
      'an ats-web resolver and a permanent placement whose remedy is already completed exists': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedPermanentAggregate(c, {
            lifecycleState: 'REMEDY_COMPLETED',
            startDate: '2026-01-01', durationDays: 365, endDate: '2027-01-01',
            remedyPolicy: 'REFUND', createdAt: '2026-01-01T00:00:00Z',
            falloffDate: '2026-06-01', falloffReason: 'TALENT_RESIGNED',
          });
          await seedPermanentRemedyRow(c, {
            remedyType: 'REFUND', calculatedAmount: '5863.01', currency: 'USD',
            falloffDate: '2026-06-01', dueAt: '2026-09-01T00:00:00Z',
            completedAt: '2026-07-01T00:00:00Z', completionReference: 'CN-2026-0001',
          });
        });
      },
      'an ats-web reader and a requisition with a guarantee-terms history exists': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          // A closed historical version + an open current version (newest first on read).
          await seedGuaranteeTermVersionRow(c, {
            id: T7_TERM_HIST_ID, effectiveFrom: '2026-01-01', effectiveTo: '2026-06-01',
            recordedAt: '2026-01-01T00:00:00Z',
          });
          await seedGuaranteeTermVersionRow(c, {
            id: T7_TERM_CURRENT_ID, effectiveFrom: '2026-06-01', effectiveTo: null,
            recordedAt: '2026-06-01T00:00:00Z',
          });
        });
      },
      'an ats-web reader and a requisition with no guarantee terms exists': async () => {
        await withClient((c) => resetAllRows(c));
      },
      'an ats-web writer and a requisition with an open current guarantee-terms version exists': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedGuaranteeTermVersionRow(c, {
            id: T7_TERM_CURRENT_ID, effectiveFrom: '2026-06-01', effectiveTo: null,
            recordedAt: '2026-06-01T00:00:00Z',
          });
        });
      },
      'an ats-web recruiter and permanent-placement guarantee exposure data exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          // One GUARANTEE_ACTIVE placement whose activation instant (created_at) is in the
          // report window [2026-08-01, 2026-09-01). requisition:read:all → see-all.
          await seedPermanentAggregate(c, {
            lifecycleState: 'GUARANTEE_ACTIVE',
            startDate: '2026-08-05', durationDays: 365, endDate: '2027-08-05',
            remedyPolicy: 'REPLACEMENT', exposureAmount: '10000.00', exposureCurrency: 'USD',
            createdAt: '2026-08-10T00:00:00Z',
          });
        });
      },
      'an ats-web recruiter and no permanent-placement guarantee exposure data exist': async () => {
        await withClient((c) => resetAllRows(c));
      },

      // ===== Track 7 / T7-PX contract-to-permanent conversion pacts (ats-web contract-conversion.consumer) =====
      'an ats-web resolver and a convertible contract placement with effective guarantee terms exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedConvertibleContract(c, {
            placementId: PX_SRC_ID,
            assignmentId: '00000000-0000-7000-8000-c0120000a001',
            rateVersionId: '00000000-0000-7000-8000-c0120000d001',
            termId: '00000000-0000-7000-8000-c0120000e001',
          });
        });
      },
      'an ats-web resolver and a convertible contract placement without guarantee terms exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedConvertibleContract(c, {
            placementId: PX_SRC_NO_TERMS,
            assignmentId: '00000000-0000-7000-8000-c0120000a003',
            rateVersionId: '00000000-0000-7000-8000-c0120000d003',
          });
        });
      },
      'an ats-web resolver and a placement with no active assignment exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          // A STARTED CONTRACT placement with NO ContractAssignment → no ACTIVE assignment to convert.
          await c.query(
            `INSERT INTO placement."PlacementProcess"
               (id, tenant_id, submittal_id, requisition_id, talent_record_id, state, placement_kind, offered_at, created_at)
             VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,'STARTED','CONTRACT'::placement."PlacementKind",'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`,
            [PX_SRC_NO_ASSIGN, TENANT_ID, T7_SUB, T7_REQ, T7_TAL],
          );
        });
      },
      'an ats-web resolver and an already-converted contract placement exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          const assignId = '00000000-0000-7000-8000-c0120000a004';
          const targetPid = '00000000-0000-7000-8000-c0120000b004';
          const targetPerm = '00000000-0000-7000-8000-c0120000c004';
          // Source contract (STARTED) with its assignment already ENDED as CONVERTED_TO_PERMANENT.
          await seedConvertibleContract(c, {
            placementId: PX_SRC_CONVERTED,
            assignmentId: assignId,
            rateVersionId: '00000000-0000-7000-8000-c0120000d004',
          });
          await c.query(
            `UPDATE placement."ContractAssignment"
                SET lifecycle_state = 'ENDED', end_reason = 'CONVERTED_TO_PERMANENT', ended_at = '2026-02-01T00:00:00Z'
              WHERE id = $1::uuid`,
            [assignId],
          );
          // The already-materialised permanent target (new PlacementProcess + PermanentPlacement).
          await seedPermanentAggregate(c, {
            placementId: targetPid,
            permanentId: targetPerm,
            lifecycleState: 'GUARANTEE_ACTIVE',
            startDate: '2026-02-01', durationDays: 365, endDate: '2027-02-01',
            remedyPolicy: 'REPLACEMENT', createdAt: '2026-02-01T00:00:00Z',
          });
          // The immutable conversion lineage (the idempotency anchor the replay reads).
          await c.query(
            `INSERT INTO placement."PermanentPlacementConversionLineage"
               (id, tenant_id, source_placement_process_id, source_contract_assignment_id,
                target_placement_process_id, target_permanent_placement_id, converted_at, converted_by)
             VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,'2026-02-01T00:00:00Z',$7::uuid)`,
            ['00000000-0000-7000-8000-c0120000f004', TENANT_ID, PX_SRC_CONVERTED, assignId, targetPid, targetPerm, T7_REC],
          );
        });
      },

      // ===== T8-CONNECTOR-A connector-management pacts (ats-web integration.consumer) =====
      // Fixture connection id mirrors pact/consumers/ats-web/src/integration.consumer.test.ts (dddddddd-dddd-7ddd-8ddd-dddddddddddd).
      'a tenant entitled to ats with a caller holding integration:read and one connector connection': async () => {
        await withClient(async (c) => {
          await c.query(`DELETE FROM integration."IntegrationConnection" WHERE tenant_id = $1::uuid`, [TENANT_ID]);
          await c.query(
            `INSERT INTO integration."IntegrationConnection" (id, tenant_id, provider_key, status, secret_ref, version, created_at, updated_at)
             VALUES ($1::uuid,$2::uuid,'acme_vms','configured',$3,0,now(),now())`,
            ['dddddddd-dddd-7ddd-8ddd-dddddddddddd', TENANT_ID, `connector:v1:${TENANT_ID}:dddddddd-dddd-7ddd-8ddd-dddddddddddd`],
          );
        });
      },
      // L1-D3-A — a connection with an ACTIVE versioned lifecycle mapping set, so
      // GET .../requisition-lifecycle-mappings/active returns 200.
      'a tenant entitled to ats with a caller holding integration:read and a connection with an active lifecycle mapping set': async () => {
        await withClient(async (c) => {
          const conn = 'dddddddd-dddd-7ddd-8ddd-dddddddddddd';
          const setId = 'eeeeeeee-eeee-7eee-8eee-eeeeeeeeeeee';
          await c.query(`DELETE FROM integration."RequisitionLifecycleMapping" WHERE tenant_id = $1::uuid`, [TENANT_ID]);
          await c.query(`DELETE FROM integration."RequisitionLifecycleMappingSet" WHERE tenant_id = $1::uuid`, [TENANT_ID]);
          await c.query(`DELETE FROM integration."IntegrationConnection" WHERE tenant_id = $1::uuid`, [TENANT_ID]);
          await c.query(
            `INSERT INTO integration."IntegrationConnection" (id, tenant_id, provider_key, status, version, created_at, updated_at)
             VALUES ($1::uuid,$2::uuid,'acme_vms','active',0,now(),now())`,
            [conn, TENANT_ID],
          );
          await c.query(
            `INSERT INTO integration."RequisitionLifecycleMappingSet"
               (id, tenant_id, connection_id, version, status, created_by, activated_at, activated_by, created_at)
             VALUES ($1::uuid,$2::uuid,$3::uuid,1,'active',$2::uuid,now(),$2::uuid,now())`,
            [setId, TENANT_ID, conn],
          );
          await c.query(
            `INSERT INTO integration."RequisitionLifecycleMapping"
               (id, tenant_id, connection_id, mapping_set_id, provider_state, disposition, mapped_action, mapping_version, authority_mode, created_at, updated_at)
             VALUES (gen_random_uuid(),$1::uuid,$2::uuid,$3::uuid,'halted','EXECUTE_ACTION','PUT_ON_HOLD',1,'external_authority',now(),now())`,
            [TENANT_ID, conn, setId],
          );
        });
      },
      'a tenant entitled to ats with a caller holding integration:write': async () => {
        await withClient((c) => c.query(`DELETE FROM integration."IntegrationConnection" WHERE tenant_id = $1::uuid`, [TENANT_ID]).then(() => undefined));
      },
      // TENANT-LLM-1 — the per-tenant Anthropic key status read. No DB rows: the
      // has-key status resolves write-only via the (faked) Secrets Manager reader;
      // this state only asserts the caller holds integration:read + ats entitlement.
      'a tenant entitled to ats with a caller holding integration:read': async () => {
        await withClient((c) => c.query(`DELETE FROM integration."IntegrationConnection" WHERE tenant_id = $1::uuid`, [TENANT_ID]).then(() => undefined));
      },
      'a tenant entitled to ats with a caller holding integration:write and one connector connection': async () => {
        await withClient(async (c) => {
          await c.query(`DELETE FROM integration."IntegrationConnection" WHERE tenant_id = $1::uuid`, [TENANT_ID]);
          await c.query(
            `INSERT INTO integration."IntegrationConnection" (id, tenant_id, provider_key, status, version, created_at, updated_at)
             VALUES ($1::uuid,$2::uuid,'acme_vms','disconnected',0,now(),now())`,
            ['dddddddd-dddd-7ddd-8ddd-dddddddddddd', TENANT_ID],
          );
        });
      },
      'a tenant entitled to ats with a caller holding integration:write and a connector connection with no credential': async () => {
        await withClient(async (c) => {
          await c.query(`DELETE FROM integration."IntegrationConnection" WHERE tenant_id = $1::uuid`, [TENANT_ID]);
          await c.query(
            `INSERT INTO integration."IntegrationConnection" (id, tenant_id, provider_key, status, version, created_at, updated_at)
             VALUES ($1::uuid,$2::uuid,'acme_vms','disconnected',0,now(),now())`,
            ['dddddddd-dddd-7ddd-8ddd-dddddddddddd', TENANT_ID],
          );
        });
      },
      // ===== COMM-B2 communications read pacts (ats-web communications.consumer) =====
      // Fixture UUIDs mirror pact/consumers/ats-web/src/communications.consumer.test.ts.
      'a tenant entitled to ats with a caller holding communication:read': async () => {
        // capabilities reads from the composition-registered FakeVoiceProvider — no DB seed.
        return;
      },
      'a tenant entitled to ats with a caller holding communication:read and one communication interaction': async () => {
        await withClient(async (c) => {
          await c.query(`DELETE FROM communications."CommunicationInteraction" WHERE tenant_id = $1::uuid`, [TENANT_ID]);
          await c.query(
            `INSERT INTO communications."CommunicationInteraction"
               (id, tenant_id, channel, direction, status, integration_connection_id, from_address, to_address)
             VALUES ($1::uuid,$2::uuid,'voice','outbound','created',$3::uuid,'+15715550100','+17035550111')`,
            ['eeeeeeee-eeee-7eee-8eee-eeeeeeeeeeee', TENANT_ID, 'cccccccc-cccc-7ccc-8ccc-cccccccccccc'],
          );
        });
      },
      'a tenant entitled to ats with a caller holding communication:read and a mapped provider identity': async () => {
        await withClient(async (c) => {
          await c.query(`DELETE FROM communications."CommunicationProviderIdentity" WHERE tenant_id = $1::uuid`, [TENANT_ID]);
          await c.query(
            `INSERT INTO communications."CommunicationProviderIdentity"
               (id, tenant_id, integration_connection_id, recruiter_id, provider_user_id, voice_enabled, sms_enabled, status)
             VALUES (gen_random_uuid(),$1::uuid,$2::uuid,$3::uuid,'pv-user-1',true,false,'active')`,
            [TENANT_ID, 'cccccccc-cccc-7ccc-8ccc-cccccccccccc', RECRUITER_ID],
          );
        });
      },
      // ===== COMM-B8 provider-reference capture pact (ats-web communications.consumer) =====
      'a tenant entitled to ats with a caller holding communication:voice:call and an interaction they initiated':
        async () => {
          await withClient(async (c) => {
            await c.query(`DELETE FROM communications."CommunicationInteraction" WHERE tenant_id = $1::uuid`, [TENANT_ID]);
            await c.query(
              `INSERT INTO communications."CommunicationInteraction"
                 (id, tenant_id, channel, direction, status, integration_connection_id, from_address, to_address, initiated_by_id)
               VALUES ($1::uuid,$2::uuid,'voice','outbound','initiated',$3::uuid,'+15715550100','+17035550111',$4::uuid)`,
              ['eeeeeeee-eeee-7eee-8eee-eeeeeeeeeeee', TENANT_ID, 'cccccccc-cccc-7ccc-8ccc-cccccccccccc', RECRUITER_ID],
            );
          });
        },
      // ===== COMM-B7 disposition + timeline pacts (ats-web communications.consumer) =====
      'a tenant entitled to ats with a caller holding communication:read and a talent with one dispositioned communication interaction':
        async () => {
          await withClient(async (c) => {
            await c.query(`DELETE FROM communications."CommunicationDisposition" WHERE tenant_id = $1::uuid`, [TENANT_ID]);
            await c.query(`DELETE FROM communications."CommunicationAssociation" WHERE tenant_id = $1::uuid`, [TENANT_ID]);
            await c.query(`DELETE FROM communications."CommunicationInteraction" WHERE tenant_id = $1::uuid`, [TENANT_ID]);
            await c.query(
              `INSERT INTO communications."CommunicationInteraction"
                 (id, tenant_id, channel, direction, status, integration_connection_id, from_address, to_address)
               VALUES ($1::uuid,$2::uuid,'voice','outbound','completed',$3::uuid,'+15715550100','+17035550111')`,
              ['eeeeeeee-eeee-7eee-8eee-eeeeeeeeeeee', TENANT_ID, 'cccccccc-cccc-7ccc-8ccc-cccccccccccc'],
            );
            await c.query(
              `INSERT INTO communications."CommunicationAssociation"
                 (id, tenant_id, interaction_id, subject_type, subject_id, relation_type)
               VALUES (gen_random_uuid(),$1::uuid,$2::uuid,'talent_record',$3::uuid,'subject')`,
              [TENANT_ID, 'eeeeeeee-eeee-7eee-8eee-eeeeeeeeeeee', 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa'],
            );
            await c.query(
              `INSERT INTO communications."CommunicationDisposition"
                 (id, tenant_id, interaction_id, disposition, notes, dispositioned_by_id)
               VALUES ($1::uuid,$2::uuid,$3::uuid,'connected',null,$4::uuid)`,
              ['dddddddd-dddd-7ddd-8ddd-dddddddddddd', TENANT_ID, 'eeeeeeee-eeee-7eee-8eee-eeeeeeeeeeee', RECRUITER_ID],
            );
          });
        },
      'a tenant entitled to ats with a caller holding communication:disposition:write and one communication interaction':
        async () => {
          await withClient(async (c) => {
            await c.query(`DELETE FROM communications."CommunicationInteraction" WHERE tenant_id = $1::uuid`, [TENANT_ID]);
            await c.query(
              `INSERT INTO communications."CommunicationInteraction"
                 (id, tenant_id, channel, direction, status, integration_connection_id, from_address, to_address)
               VALUES ($1::uuid,$2::uuid,'voice','outbound','created',$3::uuid,'+15715550100','+17035550111')`,
              ['eeeeeeee-eeee-7eee-8eee-eeeeeeeeeeee', TENANT_ID, 'cccccccc-cccc-7ccc-8ccc-cccccccccccc'],
            );
          });
        },
      // ===== COMM-B3 Zoom-binding pacts (ats-web communications.consumer) =====
      // A USABLE (configured) zoom_phone IntegrationConnection for TENANT_ID;
      // capabilities resolves it -> the composition-registered ZoomPhoneAdapter.
      'a tenant entitled to ats with a configured zoom_phone provider connection': async () => {
        await withClient(async (c) => {
          await c.query(`DELETE FROM integration."IntegrationConnection" WHERE tenant_id = $1::uuid`, [TENANT_ID]);
          await c.query(
            `INSERT INTO integration."IntegrationConnection"
               (id, tenant_id, provider_key, status, secret_ref, provider_account_id, version, created_at, updated_at)
             VALUES ($1::uuid,$2::uuid,'zoom_phone','configured','connector:v1:pact','zoom-acct-pact',0,now(),now())`,
            ['cccccccc-cccc-7ccc-8ccc-cccccccccccc', TENANT_ID],
          );
        });
      },
      'a tenant entitled to ats with a configured zoom_phone connection': async () => {
        await withClient(async (c) => {
          await c.query(`DELETE FROM integration."IntegrationConnection" WHERE tenant_id = $1::uuid`, [TENANT_ID]);
          await c.query(
            `INSERT INTO integration."IntegrationConnection"
               (id, tenant_id, provider_key, status, secret_ref, provider_account_id, version, created_at, updated_at)
             VALUES ($1::uuid,$2::uuid,'zoom_phone','configured','connector:v1:pact','zoom-acct-pact',0,now(),now())`,
            ['cccccccc-cccc-7ccc-8ccc-cccccccccccc', TENANT_ID],
          );
        });
      },
      'a tenant entitled to ats with a configured zoom_phone connection and a provider-identity mapping': async () => {
        await withClient(async (c) => {
          await c.query(`DELETE FROM integration."IntegrationConnection" WHERE tenant_id = $1::uuid`, [TENANT_ID]);
          await c.query(
            `INSERT INTO integration."IntegrationConnection"
               (id, tenant_id, provider_key, status, secret_ref, provider_account_id, version, created_at, updated_at)
             VALUES ($1::uuid,$2::uuid,'zoom_phone','configured','connector:v1:pact','zoom-acct-pact',0,now(),now())`,
            ['cccccccc-cccc-7ccc-8ccc-cccccccccccc', TENANT_ID],
          );
          await c.query(`DELETE FROM communications."CommunicationProviderIdentity" WHERE tenant_id = $1::uuid`, [TENANT_ID]);
          await c.query(
            `INSERT INTO communications."CommunicationProviderIdentity"
               (id, tenant_id, integration_connection_id, recruiter_id, provider_user_id, voice_enabled, sms_enabled, status)
             VALUES (gen_random_uuid(),$1::uuid,$2::uuid,$3::uuid,'pv-user-1',true,false,'active')`,
            [TENANT_ID, 'cccccccc-cccc-7ccc-8ccc-cccccccccccc', RECRUITER_ID],
          );
        });
      },
      // COMM-C4 — the requisition-contact draft reads authoritative context: a
      // live Talent WITH email1, a Requisition, a Pipeline linking them, and the
      // recruiter's identity. The endpoint writes nothing; it returns a hydrated,
      // recipient-server-owned draft.
      'a tenant entitled to ats with a caller holding communication:email:send and a Talent associated with a requisition (COMM-C4 draft)':
        async () => {
          await withClient(async (c) => {
            const talent = PACT_TALENT_ID;
            const requisition = 'bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb';
            const company = 'dddddddd-dddd-7ddd-8ddd-dddddddddddd';
            const pipeline = 'ffffffff-ffff-7fff-8fff-ffffffffffff';
            // Recruiting-Journey — clear prior pipelines with TRUNCATE…CASCADE (NOT a
            // row DELETE): the evidence-milestone interactions now leave PipelineStatusHistory
            // rows, and that table's L2-B append-only trigger REJECTS a cascaded row DELETE
            // (`DELETE FROM pipeline."Pipeline"` would abort this whole setup → the requisition
            // below never commits → the draft 422s requisition_not_found). TRUNCATE does not
            // fire the row-level trigger (mirrors resetAllRows), so the cascade to history is
            // clean. Single-tenant harness, so the tenant-wide truncate is equivalent.
            await c.query(`TRUNCATE TABLE pipeline."Pipeline" CASCADE`);
            await c.query(
              `INSERT INTO talent_record."TalentRecord"
                 (id, tenant_id, first_name, last_name, email1, created_at, updated_at)
               VALUES ($1,$2,'Omvignesh','Murugesan','pact-talent@example.test',NOW(),NOW())
               ON CONFLICT (id) DO NOTHING`,
              [talent, TENANT_ID],
            );
            await c.query(
              `INSERT INTO requisition."Requisition"
                 (id, tenant_id, title, company_id, status, requisition_number)
               VALUES ($1,$2,'Business Analyst - Multi-Family',$3,'open'::requisition."RecruitingStatus",
                       (SELECT COALESCE(MAX(requisition_number), 999) + 1 FROM requisition."Requisition" WHERE tenant_id = $2))
               ON CONFLICT (id) DO NOTHING`,
              [requisition, TENANT_ID, company],
            );
            await c.query(
              `INSERT INTO pipeline."Pipeline" (id, tenant_id, talent_record_id, requisition_id, status)
               VALUES ($1,$2,$3,$4,'no_contact'::pipeline."PipelineStatus")
               ON CONFLICT (id) DO NOTHING`,
              [pipeline, TENANT_ID, talent, requisition],
            );
            await c.query(
              `INSERT INTO identity."User" (id, email, display_name, tenant_id, updated_at)
               VALUES ($1,'recruiter-pact@example.test','Purush Pichaimuthu',$2,NOW())
               ON CONFLICT (id) DO NOTHING`,
              [RECRUITER_ID, TENANT_ID],
            );
          });
        },
      // COMM-RECRUITER-W1 (W1-A2) — the General Talent Contact draft reads a live
      // Talent WITH email1 + the recruiter identity. NO requisition/pipeline
      // (Talent-only). Writes nothing; returns a hydrated, recipient-server-owned draft.
      'a tenant entitled to ats with a caller holding communication:email:send and an admissible Talent (COMM-RECRUITER-W1 general-contact draft)':
        async () => {
          await withClient(async (c) => {
            await c.query(
              `INSERT INTO talent_record."TalentRecord"
                 (id, tenant_id, first_name, last_name, email1, created_at, updated_at)
               VALUES ($1,$2,'Omvignesh','Murugesan','pact-talent@example.test',NOW(),NOW())
               ON CONFLICT (id) DO NOTHING`,
              [PACT_TALENT_ID, TENANT_ID],
            );
            await c.query(
              `INSERT INTO identity."User" (id, email, display_name, tenant_id, updated_at)
               VALUES ($1,'recruiter-pact@example.test','Purush Pichaimuthu',$2,NOW())
               ON CONFLICT (id) DO NOTHING`,
              [RECRUITER_ID, TENANT_ID],
            );
          });
        },
      // COMM-C2A — a voice interaction (connected) associated to BOTH the Talent
      // (subject) AND the Requisition (regarding), so the voice-evidence read
      // returns provider-verified two-way evidence for (talent, requisition).
      'a tenant entitled to ats with a connected voice interaction for a talent and requisition': async () => {
        await withClient(async (c) => {
          const conn = 'cccccccc-cccc-7ccc-8ccc-cccccccccccc';
          const interaction = 'eeeeeeee-eeee-7eee-8eee-eeeeeeeeeeee';
          const talent = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa';
          const requisition = 'bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb';
          await c.query(`DELETE FROM communications."CommunicationAssociation" WHERE tenant_id = $1::uuid`, [TENANT_ID]);
          await c.query(`DELETE FROM communications."CommunicationInteraction" WHERE tenant_id = $1::uuid`, [TENANT_ID]);
          await c.query(`DELETE FROM integration."IntegrationConnection" WHERE tenant_id = $1::uuid`, [TENANT_ID]);
          await c.query(
            `INSERT INTO integration."IntegrationConnection"
               (id, tenant_id, provider_key, status, secret_ref, provider_account_id, version, created_at, updated_at)
             VALUES ($1::uuid,$2::uuid,'zoom_phone','configured','connector:v1:pact','zoom-acct-pact',0,now(),now())`,
            [conn, TENANT_ID],
          );
          await c.query(
            `INSERT INTO communications."CommunicationInteraction"
               (id, tenant_id, channel, direction, status, integration_connection_id, from_address, to_address, connected_at)
             VALUES ($1::uuid,$2::uuid,'voice','outbound','connected',$3::uuid,'+15715550100','+17035550111',now())`,
            [interaction, TENANT_ID, conn],
          );
          await c.query(
            `INSERT INTO communications."CommunicationAssociation"
               (id, tenant_id, interaction_id, subject_type, subject_id, relation_type)
             VALUES (gen_random_uuid(),$1::uuid,$2::uuid,'talent_record',$3::uuid,'subject')`,
            [TENANT_ID, interaction, talent],
          );
          await c.query(
            `INSERT INTO communications."CommunicationAssociation"
               (id, tenant_id, interaction_id, subject_type, subject_id, relation_type)
             VALUES (gen_random_uuid(),$1::uuid,$2::uuid,'requisition',$3::uuid,'regarding')`,
            [TENANT_ID, interaction, requisition],
          );
        });
      },
      // COMM-C3 — dormant engagement readiness: the tenant has published NO
      // engagement policy, so the gate is non-enforcing and readiness reports
      // governed=false / policy_present=false / satisfied=true.
      'a tenant entitled to ats with no engagement policy published': async () => {
        await withClient(async (c) => {
          await c.query(
            `DELETE FROM "policy_store"."StoredPolicyVersion" WHERE tenant_id = $1::uuid AND package_name LIKE 'engagement-policy%'`,
            [TENANT_ID],
          );
        });
      },
      // ===== E1-d placement read pacts (ats-web placement.consumer) =====
      // Fixture UUIDs mirror pact/consumers/ats-web/src/placement.consumer.test.ts.
      // The placement is seeded under TENANT_ID (the JWT tenant); requisition:
      // read:all makes it see-all, so requisition_id is not filter-relevant.
      'an ats-web reader and a placement exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await c.query(
            `INSERT INTO placement."PlacementProcess"
               (id, tenant_id, submittal_id, requisition_id, talent_record_id, state, offered_at, created_at)
             VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,'PRE_START','2026-08-01T00:00:00Z','2026-08-01T00:00:00Z')`,
            [
              '00000000-0000-7000-8000-9ace00000001',
              TENANT_ID,
              '00000000-0000-7000-8000-50b000000001',
              '00000000-0000-7000-8000-4e9000000001',
              '00000000-0000-7000-8000-7a1e00000001',
            ],
          );
        });
      },
      'an ats-web reader and no placements exist': async () => {
        await withClient((c) => resetAllRows(c));
      },
      // T8-P2 — canonical requisition import. A fresh DB (resetAllRows truncates
      // import.ImportBatch/ImportFailure + requisition.Requisition → no prior
      // requisition for the external identity); the 'ats' entitlement +
      // ACTIVE tenant persist (setup-seeded + requestFilter-backfilled), and
      // accessJwt carries requisition:import:write. The POST then creates a
      // committed batch via the governed createForImport path.
      'a tenant entitled to ats with a caller holding requisition:import:write and no prior requisition for the external identity':
        async () => {
          await withClient((c) => resetAllRows(c));
        },
      'an ats-web reader and no placement exists for the requested id': async () => {
        await withClient((c) => resetAllRows(c));
      },
      'an ats-web reader and a placement with a governed-terminal and a legacy event exist':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            const pid = '00000000-0000-7000-8000-9ace00000001';
            await c.query(
              `INSERT INTO placement."PlacementProcess"
                 (id, tenant_id, submittal_id, requisition_id, talent_record_id, state, offered_at, created_at)
               VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,'PRE_START','2026-08-01T00:00:00Z','2026-08-01T00:00:00Z')`,
              [
                pid,
                TENANT_ID,
                '00000000-0000-7000-8000-50b000000001',
                '00000000-0000-7000-8000-4e9000000001',
                '00000000-0000-7000-8000-7a1e00000001',
              ],
            );
            // Legacy (non-governed) event first, then the governed-terminal one;
            // the read orders by created_at asc, matching the pact array order.
            await c.query(
              `INSERT INTO placement."PlacementProcessEvent"
                 (id, tenant_id, placement_process_id, event_type, event_payload, reason_code, reason_label_snapshot, reason_detail, created_at)
               VALUES
                 ($1::uuid,$3::uuid,$4::uuid,'state_transition','{"from":"PRE_START","to":"READY_TO_START"}'::jsonb,NULL,NULL,NULL,'2026-08-01T12:00:00Z'),
                 ($2::uuid,$3::uuid,$4::uuid,'state_transition','{"from":"PRE_START","to":"FELL_THROUGH"}'::jsonb,'other','Other','operational note','2026-08-02T00:00:00Z')`,
              [
                '00000000-0000-7000-8000-e0e000000002',
                '00000000-0000-7000-8000-e0e000000001',
                TENANT_ID,
                pid,
              ],
            );
          });
        },

      // ===== Track 6 / T6-B2 commercial-revision pacts (ats-web placement.consumer) =====
      'an ats-web writer and an active assignment with an open commercial version exist': async () => {
        await withClient((c) =>
          seedActiveCommercialAssignment(c, [
            { id: '00000000-0000-7000-8000-a1e000000001', effective_from: '2026-01-01T00:00:00Z', effective_to: null },
          ]),
        );
      },
      'an ats-web reader and an active assignment with an open commercial version exist': async () => {
        await withClient((c) =>
          seedActiveCommercialAssignment(c, [
            { id: '00000000-0000-7000-8000-a1e000000001', effective_from: '2026-01-01T00:00:00Z', effective_to: null },
          ]),
        );
      },

      // ===== Lane 7 / L7-G commercial-proposal DECISION pacts (ats-web) =====
      // A proposal submitted for review by a DIFFERENT writer (requested_by !=
      // RECRUITER_ID = the acting approver → not a self-approval), with an ALLOW
      // commercial-approval policy published → the acting approver's MARGIN_APPROVE
      // is authorized (200; state advances to PENDING_CLIENT_APPROVAL).
      'a submitted commercial proposal by another writer with the commercial-approval policy published': async () => {
        await ensureCommercialApprovalPolicy();
        await withClient((c) =>
          seedCommercialProposal(c, { state: 'PENDING_REVIEW', requested_by: PACT_COMM_OTHER_PROPOSER }),
        );
      },
      // An APPROVED proposal whose review + client-approval evidence actors are ALL
      // distinct from the acting approver (so neither SoD nor stage-separation
      // fires), with an ALLOW policy published → the acting approver's APPLY is
      // authorized: the proposal advances to APPLIED and mints/records the applied
      // rate version (the L7-A atomic-APPLY seam, contracted).
      'an approved commercial proposal decided by other actors with the commercial-approval policy published': async () => {
        await ensureCommercialApprovalPolicy();
        await withClient((c) =>
          seedCommercialProposal(c, {
            state: 'APPROVED',
            requested_by: PACT_COMM_OTHER_PROPOSER,
            review_decided_by: PACT_COMM_OTHER_PROPOSER,
            client_approval_recorded_by: PACT_COMM_OTHER_PROPOSER,
          }),
        );
      },
      // A proposal the acting approver AUTHORED (requested_by === RECRUITER_ID) →
      // MARGIN_APPROVE is a self-approval → COMMERCIAL_PROPOSAL_SELF_APPROVAL 403
      // (thrown before policy; the SoD rule is independent of any published policy).
      'a submitted commercial proposal authored by the acting approver': async () => {
        await withClient((c) =>
          seedCommercialProposal(c, { state: 'PENDING_REVIEW', requested_by: RECRUITER_ID }),
        );
      },
      // A client-pending proposal whose MARGIN was approved by the acting approver
      // (review_decided_by === RECRUITER_ID) → the same actor doing CLIENT_APPROVE
      // violates stage separation → COMMERCIAL_PROPOSAL_STAGE_CONFLICT 403 (thrown
      // before policy).
      'a client-pending commercial proposal whose margin was approved by the acting approver': async () => {
        await withClient((c) =>
          seedCommercialProposal(c, {
            state: 'PENDING_CLIENT_APPROVAL',
            requested_by: PACT_COMM_OTHER_PROPOSER,
            review_decided_by: RECRUITER_ID,
          }),
        );
      },
      // A proposal submitted for review by a different writer, but NO commercial-
      // approval policy published → the ADR-0024 gate resolves fail-closed →
      // POLICY_DENIED 403. clearCommercialApprovalPolicy makes the absence
      // deterministic regardless of interaction order.
      'a submitted commercial proposal by another writer with no commercial-approval policy published': async () => {
        await withClient(async (c) => {
          await clearCommercialApprovalPolicy(c);
          await seedCommercialProposal(c, { state: 'PENDING_REVIEW', requested_by: PACT_COMM_OTHER_PROPOSER });
        });
      },
      // A CANCELLED version already reserves the requested instant (2030-01-01) under
      // the NON-partial unique key, so the revision insert collides → 409
      // duplicate_effective_from. The cancelled row is excluded from the overlap
      // EXCLUDE, so it does not conflict with the open predecessor at seed time.
      'an ats-web writer and an active assignment whose requested revision instant is already reserved': async () => {
        await withClient((c) =>
          seedActiveCommercialAssignment(c, [
            { id: '00000000-0000-7000-8000-a1e000000001', effective_from: '2026-01-01T00:00:00Z', effective_to: null },
            { id: '00000000-0000-7000-8000-a1e000000003', effective_from: '2030-01-01T00:00:00Z', effective_to: null, cancelled_at: '2026-06-01T00:00:00Z' },
          ]),
        );
      },
      // A closed historical window [2026-01, 2026-06) + the open current [2026-06, ∞):
      // adjacent, non-cancelled → the series read returns both, effective_from DESC.
      'an ats-web reader and an active assignment with a closed historical and an open current commercial version exist': async () => {
        await withClient((c) =>
          seedActiveCommercialAssignment(c, [
            { id: '00000000-0000-7000-8000-a1e000000002', effective_from: '2026-01-01T00:00:00Z', effective_to: '2026-06-01T00:00:00Z' },
            { id: '00000000-0000-7000-8000-a1e000000001', effective_from: '2026-06-01T00:00:00Z', effective_to: null },
          ]),
        );
      },

      // ===== Track 6 / T6-B3 cancellation pacts (ats-web placement.consumer) =====
      // A future open tail c1 [2030-01-01, ∞) preceded by [2026-01-01, 2030-01-01):
      // cancelling c1 re-opens the predecessor to [2026-01-01, ∞), so the refreshed
      // series is a single open current version (effective_to null).
      'an ats-web writer and an active assignment with a future open-tail commercial revision exist': async () => {
        await withClient((c) =>
          seedActiveCommercialAssignment(c, [
            { id: '00000000-0000-7000-8000-a1e000000001', effective_from: '2026-01-01T00:00:00Z', effective_to: '2030-01-01T00:00:00Z' },
            { id: '00000000-0000-7000-8000-a1e0000000c1', effective_from: '2030-01-01T00:00:00Z', effective_to: null },
          ]),
        );
      },
      // The current open version c2 [2026-01-01, ∞) starts in the past → not a future
      // tail → cancellation refused 409 revision_not_future.
      'an ats-web writer and an active assignment whose current commercial version is not a future tail': async () => {
        await withClient((c) =>
          seedActiveCommercialAssignment(c, [
            { id: '00000000-0000-7000-8000-a1e0000000c2', effective_from: '2026-01-01T00:00:00Z', effective_to: null },
          ]),
        );
      },
      // The future tail c1 is ALREADY cancelled; the predecessor is the open current
      // version. Re-cancelling c1 is refused 409 already_cancelled.
      'an ats-web writer and an active assignment with an already-cancelled future commercial revision': async () => {
        await withClient((c) =>
          seedActiveCommercialAssignment(c, [
            { id: '00000000-0000-7000-8000-a1e000000001', effective_from: '2026-01-01T00:00:00Z', effective_to: null },
            { id: '00000000-0000-7000-8000-a1e0000000c1', effective_from: '2030-01-01T00:00:00Z', effective_to: null, cancelled_at: '2026-06-01T00:00:00Z' },
          ]),
        );
      },
      // The assignment exists with an open current version, but the requested revision
      // id (…0000cf) is not present → 404 revision_not_found.
      'an ats-web writer and an active assignment exist but the requested revision id is unknown': async () => {
        await withClient((c) =>
          seedActiveCommercialAssignment(c, [
            { id: '00000000-0000-7000-8000-a1e000000001', effective_from: '2026-01-01T00:00:00Z', effective_to: null },
          ]),
        );
      },

      // ===== PR-14 ingestion pacts =====
      'a recruiter session and a prohibited source value at the wire':
        async () => {
          await withClient((c) => resetAllRows(c));
        },
      'an ingestion session with no prior payload matching the submitted sha256':
        async () => {
          await withClient((c) => resetAllRows(c));
        },
      'an ingestion session and a talent record with no prior indeed shortlist for the submitted sha256':
        async () => {
          await withClient((c) => resetAllRows(c));
        },

      // ===== consent given-states (PR-15 §4.2 origin; ats-web-driven since
      // PC-7a — the tenant-console-consumer suite is retired) =====
      'a recruiter session and a talent with decision-log entries': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          // One grant audit row; the controller returns it as the sole
          // entries[] element with next_cursor=null (default limit=50).
          await seedAuditEvent(c, {
            id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1a00',
            actorId: PACT_RECRUITER_ACTOR_ID,
            actorType: 'recruiter',
            eventType: 'consent.grant.recorded',
            payload: { scope: 'profile_storage' },
            createdAt: '2026-04-29T00:00:00.000Z',
          });
        });
      },
      // TR-15 B1 — the decision-log 403 refusal. RolesGuard rejects on the
      // missing consent:decision-log:read scope BEFORE any repository read, so
      // the state only needs a clean slate (the audit row is never reached).
      'a session without the consent decision-log scope': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
        });
      },
      // PC-7a — 2 consent events so that a ?limit=1 read returns 1 event AND a
      // non-null next_cursor: the cursor-opacity pin (the FE passes it back
      // verbatim, never parsed). Uses the live seedConsentEvent.
      'an ats-web recruiter and a talent with multiple consent history events':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedConsentEvent(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1b01',
              scope: 'profile_storage',
              action: 'granted',
              occurredAt: '2026-04-29T00:00:00.000Z',
              createdAt: '2026-04-29T00:00:00.000Z',
              expiresAt: null,
            });
            await seedConsentEvent(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1b02',
              scope: 'matching',
              action: 'granted',
              occurredAt: '2026-04-30T00:00:00.000Z',
              createdAt: '2026-04-30T00:00:00.000Z',
              expiresAt: null,
            });
          });
        },
      'a recruiter session and a talent with consent state': async () => {
        // §4.2 #4 — seed profile_storage + resume_processing grants; the
        // remaining 3 scopes return no_grant by Decision D (always-5-scopes
        // shape). The pact asserts scopes[0]=profile_storage granted,
        // scopes[1]=resume_processing granted, scopes[2..4]=other 3 scopes.
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedConsentEvent(c, {
            id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1a10',
            scope: 'profile_storage',
            action: 'granted',
            occurredAt: '2026-04-29T00:00:00.000Z',
            expiresAt: null,
          });
          await seedConsentEvent(c, {
            id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1a11',
            scope: 'resume_processing',
            action: 'granted',
            occurredAt: '2026-04-29T00:00:00.000Z',
            expiresAt: null,
          });
        });
      },
      'no valid token': async () => {
        // §4.3 — Bearer 'not-a-jwt' bypasses the rewriting filter so
        // JwtAuthGuard returns INVALID_TOKEN 401.
        await withClient((c) => resetAllRows(c));
      },
      // ===== M5 PR-9 §4.2 — idempotency replay + conflict state-handlers =====
      // Per Plan v1.5 §M5 Track B item 2 + doc/01 §11 anchor. Each replay
      // handler computes the same hashCanonicalizedBody value the controller
      // will compute from the Pact-shipped request body, seeds an
      // IdempotencyKey row carrying that hash + the cached response_body,
      // and the controller's idempotencyService.lookup returns the cached
      // body without touching the repository. Each conflict handler seeds
      // a known-different hash so the lookup throws IDEMPOTENCY_KEY_CONFLICT
      // 409 before touching the repository. Resource seeds (submittal,
      // selection, examination rows) are NOT required because the
      // controller short-circuits on idempotency hit/conflict before any
      // findById call.
      //
      // --- POST /v1/submittals (create) ---
      'an idempotency key has been recorded with a prior create-submittal response':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedIdempotencyKey(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f80',
              key: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f02',
              requestHash: hashCanonicalizedBody({
                talent_id: 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa',
                job_id: 'cccccccc-cccc-7ccc-8ccc-cccccccccccc',
                examination_id: '11110000-0000-7000-8000-0000000e0001',
                talent_identity: {
                  full_name: 'Sample Talent',
                  preferred_name: 'Sam',
                  location: 'Remote (US)',
                },
                contact_summary: {
                  contact_available: true,
                  channels_verified: ['email'],
                },
                capability_summary_overrides: {
                  key_work_history: [
                    {
                      employer_name: 'Acme Corp',
                      role_title: 'Senior Engineer',
                      start_date: '2021-01-01',
                    },
                  ],
                  certifications: ['AWS Solutions Architect'],
                },
                recruiter_contribution: {
                  screening_notes: 'Spoke 2026-05-22.',
                  conversation_summary: {
                    recruiter_summary: 'Discussed role, fit, and timing.',
                  },
                  talent_confirmed: { spoken_to_recruiter: true },
                },
              }),
              responseStatus: 201,
              responseBody: { submittal: { id: '99990000-0000-7000-8000-000000000d01', state: 'created' } },
            });
          });
        },
      'an idempotency key has been recorded with a different create-submittal body':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedIdempotencyKey(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f81',
              key: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f03',
              requestHash: 'pact-pr9-conflict-hash-create-submittal',
            });
          });
        },

      // --- POST /v1/submittals/:id/confirm ---
      'an idempotency key has been recorded with a prior submittal-confirm response':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedIdempotencyKey(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f82',
              key: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f15',
              requestHash: hashCanonicalizedBody({
                attestations: {
                  talent_evidence_reviewed: true,
                  constraints_reviewed: true,
                  submittal_risk_acknowledged: true,
                },
              }),
              responseStatus: 200,
              responseBody: { submittal: { id: '99990000-0000-7000-8000-000000000901', state: 'handoff_draft' } },
            });
          });
        },
      'an idempotency key has been recorded with a different submittal-confirm body':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedIdempotencyKey(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f83',
              key: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f16',
              requestHash: 'pact-pr9-conflict-hash-submittal-confirm',
            });
          });
        },

      // --- POST /v1/submittals/:id/revoke ---
      'an idempotency key has been recorded with a prior submittal-revoke response':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedIdempotencyKey(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f84',
              key: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b7110',
              requestHash: hashCanonicalizedBody({
                revocation_justification: 'Position has been put on hold by the hiring manager; revoking the submittal until the requisition resumes.',
              }),
              responseStatus: 200,
              responseBody: {
                submittal: { id: '99990000-0000-7000-8000-000000000931', state: 'revoked' },
                evidence_package_mutated: false,
              },
            });
          });
        },
      'an idempotency key has been recorded with a different submittal-revoke body':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedIdempotencyKey(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f85',
              key: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b7111',
              requestHash: 'pact-pr9-conflict-hash-submittal-revoke',
            });
          });
        },

      // --- POST /v1/submittals/:id/mark-ready ---
      'an idempotency key has been recorded with a prior submittal-mark-ready response':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedIdempotencyKey(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f86',
              key: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b8110',
              requestHash: hashCanonicalizedBody({ _placeholder: true }),
              responseStatus: 200,
              responseBody: { submittal: { id: '99990000-0000-7000-8000-000000000951', state: 'ready_for_review' } },
            });
          });
        },
      'an idempotency key has been recorded with a different submittal-mark-ready body':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedIdempotencyKey(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f87',
              key: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b8111',
              requestHash: 'pact-pr9-conflict-hash-submittal-mark-ready',
            });
          });
        },

      // --- POST /v1/submittals/:id/submit-to-client ---
      'an idempotency key has been recorded with a prior submittal-submit-to-client response':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedIdempotencyKey(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f88',
              key: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b8210',
              requestHash: hashCanonicalizedBody({ _placeholder: true }),
              responseStatus: 200,
              responseBody: { submittal: { id: '99990000-0000-7000-8000-000000000961', state: 'submitted_to_client' } },
            });
          });
        },
      'an idempotency key has been recorded with a different submittal-submit-to-client body':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedIdempotencyKey(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f89',
              key: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b8211',
              requestHash: 'pact-pr9-conflict-hash-submittal-submit-to-client',
            });
          });
        },

      // --- POST /v1/submittals/:id/confirm-ats ---
      'an idempotency key has been recorded with a prior submittal-confirm-ats response':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedIdempotencyKey(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f8a',
              key: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b8310',
              requestHash: hashCanonicalizedBody({ _placeholder: true }),
              responseStatus: 200,
              responseBody: { submittal: { id: '99990000-0000-7000-8000-000000000971', state: 'confirmed' } },
            });
          });
        },
      'an idempotency key has been recorded with a different submittal-confirm-ats body':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedIdempotencyKey(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f8b',
              key: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b8311',
              requestHash: 'pact-pr9-conflict-hash-submittal-confirm-ats',
            });
          });
        },

      // --- POST /v1/selections (create) ---
      'an idempotency key has been recorded with a prior selection-create response':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedIdempotencyKey(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f8c',
              key: '0190d5a4-7e01-7e2a-a4d3-cccc00000c20',
              requestHash: hashCanonicalizedBody({
                talent_id: 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa',
                requisition_id: 'cccccccc-cccc-7ccc-8ccc-cccccccccccc',
              }),
              responseStatus: 201,
              responseBody: { selection: { id: '00000000-0000-7000-8000-cccc00000c01', state: 'surfaced' } },
            });
          });
        },
      'an idempotency key has been recorded with a different selection-create body (PR-9)':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedIdempotencyKey(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f8d',
              key: '0190d5a4-7e01-7e2a-a4d3-cccc00000c21',
              requestHash: 'pact-pr9-conflict-hash-selection-create',
            });
          });
        },

      // --- POST /v1/selections/:id/transitions ---
      'an idempotency key has been recorded with a prior selection-transition response':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedIdempotencyKey(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f8e',
              key: '0190d5a4-7e01-7e2a-a4d3-dddd00000d20',
              requestHash: hashCanonicalizedBody({
                to_state: 'evaluated',
                event_id: '00000000-0000-7000-8000-dddd0e0000e1',
              }),
              responseStatus: 200,
              responseBody: { selection: { id: '00000000-0000-7000-8000-dddd00000d01', state: 'evaluated' } },
            });
          });
        },
      'an idempotency key has been recorded with a different selection-transition body':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedIdempotencyKey(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f8f',
              key: '0190d5a4-7e01-7e2a-a4d3-dddd00000d21',
              requestHash: 'pact-pr9-conflict-hash-selection-transition',
            });
          });
        },

      // --- POST /v1/selections/:id/outreach ---
      'an idempotency key has been recorded with a prior outreach-send response':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedIdempotencyKey(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f90',
              key: '0190d5a4-7e01-7e2a-a4d3-ffff00000f20',
              requestHash: hashCanonicalizedBody({ prompt: 'Reach out to talent about the role.' }),
              responseStatus: 200,
              responseBody: { selection: { id: '00000000-0000-7000-8000-ffff00000f01', state: 'awaiting_response' } },
            });
          });
        },
      'an idempotency key has been recorded with a different outreach-send body':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedIdempotencyKey(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f91',
              key: '0190d5a4-7e01-7e2a-a4d3-ffff00000f21',
              requestHash: 'pact-pr9-conflict-hash-outreach-send',
            });
          });
        },

      // --- POST /v1/selections/:id/response ---
      'an idempotency key has been recorded with a prior response-received response':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            // PL-71: body shape mirrors RecordResponseRequestDto (no response_event_id).
            await seedIdempotencyKey(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f92',
              key: '0190d5a4-7e01-7e2a-a4d3-eeee00000e20',
              requestHash: hashCanonicalizedBody({
                response_received_at: '2026-05-25T11:00:00.000Z',
                outreach_event_ref_id: '00000000-0000-7000-8000-eeee0e000001',
              }),
              responseStatus: 200,
              responseBody: { selection: { id: '00000000-0000-7000-8000-eeee00000e01', state: 'responded' } },
            });
          });
        },
      'an idempotency key has been recorded with a different response-received body':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedIdempotencyKey(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f93',
              key: '0190d5a4-7e01-7e2a-a4d3-eeee00000e21',
              requestHash: 'pact-pr9-conflict-hash-response-received',
            });
          });
        },

      // --- POST /v1/selections/:id/conversation ---
      'an idempotency key has been recorded with a prior conversation-started response':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            // PL-71: body shape mirrors RecordConversationStartedRequestDto (single field).
            await seedIdempotencyKey(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f94',
              key: '0190d5a4-7e01-7e2a-a4d3-cccc00000c20',
              requestHash: hashCanonicalizedBody({
                conversation_started_at: '2026-05-25T12:00:00.000Z',
              }),
              responseStatus: 200,
              responseBody: { selection: { id: '00000000-0000-7000-8000-eeee00000e02', state: 'in_conversation' } },
            });
          });
        },
      'an idempotency key has been recorded with a different conversation-started body':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedIdempotencyKey(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f95',
              key: '0190d5a4-7e01-7e2a-a4d3-cccc00000c21',
              requestHash: 'pact-pr9-conflict-hash-conversation-started',
            });
          });
        },

      // --- POST /v1/examinations/:id/overrides ---
      'an idempotency key has been recorded with a prior override-create response':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            // PL-71: body shape mirrors CreateOverrideRequestDto + VALID_TIER_BODY
            // from override-create.consumer.test.ts.
            await seedIdempotencyKey(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f96',
              key: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1510',
              requestHash: hashCanonicalizedBody({
                override_type: 'tier',
                target_field: 'tier',
                justification:
                  'Recruiter judgment: talent work history supports a higher entrustment than the system-assigned tier.',
              }),
              responseStatus: 201,
              responseBody: {
                override: { examination_id: '55550000-0000-7000-8000-0000000f0001' },
                examination_mutated: false,
              },
            });
          });
        },
      'an idempotency key has been recorded with a different override-create body':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedIdempotencyKey(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f97',
              key: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1511',
              requestHash: 'pact-pr9-conflict-hash-override-create',
            });
          });
        },

      // --- POST /v1/consent/grant (formal replay) ---
      'an idempotency key has been recorded with a prior consent-grant response':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedIdempotencyKey(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f98',
              key: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1d30',
              requestHash: hashCanonicalizedBody({
                talent_record_id: 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa',
                scope: 'contacting',
                captured_method: 'recruiter_capture',
                consent_version: 'v1',
                occurred_at: '2026-05-25T10:00:00.000Z',
              }),
              responseStatus: 201,
              responseBody: { event: { talent_record_id: 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa', scope: 'contacting' } },
            });
          });
        },

      // --- POST /v1/consent/revoke (formal replay) ---
      'an idempotency key has been recorded with a prior consent-revoke response':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedIdempotencyKey(c, {
              id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f99',
              key: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1d31',
              requestHash: hashCanonicalizedBody({
                talent_record_id: 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa',
                scope: 'contacting',
                captured_method: 'recruiter_capture',
                consent_version: 'v1',
                occurred_at: '2026-05-25T11:00:00.000Z',
              }),
              responseStatus: 201,
              responseBody: { event: { talent_record_id: 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa', scope: 'contacting' } },
            });
          });
        },

      // ===== END M5 PR-9 §4.2 state-handlers =====

      // -- /v1/consent/state ---------------------------------------------
      'a talent with 4 consent scopes granted; cross_tenant_visibility not granted':
        async () => {
          // §4.3 + Amendment v1.1 §2.4 (Class D) — seed one grant per
          // scope EXCEPT cross_tenant_visibility. Decision D returns
          // granted for the 4 seeded scopes; cross_tenant_visibility
          // returns no_grant (no events) per the always-5-scopes shape.
          // computed_at + scopes[0..3].granted_at are matchered (regex);
          // scopes[4] is exact-match for the no_grant + null pattern.
          await withClient(async (c) => {
            await resetAllRows(c);
            const scopes = [
              'profile_storage',
              'resume_processing',
              'matching',
              'contacting',
            ] as const;
            let idx = 0;
            for (const scope of scopes) {
              idx += 1;
              await seedConsentEvent(c, {
                id: `0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f0${idx}`,
                scope,
                action: 'granted',
                occurredAt: '2026-04-01T10:00:00.000Z',
                expiresAt: null,
              });
            }
          });
        },
      'a recruiter token': async () => {
        // PR-8 §4.7 — pre-DB validation path (malformed job_id → 400
        // INVALID_REQUEST). The recruiter JWT injected by requestFilter
        // satisfies JwtAuthGuard + the consumer_type check; the UUID
        // assertion fires before any repository call.
        await withClient((c) => resetAllRows(c));
      },
      // ===== Portal P1 PR-2a portal-thin (OPEN-4 chain, minimal-green) =====
      'a portal user with no records exists': async () => {
        // Portal P1 PR-2a → ATI-SEP-1 A4 (GAP-PORTAL-ID-1) — seed a PortalUser (id =
        // portalJwt sub). The legacy OPEN-4 chain is retired, so the session resolves
        // no talent: every records / consent / verification / dispute route answers
        // the uniform 404 NOT_AVAILABLE. The RTBF grave-confirm still reads this
        // PortalUser's email (the mismatch interaction).
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedPortalUserWithNoRecords(c);
        });
      },
      'the platform notice registry is available': async () => {
        // Portal P4a (§PR-1.1, D-5) — GET /v1/portal/notice is PUBLIC + STATIC
        // (a guardless sibling controller rendering the current notice-texts
        // version). No auth, no DB: nothing to seed. The registry is compiled in.
      },
      'a recruiter token (non-portal consumer)': async () => {
        // PR-9 §4.8 — 403 INSUFFICIENT_PERMISSIONS via recruiter token
        // hitting portal endpoint. No data seeding required; the
        // controller's per-route check rejects before any service call.
        await withClient((c) => resetAllRows(c));
      },
      'an ingestion-consumer token (non-portal)': async () => {
        // PR-9 §4.8 — same as above, ingestion variant. The request
        // filter rewrites 'Bearer eyJfake.ingestion.token' to ingestionJwt.
        await withClient((c) => resetAllRows(c));
      },
      'a portal-consumer token (not recruiter)': async () => {
        // PR-8 §4.7 — the request-filter rewrites the literal
        // 'Bearer eyJfake.portal.token' to portalJwt (consumer_type=portal);
        // the controller's per-route check returns 403
        // INSUFFICIENT_PERMISSIONS before any repository call.
        await withClient((c) => resetAllRows(c));
      },
      // ===== M4 PR-5 §4.10 override-create (3 interactions) =====
      'a recruiter has authenticated and an active examination exists': async () => {
        // PR-5 §4.10 — happy + invalid-type interactions share this
        // state. Seed an active TalentJobExamination matching the
        // consumer test's EXAM_ID_ACTIVE constant and capture the
        // pre-execution row hash for state-isolation verification in
        // afterEach.
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedOverrideFixture(c, {
            examinationExists: true,
            examinationActive: true,
            examinationId: '55550000-0000-7000-8000-0000000f0001',
            talentId: 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa',
            jobId: 'cccccccc-cccc-7ccc-8ccc-cccccccccccc',
          });
        });
      },
      'a recruiter has authenticated': async () => {
        // PR-5 §4.10 — NOT_FOUND interaction. No examination seeded;
        // the controller's repository call into createOverride finds
        // null and refuses with 404 NOT_FOUND. No pre-hash captured
        // (the row doesn't exist, so state-isolation is trivially
        // satisfied).
        await withClient((c) => resetAllRows(c));
      },
      // ===== M5 PR-8b2 §4.12 + recovery (3 new endpoints × 3 interactions = 9) =====
      // Pact consumer interactions for /mark-ready, /submit-to-client, /confirm-ats
      // use these `given(...)` strings. Each handler does a fast direct
      // INSERT of TalentSubmittalRecord rows in the requested pre-state
      // (no chain walks, no Requisition/Examination/EvidencePackage
      // seeds — these endpoints don't traverse cross-schema FKs).
      // The "in created state" key is shared across 3 invalid-state
      // interactions (mark-ready/submit-to-client/confirm-ats invalid-
      // state tests); the handler seeds all 3 expected submittal_ids.
      'a recruiter has authenticated and a TalentSubmittalRecord in created state exists for the tenant':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedSubmittalRowFast(c, {
              submittalId: '99990000-0000-7000-8000-000000000952',
              evidencePackageId: '99990000-0000-7000-8000-000000001052',
              examinationId: '11110000-0000-7000-8000-0000000e00b2',
              talentId: 'aaaaaaaa-0000-7000-8000-0000000a7052',
              jobId: 'cccccccc-0000-7000-8000-0000000c7052',
              state: 'created',
            });
            await seedSubmittalRowFast(c, {
              submittalId: '99990000-0000-7000-8000-000000000962',
              evidencePackageId: '99990000-0000-7000-8000-000000001062',
              examinationId: '11110000-0000-7000-8000-0000000e00b3',
              talentId: 'aaaaaaaa-0000-7000-8000-0000000a7062',
              jobId: 'cccccccc-0000-7000-8000-0000000c7062',
              state: 'created',
            });
            await seedSubmittalRowFast(c, {
              submittalId: '99990000-0000-7000-8000-000000000972',
              evidencePackageId: '99990000-0000-7000-8000-000000001072',
              examinationId: '11110000-0000-7000-8000-0000000e00b4',
              talentId: 'aaaaaaaa-0000-7000-8000-0000000a7072',
              jobId: 'cccccccc-0000-7000-8000-0000000c7072',
              state: 'created',
            });
          });
        },
      'a recruiter has authenticated and a TalentSubmittalRecord in handoff_draft state exists for the tenant':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedSubmittalRowFast(c, {
              submittalId: '99990000-0000-7000-8000-000000000951',
              evidencePackageId: '99990000-0000-7000-8000-000000001051',
              examinationId: '11110000-0000-7000-8000-0000000e00a1',
              talentId: 'aaaaaaaa-0000-7000-8000-0000000a7051',
              jobId: 'cccccccc-0000-7000-8000-0000000c7051',
              state: 'handoff_draft',
            });
          });
        },
      'a recruiter has authenticated and the submittal-mark-ready target does not exist for the tenant':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
          });
        },
      'a recruiter has authenticated and a TalentSubmittalRecord in ready_for_review state exists for the tenant':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedSubmittalRowFast(c, {
              submittalId: '99990000-0000-7000-8000-000000000961',
              evidencePackageId: '99990000-0000-7000-8000-000000001061',
              examinationId: '11110000-0000-7000-8000-0000000e00a2',
              talentId: 'aaaaaaaa-0000-7000-8000-0000000a7061',
              jobId: 'cccccccc-0000-7000-8000-0000000c7061',
              state: 'ready_for_review',
            });
          });
        },
      'a recruiter has authenticated and the submittal-submit-to-client target does not exist for the tenant':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
          });
        },
      'a recruiter has authenticated and a TalentSubmittalRecord in submitted_to_client state exists for the tenant':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedSubmittalRowFast(c, {
              submittalId: '99990000-0000-7000-8000-000000000971',
              evidencePackageId: '99990000-0000-7000-8000-000000001071',
              examinationId: '11110000-0000-7000-8000-0000000e00a3',
              talentId: 'aaaaaaaa-0000-7000-8000-0000000a7071',
              jobId: 'cccccccc-0000-7000-8000-0000000c7071',
              state: 'submitted_to_client',
            });
          });
        },
      'a recruiter has authenticated and the submittal-confirm-ats target does not exist for the tenant':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
          });
        },
      'a talent with profile granted and contacting revoked': async () => {
        // §4.3 — profile_storage granted (status: granted); contacting
        // granted then revoked (Decision D: revoked). Remaining 3 scopes
        // return no_grant by Decision D.
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedConsentEvent(c, {
            id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f10',
            scope: 'profile_storage',
            action: 'granted',
            occurredAt: '2026-04-01T10:00:00.000Z',
            expiresAt: null,
          });
          await seedConsentEvent(c, {
            id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f11',
            scope: 'contacting',
            action: 'granted',
            occurredAt: '2026-04-01T11:00:00.000Z',
            expiresAt: null,
          });
          await seedConsentEvent(c, {
            id: '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1f12',
            scope: 'contacting',
            action: 'revoked',
            occurredAt: '2026-04-15T14:22:00.000Z',
            expiresAt: null,
          });
        });
      },

      // ===============================================================
      // PC-1 — ats-web selection domain state handlers (17). NEW live
      // handlers; the dead ats-thin selection handlers above are left
      // untouched (distinct given strings → they stay unexercised).
      // ===============================================================

      // -- shared read/mutate fixture: selection in surfaced state.
      // Serves: list-happy, get-happy, transitions-happy (surfaced ->
      // evaluated), transitions-illegal (surfaced -> engaged), draft-
      // illegal + send-illegal (surfaced cannot reach awaiting_response).
      'an ats-web recruiter and an selection in surfaced state exist for the talent':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebSelectionBasics(c);
            await seedAtsWebSelection(c, { id: ATSW_SURFACED_ID, state: 'surfaced' });
          });
        },

      // -- selection in responded state + prior outreach_sent event.
      // Serves: conversation-happy (responded -> in_conversation) and
      // response-illegal (ref resolves, then state guard 422s because
      // responded cannot -> responded).
      'an ats-web recruiter and an selection in responded state with a prior outreach_sent event exist':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebSelectionBasics(c);
            await seedAtsWebSelection(c, { id: ATSW_RESPONDED_ID, state: 'responded' });
            await seedAtsWebSelectionEvent(c, {
              id: ATSW_OUTREACH_SENT_EVENT_ID,
              selectionId: ATSW_RESPONDED_ID,
              eventType: 'outreach_sent',
              payload: ATSW_SENT_PAYLOAD,
            });
          });
        },

      // -- selection in engaged state (conversation-illegal: engaged is
      // not responded → 422).
      'an ats-web recruiter and an selection in engaged state exist':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebSelectionBasics(c);
            await seedAtsWebSelection(c, { id: ATSW_ENGAGED_ID, state: 'engaged' });
          });
        },

      // -- selection in awaiting_response + prior outreach_sent event
      // (response-happy: awaiting_response -> responded, ref resolves).
      'an ats-web recruiter and an selection in awaiting_response state with a prior outreach_sent event exist':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebSelectionBasics(c);
            await seedAtsWebSelection(c, { id: ATSW_AWAITING_ID, state: 'awaiting_response' });
            await seedAtsWebSelectionEvent(c, {
              id: ATSW_OUTREACH_SENT_EVENT_ID,
              selectionId: ATSW_AWAITING_ID,
              eventType: 'outreach_sent',
              payload: ATSW_SENT_PAYLOAD,
            });
          });
        },

      // -- selection with a recorded event (events-happy).
      'an ats-web recruiter and an selection with a recorded event exist':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebSelectionBasics(c);
            await seedAtsWebSelection(c, { id: ATSW_EVENTS_ID, state: 'awaiting_response' });
            await seedAtsWebSelectionEvent(c, {
              id: '00000000-0000-7000-8000-b00000000004',
              selectionId: ATSW_EVENTS_ID,
              eventType: 'outreach_sent',
              payload: ATSW_SENT_PAYLOAD,
            });
          });
        },

      // -- selection in engaged state + contacting consent (draft-happy:
      // soft consent check passes, no consent_warning).
      'an ats-web recruiter and an selection in engaged state with contacting consent granted exist':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebSelectionBasics(c);
            await seedAtsWebSelection(c, { id: ATSW_ENGAGED_DRAFT_ID, state: 'engaged' });
            await seedAtsWebContactingConsent(c);
          });
        },

      // -- selection in engaged state + prior outreach_drafted event +
      // contacting consent (send-happy: state gate + ref resolve +
      // binding consent gate all pass).
      'an ats-web recruiter and an selection in engaged state with a prior outreach_drafted event and contacting consent granted exist':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebSelectionBasics(c);
            await seedAtsWebSelection(c, { id: ATSW_ENGAGED_SEND_ID, state: 'engaged' });
            await seedAtsWebContactingConsent(c);
            await seedAtsWebSelectionEvent(c, {
              id: ATSW_OUTREACH_DRAFTED_EVENT_ID,
              selectionId: ATSW_ENGAGED_SEND_ID,
              eventType: 'outreach_drafted',
              payload: ATSW_DRAFTED_PAYLOAD,
            });
          });
        },

      // -- engaged + drafted event but contacting consent NOT granted
      // (send consent-403: state gate + ref resolve pass, then the binding
      // consent gate denies → 403 CONSENT_NOT_GRANTED_AT_SEND). Note the
      // ledger is non-empty (profile_storage + matching granted) so the
      // check returns 'denied', not the empty-ledger Decision K 'error'.
      'an ats-web recruiter and an selection in engaged state with a prior outreach_drafted event but contacting consent not granted exist':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebSelectionBasics(c);
            await seedAtsWebSelection(c, {
              id: ATSW_ENGAGED_SEND_NO_CONSENT_ID,
              state: 'engaged',
            });
            await seedAtsWebNoContactingConsent(c);
            await seedAtsWebSelectionEvent(c, {
              id: ATSW_OUTREACH_DRAFTED_EVENT_ID,
              selectionId: ATSW_ENGAGED_SEND_NO_CONSENT_ID,
              eventType: 'outreach_drafted',
              payload: ATSW_DRAFTED_PAYLOAD,
            });
          });
        },

      // -- idempotency replay/conflict pairs (5 endpoints × 2). Replay
      // seeds a request_hash matching the consumer body + a cached body
      // the controller returns verbatim; conflict seeds a non-matching
      // request_hash so idempotency.lookup throws 409.
      'a prior selection-transition response is cached under an Idempotency-Key':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebIdempotencyKey(c, {
              id: '00000000-0000-7000-8000-c00000000091',
              key: ATSW_K_TRANSITION_REPLAY,
              requestHash: hashCanonicalizedBody(ATSW_TRANSITION_BODY),
              responseStatus: 200,
              responseBody: { selection: atswSelectionBody(ATSW_SURFACED_ID, 'evaluated') },
            });
          });
        },
      'an Idempotency-Key was used with a different selection-transition body':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebIdempotencyKey(c, {
              id: '00000000-0000-7000-8000-c00000000092',
              key: ATSW_K_TRANSITION_CONFLICT,
              requestHash: 'pact-pc1-conflict-hash-transition',
            });
          });
        },

      'a prior response-received response is cached under an Idempotency-Key':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebIdempotencyKey(c, {
              id: '00000000-0000-7000-8000-c00000000093',
              key: ATSW_K_RESPONSE_REPLAY,
              requestHash: hashCanonicalizedBody(ATSW_RESPONSE_BODY),
              responseStatus: 200,
              responseBody: {
                selection: atswSelectionBody(ATSW_AWAITING_ID, 'responded'),
                response_event: atswEventBody(
                  '00000000-0000-7000-8000-b00000000021',
                  ATSW_AWAITING_ID,
                  'response_received',
                ),
              },
            });
          });
        },
      'an Idempotency-Key was used with a different response-received body':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebIdempotencyKey(c, {
              id: '00000000-0000-7000-8000-c00000000094',
              key: ATSW_K_RESPONSE_CONFLICT,
              requestHash: 'pact-pc1-conflict-hash-response',
            });
          });
        },

      'a prior conversation-started response is cached under an Idempotency-Key':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebIdempotencyKey(c, {
              id: '00000000-0000-7000-8000-c00000000095',
              key: ATSW_K_CONVERSATION_REPLAY,
              requestHash: hashCanonicalizedBody(ATSW_CONVERSATION_BODY),
              responseStatus: 200,
              responseBody: {
                selection: atswSelectionBody(ATSW_RESPONDED_ID, 'in_conversation'),
                conversation_event: atswEventBody(
                  '00000000-0000-7000-8000-b00000000031',
                  ATSW_RESPONDED_ID,
                  'conversation_started',
                ),
              },
            });
          });
        },
      'an Idempotency-Key was used with a different conversation-started body':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebIdempotencyKey(c, {
              id: '00000000-0000-7000-8000-c00000000096',
              key: ATSW_K_CONVERSATION_CONFLICT,
              requestHash: 'pact-pc1-conflict-hash-conversation',
            });
          });
        },

      'a prior outreach-draft response is cached under an Idempotency-Key':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebIdempotencyKey(c, {
              id: '00000000-0000-7000-8000-c00000000097',
              key: ATSW_K_DRAFT_REPLAY,
              requestHash: hashCanonicalizedBody(ATSW_DRAFT_BODY),
              responseStatus: 200,
              responseBody: {
                draft_event_id: '00000000-0000-7000-8000-b00000000041',
                draft_text: 'Mocked outreach draft for pact verification.',
                ai_draft_audit_record_id: '00000000-0000-7000-8000-b00000000042',
              },
            });
          });
        },
      'an Idempotency-Key was used with a different outreach-draft body':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebIdempotencyKey(c, {
              id: '00000000-0000-7000-8000-c00000000098',
              key: ATSW_K_DRAFT_CONFLICT,
              requestHash: 'pact-pc1-conflict-hash-draft',
            });
          });
        },

      'a prior outreach-send response is cached under an Idempotency-Key':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebIdempotencyKey(c, {
              id: '00000000-0000-7000-8000-c00000000099',
              key: ATSW_K_SEND_REPLAY,
              requestHash: hashCanonicalizedBody(ATSW_SEND_BODY),
              responseStatus: 200,
              responseBody: {
                selection: atswSelectionBody(ATSW_ENGAGED_SEND_ID, 'awaiting_response'),
                outreach_event: atswEventBody(
                  '00000000-0000-7000-8000-b00000000051',
                  ATSW_ENGAGED_SEND_ID,
                  'outreach_sent',
                ),
                delivery_id: '00000000-0000-7000-8000-b00000000052',
              },
            });
          });
        },
      'an Idempotency-Key was used with a different outreach-send body':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebIdempotencyKey(c, {
              id: '00000000-0000-7000-8000-c0000000009a',
              key: ATSW_K_SEND_CONFLICT,
              requestHash: 'pact-pc1-conflict-hash-send',
            });
          });
        },

      // ===============================================================
      // PC-2 — ats-web submittal domain state handlers (22). Dead
      // ats-thin submittal handlers above left untouched (distinct given
      // strings → they stay unexercised).
      // ===============================================================

      // -- create-happy: an entrustable examination, no submittal yet.
      'an ats-web recruiter and an entrustable examination ready for a new submittal exist':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebExamination(c, {
              examinationId: ATSW_SUB_EXAM_ID,
              tier: 'ENTRUSTABLE',
              computedAt: '2026-05-22T09:00:00.000Z',
            });
            // SW-1 — POST /v1/submittals now derives the pipeline link server-side and
            // REFUSES (SUBMITTAL_NO_LIVE_PIPELINE_EPISODE, 409) without a LIVE episode
            // for (tenant, talent, requisition). Seed one so the create precondition is
            // satisfied and the interaction returns 201 (mirrors the ready_for_review
            // live-pipeline seed below).
            await c.query(
              `INSERT INTO pipeline."Pipeline"
                 (id, tenant_id, talent_record_id, requisition_id, status)
               VALUES ($1,$2,$3,$4,'qualifying'::pipeline."PipelineStatus")`,
              ['00000000-0000-7000-8000-5b0000000001', TENANT_ID, PACT_TALENT_ID, ATSW_SUB_JOB_ID],
            );
          });
        },

      // -- the created-state fixture (entrustable, latest, with evidence).
      // Serves: find, get, evidence-package, confirm-happy, revoke-happy,
      // attestation-missing, and the mark-ready/submit-to-client/confirm-ats
      // illegal-state cases (all 422 from 'created').
      'an ats-web recruiter and a created submittal with a current entrustable examination and evidence package exist':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebSubmittalChain(c, {
              submittalId: ATSW_SUB_CREATED_ID,
              state: 'created',
              tier: 'ENTRUSTABLE',
            });
          });
        },

      // -- get NOT_FOUND: no submittal seeded.
      'an ats-web recruiter and no submittal for the id exist': async () => {
        await withClient((c) => resetAllRows(c));
      },

      // -- handoff_draft fixture (mark-ready-happy + confirm already-confirmed).
      'an ats-web recruiter and a handoff_draft submittal exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebSubmittalChain(c, {
            submittalId: ATSW_SUB_HANDOFF_ID,
            state: 'handoff_draft',
          });
        });
      },

      // -- ready_for_review fixture (submit-to-client-happy + confirm-illegal).
      'an ats-web recruiter and a ready_for_review submittal exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          // L8-B1 (v1.2 + Amendment A2) — submit-to-client now REQUIRES a linked LIVE
          // pipeline (R-REFUSAL: pipeline-less submittals are refused). Seed a live
          // pipeline for the same (tenant, requisition, talent) and associate it AT
          // INSERT (the submittal state-machine trigger rejects a post-insert
          // UPDATE), so the governed server can succeed (mirror qualifying ->
          // submitted).
          const readyPipelineId = '00000000-0000-7000-8000-5b0000000003';
          await c.query(
            `INSERT INTO pipeline."Pipeline"
               (id, tenant_id, talent_record_id, requisition_id, status)
             VALUES ($1,$2,$3,$4,'qualifying'::pipeline."PipelineStatus")`,
            [readyPipelineId, TENANT_ID, PACT_TALENT_ID, ATSW_SUB_JOB_ID],
          );
          // TI-1D-D — the send-to-ats transition now REQUIRES an explicit
          // Requisition-context resume selection (SUBMITTAL_RESUME_SELECTION_REQUIRED
          // 422 otherwise, no default fallback). Seed the working selection for the
          // same (tenant, talent, requisition) so the send freezes it onto the
          // submittal + event and the happy path returns 200.
          await c.query(
            `INSERT INTO pipeline."TalentRequisitionResume"
               (id, tenant_id, talent_record_id, requisition_id, resume_edition_id, selected_by)
             VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid)`,
            [
              '00000000-0000-7000-8000-5b00000000f3',
              TENANT_ID,
              PACT_TALENT_ID,
              ATSW_SUB_JOB_ID,
              '00000000-0000-7000-8000-5b00000000e3',
              '00000000-0000-7000-8000-5b00000000a3',
            ],
          );
          // Resume Revision Lifecycle §9 — the send transition now ALSO requires the
          // selected edition to be ACTIVE (archived/retracted →
          // SUBMITTAL_RESUME_SELECTION_INELIGIBLE 422). Seed the ACTIVE edition the
          // working selection points at so the happy-path send returns 200.
          await c.query(
            `INSERT INTO talent_evidence."TalentResumeEdition"
               (id, tenant_id, talent_id, talent_document_id, content_hash, purpose, created_at, created_by)
             VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,'pact-ready-hash',
                'GENERAL'::"talent_evidence"."TalentResumeEditionPurpose", '2026-07-01T00:00:00Z', $2::uuid)`,
            [
              '00000000-0000-7000-8000-5b00000000e3',
              TENANT_ID,
              PACT_TALENT_ID,
              '00000000-0000-7000-8000-5b00000000d3',
            ],
          );
          await seedAtsWebSubmittalChain(c, {
            submittalId: ATSW_SUB_READY_ID,
            state: 'ready_for_review',
            pipelineId: readyPipelineId,
          });
        });
      },

      // -- submitted_to_client fixture (confirm-ats-happy).
      'an ats-web recruiter and a submitted_to_client submittal exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebSubmittalChain(c, {
            submittalId: ATSW_SUB_SUBMITTED_ID,
            state: 'submitted_to_client',
          });
        });
      },

      // -- confirmed fixture (revoke-not-allowed: terminal).
      'an ats-web recruiter and a confirmed submittal exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebSubmittalChain(c, {
            submittalId: ATSW_SUB_CONFIRMED_ID,
            state: 'confirmed',
          });
        });
      },

      // -- stretch-tier fixture (confirm STRETCH_BLOCKED).
      'an ats-web recruiter and a created submittal pinned to a stretch-tier examination exist':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebSubmittalChain(c, {
              submittalId: ATSW_SUB_STRETCH_ID,
              state: 'created',
              tier: 'STRETCH',
            });
          });
        },

      // -- worth-considering-without-justification fixture (JUSTIFICATION_REQUIRED).
      'an ats-web recruiter and a created worth-considering submittal without justification exist':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebSubmittalChain(c, {
              submittalId: ATSW_SUB_WORTH_ID,
              state: 'created',
              tier: 'WORTH_CONSIDERING',
              justification: null,
            });
          });
        },

      // -- pinned-outdated fixture (a newer examination supersedes the pinned).
      'an ats-web recruiter and a created submittal whose pinned examination has been superseded by a newer one exist':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebSubmittalChain(c, {
              submittalId: ATSW_SUB_OUTDATED_ID,
              state: 'created',
              tier: 'ENTRUSTABLE',
              seedNewer: true,
            });
          });
        },

      // -- submittal idempotency replay/conflict pairs (6 endpoints × 2).
      'a prior submittal-create response is cached under an Idempotency-Key':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebIdempotencyKey(c, {
              id: '00000000-0000-7000-8000-c1000000c101',
              key: ATSW_SUB_K_CREATE_REPLAY,
              requestHash: hashCanonicalizedBody(ATSW_SUB_CREATE_BODY),
              responseStatus: 201,
              responseBody: { submittal: atswSubmittalBody(ATSW_SUB_CREATED_ID, 'created') },
            });
          });
        },
      'an Idempotency-Key was used with a different submittal-create body':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebIdempotencyKey(c, {
              id: '00000000-0000-7000-8000-c1000000c102',
              key: ATSW_SUB_K_CREATE_CONFLICT,
              requestHash: 'pact-pc2-conflict-hash-create',
            });
          });
        },
      'a prior submittal-mark-ready response is cached under an Idempotency-Key':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebIdempotencyKey(c, {
              id: '00000000-0000-7000-8000-c1000000c201',
              key: ATSW_SUB_K_MARKREADY_REPLAY,
              requestHash: hashCanonicalizedBody(ATSW_SUB_EMPTY_BODY),
              responseStatus: 200,
              responseBody: { submittal: atswSubmittalBody(ATSW_SUB_HANDOFF_ID, 'ready_for_review') },
            });
          });
        },
      'an Idempotency-Key was used with a different submittal-mark-ready body':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebIdempotencyKey(c, {
              id: '00000000-0000-7000-8000-c1000000c202',
              key: ATSW_SUB_K_MARKREADY_CONFLICT,
              requestHash: 'pact-pc2-conflict-hash-mark-ready',
            });
          });
        },
      'a prior submittal-submit-to-client response is cached under an Idempotency-Key':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebIdempotencyKey(c, {
              id: '00000000-0000-7000-8000-c1000000c301',
              key: ATSW_SUB_K_SUBMIT_REPLAY,
              requestHash: hashCanonicalizedBody(ATSW_SUB_EMPTY_BODY),
              responseStatus: 200,
              responseBody: {
                submittal: atswSubmittalBody(ATSW_SUB_READY_ID, 'submitted_to_client', {
                  confirmedAt: true,
                }),
              },
            });
          });
        },
      'an Idempotency-Key was used with a different submittal-submit-to-client body':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebIdempotencyKey(c, {
              id: '00000000-0000-7000-8000-c1000000c302',
              key: ATSW_SUB_K_SUBMIT_CONFLICT,
              requestHash: 'pact-pc2-conflict-hash-submit-to-client',
            });
          });
        },
      'a prior submittal-confirm response is cached under an Idempotency-Key':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebIdempotencyKey(c, {
              id: '00000000-0000-7000-8000-c1000000c401',
              key: ATSW_SUB_K_CONFIRM_REPLAY,
              requestHash: hashCanonicalizedBody(ATSW_SUB_ATTEST_OK),
              responseStatus: 200,
              responseBody: { submittal: atswSubmittalBody(ATSW_SUB_CREATED_ID, 'handoff_draft') },
            });
          });
        },
      'an Idempotency-Key was used with a different submittal-confirm body':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebIdempotencyKey(c, {
              id: '00000000-0000-7000-8000-c1000000c402',
              key: ATSW_SUB_K_CONFIRM_CONFLICT,
              requestHash: 'pact-pc2-conflict-hash-confirm',
            });
          });
        },
      'a prior submittal-confirm-ats response is cached under an Idempotency-Key':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebIdempotencyKey(c, {
              id: '00000000-0000-7000-8000-c1000000c501',
              key: ATSW_SUB_K_CONFIRMATS_REPLAY,
              requestHash: hashCanonicalizedBody(ATSW_SUB_EMPTY_BODY),
              responseStatus: 200,
              responseBody: {
                submittal: atswSubmittalBody(ATSW_SUB_SUBMITTED_ID, 'confirmed', {
                  confirmedAt: true,
                }),
              },
            });
          });
        },
      'an Idempotency-Key was used with a different submittal-confirm-ats body':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebIdempotencyKey(c, {
              id: '00000000-0000-7000-8000-c1000000c502',
              key: ATSW_SUB_K_CONFIRMATS_CONFLICT,
              requestHash: 'pact-pc2-conflict-hash-confirm-ats',
            });
          });
        },
      'a prior submittal-revoke response is cached under an Idempotency-Key':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebIdempotencyKey(c, {
              id: '00000000-0000-7000-8000-c1000000c601',
              key: ATSW_SUB_K_REVOKE_REPLAY,
              requestHash: hashCanonicalizedBody(ATSW_SUB_REVOKE_BODY),
              responseStatus: 200,
              responseBody: {
                submittal: atswSubmittalBody(ATSW_SUB_CREATED_ID, 'revoked', { revoked: true }),
                evidence_package_mutated: false,
              },
            });
          });
        },
      'an Idempotency-Key was used with a different submittal-revoke body':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebIdempotencyKey(c, {
              id: '00000000-0000-7000-8000-c1000000c602',
              key: ATSW_SUB_K_REVOKE_CONFLICT,
              requestHash: 'pact-pc2-conflict-hash-revoke',
            });
          });
        },

      // ===============================================================
      // PC-3 — ats-web examination domain (GET /v1/jobs/:job_id/matches).
      // Reuses seedAtsWebExamination as-is (cycle law 3, no extension).
      // ===============================================================

      // -- match-list happy (with results): active requisition
      // (job_id=ATSW_SUB_JOB_ID) + one active ranked examination →
      // findActiveReqLiveList returns a 1-row summary list.
      'an ats-web recruiter and an active requisition with a ranked examination exist':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebExamination(c, {
              examinationId: ATSW_SUB_EXAM_ID,
              tier: 'ENTRUSTABLE',
              computedAt: '2026-05-22T09:00:00.000Z',
            });
          });
        },

      // -- match-list empty-list (no active requisition → 200 empty) AND
      // malformed-job_id 400 (validates pre-repo). Both need only a
      // recruiter session over an empty match substrate.
      'an ats-web recruiter and no seeded matches exist': async () => {
        await withClient((c) => resetAllRows(c));
      },

      // ===============================================================
      // PC-4 — ats-web talent-record domain (stable CRUD subset).
      // ===============================================================

      // -- a seeded talent-record (list, paged-search, update:id target).
      'an ats-web recruiter and a talent record exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTalentRecord(c, {
            id: ATSW_TALENT_ID,
            firstName: 'Ada',
            lastName: 'Lovelace',
            tenantStatus: 'active',
            sourceChannel: 'recruiter_capture',
          });
        });
      },

      // -- create: no pre-existing record (the endpoint mints it). The 'ats'
      // entitlement + talent:create scope are set at bootstrap.
      'an ats-web recruiter can create talent records': async () => {
        await withClient((c) => resetAllRows(c));
      },

      // ===============================================================
      // PC-5a — ats-web Gate-2a desk (company + contact CRUD + D4a).
      // ===============================================================

      // -- a seeded company (list, paged-facet list, get:id, patch target;
      // also the parent for department-create, POST assignment, POST team-
      // client, and contact-create).
      'an ats-web recruiter and a company exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebCompany(c, { id: ATSW_COMPANY_ID, name: 'Acme Corp' });
        });
      },

      // -- company + one department (department-list, department-delete).
      'an ats-web recruiter and a company with a department exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebCompany(c, { id: ATSW_COMPANY_ID, name: 'Acme Corp' });
          await seedAtsWebCompanyDepartment(c, {
            id: ATSW_DEPT_ID,
            companyId: ATSW_COMPANY_ID,
            name: 'Engineering',
          });
        });
      },

      // -- create: no pre-existing company (the endpoint mints it).
      'an ats-web recruiter can create companies': async () => {
        await withClient((c) => resetAllRows(c));
      },

      // -- address-lookup with the external provider unconfigured/failing:
      // the controller swallows to a 200 degraded body ({suggestions:[]} /
      // {details:null}), never a 5xx. No seed — the AppModule boots the
      // provider disabled (no API key), so degraded is the ambient state.
      'the address-lookup provider is in degraded mode': async () => {
        await withClient((c) => resetAllRows(c));
      },

      // -- company + one user-client assignment (assignments-list, team read,
      // assignment-delete). getTeamForCompany derives member_user_ids from
      // this assignment and owner_id from the (unset) company.owner_id → null.
      'an ats-web recruiter and a company with a user assignment exist':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebCompany(c, {
              id: ATSW_COMPANY_ID,
              name: 'Acme Corp',
            });
            await seedAtsWebUserClientAssignment(c, {
              id: ATSW_ASSIGNMENT_ID,
              userId: ATSW_ASSIGN_USER_ID,
              companyId: ATSW_COMPANY_ID,
            });
          });
        },

      // -- company + one team-client ownership (team-clients-list, team-
      // client-delete). team_id is a logical ref (no identity.Team seed).
      'an ats-web recruiter and a team with a client ownership exist':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebCompany(c, {
              id: ATSW_COMPANY_ID,
              name: 'Acme Corp',
            });
            await seedAtsWebTeamClientOwnership(c, {
              id: ATSW_OWNERSHIP_ID,
              teamId: ATSW_TEAM_ID,
              companyId: ATSW_COMPANY_ID,
            });
          });
        },

      // -- a seeded contact under a company (list, paged-facet list, get:id,
      // patch target). The company is seeded so the paged company_name
      // enrichment resolves.
      'an ats-web recruiter and a contact exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebCompany(c, { id: ATSW_COMPANY_ID, name: 'Acme Corp' });
          await seedAtsWebContact(c, {
            id: ATSW_CONTACT_ID,
            companyId: ATSW_COMPANY_ID,
            firstName: 'Ada',
            lastName: 'Byron',
          });
        });
      },

      // -- CONTACTS-1 — a soft-deleted contact under a company (deleted list,
      // include_deleted read, restore target).
      'an ats-web recruiter and a deleted contact exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebCompany(c, { id: ATSW_COMPANY_ID, name: 'Acme Corp' });
          await seedAtsWebContact(c, {
            id: ATSW_CONTACT_ID,
            companyId: ATSW_COMPANY_ID,
            firstName: 'Ada',
            lastName: 'Byron',
            deletedAt: '2026-11-02T00:00:00.000Z',
          });
        });
      },

      // ===============================================================
      // PC-5b — ats-web Gate-2a desk (requisition spine + profile-confirm
      // + assignments).
      // ===============================================================

      // -- a seeded profile-less requisition (list, get:id, patch, profile-
      // read [empty DTO], profile-confirm [stamps golden_profile_id], and the
      // parent for POST assignment).
      'an ats-web recruiter and a requisition exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebRequisition(c, {
            id: ATSW_REQ_ID,
            title: 'Senior Engineer',
            companyId: ATSW_REQ_COMPANY_ID,
          });
        });
      },

      // -- create: no pre-existing requisition (the endpoint mints it).
      'an ats-web recruiter can create requisitions': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          // Company Party/Role (ADR-0032, R7) — requisition create is a CLIENT
          // workflow; seed the target company as an ACTIVE CLIENT so the
          // fail-closed guard admits the create.
          await seedAtsWebCompany(c, {
            id: ATSW_REQ_COMPANY_ID,
            name: 'Acme Corp',
          });
        });
      },

      // -- requisition + one assignment (assignments-list, assignment-delete).
      'an ats-web recruiter and a requisition with an assignment exist':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebRequisition(c, {
              id: ATSW_REQ_ID,
              title: 'Senior Engineer',
              companyId: ATSW_REQ_COMPANY_ID,
            });
            await seedAtsWebRequisitionAssignment(c, {
              id: ATSW_REQ_ASSIGNMENT_ID,
              requisitionId: ATSW_REQ_ID,
              userId: ATSW_REQ_ASSIGN_USER_ID,
            });
          });
        },

      // ===============================================================
      // PC-5c — ats-web Gate-2a desk (pipeline state machine + activity).
      // ===============================================================

      // -- a seeded pipeline at the create-state no_contact (list; the happy
      // transition no_contact->contacted; the illegal transition
      // no_contact->qualified [INVALID_PIPELINE_TRANSITION 422]).
      // D7 (LOCKED Aramo-Offer-D7-OfferPanel-Wiring v1.0) — seed a DRAFT offer
      // for the (requisition, talent) the GET /v1/offers list pact filters on.
      // resetAllRows does not touch offer."Offer"; the fixed id + ON CONFLICT
      // keeps re-runs idempotent. requisition:read:all on the verifying token ⇒
      // visibility sees it (no requisition row needed).
      'an ats-web recruiter and an offer exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await c.query(
            `INSERT INTO offer."Offer"
               (id, tenant_id, submittal_id, requisition_id, talent_record_id, state)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, 'DRAFT')
             ON CONFLICT (id) DO NOTHING`,
            [
              ATSW_OFFER_ID,
              TENANT_ID,
              ATSW_OFFER_SUBMITTAL_ID,
              ATSW_OFFER_REQ_ID,
              ATSW_OFFER_TALENT_ID,
            ],
          );
        });
      },

      'an ats-web recruiter and a pipeline exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebPipeline(c, {
            id: ATSW_PIPE_ID,
            talentRecordId: ATSW_PIPE_TALENT_ID,
            requisitionId: ATSW_PIPE_REQ_ID,
          });
          // Requisition-expander enrichment (LOCKED Aramo-Requisition-Expander-
          // Talent-Rate-Columns v1.0): seed the pipeline's talent with full
          // contact fields + a contacting GRANT so the LIST read composes the
          // five enrichment fields non-null (talent:read is on the verifying
          // recruiter token; requisition:read:all makes the row visible).
          await c.query(
            `INSERT INTO talent_record."TalentRecord"
               (id, tenant_id, first_name, last_name, tenant_status,
                source_channel, email1, phone_cell, city, state,
                work_authorization, desired_pay, created_at, updated_at)
             VALUES ($1::uuid, $2::uuid, 'Dana', 'Rivera', 'active',
                'self_signup', 'dana.rivera@example.com', '+1-512-555-0101',
                'Austin', 'TX', 'us_citizen', '$85/hr', NOW(), NOW())
             ON CONFLICT (id) DO NOTHING`,
            [ATSW_PIPE_TALENT_ID, TENANT_ID],
          );
          await c.query(
            `INSERT INTO consent."TalentConsentEvent"
               (id, talent_record_id, tenant_id, scope, action,
                captured_by_actor_id, captured_method, consent_version,
                occurred_at, expires_at, created_at)
             VALUES (gen_random_uuid(), $1::uuid, $2::uuid, 'contacting',
                'granted', NULL, 'recruiter_capture', 'v1', NOW(), NULL, NOW())`,
            [ATSW_PIPE_TALENT_ID, TENANT_ID],
          );
        });
      },

      // Recruiting-Journey §27 — a pipeline AT talent_responded, for the recruiter
      // DECISION transition pact (talent_responded -> qualifying). Advanced by a raw
      // status seed (the decision pact only needs the from-state; version stays 0),
      // never through the evidence commands.
      'an ats-web recruiter and a pipeline at talent_responded exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebPipeline(c, {
            id: ATSW_PIPE_ID,
            talentRecordId: ATSW_PIPE_TALENT_ID,
            requisitionId: ATSW_PIPE_REQ_ID,
          });
          await c.query(
            `UPDATE pipeline."Pipeline" SET status = 'talent_responded' WHERE id = $1::uuid`,
            [ATSW_PIPE_ID],
          );
        });
      },

      // Recruiting-Journey §14/§27 — a pipeline AT the `contacted` milestone. Serves two
      // interactions: (1) GET :id/journey, where the composed journey exposes
      // recruiting_available_actions=['record_talent_response'] (the FE's sole next-action
      // source); (2) POST /v1/communications/talent-responses, the recruiter-attested
      // response command that advances contacted->talent_responded through canonical
      // evidence authority. The talent row makes the journey/visibility compose; there is
      // NO prior outbound contact for the pair, so the occurred_at floor is unconstrained
      // (null floor → any past instant is accepted). version stays 0 so the response
      // command's single advance yields version 1.
      'an ats-web recruiter and a pipeline at contacted exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebPipeline(c, {
            id: ATSW_PIPE_ID,
            talentRecordId: ATSW_PIPE_TALENT_ID,
            requisitionId: ATSW_PIPE_REQ_ID,
            status: 'contacted',
          });
          await c.query(
            `INSERT INTO talent_record."TalentRecord"
               (id, tenant_id, first_name, last_name, tenant_status,
                source_channel, email1, phone_cell, city, state,
                work_authorization, desired_pay, created_at, updated_at)
             VALUES ($1::uuid, $2::uuid, 'Dana', 'Rivera', 'active',
                'self_signup', 'dana.rivera@example.com', '+1-512-555-0101',
                'Austin', 'TX', 'us_citizen', '$85/hr', NOW(), NOW())
             ON CONFLICT (id) DO NOTHING`,
            [ATSW_PIPE_TALENT_ID, TENANT_ID],
          );
        });
      },

      // Recruiting-Journey §5/§27 (email→CONTACT) — a configured microsoft_graph connection
      // + a no_contact pipeline for the (talent, requisition). The recruiter email send
      // resolves the connection by provider_key, resolves the recipient from the seeded
      // Talent's email1, sends through the faked Graph port, writes the email evidence, and
      // converges no_contact→contacted via recordContactEvidence. The connection's config
      // carries non-secret client_id/authority_tenant; the client secret is served inert by
      // the scoped secrets override (keyed to ATSW_MS_CONN_ID). version 0 → after the one
      // contact advance the episode is at contacted/version 1 (asserted only in integration).
      'an ats-web recruiter with a configured microsoft connection and a no_contact pipeline exist':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await c.query(
              `DELETE FROM integration."IntegrationConnection" WHERE tenant_id = $1::uuid`,
              [TENANT_ID],
            );
            await c.query(
              `INSERT INTO integration."IntegrationConnection"
                 (id, tenant_id, provider_key, status, secret_ref, config, version, created_at, updated_at)
               VALUES ($1::uuid, $2::uuid, 'microsoft_graph', 'configured', 'connector:v1:pact',
                 '{"client_id":"ms-client-pact","authority_tenant":"common"}'::jsonb, 0, now(), now())
               ON CONFLICT (id) DO NOTHING`,
              [ATSW_MS_CONN_ID, TENANT_ID],
            );
            await seedAtsWebPipeline(c, {
              id: ATSW_PIPE_ID,
              talentRecordId: ATSW_PIPE_TALENT_ID,
              requisitionId: ATSW_PIPE_REQ_ID,
              status: 'no_contact',
            });
            await c.query(
              `INSERT INTO talent_record."TalentRecord"
                 (id, tenant_id, first_name, last_name, tenant_status,
                  source_channel, email1, phone_cell, created_at, updated_at)
               VALUES ($1::uuid, $2::uuid, 'Dana', 'Rivera', 'active',
                  'self_signup', 'dana.rivera@example.com', '+1-512-555-0101', NOW(), NOW())
               ON CONFLICT (id) DO NOTHING`,
              [ATSW_PIPE_TALENT_ID, TENANT_ID],
            );
          });
        },

      // M365-SCHED-1 A1 — Outlook scheduling CREATE: a configured microsoft connection,
      // a LIVE pipeline episode (talent↔requisition) for the recruiting-association
      // check, and a Talent with a contactable email1 for the invitation. The consent
      // gate + Graph calendar port are faked (allow / deterministic event), so the real
      // service runs durable-op → create → persist → audit without touching Microsoft.
      'an ats-web recruiter with a configured microsoft connection, consent, and a live pipeline episode exist':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            // The REAL MeetingAssociationValidator (not overridden) requires the
            // Requisition to exist in-tenant (findStatusById) alongside the live
            // pipeline episode (findLiveEpisode) — seed it so the create verifies.
            await seedAtsWebRequisition(c, {
              id: ATSW_PIPE_REQ_ID,
              title: 'Senior Engineer',
              companyId: '00000000-0000-7000-8000-c0a000000001',
            });
            await c.query(
              `DELETE FROM integration."IntegrationConnection" WHERE tenant_id = $1::uuid`,
              [TENANT_ID],
            );
            await c.query(
              `INSERT INTO integration."IntegrationConnection"
                 (id, tenant_id, provider_key, status, secret_ref, config, version, created_at, updated_at)
               VALUES ($1::uuid, $2::uuid, 'microsoft_graph', 'configured', 'connector:v1:pact',
                 '{"client_id":"ms-client-pact","authority_tenant":"common"}'::jsonb, 0, now(), now())
               ON CONFLICT (id) DO NOTHING`,
              [ATSW_MS_CONN_ID, TENANT_ID],
            );
            await seedAtsWebPipeline(c, {
              id: ATSW_PIPE_ID,
              talentRecordId: ATSW_PIPE_TALENT_ID,
              requisitionId: ATSW_PIPE_REQ_ID,
              status: 'no_contact',
            });
            await c.query(
              `INSERT INTO talent_record."TalentRecord"
                 (id, tenant_id, first_name, last_name, tenant_status,
                  source_channel, email1, phone_cell, created_at, updated_at)
               VALUES ($1::uuid, $2::uuid, 'Dana', 'Rivera', 'active',
                  'self_signup', 'dana.rivera@example.com', '+1-512-555-0101', NOW(), NOW())
               ON CONFLICT (id) DO NOTHING`,
              [ATSW_PIPE_TALENT_ID, TENANT_ID],
            );
          });
        },

      // M365-SCHED-1 A1 — an EXISTING scheduled Outlook meeting organized by the pact
      // recruiter (for read / reschedule / cancel / list). provider_event_id + version=0
      // + initiated_by_id=recruiter so the organizer-bound CAS mutation paths run.
      'an ats-web recruiter with an existing scheduled Outlook meeting exist':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await c.query(
              `DELETE FROM integration."IntegrationConnection" WHERE tenant_id = $1::uuid`,
              [TENANT_ID],
            );
            await c.query(
              `INSERT INTO integration."IntegrationConnection"
                 (id, tenant_id, provider_key, status, secret_ref, config, version, created_at, updated_at)
               VALUES ($1::uuid, $2::uuid, 'microsoft_graph', 'configured', 'connector:v1:pact',
                 '{"client_id":"ms-client-pact","authority_tenant":"common"}'::jsonb, 0, now(), now())
               ON CONFLICT (id) DO NOTHING`,
              [ATSW_MS_CONN_ID, TENANT_ID],
            );
            await c.query(
              `INSERT INTO communications."CommunicationInteraction"
                 (id, tenant_id, channel, direction, status, integration_connection_id,
                  initiated_by_id, from_address, to_address, provider_event_id, join_reference,
                  version, started_at, ended_at, created_at, updated_at)
               VALUES ($1::uuid, $2::uuid, 'meeting', 'outbound', 'scheduled', $3::uuid,
                  $4::uuid, 'recruiter@contoso.example', 'dana.rivera@example.com', 'evt-pact-0001',
                  'https://teams.microsoft.example/l/meetup-join/pact', 0,
                  '2026-11-03T15:00:00Z', '2026-11-03T15:30:00Z', now(), now())
               ON CONFLICT (id) DO NOTHING`,
              ['00000000-0000-7000-8000-ee7100000001', TENANT_ID, ATSW_MS_CONN_ID, RECRUITER_ID],
            );
            await c.query(
              `INSERT INTO communications."CommunicationAssociation"
                 (id, tenant_id, interaction_id, subject_type, subject_id, relation_type, created_at)
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'talent_record', $4::uuid, 'subject', now()),
                 ($5::uuid, $2::uuid, $3::uuid, 'requisition', $6::uuid, 'regarding', now())
               ON CONFLICT (id) DO NOTHING`,
              [
                '00000000-0000-7000-8000-ee7100000a01',
                TENANT_ID,
                '00000000-0000-7000-8000-ee7100000001',
                ATSW_PIPE_TALENT_ID,
                '00000000-0000-7000-8000-ee7100000a02',
                ATSW_PIPE_REQ_ID,
              ],
            );
          });
        },

      // -- a pipeline with one status-history entry (create() writes no
      // history, so the row is seeded directly for the history read).
      'an ats-web recruiter and a pipeline with a status history entry exist':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebPipeline(c, {
              id: ATSW_PIPE_ID,
              talentRecordId: ATSW_PIPE_TALENT_ID,
              requisitionId: ATSW_PIPE_REQ_ID,
            });
            await seedAtsWebPipelineHistory(c, {
              id: ATSW_PIPE_HISTORY_ID,
              pipelineId: ATSW_PIPE_ID,
              statusFrom: 'no_contact',
              statusTo: 'contacted',
            });
          });
        },

      // -- create: no pre-existing pipeline (the endpoint mints it at
      // no_contact). talent_record_id/requisition_id are logical refs.
      'an ats-web recruiter can create pipelines': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          // Add Talent fails closed on an unresolved requisition (Lane2-DDR RP-1) and on
          // a Talent absent from the tenant (DDR §0/§6) — seed both so the create verifies
          // (the requisition defaults to `open`, an ADD-ALLOW lifecycle state).
          await seedAtsWebRequisition(c, {
            id: ATSW_PIPE_REQ_ID,
            title: 'Senior Engineer',
            companyId: '00000000-0000-7000-8000-c0a000000001',
          });
          await seedAtsWebTalentRecord(c, {
            id: ATSW_PIPE_TALENT_ID,
            firstName: 'Dana',
            lastName: 'Rivera',
          });
        });
      },

      // TI-1D-D — a pipeline whose talent owns ONE active resume edition (the
      // default) AND has an explicit Requisition-context selection pointing at it.
      // Exercises GET /v1/pipelines/:id/resume-edition (selection + default +
      // available_editions all populated through the real RESUME_EDITION_READER).
      'an ats-web recruiter and a pipeline with a resume selection exist':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebPipeline(c, {
              id: ATSW_PIPE_ID,
              talentRecordId: ATSW_PIPE_TALENT_ID,
              requisitionId: ATSW_PIPE_REQ_ID,
            });
            await seedAtsWebTalentRecord(c, {
              id: ATSW_PIPE_TALENT_ID,
              firstName: 'Dana',
              lastName: 'Rivera',
            });
            await seedTalentDocumentCanonical(c, {
              talentDocumentId: ATSW_PIPE_RE_DOC,
              talentId: ATSW_PIPE_TALENT_ID,
              tenantId: TENANT_ID,
              actorId: TENANT_ID,
              documentType: 'resume',
              filename: 'dana-general.pdf',
              storageRef: 'k/p',
              mimeType: 'application/pdf',
              sizeBytes: 1000,
              uploadedAt: '2026-07-01T00:00:00Z',
            });
            await c.query(
              `INSERT INTO talent_evidence."TalentResumeEdition"
                 (id, tenant_id, talent_id, talent_document_id, content_hash, purpose, created_at, created_by)
               VALUES ($2::uuid, $3::uuid, $1::uuid, $4::uuid, 'hash-p',
                  'GENERAL'::"talent_evidence"."TalentResumeEditionPurpose", '2026-07-01T00:00:00Z', $3::uuid)`,
              [ATSW_PIPE_TALENT_ID, ATSW_PIPE_RE_ED, TENANT_ID, ATSW_PIPE_RE_DOC],
            );
            await c.query(
              `INSERT INTO talent_evidence."TalentResumeDefault"
                 (id, tenant_id, talent_id, resume_edition_id, set_at, set_by)
               VALUES ('00000000-0000-7000-8000-71be000000db'::uuid, $3::uuid, $1::uuid, $2::uuid, NOW(), $3::uuid)`,
              [ATSW_PIPE_TALENT_ID, ATSW_PIPE_RE_ED, TENANT_ID],
            );
            // The explicit working selection (Layer A) for THIS requisition.
            await c.query(
              `INSERT INTO pipeline."TalentRequisitionResume"
                 (id, tenant_id, talent_record_id, requisition_id, resume_edition_id, selected_by)
               VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid)`,
              [
                ATSW_PIPE_RE_SEL,
                TENANT_ID,
                ATSW_PIPE_TALENT_ID,
                ATSW_PIPE_REQ_ID,
                ATSW_PIPE_RE_ED,
                ATSW_PIPE_RE_ACTOR,
              ],
            );
          });
        },

      // TI-1D-D — a pipeline whose talent owns ONE active, selectable resume
      // edition but has NO existing selection yet. Exercises PUT
      // /v1/pipelines/:id/resume-edition (the append-only first selection).
      'an ats-web recruiter and a pipeline with a selectable resume edition exist':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebPipeline(c, {
              id: ATSW_PIPE_ID,
              talentRecordId: ATSW_PIPE_TALENT_ID,
              requisitionId: ATSW_PIPE_REQ_ID,
            });
            await seedAtsWebTalentRecord(c, {
              id: ATSW_PIPE_TALENT_ID,
              firstName: 'Dana',
              lastName: 'Rivera',
            });
            await seedTalentDocumentCanonical(c, {
              talentDocumentId: ATSW_PIPE_RE_DOC,
              talentId: ATSW_PIPE_TALENT_ID,
              tenantId: TENANT_ID,
              actorId: TENANT_ID,
              documentType: 'resume',
              filename: 'dana-general.pdf',
              storageRef: 'k/p',
              mimeType: 'application/pdf',
              sizeBytes: 1000,
              uploadedAt: '2026-07-01T00:00:00Z',
            });
            await c.query(
              `INSERT INTO talent_evidence."TalentResumeEdition"
                 (id, tenant_id, talent_id, talent_document_id, content_hash, purpose, created_at, created_by)
               VALUES ($2::uuid, $3::uuid, $1::uuid, $4::uuid, 'hash-p',
                  'GENERAL'::"talent_evidence"."TalentResumeEditionPurpose", '2026-07-01T00:00:00Z', $3::uuid)`,
              [ATSW_PIPE_TALENT_ID, ATSW_PIPE_RE_ED, TENANT_ID, ATSW_PIPE_RE_DOC],
            );
          });
        },

      // Track 4 / T4-B2 §7 — the "no requisition openings -> REQUISITION_NO_OPENINGS
      // 409" provider state was RETIRED alongside its consumer interaction. Pipeline
      // no longer decrements requisition capacity (stored openings_available is
      // dropped; over-capacity is a representable DERIVED state, not a 409 gate), so
      // there is no full-requisition placement refusal to seed.

      // -- a seeded activity (activities list).
      'an ats-web recruiter and an activity exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebActivity(c, {
            id: ATSW_ACTIVITY_ID,
            type: 'note',
            subjectType: 'requisition',
            subjectId: ATSW_REQ_ID,
            notes: 'Kickoff call notes.',
          });
        });
      },

      // -- create: no pre-existing activity (the endpoint mints it).
      'an ats-web recruiter can create activities': async () => {
        await withClient((c) => resetAllRows(c));
      },

      // ===============================================================
      // PC-5d — ats-web Gate-2a desk (task + attachment, final increment).
      // ===============================================================

      // -- a seeded task assigned to the recruiter (my-tasks list, patch,
      // delete). assignee_id = RECRUITER_ID so the my-tasks branch (keyed to
      // authContext.sub) returns it; owner is a requisition (logical ref).
      'an ats-web recruiter and a task exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTask(c, {
            id: ATSW_TASK_ID,
            title: 'Call the lead',
            ownerType: 'requisition',
            ownerId: ATSW_TASK_OWNER_REQ_ID,
          });
        });
      },

      // -- create: no pre-existing task (the endpoint mints it). The owner
      // (requisition) is visible under requisition:read:all short-circuit.
      'an ats-web recruiter can create tasks': async () => {
        await withClient((c) => resetAllRows(c));
      },

      // -- a seeded attachment on a talent owner (list). The talent_record
      // owner row is seeded so the shape mirrors a real upload.
      'an ats-web recruiter and an attachment exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTalentRecord(c, {
            id: ATSW_ATT_TALENT_ID,
            firstName: 'Owner',
            lastName: 'Talent',
          });
          await seedAtsWebAttachment(c, {
            id: ATSW_ATT_ID,
            ownerType: 'talent',
            ownerId: ATSW_ATT_TALENT_ID,
            fileName: 'resume.pdf',
            mime: 'application/pdf',
            sizeBytes: 1024,
            storageKey: 's3://bucket/resume.pdf',
          });
        });
      },

      // -- create: the talent owner must exist (validateOwner('talent') 404s
      // otherwise); no pre-existing attachment (the endpoint mints it).
      'an ats-web recruiter can create attachments': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTalentRecord(c, {
            id: ATSW_ATT_TALENT_ID,
            firstName: 'Owner',
            lastName: 'Talent',
          });
        });
      },

      // ===============================================================
      // PC-4b — Promotion / Advisory / Sourcing (post-B3). talent_trust L2.
      // ===============================================================

      // -- detail: a live talent record (record_status='live', supersession
      // fields null).
      'an ats-web recruiter and a live talent record exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTalentRecord(c, {
            id: ATSW_DETAIL_LIVE_ID,
            firstName: 'Ada',
            lastName: 'Lovelace',
          });
        });
      },

      // ATS-QA-1 I-4 — a live TalentRecord with no education yet; the consumer
      // adds a manual entry (POST /v1/talent-records/:id/education).
      'an ats-web recruiter and a live talent record for education edit': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await resetEducationRows(c);
          await seedAtsWebTalentRecord(c, {
            id: PACT_TALENT_ID,
            firstName: 'Divya',
            lastName: 'Vasudevan',
          });
        });
      },

      // -- detail: a superseded talent record (DDR-3 — record_status=
      // 'superseded', superseded_by_record_id + superseded_at non-null).
      'an ats-web recruiter and a superseded talent record exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTalentRecord(c, {
            id: ATSW_DETAIL_SUPERSEDED_ID,
            firstName: 'Ada',
            lastName: 'Lovelace',
          });
          await c.query(
            `UPDATE talent_record."TalentRecord"
               SET record_status = 'superseded', superseded_by_record_id = $2, superseded_at = NOW()
             WHERE id = $1`,
            [ATSW_DETAIL_SUPERSEDED_ID, ATSW_SUPERSEDED_BY_ID],
          );
        });
      },

      // TALENT-INTEL-1 TI-1D-B — the field-state read model: a live record with
      // one occupied field carrying a control state + evidence provenance (city,
      // NONE) and one recruiter-cleared field with an OPEN review (work_authorization
      // EXPLICITLY_CLEARED + HOLD, PENDING_REVIEW / EVIDENCE_CONFLICT, proposed
      // US_CITIZEN). getFieldStateReadModel joins field_state ⋃ provenance; the
      // controller merges current_value from the canonical getById projection.
      'an ats-web recruiter and a talent record with field-state exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTalentRecord(c, {
            id: ATSW_FIELD_STATE_ID,
            firstName: 'Ada',
            lastName: 'Lovelace',
          });
          await c.query(
            `UPDATE talent_record."TalentRecord" SET city = 'London', work_authorization = NULL WHERE id = $1`,
            [ATSW_FIELD_STATE_ID],
          );
          await c.query(
            `INSERT INTO talent_record.talent_profile_field_state
               (id, tenant_id, talent_record_id, field_key, value_state, source_type,
                projection_policy, resolution_status, resolution_reason, proposed_value)
             VALUES
               ('00000000-0000-7000-8000-7b0000000001'::uuid, $2::uuid, $1::uuid, 'city',
                'SET', 'RECONCILED', 'AUTO', 'NONE', NULL, NULL),
               ('00000000-0000-7000-8000-7b0000000002'::uuid, $2::uuid, $1::uuid, 'work_authorization',
                'EXPLICITLY_CLEARED', 'MANUAL', 'HOLD', 'PENDING_REVIEW', 'EVIDENCE_CONFLICT', 'US_CITIZEN')`,
            [ATSW_FIELD_STATE_ID, TENANT_ID],
          );
          await c.query(
            `INSERT INTO talent_record.talent_record_field_provenance
               (id, tenant_id, talent_record_id, field_name, evidence_id)
             VALUES ('00000000-0000-7000-8000-7b0000000003'::uuid, $2::uuid, $1::uuid, 'city', $3::uuid)`,
            [ATSW_FIELD_STATE_ID, TENANT_ID, ATSW_FIELD_STATE_EV_ID],
          );
        });
      },

      // TALENT-INTEL-1 TI-1D-C — a talent with TWO coexisting resume editions,
      // each anchored to a real TalentDocument (filename/mime/uploaded_at are
      // projected from it); the default is the OLDER edition A (explicit, not
      // latest-wins). Exercises GET :id/resume-editions.
      'an ats-web recruiter and a talent with resume editions exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTalentRecord(c, { id: ATSW_RE_TALENT_ID, firstName: 'Grace', lastName: 'Hopper' });
          await seedTalentDocumentCanonical(c, {
            talentDocumentId: ATSW_RE_DOC_A, talentId: ATSW_RE_TALENT_ID, tenantId: TENANT_ID, actorId: TENANT_ID,
            documentType: 'resume', filename: 'grace-general.pdf', storageRef: 'k/a',
            mimeType: 'application/pdf', sizeBytes: 1000, uploadedAt: '2026-07-01T00:00:00Z',
          });
          await seedTalentDocumentCanonical(c, {
            talentDocumentId: ATSW_RE_DOC_B, talentId: ATSW_RE_TALENT_ID, tenantId: TENANT_ID, actorId: TENANT_ID,
            documentType: 'resume', filename: 'grace-genai.docx', storageRef: 'k/b',
            mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            sizeBytes: 2000, uploadedAt: '2026-07-05T00:00:00Z',
          });
          await c.query(
            `INSERT INTO talent_evidence."TalentResumeEdition"
               (id, tenant_id, talent_id, talent_document_id, content_hash, purpose, created_at, created_by)
             VALUES
               ($2::uuid, $3::uuid, $1::uuid, $4::uuid, 'hash-a',
                'GENERAL'::"talent_evidence"."TalentResumeEditionPurpose", '2026-07-01T00:00:00Z', $3::uuid),
               ($5::uuid, $3::uuid, $1::uuid, $6::uuid, 'hash-b',
                'CLIENT_SUBMITTAL'::"talent_evidence"."TalentResumeEditionPurpose", '2026-07-05T00:00:00Z', $3::uuid)`,
            [ATSW_RE_TALENT_ID, ATSW_RE_ED_A, TENANT_ID, ATSW_RE_DOC_A, ATSW_RE_ED_B, ATSW_RE_DOC_B],
          );
          await c.query(
            `INSERT INTO talent_evidence."TalentResumeDefault"
               (id, tenant_id, talent_id, resume_edition_id, set_at, set_by)
             VALUES ('00000000-0000-7000-8000-7e00000000da'::uuid, $3::uuid, $1::uuid, $2::uuid, NOW(), $3::uuid)`,
            [ATSW_RE_TALENT_ID, ATSW_RE_ED_A, TENANT_ID],
          );
        });
      },

      // TALENT-INTEL-1 TI-1H — a talent with ONE resume edition that has its own
      // extracted, redacted text row (GET :id/resume-editions/:editionId/text). The
      // endpoint: findById (TalentRecord) → listResumeEditionsWithDocument (the
      // edition must belong to the talent) → findResumeEditionText (the edition's
      // own talent_resume_text row). Seed all three.
      'an ats-web recruiter and a talent with a resume edition text row exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTalentRecord(c, { id: ATSW_RT_TALENT_ID, firstName: 'Ada', lastName: 'Lovelace' });
          await seedTalentDocumentCanonical(c, {
            talentDocumentId: ATSW_RT_DOC, talentId: ATSW_RT_TALENT_ID, tenantId: TENANT_ID, actorId: TENANT_ID,
            documentType: 'resume', filename: 'ada-general.pdf', storageRef: 'k/rt',
            mimeType: 'application/pdf', sizeBytes: 1200, uploadedAt: '2026-07-01T00:00:00Z',
          });
          await c.query(
            `INSERT INTO talent_evidence."TalentResumeEdition"
               (id, tenant_id, talent_id, talent_document_id, content_hash, purpose, created_at, created_by)
             VALUES
               ($2::uuid, $3::uuid, $1::uuid, $4::uuid, 'hash-rt',
                'GENERAL'::"talent_evidence"."TalentResumeEditionPurpose", '2026-07-01T00:00:00Z', $3::uuid)`,
            [ATSW_RT_TALENT_ID, ATSW_RT_ED, TENANT_ID, ATSW_RT_DOC],
          );
          await c.query(
            `INSERT INTO talent_record."talent_resume_text"
               (id, tenant_id, talent_record_id, attachment_id, storage_key, resume_edition_id,
                status, redacted_text, extracted_at)
             VALUES
               ($2::uuid, $3::uuid, $1::uuid, NULL, 'k/rt', $4::uuid,
                'extracted', 'Ada Lovelace — analytical engine, Bernoulli numbers.',
                '2026-07-01T00:00:00Z')`,
            [ATSW_RT_TALENT_ID, ATSW_RT_TEXT_ID, TENANT_ID, ATSW_RT_ED],
          );
        });
      },

      // TALENT-INTEL-1 TI-1D-C — a talent owning a resume Attachment (is_resume),
      // for the POST ingestion (the server resolves + extracts + mints doc+edition).
      'an ats-web recruiter and a talent with an owned resume attachment exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTalentRecord(c, { id: ATSW_RE_TALENT_ID, firstName: 'Grace', lastName: 'Hopper' });
          await c.query(
            `INSERT INTO attachment."Attachment"
               (id, tenant_id, owner_type, owner_id, file_name, mime, size_bytes, storage_key, is_resume)
             VALUES ($1::uuid, $2::uuid, 'talent'::"attachment"."AttachmentOwnerType", $3::uuid,
                     'grace-new.pdf', 'application/pdf', 4096, 'resumes/grace-new.pdf', true)
             ON CONFLICT (id) DO NOTHING`,
            [ATSW_RE_ATT_ID, TENANT_ID, ATSW_RE_TALENT_ID],
          );
        });
      },

      // TALENT-INTEL-1 TI-1D-C — a talent with a single resume edition (no default
      // yet), for the PUT default mutation to promote it.
      'an ats-web recruiter and a talent with a resume edition exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTalentRecord(c, { id: ATSW_RE_TALENT_ID, firstName: 'Grace', lastName: 'Hopper' });
          await seedTalentDocumentCanonical(c, {
            talentDocumentId: ATSW_RE_DOC_A, talentId: ATSW_RE_TALENT_ID, tenantId: TENANT_ID, actorId: TENANT_ID,
            documentType: 'resume', filename: 'grace.pdf', storageRef: 'k/a',
            mimeType: 'application/pdf', sizeBytes: 1000, uploadedAt: '2026-07-01T00:00:00Z',
          });
          await c.query(
            `INSERT INTO talent_evidence."TalentResumeEdition"
               (id, tenant_id, talent_id, talent_document_id, content_hash, purpose, created_at, created_by)
             VALUES ($2::uuid, $3::uuid, $1::uuid, $4::uuid, 'hash-a',
                'GENERAL'::"talent_evidence"."TalentResumeEditionPurpose", '2026-07-01T00:00:00Z', $3::uuid)`,
            [ATSW_RE_TALENT_ID, ATSW_RE_ED_A, TENANT_ID, ATSW_RE_DOC_A],
          );
        });
      },

      // TALENT-INTEL-1 TI-1F-B/C — a resume edition whose governed extraction is
      // READY_FOR_REVIEW: the ATTACHMENT ResumeExtractionDraft is bound to the
      // edition (talent + document anchor set) so the CONFIRM/REJECT routes resolve
      // it. structured_payload is a minimal grounded set (promotion is exercised;
      // an empty set would still mark ACCEPTED). Exercises POST .../confirm + /reject.
      'an ats-web recruiter and a talent with a resume edition ready for review exist':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebTalentRecord(c, { id: ATSW_RE_TALENT_ID, firstName: 'Grace', lastName: 'Hopper' });
            await seedTalentDocumentCanonical(c, {
              talentDocumentId: ATSW_RE_DOC_A, talentId: ATSW_RE_TALENT_ID, tenantId: TENANT_ID, actorId: TENANT_ID,
              documentType: 'resume', filename: 'grace.pdf', storageRef: 'k/a',
              mimeType: 'application/pdf', sizeBytes: 1000, uploadedAt: '2026-07-01T00:00:00Z',
            });
            await c.query(
              `INSERT INTO talent_evidence."TalentResumeEdition"
                 (id, tenant_id, talent_id, talent_document_id, content_hash, purpose, attachment_id, created_at, created_by)
               VALUES ($2::uuid, $3::uuid, $1::uuid, $4::uuid, 'hash-a',
                  'GENERAL'::"talent_evidence"."TalentResumeEditionPurpose", $5::uuid, '2026-07-01T00:00:00Z', $3::uuid)`,
              [ATSW_RE_TALENT_ID, ATSW_RE_ED_A, TENANT_ID, ATSW_RE_DOC_A, ATSW_RE_ATT_ID],
            );
            await c.query(
              `INSERT INTO talent_evidence."ResumeExtractionDraft"
                 (id, tenant_id, source_kind, source_ref, talent_id, talent_document_id, resume_edition_id,
                  status, structured_payload, created_at, created_by)
               VALUES ($5::uuid, $3::uuid, 'ATTACHMENT'::"talent_evidence"."ResumeExtractionDraftSourceKind",
                  $4::uuid, $1::uuid, $2::uuid, $6::uuid,
                  'READY_FOR_REVIEW'::"talent_evidence"."ResumeExtractionDraftStatus",
                  '{"skills":[{"surface_form":"Kubernetes"}],"work_history":[]}'::jsonb,
                  '2026-07-01T00:00:00Z', $3::uuid)`,
              [ATSW_RE_TALENT_ID, ATSW_RE_DOC_A, TENANT_ID, ATSW_RE_ATT_ID, ATSW_RE_DRAFT_ID, ATSW_RE_ED_A],
            );
            // The lone edition is the talent's default (the confirm/reject views
            // project is_default=true — matches the POST-create "first edition →
            // default" semantics the ats-web consumer expects).
            await c.query(
              `INSERT INTO talent_evidence."TalentResumeDefault"
                 (id, tenant_id, talent_id, resume_edition_id, set_at, set_by)
               VALUES ($4::uuid, $2::uuid, $1::uuid, $3::uuid, '2026-07-01T00:00:00Z', $2::uuid)`,
              [ATSW_RE_TALENT_ID, TENANT_ID, ATSW_RE_ED_A, ATSW_RE_DEFAULT_ID],
            );
          });
        },

      // TALENT-INTEL-1 TI-1G — a talent with one governed work-authorization
      // assertion (VISA_HOLDER, no temporal bounds) → the read surface projects it
      // as both current + history. Exercises GET :id/work-authorization.
      'an ats-web recruiter and a talent with a work-authorization assertion exist':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebTalentRecord(c, { id: ATSW_WA_TALENT_ID, firstName: 'Grace', lastName: 'Hopper' });
            await c.query(
              `INSERT INTO talent_evidence."TalentWorkAuthorization"
                 (id, talent_id, tenant_id, work_authorization_status, authorized_to_work_in,
                  visa_type, requires_sponsorship, updated_at, asserted_at,
                  effective_from, effective_to, expires_at)
               VALUES ($2::uuid, $1::uuid, $3::uuid,
                  'VISA_HOLDER'::"talent_evidence"."TalentWorkAuthorizationStatus", ARRAY[]::text[],
                  NULL, false, '2026-07-01T00:00:00Z', '2026-07-01T00:00:00Z', NULL, NULL, NULL)`,
              [ATSW_WA_TALENT_ID, ATSW_WA_ID, TENANT_ID],
            );
          });
        },

      // ===============================================================
      // ATI-SEP-1 T10 WP3b (Addendum A3 T10-3) — email verification by a
      // 6-digit one-time code, executed by Talent Intelligence (TI stub).
      // ===============================================================

      // Request happy: a live record (PACT_TALENT_ID) with a stored email1 + the
      // contacting-consent chain granted + Talent Intelligence ENABLED → the ATS
      // relays the STORED address to TI POST /v1/verifications.
      'an ats-web recruiter and a live talent record with a stored email and consent granted':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebTalentRecord(c, { id: PACT_TALENT_ID, firstName: 'Ada', lastName: 'Lovelace' });
            await c.query(`UPDATE talent_record."TalentRecord" SET email1 = $2 WHERE id = $1`, [
              PACT_TALENT_ID,
              'ada@example.com',
            ]);
            await seedAtsWebContactingConsent(c);
            await grantAtsWebIntelligence(c);
          });
          tiStub.on('POST', '/v1/verifications', (r) => {
            const b = (r.body ?? {}) as { identifier_type?: string; value?: string };
            if (b.identifier_type !== 'EMAIL' || b.value !== 'ada@example.com') {
              return tiRefusal(400, 'INVALID_REQUEST');
            }
            return {
              status: 201,
              body: {
                verification_id: ATSW_TI_VERIFICATION_ID,
                channel: 'EMAIL',
                status: 'PENDING',
                expires_at: '2026-07-10T00:10:00.000Z',
                delivery: 'QUEUED',
              },
            };
          });
        },

      // Request refused: the same record with contacting UN-granted → the consent
      // gate (before any TI call) maps to 403 VERIFICATION_CONSENT_REQUIRED.
      'an ats-web recruiter and a live talent record with consent NOT granted':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebTalentRecord(c, { id: PACT_TALENT_ID, firstName: 'Ada', lastName: 'Lovelace' });
            await c.query(`UPDATE talent_record."TalentRecord" SET email1 = $2 WHERE id = $1`, [
              PACT_TALENT_ID,
              'ada@example.com',
            ]);
            await seedAtsWebNoContactingConsent(c);
          });
        },

      // Request with TI not enabled for the tenant (no `intelligence` capability):
      // consent passes, the TI gate answers NOT_ENTITLED → 503 INTELLIGENCE_UNAVAILABLE.
      'an ats-web recruiter and a live talent record with consent granted but Talent Intelligence not enabled':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebTalentRecord(c, { id: PACT_TALENT_ID, firstName: 'Ada', lastName: 'Lovelace' });
            await c.query(`UPDATE talent_record."TalentRecord" SET email1 = $2 WHERE id = $1`, [
              PACT_TALENT_ID,
              'ada@example.com',
            ]);
            await seedAtsWebContactingConsent(c);
          });
        },

      // Per-slot status: email1 holds an address TI reports PENDING (matched by
      // TI's masked form of the normalized address); email2 is empty.
      'an ats-web recruiter and a live talent record with a pending email verification':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebTalentRecord(c, { id: PACT_TALENT_ID, firstName: 'Ada', lastName: 'Lovelace' });
            await c.query(`UPDATE talent_record."TalentRecord" SET email1 = $2 WHERE id = $1`, [
              PACT_TALENT_ID,
              'ada@example.com',
            ]);
            await grantAtsWebIntelligence(c);
          });
          tiStub.on('GET', `${tiReferencePath(TENANT_ID, PACT_TALENT_ID)}/verifications`, {
            status: 200,
            body: {
              items: [
                {
                  identifier_type: 'EMAIL',
                  value_masked: 'a***@example.com',
                  status: 'PENDING',
                  expires_at: '2026-07-10T00:10:00.000Z',
                },
              ],
            },
          });
        },

      // Public confirm: TI knows the verification id; code 123456 confirms it,
      // any other code is INVALID_CODE (attempts_remaining carried).
      'a pending email verification exists in Talent Intelligence': async () => {
        await withClient((c) => resetAllRows(c));
        tiStub.on('POST', `/v1/verifications/${ATSW_TI_VERIFICATION_ID}/confirm`, (r) => {
          const code = ((r.body ?? {}) as { code?: string }).code;
          if (code === '123456') {
            return { status: 200, body: { verification_id: ATSW_TI_VERIFICATION_ID, status: 'CONFIRMED', outcome: 'BOUND' } };
          }
          return tiRefusal(422, 'INVALID_CODE', { attempts_remaining: 4 });
        });
      },

      // Public confirm not-found: TI does not know the id (stub default 404) →
      // the ONE uniform 404 NOT_FOUND.
      'no matching email verification exists': async () => {
        await withClient((c) => resetAllRows(c));
      },

      // ===============================================================
      // ATI-SEP-1 T10 WP2 — sourcing over sourced_talent arrivals (ATS data only).
      // ===============================================================

      // Pool + drill-in: one un-promoted arrival (Grace Hopper) with a PENDING
      // SOURCED_ARRIVAL duplicate advisory against a live record.
      'an ats-web recruiter and a sourced arrival with a pending duplicate advisory exist':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebSourcedTalent(c, {
              id: ATSW_POOL_SUBJECT_ID,
              firstName: 'Grace',
              lastName: 'Hopper',
              email: 'grace@example.com',
              phone: '+15125550101',
            });
            await seedAtsWebTalentRecord(c, { id: ATSW_POOL_RECORD_ID, firstName: 'Grace', lastName: 'Hopper' });
            await seedAtsWebDuplicateAdvisory(c, {
              id: ATSW_POOL_ADVISORY_ID,
              recordAId: ATSW_POOL_RECORD_ID,
              sourcedTalentId: ATSW_POOL_SUBJECT_ID,
              status: 'PENDING_REVIEW',
            });
          });
        },

      // Promote fresh mint: an arrival with a two-part name + email + cell phone,
      // landed from a talent_direct (consent-source) ingestion payload; no link, no
      // pending advisory, no tenant duplicate → 'promoted'.
      'an ats-web recruiter and a promotable sourced arrival exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebSourcingRequisition(c);
          await seedAtsWebRawPayloadReference(c, { id: ATSW_MINT_PAYLOAD_ID, source: 'talent_direct' });
          await seedAtsWebSourcedTalent(c, {
            id: ATSW_MINT_ARRIVAL_ID,
            firstName: 'Grace',
            lastName: 'Hopper',
            email: 'grace.hopper@example.com',
            phone: '+15125550199',
            ingestionPayloadId: ATSW_MINT_PAYLOAD_ID,
          });
        });
      },

      // Promote already_promoted: the arrival already links (PROMOTED) to a record.
      'an ats-web recruiter and an already-promoted sourced arrival exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebSourcingRequisition(c);
          await seedAtsWebSourcedTalent(c, {
            id: ATSW_PROMOTED_ARRIVAL_ID,
            firstName: 'Grace',
            lastName: 'Hopper',
            email: 'grace.promoted@example.com',
            phone: '+15125550102',
          });
          await seedAtsWebTalentRecord(c, { id: ATSW_PROMOTED_TALENT_ID, firstName: 'Grace', lastName: 'Hopper' });
          await seedAtsWebSourcedArrivalLink(c, {
            sourcedTalentId: ATSW_PROMOTED_ARRIVAL_ID,
            talentRecordId: ATSW_PROMOTED_TALENT_ID,
          });
        });
      },

      // Promote deferral: a PENDING duplicate advisory names the arrival →
      // 'deferred_unresolved_identity' (200, no record minted).
      'an ats-web recruiter and a sourced arrival with a pending duplicate advisory blocking promotion exist':
        async () => {
          await withClient(async (c) => {
            await resetAllRows(c);
            await seedAtsWebSourcingRequisition(c);
            await seedAtsWebSourcedTalent(c, {
              id: ATSW_DEFER_ARRIVAL_ID,
              firstName: 'Grace',
              lastName: 'Hopper',
              email: 'grace.defer@example.com',
              phone: '+15125550103',
            });
            await seedAtsWebTalentRecord(c, { id: ATSW_DEFER_RECORD_ID, firstName: 'Grace', lastName: 'Hopper' });
            await seedAtsWebDuplicateAdvisory(c, {
              id: ATSW_DEFER_ADVISORY_ID,
              recordAId: ATSW_DEFER_RECORD_ID,
              sourcedTalentId: ATSW_DEFER_ARRIVAL_ID,
              status: 'PENDING_REVIEW',
            });
          });
        },

      // ===============================================================
      // ATI-SEP-1 T10 WP3b — the recruiter trust dossier + contradiction resolve,
      // a read-only presentation of Talent Intelligence's tenant view (TI stub).
      // ===============================================================

      // ENABLED: TI answers the record's profile (bands + facts) and evidence.
      'a talent record with a Talent Intelligence profile exists': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTalentRecord(c, { id: ATSW_DOSSIER_RECORD_ID, firstName: 'Ada', lastName: 'Lovelace' });
          await grantAtsWebIntelligence(c);
        });
        const ref = tiReferencePath(TENANT_ID, ATSW_DOSSIER_RECORD_ID);
        tiStub.on('GET', `${ref}/profile`, {
          status: 200,
          body: {
            intelligence_subject_id: ATSW_TI_SUBJECT_ID,
            access_mode: 'TENANT_SCOPED',
            facts: [
              {
                fact_type: 'CURRENT_EMPLOYER',
                fact_key: '',
                value: { employer: 'Analytical Engines' },
                state: 'RESOLVED',
                verification_status: 'DECLARED',
                corroborating_sources: 1,
                supporting_assertion_ids: [ATSW_DOSSIER_EVIDENCE_ID],
              },
              {
                fact_type: 'EMAIL',
                fact_key: 'a***@example.com',
                value: { value_masked: 'a***@example.com' },
                state: 'RESOLVED',
                verification_status: 'VERIFIED',
                corroborating_sources: 1,
                supporting_assertion_ids: [ATSW_DOSSIER_EMAIL_ASSERTION_ID],
              },
            ],
            trust: {
              identity_band: 'CORROBORATED',
              claims_band: 'SELF_ASSERTED',
              continuity_band: 'NOT_ESTABLISHED',
              eligibility_band: 'NOT_ESTABLISHED',
              open_contradiction_count: 0,
              stale_assertion_count: 0,
              has_open_dispute: false,
              single_source_only: true,
              verification_stale: false,
            },
            generated_at: '2026-07-01T00:00:00.000Z',
          },
        });
        tiStub.on('GET', `${ref}/evidence`, {
          status: 200,
          body: {
            intelligence_subject_id: ATSW_TI_SUBJECT_ID,
            access_mode: 'TENANT_SCOPED',
            assertions: [
              {
                assertion_id: ATSW_DOSSIER_EVIDENCE_ID,
                assertion_type: 'EMPLOYMENT',
                admission_class: 'A',
                payload: { employer: 'Analytical Engines', title: 'Analyst' },
                contributed_by: 'REQUESTING_TENANT',
                source_kind: 'ATS_RECORD',
                verification_status: 'DECLARED',
                status: 'VALID',
                observed_at: '2026-06-01T00:00:00.000Z',
                valid_from: '2020-01-01',
                valid_to: null,
                ai_derived: false,
                source_document_hash: null,
                history: [{ event_type: 'CREATED', from_status: null, to_status: 'VALID', at: '2026-06-01T00:00:00.000Z' }],
              },
            ],
            generated_at: '2026-07-01T00:00:00.000Z',
          },
        });
      },

      // NOT_CONFIGURED: the integration has no TI URL / credentials → the honest
      // "no assessment" head (200, never an error).
      'a talent record exists and Talent Intelligence is not configured': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTalentRecord(c, { id: ATSW_DOSSIER_EMPTY_RECORD_ID, firstName: 'Ada', lastName: 'Lovelace' });
        });
        tiConfigured.value = false;
      },

      // Resolve: TI reconciles the contradicted assertion in the tenant's view (KEEP).
      'a talent record with a standing contradiction exists': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTalentRecord(c, { id: ATSW_CONTRA_RECORD_ID, firstName: 'Ada', lastName: 'Lovelace' });
          await grantAtsWebIntelligence(c);
        });
        tiStub.on(
          'POST',
          `${tiReferencePath(TENANT_ID, ATSW_CONTRA_RECORD_ID)}/assertions/${ATSW_CONTRA_EVIDENCE_ID}/contradiction-resolution`,
          (r) => {
            const b = (r.body ?? {}) as { resolution?: string };
            return {
              status: 200,
              body: { assertion_id: ATSW_CONTRA_EVIDENCE_ID, resolution: b.resolution ?? 'KEEP', status: 'VALID', reconciled_with: [] },
            };
          },
        );
      },

      // ===============================================================
      // ATI-SEP-1 T10 WP3b (A3 T10-2) — the trust-proposal worklist (TI M-2).
      // ===============================================================

      'an open trust proposal exists': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await grantAtsWebIntelligence(c);
        });
        const view = (status: string, acted: boolean) => ({
          proposal_id: ATSW_PROP_OPEN_ID,
          external_talent_ids: [ATSW_PROP_RECORD_ID],
          kind: 'RESOLVE_CONTRADICTION',
          trigger_kind: 'OPEN_CONTRADICTION',
          status,
          assertion_id: ATSW_PROP_EVIDENCE_ID,
          assertion_type: 'EMPLOYMENT',
          identifier_type: null,
          identifier_digest: null,
          justification: null,
          action: acted ? 'CONTRADICTION_RESOLVED' : null,
          created_at: '2026-05-25T00:00:00.000Z',
          acted_at: acted ? '2026-05-26T00:00:00.000Z' : null,
        });
        tiStub.on('GET', `/v1/tenants/${TENANT_ID}/proposals`, { status: 200, body: { items: [view('OPEN', false)], next_cursor: null } });
        tiStub.on('POST', `/v1/proposals/${ATSW_PROP_OPEN_ID}/dismiss`, { status: 200, body: view('DISMISSED', false) });
        tiStub.on('POST', `/v1/proposals/${ATSW_PROP_OPEN_ID}/act`, { status: 200, body: view('ACTED', true) });
      },

      'a terminal trust proposal exists': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await grantAtsWebIntelligence(c);
        });
        tiStub.on('GET', `/v1/tenants/${TENANT_ID}/proposals`, { status: 200, body: { items: [], next_cursor: null } });
        tiStub.on('POST', `/v1/proposals/${ATSW_PROP_TERMINAL_ID}/dismiss`, tiRefusal(409, 'PROPOSAL_NOT_OPEN'));
        tiStub.on('POST', `/v1/proposals/${ATSW_PROP_TERMINAL_ID}/act`, tiRefusal(409, 'PROPOSAL_NOT_OPEN'));
      },

      // ===============================================================
      // ATI-SEP-1 T10 WP2 — within-tenant duplicate advisories (ATS data).
      // ===============================================================

      // A PENDING_REVIEW record-pair advisory (a < b) over two live records.
      'an ats-web recruiter and a pending duplicate advisory exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTalentRecord(c, { id: ATSW_ADV_RECORD_A_ID, firstName: 'Ada', lastName: 'Lovelace' });
          await seedAtsWebTalentRecord(c, { id: ATSW_ADV_RECORD_B_ID, firstName: 'Ada', lastName: 'Lovelace' });
          await seedAtsWebDuplicateAdvisory(c, {
            id: ATSW_ADV_PENDING_ID,
            recordAId: ATSW_ADV_RECORD_A_ID,
            recordBId: ATSW_ADV_RECORD_B_ID,
            status: 'PENDING_REVIEW',
          });
        });
      },

      // ===== ATI-SEP-1 T8 — the TI → ATS webhook (intelligence-webhook consumer) =====
      // An empty inbox (resetAllRows) so the signed delivery records fresh → 202.
      'the ATS accepts Talent Intelligence webhook deliveries': async () => {
        await withClient((c) => resetAllRows(c));
      },

      // An APPROVED record-pair advisory whose re-home completed (b superseded by a).
      'an ats-web recruiter and an approved duplicate advisory exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTalentRecord(c, { id: ATSW_ADV_RECORD_A_ID, firstName: 'Ada', lastName: 'Lovelace' });
          await seedAtsWebTalentRecord(c, { id: ATSW_ADV_RECORD_B_ID, firstName: 'Ada', lastName: 'Lovelace' });
          await c.query(
            `UPDATE talent_record."TalentRecord"
               SET record_status = 'superseded', superseded_by_record_id = $2, superseded_at = NOW()
             WHERE id = $1`,
            [ATSW_ADV_RECORD_B_ID, ATSW_ADV_RECORD_A_ID],
          );
          await seedAtsWebDuplicateAdvisory(c, {
            id: ATSW_ADV_APPROVED_ID,
            recordAId: ATSW_ADV_RECORD_A_ID,
            recordBId: ATSW_ADV_RECORD_B_ID,
            status: 'APPROVED',
            survivingRecordId: ATSW_ADV_RECORD_A_ID,
            supersededRecordId: ATSW_ADV_RECORD_B_ID,
            mergeCompleted: true,
          });
        });
      },

      // ===============================================================
      // PC-6 — mock-infra (resume + ai-draft). Backends mocked; no seed for
      // the mocked-only paths; profile/draft needs a visible requisition.
      // ===============================================================
      'an ats-web recruiter can start a resume flow': async () => {
        await withClient((c) => resetAllRows(c));
      },
      // Durable Async Résumé-First Talent Intake — seed TalentIntakeDraft rows for
      // the complete-upload / GET / promote-missing contracts.
      'an ats-web recruiter and an uploaded talent intake draft exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await c.query(
            `INSERT INTO talent_evidence."TalentIntakeDraft"
               (id, tenant_id, created_by, source_type, source_filename, storage_key,
                processing_status, review_status, version, created_at, updated_at)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'RESUME_UPLOAD', 'grace.pdf', 'resumes/pact-seed.pdf',
                'UPLOADED'::"talent_evidence"."TalentIntakeProcessingStatus",
                'NOT_STARTED'::"talent_evidence"."TalentIntakeReviewStatus", 0, NOW(), NOW())`,
            // G1 (actor-private drafts): created_by MUST equal the authenticating
            // principal (RECRUITER_ID, the accessJwt sub) or the owner-scoped read
            // 404s. The draft is owned by the recruiter who created it.
            ['00000000-0000-7000-8000-7a1d00000001', TENANT_ID, RECRUITER_ID],
          );
        });
      },
      'an ats-web recruiter and a ready talent intake draft exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await c.query(
            `INSERT INTO talent_evidence."TalentIntakeDraft"
               (id, tenant_id, created_by, source_type, source_filename, storage_key,
                processing_status, review_status, structured_payload, review_payload,
                version, created_at, updated_at)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'RESUME_UPLOAD', 'grace.pdf', 'resumes/pact-seed.pdf',
                'READY'::"talent_evidence"."TalentIntakeProcessingStatus",
                'IN_REVIEW'::"talent_evidence"."TalentIntakeReviewStatus",
                '{}'::jsonb,
                '{"fields":{"first_name":{"value":"Grace","origin":"RESUME_EXTRACTION"}}}'::jsonb,
                2, NOW(), NOW())`,
            // G1 — owner (created_by) === authenticating principal (RECRUITER_ID).
            ['00000000-0000-7000-8000-7a1d00000002', TENANT_ID, RECRUITER_ID],
          );
        });
      },
      'an ats-web recruiter and an intake draft missing admission fields exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await c.query(
            `INSERT INTO talent_evidence."TalentIntakeDraft"
               (id, tenant_id, created_by, source_type, source_filename, storage_key,
                processing_status, review_status, review_payload, resume_extraction_draft_id,
                version, created_at, updated_at)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'RESUME_UPLOAD', 'empty.pdf', 'resumes/pact-empty.pdf',
                'READY'::"talent_evidence"."TalentIntakeProcessingStatus",
                'IN_REVIEW'::"talent_evidence"."TalentIntakeReviewStatus",
                '{"fields":{}}'::jsonb, $4::uuid, 1, NOW(), NOW())`,
            [
              // G1 — owner (created_by) === authenticating principal (RECRUITER_ID).
              '00000000-0000-7000-8000-7a1d00000003',
              TENANT_ID,
              RECRUITER_ID,
              '00000000-0000-7000-8000-7a1d0000c001',
            ],
          );
        });
      },
      'an ats-web recruiter can draft a requisition from intake': async () => {
        await withClient((c) => resetAllRows(c));
      },
      'an ats-web recruiter and a requisition for drafting exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebRequisition(c, {
            id: ATSW_REQ_ID,
            title: 'Senior Engineer',
            companyId: ATSW_REQ_COMPANY_ID,
          });
        });
      },

      // ===============================================================
      // PC-7b — settings surface (tenant settings/profile/roles/audit/
      // domain/sites). @RequireCapability('core') + tenant:admin:* scopes.
      // ===============================================================
      'an ats-web admin and a tenant exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
        });
      },
      'an ats-web admin and tenant settings exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebTenantSetting(c, {
            key: 'compensation.display_default',
            value: 'both',
          });
          await seedAtsWebTenantSetting(c, {
            key: 'audit.financials_enabled',
            value: true,
          });
        });
      },
      'an ats-web admin and an allowed domain exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c, { allowedDomain: 'astre.example' });
        });
      },
      'an ats-web admin and audit events exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebIdentityAuditEvent(c, {
            id: '00000000-0000-7000-8000-a0d100000001',
            eventType: 'tenant.setting.updated',
            subjectId: '00000000-0000-7000-8000-000000000abc',
            createdAt: '2026-05-01T00:00:00.000Z',
          });
          await seedAtsWebIdentityAuditEvent(c, {
            id: '00000000-0000-7000-8000-a0d100000002',
            eventType: 'tenant.site.created',
            subjectId: ATSW_SITE_ID,
            createdAt: '2026-05-02T00:00:00.000Z',
          });
        });
      },
      'an ats-web admin and a site exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebSite(c, { id: ATSW_SITE_ID, name: 'Headquarters' });
        });
      },
      'an ats-web admin and an inactive site exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebSite(c, {
            id: ATSW_SITE_INACTIVE_ID,
            name: 'Closed Office',
            isActive: false,
          });
        });
      },
      'an ats-web admin and a site with a child exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebSite(c, { id: ATSW_SITE_ID, name: 'Headquarters' });
          await seedAtsWebSite(c, {
            id: ATSW_SITE_CHILD_ID,
            name: 'West Wing',
            parentSiteId: ATSW_SITE_ID,
          });
        });
      },

      // ===============================================================
      // PC-7c — identity-admin (tenant-users / teams / management-edges).
      // ===============================================================
      'an ats-web admin and a tenant user with a role exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebUser(c, { id: ATSW_USER_A, email: 'ada@astre.example', displayName: 'Ada Lovelace' });
          await seedAtsWebMembership(c, { id: ATSW_MEMBERSHIP_ID, userId: ATSW_USER_A });
          await seedAtsWebRole(c, { id: ATSW_ROLE_ID, key: 'recruiter' });
          await seedAtsWebMembershipRole(c, {
            id: '00000000-0000-7000-8000-401e0000000a',
            membershipId: ATSW_MEMBERSHIP_ID,
            roleId: ATSW_ROLE_ID,
          });
        });
      },
      'an ats-web admin can invite a tenant user': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebRole(c, { id: ATSW_ROLE_ID, key: 'recruiter' });
        });
      },
      // IC-1 PR-1 (Amendment A1 §4) — the invited email already belongs to a
      // User whose single membership is in a DIFFERENT tenant. The provider
      // must refuse with the governed 409 EMAIL_UNAVAILABLE (details {}).
      'an ats-web admin and a user owned by another tenant exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebRole(c, { id: ATSW_ROLE_ID, key: 'recruiter' });
          await c.query(
            `INSERT INTO identity."Tenant" (id, name, updated_at)
             VALUES ($1,'Other Co',NOW()) ON CONFLICT (id) DO NOTHING`,
            [ATSW_OTHER_TENANT_ID],
          );
          await seedAtsWebUser(c, {
            id: ATSW_USER_B,
            email: 'owned.elsewhere@other.example',
            displayName: 'Owned Elsewhere',
            tenantId: ATSW_OTHER_TENANT_ID,
          });
          await c.query(
            `INSERT INTO identity."UserTenantMembership"
               (id, user_id, tenant_id, is_active, invite_status, updated_at)
             VALUES ($1,$2,$3,true,'ACTIVE',NOW()) ON CONFLICT (id) DO NOTHING`,
            ['00000000-0000-7000-8000-33b000000002', ATSW_USER_B, ATSW_OTHER_TENANT_ID],
          );
        });
      },
      'an ats-web admin and an inactive tenant user exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebUser(c, { id: ATSW_USER_A, email: 'ada@astre.example', displayName: 'Ada Lovelace' });
          await seedAtsWebMembership(c, { id: ATSW_MEMBERSHIP_ID, userId: ATSW_USER_A, isActive: false });
        });
      },
      'an ats-web admin and a pending-invite tenant user exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebUser(c, { id: ATSW_USER_A, email: 'ada@astre.example', displayName: 'Ada Lovelace' });
          await seedAtsWebMembership(c, {
            id: ATSW_MEMBERSHIP_ID,
            userId: ATSW_USER_A,
            isActive: true,
            inviteStatus: 'INVITED',
          });
          await seedAtsWebInvitation(c, {
            id: '00000000-0000-7000-8000-19f100000001',
            userId: ATSW_USER_A,
            membershipId: ATSW_MEMBERSHIP_ID,
            tokenHash: 'pact-invite-token-hash-pending',
          });
        });
      },
      'an ats-web admin and a failed-invite tenant user exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebUser(c, { id: ATSW_USER_A, email: 'ada@astre.example', displayName: 'Ada Lovelace' });
          await seedAtsWebMembership(c, {
            id: ATSW_MEMBERSHIP_ID,
            userId: ATSW_USER_A,
            isActive: true,
            inviteStatus: 'FAILED',
          });
          await seedAtsWebInvitation(c, {
            id: '00000000-0000-7000-8000-19f100000002',
            userId: ATSW_USER_A,
            membershipId: ATSW_MEMBERSHIP_ID,
            tokenHash: 'pact-invite-token-hash-failed',
          });
        });
      },
      'an ats-web admin and two users exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebUser(c, { id: ATSW_USER_A, email: 'ada@astre.example', displayName: 'Ada Lovelace' });
          await seedAtsWebUser(c, { id: ATSW_USER_B, email: 'grace@astre.example', displayName: 'Grace Hopper' });
        });
      },
      'an ats-web admin and a management edge exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebUser(c, { id: ATSW_USER_A, email: 'ada@astre.example', displayName: 'Ada Lovelace' });
          await seedAtsWebUser(c, { id: ATSW_USER_B, email: 'grace@astre.example', displayName: 'Grace Hopper' });
          await seedAtsWebManagementEdge(c, { id: ATSW_EDGE_ID, managerUserId: ATSW_USER_A, reportUserId: ATSW_USER_B });
        });
      },
      'an ats-web admin and a team exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebUser(c, { id: ATSW_USER_A, email: 'ada@astre.example', displayName: 'Ada Lovelace' });
          await seedAtsWebUser(c, { id: ATSW_USER_B, email: 'grace@astre.example', displayName: 'Grace Hopper' });
          await seedAtsWebIdentityTeam(c, { id: ATSW_ITEAM_ID, name: 'Alpha Pod', ownerUserId: ATSW_USER_A });
        });
      },
      'an ats-web admin and a team with a member exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebUser(c, { id: ATSW_USER_A, email: 'ada@astre.example', displayName: 'Ada Lovelace' });
          await seedAtsWebUser(c, { id: ATSW_USER_B, email: 'grace@astre.example', displayName: 'Grace Hopper' });
          await seedAtsWebIdentityTeam(c, { id: ATSW_ITEAM_ID, name: 'Alpha Pod', ownerUserId: ATSW_USER_A });
          await seedAtsWebTeamMembership(c, { id: ATSW_TMEMBER_ID, teamId: ATSW_ITEAM_ID, userId: ATSW_USER_B });
        });
      },

      // ===============================================================
      // PC-7d — reporting + me + export + import + public invitation-accept.
      // Reporting/export/import: @RequireCapability('ats') + report/dashboard/
      // export/import:read (+ RequireSiteMatch). /me: @RequireCapability('core'),
      // no scope. POST /v1/invitations/accept: PUBLIC (no guard).
      // ===============================================================

      // Reporting reads: one tenant + a company (→ one company-metrics row +
      // non-zero dashboard tenant_counts) + a talent. recruiter-metrics always
      // returns its 4 fixed keys; company-placements has no placement → empty.
      'an ats-web recruiter and tenant reporting data exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebCompany(c, { id: ATSW_COMPANY_ID, name: 'Acme Corp' });
          await seedAtsWebTalentRecord(c, {
            id: ATSW_TALENT_ID,
            firstName: 'Ada',
            lastName: 'Lovelace',
            tenantStatus: 'active',
            sourceChannel: 'recruiter_added',
          });
        });
      },

      // T9-B1 / L2-G — a DEDICATED state for the fill-performance interaction. Kept
      // separate from the shared reporting state above because seeding a filled
      // requisition would give the company openings (breaking the company-metrics
      // `fill_rate: null` / company-placements `[]` / dashboard empty-`by_status`
      // expectations). L2-G migrated the canonical fill authority to the placement
      // spine: fill = a PlacementProcess ESTABLISHED (its created_at is the fill
      // instant), NOT a Pipeline status. A single-opening
      // requisition (default openings = 1) created 2026-05-10 with ONE established
      // PlacementProcess on 2026-05-20 → GET /v1/reports/fill-performance returns a
      // deterministic 100% fill rate, one fully-filled requisition, and a whole
      // 10-day time-to-fill (§14). Fill is a PlacementProcess fact only. Visible
      // tenant-wide via requisition:read:all.
      'an ats-web recruiter and a fully-filled requisition exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebCompany(c, { id: ATSW_COMPANY_ID, name: 'Acme Corp' });
          await seedAtsWebTalentRecord(c, {
            id: ATSW_TALENT_ID,
            firstName: 'Ada',
            lastName: 'Lovelace',
            tenantStatus: 'active',
            sourceChannel: 'recruiter_added',
          });
          await seedAtsWebRequisition(c, {
            id: ATSW_PIPE_FULL_REQ_ID,
            title: 'Filled Req',
            companyId: ATSW_COMPANY_ID,
          });
          // Pin the requisition open instant so the time-to-fill is a deterministic
          // whole number (10 days) — the consumer matches average_days by Integer type.
          await c.query(
            `UPDATE requisition."Requisition" SET created_at = '2026-05-10T00:00:00.000Z'
              WHERE id = $1 AND tenant_id = $2`,
            [ATSW_PIPE_FULL_REQ_ID, TENANT_ID],
          );
          // The CANONICAL fill fact (L2-G): one established PlacementProcess for the
          // (requisition, talent). readFillCohort reads its created_at as the fill instant.
          await c.query(
            `INSERT INTO placement."PlacementProcess"
               (id, tenant_id, submittal_id, requisition_id, talent_record_id, state, offered_at, created_at)
             VALUES ($1,$2,$3,$4,$5,'STARTED'::placement."PlacementState",
                     '2026-05-20T00:00:00.000Z', '2026-05-20T00:00:00.000Z')
             ON CONFLICT (id) DO NOTHING`,
            [
              '00000000-0000-7000-8000-f1110000000a',
              TENANT_ID,
              '00000000-0000-7000-8000-f1110000000b',
              ATSW_PIPE_FULL_REQ_ID,
              ATSW_PIPE_TALENT_ID,
            ],
          );
          // Legacy-Pipeline-Canonicalization — the retired pipeline placement-mirror
          // seed is removed; fill is a PlacementProcess fact (seeded above), and the
          // Pipeline no longer carries any placement status.
        });
      },

      // T9-B2 — a DEDICATED state for the fallthrough interaction, kept separate
      // from the shared reporting state so seeding a placement attempt cannot
      // perturb the fill_rate:null / empty-rollup sibling interactions. One
      // placement attempt that first-accepts in-window then FELL_THROUGH with a
      // canonical reason → GET /v1/reports/fallthrough over a wide window returns
      // a deterministic 100% fallthrough rate + one reason bucket (§15). Visible
      // tenant-wide via requisition:read:all; reason_detail is never exposed.
      'an ats-web recruiter and a fallen-through placement exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          const pp = '00000000-0000-7000-8000-fa1100000001';
          await c.query(
            `INSERT INTO placement."PlacementProcess"
               (id, tenant_id, submittal_id, requisition_id, talent_record_id, state, offered_at, created_at)
             VALUES ($1,$2,$3,$4,$5,'FELL_THROUGH'::placement."PlacementState", now(), '2026-05-15T00:00:00Z')
             ON CONFLICT (id) DO NOTHING`,
            [
              pp,
              TENANT_ID,
              '00000000-0000-7000-8000-fa1100000002',
              '00000000-0000-7000-8000-fa1100000003',
              '00000000-0000-7000-8000-fa1100000004',
            ],
          );
          await c.query(
            `INSERT INTO placement."PlacementProcessEvent"
               (id, tenant_id, placement_process_id, event_type, event_payload, created_at)
             VALUES ($1,$2,$3,'state_transition'::placement."PlacementEventType",
                     '{"from":"PRE_START","to":"READY_TO_START"}'::jsonb, '2026-05-15T00:00:00Z')
             ON CONFLICT (id) DO NOTHING`,
            ['00000000-0000-7000-8000-fa1100000010', TENANT_ID, pp],
          );
          await c.query(
            `INSERT INTO placement."PlacementProcessEvent"
               (id, tenant_id, placement_process_id, event_type, event_payload, reason_code, reason_label_snapshot, created_at)
             VALUES ($1,$2,$3,'state_transition'::placement."PlacementEventType",
                     '{"from":"PRE_START","to":"FELL_THROUGH"}'::jsonb, 'start_date_failed', 'Start date failed', '2026-05-20T00:00:00Z')
             ON CONFLICT (id) DO NOTHING`,
            ['00000000-0000-7000-8000-fa1100000011', TENANT_ID, pp],
          );
        });
      },

      // T9-B3 — a DEDICATED assignment-pipeline state (kept separate from the
      // fill-performance/fallthrough/shared states). Seeds placements across all
      // four live states with STARTED×3 (none / ACTIVE / ENDED — proving
      // STARTED != active + ended) plus start-date examples incl. a null
      // proposed_start_date. Visible tenant-wide via requisition:read:all.
      'an ats-web recruiter and assignment-pipeline placements exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          const AP_REQ = '00000000-0000-7000-8000-a91100000001';
          const FILL = '00000000-0000-7000-8000-a9110000ffff';
          const rows: Array<[string, string, string | null]> = [
            ['00000000-0000-7000-8000-a91100000012', 'PRE_START', '2026-07-30'],
            ['00000000-0000-7000-8000-a91100000013', 'BLOCKED', null],
            ['00000000-0000-7000-8000-a91100000014', 'READY_TO_START', '2026-06-18'],
            ['00000000-0000-7000-8000-a91100000015', 'STARTED', null],
            ['00000000-0000-7000-8000-a91100000016', 'STARTED', null],
            ['00000000-0000-7000-8000-a91100000017', 'STARTED', null],
          ];
          for (const [id, state, psd] of rows) {
            await c.query(
              `INSERT INTO placement."PlacementProcess"
                 (id, tenant_id, submittal_id, requisition_id, talent_record_id, state, offered_at, proposed_start_date)
               VALUES ($1,$2,$3,$4,$5,$6::placement."PlacementState", now(), $7::date)
               ON CONFLICT (id) DO NOTHING`,
              [id, TENANT_ID, FILL, AP_REQ, FILL, state, psd],
            );
          }
          // Bounded enrichment: one ACTIVE, one ENDED; the third STARTED has none.
          await c.query(
            `INSERT INTO placement."ContractAssignment"
               (id, tenant_id, placement_process_id, submittal_id, requisition_id, talent_record_id, started_at, provenance, lifecycle_state, company_id)
             VALUES ($1,$2,$3,$4,$5,$6, now(),'FORWARD','ACTIVE',$7) ON CONFLICT (id) DO NOTHING`,
            ['00000000-0000-7000-8000-a91100000021', TENANT_ID, '00000000-0000-7000-8000-a91100000016', FILL, AP_REQ, FILL, FILL],
          );
          await c.query(
            `INSERT INTO placement."ContractAssignment"
               (id, tenant_id, placement_process_id, submittal_id, requisition_id, talent_record_id, started_at, provenance, lifecycle_state, end_reason, ended_at, company_id)
             VALUES ($1,$2,$3,$4,$5,$6, now(),'FORWARD','ENDED','COMPLETED', now(), $7) ON CONFLICT (id) DO NOTHING`,
            ['00000000-0000-7000-8000-a91100000022', TENANT_ID, '00000000-0000-7000-8000-a91100000017', FILL, AP_REQ, FILL, FILL],
          );
        });
      },

      // T9-B4 — one commercialized ACTIVE CONTRACT assignment (STARTED placement →
      // ACTIVE ContractAssignment → a current open USD/HOURLY 80/100 rate version) so
      // the margin read returns a single USD/HOURLY group at group_margin_percent
      // 20.00. accessJwt is see-all (requisition:read:all), so the assignment is visible.
      'an ats-web recruiter and a commercialized contract assignment exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          const M_REQ = '00000000-0000-7000-8000-a91200000001';
          const M_PP = '00000000-0000-7000-8000-a91200000002';
          const M_CA = '00000000-0000-7000-8000-a91200000003';
          const M_ARV = '00000000-0000-7000-8000-a91200000004';
          const FILL = '00000000-0000-7000-8000-a9120000ffff';
          await c.query(
            `INSERT INTO placement."PlacementProcess"
               (id, tenant_id, submittal_id, requisition_id, talent_record_id, state, offered_at)
             VALUES ($1,$2,$3,$4,$5,'STARTED'::placement."PlacementState", now())
             ON CONFLICT (id) DO NOTHING`,
            [M_PP, TENANT_ID, FILL, M_REQ, FILL],
          );
          await c.query(
            `INSERT INTO placement."ContractAssignment"
               (id, tenant_id, placement_process_id, submittal_id, requisition_id, talent_record_id, started_at, provenance, lifecycle_state, company_id)
             VALUES ($1,$2,$3,$4,$5,$6, now(),'FORWARD','ACTIVE',$7) ON CONFLICT (id) DO NOTHING`,
            [M_CA, TENANT_ID, M_PP, FILL, M_REQ, FILL, FILL],
          );
          await c.query(
            `INSERT INTO placement."AssignmentRateVersion"
               (id, tenant_id, contract_assignment_id, requisition_id, talent_record_id, pay_rate_amount, bill_rate_amount, currency, rate_period, effective_from, effective_to, recorded_by, cancelled_at, change_reason)
             VALUES ($1,$2,$3,$4,$5, 80.00, 100.00, 'USD','HOURLY','2026-01-01T00:00:00Z', NULL, $6, NULL,'seed')
             ON CONFLICT (id) DO NOTHING`,
            [M_ARV, TENANT_ID, M_CA, M_REQ, FILL, FILL],
          );
        });
      },

      // /me — the authenticated recruiter (sub = RECRUITER_ID) resolves via
      // UserTenantMembership(user_id, tenant_id) → user + active roles + tenant.
      'an ats-web user with a membership and a role exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebUser(c, {
            id: RECRUITER_ID,
            email: 'recruiter@astre.example',
            displayName: 'Rita Recruiter',
          });
          await seedAtsWebMembership(c, {
            id: '00000000-0000-7000-8000-33b0000000bb',
            userId: RECRUITER_ID,
            isActive: true,
            inviteStatus: 'ACTIVE',
          });
          await seedAtsWebRole(c, { id: ATSW_ROLE_ID, key: 'recruiter' });
          await seedAtsWebMembershipRole(c, {
            id: '00000000-0000-7000-8000-4a0000000bb1',
            membershipId: '00000000-0000-7000-8000-33b0000000bb',
            roleId: ATSW_ROLE_ID,
          });
        });
      },

      // Export — text/csv of the talent_record entity. One seeded row → a
      // header + at least one data line (the pin matches the envelope, not rows).
      'an ats-web talent record exists for export': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebTalentRecord(c, {
            id: ATSW_TALENT_ID,
            firstName: 'Ada',
            lastName: 'Lovelace',
            tenantStatus: 'active',
            sourceChannel: 'recruiter_added',
          });
        });
      },

      // Import — a committed batch (GET /v1/imports list read).
      'an ats-web import batch exists': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebImportBatch(c, {
            id: ATSW_IMPORT_BATCH_ID,
            importedById: RECRUITER_ID,
            targetEntity: 'talent_record',
            sourceFilename: 'talent-2026-05.csv',
            rowCount: 3,
            successCount: 2,
            failureCount: 1,
            status: 'partially_committed',
          });
        });
      },

      // Import failures — a batch with one row-level failure.
      'an ats-web import batch with a failure exists': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebImportBatch(c, {
            id: ATSW_IMPORT_BATCH_ID,
            importedById: RECRUITER_ID,
            targetEntity: 'talent_record',
            sourceFilename: 'talent-2026-05.csv',
            rowCount: 3,
            successCount: 2,
            failureCount: 1,
            status: 'partially_committed',
          });
          await seedAtsWebImportFailure(c, {
            id: '00000000-0000-7000-8000-1fa100000001',
            importBatchId: ATSW_IMPORT_BATCH_ID,
            rowNumber: 2,
            failureReason: 'invalid email',
            offendingFields: ['email'],
            originalRowData: { first_name: 'No', last_name: 'Email', email: 'not-an-email' },
          });
        });
      },

      // Invitation-accept happy — a pending INVITED membership + an unconsumed
      // invitation whose token_hash = sha256(the consumer's raw token).base64url.
      'an ats-web pending invitation with a known token exists': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebUser(c, { id: ATSW_USER_A, email: 'newhire@astre.example', displayName: 'New Hire' });
          await seedAtsWebMembership(c, {
            id: ATSW_MEMBERSHIP_ID,
            userId: ATSW_USER_A,
            isActive: true,
            inviteStatus: 'INVITED',
          });
          const { createHash } =
            require('node:crypto') as typeof import('node:crypto');
          await seedAtsWebInvitation(c, {
            id: '00000000-0000-7000-8000-19f100000010',
            userId: ATSW_USER_A,
            membershipId: ATSW_MEMBERSHIP_ID,
            tokenHash: createHash('sha256').update('pact-accept-raw-token').digest('base64url'),
          });
        });
      },

      // Invitation-accept invalid — an empty Invitation table: any token misses
      // the hash lookup → 400 VALIDATION_ERROR details.reason = 'invalid_token'.
      'no ats-web invitation matches the token': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
        });
      },

      // Invitation-accept expired — an unconsumed invitation past expires_at →
      // 400 VALIDATION_ERROR details.reason = 'expired'.
      'an ats-web expired invitation with a known token exists': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebUser(c, { id: ATSW_USER_A, email: 'newhire@astre.example', displayName: 'New Hire' });
          await seedAtsWebMembership(c, {
            id: ATSW_MEMBERSHIP_ID,
            userId: ATSW_USER_A,
            isActive: true,
            inviteStatus: 'INVITED',
          });
          const { createHash } =
            require('node:crypto') as typeof import('node:crypto');
          await seedAtsWebInvitation(c, {
            id: '00000000-0000-7000-8000-19f100000011',
            userId: ATSW_USER_A,
            membershipId: ATSW_MEMBERSHIP_ID,
            tokenHash: createHash('sha256').update('pact-expired-raw-token').digest('base64url'),
            expired: true,
          });
        });
      },
    };

    // Request filter — rewrites the literal fake credentials the
    // consumer pacts ship into the real signed JWT, then forwards.
    //
    //   - ats-web ships `Cookie: aramo_access_token=eyJfake.access.token`
    //     → rewrite the cookie value to the production-issuer JWT.
    //   - the retired thin consumer shipped `Authorization: Bearer
    //     eyJfake.token` → rewrite to `Bearer <real JWT>`; the literal
    //     `Bearer not-a-jwt` (the 401-INVALID_TOKEN interaction) was
    //     intentionally bypassed so JwtAuthGuard rejects it. Both
    //     branches are now unexercised.
    //   - interactions that ship NO Cookie header (the PUBLIC
    //     invitation-accept + email-verification confirms) — the cookie
    //     branch is conditional on the literal substring, so it's a
    //     no-op for those.
    async function requestFilter(
      // method + url are read by the ES-2 re-signing step (always present on the
      // replayed Express request); typed here so the provider typechecks.
      req: { headers: Record<string, string | string[] | undefined>; method: string; url: string },
      _res: unknown,
      next: () => void,
    ): Promise<void> {
      // Inc-3 PR-3.7 — runs AFTER the state handler's own seeds (on a fresh
      // withClient connection — the state handlers use short-lived clients, there
      // is no persistent one here). Backfills an ACTIVE tenant ONLY when the
      // interaction seeded none (ON CONFLICT DO NOTHING never clobbers a
      // state-seeded tenant — that row stays PROVISIONED, which the write-freeze
      // interceptor lets write). Closes the null-tenant fail-closed (403
      // TENANT_CLOSED) on mutation interactions with no tenant. The ALTER guards
      // interactions with no `given` state (resetAllRows never ran).
      try {
        await withClient(async (client) => {
          await client.query(
            `ALTER TABLE identity."Tenant" ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'PROVISIONED'`,
          );
          await client.query(
            `INSERT INTO identity."Tenant" (id, name, status, is_active, updated_at)
               VALUES ($1, 'pact-write-freeze', 'ACTIVE', true, now())
             ON CONFLICT (id) DO NOTHING`,
            [TENANT_ID],
          );
        });
      } catch {
        // best-effort; a read interaction that never touches identity.Tenant is
        // unaffected either way.
      }
      const cookieHeader = req.headers['cookie'] ?? req.headers['Cookie'];
      if (
        typeof cookieHeader === 'string' &&
        cookieHeader.includes('aramo_access_token=')
      ) {
        req.headers['cookie'] = `aramo_access_token=${accessJwt}`;
      }
      const authHeader =
        req.headers['authorization'] ?? req.headers['Authorization'];
      if (
        typeof authHeader === 'string' &&
        authHeader === 'Bearer eyJfake.token'
      ) {
        req.headers['authorization'] = `Bearer ${accessJwt}`;
      } else if (
        typeof authHeader === 'string' &&
        authHeader === 'Bearer eyJfake.portal.token'
      ) {
        // M3 PR-8 §4.7 — the match-list 403 interaction ships a literal
        // portal-consumer fake token. Rewrite to a real JWT signed with
        // consumer_type='portal' so JwtAuthGuard accepts the token and the
        // controller's per-route check returns 403 INSUFFICIENT_PERMISSIONS.
        // M3 PR-9 §4.8 — also used for portal-thin happy-path interactions
        // (the controller derives talent_id from portal JWT's sub).
        req.headers['authorization'] = `Bearer ${portalJwt}`;
      } else if (
        typeof authHeader === 'string' &&
        authHeader === 'Bearer eyJfake.recruiter.token'
      ) {
        // M3 PR-9 §4.8 — portal-thin 403 interaction (recruiter token
        // hitting /v1/portal/profile). Same rewrite target as
        // 'Bearer eyJfake.token' (the canonical recruiter JWT). The
        // retired thin-consumer interactions used 'Bearer eyJfake.token'
        // via the first branch, which is now unexercised.
        req.headers['authorization'] = `Bearer ${accessJwt}`;
      } else if (
        typeof authHeader === 'string' &&
        authHeader === 'Bearer eyJfake.ingestion.token'
      ) {
        // M3 PR-9 §4.8 — portal-thin 403 interaction (ingestion token
        // hitting /v1/portal/consent).
        req.headers['authorization'] = `Bearer ${ingestionJwt}`;
      } else if (
        typeof authHeader === 'string' &&
        authHeader === 'Bearer eyJfake.noscopes.token'
      ) {
        // TR-15 B1 — the decision-log 403 refusal interaction ships a fake
        // token → rewrite to insufficientJwt (a valid session WITHOUT
        // consent:decision-log:read). RolesGuard returns 403 INSUFFICIENT_PERMISSIONS.
        req.headers['authorization'] = `Bearer ${insufficientJwt}`;
      } else if (
        typeof authHeader === 'string' &&
        authHeader === 'Bearer eyJfake.reportonly.token'
      ) {
        // T9-B4 — the margin compound-gate 403 interaction ships a fake token →
        // rewrite to reportOnlyJwt (report:read but NOT assignment:commercials:read).
        // RolesGuard on GET /v1/reports/margin returns 403 INSUFFICIENT_PERMISSIONS.
        req.headers['authorization'] = `Bearer ${reportOnlyJwt}`;
      } else if (
        typeof authHeader === 'string' &&
        authHeader === 'Bearer eyJfake.platform.token'
      ) {
        // SKILL-TAX-1F-B2 — the platform-governance happy-path interactions ship a
        // fake platform token → rewrite to platformJwt (consumer_type=platform +
        // platform:skill:read/manage). The tenant-tier tripwire interaction keeps
        // 'Bearer eyJfake.token' (recruiter → accessJwt) so the controller's
        // consumer_type==='platform' assertion returns 403.
        req.headers['authorization'] = `Bearer ${platformJwt}`;
      }
      // ES-2 — re-sign the sign-service source pull (aramo-sign-s2s-v1) with a
      // FRESH timestamp over the replayed method + path + query, so the recorded
      // (dynamic) signature is verified by the STRICT, unchanged production guard
      // (EsignServiceRequestGuard) — no tolerance weakening, no mode downgrade.
      if (req.headers[ESIGN_S2S_SIGNATURE_HEADER] !== undefined) {
        const resigned = signEsignServiceRequest({
          method: req.method,
          url: `http://pact-provider${req.url}`,
          secret: 'pact-test-esign-webhook-secret',
          nowSec: Math.floor(Date.now() / 1000),
        });
        req.headers[ESIGN_S2S_TIMESTAMP_HEADER] = resigned[ESIGN_S2S_TIMESTAMP_HEADER];
        req.headers[ESIGN_S2S_SIGNATURE_HEADER] = resigned[ESIGN_S2S_SIGNATURE_HEADER];
      }
      // E-Sign OC v2 (B8) — re-sign the generic lifecycle webhook with a FRESH
      // timestamp over the EXACT bytes the proxy forwards to the provider
      // (Buffer.from(JSON.stringify(req.body)) — see pact proxyRequest/parseBody).
      // This makes the recorded (dynamic) signature replayable against the STRICT,
      // unchanged production HMAC+timestamp check — no tolerance weakening. The
      // filter only makes the dynamic auth material replayable; accept/reject
      // crypto semantics stay covered by the dedicated verifier unit tests.
      // Gate on the esign signature header (always present on the recorded webhook)
      // — more reliable than url/method. The proxy forwards
      // Buffer.from(JSON.stringify(req.body)) (see parseBody), so we sign the same.
      const esignReq = req as unknown as { body?: unknown };
      if (req.headers['x-aramo-sign-signature'] !== undefined && esignReq.body !== undefined && esignReq.body !== null) {
        const { createHmac } = require('node:crypto') as typeof import('node:crypto');
        const forwarded = Buffer.isBuffer(esignReq.body)
          ? esignReq.body
          : Buffer.from(JSON.stringify(esignReq.body));
        const ts = String(Math.floor(Date.now() / 1000));
        const sig = createHmac('sha256', 'pact-test-esign-webhook-secret')
          .update(`${ts}.${forwarded.toString('utf8')}`)
          .digest('base64');
        req.headers['x-aramo-sign-timestamp'] = ts;
        req.headers['x-aramo-sign-signature'] = sig;
      }
      // ATI-SEP-1 T8 — the TI webhook (intelligence-webhook consumer). A recorded
      // PACT_WEBHOOK_VALID_SIGNATURE marker is replaced by a real
      // aramo-intelligence-webhook-v1 signature over the exact forwarded bytes with a
      // FRESH timestamp; any other signature is left as recorded (fresh timestamp
      // only), so the strict receiver's BAD_SIGNATURE path answers 401.
      if (req.headers['x-aramo-intelligence-signature'] !== undefined) {
        const tiReq = req as unknown as { body?: unknown };
        const forwarded = Buffer.isBuffer(tiReq.body)
          ? tiReq.body
          : Buffer.from(tiReq.body === undefined || tiReq.body === null ? '' : JSON.stringify(tiReq.body));
        const ts = String(Math.floor(Date.now() / 1000));
        req.headers['x-aramo-intelligence-timestamp'] = ts;
        if (req.headers['x-aramo-intelligence-signature'] === PACT_WEBHOOK_VALID_SIGNATURE) {
          const { createHmac } = require('node:crypto') as typeof import('node:crypto');
          req.headers['x-aramo-intelligence-signature'] = createHmac('sha256', PACT_INTELLIGENCE_WEBHOOK_SECRET)
            .update(`aramo-intelligence-webhook-v1\n${ts}\n${forwarded.toString('utf8')}`, 'utf8')
            .digest('base64');
        }
      }
      next();
    }

    it(
      'verifies all interactions from the 8 aramo-core pacts',
      async () => {
        const verifier = new Verifier({
          providerBaseUrl: `http://127.0.0.1:${port}`,
          pactUrls: [
            INGESTION_PACT,
            PROHIBITED_PACT,
            PORTAL_THIN_PACT,
            ATS_WEB_PACT,
            REQUISITION_IMPORT_PACT,
            PLATFORM_GOVERNANCE_PACT,
            ESIGN_SOURCE_PACT,
            INTELLIGENCE_WEBHOOK_PACT,
          ],
          stateHandlers,
          requestFilter: requestFilter as never,
          // M4 PR-5 §4.10 + M4 PR-7 §4.9 — composed state-isolation
          // invariant check. Runs after every interaction:
          //   1. checkOverrideStateIsolation — for any examination_id
          //      whose pre-execution hash was captured at state-handler
          //      setup time, re-read + assert byte-identity. Mismatches
          //      collected as overrideStateIsolation.violations.
          //   2. checkEvidencePackageStateIsolation — same pattern for
          //      TalentJobEvidencePackage rows seeded by the submittal-
          //      revoke state handlers (Ruling 6 refined: applies to
          //      all 4 PR-7 interactions, success + 3 refusals).
          // The composed wrapper runs both checks sequentially so a
          // single afterEach hook covers both collections.
          afterEach: async () => {
            await checkOverrideStateIsolation();
            await checkEvidencePackageStateIsolation();
          },
          logLevel: 'warn',
        });
        await verifier.verifyProvider();
        // After all interactions verify, neither state-isolation
        // collection may carry a violation. These assertions fail the
        // Pact verification explicitly on any override-induced
        // TalentJobExamination mutation OR any revoke-induced
        // TalentJobEvidencePackage mutation.
        if (overrideStateIsolation.violations.length > 0) {
          throw new Error(overrideStateIsolation.violations.join('\n'));
        }
        if (evidencePackageStateIsolation.violations.length > 0) {
          throw new Error(evidencePackageStateIsolation.violations.join('\n'));
        }
      },
      1_800_000,
    );
  },
);

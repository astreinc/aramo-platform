import { Injectable } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import { PipelineRepository, type RecruiterPipelineAction } from '@aramo/pipeline';
import {
  PipelineProviderDispositionMappingRepository,
  ExternalPipelineEpisodeIdentityRepository,
  PipelineExternalReconciliationRepository,
  PipelineExternalTransitionProvenanceRepository,
} from '@aramo/integration';

import {
  RETIRED_PROVIDER_EVIDENCE_TARGETS,
  resolveProviderEvidenceTarget,
  resolveReasonAuthority,
} from './pipeline-provider-mapping-target.js';

// L2-I (D1) — the inbound PIPELINE provider-observation reconciler-analog (apps/ats-service
// composition root; the ONLY layer permitted to hold both the integration mapping seam AND
// the governed @aramo/pipeline command — SB-7). Mirrors the ADR-0030 requisition reconciler:
//   resolve connection-scoped episode identity → resolve mapping from the ACTIVE set →
//   (unmappable / no-lineage / dual-control / illegal-from-state → record PENDING, NEVER mutate)
//   OR (external_authority EXECUTE_ACTION → governed Pipeline command → provenance).
// The command's expected_version is ALWAYS the Aramo episode version (CAS); the provider
// sequence is recorded for audit but NEVER used as expected_version (AC-4). This file is the
// ONLY status-writing path from a provider observation.

// A fixed system principal for connector-driven governed commands (audit-stable, not a user).
export const CONNECTOR_PIPELINE_SYSTEM_ACTOR_ID = '01900000-0000-7000-8000-0000000000c1';

export const PIPELINE_RECONCILE_REASON = {
  NO_EPISODE_LINEAGE: 'NO_EPISODE_LINEAGE',
  PROVIDER_TOKEN_UNMAPPABLE: 'PROVIDER_TOKEN_UNMAPPABLE',
  ILLEGAL_FROM_STATE: 'ILLEGAL_FROM_STATE',
  DUAL_CONTROL_PENDING: 'DUAL_CONTROL_PENDING',
  // Talent Lifecycle R1–R5 Impl Directive v1.2 §5.3 — the requisition's status does not
  // permit the mapped Pipeline activity (A1 AM-1 §2.2), or a transient lock / deadlock /
  // timeout conflict aborted the command with no effect (T-3). Pending, never advanced.
  REQUISITION_NOT_ADVANCEABLE: 'REQUISITION_NOT_ADVANCEABLE',
  CONCURRENT_CONFLICT: 'CONCURRENT_CONFLICT',
  // Talent Lifecycle R1–R5 Impl Directive v1.2 §7.1/§7.2(b) (S4) — a persisted RESPONSE_EVIDENCE
  // mapping is retired (Talent responded is recruiter-confirmed only); and a provider observation
  // has no durable, tenant-scoped, verified receipt written before the command, so it can never
  // ground an evidence-backed milestone. Both stay pending; the Pipeline never advances.
  RESPONSE_EVIDENCE_RETIRED: 'RESPONSE_EVIDENCE_RETIRED',
  EVIDENCE_NOT_DURABLE: 'EVIDENCE_NOT_DURABLE',
} as const;

export type PipelineObservationOutcome =
  | 'executed'
  | 'ignored'
  | 'pending_no_lineage'
  | 'pending_unmappable'
  | 'pending_illegal'
  | 'pending_dual_control'
  | 'pending_retired'
  | 'pending_not_durable';

export interface PipelineProviderObservation {
  readonly tenant_id: string;
  readonly connection_id: string;
  readonly external_episode_id: string;
  readonly external_event_id: string;
  readonly provider_token: string;
  // Provider ordering — recorded for audit, NEVER the Pipeline CAS token.
  readonly provider_sequence?: number | bigint | null;
  readonly requestId: string;
}

@Injectable()
export class PipelineProviderObservationOrchestrator {
  constructor(
    private readonly pipeline: PipelineRepository,
    private readonly mappings: PipelineProviderDispositionMappingRepository,
    private readonly identities: ExternalPipelineEpisodeIdentityRepository,
    private readonly reconciliations: PipelineExternalReconciliationRepository,
    private readonly provenance: PipelineExternalTransitionProvenanceRepository,
  ) {}

  async ingest(obs: PipelineProviderObservation): Promise<PipelineObservationOutcome> {
    const base = {
      tenant_id: obs.tenant_id,
      connection_id: obs.connection_id,
      external_event_id: obs.external_event_id,
      external_episode_id: obs.external_episode_id,
      provider_token: obs.provider_token,
    };

    // 1 — resolve the Aramo episode from connection-scoped identity. No identity → pending.
    const identity = await this.identities.resolveByExternalEpisode(obs.tenant_id, obs.connection_id, obs.external_episode_id);
    if (identity === null) {
      await this.reconciliations.recordPending({ ...base, failure_reason: PIPELINE_RECONCILE_REASON.NO_EPISODE_LINEAGE });
      return 'pending_no_lineage';
    }

    // 2 — resolve the mapping from the ACTIVE set. Unmappable → pending (never mutate).
    const mapping = await this.mappings.findByConnectionState(obs.tenant_id, obs.connection_id, obs.provider_token);
    if (mapping === null) {
      await this.reconciliations.recordPending({ ...base, failure_reason: PIPELINE_RECONCILE_REASON.PROVIDER_TOKEN_UNMAPPABLE });
      return 'pending_unmappable';
    }

    // 3 — IGNORE is a deliberate, audited no-op (no mutation, no pending).
    if (mapping.disposition === 'IGNORE') return 'ignored';

    // 4 — dual_control records intent; it does NOT auto-execute the governed command.
    if (mapping.authority_mode === 'dual_control') {
      await this.reconciliations.recordPending({ ...base, mapped_target: mapping.mapped_target, failure_reason: PIPELINE_RECONCILE_REASON.DUAL_CONTROL_PENDING });
      return 'pending_dual_control';
    }

    // 4b — v1.2 §7.1 (S4): a persisted RESPONSE_EVIDENCE mapping takes the explicit RETIRED
    // branch — pending, never advanced, never falling through to applyAction.
    if (mapping.target_kind !== 'reason' && RETIRED_PROVIDER_EVIDENCE_TARGETS.includes(mapping.mapped_target as string)) {
      await this.reconciliations.recordPending({ ...base, mapped_target: mapping.mapped_target, failure_reason: PIPELINE_RECONCILE_REASON.RESPONSE_EVIDENCE_RETIRED });
      return 'pending_retired';
    }

    // 5 — external_authority EXECUTE_ACTION → the governed Pipeline command.
    const episode = await this.pipeline.findById({ tenant_id: obs.tenant_id, id: identity.pipeline_id });
    if (episode === null) {
      await this.reconciliations.recordPending({ ...base, mapped_target: mapping.mapped_target, failure_reason: PIPELINE_RECONCILE_REASON.NO_EPISODE_LINEAGE });
      return 'pending_no_lineage';
    }

    // The CAS token is ALWAYS the Aramo episode version — NEVER obs.provider_sequence.
    const expected_version = episode.version;
    const isReason = mapping.target_kind === 'reason';
    // An EVIDENCE-backed target (CONTACT_EVIDENCE) is never a naked action and never
    // manufactured recruiter attestation; it waits for a durable receipt (below). Decision
    // edges (START_QUALIFICATION / QUALIFY) and disposition REASONS remain governed actions.
    const evidenceStage = isReason
      ? null
      : resolveProviderEvidenceTarget(mapping.mapped_target as string);
    const reason = isReason ? (mapping.mapped_target ?? undefined) : undefined;
    // The DISPOSITION command requires the reason's authority class (RECRUITER/TALENT/
    // ENGAGEMENT) — resolved from the pipeline vocabulary here (apps/ats-service).
    const authority_class = isReason && reason !== undefined ? resolveReasonAuthority(reason) : null;

    // v1.2 §7.2(b) (S4) — an evidence-backed milestone needs a DURABLE, tenant-scoped, verified
    // receipt written BEFORE the command; this ingress has none (caller-supplied input, provenance
    // written only after success), so a provider evidence observation stays PENDING and the
    // Pipeline never advances speculatively. When a durable-receipt ingress exists, the evidence
    // verifier admits it with no change to the allowlist.
    if (evidenceStage !== null) {
      await this.reconciliations.recordPending({
        ...base,
        mapped_target: mapping.mapped_target,
        current_pipeline_status: episode.status,
        failure_reason: PIPELINE_RECONCILE_REASON.EVIDENCE_NOT_DURABLE,
      });
      return 'pending_not_durable';
    }

    try {
      // Recruiter DECISION edge (START_QUALIFICATION / QUALIFY) or DISPOSITION reason.
      const action: RecruiterPipelineAction = isReason
        ? 'DISPOSITION'
        : (mapping.mapped_target as RecruiterPipelineAction);
      await this.pipeline.applyAction({
        tenant_id: obs.tenant_id,
        id: identity.pipeline_id,
        action,
        expected_version,
        changed_by_id: CONNECTOR_PIPELINE_SYSTEM_ACTOR_ID,
        requestId: obs.requestId,
        visible_requisition_ids: null,
        ...(reason === undefined ? {} : { reason }),
        ...(authority_class === null ? {} : { authority_class }),
      });
    } catch (err) {
      // Illegal-from-state / invalid reason → pending (NEVER a partial mutation).
      const code = err instanceof AramoError ? err.code : undefined;
      if (code === 'INVALID_PIPELINE_TRANSITION' || code === 'PIPELINE_DISPOSITION_REASON_INVALID') {
        await this.reconciliations.recordPending({
          ...base,
          mapped_target: mapping.mapped_target,
          current_pipeline_status: episode.status,
          failure_reason: PIPELINE_RECONCILE_REASON.ILLEGAL_FROM_STATE,
        });
        return 'pending_illegal';
      }
      // v1.2 §5.3 — a requisition-status refusal or a retryable transaction conflict is a
      // pending observation (recorded for reconciliation), never a thrown failure.
      if (code === 'REQUISITION_NOT_ADVANCEABLE' || code === 'TRANSACTION_CONFLICT_RETRYABLE') {
        await this.reconciliations.recordPending({
          ...base,
          mapped_target: mapping.mapped_target,
          current_pipeline_status: episode.status,
          failure_reason:
            code === 'REQUISITION_NOT_ADVANCEABLE'
              ? PIPELINE_RECONCILE_REASON.REQUISITION_NOT_ADVANCEABLE
              : PIPELINE_RECONCILE_REASON.CONCURRENT_CONFLICT,
        });
        return 'pending_illegal';
      }
      throw err; // a CAS conflict / infra error is not a D1 pending class — surface it
    }

    // EXECUTED — record provenance with the mapping_version + the Aramo CAS token used,
    // keeping provider_sequence a SEPARATE audit field (AC-4).
    await this.provenance.record({
      tenant_id: obs.tenant_id,
      connection_id: obs.connection_id,
      external_event_id: obs.external_event_id,
      external_episode_id: obs.external_episode_id,
      pipeline_id: identity.pipeline_id,
      mapping_version: mapping.mapping_version,
      mapped_target: mapping.mapped_target as string,
      target_kind: mapping.target_kind as string,
      aramo_expected_version: expected_version,
      provider_sequence: obs.provider_sequence ?? null,
    });
    return 'executed';
  }
}

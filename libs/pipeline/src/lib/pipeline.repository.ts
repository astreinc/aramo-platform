import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { AramoError, LOCK_TIMEOUT_SQL, LOCKED_TX_OPTIONS, rethrowTransactionConflict } from '@aramo/common';
import { insertActivityInTx } from '@aramo/activity';
import { recordAtsUsage } from '@aramo/usage-outbox';
import {
  insertPolicyDecisionRecordInTx,
  type InsertPolicyDecisionRecordInput,
} from '@aramo/policy-store';

import type { Prisma } from '../../prisma/generated/client/client.js';

import type { PipelineView } from './dto/pipeline.view.js';
import type { PipelineStatusHistoryView } from './dto/pipeline-status-history.view.js';
import type { CreatePipelineRequestDto } from './dto/create-pipeline-request.dto.js';
import {
  canTransition,
  ACTIVE_FLOW_STAGES,
  activeStageOrdinal,
  isLiveStatus,
  isEvidenceBackedStage,
  EVIDENCE_BACKED_STAGES,
  TERMINAL_STATUSES,
  RECRUITER_ACTION_TO_STATUS,
  type PipelineStatus,
  type RecruiterPipelineAction,
  type VoidReason,
} from './pipeline-state.js';
import {
  isRecruiterDispositionAuthority,
  isValidDispositionReason,
  type PipelineDispositionAuthority,
} from './pipeline-disposition.js';
import {
  QUALIFIED_TRANSITION_GUARD,
  type QualifiedTransitionGuardPort,
} from './qualified-transition-guard.port.js';
import {
  isValidInitiatedByKind,
  projectEntryProvenanceForEvent,
  type EntryProvenanceInput,
} from './pipeline-entry-provenance.js';
import { requisitionGateForTransition, requisitionPermits } from './requisition-activity-rule.js';
import { isEvidenceAdmissible } from './evidence-admissibility.js';
import {
  EVIDENCE_REFERENCE_VERIFIER,
  type EvidenceReferenceVerifierPort,
} from './evidence-reference-verifier.port.js';
import { PrismaService } from './prisma/prisma.service.js';

// §4.1 race-floor identification — a concurrent insert that lost the race on the
// LIVE-scoped partial unique surfaces a Prisma P2002 naming `Pipeline_live_episode_key`
// SPECIFICALLY. This is deliberately narrow: E6 replaces the old generic-P2002
// design, so an arbitrary uniqueness violation must NOT be swallowed here.
function isLiveEpisodeIndexViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: unknown; meta?: { target?: unknown }; message?: unknown };
  if (e.code !== 'P2002') return false;
  const target = e.meta?.target;
  const named = 'Pipeline_live_episode_key';
  const inTarget =
    (typeof target === 'string' && target.includes(named)) ||
    (Array.isArray(target) && target.some((t) => typeof t === 'string' && t.includes(named)));
  const inMessage = typeof e.message === 'string' && e.message.includes(named);
  return inTarget || inMessage;
}

// Lane 2 / L2-C — the exact-name translation of a second PipelineDisposition on
// one pipeline_id. Matches the raw-partial-index shape too: Prisma-7/PrismaPg
// surfaces the constraint at meta.driverAdapterError.cause.originalMessage, NOT
// meta.target (feedback_prisma7_p2002_driver_adapter_shape) — check both.
function isDispositionUniqueViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as {
    code?: unknown;
    meta?: {
      target?: unknown;
      driverAdapterError?: { cause?: { originalMessage?: unknown } };
    };
    message?: unknown;
  };
  if (e.code !== 'P2002') return false;
  const named = 'PipelineDisposition_pipeline_id_key';
  const target = e.meta?.target;
  const original = e.meta?.driverAdapterError?.cause?.originalMessage;
  return (
    (typeof target === 'string' && target.includes(named)) ||
    (Array.isArray(target) && target.some((t) => typeof t === 'string' && t.includes(named))) ||
    (typeof original === 'string' && original.includes(named)) ||
    (typeof e.message === 'string' && e.message.includes(named))
  );
}

// Lane 2 / L2-C — an immutable disposition written in the SAME tx as a terminal
// transition (DISPOSITION / COMPLETE). Authority + reason are validated at the
// command boundary (applyAction / complete) before this reaches the write.
export interface DispositionWriteInput {
  authority_class: PipelineDispositionAuthority;
  reason: string;
  source_provenance?: string | null;
  note?: string | null;
}

// Lane 2 / L2-D — validate + map an EntryProvenanceInput to the
// PipelineEntryProvenance create-data. `initiated_by_kind` is validated at the
// write boundary against libs/auth ACTOR_KINDS (Rule D — libs/auth owns the closed
// set, never a second DB enum). The SAME input object also enriches the
// pipeline.created event (v1.1), so the durable row and the event never diverge.
// Thrown VALIDATION_ERROR is defense-in-depth: producers pass an already-typed
// ActorKind from AuthContext, so a bad value cannot arise in normal flow.
function buildEntryProvenanceCreateData(
  tenant_id: string,
  pipeline_id: string,
  input: EntryProvenanceInput,
  requestId?: string,
) {
  if (!isValidInitiatedByKind(input.initiated_by_kind)) {
    throw new AramoError(
      'VALIDATION_ERROR',
      `Invalid initiated_by_kind for entry provenance: ${String(input.initiated_by_kind)}`,
      400,
      {
        // Controller always threads the real requestId; the sourcing path may omit.
        requestId: requestId ?? 'pipeline-entry-provenance',
        details: { field: 'initiated_by_kind', value: input.initiated_by_kind },
      },
    );
  }
  return {
    tenant_id,
    pipeline_id,
    origin_type: input.origin_type,
    source_system: input.source_system ?? null,
    source_connection_id: input.source_connection_id ?? null,
    external_object_type: input.external_object_type ?? null,
    external_object_id: input.external_object_id ?? null,
    external_event_id: input.external_event_id ?? null,
    initiated_by_kind: input.initiated_by_kind,
    initiated_by_id: input.initiated_by_id ?? null,
    observed_at: input.observed_at ?? null,
    ...(input.metadata == null
      ? {}
      : { metadata: input.metadata as unknown as Prisma.InputJsonValue }),
  };
}

// Segment 3 — the current-stage read-model shape (most-advanced ACTIVE
// membership + which req). `null` from the accessor = the talent is in no
// active pipeline ("none" at the response layer).
export interface CurrentStage {
  readonly stage: PipelineStatus;
  readonly requisition_id: string;
}

// PipelineRepository — the write + read surface for Pipeline + the ENFORCED
// state-machine transition (the pipeline-state.ts application-layer matrix).
//
// === transition(...) — current flow ===
//   1. Read the current Pipeline.status (tenant-scoped, visibility-concealed).
//   2. CAS on expected_version (L2-A): a stale version →
//      PIPELINE_TRANSITION_CONFLICT (409), no write.
//   3. No-op guard: to === current → return without a DB write (no history,
//      no Activity, no metering event — a no-op is a real "same state").
//   4. Legality check: canTransition(current, to) per pipeline-state.ts →
//      illegal = INVALID_PIPELINE_TRANSITION (422), no write.
//   5. Atomic interactive $transaction (Ruling 6 — all-or-none):
//        a. UPDATE Pipeline.status + version increment; on the live→terminal
//           flip (isLiveStatus(from) && !isLiveStatus(to)) also set
//           ended_at/ended_by_id (L2-B, structurally write-once).
//        b. INSERT PipelineStatusHistory (from / to / changed_by / note).
//        c. INSERT activity."Activity" (insertActivityInTx — cross-schema
//           $executeRaw composed into the same tx).
//        d. recordAtsUsage(tx, { event_type: 'pipeline.state_transition', event_id: history.id }) —
//           the ATS usage outbox (COMMERCE-OWNER-1 S5; commerce owns metering).
//        e. INSERT pipeline."OutboxEvent" ('pipeline.state_transition', L2-B),
//           drained by libs/outbox-publisher.
//   6. Return the updated PipelineView (the controller projects it).
//
// create(): inserts the Pipeline row + the birth PipelineStatusHistory row
// (null → no_contact) + a 'pipeline.created' outbox event, all in one tx (L2-B).
//
// Capacity is NOT owned here: a Pipeline transition does NOT mutate requisition
// capacity — capacity is DERIVED from the active ContractAssignment population
// (T4-B2 §7; placement-owned). There is NO public hard delete: the episode is
// durable and closes through terminal lifecycle semantics (L2-B). The retired
// PR-A5b-1 openings_available decrement/over-capacity-409/delete-restore and the
// withdrawn public DELETE are recorded in
// doc/governance/history/Aramo-Architecture-Change-History.md — not narrated here.

interface PipelineRow {
  id: string;
  tenant_id: string;
  site_id: string | null;
  talent_record_id: string;
  requisition_id: string;
  status: PipelineStatus;
  created_at: Date;
  updated_at: Date;
  version: number;
}

interface PipelineStatusHistoryRow {
  id: string;
  tenant_id: string;
  pipeline_id: string;
  status_from: PipelineStatus | null;
  status_to: PipelineStatus;
  changed_by_id: string | null;
  changed_at: Date;
  note: string | null;
}

// TALENT-INTEL-1 TI-1D-D — a working resume-selection history row (Layer A).
export interface TalentRequisitionResumeRow {
  id: string;
  tenant_id: string;
  talent_record_id: string;
  requisition_id: string;
  resume_edition_id: string;
  selected_at: Date;
  selected_by: string;
  note: string | null;
}

function projectView(row: PipelineRow): PipelineView {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    site_id: row.site_id,
    talent_record_id: row.talent_record_id,
    requisition_id: row.requisition_id,
    status: row.status,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    version: row.version,
  };
}

function projectHistoryView(
  row: PipelineStatusHistoryRow,
): PipelineStatusHistoryView {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    pipeline_id: row.pipeline_id,
    status_from: row.status_from,
    status_to: row.status_to,
    changed_by_id: row.changed_by_id,
    changed_at: row.changed_at.toISOString(),
    note: row.note,
  };
}

// The transition command input (shared by transition() and the in-transaction core).
export interface PipelineTransitionArgs {
  tenant_id: string;
  id: string;
  to_status: PipelineStatus;
  changed_by_id: string;
  note?: string;
  requestId: string;
  // Lane 2 / L2-A — optimistic-concurrency token the caller last read.
  expected_version: number;
  // Lane 2 / L2-A — AUTHZ-D4b write-visibility parity. The actor's visible
  // requisition set (null ⇒ see-all-requisition). A pipeline on a requisition
  // outside this set is CONCEALED as 404 — identical to a missing row — so a
  // caller can neither read nor mutate a row they cannot see.
  visible_requisition_ids: ReadonlySet<string> | null;
  // Lane 2 / L2-C — an optional immutable disposition written in the SAME tx as
  // a TERMINAL transition (DISPOSITION → not_in_consideration; COMPLETE →
  // completed). A second disposition on the pipeline_id is exact-name translated
  // to PIPELINE_ALREADY_DISPOSITIONED (409). Callers validate authority/reason.
  disposition?: DispositionWriteInput;
  // Recruiting-Journey Evidence-Governed Milestones (§3/§7/§17, I1/I2) — the
  // grounding evidence a transition into an EVIDENCE_BACKED stage (contacted /
  // talent_responded) rests on. REQUIRED for those targets (absent → refused with
  // PIPELINE_STAGE_REQUIRES_EVIDENCE); the evidence-bearing commands set it, the
  // generic /transition + recruiter /actions surfaces never do. `kind` is the
  // evidence TYPE (e.g. communication_interaction) and `id` its durable
  // identifier — carried into the outbox payload + history note for §28
  // reconstruction (a reference/provenance, NOT a copy of the evidence payload).
  evidence_provenance?: { kind: string; id: string };
}

@Injectable()
export class PipelineRepository {
  private readonly logger = new Logger(PipelineRepository.name);

  constructor(
    private readonly prisma: PrismaService,
    // DOC-TEMPLATE-ADMIN-RTR-1 (§29-32) — the RTR precondition guard for the `qualified`
    // milestone. @Optional + a STRING token: the concrete adapter is bound @Global at
    // apps/ats-service (ADR-0029 wall; the guard composes Documents readiness). Talent Lifecycle
    // R1–R5 Impl Directive v1.2 §4.5 — the guard is MANDATORY for `qualified`: when it is
    // absent the transition is REFUSED (never ungated). Other targets are unaffected, so
    // hand-wired `new PipelineRepository(prisma)` specs that never qualify still boot.
    @Optional()
    @Inject(QUALIFIED_TRANSITION_GUARD)
    private readonly qualifiedGuard?: QualifiedTransitionGuardPort,
    // Talent Lifecycle R1–R5 Impl Directive v1.2 §7.2(a) (S4) — the evidence-reference
    // verifier, bound @Global at apps/ats-service (it reads Communications). MANDATORY for the
    // evidence-backed milestones: when absent those transitions are REFUSED (verifier_unbound).
    @Optional()
    @Inject(EVIDENCE_REFERENCE_VERIFIER)
    private readonly evidenceVerifier?: EvidenceReferenceVerifierPort,
  ) {}

  // TR-2a-B3b (DDR-3 §4) + E6 A4 PRESERVE-ALL — OPERATIONAL re-point.
  //
  // Post-E6 Pipeline no longer has a TOTAL unique on (talent, requisition): multiple
  // HISTORICAL episodes may coexist (Q-1). Reconciliation therefore PRESERVES ALL
  // episodes — it re-points every `from` row to `to`, keeping row IDs and
  // PipelineStatusHistory intact. It does NOT physically delete a "collision loser"
  // and does NOT infer a duplicate from status/timestamps/site_id (A4 — the
  // provenance to make that call does not exist in the substrate; inventing an
  // identity is forbidden). `removed_rows` is therefore ALWAYS empty for pipeline.
  //
  // Q-2 safety: repointing a LIVE `from` row onto a `to` that already has a LIVE row
  // for the same requisition would violate the partial live index. That live/live
  // case is refused PRE-FLIGHT by the orchestrator BEFORE any sweep begins (§5.2),
  // so by the time this runs no live/live collision remains. Atomic (one tx),
  // idempotent (a re-run matches no `from` rows).
  async repointTalentRecordRefs(args: {
    tenant_id: string;
    from_record_id: string;
    to_record_id: string;
    // Reversal (DDR-3 §6): re-point ONLY these specific rows (restoring exactly what
    // the operation moved, by recorded id).
    only_ids?: string[];
  }): Promise<{ repointed_ids: string[]; removed_rows: unknown[] }> {
    if (args.only_ids && args.only_ids.length > 0) {
      const rows = await this.prisma.$queryRawUnsafe<Array<{ id: string }>>(
        `UPDATE "pipeline"."Pipeline" SET talent_record_id = $1::uuid
           WHERE talent_record_id = $2::uuid AND tenant_id = $3::uuid AND id = ANY($4::uuid[])
         RETURNING id`,
        args.to_record_id, args.from_record_id, args.tenant_id, args.only_ids,
      );
      return { repointed_ids: rows.map((r) => r.id), removed_rows: [] };
    }
    // PRESERVE-ALL — re-point EVERY `from` row to `to`. No collision DELETE.
    const repointed = await this.prisma.$queryRawUnsafe<Array<{ id: string }>>(
      `UPDATE "pipeline"."Pipeline" SET talent_record_id = $1::uuid
         WHERE talent_record_id = $2::uuid AND tenant_id = $3::uuid
       RETURNING id`,
      args.to_record_id, args.from_record_id, args.tenant_id,
    );
    return { repointed_ids: repointed.map((r) => r.id), removed_rows: [] };
  }

  // E6 A4 — detect a LIVE/LIVE reconciliation conflict BEFORE any mutation. Returns
  // the requisition_ids where BOTH the `from` and `to` records hold a LIVE episode:
  // repointing would put two live episodes on one (tenant, talent, requisition)
  // triple, which Q-2 forbids. The orchestrator refuses pre-flight on a non-empty
  // result (§5.2); the partial live index is the backstop beneath.
  async findLiveEpisodeConflicts(args: {
    tenant_id: string;
    from_record_id: string;
    to_record_id: string;
  }): Promise<string[]> {
    const terminals = [...TERMINAL_STATUSES];
    const rows = await this.prisma.$queryRawUnsafe<Array<{ requisition_id: string }>>(
      `SELECT DISTINCT a.requisition_id
         FROM "pipeline"."Pipeline" a
         JOIN "pipeline"."Pipeline" b
           ON a.tenant_id = b.tenant_id AND a.requisition_id = b.requisition_id
        WHERE a.tenant_id = $1::uuid
          AND a.talent_record_id = $2::uuid
          AND b.talent_record_id = $3::uuid
          AND NOT (a.status::text = ANY($4::text[]))
          AND NOT (b.status::text = ANY($4::text[]))`,
      args.tenant_id, args.from_record_id, args.to_record_id, terminals,
    );
    return rows.map((r) => r.requisition_id);
  }

  // TR-2a-B3b (DDR-3 §6) — reversal re-creates the recorded-and-removed collision
  // rows verbatim (each row's full pre-removal content is in the operation record;
  // it carries the original talent_record_id = R_L). Idempotent: a row whose id is
  // already present is skipped (the @@unique also protects). Re-inserts each row's
  // stored columns as-is.
  async restoreRemovedRows(rows: Array<Record<string, unknown>>): Promise<void> {
    for (const row of rows) {
      // Lane 2 / L2-D — a reversal re-create that BIRTHS a Pipeline episode must,
      // like create(), write its entry-provenance AND emit the enriched
      // pipeline.created event (v1.1 — both births obey the rule; no event/provenance
      // exception). Wrapped in one tx so the row + provenance + event are atomic. The
      // provenance is re-stamped SYSTEM_RECONCILIATION (§3 — there is no original to
      // preserve; PRESERVE-ALL never physically removes, so `rows` is contractually
      // empty and this is a structural invariant, not a hot path).
      await this.prisma.$transaction(async (tx) => {
        const affected = await tx.$executeRawUnsafe(
          `INSERT INTO "pipeline"."Pipeline"
             (id, tenant_id, site_id, talent_record_id, requisition_id, status, created_at, updated_at)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::"pipeline"."PipelineStatus", $7::timestamptz, $8::timestamptz)
           ON CONFLICT (id) DO NOTHING`,
          row['id'], row['tenant_id'], row['site_id'] ?? null, row['talent_record_id'],
          row['requisition_id'], row['status'], row['created_at'], row['updated_at'],
        );
        // ON CONFLICT DO NOTHING → affected===0 when the id already exists (idempotent
        // re-run): write provenance + event ONLY on an actual birth, so a re-run never
        // double-writes and the one-provenance-per-episode UNIQUE is never contended.
        if (affected !== 1) return;
        const pipeline_id = String(row['id']);
        const tenant_id = String(row['tenant_id']);
        const reconProvenance: EntryProvenanceInput = {
          origin_type: 'SYSTEM_RECONCILIATION',
          initiated_by_kind: 'system',
          metadata: { reversal: true },
        };
        await tx.pipelineEntryProvenance.create({
          data: buildEntryProvenanceCreateData(tenant_id, pipeline_id, reconProvenance),
        });
        await tx.outboxEvent.create({
          data: {
            tenant_id,
            event_type: 'pipeline.created',
            event_payload: {
              pipeline_id,
              talent_record_id: String(row['talent_record_id']),
              requisition_id: String(row['requisition_id']),
              ...projectEntryProvenanceForEvent(reconProvenance),
            },
          },
        });
      });
    }
  }

  // -------------------------------------------------------------------------
  // Write path — create at no_contact
  // -------------------------------------------------------------------------

  async create(args: {
    tenant_id: string;
    input: CreatePipelineRequestDto;
    requestId?: string;
    // ADR-0024 §D17a — when a policy decision governed this add (the
    // recruiter-console path), its provenance record commits INSIDE the same
    // transaction as the pipeline row: atomic (§D10 fail-closed). If the
    // provenance write fails, the pipeline row is rolled back and the command
    // fails closed. Omitted on the still-ungated sourcing path (PR-3b).
    provenance?: InsertPolicyDecisionRecordInput;
    // Lane 2 / L2-B — the actor recorded on the birth history row (NULL -> no_contact).
    created_by_id?: string;
    // Lane 2 / L2-D — REQUIRED source-of-hire provenance (Rule B: the required arg +
    // the NOT-NULL origin_type guarantee no episode is born un-classified). Written
    // in-tx after the pipeline row AND projected onto the pipeline.created event.
    entry_provenance: EntryProvenanceInput;
    // Talent Lifecycle R1–R5 Impl Directive v1.2 §2.2 T-6 / §5.3 — the requisition status the
    // caller's pre-transaction ADD policy decision was made on. The in-transaction locked
    // re-read must return the SAME status, or the add is refused (retryable): a stale decision
    // can never create an episode against a requisition whose status has since changed.
    expected_requisition_status?: string | null;
  }): Promise<PipelineView> {
    // Initial state hard-coded to `no_contact` per directive §2 /
    // state-machine proof initial-state invariant. Body cannot override.
    try {
      const row = await this.prisma.$transaction(async (tx) => {
        // E6 Q-2 — one-live-episode application guard (the deterministic path).
        // At most one LIVE episode per (tenant, talent, requisition); terminal
        // episodes are preserved history and do NOT occupy the slot. This is the
        // documented refusal callers receive; the Pipeline_live_episode_key
        // partial index is the race floor beneath it (translated below).
        const live = await tx.pipeline.findFirst({
          where: {
            tenant_id: args.tenant_id,
            talent_record_id: args.input.talent_record_id,
            requisition_id: args.input.requisition_id,
            status: { notIn: [...TERMINAL_STATUSES] },
          },
          select: { id: true },
        });
        if (live !== null) {
          throw this.liveEpisodeError(args);
        }
        const created = await tx.pipeline.create({
          data: {
            tenant_id: args.tenant_id,
            site_id: args.input.site_id ?? null,
            talent_record_id: args.input.talent_record_id,
            requisition_id: args.input.requisition_id,
            status: 'no_contact',
          },
        });
        // v1.2 §5.3 (A1 AM-1 §2.2, T-2) — the requisition status, FOR SHARE, AFTER the insert
        // (lock order Pipeline → requisition). Refusals roll back the insert + every later write.
        const requisitionStatus = await lockRequisitionStatusInTx(tx, args.tenant_id, args.input.requisition_id);
        if (
          args.expected_requisition_status !== undefined &&
          args.expected_requisition_status !== null &&
          requisitionStatus !== null &&
          requisitionStatus !== args.expected_requisition_status
        ) {
          throw new AramoError(
            'TRANSACTION_CONFLICT_RETRYABLE',
            'The requisition changed while this talent was being added; retry',
            409,
            {
              requestId: args.requestId ?? '',
              details: { operation: 'pipeline.create', decided_status: args.expected_requisition_status, status: requisitionStatus },
            },
          );
        }
        if (requisitionStatus === null || !requisitionPermits(requisitionStatus, 'ADD')) {
          throw new AramoError(
            'REQUISITION_NOT_ADVANCEABLE',
            'Talent cannot be added while the requisition is in its current status',
            409,
            {
              requestId: args.requestId ?? '',
              details: { requisition_id: args.input.requisition_id, status: requisitionStatus, activity: 'ADD' },
            },
          );
        }
        // Lane 2 / L2-B — the birth history row (NULL -> no_contact) so the
        // append-only audit is complete from the episode's first instant.
        await tx.pipelineStatusHistory.create({
          data: {
            tenant_id: args.tenant_id,
            pipeline_id: created.id,
            status_from: null,
            status_to: 'no_contact',
            changed_by_id: args.created_by_id ?? null,
          },
        });
        // Lane 2 / L2-D — the immutable source-of-hire row, written in the SAME tx
        // AFTER the pipeline row (Rule B — a rolled-back create leaves no orphan
        // provenance). This is the AUTHORITATIVE durable record; the event below is
        // its projection. `initiated_by_kind` validated at the boundary here.
        await tx.pipelineEntryProvenance.create({
          data: buildEntryProvenanceCreateData(
            args.tenant_id,
            created.id,
            args.entry_provenance,
            args.requestId,
          ),
        });
        // Lane 2 / L2-B + L2-D — the canonical creation event, emitted in-tx (a
        // rolled-back create leaves NO orphan outbox row). Drained by
        // libs/outbox-publisher. v1.1 ENRICHMENT: the payload carries the entry
        // provenance projected from the SAME validated input as the durable row
        // above — the event is an immutable projection, never a second authority.
        await tx.outboxEvent.create({
          data: {
            tenant_id: args.tenant_id,
            event_type: 'pipeline.created',
            event_payload: {
              pipeline_id: created.id,
              talent_record_id: args.input.talent_record_id,
              requisition_id: args.input.requisition_id,
              ...projectEntryProvenanceForEvent(args.entry_provenance),
            },
          },
        });
        if (args.provenance !== undefined) {
          // Cross-schema, same-tx write (mirrors insertActivityInTx).
          await insertPolicyDecisionRecordInTx(tx, args.provenance);
        }
        return created;
      });
      return projectView(row as PipelineRow);
    } catch (err) {
      // §4.1 race floor — a concurrent insert lost on Pipeline_live_episode_key.
      // Translate that EXACT violation to the same deterministic refusal; never
      // catch an arbitrary P2002/23505.
      if (isLiveEpisodeIndexViolation(err)) {
        throw this.liveEpisodeError(args);
      }
      throw err;
    }
  }

  // E6 Q-2 — the one-live-episode refusal (409). Used by BOTH the deterministic
  // pre-check and the race-floor translation, so the outward contract is identical
  // whichever path fires.
  private liveEpisodeError(args: {
    tenant_id: string;
    input: CreatePipelineRequestDto;
    requestId?: string;
  }): AramoError {
    return new AramoError(
      'PIPELINE_EPISODE_ALREADY_LIVE',
      'A live pipeline episode already exists for this talent and requisition',
      409,
      {
        // Controller always threads the real requestId; the sourcing path catches
        // this error (idempotent no-op) so its sentinel never reaches a response.
        requestId: args.requestId ?? 'pipeline-create',
        details: {
          talent_record_id: args.input.talent_record_id,
          requisition_id: args.input.requisition_id,
        },
      },
    );
  }

  // Standalone §D17a provenance write for a DENY: there is no mutation to be
  // atomic with, so the record is written on its own. A failed provenance
  // write here does not change the outcome — denial is already the safe
  // result (§D10).
  async recordDecision(provenance: InsertPolicyDecisionRecordInput): Promise<void> {
    await insertPolicyDecisionRecordInTx(this.prisma, provenance);
  }

  // Lane 2 / L2-B — the ordinary hard DELETE is WITHDRAWN. Re-entry never
  // depended on it: a terminal episode releases the live slot (E6 partial index)
  // and create() admits a fresh episode. A durable recruiting audit must not be
  // casually destructible, and the DB-layer append-only trigger on
  // PipelineStatusHistory now rejects the cascade delete outside a governed
  // tenant-reset. Legal/privacy erasure remains the tenant-reset service's
  // authorized-GUC purge path (the exact-value reset escape, set only by that
  // service, then a raw purge).

  // -------------------------------------------------------------------------
  // Write path — THE state-machine transition (directive §3)
  // -------------------------------------------------------------------------

  async transition(args: PipelineTransitionArgs): Promise<PipelineView> {
    // Talent Lifecycle R1–R5 Impl Directive v1.2 §7.3 (S4) — the transition body runs in ONE
    // interactive transaction (transitionInTx) so reconcileForward can compose several hops in a
    // single transaction. The pre-write reads/refusals now run on that transaction too; their
    // behaviour (codes, ordering, concealment) is unchanged.
    const { view, committed } = await this.prisma
      .$transaction(
        async (tx) => {
          // 4·0 — v1.2 §2.2 T-3: a server-side bound on every lock wait in this transaction.
          await tx.$executeRawUnsafe(LOCK_TIMEOUT_SQL);
          return this.transitionInTx(tx, args);
        },
        // v1.2 §2.2 T-3 — explicit bounds (the qualified path waits on the policy lock).
        LOCKED_TX_OPTIONS,
      )
      .catch((err: unknown) => this.rethrowTransitionError(err, args.requestId, args.id));
    if (committed !== null) this.logger.log(committed);
    return view;
  }

  // The translation of a transition-transaction failure (shared by transition and
  // reconcileForward).
  private rethrowTransitionError(err: unknown, requestId: string, pipelineId: string): never {
    // Exact-name translation of the one-disposition-per-pipeline violation —
    // never a generic P2002/23505 leak (mirrors PIPELINE_EPISODE_ALREADY_LIVE).
    if (isDispositionUniqueViolation(err)) {
      throw new AramoError(
        'PIPELINE_ALREADY_DISPOSITIONED',
        'This pipeline episode already has a disposition',
        409,
        { requestId, details: { pipeline_id: pipelineId } },
      );
    }
    // v1.2 §2.2 T-3 — a timeout / deadlock / lock-wait abort left no effect → 409
    // TRANSACTION_CONFLICT_RETRYABLE (never auto-retried here); everything else rethrows.
    return rethrowTransactionConflict(err, requestId, 'pipeline.transition');
  }

  // THE state-machine transition, on the caller's transaction. Returns the post-write view and
  // the log record to emit AFTER commit (null for a no-op).
  private async transitionInTx(
    tx: Prisma.TransactionClient,
    args: PipelineTransitionArgs,
  ): Promise<{ view: PipelineView; committed: Record<string, unknown> | null }> {
    const current = await tx.pipeline.findFirst({
      where: { tenant_id: args.tenant_id, id: args.id },
    });
    // Concealment: missing row, OR a row whose requisition is not visible to the
    // actor, both surface as the SAME 404 — existence is never leaked (Lane 1
    // write-visibility invariant, extended to the transition write path).
    if (
      current === null ||
      (args.visible_requisition_ids !== null &&
        !args.visible_requisition_ids.has((current as PipelineRow).requisition_id))
    ) {
      throw new AramoError(
        'NOT_FOUND',
        'Pipeline not found in tenant (or not visible to actor)',
        404,
        { requestId: args.requestId, details: { id: args.id } },
      );
    }

    // Optimistic-concurrency compare-and-swap (Lane 2 / L2-A). A stale
    // expected_version means a concurrent transition already advanced the row;
    // refuse before any write so last-write-wins cannot silently clobber. The
    // check precedes the no-op / legality checks because a stale version means
    // the caller's view of `status` (which drove `to_status`) is itself stale.
    const currentVersion = (current as PipelineRow).version;
    if (args.expected_version !== currentVersion) {
      this.logger.log({
        event: 'pipeline_transition_conflict',
        tenant_id: args.tenant_id,
        pipeline_id: args.id,
        code: 'PIPELINE_TRANSITION_CONFLICT',
        expected_version: args.expected_version,
        current_version: currentVersion,
      });
      throw new AramoError(
        'PIPELINE_TRANSITION_CONFLICT',
        'Pipeline was modified concurrently; refresh and retry',
        409,
        {
          requestId: args.requestId,
          details: {
            pipeline_id: args.id,
            current_status: (current as PipelineRow).status,
            current_version: currentVersion,
          },
        },
      );
    }

    const fromStatus = (current as PipelineRow).status;

    // Step 2 — no-op guard. Same status: return current view with no
    // history row, no activity row, no metering event.
    if (fromStatus === args.to_status) {
      this.logger.log({
        event: 'pipeline_transition_noop',
        tenant_id: args.tenant_id,
        pipeline_id: args.id,
        status: fromStatus,
      });
      return { view: projectView(current as PipelineRow), committed: null };
    }

    // Client submit-to-client is Submittal-owned and is NOT a Pipeline transition; there
    // is no special submit-guard. Every illegal target is refused by the ordinary
    // state-machine legality check below as INVALID_PIPELINE_TRANSITION (422).

    // Step 3 — legality check (the state machine). Illegal → 422.
    if (!canTransition(fromStatus, args.to_status)) {
      this.logger.log({
        event: 'pipeline_transition_refused',
        tenant_id: args.tenant_id,
        pipeline_id: args.id,
        code: 'INVALID_PIPELINE_TRANSITION',
        from_status: fromStatus,
        to_status: args.to_status,
      });
      throw new AramoError(
        'INVALID_PIPELINE_TRANSITION',
        `Illegal pipeline status transition: ${fromStatus} -> ${args.to_status}`,
        422,
        {
          requestId: args.requestId,
          details: {
            pipeline_id: args.id,
            from_status: fromStatus,
            to_status: args.to_status,
          },
        },
      );
    }

    // Step 3a' — Pipeline & RTR Recon Remediation Directive v1.0 §2 R1 (DEF-5; Lane2-C :87, A1-TE
    // TE-5): `not_in_consideration` is reached ONLY through a governed disposition (the recruiter
    // DISPOSITION action with a reason, or the system downstream command). A bare transition —
    // e.g. POST /transition — carries no reason and is refused on EVERY requisition status.
    if (args.to_status === 'not_in_consideration' && args.disposition === undefined) {
      throw new AramoError(
        'PIPELINE_DISPOSITION_REASON_INVALID',
        'Not in consideration needs a reason; use the disposition action',
        422,
        {
          requestId: args.requestId,
          details: { pipeline_id: args.id, from_status: fromStatus, reason: 'disposition_required' },
        },
      );
    }

    // Step 3b — EVIDENCE GATE (Recruiting-Journey §3/§7/§17, I1/I2). A transition
    // INTO an evidence-backed milestone (contacted / talent_responded) must carry
    // grounding evidence provenance. The generic /transition + recruiter /actions
    // surfaces never supply it, so a naked click into these milestones is refused
    // here in the canonical domain authority (not via FE hiding). The evidence-
    // bearing commands recordContactEvidence / recordResponseEvidence are the only
    // producers; the recruiter DECISION edges (qualifying / qualified) are exempt.
    // Pipeline & RTR Recon Remediation Directive v1.0 R4 (DEF-15(f); D-2 Option A; A1-TE TE-1) — a
    // BACKWARD correction into an evidence-backed stage (talent_responded → contacted, qualifying →
    // talent_responded) is allowed WITHOUT new evidence when this episode already reached that
    // stage (its history proves the evidence was recorded then). A correction note is REQUIRED.
    const backwardIntoEvidenceStage =
      isEvidenceBackedStage(args.to_status) &&
      args.evidence_provenance === undefined &&
      activeStageOrdinal(args.to_status) >= 0 &&
      activeStageOrdinal(fromStatus) > activeStageOrdinal(args.to_status);
    if (backwardIntoEvidenceStage) {
      if (args.note === undefined || args.note.trim().length === 0) {
        throw new AramoError('VALIDATION_ERROR', 'A note is required to move a talent back a stage', 422, {
          requestId: args.requestId,
          details: { pipeline_id: args.id, field: 'note', reason: 'correction_note_required' },
        });
      }
      const reachedBefore = await tx.pipelineStatusHistory.findFirst({
        where: { tenant_id: args.tenant_id, pipeline_id: args.id, status_to: args.to_status },
        select: { id: true },
      });
      if (reachedBefore === null) {
        throw new AramoError(
          'PIPELINE_STAGE_REQUIRES_EVIDENCE',
          `This episode never reached ${args.to_status}; it can only be established from recorded evidence`,
          422,
          { requestId: args.requestId, details: { pipeline_id: args.id, from_status: fromStatus, to_status: args.to_status } },
        );
      }
    }
    if (
      isEvidenceBackedStage(args.to_status) &&
      args.evidence_provenance === undefined &&
      !backwardIntoEvidenceStage
    ) {
      this.logger.log({
        event: 'pipeline_transition_refused',
        tenant_id: args.tenant_id,
        pipeline_id: args.id,
        code: 'PIPELINE_STAGE_REQUIRES_EVIDENCE',
        from_status: fromStatus,
        to_status: args.to_status,
      });
      throw new AramoError(
        'PIPELINE_STAGE_REQUIRES_EVIDENCE',
        `Pipeline milestone ${args.to_status} is established only from grounded evidence; a naked transition is refused`,
        422,
        {
          requestId: args.requestId,
          details: {
            pipeline_id: args.id,
            from_status: fromStatus,
            to_status: args.to_status,
          },
        },
      );
    }

    // Step 3b' — v1.2 §7.2 (S4, A1 AM-4) — the evidence must be ADMISSIBLE for the stage (the
    // per-stage allowlist), and its reference must be VERIFIED (below, in this transaction). A
    // process without the verifier bound refuses rather than trusting the reference.
    const evidenceToVerify =
      isEvidenceBackedStage(args.to_status) && args.evidence_provenance !== undefined
        ? args.evidence_provenance
        : null;
    if (evidenceToVerify !== null) {
      if (!isEvidenceAdmissible(args.to_status, evidenceToVerify.kind)) {
        throw new AramoError(
          'PIPELINE_EVIDENCE_INADMISSIBLE',
          `Evidence of kind ${evidenceToVerify.kind} cannot establish ${args.to_status}`,
          422,
          {
            requestId: args.requestId,
            details: { pipeline_id: args.id, to_status: args.to_status, kind: evidenceToVerify.kind, reason: 'kind_not_admissible' },
          },
        );
      }
      if (this.evidenceVerifier === undefined) {
        throw new AramoError(
          'PIPELINE_EVIDENCE_INADMISSIBLE',
          'The evidence for this milestone cannot be verified in this process',
          422,
          { requestId: args.requestId, details: { pipeline_id: args.id, to_status: args.to_status, reason: 'verifier_unbound' } },
        );
      }
    }
    const evidenceVerifier = this.evidenceVerifier;

    // Step 3c — RTR QUALIFIED GATE (DOC-TEMPLATE-ADMIN-RTR-1 §29-32; Talent Lifecycle
    // R1–R5 Impl Directive v1.2 §4.3–§4.5). Runs AFTER the no-op + legality + evidence
    // checks and ONLY for the `qualified` target. The guard itself now runs INSIDE the
    // transaction below (shared client-submittal-policy lock first, RTR check after the
    // CAS — §2.2 T-2), so here only the MANDATORY-binding rule applies: a process without
    // the guard bound refuses `qualified` rather than skipping the RTR precondition.
    const qualifying = args.to_status === 'qualified';
    if (qualifying && this.qualifiedGuard === undefined) {
      throw new AramoError(
        'PIPELINE_QUALIFY_RTR_POLICY_UNRESOLVED',
        'This talent cannot be marked Qualified: the Right to Represent check is not available in this process.',
        422,
        { requestId: args.requestId, details: { pipeline_id: args.id, reason: 'rtr_guard_unbound' } },
      );
    }
    const qualifiedGuard = this.qualifiedGuard;

    // Step 4 — atomic interactive transaction (PR-A5b-1 widens the
    // composition with the placement decrement leg; the interactive form
    // preserves Ruling 6 atomicity AND allows the over-capacity guard to
    // throw mid-tx).
    //
    // The activity + usage-outbox writes go through insertActivityInTx /
    // recordAtsUsage (cross-schema $executeRaw) so they share the SAME
    // Prisma client / transaction scope as the pipeline-internal writes.
    // Same DB, same tx — Ruling 6 atomicity.
    const subject_id = args.id;
    const tenant_id = args.tenant_id;
    const noteForActivity =
      args.note === undefined ? null : args.note;
    const note = args.note ?? null;
    const site_id = (current as PipelineRow).site_id ?? undefined;
    const requisition_id = (current as PipelineRow).requisition_id;
    const evidenceSuffix =
      args.evidence_provenance === undefined
        ? ''
        : ` [evidence ${args.evidence_provenance.kind}:${args.evidence_provenance.id}]`;
    const transitionNote =
      `pipeline ${fromStatus} -> ${args.to_status}` +
      (noteForActivity === null ? '' : `: ${noteForActivity}`) +
      evidenceSuffix;

    // Lane 2 / L2-B — episode terminal timestamp on the live -> terminal flip.
    // Derived from isLiveStatus so it AUTO-TRACKS the L2-C partition; captured ONCE
    // so `ended_at` and the outbox event carry the same transition instant.
    const enteringTerminal =
      isLiveStatus(fromStatus) && !isLiveStatus(args.to_status);
    const eventInstant = new Date();
    const talent_record_id = (current as PipelineRow).talent_record_id;

    const { updatedRow, historyRow } = await (async () => {
        // 4·0 — v1.2 §2.2 T-3: the server-side lock-wait bound is the transaction's FIRST
        // statement, set by the caller that opened it (transition / reconcileForward).
        // v1.2 §4.4(d) / T-2: for `qualified`, the SHARED per-tenant client-submittal-
        // policy advisory lock is the FIRST lock taken, so a concurrent policy publish is
        // linearized against this transition (it waits, or committed before us and applies).
        if (qualifying) {
          await qualifiedGuard!.beginQualifyInTx(tx as never, { tenant_id });
        }
        // 4a — UPDATE Pipeline.status (+ bump the optimistic-concurrency version
        // in the SAME tx; L2-A). The CAS is enforced IN THE WRITE, not only by the
        // JS pre-check above: `version = currentVersion` is a WHERE predicate, so a
        // writer whose row was concurrently advanced between our findFirst and this
        // update matches 0 rows instead of clobbering (write-skew guard, directive
        // §13 / I7). The JS pre-check still gives the rich early 409 for the common
        // already-stale case; this guard closes the read→write race the pre-check
        // cannot see. tenant_id is pinned too so the predicate is fully scoped.
        const writeResult = await tx.pipeline.updateMany({
          where: { id: args.id, tenant_id, version: currentVersion },
          data: {
            status: args.to_status,
            version: { increment: 1 },
            // L2-B — write the terminal timestamp exactly once, on the live ->
            // terminal flip. Terminal rows have no outgoing edge, so this is
            // structurally write-once (no immutability trigger needed).
            ...(enteringTerminal
              ? { ended_at: eventInstant, ended_by_id: args.changed_by_id }
              : {}),
          },
        });
        if (writeResult.count === 0) {
          // A concurrent writer advanced the row AFTER our findFirst cleared the
          // pre-check — the version-guarded write matched nothing. Re-read for the
          // conflict detail and refuse; nothing in this tx has committed. Same
          // PIPELINE_TRANSITION_CONFLICT (409) code/shape as the pre-check path.
          const fresh = (await tx.pipeline.findFirst({
            where: { id: args.id },
          })) as PipelineRow | null;
          throw new AramoError(
            'PIPELINE_TRANSITION_CONFLICT',
            'Pipeline was modified concurrently; refresh and retry',
            409,
            {
              requestId: args.requestId,
              details: {
                pipeline_id: args.id,
                current_status: fresh?.status ?? null,
                current_version: fresh?.version ?? null,
              },
            },
          );
        }
        // updateMany returns only a count; re-read the row we just advanced so the
        // outbox payload + returned view carry the canonical post-write version.
        const updated = (await tx.pipeline.findFirst({
          where: { id: args.id },
        })) as PipelineRow;
        // 4a'' — Talent Lifecycle R1–R5 Impl Directive v1.2 §5.2/§5.3 (A1 AM-1 §2.2): the
        // requisition-status gate, IN this transaction AFTER the CAS (lock order Pipeline →
        // requisition, §2.2 T-2). The status is read FOR SHARE, so a concurrent status write
        // (FOR UPDATE + CAS) cannot change it under this transition before commit. A refusal
        // throws and rolls back the CAS + every later write (history/activity/metering/outbox).
        const requisitionStatus = await lockRequisitionStatusInTx(tx, tenant_id, requisition_id);
        const refusal = requisitionGateForTransition({
          from_status: fromStatus,
          to_status: args.to_status,
          requisition_status: requisitionStatus,
          has_disposition: args.disposition !== undefined,
          system_downstream: args.disposition?.authority_class === 'DOWNSTREAM_OUTCOME',
        });
        if (refusal !== null) {
          throw new AramoError(
            'REQUISITION_NOT_ADVANCEABLE',
            'This change is not permitted while the requisition is in its current status',
            409,
            {
              requestId: args.requestId,
              details: { pipeline_id: args.id, status: requisitionStatus, activity: refusal, to_status: args.to_status },
            },
          );
        }
        // 4a''' — v1.2 §7.2(a)/(b) (S4): verify the evidence reference on THIS transaction —
        // it must exist in the tenant and be bound to THIS Talent × Requisition (arbitrary ids are
        // never trusted). A refusal rolls back the CAS and every later write.
        if (evidenceToVerify !== null) {
          const verification = await evidenceVerifier!.verifyInTx(tx as never, {
            tenant_id,
            talent_id: talent_record_id,
            requisition_id,
            kind: evidenceToVerify.kind,
            id: evidenceToVerify.id,
            requestId: args.requestId,
          });
          if (!verification.verified) {
            throw new AramoError(
              'PIPELINE_EVIDENCE_INADMISSIBLE',
              'The evidence for this milestone could not be verified',
              422,
              {
                requestId: args.requestId,
                details: { pipeline_id: args.id, to_status: args.to_status, kind: evidenceToVerify.kind, reason: verification.reason },
              },
            );
          }
        }
        // 4a' — v1.2 §4.3: the RTR precondition for `qualified`, on THIS transaction, after
        // the CAS (lock order Pipeline → documents). Resolves the effective RTR requirement at
        // the linearization instant and locks the executed RTR FOR SHARE; throws (rolling back
        // the CAS) when UNRESOLVED or REQUIRED-and-absent. Its decision is audited below.
        const rtrDecision = qualifying
          ? await qualifiedGuard!.assertCanQualifyInTx(tx as never, {
              tenant_id,
              talent_id: talent_record_id,
              requisition_id,
              requestId: args.requestId,
            })
          : null;
        if (rtrDecision !== null) {
          // v1.2 §4.6 — the applied RTR policy (disposition + source layer + version +
          // checksum + t_L), recorded IN the transition transaction.
          await insertPolicyDecisionRecordInTx(tx, {
            tenant_id,
            decision: 'ALLOW',
            policy_version: rtrDecision.composite_version ?? '__none__',
            rule_id: 'rtr_present',
            reason_code: `RTR_${rtrDecision.disposition}`,
            resource: 'REQUISITION_TALENT',
            action: 'QUALIFY',
            inputs: {
              resource: 'REQUISITION_TALENT',
              action: 'QUALIFY',
              declared: { pipeline_id: args.id, requisition_id, talent_record_id },
              derived: { rtr_policy: { ...rtrDecision } },
              capabilities: {},
            },
            actor_id: args.changed_by_id,
            origin: 'ui',
            correlation_id: args.requestId,
          });
        }
        // 4b — INSERT PipelineStatusHistory
        const history = await tx.pipelineStatusHistory.create({
          data: {
            tenant_id,
            pipeline_id: args.id,
            status_from: fromStatus,
            status_to: args.to_status,
            changed_by_id: args.changed_by_id,
            note,
          },
        });
        // 4c — INSERT activity."Activity" (cross-schema raw insert).
        await insertActivityInTx(tx, {
          tenant_id,
          ...(site_id === undefined ? {} : { site_id }),
          type: 'pipeline_status_change',
          subject_type: 'pipeline',
          subject_id,
          notes: transitionNote,
          created_by_id: args.changed_by_id,
        });
        // 4d — INSERT metering."UsageEvent" (cross-schema raw insert).
        //      First ATS-domain metered event (Ruling 4).
        // COMMERCE-OWNER-1 S5 (R-8) — usage into the ATS outbox (same tx), one per hop, keyed on the history row.
        await recordAtsUsage(tx, {
          tenant_id,
          event_type: 'pipeline.state_transition',
          event_id: history.id,
        });
        // 4e — INSERT pipeline."OutboxEvent" (Lane 2 / L2-B) in the SAME tx, so a
        // rolled-back transition leaves NO orphan event. Drained by outbox-publisher.
        await tx.outboxEvent.create({
          data: {
            tenant_id,
            event_type: 'pipeline.state_transition',
            event_payload: {
              pipeline_id: args.id,
              talent_record_id,
              requisition_id,
              from_status: fromStatus,
              to_status: args.to_status,
              version: updated.version,
              // §28 — evidence-derived milestone reconstruction: carry the source
              // evidence TYPE + ID (a reference, never the evidence payload). Absent
              // for the recruiter DECISION edges (qualifying / qualified).
              ...(args.evidence_provenance === undefined
                ? {}
                : {
                    evidence_kind: args.evidence_provenance.kind,
                    evidence_id: args.evidence_provenance.id,
                  }),
              // v1.2 §4.6 — additive: the RTR policy applied to a `qualified` transition.
              ...(rtrDecision === null ? {} : { rtr_policy: { ...rtrDecision } }),
            },
          },
        });
        // 4f — Lane 2 / L2-C — the immutable disposition, in the SAME tx as the
        // terminal transition (atomic — a rolled-back transition leaves no
        // disposition). Only written when the caller supplies one (DISPOSITION /
        // COMPLETE, both terminal). A second disposition on this pipeline_id trips
        // the UNIQUE index and is translated to PIPELINE_ALREADY_DISPOSITIONED
        // outside the tx.
        if (args.disposition !== undefined) {
          await tx.pipelineDisposition.create({
            data: {
              tenant_id,
              pipeline_id: args.id,
              authority_class: args.disposition.authority_class,
              reason: args.disposition.reason,
              source_provenance: args.disposition.source_provenance ?? null,
              note: args.disposition.note ?? null,
              created_by_id: args.changed_by_id,
            },
          });
        }
        return { updatedRow: updated, historyRow: history };
    })();

    return {
      view: projectView(updatedRow as PipelineRow),
      committed: {
      event: 'pipeline_transitioned',
      tenant_id,
      pipeline_id: args.id,
      from_status: fromStatus,
      to_status: args.to_status,
      requisition_id,
      history_id: (historyRow as PipelineStatusHistoryRow).id,
      // T4-B2 §7 — NO openings_decremented: a Pipeline transition does not
      // mutate requisition capacity (that authority moved to ContractAssignment).
      },
    };
  }

  // Lane 2 / L2-C (SB-8) — the recruiter named-command surface. A thin translation
  // over transition(): map action → to_status, and for DISPOSITION require + validate
  // a RECRUITER/TALENT/ENGAGEMENT reason, written in the terminal tx. CAS on
  // expected_version + the atomic $transaction are transition()'s.
  async applyAction(args: {
    tenant_id: string;
    id: string;
    action: RecruiterPipelineAction;
    expected_version: number;
    changed_by_id: string;
    requestId: string;
    visible_requisition_ids: ReadonlySet<string> | null;
    reason?: string;
    note?: string;
    authority_class?: PipelineDispositionAuthority;
  }): Promise<PipelineView> {
    const to_status = RECRUITER_ACTION_TO_STATUS[args.action];

    let disposition: DispositionWriteInput | undefined;
    if (args.action === 'DISPOSITION') {
      const authority = args.authority_class;
      const reason = args.reason;
      // A recruiter DISPOSITION MUST carry a RECRUITER/TALENT/ENGAGEMENT reason —
      // never DOWNSTREAM_OUTCOME (system-owned + lineage-bearing).
      if (
        authority === undefined ||
        reason === undefined ||
        !isRecruiterDispositionAuthority(authority) ||
        !isValidDispositionReason(authority, reason)
      ) {
        throw new AramoError(
          'PIPELINE_DISPOSITION_REASON_INVALID',
          'A recruiter disposition requires a valid RECRUITER/TALENT/ENGAGEMENT authority + reason',
          422,
          {
            requestId: args.requestId,
            details: { authority_class: authority ?? null, reason: reason ?? null },
          },
        );
      }
      disposition = {
        authority_class: authority,
        reason,
        ...(args.note === undefined ? {} : { note: args.note }),
      };
    }

    return this.transition({
      tenant_id: args.tenant_id,
      id: args.id,
      to_status,
      changed_by_id: args.changed_by_id,
      ...(args.note === undefined ? {} : { note: args.note }),
      requestId: args.requestId,
      expected_version: args.expected_version,
      visible_requisition_ids: args.visible_requisition_ids,
      ...(disposition === undefined ? {} : { disposition }),
    });
  }

  // -------------------------------------------------------------------------
  // Evidence-bearing milestone commands (Recruiting-Journey §3/§5/§6/§7/§17)
  //
  // The ONLY producers of the EVIDENCE_BACKED milestones. Each is a thin wrapper
  // over transition() that supplies evidence_provenance, so the naked /transition
  // and recruiter /actions surfaces can never reach contacted / talent_responded
  // (they are refused by the evidence gate). CAS, legality, audit, outbox and the
  // write-skew guard are all transition()'s. A failed communication never reaches
  // here — the orchestrator advances only AFTER durable evidence exists (§3/§5).
  // -------------------------------------------------------------------------

  // CONTACT evidence → `contacted` (§5 email / §6 voice). `evidence` references the
  // durable communication evidence (kind + id) the advance rests on.
  async recordContactEvidence(args: {
    tenant_id: string;
    id: string;
    expected_version: number;
    changed_by_id: string;
    requestId: string;
    visible_requisition_ids: ReadonlySet<string> | null;
    evidence: { kind: string; id: string };
    note?: string;
  }): Promise<PipelineView> {
    return this.transition({
      tenant_id: args.tenant_id,
      id: args.id,
      to_status: 'contacted',
      changed_by_id: args.changed_by_id,
      ...(args.note === undefined ? {} : { note: args.note }),
      requestId: args.requestId,
      expected_version: args.expected_version,
      visible_requisition_ids: args.visible_requisition_ids,
      evidence_provenance: args.evidence,
    });
  }

  // RESPONSE evidence → `talent_responded` (§7 recruiter-attested / §8 two-way voice
  // / future provider-verified inbound). `evidence` references the durable response
  // evidence (kind + id).
  async recordResponseEvidence(args: {
    tenant_id: string;
    id: string;
    expected_version: number;
    changed_by_id: string;
    requestId: string;
    visible_requisition_ids: ReadonlySet<string> | null;
    evidence: { kind: string; id: string };
    note?: string;
  }): Promise<PipelineView> {
    return this.transition({
      tenant_id: args.tenant_id,
      id: args.id,
      to_status: 'talent_responded',
      changed_by_id: args.changed_by_id,
      ...(args.note === undefined ? {} : { note: args.note }),
      requestId: args.requestId,
      expected_version: args.expected_version,
      visible_requisition_ids: args.visible_requisition_ids,
      evidence_provenance: args.evidence,
    });
  }

  // reconcileForward (§8/§11/§12, I5/I6) — repair a LAGGING Pipeline from durable
  // evidence by walking FORWARD through the ordered evidence-backed milestones
  // (no_contact → contacted → talent_responded) up to `target`, each step via the
  // canonical evidence-bearing command (CAS-protected, audited). FORWARD-ONLY and
  // IDEMPOTENT: a Pipeline already at or past `target` — or a terminal episode — is
  // a no-op (zero transitions, zero events); milestones below the current stage are
  // never re-written (no backward move). This is the smallest repair seam the
  // synchronous orchestrators (email / voice / response) call after evidence lands;
  // it introduces no new workflow engine. `target` MUST be an evidence-backed stage.
  async reconcileForward(args: {
    tenant_id: string;
    id: string;
    target: PipelineStatus;
    changed_by_id: string;
    requestId: string;
    visible_requisition_ids: ReadonlySet<string> | null;
    evidence: { kind: string; id: string };
  }): Promise<PipelineView> {
    if (!isEvidenceBackedStage(args.target)) {
      throw new AramoError(
        'VALIDATION_ERROR',
        `reconcileForward target must be an evidence-backed stage; got ${args.target}`,
        422,
        { requestId: args.requestId, details: { pipeline_id: args.id, target: args.target } },
      );
    }
    // Talent Lifecycle R1–R5 Impl Directive v1.2 §7.3 (S4) — ALL hops run in ONE transaction:
    // a refusal on any hop (requisition gate, evidence allowlist, verifier, CAS) rolls back
    // every hop, so a later-hop refusal can never leave an earlier hop committed. Each hop still
    // writes its own history / activity / outbox rows (transitionInTx).
    const { view, committed } = await this.prisma
      .$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(LOCK_TIMEOUT_SQL);
          const current = await tx.pipeline.findFirst({
            where: { tenant_id: args.tenant_id, id: args.id },
          });
          if (
            current === null ||
            (args.visible_requisition_ids !== null &&
              !args.visible_requisition_ids.has((current as PipelineRow).requisition_id))
          ) {
            throw new AramoError(
              'NOT_FOUND',
              'Pipeline not found in tenant (or not visible to actor)',
              404,
              { requestId: args.requestId, details: { id: args.id } },
            );
          }
          let row = current as PipelineRow;
          const targetOrdinal = activeStageOrdinal(args.target);
          const logs: Array<Record<string, unknown>> = [];
          // Terminal (ordinal -1) or already at/past target → idempotent no-op. Forward-
          // only: a terminal episode is never reopened (§11), and we never move backward.
          let currentOrdinal = activeStageOrdinal(row.status);
          if (currentOrdinal < 0 || currentOrdinal >= targetOrdinal) {
            return { view: projectView(row), committed: logs };
          }
          // Walk the ordered evidence-backed milestones strictly ABOVE the current stage,
          // up to and including target. Each hop CASes on the version the previous hop wrote.
          let last = projectView(row);
          for (const stage of EVIDENCE_BACKED_STAGES) {
            const stageOrdinal = activeStageOrdinal(stage);
            if (stageOrdinal <= currentOrdinal || stageOrdinal > targetOrdinal) continue;
            const hop = await this.transitionInTx(tx, {
              tenant_id: args.tenant_id,
              id: args.id,
              to_status: stage,
              changed_by_id: args.changed_by_id,
              requestId: args.requestId,
              expected_version: row.version,
              visible_requisition_ids: args.visible_requisition_ids,
              evidence_provenance: args.evidence,
            });
            if (hop.committed !== null) logs.push(hop.committed);
            last = hop.view;
            row = { ...row, status: hop.view.status, version: hop.view.version };
            currentOrdinal = activeStageOrdinal(row.status);
          }
          return { view: last, committed: logs };
        },
        LOCKED_TX_OPTIONS,
      )
      .catch((err: unknown) => this.rethrowTransitionError(err, args.requestId, args.id));
    for (const entry of committed) this.logger.log(entry);
    return view;
  }

  // Accidental-Add Correction — the governed VOID command (no_contact → voided).
  // A DEDICATED command (NOT routed through transition(): `no_contact → voided` is
  // deliberately NOT a legal generic edge — §9, the named action owns correction).
  // It enforces: (1) 404 concealment, (2) CAS on expected_version, (3) from-status =
  // `no_contact` ONLY (PIPELINE_VOID_NOT_ALLOWED_FROM_STATE otherwise). The engagement
  // + downstream non-existence guards live at the apps/ats-service orchestrator (ADR-0029
  // wall) and are enforced BEFORE this call. Writes a `no_contact → voided` history
  // row carrying the reason as its note, releases the live-episode slot (voided is a
  // canonical terminal → the partial live index excludes it, and `ended_at` is set),
  // and writes NO PipelineDisposition (§3 — VOID is never a recruiting disposition).
  async void(args: {
    tenant_id: string;
    id: string;
    reason: VoidReason;
    expected_version: number;
    changed_by_id: string;
    requestId: string;
    visible_requisition_ids: ReadonlySet<string> | null;
  }): Promise<PipelineView> {
    const current = await this.prisma.pipeline.findFirst({
      where: { tenant_id: args.tenant_id, id: args.id },
    });
    // Concealment — missing OR not-visible both surface as the SAME 404.
    if (
      current === null ||
      (args.visible_requisition_ids !== null &&
        !args.visible_requisition_ids.has((current as PipelineRow).requisition_id))
    ) {
      throw new AramoError(
        'NOT_FOUND',
        'Pipeline not found in tenant (or not visible to actor)',
        404,
        { requestId: args.requestId, details: { id: args.id } },
      );
    }
    const row = current as PipelineRow;
    // CAS — a stale version means a concurrent write advanced the row; refuse before
    // any write (no last-write-wins).
    if (args.expected_version !== row.version) {
      throw new AramoError(
        'PIPELINE_TRANSITION_CONFLICT',
        'Pipeline was modified concurrently; refresh and retry',
        409,
        {
          requestId: args.requestId,
          details: { pipeline_id: args.id, current_status: row.status, current_version: row.version },
        },
      );
    }
    // Strict v1 eligibility (state axis): VOID ONLY from no_contact (§5). Every other
    // state — active or terminal — is refused; there is no override path.
    if (row.status !== 'no_contact') {
      throw new AramoError(
        'PIPELINE_VOID_NOT_ALLOWED_FROM_STATE',
        `VOID (remove from requisition) is only allowed from no_contact; current status is ${row.status}`,
        422,
        { requestId: args.requestId, details: { pipeline_id: args.id, current_status: row.status } },
      );
    }

    const tenant_id = args.tenant_id;
    const requisition_id = row.requisition_id;
    const talent_record_id = row.talent_record_id;
    const site_id = row.site_id ?? undefined;
    const eventInstant = new Date();
    const correctionNote = `pipeline no_contact -> voided (accidental-add correction: ${args.reason})`;

    const { updatedRow, historyRow } = await this.prisma.$transaction(async (tx) => {
      // Release the live-episode slot: status → voided (a canonical terminal, so the
      // partial live index no longer covers this row) + CAS version bump + ended_at.
      // CAS IN THE WRITE (directive §13 / I7): `version = row.version` is a WHERE
      // predicate, so a concurrent advance between the pre-check and here matches 0
      // rows and conflicts rather than clobbering.
      const writeResult = await tx.pipeline.updateMany({
        where: { id: args.id, tenant_id, version: row.version },
        data: {
          status: 'voided',
          version: { increment: 1 },
          ended_at: eventInstant,
          ended_by_id: args.changed_by_id,
        },
      });
      if (writeResult.count === 0) {
        const fresh = (await tx.pipeline.findFirst({
          where: { id: args.id },
        })) as PipelineRow | null;
        throw new AramoError(
          'PIPELINE_TRANSITION_CONFLICT',
          'Pipeline was modified concurrently; refresh and retry',
          409,
          {
            requestId: args.requestId,
            details: {
              pipeline_id: args.id,
              current_status: fresh?.status ?? null,
              current_version: fresh?.version ?? null,
            },
          },
        );
      }
      const updated = (await tx.pipeline.findFirst({
        where: { id: args.id },
      })) as PipelineRow;
      // Durable history — the accidental add + its correction remain visible (§10).
      const history = await tx.pipelineStatusHistory.create({
        data: {
          tenant_id,
          pipeline_id: args.id,
          status_from: 'no_contact',
          status_to: 'voided',
          changed_by_id: args.changed_by_id,
          note: args.reason, // ADDED_BY_MISTAKE — NOT a PipelineDisposition (§3)
        },
      });
      await insertActivityInTx(tx, {
        tenant_id,
        ...(site_id === undefined ? {} : { site_id }),
        type: 'pipeline_status_change',
        subject_type: 'pipeline',
        subject_id: args.id,
        notes: correctionNote,
        created_by_id: args.changed_by_id,
      });
      // COMMERCE-OWNER-1 S5 (R-8) — usage into the ATS outbox (same tx), keyed on the history row.
      await recordAtsUsage(tx, { tenant_id, event_type: 'pipeline.state_transition', event_id: history.id });
      await tx.outboxEvent.create({
        data: {
          tenant_id,
          event_type: 'pipeline.state_transition',
          event_payload: {
            pipeline_id: args.id,
            talent_record_id,
            requisition_id,
            from_status: 'no_contact',
            to_status: 'voided',
            version: updated.version,
          },
        },
      });
      return { updatedRow: updated, historyRow: history };
    });

    this.logger.log({
      event: 'pipeline_voided',
      tenant_id,
      pipeline_id: args.id,
      requisition_id,
      talent_record_id,
      reason: args.reason,
      history_id: (historyRow as PipelineStatusHistoryRow).id,
    });
    return projectView(updatedRow as PipelineRow);
  }

  // Lane 2 / L2-C (SB-3) — the SYSTEM-ONLY COMPLETE command (qualified → completed).
  // Guarded by the pipeline:complete capability (a caller lacking it → 403
  // PIPELINE_COMPLETE_SYSTEM_ONLY). Writes a DOWNSTREAM_OUTCOME disposition carrying
  // source_provenance (owning-aggregate UUID lineage). The `qualified → completed`
  // legality (canTransition) enforces "only an active qualified episode may be
  // completed". NO Placement trigger is wired here (SB-3 — L2-G wires that).
  async complete(args: {
    tenant_id: string;
    id: string;
    expected_version: number;
    changed_by_id: string;
    requestId: string;
    visible_requisition_ids: ReadonlySet<string> | null;
    scopes: readonly string[];
    source_provenance: string;
    reason: string;
    note?: string;
  }): Promise<PipelineView> {
    if (!args.scopes.includes('pipeline:complete')) {
      throw new AramoError(
        'PIPELINE_COMPLETE_SYSTEM_ONLY',
        'COMPLETE is a system-only command (requires the pipeline:complete capability)',
        403,
        { requestId: args.requestId, details: { pipeline_id: args.id } },
      );
    }
    if (
      !args.source_provenance ||
      !isValidDispositionReason('DOWNSTREAM_OUTCOME', args.reason)
    ) {
      throw new AramoError(
        'PIPELINE_DISPOSITION_REASON_INVALID',
        'COMPLETE requires source_provenance and a valid DOWNSTREAM_OUTCOME reason',
        422,
        {
          requestId: args.requestId,
          details: { pipeline_id: args.id, reason: args.reason },
        },
      );
    }
    return this.transition({
      tenant_id: args.tenant_id,
      id: args.id,
      to_status: 'completed',
      changed_by_id: args.changed_by_id,
      ...(args.note === undefined ? {} : { note: args.note }),
      requestId: args.requestId,
      expected_version: args.expected_version,
      visible_requisition_ids: args.visible_requisition_ids,
      disposition: {
        authority_class: 'DOWNSTREAM_OUTCOME',
        reason: args.reason,
        source_provenance: args.source_provenance,
        ...(args.note === undefined ? {} : { note: args.note }),
      },
    });
  }

  // Lane 2 / L2-G (SB-0 / v1.2 R-CMD) — the SYSTEM-ONLY DOWNSTREAM DISPOSITION command:
  // an episode that has NOT started but whose downstream placement fell through / no-showed
  // is disposed to `not_in_consideration` with a DOWNSTREAM_OUTCOME disposition. Parallel
  // to complete() so apps/ats-service invokes a SAFE Pipeline-owned command and never reconstructs
  // Pipeline's security rules by calling the generic transition() directly: this method
  // OWNS the pipeline:complete capability gate (the system downstream-lifecycle authority —
  // COMPLETE and downstream-DISPOSITION share it), the DOWNSTREAM_OUTCOME authority, reason
  // validation, the not_in_consideration target, CAS, provenance, and the disposition write.
  // Re-delivery on an already-dispositioned episode surfaces PIPELINE_ALREADY_DISPOSITIONED
  // (409) — the caller treats that as recognized-satisfied. NEVER `completed` (SB-0).
  async dispositionDownstream(args: {
    tenant_id: string;
    id: string;
    expected_version: number;
    changed_by_id: string;
    requestId: string;
    visible_requisition_ids: ReadonlySet<string> | null;
    scopes: readonly string[];
    source_provenance: string;
    reason: string;
    note?: string;
  }): Promise<PipelineView> {
    if (!args.scopes.includes('pipeline:complete')) {
      throw new AramoError(
        'PIPELINE_COMPLETE_SYSTEM_ONLY',
        'Downstream DISPOSITION is a system-only command (requires the pipeline:complete capability)',
        403,
        { requestId: args.requestId, details: { pipeline_id: args.id } },
      );
    }
    if (
      !args.source_provenance ||
      !isValidDispositionReason('DOWNSTREAM_OUTCOME', args.reason)
    ) {
      throw new AramoError(
        'PIPELINE_DISPOSITION_REASON_INVALID',
        'Downstream DISPOSITION requires source_provenance and a valid DOWNSTREAM_OUTCOME reason',
        422,
        {
          requestId: args.requestId,
          details: { pipeline_id: args.id, reason: args.reason },
        },
      );
    }
    return this.transition({
      tenant_id: args.tenant_id,
      id: args.id,
      to_status: 'not_in_consideration',
      changed_by_id: args.changed_by_id,
      ...(args.note === undefined ? {} : { note: args.note }),
      requestId: args.requestId,
      expected_version: args.expected_version,
      visible_requisition_ids: args.visible_requisition_ids,
      disposition: {
        authority_class: 'DOWNSTREAM_OUTCOME',
        reason: args.reason,
        source_provenance: args.source_provenance,
        ...(args.note === undefined ? {} : { note: args.note }),
      },
    });
  }

  // -------------------------------------------------------------------------
  // Read path
  // -------------------------------------------------------------------------

  async findById(args: {
    tenant_id: string;
    id: string;
  }): Promise<PipelineView | null> {
    const row = await this.prisma.pipeline.findFirst({
      where: { tenant_id: args.tenant_id, id: args.id },
    });
    return row === null ? null : projectView(row as PipelineRow);
  }

  // SW-1 (Submittal Workspace, R1-A) — resolve THE sole live Pipeline episode for a
  // (tenant, talent, requisition) triple using the canonical live/terminal
  // semantics. The predicate is the SAME `status NOT IN TERMINAL_STATUSES` the
  // one-live-episode guard in create() (above) uses, which the
  // `Pipeline_live_episode_key` partial unique index enforces as the race floor —
  // so at most one row can match and a non-null result IS that guaranteed-unique
  // live episode. `voided` is a canonical terminal (TERMINAL_STATUSES), so a voided
  // episode is correctly NOT live here. Returns null when no live episode exists
  // (none created, or every episode for the triple has reached a terminal status).
  //
  // This is the authoritative Pipeline-domain reader the apps/ats-service create-submittal
  // orchestration composes to derive the submittal's pipeline_id server-side; the
  // HTTP caller never supplies a pipeline_id.
  // Pipeline & RTR Recon Remediation Directive v1.0 R3 (DEF-15(b)) — whether this Talent already
  // had an episode on this requisition that ENDED (voided / not_in_consideration / completed). A
  // re-add after an ended episode is restricted to holders of pipeline:re-add (senior roles).
  async hasEndedEpisode(args: { tenant_id: string; talent_record_id: string; requisition_id: string }): Promise<boolean> {
    const row = await this.prisma.pipeline.findFirst({
      where: {
        tenant_id: args.tenant_id,
        talent_record_id: args.talent_record_id,
        requisition_id: args.requisition_id,
        status: { in: [...TERMINAL_STATUSES] },
      },
      select: { id: true },
    });
    return row !== null;
  }

  async findLiveEpisode(args: {
    tenant_id: string;
    talent_record_id: string;
    requisition_id: string;
  }): Promise<PipelineView | null> {
    const row = await this.prisma.pipeline.findFirst({
      where: {
        tenant_id: args.tenant_id,
        talent_record_id: args.talent_record_id,
        requisition_id: args.requisition_id,
        status: { notIn: [...TERMINAL_STATUSES] },
      },
    });
    return row === null ? null : projectView(row as PipelineRow);
  }

  // AUTHZ-D4b — visibility-scoped read paths. Pipeline inherits its
  // requisition's visibility — the cascade filters on
  // `requisition_id IN visible_requisition_ids`. The visible
  // requisition IDs are pre-resolved by the controller (via
  // VisibilityResolverService) and passed in. null means see_all_
  // requisition → unrestricted.
  async findByIdForActor(args: {
    tenant_id: string;
    id: string;
    visible_requisition_ids: ReadonlySet<string> | null;
  }): Promise<PipelineView | null> {
    if (args.visible_requisition_ids !== null) {
      const row = await this.prisma.pipeline.findFirst({
        where: {
          tenant_id: args.tenant_id,
          id: args.id,
          requisition_id: { in: Array.from(args.visible_requisition_ids) },
        },
      });
      return row === null ? null : projectView(row as PipelineRow);
    }
    return this.findById({ tenant_id: args.tenant_id, id: args.id });
  }

  async listForActor(args: {
    tenant_id: string;
    visible_requisition_ids: ReadonlySet<string> | null;
    requisition_id?: string;
    talent_record_id?: string;
    limit?: number;
    // Pipeline & RTR Recon Remediation Directive v1.0 R3 (DEF-10; Accidental-Add §11 "Do not fix
    // only the UI") — omit voided (removed-by-mistake) episodes. Opt-in per caller so existing
    // history readers keep seeing corrections.
    exclude_voided?: boolean;
  }): Promise<PipelineView[]> {
    const limit = Math.min(args.limit ?? 50, 200);
    const where: Record<string, unknown> = { tenant_id: args.tenant_id };
    if (args.exclude_voided === true) where['status'] = { not: 'voided' };
    if (args.visible_requisition_ids !== null) {
      where['requisition_id'] = {
        in: Array.from(args.visible_requisition_ids),
      };
    }
    if (args.requisition_id !== undefined) {
      // narrow: caller wants ONE requisition; AND with the visibility set.
      if (
        args.visible_requisition_ids !== null &&
        !args.visible_requisition_ids.has(args.requisition_id)
      ) {
        return [];
      }
      where['requisition_id'] = args.requisition_id;
    }
    if (args.talent_record_id !== undefined) {
      where['talent_record_id'] = args.talent_record_id;
    }
    const rows = await this.prisma.pipeline.findMany({
      where,
      orderBy: { created_at: 'desc' },
      take: limit,
    });
    return (rows as PipelineRow[]).map(projectView);
  }

  // CRM-5 §9.5 — BATCH authoritative terminal-reason read for a set of (closed)
  // pipeline ids. Surfaces the LOCKED `reason` ONLY (never the free-text `note`
  // — no narrative disposition). Additive: leaves listForActor/projectView (and
  // their N integration consumers) untouched. Absent id ⇒ "reason not recorded"
  // at the read layer (null), rendered by the caller.
  async findDispositionReasons(args: {
    tenant_id: string;
    pipeline_ids: readonly string[];
  }): Promise<Map<string, string>> {
    if (args.pipeline_ids.length === 0) return new Map();
    const rows = await this.prisma.pipelineDisposition.findMany({
      where: { tenant_id: args.tenant_id, pipeline_id: { in: [...args.pipeline_ids] } },
      select: { pipeline_id: true, reason: true },
    });
    return new Map(rows.map((r) => [r.pipeline_id, r.reason]));
  }

  // Segment 3 — BATCH current-stage read for the talent-records list
  // enrichment. Set-based over the page's talent_record_id set (ONE query),
  // never per-row. Visibility honored: only pipelines on the actor's visible
  // requisitions are considered (`visible_requisition_ids = null` ⇒ see-all).
  // Derivation OWNED HERE (pipeline owns the funnel ordering): per talent, the
  // most-advanced ACTIVE membership by funnel ordinal; deterministic tie-break
  // (lowest requisition_id). Talents with no active membership are absent from
  // the map ("none" at the response layer).
  async findCurrentStageForTalentIds(args: {
    tenant_id: string;
    talent_record_ids: readonly string[];
    visible_requisition_ids: ReadonlySet<string> | null;
  }): Promise<Map<string, CurrentStage>> {
    if (args.talent_record_ids.length === 0) return new Map();
    const where: Record<string, unknown> = {
      tenant_id: args.tenant_id,
      talent_record_id: { in: [...args.talent_record_ids] },
      status: { in: [...ACTIVE_FLOW_STAGES] },
    };
    if (args.visible_requisition_ids !== null) {
      where['requisition_id'] = {
        in: Array.from(args.visible_requisition_ids),
      };
    }
    const rows = await this.prisma.pipeline.findMany({
      where,
      select: { talent_record_id: true, requisition_id: true, status: true },
    });
    const best = new Map<string, CurrentStage & { ord: number }>();
    for (const r of rows) {
      const stage = r.status as PipelineStatus;
      const ord = activeStageOrdinal(stage);
      if (ord < 0) continue; // belt-and-suspenders (query already filters)
      const cur = best.get(r.talent_record_id);
      const moreAdvanced = cur === undefined || ord > cur.ord;
      const tieBreak =
        cur !== undefined &&
        ord === cur.ord &&
        r.requisition_id < cur.requisition_id;
      if (moreAdvanced || tieBreak) {
        best.set(r.talent_record_id, {
          stage,
          requisition_id: r.requisition_id,
          ord,
        });
      }
    }
    const out = new Map<string, CurrentStage>();
    for (const [id, v] of best) {
      out.set(id, { stage: v.stage, requisition_id: v.requisition_id });
    }
    return out;
  }

  /**
   * List pipelines. Optionally filter by requisition_id or talent_record_id
   * (the dominant recruiter-UI queries: "all talents on this req" and
   * "all reqs for this talent"). Tenant-scoped throughout.
   *
   * PR-A8-4 — `requisition_ids` (plural) accepts the A3-visible
   * requisition set resolved upstream. This is the same shape as
   * `count`'s `requisition_ids` arg (PR-A7) — pipeline.requisition_id
   * is a cross-schema logical UUID so Prisma can't traverse the
   * assignment relation in-query; the role-visibility predicate is
   * composed at the consuming service layer (export / reporting).
   * `requisition_id` (singular) and `requisition_ids` (plural) are
   * mutually exclusive — the export caller never sets both.
   */
  async list(args: {
    tenant_id: string;
    requisition_id?: string;
    requisition_ids?: readonly string[];
    talent_record_id?: string;
    limit?: number;
  }): Promise<PipelineView[]> {
    const limit = Math.min(args.limit ?? 50, 200);
    const rows = await this.prisma.pipeline.findMany({
      where: {
        tenant_id: args.tenant_id,
        ...(args.requisition_id === undefined
          ? {}
          : { requisition_id: args.requisition_id }),
        ...(args.requisition_ids === undefined
          ? {}
          : { requisition_id: { in: [...args.requisition_ids] } }),
        ...(args.talent_record_id === undefined
          ? {}
          : { talent_record_id: args.talent_record_id }),
      },
      orderBy: { created_at: 'desc' },
      take: limit,
    });
    return (rows as PipelineRow[]).map(projectView);
  }

  // PR-A7 — tenant-scoped count. The reporting aggregator may pass a
  // pre-computed list of visible requisition_ids (the A3 predicate is
  // resolved upstream in RequisitionRepository.countForActor + listed
  // requisition_ids — pipeline.requisition_id is a cross-schema logical
  // ref so Prisma can't traverse the assignment relation in-query, so
  // the role-visibility predicate is composed at the service layer).
  async count(args: {
    tenant_id: string;
    requisition_ids?: readonly string[];
    status?: PipelineStatus;
  }): Promise<number> {
    return this.prisma.pipeline.count({
      where: {
        tenant_id: args.tenant_id,
        ...(args.requisition_ids === undefined
          ? {}
          : { requisition_id: { in: [...args.requisition_ids] } }),
        ...(args.status === undefined ? {} : { status: args.status }),
      },
    });
  }

  // PR-A7 + E6 Q-4 — per-PipelineStatus rollup for the reporting aggregator, as a
  // BUSINESS (person) view: each (talent, requisition) is collapsed to its CURRENT
  // episode (live if any, else latest terminal by created_at DESC, id DESC) and
  // counted ONCE, in that current stage. A re-entered talent with a historical
  // terminal episode plus a current live one is NOT double-counted (§7 / Q-4).
  // For single-episode data (the only shape possible before E6) DISTINCT ON returns
  // every row, so this is identical to the old groupBy. This is a BUSINESS helper —
  // NEVER call it from an episode/history view (those must show all episodes).
  // The optional requisition_ids list applies the upstream-resolved A3 predicate.
  // Lane 2 / L2-I (D3) — the SOURCE-EFFECTIVENESS cohort read (episode-level; reporting-native).
  // Per episode: its L2-D entry-source (origin_type, source_system), its current canonical status,
  // and its disposition reason (if dispositioned). Correlated against the canonical fill (placement
  // established) by the reporting composer. NO PII, NO Talent-trust column — episode facts only.
  async readSourceEffectivenessCohort(args: {
    tenant_id: string;
    requisition_ids?: readonly string[];
  }): Promise<Array<{
    pipeline_id: string;
    requisition_id: string;
    talent_record_id: string;
    status: PipelineStatus;
    origin_type: string | null;
    source_system: string | null;
    disposition_reason: string | null;
  }>> {
    const hasReqFilter = args.requisition_ids !== undefined;
    const params: unknown[] = hasReqFilter ? [args.tenant_id, [...args.requisition_ids!]] : [args.tenant_id];
    const reqClause = hasReqFilter ? `AND p.requisition_id = ANY($2::uuid[])` : '';
    const rows = await this.prisma.$queryRawUnsafe<Array<{
      pipeline_id: string; requisition_id: string; talent_record_id: string;
      status: string; origin_type: string | null; source_system: string | null; disposition_reason: string | null;
    }>>(
      `SELECT p.id AS pipeline_id, p.requisition_id, p.talent_record_id, p.status::text AS status,
              ep.origin_type::text AS origin_type, ep.source_system, d.reason AS disposition_reason
         FROM "pipeline"."Pipeline" p
         LEFT JOIN "pipeline"."PipelineEntryProvenance" ep ON ep.pipeline_id = p.id
         LEFT JOIN "pipeline"."PipelineDisposition" d ON d.pipeline_id = p.id
        WHERE p.tenant_id = $1::uuid ${reqClause}`,
      ...params,
    );
    return rows.map((r) => ({
      pipeline_id: r.pipeline_id,
      requisition_id: r.requisition_id,
      talent_record_id: r.talent_record_id,
      status: r.status as PipelineStatus,
      origin_type: r.origin_type,
      source_system: r.source_system,
      disposition_reason: r.disposition_reason,
    }));
  }

  async countByStatus(args: {
    tenant_id: string;
    requisition_ids?: readonly string[];
  }): Promise<Array<{ status: PipelineStatus; count: number }>> {
    const terminals = [...TERMINAL_STATUSES];
    const hasReqFilter = args.requisition_ids !== undefined;
    const reqClause = hasReqFilter ? `AND requisition_id = ANY($3::uuid[])` : '';
    const params: unknown[] = hasReqFilter
      ? [args.tenant_id, terminals, [...args.requisition_ids!]]
      : [args.tenant_id, terminals];
    const rows = await this.prisma.$queryRawUnsafe<Array<{ status: string; count: bigint }>>(
      `SELECT status, count(*)::bigint AS count FROM (
         SELECT DISTINCT ON (talent_record_id, requisition_id) status
         FROM "pipeline"."Pipeline"
         WHERE tenant_id = $1::uuid ${reqClause}
         ORDER BY talent_record_id, requisition_id,
                  (status::text = ANY($2::text[])) ASC,
                  created_at DESC, id DESC
       ) cur
       GROUP BY status`,
      ...params,
    );
    return rows.map((r) => ({
      status: r.status as PipelineStatus,
      count: Number(r.count),
    }));
  }

  // Per-company metrics — group pipeline counts by requisition_id for a status
  // set, so the reporting service can fold them up to the company via the
  // req→company map (cross-schema id-list pattern; pipeline.requisition_id is a
  // logical ref). Empty id list short-circuits (groupBy on IN [] is wasteful).
  async countByRequisition(args: {
    tenant_id: string;
    requisition_ids: readonly string[];
    statuses: readonly PipelineStatus[];
  }): Promise<Array<{ requisition_id: string; count: number }>> {
    if (args.requisition_ids.length === 0 || args.statuses.length === 0) {
      return [];
    }
    const rows = await this.prisma.pipeline.groupBy({
      by: ['requisition_id'],
      where: {
        tenant_id: args.tenant_id,
        requisition_id: { in: [...args.requisition_ids] },
        status: { in: [...args.statuses] },
      },
      _count: { _all: true },
    });
    return rows.map((r) => ({
      requisition_id: r.requisition_id as string,
      count: r._count._all,
    }));
  }

  // Active (non-terminal) requisition ids per talent, for the bounded set of
  // talent ids a caller already holds (e.g. My Desk task owners). DISTINCT so a
  // re-entered episode does not duplicate the (talent, requisition) pair. Used
  // to resolve a talent's unambiguous single active requisition — never a broad
  // pipeline scan. Visibility: `null` = see-all; empty set = nothing visible.
  async listActiveRequisitionsByTalent(args: {
    tenant_id: string;
    talent_record_ids: readonly string[];
    visible_requisition_ids: ReadonlySet<string> | null;
  }): Promise<Array<{ talent_record_id: string; requisition_id: string }>> {
    if (args.talent_record_ids.length === 0) return [];
    const where: Record<string, unknown> = {
      tenant_id: args.tenant_id,
      talent_record_id: { in: [...new Set(args.talent_record_ids)] },
      status: { in: [...ACTIVE_FLOW_STAGES] },
    };
    if (args.visible_requisition_ids !== null) {
      if (args.visible_requisition_ids.size === 0) return [];
      where['requisition_id'] = {
        in: Array.from(args.visible_requisition_ids),
      };
    }
    const rows = await this.prisma.pipeline.findMany({
      where,
      select: { talent_record_id: true, requisition_id: true },
      distinct: ['talent_record_id', 'requisition_id'],
    });
    return rows.map((r) => ({
      talent_record_id: r.talent_record_id as string,
      requisition_id: r.requisition_id as string,
    }));
  }

  // Per-company placements — list pipeline rows in a status set for a set of
  // requisitions (reporting folds them to the company). Returns the minimal
  // projection the placements surface needs. Empty id list short-circuits.
  async listByRequisitionsAndStatus(args: {
    tenant_id: string;
    requisition_ids: readonly string[];
    statuses: readonly PipelineStatus[];
    limit?: number;
  }): Promise<
    Array<{
      id: string;
      talent_record_id: string;
      requisition_id: string;
      status: PipelineStatus;
    }>
  > {
    if (args.requisition_ids.length === 0 || args.statuses.length === 0) {
      return [];
    }
    const rows = await this.prisma.pipeline.findMany({
      where: {
        tenant_id: args.tenant_id,
        requisition_id: { in: [...args.requisition_ids] },
        status: { in: [...args.statuses] },
      },
      select: {
        id: true,
        talent_record_id: true,
        requisition_id: true,
        status: true,
      },
      orderBy: { updated_at: 'desc' },
      take: Math.min(args.limit ?? 100, 500),
    });
    return rows.map((r) => ({
      id: r.id as string,
      talent_record_id: r.talent_record_id as string,
      requisition_id: r.requisition_id as string,
      status: r.status as PipelineStatus,
    }));
  }

  async listHistory(args: {
    tenant_id: string;
    pipeline_id: string;
    requestId: string;
    // Lane 2 / L2-A — AUTHZ-D4b read-visibility parity. History of a pipeline on
    // a requisition outside the actor's visible set is CONCEALED as 404 (a
    // history read must not leak a row the actor cannot see).
    visible_requisition_ids: ReadonlySet<string> | null;
  }): Promise<PipelineStatusHistoryView[]> {
    // Concealment gate: resolve the parent pipeline's visibility BEFORE returning
    // any history. Missing OR not-visible both surface as the SAME 404.
    const parent = await this.prisma.pipeline.findFirst({
      where: { tenant_id: args.tenant_id, id: args.pipeline_id },
      select: { id: true, requisition_id: true },
    });
    if (
      parent === null ||
      (args.visible_requisition_ids !== null &&
        !args.visible_requisition_ids.has(parent.requisition_id as string))
    ) {
      throw new AramoError(
        'NOT_FOUND',
        'Pipeline not found in tenant (or not visible to actor)',
        404,
        { requestId: args.requestId, details: { id: args.pipeline_id } },
      );
    }
    const rows = await this.prisma.pipelineStatusHistory.findMany({
      where: {
        tenant_id: args.tenant_id,
        pipeline_id: args.pipeline_id,
      },
      orderBy: { changed_at: 'asc' },
    });
    return (rows as PipelineStatusHistoryRow[]).map(projectHistoryView);
  }

  // AUTHZ-D4b — return the SET of pipeline IDs whose requisition is in
  // the visible-requisition set. Consumed by VisibilityResolverService
  // to memoize `visible_pipeline_ids` for the activity polymorphic OR.
  // Empty input → []; the resolver short-circuits on requisition see-all.
  async findIdsForRequisitions(args: {
    tenant_id: string;
    requisition_ids: readonly string[];
  }): Promise<string[]> {
    if (args.requisition_ids.length === 0) return [];
    const rows = await this.prisma.pipeline.findMany({
      where: {
        tenant_id: args.tenant_id,
        requisition_id: { in: Array.from(args.requisition_ids) },
      },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  // Recruiter-metrics — the pipelines (id + created_at) on a requisition set,
  // so the reporting service can window their status-history transitions and
  // compute time-to-submit. Cross-schema id-list pattern (the history rows key
  // on pipeline_id, not requisition_id). Empty id list short-circuits.
  async listForRequisitions(args: {
    tenant_id: string;
    requisition_ids: readonly string[];
    limit?: number;
  }): Promise<Array<{ id: string; requisition_id: string; created_at: Date }>> {
    if (args.requisition_ids.length === 0) return [];
    const rows = await this.prisma.pipeline.findMany({
      where: {
        tenant_id: args.tenant_id,
        requisition_id: { in: Array.from(args.requisition_ids) },
      },
      select: { id: true, requisition_id: true, created_at: true },
      take: Math.min(args.limit ?? 5000, 10000),
    });
    return rows.map((r) => ({
      id: r.id as string,
      requisition_id: r.requisition_id as string,
      created_at: r.created_at as Date,
    }));
  }

  // ── TALENT-INTEL-1 TI-1D-D — requisition resume selection (append-only) ──────

  // Append a new working-selection row (never mutates a prior row — the table is
  // DB-append-only). The current selection is the latest selected_at for the triple.
  async createRequisitionResumeSelection(args: {
    tenant_id: string;
    talent_record_id: string;
    requisition_id: string;
    resume_edition_id: string;
    selected_by: string;
    note?: string;
  }): Promise<TalentRequisitionResumeRow> {
    const row = await this.prisma.talentRequisitionResume.create({
      // id + selected_at use the schema defaults (@default(uuid()) / now()).
      data: {
        tenant_id: args.tenant_id,
        talent_record_id: args.talent_record_id,
        requisition_id: args.requisition_id,
        resume_edition_id: args.resume_edition_id,
        selected_by: args.selected_by,
        note: args.note,
      },
    });
    return row as TalentRequisitionResumeRow;
  }

  // The CURRENT working selection for (tenant, talent, requisition) = the latest
  // selected_at row. Null when the recruiter has never selected an edition for it.
  // ATS-QA-1 I-5 — two concurrent selections can share a selected_at (now() is the
  // transaction start time); `id DESC` is the deterministic tie-break, shared by
  // with the raw-SQL readers in apps/ats-service (submit-talent, submittal-workspace).
  async getCurrentRequisitionResume(args: {
    tenant_id: string;
    talent_record_id: string;
    requisition_id: string;
  }): Promise<TalentRequisitionResumeRow | null> {
    const row = await this.prisma.talentRequisitionResume.findFirst({
      where: {
        tenant_id: args.tenant_id,
        talent_record_id: args.talent_record_id,
        requisition_id: args.requisition_id,
      },
      orderBy: [{ selected_at: 'desc' }, { id: 'desc' }],
    });
    return (row as TalentRequisitionResumeRow | null) ?? null;
  }

  // Requisition Talent Board (TB-1) — BATCHED current-resume selection for a SET
  // of talent records on ONE requisition. The per-id sibling `getCurrentRequisitionResume`
  // would fan out N queries across a Board's talent set (N+1, directive §19); this
  // issues ONE `talent_record_id IN (...)` read and reduces to the current (MAX
  // selected_at) selection per talent in memory. Read-only; tenant-scoped. Empty
  // input set → empty Map (no query).
  async listCurrentRequisitionResumes(args: {
    tenant_id: string;
    requisition_id: string;
    talent_record_ids: readonly string[];
  }): Promise<Map<string, TalentRequisitionResumeRow>> {
    const out = new Map<string, TalentRequisitionResumeRow>();
    if (args.talent_record_ids.length === 0) return out;
    const rows = (await this.prisma.talentRequisitionResume.findMany({
      where: {
        tenant_id: args.tenant_id,
        requisition_id: args.requisition_id,
        talent_record_id: { in: Array.from(new Set(args.talent_record_ids)) },
      },
      // ATS-QA-1 I-5 — same deterministic tie-break as getCurrentRequisitionResume.
      orderBy: [{ selected_at: 'desc' }, { id: 'desc' }],
    })) as TalentRequisitionResumeRow[];
    // `desc` → the first row seen per talent is the current (MAX selected_at) one.
    for (const row of rows) {
      if (!out.has(row.talent_record_id)) out.set(row.talent_record_id, row);
    }
    return out;
  }

  // Requisition Talent Board (TB-1) — BATCHED latest status-transition timestamp for
  // a SET of pipelines. Feeds the Board's days-in-stage derivation (§22): the current
  // status was entered at the MAX(changed_at) history row for that pipeline. One
  // `pipeline_id IN (...)` read (dominant index `[tenant_id, pipeline_id, changed_at]`);
  // reduce to the latest entry per pipeline in memory — never a per-card `listHistory`
  // loop. Read-only; tenant-scoped. Empty input → empty Map.
  async listLatestStatusEntryForPipelines(args: {
    tenant_id: string;
    pipeline_ids: readonly string[];
  }): Promise<Map<string, { status_to: PipelineStatus; changed_at: Date }>> {
    const out = new Map<string, { status_to: PipelineStatus; changed_at: Date }>();
    if (args.pipeline_ids.length === 0) return out;
    const rows = (await this.prisma.pipelineStatusHistory.findMany({
      where: {
        tenant_id: args.tenant_id,
        pipeline_id: { in: Array.from(new Set(args.pipeline_ids)) },
      },
      orderBy: { changed_at: 'desc' },
      select: { pipeline_id: true, status_to: true, changed_at: true },
    })) as Array<{ pipeline_id: string; status_to: PipelineStatus; changed_at: Date }>;
    for (const row of rows) {
      if (!out.has(row.pipeline_id)) {
        out.set(row.pipeline_id, { status_to: row.status_to, changed_at: row.changed_at });
      }
    }
    return out;
  }

}

// Talent Lifecycle R1–R5 Impl Directive v1.2 §5.3 (T-1/T-2) — the requisition status read
// INSIDE a Pipeline transaction, FOR SHARE (conflicts with the status writer's FOR UPDATE /
// UPDATE; never FOR KEY SHARE). Tenant-pinned; null when the requisition does not resolve in
// the tenant (fail-closed at the caller). libs/pipeline already depends on @aramo/requisition
// (no new nx edge); the read is a cross-schema raw SELECT on the transaction's connection.
async function lockRequisitionStatusInTx(
  tx: { $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T> },
  tenant_id: string,
  requisition_id: string,
): Promise<string | null> {
  const rows = await tx.$queryRawUnsafe<Array<{ status: string }>>(
    `SELECT "status"::text AS status FROM "requisition"."Requisition"
      WHERE "id" = $1::uuid AND "tenant_id" = $2::uuid FOR SHARE`,
    requisition_id,
    tenant_id,
  );
  return rows[0]?.status ?? null;
}

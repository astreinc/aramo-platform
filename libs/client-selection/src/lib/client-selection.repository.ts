import { Injectable, Logger } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';
import { AramoError } from '@aramo/common';

import {
  canTransitionClientSelection,
  type ClientSelectionState,
} from './client-selection-state.js';
import type { ClientSelectionProcessView } from './dto/client-selection-process.view.js';
import { PrismaService } from './prisma/prisma.service.js';

interface ProcessRow {
  id: string;
  tenant_id: string;
  site_id: string | null;
  submittal_id: string;
  requisition_id: string;
  talent_id: string;
  state: ClientSelectionState;
  version: number;
  created_at: Date;
  updated_at: Date;
}

function projectView(row: ProcessRow): ClientSelectionProcessView {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    site_id: row.site_id,
    submittal_id: row.submittal_id,
    requisition_id: row.requisition_id,
    talent_id: row.talent_id,
    state: row.state,
    version: row.version,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

// Lane 2 / L2-F (F1) — the ClientSelectionProcess write + read surface + the ENFORCED
// state machine. One process per Submittal lineage (the @@unique on submittal_id is
// the DB floor; the create's governed existence check is the documented refusal).
// Every transition is CAS-guarded + appends one immutable ClientSelectionEvent + one
// OutboxEvent in the SAME tx (atomic). Reads/writes conceal cross-visibility rows as
// 404 (never 403) — the pipeline concealment precedent.
@Injectable()
export class ClientSelectionProcessRepository {
  private readonly logger = new Logger(ClientSelectionProcessRepository.name);

  constructor(private readonly prisma: PrismaService) {}

  // Create the process at CLIENT_REVIEW. The apps/ats-service orchestration has already
  // resolved + validated the Submittal lineage (existence + same tenant) and the
  // denormalized keys (requisition_id/talent_id from the Submittal, site_id from the
  // linked Pipeline). A duplicate Submittal link trips the @@unique →
  // CLIENT_SELECTION_SUBMITTAL_INVALID (409).
  async create(args: {
    tenant_id: string;
    submittal_id: string;
    requisition_id: string;
    talent_id: string;
    site_id?: string | null;
    created_by_id?: string;
    requestId?: string;
  }): Promise<ClientSelectionProcessView> {
    try {
      const row = await this.prisma.$transaction(async (tx) => {
        const created = await tx.clientSelectionProcess.create({
          data: {
            tenant_id: args.tenant_id,
            site_id: args.site_id ?? null,
            submittal_id: args.submittal_id,
            requisition_id: args.requisition_id,
            talent_id: args.talent_id,
            state: 'CLIENT_REVIEW',
            ...(args.created_by_id === undefined
              ? {}
              : { created_by_id: args.created_by_id }),
          },
        });
        // Birth event (null -> CLIENT_REVIEW) so the append-only log is complete from
        // the first instant.
        await tx.clientSelectionEvent.create({
          data: {
            id: uuidv7(),
            tenant_id: args.tenant_id,
            subject_type: 'process',
            subject_id: created.id,
            event_type: 'client_selection.process.created',
            event_payload: {
              client_selection_process_id: created.id,
              submittal_id: args.submittal_id,
              requisition_id: args.requisition_id,
              talent_id: args.talent_id,
              state: 'CLIENT_REVIEW',
            },
          },
        });
        await tx.outboxEvent.create({
          data: {
            id: uuidv7(),
            tenant_id: args.tenant_id,
            event_type: 'client_selection.process.created',
            event_payload: {
              client_selection_process_id: created.id,
              submittal_id: args.submittal_id,
              requisition_id: args.requisition_id,
              talent_id: args.talent_id,
            },
          },
        });
        return created;
      });
      return projectView(row as ProcessRow);
    } catch (err) {
      if (isSubmittalUniqueViolation(err)) {
        throw new AramoError(
          'CLIENT_SELECTION_SUBMITTAL_INVALID',
          'A client-selection process already exists for this submittal',
          409,
          {
            requestId: args.requestId ?? 'client-selection-create',
            details: { submittal_id: args.submittal_id },
          },
        );
      }
      throw err;
    }
  }

  async findById(args: {
    tenant_id: string;
    id: string;
    visible_requisition_ids: ReadonlySet<string> | null;
  }): Promise<ClientSelectionProcessView | null> {
    const row = await this.prisma.clientSelectionProcess.findFirst({
      where: { tenant_id: args.tenant_id, id: args.id },
    });
    if (row === null) return null;
    if (
      args.visible_requisition_ids !== null &&
      !args.visible_requisition_ids.has((row as ProcessRow).requisition_id)
    ) {
      return null; // concealed — caller surfaces 404
    }
    return projectView(row as ProcessRow);
  }

  async findBySubmittalId(args: {
    tenant_id: string;
    submittal_id: string;
  }): Promise<ClientSelectionProcessView | null> {
    const row = await this.prisma.clientSelectionProcess.findFirst({
      where: { tenant_id: args.tenant_id, submittal_id: args.submittal_id },
    });
    return row === null ? null : projectView(row as ProcessRow);
  }

  // Requisition Talent Board (TB-1) — BATCHED read of the client-selection
  // processes for a SET of submittals. The per-id `findBySubmittalId` would fan
  // out N queries across a Board's submittal set (N+1, directive §19); this issues
  // ONE `submittal_id IN (...)` read. The caller passes ALREADY visibility-scoped
  // submittal ids (the Board resolves submittal visibility upstream via the
  // requisition-scoped submittal read), so no re-derivation of visibility here.
  // Read-only; tenant-scoped. Empty input → [].
  async listBySubmittalIds(args: {
    tenant_id: string;
    submittal_ids: readonly string[];
  }): Promise<ClientSelectionProcessView[]> {
    if (args.submittal_ids.length === 0) return [];
    const rows = await this.prisma.clientSelectionProcess.findMany({
      where: {
        tenant_id: args.tenant_id,
        submittal_id: { in: Array.from(new Set(args.submittal_ids)) },
      },
    });
    return (rows as ProcessRow[]).map(projectView);
  }

  // My-Desk "Awaiting client" read — the processes still in CLIENT_REVIEW for a
  // caller's visible requisitions, oldest first. Narrow by design: state is
  // fixed to the awaiting-decision state and the requisition set is the
  // already-resolved visibility set (null = see-all short-circuit; empty set =
  // nothing visible). A read projection only — no transition, no state.
  async listInReviewForRequisitions(args: {
    tenant_id: string;
    visible_requisition_ids: ReadonlySet<string> | null;
    limit?: number;
  }): Promise<ClientSelectionProcessView[]> {
    const limit = Math.min(args.limit ?? 100, 200);
    const where: Record<string, unknown> = {
      tenant_id: args.tenant_id,
      state: 'CLIENT_REVIEW' satisfies ClientSelectionState,
    };
    if (args.visible_requisition_ids !== null) {
      if (args.visible_requisition_ids.size === 0) return [];
      where['requisition_id'] = {
        in: Array.from(args.visible_requisition_ids),
      };
    }
    const rows = await this.prisma.clientSelectionProcess.findMany({
      where,
      orderBy: { created_at: 'asc' },
      take: limit,
    });
    return (rows as ProcessRow[]).map(projectView);
  }

  // My-Desk "with client" count — non-terminal processes (CLIENT_REVIEW ∪
  // INTERVIEW: a submittal sitting with the client with no final decision) per
  // requisition, via an indexed groupBy (no row loading). Terminal SELECTED /
  // DECLINED / WITHDRAWN are excluded. Visibility is the caller's already-
  // resolved requisition set.
  async countWithClientByRequisition(args: {
    tenant_id: string;
    requisition_ids: readonly string[];
  }): Promise<Array<{ requisition_id: string; count: number }>> {
    if (args.requisition_ids.length === 0) return [];
    const rows = await this.prisma.clientSelectionProcess.groupBy({
      by: ['requisition_id'],
      where: {
        tenant_id: args.tenant_id,
        requisition_id: { in: [...args.requisition_ids] },
        state: {
          in: ['CLIENT_REVIEW', 'INTERVIEW'] satisfies ClientSelectionState[],
        },
      },
      _count: { _all: true },
    });
    return rows.map((r) => ({
      requisition_id: r.requisition_id as string,
      count: r._count._all,
    }));
  }

  // Drive a legal, CAS-guarded state transition. Concealment (404) + CAS (409) +
  // legality (422) precede the atomic tx (UPDATE + event + outbox).
  async transition(args: {
    tenant_id: string;
    id: string;
    to_state: ClientSelectionState;
    expected_version: number;
    changed_by_id: string;
    requestId: string;
    visible_requisition_ids: ReadonlySet<string> | null;
    note?: string;
    // L3-E (P3) — structured withdrawal/decision provenance. A stable cause code
    // (e.g. talent_withdrew / recruiter_withdrew / client_withdrew / administrative)
    // so materially different DECLINED/WITHDRAWN causes are NOT collapsed. Optional +
    // open (no rigid enum this slice); persisted immutably alongside the actor.
    reason_code?: string;
  }): Promise<ClientSelectionProcessView> {
    const current = await this.prisma.clientSelectionProcess.findFirst({
      where: { tenant_id: args.tenant_id, id: args.id },
    });
    // Concealment: missing OR not-visible both surface as the SAME 404.
    if (
      current === null ||
      (args.visible_requisition_ids !== null &&
        !args.visible_requisition_ids.has((current as ProcessRow).requisition_id))
    ) {
      throw new AramoError(
        'NOT_FOUND',
        'Client-selection process not found in tenant (or not visible to actor)',
        404,
        { requestId: args.requestId, details: { id: args.id } },
      );
    }

    const cur = current as ProcessRow;
    // CAS — a stale expected_version means a concurrent transition already advanced
    // the row; refuse before any write.
    if (args.expected_version !== cur.version) {
      throw new AramoError(
        'CLIENT_SELECTION_TRANSITION_CONFLICT',
        'Client-selection process was modified concurrently; refresh and retry',
        409,
        {
          requestId: args.requestId,
          details: {
            client_selection_process_id: args.id,
            current_state: cur.state,
            current_version: cur.version,
          },
        },
      );
    }

    // No-op guard — same state, no write.
    if (cur.state === args.to_state) {
      return projectView(cur);
    }

    // Legality — illegal target → 422.
    if (!canTransitionClientSelection(cur.state, args.to_state)) {
      throw new AramoError(
        'INVALID_CLIENT_SELECTION_TRANSITION',
        `Illegal client-selection transition: ${cur.state} -> ${args.to_state}`,
        422,
        {
          requestId: args.requestId,
          details: {
            client_selection_process_id: args.id,
            from_state: cur.state,
            to_state: args.to_state,
          },
        },
      );
    }

    const fromState = cur.state;
    const note = args.note ?? null;
    const reasonCode = args.reason_code ?? null;
    const updated = await this.prisma.$transaction(async (tx) => {
      // ATOMIC CAS — the version guard lives in the WRITE, not in the prior in-memory
      // read. The pre-read check above is advisory (a fast, friendly 409 for the common
      // non-concurrent case); it is NOT the concurrency floor. Concurrent writers that
      // all passed that stale check funnel here, where the row lock serializes them and
      // ONLY the writer still matching `version: expected_version` advances the row.
      // Everyone else matches 0 rows → conflict, with NO event/outbox written (the throw
      // rolls the tx back). A non-guarded `update({ where: { id } })` here was a
      // read-then-write TOCTOU that let two concurrent transitions both commit.
      const res = await tx.clientSelectionProcess.updateMany({
        where: {
          id: args.id,
          tenant_id: args.tenant_id,
          version: args.expected_version,
        },
        data: { state: args.to_state, version: { increment: 1 } },
      });
      if (res.count === 0) {
        const latest = (await tx.clientSelectionProcess.findFirst({
          where: { tenant_id: args.tenant_id, id: args.id },
        })) as ProcessRow | null;
        throw new AramoError(
          'CLIENT_SELECTION_TRANSITION_CONFLICT',
          'Client-selection process was modified concurrently; refresh and retry',
          409,
          {
            requestId: args.requestId,
            details: {
              client_selection_process_id: args.id,
              current_state: latest?.state ?? cur.state,
              current_version: latest?.version ?? cur.version,
            },
          },
        );
      }
      const u = (await tx.clientSelectionProcess.findFirstOrThrow({
        where: { id: args.id },
      })) as ProcessRow;
      await tx.clientSelectionEvent.create({
        data: {
          id: uuidv7(),
          tenant_id: args.tenant_id,
          subject_type: 'process',
          subject_id: args.id,
          event_type: 'client_selection.process.state_transition',
          event_payload: {
            client_selection_process_id: args.id,
            from_state: fromState,
            to_state: args.to_state,
            version: u.version,
            // L3-E (P3) — immutable provenance: WHO drove the transition + the structured
            // cause. Previously only `note` was persisted (actor was lost from the log).
            changed_by_id: args.changed_by_id,
            reason_code: reasonCode,
            note,
          },
        },
      });
      await tx.outboxEvent.create({
        data: {
          id: uuidv7(),
          tenant_id: args.tenant_id,
          event_type: 'client_selection.process.state_transition',
          event_payload: {
            client_selection_process_id: args.id,
            from_state: fromState,
            to_state: args.to_state,
            version: u.version,
          },
        },
      });
      return u;
    });

    this.logger.log({
      event: 'client_selection_transitioned',
      tenant_id: args.tenant_id,
      client_selection_process_id: args.id,
      from_state: fromState,
      to_state: args.to_state,
    });
    return projectView(updated as ProcessRow);
  }
}

// The @@unique(submittal_id) violation → exact-name translation (Prisma-7/PrismaPg:
// check meta.target AND the driver-adapter originalMessage, per the P2002 shape).
function isSubmittalUniqueViolation(err: unknown): boolean {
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
  const named = 'ClientSelectionProcess_submittal_id_key';
  const target = e.meta?.target;
  const original = e.meta?.driverAdapterError?.cause?.originalMessage;
  return (
    (typeof target === 'string' && target.includes(named)) ||
    (Array.isArray(target) &&
      target.some((t) => typeof t === 'string' && t.includes(named))) ||
    (typeof original === 'string' && original.includes(named)) ||
    (typeof e.message === 'string' &&
      (e.message.includes(named) || e.message.includes('submittal_id')))
  );
}

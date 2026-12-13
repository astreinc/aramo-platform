import { Injectable, Logger } from '@nestjs/common';
import { AramoError, type VisibilityContextShape } from '@aramo/common';

import type { ActivityView } from './dto/activity.view.js';
import type { ActivityType } from './dto/activity-type.js';
import type { CreateActivityRequestDto } from './dto/create-activity-request.dto.js';
import { DEFAULT_NOTE_CATEGORY } from './dto/note-category.js';
import { DEFAULT_NOTE_VISIBILITY } from './dto/note-visibility.js';
import { DEFAULT_NOTE_BODY_FORMAT } from './dto/note-body-format.js';
import { PrismaService } from './prisma/prisma.service.js';

// ActivityRepository — write + read surface for Activity.
//
// The HTTP-driven `create(...)` path is the recruiter-authored manual
// surface (kinds: note | call | email_logged). The programmatic
// pipeline-transition path goes through `insertActivityInTx` (a raw-SQL
// helper exported from this lib that mirrors @aramo/metering's
// recordUsage) — it is composed into the pipeline transition's
// $transaction so the Activity row commits iff the pipeline state
// change commits (PR-A1c Ruling 6 atomicity, applied to activity).

// The 1:1 note extension as returned by `include: { note: true }`.
interface ActivityNoteRel {
  category: string;
  visibility: string;
  body_format: string;
  is_pinned: boolean;
  pinned_at: Date | null;
  pinned_by_id: string | null;
}

interface ActivityRow {
  id: string;
  tenant_id: string;
  site_id: string | null;
  type: ActivityType;
  subject_type: string | null;
  subject_id: string | null;
  notes: string | null;
  created_by_id: string | null;
  created_at: Date;
  redacted_at: Date | null;
  redacted_by: string | null;
  redaction_reason_code: string | null;
  redaction_reason: string | null;
  // Present when the row was read with `include: { note: true }`. `null` for
  // non-note activity; `undefined` when the caller did not include the relation.
  note?: ActivityNoteRel | null;
}

// Project the returned shape. RN-1 note attributes come from the 1:1 note
// relation; for non-note activity (or when the relation was not included) they
// project as null / is_pinned=false. Every VIEW-producing read path includes
// the relation, so a note always projects its real attributes.
function projectView(row: ActivityRow): ActivityView {
  const note = row.note ?? null;
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    site_id: row.site_id,
    type: row.type,
    subject_type: row.subject_type,
    subject_id: row.subject_id,
    notes: row.notes,
    created_by_id: row.created_by_id,
    created_at: row.created_at.toISOString(),
    redacted_at: row.redacted_at === null ? null : row.redacted_at.toISOString(),
    redacted_by: row.redacted_by,
    redaction_reason_code: row.redaction_reason_code,
    redaction_reason: row.redaction_reason,
    category: note === null ? null : (note.category as ActivityView['category']),
    visibility:
      note === null ? null : (note.visibility as ActivityView['visibility']),
    body_format:
      note === null ? null : (note.body_format as ActivityView['body_format']),
    is_pinned: note === null ? false : note.is_pinned,
    pinned_at:
      note === null || note.pinned_at === null
        ? null
        : note.pinned_at.toISOString(),
    pinned_by_id: note === null ? null : note.pinned_by_id,
  };
}

@Injectable()
export class ActivityRepository {
  private readonly logger = new Logger(ActivityRepository.name);

  constructor(private readonly prisma: PrismaService) {}

  // -------------------------------------------------------------------------
  // Write path — manual recruiter entries (HTTP)
  // -------------------------------------------------------------------------

  async create(args: {
    tenant_id: string;
    created_by_id: string;
    input: CreateActivityRequestDto;
    requestId: string;
  }): Promise<ActivityView> {
    const input = args.input;

    // Non-note manual entry (call | email_logged) — no note extension, no
    // lifecycle ledger. Single insert, unchanged behaviour.
    if (input.type !== 'note') {
      const row = await this.prisma.activity.create({
        data: {
          tenant_id: args.tenant_id,
          site_id: input.site_id ?? null,
          type: input.type,
          subject_type: input.subject_type ?? null,
          subject_id: input.subject_id ?? null,
          notes: input.notes ?? null,
          created_by_id: args.created_by_id,
        },
        include: { note: true },
      });
      return projectView(row as ActivityRow);
    }

    // RN-1 note — a note requires a non-empty body (D-6). Length bounds
    // (1..20000) are enforced by the DTO; this guards the note-specific
    // "body required" rule that call/email are exempt from.
    const body = input.notes?.trim() ?? '';
    if (body === '') {
      throw new AramoError('INVALID_REQUEST', 'A note requires a body', 400, {
        requestId: args.requestId,
      });
    }
    const category = input.category ?? DEFAULT_NOTE_CATEGORY;
    const visibility = input.visibility ?? DEFAULT_NOTE_VISIBILITY;
    const pinned = input.pinned === true;
    const now = new Date();

    // CREATED is appended transactionally with the Activity + ActivityNote
    // (RN-1-A1 rule 9). A pin-at-create is captured in the CREATED event's
    // metadata (is_pinned=true) — NOT a separate PINNED event — so creation is
    // exactly one lifecycle event.
    const row = await this.prisma.$transaction(async (tx) => {
      const activity = await tx.activity.create({
        data: {
          tenant_id: args.tenant_id,
          site_id: input.site_id ?? null,
          type: 'note',
          subject_type: input.subject_type ?? null,
          subject_id: input.subject_id ?? null,
          notes: body,
          created_by_id: args.created_by_id,
        },
      });
      await tx.activityNote.create({
        data: {
          activity_id: activity.id,
          category,
          visibility,
          body_format: DEFAULT_NOTE_BODY_FORMAT,
          is_pinned: pinned,
          pinned_at: pinned ? now : null,
          pinned_by_id: pinned ? args.created_by_id : null,
        },
      });
      await tx.activityNoteEvent.create({
        data: {
          tenant_id: args.tenant_id,
          activity_id: activity.id,
          event_type: 'CREATED',
          actor_user_id: args.created_by_id,
          metadata: { category, visibility, is_pinned: pinned },
        },
      });
      return tx.activity.findFirstOrThrow({
        where: { id: activity.id },
        include: { note: true },
      });
    });
    return projectView(row as ActivityRow);
  }

  // -------------------------------------------------------------------------
  // Pin / unpin — RN-1 (D-3). Pin metadata carries provenance
  // (is_pinned/pinned_at/pinned_by_id). Pinning does NOT reorder the
  // chronological timeline. A real transition appends exactly one
  // PINNED/UNPINNED event transactionally (RN-1-A1 rule 10); a no-op transition
  // (already in the desired state) appends NOTHING (rule 12). Redacted notes
  // cannot be pinned. PRIVATE notes are only pin-visible to their author (the
  // privacy where-clause), so a non-author cannot pin a note they cannot see.
  // -------------------------------------------------------------------------
  async setPinned(args: {
    tenant_id: string;
    id: string;
    actor_user_id: string;
    pinned: boolean;
    requestId: string;
  }): Promise<ActivityView> {
    const existing = await this.prisma.activity.findFirst({
      where: {
        tenant_id: args.tenant_id,
        id: args.id,
        AND: [buildNotePrivacyWhere(args.actor_user_id)],
      },
      include: { note: true },
    });
    if (existing === null) {
      throw new AramoError('NOT_FOUND', 'Activity not found in tenant', 404, {
        requestId: args.requestId,
        details: { id: args.id },
      });
    }
    const note = (existing as ActivityRow).note ?? null;
    if (existing.type !== 'note' || note === null) {
      throw new AramoError(
        'ACTIVITY_NOT_PINNABLE',
        'Only note activity can be pinned',
        422,
        { requestId: args.requestId, details: { id: args.id, type: existing.type } },
      );
    }
    if (args.pinned && existing.redacted_at !== null) {
      throw new AramoError(
        'ACTIVITY_NOT_PINNABLE',
        'A redacted note cannot be pinned',
        422,
        { requestId: args.requestId, details: { id: args.id } },
      );
    }
    // Idempotency (rule 12) — no state change, no event.
    if (note.is_pinned === args.pinned) {
      return projectView(existing as ActivityRow);
    }
    const now = new Date();
    const row = await this.prisma.$transaction(async (tx) => {
      await tx.activityNote.update({
        where: { activity_id: args.id },
        data: args.pinned
          ? { is_pinned: true, pinned_at: now, pinned_by_id: args.actor_user_id }
          : { is_pinned: false, pinned_at: null, pinned_by_id: null },
      });
      await tx.activityNoteEvent.create({
        data: {
          tenant_id: args.tenant_id,
          activity_id: args.id,
          event_type: args.pinned ? 'PINNED' : 'UNPINNED',
          actor_user_id: args.actor_user_id,
          metadata: {},
        },
      });
      return tx.activity.findFirstOrThrow({
        where: { id: args.id },
        include: { note: true },
      });
    });
    return projectView(row as ActivityRow);
  }

  // -------------------------------------------------------------------------
  // Redaction — the ONLY update path (Charter §4 Amendment). redact-never-delete.
  //
  // Posture (§6): this is the single controlled update method on the repository.
  // It writes ONLY the four redaction columns and clears `notes`; the explicit
  // `data` object cannot touch any other column. R3 (type='note' only) and R5
  // (no re-redact) are enforced HERE, server-side and defence-in-depth — a
  // direct call rejects a non-note or an already-redacted row, not just the
  // controller. There is no un-redact method: once written these columns are
  // never cleared. (The pre-existing `repointTalentRecordRefs` remains the only
  // other write, a raw-SQL subject_id repoint for TR-2a identity merge — it is
  // not a Prisma update surface.)
  // -------------------------------------------------------------------------

  async redact(args: {
    tenant_id: string;
    id: string;
    redacted_by: string;
    redaction_reason_code: string;
    redaction_reason: string;
    requestId: string;
  }): Promise<ActivityView> {
    const existing = await this.prisma.activity.findFirst({
      where: { tenant_id: args.tenant_id, id: args.id },
    });
    if (existing === null) {
      throw new AramoError('NOT_FOUND', 'Activity not found in tenant', 404, {
        requestId: args.requestId,
        details: { id: args.id },
      });
    }
    // R3 — only recruiter-authored notes are redactable. System activity
    // (pipeline_status_change etc.) records what happened; redacting it would
    // falsify history. Enforced server-side, never by hiding a button.
    if (existing.type !== 'note') {
      throw new AramoError(
        'ACTIVITY_NOT_REDACTABLE',
        'Only note activity can be redacted',
        422,
        { requestId: args.requestId, details: { id: args.id, type: existing.type } },
      );
    }
    // R5 — irreversible and single-shot. An already-redacted row is never
    // re-redacted (and there is no un-redact path anywhere).
    if (existing.redacted_at !== null) {
      throw new AramoError(
        'ACTIVITY_ALREADY_REDACTED',
        'Activity is already redacted',
        409,
        { requestId: args.requestId, details: { id: args.id } },
      );
    }
    // RN-1-A1 rule 11 — the redact-never-delete mutation and the REDACTED
    // lifecycle event are one transaction. R5 (above) guarantees at most one
    // REDACTED event per note.
    const row = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.activity.update({
        where: { id: args.id },
        data: {
          notes: null,
          redacted_at: new Date(),
          redacted_by: args.redacted_by,
          redaction_reason_code: args.redaction_reason_code,
          redaction_reason: args.redaction_reason,
        },
        include: { note: true },
      });
      await tx.activityNoteEvent.create({
        data: {
          tenant_id: args.tenant_id,
          activity_id: args.id,
          event_type: 'REDACTED',
          actor_user_id: args.redacted_by,
          metadata: { reason_code: args.redaction_reason_code },
        },
      });
      return updated;
    });
    return projectView(row as ActivityRow);
  }

  // -------------------------------------------------------------------------
  // Read path
  // -------------------------------------------------------------------------

  async findById(args: {
    tenant_id: string;
    id: string;
  }): Promise<ActivityView | null> {
    const row = await this.prisma.activity.findFirst({
      where: { tenant_id: args.tenant_id, id: args.id },
      include: { note: true },
    });
    return row === null ? null : projectView(row as ActivityRow);
  }

  /**
   * List activity. When `subject_type` + `subject_id` are both supplied,
   * scopes to the polymorphic subject (e.g. activity for one Pipeline);
   * otherwise returns the recent tenant stream. A partial filter (only
   * one of the two) is ignored at the where-clause level so that the
   * read remains permissive — the controller-side ValidationPipe
   * already strips unknown queries on the route.
   */
  async list(args: {
    tenant_id: string;
    subject_type?: string;
    subject_id?: string;
    limit?: number;
  }): Promise<ActivityView[]> {
    const limit = Math.min(args.limit ?? 50, 200);
    const bothSubjectFiltersProvided =
      args.subject_type !== undefined && args.subject_id !== undefined;
    const rows = await this.prisma.activity.findMany({
      where: {
        tenant_id: args.tenant_id,
        ...(bothSubjectFiltersProvided
          ? { subject_type: args.subject_type, subject_id: args.subject_id }
          : {}),
      },
      include: { note: true },
      orderBy: { created_at: 'desc' },
      take: limit,
    });
    return (rows as ActivityRow[]).map(projectView);
  }

  // PR-A7 — tenant-scoped count for the reporting aggregator.
  async count(args: { tenant_id: string }): Promise<number> {
    return this.prisma.activity.count({
      where: { tenant_id: args.tenant_id },
    });
  }

  // Segment 3 — BATCH read for the talent-records list enrichment (the
  // last_activity_at read-model). Set-based over the page's id set (one
  // groupBy query, never per-row). talent_record activities are pool-open
  // (the §5 boundary), so this is tenant-wide — no visibility filter.
  // Returns talent_record_id → most-recent activity timestamp (ISO); ids with
  // no activity are simply absent from the map.
  // CRM-4 — latest REAL contact logged as Activity (kinds call | email_logged
  // ONLY; note / pipeline_status_change are NOT contact, per directive §8). Per
  // talent: the most-recent such row's instant + channel + actor. Distinct from
  // findLastActivityForTalentIds, which is type-blind (last *activity*, not
  // last *contact*) and must NOT be re-pointed (CRM-2 facets + in_touch_6mo use it).
  async findLatestContactForTalentIds(args: {
    tenant_id: string;
    talent_record_ids: readonly string[];
  }): Promise<Map<string, { occurred_at: string; channel: 'Call' | 'Email'; actor_id: string | null }>> {
    if (args.talent_record_ids.length === 0) return new Map();
    const rows = await this.prisma.activity.findMany({
      where: {
        tenant_id: args.tenant_id,
        subject_type: 'talent_record',
        subject_id: { in: [...args.talent_record_ids] },
        type: { in: ['call', 'email_logged'] },
      },
      select: { subject_id: true, created_at: true, type: true, created_by_id: true },
      orderBy: { created_at: 'desc' },
    });
    const out = new Map<string, { occurred_at: string; channel: 'Call' | 'Email'; actor_id: string | null }>();
    for (const r of rows) {
      if (r.subject_id === null || out.has(r.subject_id)) continue; // first = latest
      out.set(r.subject_id, {
        occurred_at: r.created_at.toISOString(),
        channel: r.type === 'call' ? 'Call' : 'Email',
        actor_id: (r.created_by_id as string | null) ?? null,
      });
    }
    return out;
  }

  // CRM-4 — talent ids with a REAL contact (call | email_logged) since a cutoff.
  // Feeds the "Not contacted 90+ days" DENYLIST (exclude the recently-contacted);
  // never-contacted are naturally absent → correctly NOT excluded.
  async findContactedTalentIdsSince(args: {
    tenant_id: string;
    since: Date;
    limit: number;
  }): Promise<string[]> {
    const rows = await this.prisma.activity.findMany({
      where: {
        tenant_id: args.tenant_id,
        subject_type: 'talent_record',
        type: { in: ['call', 'email_logged'] },
        created_at: { gte: args.since },
      },
      select: { subject_id: true },
      distinct: ['subject_id'],
      take: args.limit,
    });
    return rows
      .map((r) => r.subject_id)
      .filter((x): x is string => x !== null);
  }

  async findLastActivityForTalentIds(args: {
    tenant_id: string;
    talent_record_ids: readonly string[];
  }): Promise<Map<string, string>> {
    if (args.talent_record_ids.length === 0) return new Map();
    const rows = await this.prisma.activity.groupBy({
      by: ['subject_id'],
      where: {
        tenant_id: args.tenant_id,
        subject_type: 'talent_record',
        subject_id: { in: [...args.talent_record_ids] },
      },
      _max: { created_at: true },
    });
    const out = new Map<string, string>();
    for (const r of rows) {
      const ts = r._max.created_at;
      if (r.subject_id !== null && ts !== null) {
        out.set(r.subject_id, ts.toISOString());
      }
    }
    return out;
  }

  // Segment 4c — preset resolution ("In touch <6mo"). Returns the DISTINCT
  // talent_record ids with ANY activity at/after `since`, tenant-wide
  // (talent_record activity is pool-open — the §5 boundary). Bounded by
  // `limit`: at most limit+1 distinct ids so apps/ats-service can detect "over the
  // 4b materialize guard" without resolving an unbounded list. The recency
  // range leads on the (tenant_id, created_at) index; subject_type is a
  // residual filter.
  async findTalentIdsWithActivitySince(args: {
    tenant_id: string;
    since: Date;
    limit: number;
  }): Promise<string[]> {
    const rows = await this.prisma.activity.findMany({
      where: {
        tenant_id: args.tenant_id,
        subject_type: 'talent_record',
        subject_id: { not: null },
        created_at: { gte: args.since },
      },
      select: { subject_id: true },
      distinct: ['subject_id'],
      take: args.limit + 1,
      orderBy: { created_at: 'desc' },
    });
    return rows
      .map((r) => r.subject_id)
      .filter((x): x is string => x !== null);
  }

  // TR-2a-B3b (DDR-3 §4) — OPERATIONAL re-point of the polymorphic talent-record
  // link: move rows whose subject_id == from_record_id AND subject_type ==
  // 'talent_record' to to_record_id, tenant-scoped. The discriminator filter is
  // load-bearing — a requisition/company/contact row that happens to share the id
  // space is never touched. Idempotent (re-run matches nothing). No unique key on
  // the id column → no collision → removed_rows always [].
  async repointTalentRecordRefs(args: {
    tenant_id: string;
    from_record_id: string;
    to_record_id: string;
    only_ids?: string[];
  }): Promise<{ repointed_ids: string[]; removed_rows: unknown[] }> {
    const params: unknown[] = [
      args.to_record_id,
      args.from_record_id,
      args.tenant_id,
    ];
    let idFilter = '';
    if (args.only_ids && args.only_ids.length > 0) {
      params.push(args.only_ids);
      idFilter = `AND id = ANY($${params.length}::uuid[])`;
    }
    const rows = await this.prisma.$queryRawUnsafe<Array<{ id: string }>>(
      `UPDATE "activity"."Activity" SET subject_id = $1::uuid
         WHERE subject_id = $2::uuid AND tenant_id = $3::uuid AND subject_type = 'talent_record' ${idFilter}
       RETURNING id`,
      ...params,
    );
    return { repointed_ids: rows.map((r) => r.id), removed_rows: [] };
  }

  // AUTHZ-D4b — visibility-scoped read paths.
  //
  // Activity is the POLYMORPHIC entity — subject_type discriminates the
  // visibility resolution:
  //   - 'pipeline'      → subject_id ∈ visible_pipeline_ids
  //   - 'requisition'   → subject_id ∈ visible_requisition_ids
  //   - 'company'       → subject_id ∈ visible_client_ids
  //   - 'talent_record' → UNRESTRICTED (pool-open per the §5 boundary —
  //                       a talent note is a talent read; tenant-wide)
  //   - 'contact'       → CONTACTS-1 H-3: see_all_company, else subject_id ∈
  //                       visible_contact_ids (the contact ids the controller
  //                       has already resolved as visible through the
  //                       ACTIVITY_CONTACT_SUBJECT port; absent = none)
  //
  // Implemented as a single Prisma `where` (one query-layer OR per
  // DDR D6 — NO post-query filter, NO leak risk). When the actor has
  // see_all_company AND see_all_requisition, the visibility OR is
  // dropped entirely (every row is visible).
  async findByIdForActor(args: {
    tenant_id: string;
    id: string;
    actor_user_id: string;
    visibility: VisibilityContextShape;
    visible_requisition_ids: ReadonlySet<string> | null;
    visible_pipeline_ids: ReadonlySet<string> | null;
    visible_contact_ids?: ReadonlySet<string>;
  }): Promise<ActivityView | null> {
    const where: Record<string, unknown> = {
      tenant_id: args.tenant_id,
      id: args.id,
      // Subject visibility AND note-privacy (RN-1 D-2). The privacy clause is
      // ANDed so it holds even for a see-all actor — a see-all actor still must
      // not read another author's PRIVATE note.
      AND: [
        buildActivityVisibilityWhere({
          visibility: args.visibility,
          visible_requisition_ids: args.visible_requisition_ids,
          visible_pipeline_ids: args.visible_pipeline_ids,
          ...(args.visible_contact_ids === undefined
            ? {}
            : { visible_contact_ids: args.visible_contact_ids }),
        }),
        buildNotePrivacyWhere(args.actor_user_id),
      ],
    };
    const row = await this.prisma.activity.findFirst({
      where,
      include: { note: true },
    });
    return row === null ? null : projectView(row as ActivityRow);
  }

  async listForActor(args: {
    tenant_id: string;
    actor_user_id: string;
    visibility: VisibilityContextShape;
    visible_requisition_ids: ReadonlySet<string> | null;
    visible_pipeline_ids: ReadonlySet<string> | null;
    visible_contact_ids?: ReadonlySet<string>;
    subject_type?: string;
    subject_id?: string;
    limit?: number;
  }): Promise<ActivityView[]> {
    const limit = Math.min(args.limit ?? 50, 200);
    const bothSubjectFiltersProvided =
      args.subject_type !== undefined && args.subject_id !== undefined;
    const where: Record<string, unknown> = {
      tenant_id: args.tenant_id,
      ...(bothSubjectFiltersProvided
        ? { subject_type: args.subject_type, subject_id: args.subject_id }
        : {}),
      AND: [
        buildActivityVisibilityWhere({
          visibility: args.visibility,
          visible_requisition_ids: args.visible_requisition_ids,
          visible_pipeline_ids: args.visible_pipeline_ids,
          ...(args.visible_contact_ids === undefined
            ? {}
            : { visible_contact_ids: args.visible_contact_ids }),
        }),
        buildNotePrivacyWhere(args.actor_user_id),
      ],
    };
    const rows = await this.prisma.activity.findMany({
      where,
      include: { note: true },
      orderBy: { created_at: 'desc' },
      take: limit,
    });
    return (rows as ActivityRow[]).map(projectView);
  }
}

// RN-1 D-2 (Q3) — note-privacy read filter. A row is visible iff it is NOT a
// PRIVATE note authored by someone other than the actor. Non-note activity (no
// ActivityNote relation) and TEAM notes are unaffected. PRIVATE is strictly
// author-only — no admin/support override in RN-1. Applied on EVERY view read
// (including talent-facing/external surfaces via the same repository), so a
// PRIVATE body never leaves the author's own reads (AC-7).
function buildNotePrivacyWhere(actorUserId: string): Record<string, unknown> {
  return {
    OR: [
      // Non-note activity — no note extension, no privacy restriction.
      { note: { is: null } },
      // Any note whose visibility is not PRIVATE (i.e. TEAM) — team-visible.
      { note: { visibility: { not: 'PRIVATE' } } },
      // The actor's own rows — an author always sees their own PRIVATE note.
      { created_by_id: actorUserId },
    ],
  };
}

// Build the activity polymorphic visibility OR (query-layer per DDR D6).
// Returns {} when the actor has see-all for both company + requisition
// (no scoping needed). The `talent_record` subject_type is intentionally
// unrestricted (the §5 pool-open boundary). Empty IN-sets collapse the
// matching branch to "no match" — Prisma handles `in: []` correctly.
function buildActivityVisibilityWhere(args: {
  visibility: VisibilityContextShape;
  visible_requisition_ids: ReadonlySet<string> | null;
  visible_pipeline_ids: ReadonlySet<string> | null;
  visible_contact_ids?: ReadonlySet<string>;
}): Record<string, unknown> {
  const seeAllCompany = args.visibility.see_all_company;
  const seeAllReq = args.visibility.see_all_requisition;
  if (seeAllCompany && seeAllReq) return {};

  const visibleClients = args.visibility.visible_client_ids;
  const visibleReqs = args.visible_requisition_ids;
  const visiblePipelines = args.visible_pipeline_ids;

  const branches: Array<Record<string, unknown>> = [];

  // pipeline branch
  if (visiblePipelines === null) {
    branches.push({ subject_type: 'pipeline' });
  } else {
    branches.push({
      subject_type: 'pipeline',
      subject_id: { in: Array.from(visiblePipelines) },
    });
  }

  // requisition branch
  if (visibleReqs === null) {
    branches.push({ subject_type: 'requisition' });
  } else {
    branches.push({
      subject_type: 'requisition',
      subject_id: { in: Array.from(visibleReqs) },
    });
  }

  // company branch
  if (seeAllCompany || visibleClients === null) {
    branches.push({ subject_type: 'company' });
  } else {
    branches.push({
      subject_type: 'company',
      subject_id: { in: Array.from(visibleClients) },
    });
  }

  // talent_record branch — UNRESTRICTED per §5 pool-open boundary.
  branches.push({ subject_type: 'talent_record' });

  // contact branch (CONTACTS-1 H-3) — contact visibility is company-derived
  // (contact.company_id ∈ visible_client_ids), but Activity carries only the
  // contact id, so the caller passes the contact ids it resolved as visible.
  // No ids passed → no contact row matches (fail closed).
  if (seeAllCompany || visibleClients === null) {
    branches.push({ subject_type: 'contact' });
  } else {
    branches.push({
      subject_type: 'contact',
      subject_id: { in: Array.from(args.visible_contact_ids ?? []) },
    });
  }

  return { OR: branches };
}

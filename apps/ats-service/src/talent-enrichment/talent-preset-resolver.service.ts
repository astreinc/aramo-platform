import { Inject, Injectable } from '@nestjs/common';
import { ActivityRepository } from '@aramo/activity';
import { CommunicationsRepository } from '@aramo/communications';
import { ACTIVE_FLOW_STAGES, PipelineRepository } from '@aramo/pipeline';
import { TaskRepository } from '@aramo/task';
import { ORG_IDENTITY_DIRECTORY, type OrgIdentityDirectory } from '@aramo/org-connections';
import { RequisitionAssignmentRepository } from '@aramo/requisition';
import { TalentSubmittalEventRepository } from '@aramo/submittal';

// Segment 4c — Views presets + "My team" scope RESOLVER. Lives in apps/ats-service (the
// only layer permitted to read activity / pipeline / tasks / teams together);
// libs/talent-record stays single-schema. Each cross-schema preset resolves an
// id set HERE and the talent-record lib filters by it via the 4a id_allowlist
// hook — resolve-ids-then-filter, NEVER a cross-schema JOIN.
//
// GUARD: every resolution is bounded by the 4b materialize guard
// (TALENT_XFACET_GUARD). Each accessor takes the guard as its limit and returns
// at most guard+1 ids; an over-guard preset therefore lands a guard+1 allowlist,
// which the existing 4b cross-facet path reports as over_guard ("narrow your
// filters") — the guard stays consistent, never special-cased off.

const DEFAULT_XFACET_GUARD = 5000;
function xfacetGuard(): number {
  const raw = process.env['TALENT_XFACET_GUARD'];
  const n = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_XFACET_GUARD;
}

// The three CROSS-SCHEMA presets. "Available now" is NATIVE (availability_status
// filter — no id resolution) so it never reaches this resolver.
export const TALENT_PRESETS = [
  'in_touch_6mo',
  'submitted_this_week',
  'needs_follow_up',
] as const;
export type TalentPreset = (typeof TALENT_PRESETS)[number];
export function isTalentPreset(value: string): value is TalentPreset {
  return (TALENT_PRESETS as readonly string[]).includes(value);
}

interface PresetCtx {
  tenant_id: string;
  user_id: string; // the authenticated principal (authContext.sub)
  now: Date;
}

@Injectable()
export class TalentPresetResolverService {
  constructor(
    private readonly activity: ActivityRepository,
    private readonly pipeline: PipelineRepository,
    private readonly task: TaskRepository,
    // D-7(b) (LOCKED) R-3 — the tenant's teams and their members from org-service's teams contract.
    @Inject(ORG_IDENTITY_DIRECTORY) private readonly team: OrgIdentityDirectory,
    // Lane 2 / L2-E (SB-5) — the authoritative Submittal event history. apps/ats-service is
    // the composition layer permitted to read @aramo/submittal directly (no port
    // needed here; the reporting seam is the only place a port is required).
    private readonly submittalEvents: TalentSubmittalEventRepository,
    // CRM-2 — the authoritative per-user requisition-assignment reader (the
    // "Working with me" input). apps/ats-service composes it with Pipeline here; the
    // talent-record lib stays single-schema.
    private readonly requisitionAssignments: RequisitionAssignmentRepository,
    // CRM-4 — Communications SoR for the "Not contacted 90+ days" denylist.
    private readonly communications: CommunicationsRepository,
  ) {}

  // CRM-4 — the "Not contacted 90+ days" DENYLIST: talent ids WITH a real
  // contact (Communications connected/completed voice|email ∪ Activity call/
  // email_logged) in the last 90 days. The controller excludes these (id NOT IN)
  // so the result = never-contacted ∪ last-contact>90d-ago. Bounded by the guard;
  // NEVER derived from last_activity_at / record / pipeline / task signals (§8).
  async resolveNotContacted90dExclude(ctx: PresetCtx): Promise<string[]> {
    const guard = xfacetGuard();
    const since = new Date(ctx.now.getTime() - 90 * 86_400_000);
    const [comms, activity] = await Promise.all([
      this.communications.findContactedTalentIdsSince({
        tenant_id: ctx.tenant_id,
        since,
        limit: guard,
      }),
      this.activity.findContactedTalentIdsSince({
        tenant_id: ctx.tenant_id,
        since,
        limit: guard,
      }),
    ]);
    return [...new Set([...comms, ...activity])].slice(0, guard);
  }

  // CRM-2 — "Working with me" talent allowlist: talent in ACTIVE pipelines on
  // requisitions the actor is ASSIGNED to. Authoritative basis = RequisitionAssignment
  // × Pipeline(ACTIVE_FLOW_STAGES) — NEVER owner_id (owner_id stays provenance).
  // Resolve-ids-then-filter (fed through the id_allowlist hook); bounded by the guard.
  async resolveWorkingWithMe(ctx: PresetCtx): Promise<string[]> {
    const guard = xfacetGuard();
    const requisitionIds =
      await this.requisitionAssignments.listRequisitionIdsForUser({
        tenant_id: ctx.tenant_id,
        user_id: ctx.user_id,
        limit: guard,
      });
    if (requisitionIds.length === 0) return [];
    const rows = await this.pipeline.listByRequisitionsAndStatus({
      tenant_id: ctx.tenant_id,
      requisition_ids: requisitionIds,
      statuses: ACTIVE_FLOW_STAGES,
      limit: guard,
    });
    return [...new Set(rows.map((r) => r.talent_record_id))].slice(0, guard);
  }

  // Resolve a cross-schema preset to its talent-id allowlist (possibly empty —
  // an empty allowlist correctly narrows to zero results, distinct from "no
  // preset" which leaves id_allowlist unset). Bounded by the guard.
  async resolvePreset(preset: TalentPreset, ctx: PresetCtx): Promise<string[]> {
    const guard = xfacetGuard();
    switch (preset) {
      case 'in_touch_6mo': {
        // last_activity_at >= now − 6 months (calendar months, not 180d).
        const since = new Date(ctx.now);
        since.setMonth(since.getMonth() - 6);
        return this.activity.findTalentIdsWithActivitySince({
          tenant_id: ctx.tenant_id,
          since,
          limit: guard,
        });
      }
      case 'submitted_this_week': {
        const since = new Date(ctx.now.getTime() - 7 * 86_400_000);
        // Lane 2 / L2-E (SB-5) — event-sourced from the authoritative Submittal
        // history (the retired Pipeline mirror is gone): distinct talents whose FIRST
        // submitted_to_client transition is within the week window. DURABLE across the
        // submittal's later confirmed/revoked states (reproducing the mirror).
        const grains = await this.submittalEvents.findFirstSubmittedByGrain({
          tenant_id: ctx.tenant_id,
          since,
        });
        return [...new Set(grains.map((g) => g.talent_id))].slice(0, guard);
      }
      case 'needs_follow_up': {
        // open tasks ASSIGNED to me (not created by me) due today or earlier.
        const asOf = endOfDay(ctx.now);
        return this.task.findTalentIdsWithDueOrOverdueTasksForAssignee({
          tenant_id: ctx.tenant_id,
          assignee_id: ctx.user_id,
          as_of: asOf,
          limit: guard,
        });
      }
    }
  }

  // "My team" scope → owner_id set: every teammate across every team I belong
  // to, plus me. Identity-schema read (TeamRepository); the resolved ids feed
  // (D-7(b) R-3: org-service's teams contract) the existing NATIVE owner_id IN filter (the visibility pattern — ids passed
  // in, single-schema, no join). A user in no team folds to just [me].
  async resolveTeamOwnerIds(ctx: {
    tenant_id: string;
    user_id: string;
  }): Promise<string[]> {
    const { teams } = await this.team.teams({ tenant_id: ctx.tenant_id });
    const ids = new Set<string>([ctx.user_id]);
    for (const t of teams) {
      if (!t.member_user_ids.includes(ctx.user_id)) continue;
      for (const id of t.member_user_ids) ids.add(id);
    }
    return [...ids];
  }
}

function endOfDay(d: Date): Date {
  const e = new Date(d);
  e.setHours(23, 59, 59, 999);
  return e;
}

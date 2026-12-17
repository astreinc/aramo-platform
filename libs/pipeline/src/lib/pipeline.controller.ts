import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Optional,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { AramoError, RequestId, hashCanonicalizedBody } from '@aramo/common';
import { IdempotencyService } from '@aramo/consent';
import { AuthContext, JwtAuthGuard, type AuthContextType } from '@aramo/auth';
import {
  RequireScopes,
  RequireSiteMatch,
  RolesGuard,
} from '@aramo/authorization';
import { EntitlementGuard, RequireCapability } from '@aramo/commerce-contracts';

import type { CreatePipelineRequestDto } from './dto/create-pipeline-request.dto.js';
import type { PipelineStatusHistoryView } from './dto/pipeline-status-history.view.js';
import type { PipelineView } from './dto/pipeline.view.js';
import type { TransitionPipelineRequestDto } from './dto/transition-pipeline-request.dto.js';
import type { PipelineActionRequestDto } from './dto/pipeline-action-request.dto.js';
import {
  isRecruiterPipelineAction,
  SYSTEM_COMPLETE_ACTION,
} from './pipeline-state.js';
import { PipelineRepository } from './pipeline.repository.js';
import { AddTalentPolicyService, REQUISITION_NOT_FOUND_REASON } from './policy/add-talent-policy.service.js';
import { resolveAddTalentOutcome } from './policy/override-resolution.js';
import {
  RESUME_EDITION_READER,
  type ResumeEditionReaderPort,
} from './resume-edition-reader.port.js';
import {
  TALENT_RECORD_EXISTENCE_READER,
  type TalentRecordExistenceReaderPort,
} from './talent-record-existence.port.js';
import type { SetPipelineResumeEditionRequestDto } from './dto/set-pipeline-resume-edition-request.dto.js';
import {
  orderedAvailableEditions,
  type PipelineResumeEditionView,
} from './dto/pipeline-resume-edition.view.js';
import { resumeSelectionEligibility } from './resume-selection-eligibility.js';

// Pipeline & RTR Recon Remediation Directive v1.0 R3 (DEF-15(b)) — re-add after an ended episode.
const PIPELINE_RE_ADD_SCOPE = 'pipeline:re-add';

// PipelineController — PR-A5a Gate 5 ATS Batch 4a (the state machine).
//
// Guard chain (A2 pattern, verbatim):
//   @UseGuards(JwtAuthGuard, EntitlementGuard, RolesGuard)
//   @RequireCapability('ats')           // class-level — tenant axis
//   @RequireScopes(...)                 // route-level — scope axis
//   @RequireSiteMatch()                 // route-level — site axis
//
// === Scope gating (HK-IDENT-SCOPES — proper scopes seeded) ===
// Seeded catalog (recruiter+):
//   - pipeline:read (HK-IDENT-SCOPES)
//   - pipeline:add
//   - pipeline:change-status   ← THE transition scope
//
// Read routes (list/get/history) now key on the proper `pipeline:read`
// scope, replacing the A5a `pipeline:add` superset expedient.
// L2-B — the Idempotency-Key header must be a v4-shaped UUID (mirrors
// libs/selection SelectionController.assertIdempotencyKeyRequired). A
// missing or malformed key is a client contract error (400 VALIDATION_ERROR),
// distinct from a downstream mutation conflict.
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Controller('v1/pipelines')
@UseGuards(JwtAuthGuard, EntitlementGuard, RolesGuard)
@RequireCapability('ats')
export class PipelineController {
  constructor(
    private readonly pipelineRepository: PipelineRepository,
    private readonly addTalentPolicy: AddTalentPolicyService,
    private readonly idempotencyService: IdempotencyService,
    // TALENT-INTEL-1 TI-1D-D — the resume-edition reader PORT (scope wall: the
    // concrete adapter reading talent-evidence is bound @Global in apps/ats-service).
    // @Optional so the many hand-wired PipelineController test sites boot without it.
    @Optional()
    @Inject(RESUME_EDITION_READER)
    private readonly editionReader?: ResumeEditionReaderPort,
    // Lane2-DDR §0/§6 — the Talent-existence reader PORT (scope wall: the concrete
    // adapter reading talent-record is bound @Global in apps/ats-service). @Optional for the same
    // hand-wired test sites; the apps/ats-service composition root always binds it.
    @Optional()
    @Inject(TALENT_RECORD_EXISTENCE_READER)
    private readonly talentExistence?: TalentRecordExistenceReaderPort,
  ) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @RequireScopes('pipeline:read')
  @RequireSiteMatch()
  async list(
    @AuthContext() authContext: AuthContextType,
    @Query('requisition_id') requisitionId: string | undefined,
    @Query('talent_record_id') talentRecordId: string | undefined,
    @Req() req: Request,
    // Pipeline & RTR Recon Remediation Directive v1.0 R3 (DEF-10; Accidental-Add §11/§16) — a voided
    // (removed-by-mistake) episode never inflates requisition counts: excluded by default;
    // `include_voided=true` returns it for surfaces that show correction history.
    @Query('include_voided') includeVoided?: string,
  ): Promise<{ items: PipelineView[] }> {
    const visibleReqIds = await req.resolveVisibleRequisitionIds!();
    const items = await this.pipelineRepository.listForActor({
      tenant_id: authContext.tenant_id,
      visible_requisition_ids: visibleReqIds,
      exclude_voided: includeVoided !== 'true',
      ...(requisitionId === undefined ? {} : { requisition_id: requisitionId }),
      ...(talentRecordId === undefined
        ? {}
        : { talent_record_id: talentRecordId }),
    });
    return { items };
  }

  @Get(':id')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('pipeline:read')
  @RequireSiteMatch()
  async get(
    @AuthContext() authContext: AuthContextType,
    @Param('id') id: string,
    @RequestId() requestId: string,
    @Req() req: Request,
  ): Promise<PipelineView> {
    const visibleReqIds = await req.resolveVisibleRequisitionIds!();
    const view = await this.pipelineRepository.findByIdForActor({
      tenant_id: authContext.tenant_id,
      id,
      visible_requisition_ids: visibleReqIds,
    });
    if (view === null) {
      throw new AramoError(
        'NOT_FOUND',
        'Pipeline not found in tenant (or not visible to actor)',
        404,
        { requestId, details: { id } },
      );
    }
    return view;
  }

  // TALENT-INTEL-1 TI-1D-D — the resume-edition state for this Talent×requisition.
  // The Pipeline resolves tenant + talent_record_id + requisition_id, reads the
  // current working selection (append-only latest), and presents the Talent-global
  // default (suggestion only) + the active editions. Read-visibility parity: a
  // non-visible pipeline conceals as 404. NEVER binds on read.
  @Get(':id/resume-edition')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('pipeline:read')
  @RequireSiteMatch()
  async getResumeEdition(
    @AuthContext() authContext: AuthContextType,
    @Param('id') id: string,
    @RequestId() requestId: string,
    @Req() req: Request,
  ): Promise<PipelineResumeEditionView> {
    const visibleReqIds = await req.resolveVisibleRequisitionIds!();
    const view = await this.pipelineRepository.findByIdForActor({
      tenant_id: authContext.tenant_id,
      id,
      visible_requisition_ids: visibleReqIds,
    });
    if (view === null) {
      throw new AramoError(
        'NOT_FOUND',
        'Pipeline not found in tenant (or not visible to actor)',
        404,
        { requestId, details: { id } },
      );
    }
    return this.buildResumeEditionView(authContext.tenant_id, id, view.talent_record_id, view.requisition_id);
  }

  // TALENT-INTEL-1 TI-1D-D — EXPLICITLY select "use this resume for this
  // requisition". Inserts a NEW append-only working-selection row (never mutates a
  // prior selection). Eligibility: the edition must belong to this Talent (the
  // reader is tenant+talent-scoped) AND be lifecycle=active. New dedicated scope
  // pipeline:resume:set (NOT change-status). The Talent default is never
  // auto-bound — only this explicit call creates a binding.
  @Put(':id/resume-edition')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('pipeline:resume:set')
  @RequireSiteMatch()
  async setResumeEdition(
    @AuthContext() authContext: AuthContextType,
    @Param('id') id: string,
    @Body() body: SetPipelineResumeEditionRequestDto,
    @RequestId() requestId: string,
    @Req() req: Request,
  ): Promise<PipelineResumeEditionView> {
    const visibleReqIds = await req.resolveVisibleRequisitionIds!();
    const view = await this.pipelineRepository.findByIdForActor({
      tenant_id: authContext.tenant_id,
      id,
      visible_requisition_ids: visibleReqIds,
    });
    if (view === null) {
      throw new AramoError(
        'NOT_FOUND',
        'Pipeline not found in tenant (or not visible to actor)',
        404,
        { requestId, details: { id } },
      );
    }
    if (this.editionReader === undefined) {
      throw new AramoError('INTERNAL_ERROR', 'resume-edition reader is not available', 500, { requestId });
    }
    // Eligibility: the edition must belong to this Talent (the reader is
    // tenant+talent-scoped) and be active. Archived/retracted cannot be newly
    // selected (historical references elsewhere remain valid).
    const editions = await this.editionReader.listResumeEditions({
      tenant_id: authContext.tenant_id,
      talent_id: view.talent_record_id,
    });
    const target = editions.find((e) => e.edition_id === body.resume_edition_id);
    if (target === undefined) {
      throw new AramoError(
        'NOT_FOUND',
        'resume edition not found for this talent',
        404,
        { requestId, details: { resume_edition_id: body.resume_edition_id } },
      );
    }
    if (target.lifecycle_status !== 'active') {
      throw new AramoError(
        'VALIDATION_ERROR',
        'only an active resume edition may be selected for a requisition',
        422,
        { requestId, details: { resume_edition_id: body.resume_edition_id, lifecycle_status: target.lifecycle_status } },
      );
    }
    await this.pipelineRepository.createRequisitionResumeSelection({
      tenant_id: authContext.tenant_id,
      talent_record_id: view.talent_record_id,
      requisition_id: view.requisition_id,
      resume_edition_id: body.resume_edition_id,
      selected_by: authContext.sub,
      ...(body.note === undefined ? {} : { note: body.note }),
    });
    return this.buildResumeEditionView(authContext.tenant_id, id, view.talent_record_id, view.requisition_id);
  }

  private async buildResumeEditionView(
    tenantId: string,
    pipelineId: string,
    talentRecordId: string,
    requisitionId: string,
  ): Promise<PipelineResumeEditionView> {
    const current = await this.pipelineRepository.getCurrentRequisitionResume({
      tenant_id: tenantId,
      talent_record_id: talentRecordId,
      requisition_id: requisitionId,
    });
    const editions = this.editionReader
      ? await this.editionReader.listResumeEditions({ tenant_id: tenantId, talent_id: talentRecordId })
      : [];
    const defaultEdition = editions.find((e) => e.is_default);
    // Resume Revision Lifecycle §9 — resolve the CURRENT selection's lifecycle from
    // the FULL editions list (which includes archived/retracted), before the
    // active-only filter below. A selection that is no longer active requires the
    // recruiter's attention; the view never silently substitutes another edition.
    const selectedEdition =
      current?.resume_edition_id != null
        ? editions.find((e) => e.edition_id === current.resume_edition_id)
        : undefined;
    // §9 — the SINGLE eligibility owner (same rule the submit guard applies). The
    // FE "requires attention" banner is just this rule's UX projection.
    const eligibility = resumeSelectionEligibility(
      current?.resume_edition_id ?? null,
      selectedEdition?.lifecycle_status ?? null,
    );
    return {
      pipeline_id: pipelineId,
      talent_record_id: talentRecordId,
      requisition_id: requisitionId,
      selected_edition_id: current?.resume_edition_id ?? null,
      selected_at: current?.selected_at.toISOString() ?? null,
      selected_by: current?.selected_by ?? null,
      default_edition_id: defaultEdition?.edition_id ?? null,
      selected_lifecycle_status: eligibility.lifecycle_status,
      selected_requires_attention: eligibility.status === 'ineligible',
      available_editions: orderedAvailableEditions(editions, requisitionId),
    };
  }

  @Get(':id/history')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('pipeline:read')
  @RequireSiteMatch()
  async listHistory(
    @AuthContext() authContext: AuthContextType,
    @Param('id') id: string,
    @RequestId() requestId: string,
    @Req() req: Request,
  ): Promise<{ items: PipelineStatusHistoryView[] }> {
    // L2-A — read-visibility parity: history of a non-visible pipeline conceals as 404.
    const visibleReqIds = await req.resolveVisibleRequisitionIds!();
    const items = await this.pipelineRepository.listHistory({
      tenant_id: authContext.tenant_id,
      pipeline_id: id,
      requestId,
      visible_requisition_ids: visibleReqIds,
    });
    return { items };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('pipeline:add')
  @RequireSiteMatch()
  async create(
    @AuthContext() authContext: AuthContextType,
    @Body() body: CreatePipelineRequestDto,
    @RequestId() requestId: string,
    @Headers('Idempotency-Key') idempotencyKey: string | undefined,
    @Req() req: Request,
  ): Promise<PipelineView> {
    // L2-B — the create command is idempotency-gated (mirrors libs/selection
    // SelectionController.create). A required v4-shaped Idempotency-Key is the
    // client's replay token: an identical retry (same key + same canonical
    // body) returns the FIRST committed response verbatim rather than birthing
    // a second episode. The lookup runs BEFORE the policy call + mutation so a
    // replay short-circuits the whole command.
    const key = this.assertIdempotencyKeyRequired(idempotencyKey, requestId);
    const requestHash = hashCanonicalizedBody(body as unknown);
    const replay = await this.idempotencyService.lookup({
      tenant_id: authContext.tenant_id,
      key,
      request_hash: requestHash,
      requestId,
    });
    if (replay.kind === 'replay') {
      return replay.response_body as PipelineView;
    }

    // Lane2-DDR §0/§6 — an episode is born only for a Talent that exists in the caller's
    // tenant. An absent or cross-tenant talent_record_id conceals as 404 (no orphan
    // episode, no policy call, no write). Checked AFTER the replay short-circuit so
    // an identical retry still returns its first committed response.
    if (
      this.talentExistence !== undefined &&
      !(await this.talentExistence.existsInTenant({
        tenant_id: authContext.tenant_id,
        talent_record_id: body.talent_record_id,
      }))
    ) {
      throw new AramoError('NOT_FOUND', 'Talent record not found', 404, {
        requestId,
        details: { field: 'talent_record_id' },
      });
    }

    // Pipeline & RTR Recon Remediation Directive v1.0 R3 (DEF-9) — write-visibility parity with
    // list / get / transition: a requisition the actor cannot see conceals as the SAME 404 as one
    // that does not exist (no existence or status leak), before any policy call or write.
    const visibleReqIds = await req.resolveVisibleRequisitionIds!();
    if (visibleReqIds !== null && !visibleReqIds.has(body.requisition_id)) {
      throw new AramoError('NOT_FOUND', 'Requisition not found', 404, {
        requestId,
        details: { field: 'requisition_id' },
      });
    }

    // R3 (DEF-15(b); PO ruling 2026-10-21) — re-adding a Talent whose earlier episode on this
    // requisition ENDED is restricted to pipeline:re-add holders (Recruiter Lead, Recruiting
    // Manager, Tenant Admin, Tenant Owner). Server-enforced; the UI is a convenience (A1-TE TE-6).
    if (
      !authContext.scopes.includes(PIPELINE_RE_ADD_SCOPE) &&
      (await this.pipelineRepository.hasEndedEpisode({
        tenant_id: authContext.tenant_id,
        talent_record_id: body.talent_record_id,
        requisition_id: body.requisition_id,
      }))
    ) {
      throw new AramoError(
        'INSUFFICIENT_PERMISSIONS',
        'Only a Recruiter Lead, Recruiting Manager or admin can add this talent again',
        403,
        { requestId, details: { reason: 'pipeline_re_add_requires_senior_role' } },
      );
    }

    // ADR-0024 §D10 — the policy call runs AFTER authorization (the guard chain
    // above) and BEFORE the write. It is placed at the CONTROLLER, never the
    // repository: a repository-level call would also gate repointTalentRecordRefs
    // (identity-merge reconciliation), which must not be recruiter-policy-gated.
    const outcome = await this.addTalentPolicy.decide({
      tenant_id: authContext.tenant_id,
      requisition_id: body.requisition_id,
      scopes: authContext.scopes,
      actor_id: authContext.sub,
      origin: 'ui',
      correlation_id: requestId,
    });

    // ADR-0024 §D11 (PR-4b) — two-pass override resolution: membership test
    // against the FROZEN scope set + reason capture. Same original proposal
    // (§D6 — no new action identifier); this endpoint is unchanged for ALLOW.
    const resolution = resolveAddTalentOutcome(
      outcome,
      authContext.scopes,
      body.override_reason_code,
    );

    if (resolution.kind === 'DENY') {
      // DENY, or REQUIRES_OVERRIDE with the capability absent: no mutation.
      // Record provenance standalone (the attempt), then refuse with the
      // reason_code ONLY — never rule_id / policy_version / any engine internal.
      await this.pipelineRepository.recordDecision(resolution.provenance);
      // R3 C-1 (PO-approved) — an unresolved requisition is refused with the SAME 404 as a hidden
      // one, so "missing" and "not visible" cannot be told apart. The DENY reason stays recorded
      // in the decision record above; it is not returned.
      if (resolution.reason_code === REQUISITION_NOT_FOUND_REASON) {
        throw new AramoError('NOT_FOUND', 'Requisition not found', 404, {
          requestId,
          details: { field: 'requisition_id' },
        });
      }
      throw new AramoError(
        'POLICY_DENIED',
        'The requisition lifecycle policy denied this command',
        403,
        { requestId, details: { reason_code: resolution.reason_code } },
      );
    }
    if (resolution.kind === 'REASON_REQUIRED') {
      throw new AramoError(
        'OVERRIDE_INVALID',
        'This command requires an override reason',
        422,
        { requestId, details: { reason: 'override_reason_required' } },
      );
    }
    if (resolution.kind === 'REASON_INVALID') {
      throw new AramoError(
        'OVERRIDE_INVALID',
        'Unrecognised override reason code',
        422,
        {
          requestId,
          details: { reason: 'override_reason_code_invalid', value: resolution.value },
        },
      );
    }

    // ALLOW or OVERRIDE — the pipeline row and its provenance record (for an
    // OVERRIDE, provenance carries the reason_code + satisfying capability)
    // commit atomically.
    const created = await this.pipelineRepository.create({
      tenant_id: authContext.tenant_id,
      input: body,
      requestId,
      provenance: resolution.provenance,
      created_by_id: authContext.sub,
      // Lane 2 / L2-D — the recruiter-console episode birth: MANUAL_RECRUITER, the
      // caller's kind + sub. source_system/source_connection_id are null (no external
      // system birthed this); external lineage is L2-I territory.
      entry_provenance: {
        origin_type: 'MANUAL_RECRUITER',
        initiated_by_kind: authContext.actor_kind,
        initiated_by_id: authContext.sub,
      },
      // Talent Lifecycle R1–R5 Impl Directive v1.2 §2.2 T-6 — pin the status the ADD
      // decision was made on; the create transaction refuses if it changed underneath.
      expected_requisition_status: outcome.requisition_status,
    });

    // L2-B — persist the idempotency record AFTER the mutation commits so a
    // failed create leaves no cached response (IdempotencyService contract).
    await this.idempotencyService.persist({
      tenant_id: authContext.tenant_id,
      key,
      request_hash: requestHash,
      response_status: HttpStatus.CREATED,
      response_body: created,
    });

    return created;
  }

  // L2-B — the Idempotency-Key contract for POST /v1/pipelines. A missing or
  // non-UUID header is a client error (400 VALIDATION_ERROR), never a silent
  // pass-through (mirrors libs/selection SelectionController).
  private assertIdempotencyKeyRequired(
    idempotencyKey: string | undefined,
    requestId: string,
  ): string {
    if (
      idempotencyKey === undefined ||
      idempotencyKey === '' ||
      !UUID_REGEX.test(idempotencyKey)
    ) {
      throw new AramoError(
        'VALIDATION_ERROR',
        'A valid Idempotency-Key header (UUID) is required',
        400,
        { requestId, details: { header: 'Idempotency-Key' } },
      );
    }
    return idempotencyKey;
  }

  @Post(':id/transition')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('pipeline:change-status')
  @RequireSiteMatch()
  async transition(
    @AuthContext() authContext: AuthContextType,
    @Param('id') id: string,
    @Body() body: TransitionPipelineRequestDto,
    @RequestId() requestId: string,
    @Req() req: Request,
  ): Promise<PipelineView> {
    // L2-A — expected_version is REQUIRED; a missing/non-numeric value is
    // rejected here (422), never silently treated as 0.
    if (typeof body.expected_version !== 'number') {
      throw new AramoError(
        'VALIDATION_ERROR',
        'expected_version is required for a pipeline transition',
        422,
        { requestId, details: { field: 'expected_version' } },
      );
    }
    // Lane 2 / L2-C §5 AC-7(b) + DDR §2 — `completed` is written ONLY by the system
    // COMPLETE command (pipeline:complete + DOWNSTREAM_OUTCOME disposition with source
    // provenance). This generic route carries neither, so it can never reach `completed`
    // — whatever the caller's scopes (the legal `qualified → completed` edge is the
    // system's, not the recruiter's).
    if (body.to_status === 'completed') {
      throw new AramoError(
        'PIPELINE_COMPLETE_SYSTEM_ONLY',
        'COMPLETE is a system-only command and is not reachable through a pipeline transition',
        403,
        { requestId, details: { pipeline_id: id } },
      );
    }
    // L2-A — write-visibility parity: a transition on a non-visible pipeline
    // conceals as 404 (same as the read paths).
    const visibleReqIds = await req.resolveVisibleRequisitionIds!();
    return this.pipelineRepository.transition({
      tenant_id: authContext.tenant_id,
      id,
      to_status: body.to_status,
      changed_by_id: authContext.sub,
      ...(body.note === undefined ? {} : { note: body.note }),
      requestId,
      expected_version: body.expected_version,
      visible_requisition_ids: visibleReqIds,
    });
  }

  // Lane 2 / L2-C (SB-8) — the recruiter named-action surface. Reuses
  // `pipeline:change-status` (NO new recruiter scope, Rule H). NOT idempotency-gated
  // (PO ruling): CAS on expected_version is the duplicate-effect control.
  @Post(':id/actions')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('pipeline:change-status')
  @RequireSiteMatch()
  async applyAction(
    @AuthContext() authContext: AuthContextType,
    @Param('id') id: string,
    @Body() body: PipelineActionRequestDto,
    @RequestId() requestId: string,
    @Req() req: Request,
  ): Promise<PipelineView> {
    if (typeof body.expected_version !== 'number') {
      throw new AramoError(
        'VALIDATION_ERROR',
        'expected_version is required for a pipeline action',
        422,
        { requestId, details: { field: 'expected_version' } },
      );
    }
    // §5 — COMPLETE is the SYSTEM-only command; a recruiter /actions body carrying
    // it is a 422 (never reaches the internal COMPLETE command).
    if (body.action === SYSTEM_COMPLETE_ACTION) {
      throw new AramoError(
        'VALIDATION_ERROR',
        'COMPLETE is a system-only command, not a recruiter action',
        422,
        { requestId, details: { field: 'action', value: SYSTEM_COMPLETE_ACTION } },
      );
    }
    if (!isRecruiterPipelineAction(body.action)) {
      throw new AramoError(
        'VALIDATION_ERROR',
        'Unrecognised pipeline action',
        422,
        { requestId, details: { field: 'action', value: body.action } },
      );
    }
    // Write-visibility parity: an action on a non-visible pipeline conceals as 404.
    const visibleReqIds = await req.resolveVisibleRequisitionIds!();
    return this.pipelineRepository.applyAction({
      tenant_id: authContext.tenant_id,
      id,
      action: body.action,
      expected_version: body.expected_version,
      changed_by_id: authContext.sub,
      requestId,
      visible_requisition_ids: visibleReqIds,
      ...(body.reason === undefined ? {} : { reason: body.reason }),
      ...(body.note === undefined ? {} : { note: body.note }),
      ...(body.authority_class === undefined ? {} : { authority_class: body.authority_class }),
    });
  }

  // Lane 2 / L2-B — DELETE /v1/pipelines/:id is WITHDRAWN. A durable recruiting
  // audit must not be casually destructible: the DB-layer append-only trigger on
  // PipelineStatusHistory rejects the cascade delete outside a governed
  // tenant-reset, and re-entry uses a fresh episode (a terminal episode already
  // releases the live slot). Legal/privacy erasure remains the tenant-reset
  // service's authorized-GUC purge path (its exact-value reset escape, set only
  // by that service).
}

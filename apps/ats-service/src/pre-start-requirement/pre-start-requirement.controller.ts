import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuthContext, JwtAuthGuard, type AuthContextType } from '@aramo/auth';
import { AramoError, RequestId } from '@aramo/common';
import { RequireScopes, RolesGuard } from '@aramo/authorization';
import { EntitlementGuard, RequireCapability } from '@aramo/commerce-contracts';
import { COMPANY_CLIENT_CHECK_PORT, type CompanyClientCheckPort } from '@aramo/requisition';
import {
  DefinitionSetRepository,
  RequirementInstanceRepository,
  type InstanceView,
} from '@aramo/pre-start-requirement';

import { CreateDraftSetDto, EditDraftSetDto, ReopenDto, StatusMoveDto, VerifyDto, WaiveDto } from './dto/pre-start-requirement.dto.js';
import { PlacementReadinessService } from './placement-readiness.service.js';
import { PreStartWaiverService } from './pre-start-waiver.service.js';
import { PlacementBlockReconciliationService } from './placement-block-reconciliation.service.js';

const READ_RESTRICTED_EVIDENCE_SCOPE = 'pre_start_requirement:read_restricted_evidence';

// Track 3 / E2 — the guarded HTTP surface. Every route is scope-gated (RolesGuard
// requires a superset of @RequireScopes). scope is server-derived TENANT-only
// (§4b): the tenant comes from the JWT, never the body. Domain refusals surface as
// AramoError envelopes (PRE_START_REQUIREMENT_INVALID / PRE_START_NOT_READY /
// INSUFFICIENT_PERMISSIONS); raw Postgres exceptions are never returned.
@Controller('v1/pre-start-requirement')
@UseGuards(JwtAuthGuard, EntitlementGuard, RolesGuard)
@RequireCapability('core')
export class PreStartRequirementController {
  constructor(
    private readonly sets: DefinitionSetRepository,
    private readonly requirements: RequirementInstanceRepository,
    private readonly readiness: PlacementReadinessService,
    private readonly waivers: PreStartWaiverService,
    // L5-P4 — a status/waiver/reopen move can change the blocker projection; reconcile
    // the placement's PRE_START <-> BLOCKED state as a governed consequence.
    private readonly blockReconciliation: PlacementBlockReconciliationService,
    // CSP PR-1 — reuse the established company-ownership seam (string token; no
    // @aramo/company import) to verify a CLIENT scope_ref_id is an owned client company.
    @Inject(COMPANY_CLIENT_CHECK_PORT) private readonly clientCheck: CompanyClientCheckPort,
  ) {}

  // ---- Definition sets (configure / publish) ----------------------------------

  @Post('sets')
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('pre_start_requirement:configure')
  async createDraft(
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
    @Body() body: CreateDraftSetDto,
  ) {
    // CSP PR-1 (§D4-A / §D13) — scope authoring. TENANT (default) is server-derived.
    // CLIENT requires an owned company_id, verified through the CompanyClientCheckPort.
    const scope = body.scope ?? 'TENANT';
    let scope_ref_id: string;
    if (scope === 'TENANT') {
      scope_ref_id = auth.tenant_id;
    } else if (scope === 'CLIENT') {
      if (!body.scope_ref_id) {
        throw new AramoError('PRE_START_REQUIREMENT_INVALID', 'CLIENT scope requires scope_ref_id', 422, {
          requestId,
          details: { reason: 'SCOPE_REF_REQUIRED', scope },
        });
      }
      scope_ref_id = body.scope_ref_id;
      const owned = await this.clientCheck.isClientCompany({ tenant_id: auth.tenant_id, company_id: scope_ref_id });
      if (!owned) {
        throw new AramoError(
          'PRE_START_REQUIREMENT_INVALID',
          'scope_ref_id is not a CLIENT company of this tenant',
          422,
          { requestId, details: { reason: 'COMPANY_NOT_CLIENT', scope, scope_ref_id } },
        );
      }
    } else {
      throw new AramoError('PRE_START_REQUIREMENT_INVALID', 'scope must be TENANT or CLIENT on this endpoint', 422, {
        requestId,
        details: { reason: 'SCOPE_UNSUPPORTED', scope },
      });
    }
    return this.sets.createDraft(
      {
        tenant_id: auth.tenant_id,
        scope,
        scope_ref_id,
        version: body.version,
        definitions: body.definitions.map((d) => ({
          requirement_type: d.requirement_type as never,
          label: d.label,
          blocking: d.blocking,
          owner_role: d.owner_role ?? null,
          sequence: d.sequence,
          waiver_mode: d.waiver_mode as never,
          satisfaction_policy: d.satisfaction_policy as never,
          override_policy: d.override_policy as never,
        })),
      },
      requestId,
    );
  }

  @Put('sets/:setId')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('pre_start_requirement:configure')
  async editDraft(
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
    @Param('setId', ParseUUIDPipe) setId: string,
    @Body() body: EditDraftSetDto,
  ) {
    return this.sets.editDraft(
      {
        tenant_id: auth.tenant_id,
        set_id: setId,
        definitions: body.definitions.map((d) => ({
          requirement_type: d.requirement_type as never,
          label: d.label,
          blocking: d.blocking,
          owner_role: d.owner_role ?? null,
          sequence: d.sequence,
          waiver_mode: d.waiver_mode as never,
        })),
      },
      requestId,
    );
  }

  @Post('sets/:setId/publish')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('pre_start_requirement:publish')
  async publish(
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
    @Param('setId', ParseUUIDPipe) setId: string,
  ) {
    return this.sets.publish({ tenant_id: auth.tenant_id, set_id: setId, published_by: auth.sub }, requestId);
  }

  @Get('sets/applicable')
  @RequireScopes('pre_start_requirement:read')
  async resolveApplicable(@AuthContext() auth: AuthContextType, @RequestId() requestId: string) {
    return this.sets.resolveApplicable(
      auth.tenant_id,
      { scope: 'TENANT', scope_ref_id: auth.tenant_id },
      requestId,
    );
  }

  // ---- Effective / layers / history (read; admin FE, CSP PA-2c) ----------------

  /** The effective (TENANT/CLIENT/REQUISITION-resolved) set with per-requirement source
   *  + provenance (§7/§9), or null. company_id maps to the CLIENT layer's scope_ref. */
  @Get('effective')
  @RequireScopes('pre_start_requirement:read')
  async effective(
    @Query('company_id') companyId: string | undefined,
    @Query('requisition_id') requisitionId: string | undefined,
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
  ): Promise<{ effective: unknown }> {
    await this.assertClientOwned(auth.tenant_id, companyId, requestId);
    const effective = await this.sets.resolveEffectiveView(
      auth.tenant_id,
      { client_id: companyId ?? null, requisition_id: requisitionId ?? null },
      requestId,
    );
    return { effective };
  }

  /** The raw per-layer read (§8): each scope's own set + merged effective. */
  @Get('layers')
  @RequireScopes('pre_start_requirement:read')
  async layers(
    @Query('company_id') companyId: string | undefined,
    @Query('requisition_id') requisitionId: string | undefined,
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
  ): Promise<{ layers: unknown }> {
    await this.assertClientOwned(auth.tenant_id, companyId, requestId);
    const layers = await this.sets.readLayers(
      auth.tenant_id,
      { client_id: companyId ?? null, requisition_id: requisitionId ?? null },
      requestId,
    );
    return { layers };
  }

  /** The immutable published-set history for one scope (§10), newest first. */
  @Get('history')
  @RequireScopes('pre_start_requirement:read')
  async history(
    @Query('scope') scope: string | undefined,
    @Query('scope_ref') scopeRef: string | undefined,
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
  ): Promise<{ versions: unknown }> {
    const resolvedScope = this.assertScope(scope, requestId);
    // Pre-Start TENANT scope_ref_id === tenant_id; CLIENT/REQUISITION carry an in-tenant ref.
    let ref: string;
    if (resolvedScope === 'TENANT') {
      ref = auth.tenant_id;
    } else {
      if (!scopeRef) {
        throw new AramoError('PRE_START_REQUIREMENT_INVALID', `${resolvedScope} scope requires scope_ref`, 422, {
          requestId,
          details: { reason: 'SCOPE_REF_REQUIRED', scope: resolvedScope },
        });
      }
      if (resolvedScope === 'CLIENT') {
        await this.assertClientOwned(auth.tenant_id, scopeRef, requestId, true);
      }
      ref = scopeRef;
    }
    const versions = await this.sets.history(auth.tenant_id, resolvedScope, ref);
    return { versions };
  }

  private assertScope(scope: string | undefined, requestId: string): 'TENANT' | 'CLIENT' | 'REQUISITION' {
    if (scope !== 'TENANT' && scope !== 'CLIENT' && scope !== 'REQUISITION') {
      throw new AramoError('PRE_START_REQUIREMENT_INVALID', 'scope must be TENANT | CLIENT | REQUISITION', 422, {
        requestId,
        details: { reason: 'INVALID_SCOPE', scope: scope ?? null },
      });
    }
    return scope;
  }

  // §27 — a client-level read carrying a company_id must target a company the caller
  // tenant owns as a CLIENT (the same CompanyClientCheckPort seam as createDraft).
  private async assertClientOwned(
    tenantId: string,
    companyId: string | undefined,
    requestId: string,
    required = false,
  ): Promise<void> {
    if (!companyId) {
      if (required) {
        throw new AramoError('PRE_START_REQUIREMENT_INVALID', 'CLIENT scope requires scope_ref', 422, {
          requestId,
          details: { reason: 'SCOPE_REF_REQUIRED', scope: 'CLIENT' },
        });
      }
      return;
    }
    const owned = await this.clientCheck.isClientCompany({ tenant_id: tenantId, company_id: companyId });
    if (!owned) {
      throw new AramoError('PRE_START_REQUIREMENT_INVALID', 'company_id is not a CLIENT company of this tenant', 422, {
        requestId,
        details: { reason: 'COMPANY_NOT_CLIENT', company_id: companyId },
      });
    }
  }

  // ---- Instances (read / act / waive) -----------------------------------------

  @Get('placements/:placementId/requirements')
  @RequireScopes('pre_start_requirement:read')
  async listForPlacement(
    @AuthContext() auth: AuthContextType,
    @Param('placementId', ParseUUIDPipe) placementId: string,
  ) {
    const assessment = await this.requirements.assessBlocking(auth.tenant_id, placementId);
    const instances = await this.requirements.findByPlacement(auth.tenant_id, placementId);
    const canReadRestricted = auth.scopes.includes(READ_RESTRICTED_EVIDENCE_SCOPE);
    return {
      materialized: assessment.materialized,
      ready: assessment.ready,
      blocking_unresolved_count: assessment.unresolved_blocking.length,
      requirements: instances.map((i) => this.redactEvidence(i, canReadRestricted)),
    };
  }

  @Post('requirements/:instanceId/status')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('pre_start_requirement:act')
  async statusMove(
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
    @Body() body: StatusMoveDto,
  ) {
    const canReadRestricted = auth.scopes.includes(READ_RESTRICTED_EVIDENCE_SCOPE);
    const updated = await this.requirements.applyStatusMove(
      {
        tenant_id: auth.tenant_id,
        requirement_instance_id: instanceId,
        to: body.to as never,
        actor_id: auth.sub,
        actor_type: auth.actor_kind,
        reason: body.reason,
        justification: body.justification,
        source: body.source,
        completed_by: body.completed_by ?? auth.sub,
        evidence_reference: body.evidence_reference,
      },
      requestId,
    );
    await this.blockReconciliation.reconcile(auth.tenant_id, updated.placement_process_id, requestId);
    return this.redactEvidence(updated, canReadRestricted);
  }

  // Reopen — a PRIVILEGED audited action returning a resolved/failed instance to
  // PENDING. Its OWN route + scope (pre_start_requirement:reopen, zero default
  // grants, §13-R). Deliberately NOT reachable from the :act status route — every
  // recruiter holding :act must not be able to undo a compliance outcome.
  @Post('requirements/:instanceId/reopen')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('pre_start_requirement:reopen')
  async reopen(
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
    @Body() body: ReopenDto,
  ) {
    const canReadRestricted = auth.scopes.includes(READ_RESTRICTED_EVIDENCE_SCOPE);
    const updated = await this.requirements.applyStatusMove(
      {
        tenant_id: auth.tenant_id,
        requirement_instance_id: instanceId,
        to: 'PENDING',
        actor_id: auth.sub,
        actor_type: auth.actor_kind,
        justification: body.justification,
        source: body.source,
      },
      requestId,
    );
    await this.blockReconciliation.reconcile(auth.tenant_id, updated.placement_process_id, requestId);
    return this.redactEvidence(updated, canReadRestricted);
  }

  // Waiver — the RBAC floor (blocking -> waive_blocking, advisory -> waive_advisory)
  // is decided in the service (data-dependent), then the domain NOT_WAIVABLE floor.
  // The route requires the base 'act' scope; the specific waiver authority is the
  // additional data-dependent floor.
  @Post('requirements/:instanceId/waive')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('pre_start_requirement:act')
  async waive(
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
    @Body() body: WaiveDto,
  ) {
    const canReadRestricted = auth.scopes.includes(READ_RESTRICTED_EVIDENCE_SCOPE);
    const updated = await this.waivers.waive(
      auth,
      instanceId,
      { authority: body.authority, justification: body.justification, source: body.source, evidence_reference: body.evidence_reference },
      requestId,
    );
    await this.blockReconciliation.reconcile(auth.tenant_id, updated.placement_process_id, requestId);
    return this.redactEvidence(updated, canReadRestricted);
  }

  // L5-P6 (ruling P4) — governed verification: a distinct verifier satisfies a
  // VERIFICATION_REQUIRED requirement (separation of duties from :act). Its own scope.
  @Post('requirements/:instanceId/verify')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('pre_start_requirement:verify')
  async verify(
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
    @Body() body: VerifyDto,
  ) {
    const canReadRestricted = auth.scopes.includes(READ_RESTRICTED_EVIDENCE_SCOPE);
    const updated = await this.requirements.verify(
      {
        tenant_id: auth.tenant_id,
        requirement_instance_id: instanceId,
        actor_id: auth.sub,
        actor_type: auth.actor_kind,
        justification: body.justification,
        source: body.source,
        evidence_reference: body.evidence_reference,
      },
      requestId,
    );
    await this.blockReconciliation.reconcile(auth.tenant_id, updated.placement_process_id, requestId);
    return this.redactEvidence(updated, canReadRestricted);
  }

  // ---- Readiness gate (act) ----------------------------------------------------

  @Post('placements/:placementId/ready')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('pre_start_requirement:act')
  async markReady(
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
    @Param('placementId', ParseUUIDPipe) placementId: string,
  ) {
    return this.readiness.markReadyToStart(
      { tenant_id: auth.tenant_id, placement_process_id: placementId, actor_id: auth.sub, actor_type: 'user' },
      requestId,
    );
  }

  // evidence_reference is a restricted pointer (§4d). Redacted unless the caller
  // holds pre_start_requirement:read_restricted_evidence (ZERO default grants).
  private redactEvidence(i: InstanceView, canRead: boolean): Omit<InstanceView, 'evidence_reference'> & {
    evidence_reference: string | null;
    evidence_restricted: boolean;
  } {
    const restricted = i.evidence_reference !== null && !canRead;
    return {
      ...i,
      evidence_reference: restricted ? null : i.evidence_reference,
      evidence_restricted: restricted,
    };
  }
}

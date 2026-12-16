import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { AramoError, RequestId } from '@aramo/common';
import { AuthContext, JwtAuthGuard, type AuthContextType } from '@aramo/auth';
import {
  RequireScopes,
  RequireSiteMatch,
  RolesGuard,
} from '@aramo/authorization';
import { EntitlementGuard, RequireCapability } from '@aramo/commerce-contracts';

import type { CompanyView } from './dto/company.view.js';
import type {
  CompanySearchPage,
  CompanySearchQuery,
  CompanySortKey,
  SortDir,
} from './dto/company-search.dto.js';
import type { CreateCompanyRequestDto } from './dto/create-company-request.dto.js';
import type { UpdateCompanyRequestDto } from './dto/update-company-request.dto.js';
import type { CompanyDepartmentView } from './dto/company-department.view.js';
import type { CreateCompanyDepartmentRequestDto } from './dto/create-company-department-request.dto.js';
import type { UpdateCompanyDepartmentRequestDto } from './dto/update-company-department-request.dto.js';
import { CompanyDepartmentRepository } from './company-department.repository.js';
import { CompanyRepository } from './company.repository.js';

// CompanyController — PR-A2 Gate 5 ATS Batch 1.
//
// Guard chain (Ruling 4): @UseGuards(JwtAuthGuard, EntitlementGuard, RolesGuard)
// in that precise order. JwtAuthGuard establishes AuthContext; EntitlementGuard
// gates the TENANT capability axis (@RequireCapability('ats')); RolesGuard
// gates the SCOPE axis (@RequireScopes) AND the SITE axis (@RequireSiteMatch).
// Chain order is the pattern (PR-A1b §4 / portal precedent): unentitled
// tenants are rejected with TENANT_CAPABILITY_NOT_ENTITLED before scope
// checks ever run.
//
// Recruiter divergence (Ruling 1): delete routes require *:delete scope
// which the recruiter seed catalog deliberately omits — tenant_admin only.
// The guard rejects with INSUFFICIENT_PERMISSIONS.
//
// Site axis: @RequireSiteMatch on every route. The RolesGuard resolves
// site_id from path params (none here) or query (?site_id=...) — when a
// caller supplies one it must match AuthContext.site_id; the claim site
// must be present. Routes deliberately omit site_id from the body so the
// guard's path/query resolution governs.
//
// Tenancy: tenant_id is ALWAYS derived from AuthContext.tenant_id (never
// from the request body or query). Architecture §7.2 cross-tenant write
// defense.
@Controller('v1/companies')
@UseGuards(JwtAuthGuard, EntitlementGuard, RolesGuard)
@RequireCapability('ats')
export class CompanyController {
  constructor(
    private readonly companyRepository: CompanyRepository,
    private readonly companyDepartmentRepository: CompanyDepartmentRepository,
  ) {}

  // ---------------------------------------------------------------------------
  // Company routes
  // ---------------------------------------------------------------------------

  // Search PR-1 — the LIST route gates on company:read (route-static). The
  // optional ?q= quick-search ADDITIONALLY requires company:search WHEN q is
  // present; the no-q LIST keeps its company:read-only gate. The trigram
  // (name) filter ANDs with the D4b visibility predicate — NARROWS within
  // the visible set, never widens.
  @Get()
  @HttpCode(HttpStatus.OK)
  @RequireScopes('company:read')
  @RequireSiteMatch()
  async list(
    @AuthContext() authContext: AuthContextType,
    @Query('site_id') siteIdFromQuery: string | undefined,
    @Query('q') q: string | undefined,
    @Query('paged') paged: string | undefined,
    @Query('scope') scope: string | undefined,
    @Query() qp: Record<string, string | undefined>,
    @RequestId() requestId: string,
    @Req() req: Request,
  ): Promise<{ items: CompanyView[] } | CompanySearchPage> {
    const searchTerm = q?.trim() ? q.trim() : undefined;
    if (searchTerm !== undefined && !authContext.scopes.includes('company:search')) {
      throw new AramoError(
        'INSUFFICIENT_PERMISSIONS',
        'company:search scope required for ?q= quick-search',
        403,
        { requestId, details: { reason: 'search_scope_missing', required_scope: 'company:search' } },
      );
    }
    const visibility = await req.resolveVisibility!();

    // Phase 2 — server-side faceted page. Same route + gate (company:read; ?q=
    // still adds company:search above); ?paged=true switches the projection.
    if (paged === 'true') {
      const csv = (v: string | undefined): string[] | undefined => {
        if (v === undefined || v.trim() === '') return undefined;
        const parts = v.split(',').map((s) => s.trim()).filter((s) => s !== '');
        return parts.length > 0 ? parts : undefined;
      };
      // Company Party/Role (ADR-0032, VR5) — relationship_type/status replace
      // the retiring `status` param. Back-compat: a legacy `status=` still maps
      // to relationship_status so a pre-cutover caller keeps filtering by
      // lifecycle during the A1+B window (harmless; removed with the column).
      const relationshipType = csv(qp['relationship_type']);
      const relationshipStatus = csv(qp['relationship_status']) ?? csv(qp['status']);
      const clientTier = csv(qp['client_tier']);
      const industry = csv(qp['industry']);
      const pageSize = qp['page_size'] ? Number(qp['page_size']) : undefined;
      const query: CompanySearchQuery = {
        tenant_id: authContext.tenant_id,
        ...(siteIdFromQuery === undefined ? {} : { site_id: siteIdFromQuery }),
        ...(searchTerm === undefined ? {} : { q: searchTerm }),
        // scope=mine narrows to the actor's own accounts (owner derived
        // server-side from the JWT — never trusted from the client).
        ...(scope === 'mine' ? { owner_id: authContext.sub } : {}),
        ...(relationshipType === undefined ? {} : { relationship_type: relationshipType }),
        ...(relationshipStatus === undefined ? {} : { relationship_status: relationshipStatus }),
        ...(clientTier === undefined ? {} : { client_tier: clientTier }),
        ...(industry === undefined ? {} : { industry }),
        ...(qp['is_hot'] === 'true' ? { is_hot: true } : {}),
        ...(qp['off_limits'] === 'true' ? { off_limits: true } : {}),
        ...(qp['exclusivity'] === 'true' ? { exclusivity: true } : {}),
        ...(qp['quiet'] === 'true' ? { quiet: true } : {}),
        ...(qp['sort'] ? { sort: qp['sort'] as CompanySortKey } : {}),
        ...(qp['dir'] ? { dir: qp['dir'] as SortDir } : {}),
        ...(qp['cursor'] ? { cursor: qp['cursor'] } : {}),
        ...(pageSize !== undefined && Number.isFinite(pageSize)
          ? { page_size: pageSize }
          : {}),
      };
      return this.companyRepository.searchPaged(query, visibility);
    }

    const items = await this.companyRepository.listForActor({
      tenant_id: authContext.tenant_id,
      visibility,
      site_id: siteIdFromQuery,
      q: searchTerm,
    });
    return { items };
  }

  @Get(':id')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('company:read')
  @RequireSiteMatch()
  async get(
    @AuthContext() authContext: AuthContextType,
    @Param('id') id: string,
    @RequestId() requestId: string,
    @Req() req: Request,
  ): Promise<CompanyView> {
    const visibility = await req.resolveVisibility!();
    const view = await this.companyRepository.findByIdForActor({
      tenant_id: authContext.tenant_id,
      id,
      visibility,
    });
    if (view === null) {
      // 404 — regardless of whether the row genuinely does not exist
      // or is outside the actor's visible set (the A3 precedent —
      // never 403 for a visibility miss; the scope passed).
      throw new AramoError(
        'NOT_FOUND',
        'Company not found in tenant (or not visible to actor)',
        404,
        { requestId, details: { id } },
      );
    }
    return view;
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('company:create')
  @RequireSiteMatch()
  async create(
    @AuthContext() authContext: AuthContextType,
    @Body() body: CreateCompanyRequestDto,
    @RequestId() requestId: string,
  ): Promise<CompanyView> {
    return this.companyRepository.create({
      tenant_id: authContext.tenant_id,
      entered_by_id: authContext.sub,
      input: body,
      // Company-Fields v1.1 — commercial fields stripped for non-holders.
      scopes: authContext.scopes,
      // Company Party/Role (ADR-0032) — for the do_not_contact reject envelope.
      requestId,
    });
  }

  @Patch(':id')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('company:edit')
  @RequireSiteMatch()
  async update(
    @AuthContext() authContext: AuthContextType,
    @Param('id') id: string,
    @Body() body: UpdateCompanyRequestDto,
    @RequestId() requestId: string,
    @Req() req: Request,
  ): Promise<CompanyView> {
    // CONTACTS-1 W-2 — write-visibility parity. Resolve the SAME lazily-memoized
    // D4b visibility the read routes use; a company outside it is the same 404
    // as an invisible GET (the scope gate has already passed, so a 403 here
    // would reveal existence).
    const visibility = await req.resolveVisibility!();
    return this.companyRepository.update({
      tenant_id: authContext.tenant_id,
      id,
      input: body,
      requestId,
      // Company-Fields v1.1 — commercial fields stripped for non-holders.
      scopes: authContext.scopes,
      visibility,
    });
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequireScopes('company:delete')
  @RequireSiteMatch()
  async delete(
    @AuthContext() authContext: AuthContextType,
    @Param('id') id: string,
    @RequestId() requestId: string,
    @Req() req: Request,
  ): Promise<void> {
    // CONTACTS-1 W-2 — same write-visibility fold as update().
    const visibility = await req.resolveVisibility!();
    await this.companyRepository.delete({
      tenant_id: authContext.tenant_id,
      id,
      requestId,
      visibility,
    });
  }

  // ---------------------------------------------------------------------------
  // CompanyDepartment routes (nested under a company)
  // ---------------------------------------------------------------------------

  @Get(':company_id/departments')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('company:read')
  @RequireSiteMatch()
  async listDepartments(
    @AuthContext() authContext: AuthContextType,
    @Param('company_id') companyId: string,
    @RequestId() requestId: string,
    @Req() req: Request,
  ): Promise<{ items: CompanyDepartmentView[] }> {
    // CONTACTS-1 — departments of an invisible company are NOT_FOUND, like the
    // company itself.
    const visibility = await req.resolveVisibility!();
    const items = await this.companyDepartmentRepository.listForActor({
      tenant_id: authContext.tenant_id,
      company_id: companyId,
      visibility,
      requestId,
    });
    return { items };
  }

  @Post(':company_id/departments')
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('company:create')
  @RequireSiteMatch()
  async createDepartment(
    @AuthContext() authContext: AuthContextType,
    @Param('company_id') companyId: string,
    @Body() body: CreateCompanyDepartmentRequestDto,
    @RequestId() requestId: string,
    @Req() req: Request,
  ): Promise<CompanyDepartmentView> {
    // CONTACTS-1 W-2 — department mutations follow the parent company's
    // visibility (an invisible parent is the missing-parent 404).
    const visibility = await req.resolveVisibility!();
    return this.companyDepartmentRepository.create({
      tenant_id: authContext.tenant_id,
      company_id: companyId,
      input: body,
      requestId,
      visibility,
    });
  }

  @Patch(':company_id/departments/:id')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('company:edit')
  @RequireSiteMatch()
  async updateDepartment(
    @AuthContext() authContext: AuthContextType,
    @Param('company_id') companyId: string,
    @Param('id') id: string,
    @Body() body: UpdateCompanyDepartmentRequestDto,
    @RequestId() requestId: string,
    @Req() req: Request,
  ): Promise<CompanyDepartmentView> {
    // CONTACTS-1 W-2 — parent-company visibility (see createDepartment()).
    const visibility = await req.resolveVisibility!();
    return this.companyDepartmentRepository.update({
      tenant_id: authContext.tenant_id,
      company_id: companyId,
      id,
      input: body,
      requestId,
      visibility,
    });
  }

  @Delete(':company_id/departments/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequireScopes('company:delete')
  @RequireSiteMatch()
  async deleteDepartment(
    @AuthContext() authContext: AuthContextType,
    @Param('company_id') companyId: string,
    @Param('id') id: string,
    @RequestId() requestId: string,
    @Req() req: Request,
  ): Promise<void> {
    // CONTACTS-1 W-2 — parent-company visibility (see createDepartment()).
    const visibility = await req.resolveVisibility!();
    await this.companyDepartmentRepository.delete({
      tenant_id: authContext.tenant_id,
      company_id: companyId,
      id,
      requestId,
      visibility,
    });
  }
}

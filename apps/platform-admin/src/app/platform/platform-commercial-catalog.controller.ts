import { BadRequestException, Body, Controller, Get, HttpCode, Inject, Param, Patch, Post, type PipeTransform, UseGuards } from '@nestjs/common';
import { AramoError, RequestId } from '@aramo/common';
import { AuthContext, JwtAuthGuard, PLATFORM_TENANT_SENTINEL_ID, type AuthContextType } from '@aramo/auth';
import { RequireScopes, RolesGuard } from '@aramo/authorization';
import { CommercialCatalogService } from '@aramo/subscription';
import { BillingProductsError, CommercialCatalogError, CommercialPolicyUnavailableError, type CatalogDraftEdits, type CatalogVersionSummary, type CommercialActor, type CommercialCallContext } from '@aramo/commerce-contracts';

import {
  BillingPreviewDto,
  type CatalogPlanDto,
  RenamePlanDto,
  type BillingProductViewDto,
  type CatalogResponseDto,
  type CatalogVersionDetailDto,
  type CatalogVersionSummaryDto,
  type CatalogVersionTermsDto,
  CreateCatalogDraftDto,
  UUID_SHAPE,
  UpdateCatalogDraftDto,
  UploadReviewScreenshotDto,
} from './dto/commercial-catalog.dto.js';
import { CCP_BILLING_PRODUCTS, CCP_CATALOG, type CcpBillingProductsPort, type CcpCatalogPort } from './commerce-ccp.module.js';

/** A path id with the uuid shape (see UUID_SHAPE: the A5 v1 version ids are md5-derived). */
class UuidShapePipe implements PipeTransform<string, string> {
  transform(value: string): string {
    // The same refusal ParseUUIDPipe raises (the exception filter maps it to 400 VALIDATION_ERROR).
    if (typeof value !== 'string' || !UUID_SHAPE.test(value)) throw new BadRequestException('Validation failed (uuid is expected)');
    return value.toLowerCase();
  }
}

// CCP-B2 (Aramo-CCP-Program-Build-Directive-v1_0-LOCKED §5.3 row B2) — the product and plan
// catalog behind the platform console's Catalog screen. Platform consumer only.
//
// Route gates: the reads need `platform:catalog:read` (all 6 CCP roles; never super_admin);
// the draft writes need `platform:catalog:draft` (catalog_manager only). Below the gate the
// CommercialCatalogService is the authority: a human principal; DRAFT only (a PUBLISHED or
// RETIRED version is refused 409 COMMERCIAL_CATALOG_CONFLICT `not_draft` — and the N-16 DB
// trigger refuses it anyway); one DRAFT per plan; only price, envelopes per month, storage,
// (Sign Feature Parity Amendment A4 D2) the add-on unit prices, (Sign Mobile M-A12 A1-3) the
// regional list prices and (Sign Business per-seat pricing) the price unit are editable.
//
// There is deliberately NO publish, retire or apply route: publishing and retiring are
// PLAN_VERSION_PUBLISH / PLAN_RETIRE change requests (POST /platform/commercial/change-requests,
// Finance → Owner), applied by CCP-A6 (PLATFORM-UX-1 Amendment A1-2).
//
// CCP PLAN_CREATE (catalog row 17): there is no plan-creation route here either. A new plan is a
// PLAN_CREATE change request on the same change-request route (Finance → Owner), applied by its
// requester; GET returns `plan_create` (the capability keys a new plan may name, and the pending
// creations) so the console can build the request.

@Controller('platform/commercial/catalog')
@UseGuards(JwtAuthGuard, RolesGuard)
export class PlatformCommercialCatalogController {
  constructor(
    @Inject(CCP_CATALOG) private readonly catalog: CcpCatalogPort,
    @Inject(CCP_BILLING_PRODUCTS) private readonly billingProducts: CcpBillingProductsPort,
  ) {}

  @Get()
  @RequireScopes('platform:catalog:read')
  async read(@AuthContext() auth: AuthContextType, @RequestId() requestId: string): Promise<CatalogResponseDto> {
    platformOnly(auth, requestId);
    const view = await run(requestId, () => this.catalog.readCatalog());
    return {
      products: view.products.map((p) => ({ product_key: p.product_key, plans: p.plans.map((pl) => ({ ...pl, versions: pl.versions.map(summaryDto) })) })),
      publish_chain: view.publish_chain,
      plan_create: {
        available_keys: view.plan_create.available_keys.map((k) => ({ product_key: k.product_key, keys: [...k.keys] })),
        pending: view.plan_create.pending.map((r) => ({ ...r, expires_at: iso(r.expires_at) })),
      },
      metered_units: view.metered_units.map((m) => ({ product_key: m.product_key, units: m.units.map((u) => ({ ...u })) })),
    };
  }

  @Get('versions/:versionId')
  @RequireScopes('platform:catalog:read')
  async readVersion(
    @Param('versionId', new UuidShapePipe()) versionId: string,
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
  ): Promise<CatalogVersionDetailDto> {
    platformOnly(auth, requestId);
    const d = await run(requestId, () => this.catalog.readVersion(versionId));
    const billing = await run(requestId, () => this.billingProducts.status(versionId));
    const forward = await run(requestId, () => this.billingProducts.carryForward(d.version.plan_id));
    return {
      version: summaryDto(d.version),
      plan: d.plan,
      content: d.content as unknown as Record<string, unknown>,
      pinned_tenants: d.pinned_tenants,
      billing_products: billing.map((b): BillingProductViewDto => ({ ...b, sync: b.sync === null ? null : { ...b.sync } })),
      billing_eligible: [...forward.eligible],
      billing_carry_forward: forward.products.map((p) => ({ ...p })),
    };
  }

  // ---- CCP Billing Products Directive v1.0 (LOCKED) §3.4 -------------------------------------

  /** BP-5 — the exact per-channel, per-country prices a publish would set (the approver sees the same). */
  @Post('versions/:versionId/billing-preview')
  @HttpCode(200)
  @RequireScopes('platform:catalog:read')
  async billingPreview(
    @Param('versionId', new UuidShapePipe()) versionId: string,
    @Body() body: BillingPreviewDto,
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
  ) {
    platformOnly(auth, requestId);
    return { channels: await run(requestId, () => this.billingProducts.preview(versionId, body.products)) };
  }

  /** BP-7 — upload the Apple review screenshot a new App Store product is created with (catalog_manager). */
  @Post('plans/:planId/billing-assets/apple-review-screenshot')
  @HttpCode(201)
  @RequireScopes('platform:catalog:draft')
  async uploadReviewScreenshot(
    @Param('planId', new UuidShapePipe()) planId: string,
    @Body() body: UploadReviewScreenshotDto,
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
  ) {
    platformOnly(auth, requestId);
    const bytes = Buffer.from(body.content_base64, 'base64');
    return run(requestId, () => this.billingProducts.uploadReviewScreenshot({ plan_id: planId, file_name: body.file_name, content_type: body.content_type, bytes, created_by: auth.sub }));
  }

  /** BP-10 / BP-14 — retry a provider sync that did not succeed (owner). */
  @Post('billing-sync/:syncId/retry')
  @HttpCode(204)
  @RequireScopes('platform:catalog:publish')
  async retryBillingSync(@Param('syncId', new UuidShapePipe()) syncId: string, @AuthContext() auth: AuthContextType, @RequestId() requestId: string): Promise<void> {
    platformOnly(auth, requestId);
    await run(requestId, () => this.billingProducts.retry(syncId));
  }

  // PLAN-NAMES-1 A2-1 — an Owner renames a plan (its display label): no change request, one audit event.
  @Patch('plans/:planId')
  @RequireScopes('platform:catalog:publish')
  async renamePlan(
    @Param('planId', new UuidShapePipe()) planId: string,
    @Body() body: RenamePlanDto,
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
  ): Promise<{ plan: CatalogPlanDto }> {
    platformOnly(auth, requestId);
    const plan = await run(requestId, () => this.catalog.renamePlan(actorOf(auth), planId, { name: body.name, expected_name: body.expected_name }, ctxOf(requestId)));
    return { plan };
  }

  @Post('plans/:planId/drafts')
  @HttpCode(201)
  @RequireScopes('platform:catalog:draft')
  async createDraft(
    @Param('planId', new UuidShapePipe()) planId: string,
    @Body() body: CreateCatalogDraftDto,
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
  ): Promise<{ version: CatalogVersionSummaryDto }> {
    platformOnly(auth, requestId);
    const v = await run(requestId, () => this.catalog.createDraft(actorOf(auth), planId, { from_version_id: body.from_version_id, note: body.note ?? null }, ctxOf(requestId)));
    return { version: summaryDto(v) };
  }

  @Patch('versions/:versionId')
  @RequireScopes('platform:catalog:draft')
  async updateDraft(
    @Param('versionId', new UuidShapePipe()) versionId: string,
    @Body() body: UpdateCatalogDraftDto,
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
  ): Promise<{ version: CatalogVersionSummaryDto }> {
    platformOnly(auth, requestId);
    const edits: { -readonly [K in keyof CatalogDraftEdits]: CatalogDraftEdits[K] } = {};
    if (body.list_price_minor !== undefined) edits.list_price_minor = body.list_price_minor;
    if (body.envelopes_per_month !== undefined) edits.envelopes_per_month = body.envelopes_per_month;
    if (body.storage_bytes !== undefined) edits.storage_bytes = body.storage_bytes;
    // A4 D2 — add-on unit prices on the DRAFT's content (published through PLAN_VERSION_PUBLISH only).
    if (body.unit_prices !== undefined) edits.unit_prices = { ...body.unit_prices };
    // M-A12 A1-3 — regional list prices on the DRAFT's content (published through PLAN_VERSION_PUBLISH only).
    if (body.regional_prices !== undefined) edits.regional_prices = body.regional_prices.map((r) => ({ ...r }));
    // Sign per-seat pricing (directive v1.0 §3.4) — the DRAFT's price unit (SEAT: BUSINESS self-service only, else 422).
    if (body.price_unit !== undefined) edits.price_unit = body.price_unit;
    // Billing terms (directive v1.0 §3.1) — the DRAFT's ANNUAL_COMMIT price (null removes the annual term).
    if (body.annual_commit_price_minor !== undefined) edits.annual_commit_price_minor = body.annual_commit_price_minor;
    // SIGN-FREE-PARITY-1 S1 / S5 — DAY cap, allowance removal, description, feature entitlements.
    if (body.envelopes_per_day !== undefined) edits.envelopes_per_day = body.envelopes_per_day;
    if (body.remove_allowances !== undefined) edits.remove_allowances = [...body.remove_allowances];
    if (body.description !== undefined) edits.description = body.description;
    if (body.features !== undefined) edits.features = { ...body.features };
    const v = await run(requestId, () =>
      this.catalog.updateDraft(actorOf(auth), versionId, { expected_content_checksum: body.expected_content_checksum, edits, ...(body.note !== undefined ? { note: body.note } : {}) }, ctxOf(requestId)),
    );
    return { version: summaryDto(v) };
  }
}

function platformOnly(auth: AuthContextType, requestId: string): void {
  if (auth.consumer_type !== 'platform') {
    throw new AramoError('INSUFFICIENT_PERMISSIONS', 'Platform routes require consumer_type=platform', 403, {
      requestId,
      details: { reason: 'tier_mismatch', consumer_type: auth.consumer_type },
    });
  }
}

async function run<T>(requestId: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw toCatalogAramoError(err, requestId);
  }
}

export function toCatalogAramoError(err: unknown, requestId: string): unknown {
  if (err instanceof CommercialPolicyUnavailableError) {
    return new AramoError('COMMERCIAL_POLICY_UNAVAILABLE', 'no valid ACTIVE commercial policy', 503, { requestId, details: { reason: err.reason } });
  }
  if (err instanceof BillingProductsError) {
    if (err.code === 'NOT_FOUND') return new AramoError('NOT_FOUND', err.message, 404, { requestId, details: err.details });
    if (err.code === 'NOT_RETRYABLE') return new AramoError('COMMERCIAL_CATALOG_CONFLICT', err.message, 409, { requestId, details: { reason: 'not_retryable', ...err.details } });
    return new AramoError('VALIDATION_ERROR', err.message, 422, { requestId, details: err.details });
  }
  if (err instanceof CommercialCatalogError) {
    switch (err.code) {
      case 'NOT_FOUND':
        return new AramoError('NOT_FOUND', err.message, 404, { requestId, details: err.details });
      case 'NOT_HUMAN':
        return new AramoError('INSUFFICIENT_PERMISSIONS', err.message, 403, { requestId, details: { reason: 'not_human' } });
      case 'SCOPE_MISSING':
        return new AramoError('INSUFFICIENT_PERMISSIONS', err.message, 403, { requestId, details: { reason: 'scope_missing', ...err.details } });
      case 'INVALID_INPUT':
        return new AramoError('VALIDATION_ERROR', err.message, 400, { requestId, details: err.details });
      case 'CONFLICT':
        return new AramoError('COMMERCIAL_CATALOG_CONFLICT', err.message, 409, { requestId, details: err.details });
      case 'UNPROCESSABLE':
        return new AramoError('VALIDATION_ERROR', err.message, 422, { requestId, details: err.details });
    }
  }
  return err;
}

function actorOf(auth: AuthContextType): CommercialActor {
  return { user_id: auth.sub, actor_kind: auth.actor_kind, scopes: auth.scopes };
}

function ctxOf(requestId: string): CommercialCallContext {
  return { platform_tenant_id: PLATFORM_TENANT_SENTINEL_ID, correlation_id: requestId };
}

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

export function summaryDto(v: CatalogVersionSummary): CatalogVersionSummaryDto {
  return {
    id: v.id,
    plan_id: v.plan_id,
    version_number: v.version_number,
    status: v.status,
    content_checksum: v.content_checksum,
    note: v.note,
    created_by: v.created_by,
    created_at: v.created_at.toISOString(),
    published_at: iso(v.published_at),
    retired_at: iso(v.retired_at),
    terms: termsDto(v.terms),
    pinned_subscriptions: v.pinned_subscriptions,
    open_requests: v.open_requests.map((r) => ({ id: r.id, action_type: r.action_type, state: r.state, expires_at: iso(r.expires_at) })),
  };
}

/** The editor terms, with the A3 D1 / A4 D2 add-on unit prices copied (a fresh array per response). */
function termsDto(t: CatalogVersionSummary['terms']): CatalogVersionTermsDto {
  return {
    ...t,
    unit_prices: t.unit_prices.map((u) => ({ ...u })),
    regional_prices: (t.regional_prices ?? []).map((r) => ({ ...r })),
    billing_terms: (t.billing_terms ?? []).map((b) => ({ ...b })),
    explicit_terms: t.explicit_terms ?? false,
    envelopes_per_day: t.envelopes_per_day ?? null,
    allowance_keys: [...(t.allowance_keys ?? [])],
    description: t.description ?? null,
    features: (t.features ?? []).map((f) => ({ ...f })),
  };
}

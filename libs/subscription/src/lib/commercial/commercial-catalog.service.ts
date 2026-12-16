import { Injectable } from '@nestjs/common';
import { BASE_COMPOSITION, BILLABLE_PRODUCT_KEYS, type BillableProductKey } from '@aramo/commerce-contracts';

import { type PlanVersionContent, type PlanVersionStatus, planVersionTerms } from '../plan-version.js';
import { PlanVersionDraftExistsError, PlanVersionRepository, PlanVersionStateError, type PlanVersionRow } from '../plan-version.repository.js';
import { PrismaService } from '../prisma/prisma.service.js';

import { CommercialAuditRepository } from './commercial-audit.repository.js';
import {
  CatalogDraftEditError,
  type CatalogConflictReason,
  type CatalogDraftEdits,
  type CatalogVersionTerms,
  applyCatalogDraftEdits,
  catalogTermsOf,
} from './commercial-catalog.js';
import { COMMERCIAL_OPEN_STATES, resolveRequiredChain, type CommercialChainRule } from './commercial-change-request.js';
import type { CommercialActor, CommercialCallContext } from './commercial-change-request.service.js';
import { CommercialOperatorRepository } from './commercial-operator.repository.js';
import { planCreateAvailableKeys } from './commercial-plan-create.js';
import { CommercialPolicyRepository } from './commercial-policy.repository.js';

// CCP-B2 (Aramo-CCP-Program-Build-Directive-v1_0-LOCKED §5.3 row B2; MP-A2 N-15…N-18) — the
// product and plan catalog the platform console reads, and the ONLY catalog writes the console
// makes: creating and editing a DRAFT plan version.
//
//   read          the closed product registry (v1: sign), its plans, every version with its
//                 terms, the open-subscription pin count per version (grandfathering: a
//                 subscription keeps its pinned version), and the open PLAN_VERSION_PUBLISH /
//                 PLAN_RETIRE change requests that target each version.
//   draft         `platform:catalog:draft`, a human principal: a new DRAFT copied from a named
//                 version of the same plan (one DRAFT per plan), or an edit of a DRAFT's price,
//                 envelopes per month or storage. A PUBLISHED or RETIRED version is NEVER
//                 edited (repository refusal + the N-16 DB trigger): a change of terms is a new
//                 version. Each write appends a CommercialAuditEvent in its transaction.
//   plan_create   CCP PLAN_CREATE (catalog row 17): the capability keys a new plan may name (PC-4) and
//                 the open PLAN_CREATE requests (PC-8: before apply nothing else exists). A new plan is a
//                 PLAN_CREATE change request, never a write here.
//   NOT here      publish, retire, pin. Those are commercial changes: the console submits a
//                 PLAN_VERSION_PUBLISH / PLAN_RETIRE change request (CCP-A3; Finance → Owner),
//                 and CCP-A6 applies an approved one (PlanVersionRepository.publish / retire).

type Tx = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

export const CATALOG_DRAFT_SCOPE = 'platform:catalog:draft';
// PLAN-NAMES-1 A2-1 — a plan's name is a display label an Owner edits directly (the Owner-only catalog scope).
export const CATALOG_RENAME_SCOPE = 'platform:catalog:publish';
export const PLAN_NAME_MAX = 60;

/** PLAN-NAMES-1 A2-1 — why a new plan name is refused before anything is read (422); null when it is acceptable. */
export function planNameRefusal(name: string, product_key: string): string | null {
  const n = name.trim();
  if (n.length === 0) return 'name_empty';
  if (n.length > PLAN_NAME_MAX) return 'name_too_long';
  // The console and the product show the product separately ("Aramo Sign plans"); the name never repeats it.
  if (product_key === 'sign' && /\bsign\b/i.test(n)) return 'name_contains_product';
  return null;
}
export const CATALOG_ACTION_TYPES = ['PLAN_VERSION_PUBLISH', 'PLAN_RETIRE'] as const;
export type CatalogActionType = (typeof CATALOG_ACTION_TYPES)[number];

// UNPROCESSABLE — Sign per-seat pricing: a well-formed edit the plan cannot take (price_unit_not_applicable, 422).
export type CommercialCatalogErrorCode = 'NOT_FOUND' | 'NOT_HUMAN' | 'SCOPE_MISSING' | 'CONFLICT' | 'INVALID_INPUT' | 'UNPROCESSABLE';

export class CommercialCatalogError extends Error {
  constructor(
    readonly code: CommercialCatalogErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'CommercialCatalogError';
  }
}

export interface CatalogOpenRequest {
  id: string;
  action_type: CatalogActionType;
  state: string;
  expires_at: Date | null;
}

export interface CatalogVersionSummary {
  id: string;
  plan_id: string;
  version_number: number;
  status: PlanVersionStatus;
  content_checksum: string;
  note: string | null;
  created_by: string;
  created_at: Date;
  published_at: Date | null;
  retired_at: Date | null;
  terms: CatalogVersionTerms;
  /** Open BASE subscriptions pinned to this version. */
  pinned_subscriptions: number;
  open_requests: CatalogOpenRequest[];
}

export interface CatalogPlanView {
  id: string;
  key: string;
  product_key: BillableProductKey;
  name: string;
  status: string;
  /** BUSINESS | PERSONAL | null — the console offers per-seat pricing only on a BUSINESS self-service plan. */
  tenant_kind: string | null;
  sales_model: string;
  sellable: boolean;
  display_order: number;
  /** Newest first. */
  versions: CatalogVersionSummary[];
}

export interface CatalogProductView {
  product_key: BillableProductKey;
  plans: CatalogPlanView[];
}

export interface CatalogChainPreview {
  rule: CommercialChainRule;
  step_role_keys: string[];
  policy_version_id: string;
  policy_version_number: number;
  approval_expiry_hours: number;
}

/** CCP PLAN_CREATE (PC-8) — an open request to create a plan (nothing exists until it is applied). */
export interface CatalogPendingPlanCreate {
  id: string;
  plan_key: string;
  name: string;
  product_key: string;
  tenant_kind: string;
  sales_model: string;
  state: string;
  requested_by: string;
  expires_at: Date | null;
}

export interface CatalogPlanCreateView {
  /** PC-4 — per registered product, the AVAILABLE capability keys a new plan may name. */
  available_keys: Array<{ product_key: BillableProductKey; keys: string[] }>;
  /** Open PLAN_CREATE requests, newest first. */
  pending: CatalogPendingPlanCreate[];
}

export interface CatalogView {
  products: CatalogProductView[];
  /** The chain a publish or retire request gets under the ACTIVE policy; null if none is valid. */
  publish_chain: CatalogChainPreview | null;
  /** CCP PLAN_CREATE — creation options and pending creations (same Finance → Owner chain as publish_chain). */
  plan_create: CatalogPlanCreateView;
  /** A4 D2 — the add-on (metered) units a DRAFT of each product can price (the MeteredUnit registry). */
  metered_units: CatalogMeteredUnitsView[];
}

export interface CatalogMeteredUnitsView {
  product_key: BillableProductKey;
  units: { unit_key: string; name: string; quantity_label: string }[];
}

export interface CatalogPinnedTenant {
  tenant_id: string;
  name: string;
}

export interface CatalogVersionDetail {
  version: CatalogVersionSummary;
  plan: Omit<CatalogPlanView, 'versions'>;
  content: PlanVersionContent;
  pinned_tenants: CatalogPinnedTenant[];
}

export interface CreateDraftInput {
  from_version_id: string;
  note?: string | null;
}

export interface UpdateDraftInput {
  /** The content checksum the editor read (optimistic concurrency). */
  expected_content_checksum: string;
  edits: CatalogDraftEdits;
  note?: string | null;
}

const productKeys = (): BillableProductKey[] => [...BILLABLE_PRODUCT_KEYS];

@Injectable()
export class CommercialCatalogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly versions: PlanVersionRepository,
    private readonly policies: CommercialPolicyRepository,
    private readonly audit: CommercialAuditRepository,
    private readonly operators: CommercialOperatorRepository,
  ) {}

  // ---- read -------------------------------------------------------------------------------

  async readCatalog(now: Date = new Date()): Promise<CatalogView> {
    const plans = await this.prisma.plan.findMany({ where: { product_key: { in: productKeys() } }, orderBy: [{ display_order: 'asc' }, { key: 'asc' }] });
    const rows = (await this.prisma.planVersion.findMany({ where: { plan_id: { in: plans.map((p) => p.id) } }, orderBy: [{ version_number: 'desc' }] })) as PlanVersionRow[];
    const pins = await this.pinCounts(rows.map((r) => r.id));
    const open = await this.openCatalogRequests(now);
    const products: CatalogProductView[] = productKeys().map((product_key) => ({
      product_key,
      plans: plans
        .filter((p) => p.product_key === product_key)
        .map((p) => ({
          ...planOf(p),
          versions: rows.filter((r) => r.plan_id === p.id).map((r) => summaryOf(r, pins.get(r.id) ?? 0, open.get(r.id) ?? [])),
        })),
    }));
    const units = await this.prisma.meteredUnit.findMany({ where: { product_key: { in: productKeys() } }, orderBy: { unit_key: 'asc' }, select: { unit_key: true, name: true, quantity_label: true, product_key: true } });
    const metered_units = productKeys().map((product_key) => ({
      product_key,
      units: units.filter((u) => u.product_key === product_key).map((u) => ({ unit_key: u.unit_key, name: u.name, quantity_label: u.quantity_label })),
    }));
    return { products, publish_chain: await this.publishChain(), plan_create: await this.planCreateView(now), metered_units };
  }

  async readVersion(version_id: string, now: Date = new Date()): Promise<CatalogVersionDetail> {
    const row = (await this.prisma.planVersion.findUnique({ where: { id: version_id } })) as PlanVersionRow | null;
    if (row === null) throw new CommercialCatalogError('NOT_FOUND', 'plan version not found', { version_id });
    const plan = await this.prisma.plan.findUnique({ where: { id: row.plan_id } });
    if (plan === null || !(BILLABLE_PRODUCT_KEYS as readonly string[]).includes(plan.product_key)) throw new CommercialCatalogError('NOT_FOUND', 'plan version not found', { version_id });
    const pins = await this.pinCounts([row.id]);
    const open = await this.openCatalogRequests(now);
    // D-7(b) — the pinned tenants' names are org-service's (COMMERCIAL_ORG_DIRECTORY): a tenant org-service does not
    // know is left out (the former inner join), ordered by name then id in memory (typed divergence PU-DV-4).
    const pinned = await this.prisma.$queryRawUnsafe<Array<{ tenant_id: string }>>(
      `SELECT s.tenant_id::text AS tenant_id
         FROM subscription."TenantSubscription" s
        WHERE s.plan_version_id = $1::uuid AND s.ended_at IS NULL AND s.composition_role = $2`,
      row.id,
      BASE_COMPOSITION,
    );
    const names = pinned.length === 0 ? new Map<string, { name: string }>() : await this.operators.orgDirectory().tenants(pinned.map((p) => p.tenant_id));
    const tenants = pinned
      .filter((p) => names.has(p.tenant_id))
      .map((p) => ({ tenant_id: p.tenant_id, name: (names.get(p.tenant_id) as { name: string }).name }))
      .sort((a, b) => a.name.localeCompare(b.name) || (a.tenant_id < b.tenant_id ? -1 : a.tenant_id > b.tenant_id ? 1 : 0));
    return {
      version: summaryOf(row, pins.get(row.id) ?? 0, open.get(row.id) ?? []),
      plan: planOf(plan),
      content: planVersionTerms(row),
      pinned_tenants: tenants.map((t) => ({ tenant_id: t.tenant_id, name: t.name })),
    };
  }

  // ---- draft writes -----------------------------------------------------------------------

  /** A new DRAFT of `plan_id`, copied from one of its versions. One DRAFT per plan. */
  async createDraft(actor: CommercialActor, plan_id: string, input: CreateDraftInput, ctx: CommercialCallContext): Promise<CatalogVersionSummary> {
    this.assertDrafter(actor);
    const source = (await this.prisma.planVersion.findUnique({ where: { id: input.from_version_id } })) as PlanVersionRow | null;
    if (source === null) throw new CommercialCatalogError('NOT_FOUND', 'source plan version not found', { from_version_id: input.from_version_id });
    if (source.plan_id !== plan_id) throw conflict('plan_mismatch', 'the source version belongs to another plan', { from_version_id: input.from_version_id, plan_id });
    const plan = await this.prisma.plan.findUnique({ where: { id: plan_id } });
    if (plan === null || !(BILLABLE_PRODUCT_KEYS as readonly string[]).includes(plan.product_key)) throw new CommercialCatalogError('NOT_FOUND', 'plan not found', { plan_id });
    const content = planVersionTerms(source);
    const policy = await this.policies.getActivePolicy();
    try {
      const row = await this.tx(async (tx) => {
        const created = await this.versions.createDraft({ plan_id, content, created_by: actor.user_id, note: input.note ?? null, exclusive: true }, tx);
        await this.audited(tx, actor, ctx, policy.version_id, 'COMMERCIAL_PLAN_VERSION_DRAFTED', created, {
          plan_key: plan.key,
          product_key: plan.product_key,
          from_version_id: source.id,
          from_version_number: source.version_number,
        });
        return created;
      });
      return summaryOf(row, 0, []);
    } catch (e) {
      if (e instanceof PlanVersionDraftExistsError) throw conflict('draft_exists', 'the plan already has a draft version', { draft_id: e.draft_id });
      throw e;
    }
  }

  /** Edits a DRAFT's price, envelopes per month or storage. Never a PUBLISHED or RETIRED version. */
  async updateDraft(actor: CommercialActor, version_id: string, input: UpdateDraftInput, ctx: CommercialCallContext): Promise<CatalogVersionSummary> {
    this.assertDrafter(actor);
    const policy = await this.policies.getActivePolicy();
    try {
      const row = await this.tx(async (tx) => {
        const current = (await tx.planVersion.findUnique({ where: { id: version_id } })) as PlanVersionRow | null;
        if (current === null) throw new CommercialCatalogError('NOT_FOUND', 'plan version not found', { version_id });
        const plan = await tx.plan.findUnique({ where: { id: current.plan_id } });
        if (plan === null || !(BILLABLE_PRODUCT_KEYS as readonly string[]).includes(plan.product_key)) throw new CommercialCatalogError('NOT_FOUND', 'plan version not found', { version_id });
        if (current.status !== 'DRAFT') {
          throw conflict('not_draft', `plan version ${version_id} is ${current.status}: a published version is immutable; a change of terms is a new draft`, { status: current.status });
        }
        if (current.content_checksum !== input.expected_content_checksum) throw conflict('stale', 'the draft changed since it was read', { content_checksum: current.content_checksum });
        const next = applyCatalogDraftEdits(planVersionTerms(current), input.edits);
        const updated = await this.versions.updateDraft(version_id, next, input.note, tx);
        await this.audited(tx, actor, ctx, policy.version_id, 'COMMERCIAL_PLAN_VERSION_DRAFT_UPDATED', updated, {
          plan_key: plan.key,
          product_key: plan.product_key,
          from_checksum: current.content_checksum,
          edited: Object.keys(input.edits).sort(),
        });
        return updated;
      });
      const pins = await this.pinCounts([row.id]);
      return summaryOf(row, pins.get(row.id) ?? 0, (await this.openCatalogRequests(new Date())).get(row.id) ?? []);
    } catch (e) {
      if (e instanceof CatalogDraftEditError && e.reason === 'price_unit_not_applicable') {
        throw new CommercialCatalogError('UNPROCESSABLE', e.message, { reason: e.reason, ...e.detail });
      }
      if (e instanceof CatalogDraftEditError) throw conflict(e.reason, e.message, e.detail);
      // A concurrent publish between the read and the write: the repository (and the N-16
      // trigger) refuse; report it as the same not_draft conflict.
      if (e instanceof PlanVersionStateError) throw conflict('not_draft', e.message);
      throw e;
    }
  }

  // ---- internals --------------------------------------------------------------------------

  /**
   * PLAN-NAMES-1 A2-1 — renames a plan (its display label). An Owner (CATALOG_RENAME_SCOPE), a human; the
   * stored name must still be `expected_name` (two edits never race), the new name is unique among the
   * product's plans (case-insensitive). Never touches the key, versions, prices or subscriptions. One
   * COMMERCIAL_PLAN_RENAMED audit event in the same transaction.
   */
  async renamePlan(actor: CommercialActor, plan_id: string, input: { name: string; expected_name: string }, ctx: CommercialCallContext): Promise<Omit<CatalogPlanView, 'versions'>> {
    if (actor.actor_kind !== 'user') throw new CommercialCatalogError('NOT_HUMAN', 'only a user principal renames a plan');
    if (!actor.scopes.includes(CATALOG_RENAME_SCOPE)) throw new CommercialCatalogError('SCOPE_MISSING', `renaming a plan requires ${CATALOG_RENAME_SCOPE}`, { missing_scopes: [CATALOG_RENAME_SCOPE] });
    const plan = await this.prisma.plan.findUnique({ where: { id: plan_id } });
    if (plan === null || !(BILLABLE_PRODUCT_KEYS as readonly string[]).includes(plan.product_key)) throw new CommercialCatalogError('NOT_FOUND', 'plan not found', { plan_id });
    const name = input.name.trim();
    const refusal = planNameRefusal(name, plan.product_key);
    if (refusal !== null) throw new CommercialCatalogError('UNPROCESSABLE', 'the plan name is not acceptable', { reason: refusal, max_length: PLAN_NAME_MAX });
    const policy = await this.policies.getActivePolicy();
    const renamed = await this.tx(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT 1 FROM subscription."Plan" WHERE id = $1::uuid FOR UPDATE`, plan_id);
      const current = await tx.plan.findUniqueOrThrow({ where: { id: plan_id } });
      if (current.name !== input.expected_name) throw conflict('name_changed', 'the plan was renamed by someone else; reload and try again', { current_name: current.name });
      if (current.name === name) return current;
      const siblings = await tx.plan.findMany({ where: { product_key: current.product_key, NOT: { id: plan_id } }, select: { id: true, name: true } });
      const clash = siblings.find((p) => p.name.trim().toLowerCase() === name.toLowerCase());
      if (clash !== undefined) throw conflict('name_taken', 'another plan of this product already has this name', { plan_id: clash.id });
      const updated = await tx.plan.update({ where: { id: plan_id }, data: { name } });
      const live = await this.operators.readOperator(tx, ctx.platform_tenant_id, actor.user_id);
      await this.audit.append(
        {
          actor: { id: actor.user_id, type: 'user', role_keys: live.role_keys },
          event_type: 'COMMERCIAL_PLAN_RENAMED',
          subject: `plan:${plan_id}`,
          policy_version_id: policy.version_id,
          payload: { plan_id, plan_key: current.key, product_key: current.product_key, from_name: current.name, to_name: name },
          correlation_id: ctx.correlation_id,
        },
        tx,
      );
      return updated;
    });
    return planOf(renamed);
  }

  private assertDrafter(actor: CommercialActor): void {
    if (actor.actor_kind !== 'user') throw new CommercialCatalogError('NOT_HUMAN', 'only a user principal drafts a plan version');
    if (!actor.scopes.includes(CATALOG_DRAFT_SCOPE)) throw new CommercialCatalogError('SCOPE_MISSING', `drafting a plan version requires ${CATALOG_DRAFT_SCOPE}`, { missing_scopes: [CATALOG_DRAFT_SCOPE] });
  }

  private async audited(
    tx: Tx,
    actor: CommercialActor,
    ctx: CommercialCallContext,
    policy_version_id: string,
    event_type: string,
    row: PlanVersionRow,
    extra: Record<string, unknown>,
  ): Promise<void> {
    const live = await this.operators.readOperator(tx, ctx.platform_tenant_id, actor.user_id);
    await this.audit.append(
      {
        actor: { id: actor.user_id, type: 'user', role_keys: live.role_keys },
        event_type,
        subject: `plan_version:${row.id}`,
        policy_version_id,
        payload: { plan_id: row.plan_id, version_number: row.version_number, content_checksum: row.content_checksum, ...extra },
        correlation_id: ctx.correlation_id,
      },
      tx,
    );
  }

  private async pinCounts(version_ids: readonly string[]): Promise<Map<string, number>> {
    if (version_ids.length === 0) return new Map();
    const groups = await this.prisma.tenantSubscription.groupBy({
      by: ['plan_version_id'],
      where: { plan_version_id: { in: [...version_ids] }, ended_at: null, composition_role: BASE_COMPOSITION },
      _count: { _all: true },
    });
    return new Map(groups.map((g) => [g.plan_version_id, g._count._all]));
  }

  /** Open (and not lazily expired) catalog change requests, by target plan version. */
  private async openCatalogRequests(now: Date): Promise<Map<string, CatalogOpenRequest[]>> {
    const rows = await this.prisma.commercialChangeRequest.findMany({
      where: { action_type: { in: [...CATALOG_ACTION_TYPES] }, state: { in: [...COMMERCIAL_OPEN_STATES] } },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      select: { id: true, action_type: true, state: true, payload: true, expires_at: true },
    });
    const out = new Map<string, CatalogOpenRequest[]>();
    for (const r of rows) {
      if (r.state === 'PENDING_APPROVAL' && r.expires_at !== null && r.expires_at.getTime() <= now.getTime()) continue;
      const target = (r.payload as Record<string, unknown> | null)?.['plan_version_id'];
      if (typeof target !== 'string') continue;
      const list = out.get(target) ?? [];
      list.push({ id: r.id, action_type: r.action_type as CatalogActionType, state: r.state, expires_at: r.expires_at });
      out.set(target, list);
    }
    return out;
  }

  /** CCP PLAN_CREATE (PC-4, PC-8). Lazily expired PENDING requests are not listed. */
  private async planCreateView(now: Date): Promise<CatalogPlanCreateView> {
    const rows = await this.prisma.commercialChangeRequest.findMany({
      where: { action_type: 'PLAN_CREATE', state: { in: [...COMMERCIAL_OPEN_STATES] } },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      select: { id: true, state: true, payload: true, requested_by: true, expires_at: true },
    });
    const str = (v: unknown): string => (typeof v === 'string' ? v : '');
    const pending = rows
      .filter((r) => !(r.state === 'PENDING_APPROVAL' && r.expires_at !== null && r.expires_at.getTime() <= now.getTime()))
      .map((r) => {
        const p = (r.payload ?? {}) as Record<string, unknown>;
        return {
          id: r.id,
          plan_key: str(p['plan_key']),
          name: str(p['name']),
          product_key: str(p['product_key']),
          tenant_kind: str(p['tenant_kind']),
          sales_model: str(p['sales_model']),
          state: r.state,
          requested_by: r.requested_by,
          expires_at: r.expires_at,
        };
      });
    return { available_keys: productKeys().map((product_key) => ({ product_key, keys: planCreateAvailableKeys(product_key) })), pending };
  }

  private async publishChain(): Promise<CatalogChainPreview | null> {
    try {
      const policy = await this.policies.getActivePolicy();
      const chain = resolveRequiredChain('PLAN_VERSION_PUBLISH', {}, policy.content);
      return {
        rule: chain.rule,
        step_role_keys: chain.steps.map((s) => s.role_key),
        policy_version_id: policy.version_id,
        policy_version_number: policy.version_number,
        approval_expiry_hours: policy.content.approval_expiry_hours,
      };
    } catch {
      return null;
    }
  }

  private tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(fn, { timeout: 15_000, maxWait: 10_000 });
  }
}

function conflict(reason: CatalogConflictReason, message: string, details: Record<string, unknown> = {}): CommercialCatalogError {
  return new CommercialCatalogError('CONFLICT', message, { reason, ...details });
}

function planOf(p: { id: string; key: string; product_key: string; name: string; status: string; tenant_kind: string | null; sales_model: string; sellable: boolean; display_order: number }): Omit<CatalogPlanView, 'versions'> {
  return { id: p.id, key: p.key, product_key: p.product_key as BillableProductKey, name: p.name, status: p.status, tenant_kind: p.tenant_kind, sales_model: p.sales_model, sellable: p.sellable, display_order: p.display_order };
}

function summaryOf(r: PlanVersionRow, pinned: number, open: CatalogOpenRequest[]): CatalogVersionSummary {
  return {
    id: r.id,
    plan_id: r.plan_id,
    version_number: r.version_number,
    status: r.status,
    content_checksum: r.content_checksum,
    note: r.note,
    created_by: r.created_by,
    created_at: r.created_at,
    published_at: r.published_at,
    retired_at: r.retired_at,
    terms: catalogTermsOf(planVersionTerms(r)),
    pinned_subscriptions: pinned,
    open_requests: open,
  };
}

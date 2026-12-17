import { Injectable } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';
import {
  BASE_COMPOSITION,
  assertProductKey,
  openBaseSubscription,
  type BillableProductKey,
  type EnsureFreeResult,
  type PersonalSignupMode,
  FreePersonalPlanKey,
  FREE_SUBSCRIPTION_SOURCE,
} from '@aramo/commerce-contracts';

import { currentPublishedVersion } from './plan-version.repository.js';
import { PrismaService } from './prisma/prisma.service.js';

const SYSTEM_ACTOR = 'system:personal-free';

type Db = Parameters<Parameters<PrismaService['$transaction']>[0]>[0] | PrismaService;

/**
 * CCP-PERSONAL-ARRANGED-1 P-8 (PO ruling D-5) — the FREE open as one step of the CALLER's transaction (the
 * governed END of an arranged Personal row): the same gates and the same row as `ensure`, but no catch-and-
 * reread (a unique violation aborts the caller's transaction, which then fails and is retryable). The caller
 * holds the tenant's billing lock. A refusal is returned, never thrown.
 */
export async function openFreePersonalInTx(
  db: Db,
  input: { tenant_id: string; product_key: BillableProductKey; tenant_kind: string | null; tenant_status: string | null; mode: PersonalSignupMode; at: Date },
): Promise<EnsureFreeResult> {
  if (input.mode === 'off') return { ok: false, reason: 'personal_mode_off' };
  if (input.tenant_kind !== 'PERSONAL') return { ok: false, reason: 'tenant_not_personal' };
  if (input.tenant_status !== 'ACTIVE') return { ok: false, reason: 'tenant_not_active' };
  const product_key = assertProductKey(input.product_key);
  const open = await db.tenantSubscription.findFirst({ where: openBaseSubscription(input.tenant_id, product_key) });
  if (open !== null) return { ok: true, opened: false, subscription_id: open.id, source: open.source };
  const plan = await db.plan.findUnique({ where: { key: FreePersonalPlanKey } });
  if (plan === null || plan.product_key !== product_key) return { ok: false, reason: 'plan_missing' };
  const version = await currentPublishedVersion(db, plan.id);
  if (version === null) return { ok: false, reason: 'plan_missing' };
  const id = uuidv7();
  await db.tenantSubscription.create({
    data: {
      id,
      tenant_id: input.tenant_id,
      plan_id: plan.id,
      plan_version_id: version.id,
      product_key,
      composition_role: BASE_COMPOSITION,
      period_anchor: input.at,
      source: FREE_SUBSCRIPTION_SOURCE,
      status: 'ACTIVE',
      created_by: SYSTEM_ACTOR,
    },
  });
  return { ok: true, opened: true, subscription_id: id, source: FREE_SUBSCRIPTION_SOURCE };
}

@Injectable()
export class FreePersonalSubscriptionService {
  constructor(private readonly prisma: PrismaService) {}

  async ensure(input: {
    tenant_id: string;
    product_key: BillableProductKey;
    tenant_kind: string;
    tenant_status: string;
    mode: PersonalSignupMode;
    at?: Date;
  }): Promise<EnsureFreeResult> {
    if (input.mode === 'off') return { ok: false, reason: 'personal_mode_off' };
    if (input.tenant_kind !== 'PERSONAL') return { ok: false, reason: 'tenant_not_personal' };
    if (input.tenant_status !== 'ACTIVE') return { ok: false, reason: 'tenant_not_active' };
    const product_key = assertProductKey(input.product_key);
    const open = await this.prisma.tenantSubscription.findFirst({ where: openBaseSubscription(input.tenant_id, product_key) });
    if (open !== null) return { ok: true, opened: false, subscription_id: open.id, source: open.source };
    const plan = await this.prisma.plan.findUnique({ where: { key: FreePersonalPlanKey } });
    if (plan === null) return { ok: false, reason: 'plan_missing' };
    if (plan.product_key !== product_key) throw new Error(`plan ${plan.key} is not a ${product_key} plan`);
    // CCP-A5 (N-18) — pinned to the plan's current (PUBLISHED) version; none → nothing to open.
    const version = await currentPublishedVersion(this.prisma, plan.id);
    if (version === null) return { ok: false, reason: 'plan_missing' };
    const id = uuidv7();
    try {
      await this.prisma.tenantSubscription.create({
        data: {
          id,
          tenant_id: input.tenant_id,
          plan_id: plan.id,
          plan_version_id: version.id,
          product_key,
          composition_role: BASE_COMPOSITION,
          period_anchor: input.at ?? new Date(),
          source: FREE_SUBSCRIPTION_SOURCE,
          status: 'ACTIVE',
          created_by: SYSTEM_ACTOR,
        },
      });
    } catch (e) {
      // A concurrent first read opened it (one open BASE subscription per tenant and product).
      const again = await this.prisma.tenantSubscription.findFirst({ where: openBaseSubscription(input.tenant_id, product_key) });
      if (again !== null) return { ok: true, opened: false, subscription_id: again.id, source: again.source };
      throw e;
    }
    return { ok: true, opened: true, subscription_id: id, source: FREE_SUBSCRIPTION_SOURCE };
  }
}

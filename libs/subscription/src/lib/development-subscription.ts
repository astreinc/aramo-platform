import { v7 as uuidv7 } from 'uuid';
import {
  BASE_COMPOSITION,
  assertProductKey,
  openBaseSubscription,
  type BillableProductKey,
  AramoSignIncludedPlanKey,
  assertNotProduction,
} from '@aramo/commerce-contracts';

import { currentPublishedVersion } from './plan-version.repository.js';
import type { PrismaService } from './prisma/prisma.service.js';

/**
 * Idempotent: an existing open subscription of the product is left as it is.
 * CCP-A4 (MP-A2 N-11) — the product is explicit; the plan must be that product's plan.
 */
export async function openDevelopmentSubscription(
  prisma: PrismaService,
  input: { tenant_id: string; product_key: BillableProductKey; plan_key?: string; period_anchor?: Date; created_by: string },
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ created: boolean; subscription_id: string }> {
  assertNotProduction(env);
  const product_key = assertProductKey(input.product_key);
  const open = await prisma.tenantSubscription.findFirst({ where: openBaseSubscription(input.tenant_id, product_key) });
  if (open !== null) return { created: false, subscription_id: open.id };
  const plan = await prisma.plan.findUnique({ where: { key: input.plan_key ?? AramoSignIncludedPlanKey } });
  if (plan === null) throw new Error(`unknown plan ${input.plan_key ?? AramoSignIncludedPlanKey}`);
  if (plan.product_key !== product_key) throw new Error(`plan ${plan.key} is not a ${product_key} plan`);
  // CCP-A5 (N-18) — pinned to the plan's current (PUBLISHED) version.
  const version = await currentPublishedVersion(prisma, plan.id);
  if (version === null) throw new Error(`plan ${plan.key} has no published version`);
  const id = uuidv7();
  await prisma.tenantSubscription.create({
    data: {
      id,
      tenant_id: input.tenant_id,
      plan_id: plan.id,
      plan_version_id: version.id,
      product_key,
      composition_role: BASE_COMPOSITION,
      period_anchor: input.period_anchor ?? new Date(),
      source: 'DEVELOPMENT',
      created_by: input.created_by,
    },
  });
  return { created: true, subscription_id: id };
}

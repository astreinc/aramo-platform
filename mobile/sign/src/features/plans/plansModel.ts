// M-A12 W1-G (A1 rulings) — the Plans screen model. Pure; everything comes from the
// server (GET /v1/sign/billing/plans, already filtered to the caller's tenant kind, and
// GET /v1/sign/billing/account) and from the store (localized prices):
//   - plan names, descriptions and features are the server's (never hard-coded, R-1/R-5;
//     only features that are enabled AND available, named by the server: COMING-SOON-1 R-4,
//     which also moved the D-4 AI hold to the server);
//   - the price shown is the STORE's localized price of the mapped product id (A1-3);
//   - the interval toggle appears only when the plan maps both MONTH and YEAR (A1-1);
//   - purchase controls appear only while the server reports store billing as available
//     (`store_purchase_eligible`, or plans with `store_products`); otherwise the screen
//     shows the plan and usage and "Manage your plan at sign.aramo.ai", with no price and
//     no link;
//   - a refusal reason maps to copy ("Ask your admin", "Manage your plan at sign.aramo.ai").
//   - CCP-PERSONAL-ARRANGED-1 P-7 (PO ruling D-8: the copy is @aramo/sign-client's) — a plan arranged
//     with Aramo (the server's `subscription.arranged`) reads "<plan> · arranged with Aramo", with no
//     price or billing controls; a purchase refused for it says it is arranged with Aramo (never
//     "billed on the web").
import { ARRANGED_PURCHASE_BLOCKED, arrangedPlanLabel, arrangedPurchaseRefusal, isArrangedPlan, planFacts, storageLabel } from '@aramo/sign-client';
import type {
  BillingAccountStoreFields,
  BillingPlanStoreFields,
  StoreInterval,
  StorePlatform,
  StoreProduct,
  StorePurchaseBlockReason,
} from '../../api/m-a12-contract-types';
// COMMERCE-OWNER-1 S4e — the billing shapes are commerce-service's (openapi/commerce.yaml, /v1/sign/billing/*).
import type { components } from '../../api/generated/sign-billing';
import type { PlansEntry } from '../../navigation/types';
import { PRODUCTION_API_BASE_URL } from '../../config/env';

export type Plan = components['schemas']['BillingPlan'] & BillingPlanStoreFields;
export type Account = components['schemas']['BillingAccount'] & BillingAccountStoreFields;

export const MANAGE_ON_WEB = 'Manage your plan at sign.aramo.ai';

// CCP Billing Products Directive v1.0 (LOCKED) BP-2b — a Business organization's plan is managed only by its
// admin on the web; the app never sells or changes it and never points a Business user elsewhere to buy.
export const ORG_PLAN_COPY = 'Your organization’s plan is managed by your admin.';

// PO ruling 2026-11-13 (supersedes BP-2b for a Business ADMIN only): Business plans are priced per
// user, which the App Store and Google Play cannot sell, so the app tells the admin to finish users,
// roles and access and choose the plan on the web, and links there. A Business member who is not an
// admin still sees ORG_PLAN_COPY only, with no link.
export const BUSINESS_WEB_COPY =
  'Business plans are priced per user. Add your users, set their roles and access, and choose your plan on the web at sign.aramo.ai.';
export const BUSINESS_PLAN_URL = `${PRODUCTION_API_BASE_URL}/sign/settings/billing`;
export const BUSINESS_MEMBERS_URL = `${PRODUCTION_API_BASE_URL}/sign/settings/members`;
export const BUSINESS_PLAN_LABEL = 'Choose a plan on the web';
export const BUSINESS_MEMBERS_LABEL = 'Users, roles and access';

/** COMING-SOON-1 R-6 — the "Coming soon" card, worded as on the web (the list itself is the server's). */
export const COMING_SOON_COPY = {
  title: 'Coming soon',
  tag: 'Not included in any plan yet',
  body: 'These features are planned. They are not part of any plan and are not sold until they are released.',
} as const;

export type ComingSoonItem = { readonly key: string; readonly label: string };

export const PLANS_COPY = {
  askAdmin: ORG_PLAN_COPY,
  manageOnWeb: MANAGE_ON_WEB,
  teamOnWeb: ORG_PLAN_COPY,
  billedOnWeb: `Your plan is billed on the web. ${MANAGE_ON_WEB}`,
  billedInOtherStore: 'Your plan is billed through another app store. Manage it there.',
  unavailable: `In-app purchase isn’t available right now. ${MANAGE_ON_WEB}`,
  boundElsewhere: 'This store subscription belongs to another Aramo Sign account.',
  pending: 'Your purchase is pending. Your plan updates when the store confirms it.',
  failed: 'The purchase didn’t go through. You haven’t been charged.',
  verifyFailed: 'We couldn’t confirm the purchase yet. Use Restore purchases in a moment.',
  restored: 'Your purchases were restored.',
  nothingToRestore: 'No purchases to restore for this account.',
  current: 'Current plan',
  priceUnavailable: 'Price unavailable',
  signingFree: 'Signing is always free. Upgrade when you need to send more.',
  arranged: ARRANGED_PURCHASE_BLOCKED,
} as const;

/** The store renewal disclosure (prototype storeNote), per platform. */
export const STORE_NOTE: Record<StorePlatform, string> = {
  ios: 'Payment is charged to your Apple Account when you confirm. The subscription renews automatically unless you turn it off at least 24 hours before the period ends.',
  android:
    'Payment is charged to your Google Play account. The subscription renews automatically; cancel anytime in Google Play › Subscriptions.',
};

export function blockCopy(reason: StorePurchaseBlockReason | string | null | undefined, account?: Account | null): string | null {
  // P-7 — a managed-plan refusal on an arranged plan (the one rule, @aramo/sign-client).
  const arranged = arrangedPurchaseRefusal(account, reason);
  if (arranged !== null) return arranged;
  switch (reason) {
    case null:
    case undefined:
      return null;
    case 'not_billing_manager':
      return PLANS_COPY.askAdmin;
    case 'store_purchase_seats_unsupported':
      return PLANS_COPY.teamOnWeb;
    case 'billing_managed_elsewhere':
      return account?.managed_by === 'APP_STORE' || account?.managed_by === 'GOOGLE_PLAY'
        ? PLANS_COPY.billedInOtherStore
        : isOrganizationAccount(account)
          ? ORG_PLAN_COPY
          : PLANS_COPY.billedOnWeb;
    case 'store_purchase_bound_elsewhere':
      return PLANS_COPY.boundElsewhere;
    case 'store_billing_disabled':
      return PLANS_COPY.unavailable;
    default:
      return PLANS_COPY.unavailable;
  }
}

/** BP-2b — a Business organization's account (per-seat billing), as the billing account reports it. */
export function isOrganizationAccount(account: Account | null | undefined): boolean {
  return account?.price_unit === 'SEAT' || (account?.seats !== null && account?.seats !== undefined);
}

/** A Business organization's account (the tenant kind, or per-seat billing). */
export function isBusinessAccount(account: Account | null | undefined): boolean {
  return account?.tenant_kind === 'BUSINESS' || isOrganizationAccount(account);
}

export interface BusinessWebLinks {
  readonly message: string;
  readonly plan: { readonly label: string; readonly url: string };
  readonly members: { readonly label: string; readonly url: string };
}

/** PO 2026-11-13 — the web note and links for a Business admin; null for everyone else. */
export function businessWebLinks(account: Account | null | undefined): BusinessWebLinks | null {
  if (!isBusinessAccount(account) || account?.can_manage_billing !== true) return null;
  return {
    message: BUSINESS_WEB_COPY,
    plan: { label: BUSINESS_PLAN_LABEL, url: BUSINESS_PLAN_URL },
    members: { label: BUSINESS_MEMBERS_LABEL, url: BUSINESS_MEMBERS_URL },
  };
}

/** Plans the app can show: active, self-service or free (never contact-sales or operator). */
export function visiblePlans(plans: readonly Plan[]): Plan[] {
  return plans.filter((p) => p.status === 'ACTIVE' && (p.sales_model === 'SELF_SERVICE' || p.sales_model === 'FREE'));
}

export function storeProducts(plan: Plan, platform: StorePlatform): StoreProduct[] {
  return (plan.store_products ?? []).filter((x) => x.platform === platform && typeof x.product_id === 'string');
}

/** The intervals the server maps for the plan on this platform (MONTH before YEAR). */
export function intervals(plan: Plan, platform: StorePlatform): StoreInterval[] {
  const set = new Set(storeProducts(plan, platform).map((x) => x.interval));
  return (['MONTH', 'YEAR'] as const).filter((i) => set.has(i));
}

export function showIntervalToggle(plan: Plan, platform: StorePlatform): boolean {
  return intervals(plan, platform).length === 2;
}

export function productFor(plan: Plan, platform: StorePlatform, interval: StoreInterval): StoreProduct | null {
  return storeProducts(plan, platform).find((x) => x.interval === interval) ?? null;
}

/** Store billing is on for this account (the server says so). */
export function storeBillingAvailable(account: Account | null | undefined, plans: readonly Plan[]): boolean {
  return account?.store_purchase_eligible === true || plans.some((p) => (p.store_products?.length ?? 0) > 0);
}

export function isCurrent(plan: Plan, account: Account | null | undefined): boolean {
  const sub = account?.subscription;
  return !!sub && sub.plan_key === plan.key && sub.ended_at == null;
}

/** The tab a screen opens on: the first plan above the current one, else the current. */
export function initialPlanKey(plans: readonly Plan[], account: Account | null | undefined): string | null {
  const i = plans.findIndex((p) => isCurrent(p, account));
  return plans[i + 1]?.key ?? plans[i]?.key ?? plans[0]?.key ?? null;
}

/** The plan's feature lines, from what the server says is included AND operational. */
export function featureLines(plan: Plan): string[] {
  const lines: string[] = ['Signing is always free'];
  // Client Rule Consolidation C3 (audit rows 16–17) — the plan's facts are read by
  // @aramo/sign-client's planFacts (the web reads the same), worded "documents".
  const facts = planFacts({
    allowances: plan.allowances.filter((a) => a.available === true),
    capacities: plan.capacities.filter((c) => c.available === true),
  });
  if (facts.monthlyDocuments === 'unlimited') lines.push('Unlimited documents');
  else if (typeof facts.monthlyDocuments === 'number') lines.push(`${facts.monthlyDocuments} documents a month`);
  const tpl = plan.capacities.find((c) => c.capacity_key === 'sign.templates' && c.available);
  if (tpl && (tpl.unlimited || (tpl.limit ?? 0) > 0))
    lines.push(tpl.unlimited || tpl.limit === null ? 'Unlimited templates' : `${tpl.limit} templates`);
  if (typeof facts.storageBytes === 'number') lines.push(`${storageLabel(facts.storageBytes)} storage`);
  for (const f of plan.features) {
    // COMING-SOON-1 R-4 — the server names the feature and applies the D-4 AI hold (`available`).
    if (!f.enabled || f.available !== true) continue;
    lines.push(f.label);
  }
  return lines;
}

/** Plans whose catalog includes templates (for the Templates reason line). */
export function plansWithTemplates(plans: readonly Plan[]): string[] {
  return plans
    .filter((p) => p.capacities.some((c) => c.capacity_key === 'sign.templates' && c.available && (c.unlimited || (c.limit ?? 0) > 0)))
    .map((p) => p.name);
}

/** The line under the title, by where the screen was opened from. */
export function reasonLine(
  from: PlansEntry | undefined,
  plans: readonly Plan[],
  limitBody: string | null,
): string {
  if (from === 'templates') {
    const names = plansWithTemplates(plans);
    if (names.length > 0) return `Templates come with ${names.join(' and ')}.`;
  }
  if ((from === 'limit' || from === 'home') && limitBody) return limitBody;
  return PLANS_COPY.signingFree;
}

export function intervalLabel(i: StoreInterval): string {
  return i === 'YEAR' ? 'Yearly' : 'Monthly';
}

/**
 * Sign Business per-seat directive (v1.0 LOCKED) §3.6 — whether the server prices the plan per
 * seat (`price_unit === 'SEAT'`). Read defensively: the field may be absent from the plan (older
 * servers, or before the generated type carries it); absent = per account.
 */
export function isSeatPriced(plan: object | null | undefined): boolean {
  return plan != null && 'price_unit' in plan && plan.price_unit === 'SEAT';
}

/** "/ month", "/ year"; "/ user / month" for a per-seat plan (§3.6). */
export function perInterval(i: StoreInterval, plan?: object | null): string {
  const per = i === 'YEAR' ? 'year' : 'month';
  return isSeatPriced(plan) ? `/ user / ${per}` : `/ ${per}`;
}

/** Account › Plan: the current plan's name ("<plan> · arranged with Aramo" when arranged), else "See plans". */
export function planRowLabel(account: Account | null | undefined): string {
  const sub = account?.subscription;
  if (isArrangedPlan(account)) return arrangedPlanLabel(sub?.plan_name);
  return sub?.plan_name ?? 'See plans';
}

/** P-7 — the current plan is arranged with Aramo: its label, else null. */
export function arrangedLabel(plan: Plan, account: Account | null | undefined): string | null {
  return isCurrent(plan, account) && isArrangedPlan(account) ? arrangedPlanLabel(account?.subscription?.plan_name ?? plan.name) : null;
}

export interface PlanAction {
  readonly kind: 'current' | 'buy' | 'blocked' | 'none';
  readonly message: string | null;
}

/** What the plan card offers. */
export function planAction(input: {
  readonly plan: Plan;
  readonly account: Account | null | undefined;
  readonly storeOn: boolean;
  readonly product: StoreProduct | null;
  readonly priced: boolean;
}): PlanAction {
  const { plan, account } = input;
  if (isCurrent(plan, account)) return { kind: 'current', message: null };
  if (plan.sales_model === 'FREE') return { kind: 'none', message: null };
  // PO 2026-11-13 — the app never sells a Business plan: the admin gets the web note and links
  // (businessWebLinks, shown under the card); any other member is told the admin manages it.
  if (isBusinessAccount(account))
    return account?.can_manage_billing === true ? { kind: 'none', message: null } : { kind: 'blocked', message: ORG_PLAN_COPY };
  if (!input.storeOn) return { kind: 'blocked', message: MANAGE_ON_WEB };
  const reason = account?.store_purchase_block_reason ?? null;
  if (reason) return { kind: 'blocked', message: blockCopy(reason, account) };
  if (account && account.can_manage_billing === false) return { kind: 'blocked', message: PLANS_COPY.askAdmin };
  if (account && account.store_purchase_eligible === false) return { kind: 'blocked', message: PLANS_COPY.unavailable };
  if (!input.product || !input.priced) return { kind: 'blocked', message: PLANS_COPY.priceUnavailable };
  return { kind: 'buy', message: null };
}

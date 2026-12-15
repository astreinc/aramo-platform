// M-A12 W1-G (A1) — the Plans model: server plans only, store-mapped intervals, the
// availability gate, the refusal copy and the AI hold.
import {
  blockCopy,
  featureLines,
  initialPlanKey,
  intervals,
  isSeatPriced,
  MANAGE_ON_WEB,
  arrangedLabel,
  perInterval,
  planRowLabel,
  planAction,
  ORG_PLAN_COPY,
  PLANS_COPY,
  productFor,
  reasonLine,
  showIntervalToggle,
  STORE_NOTE,
  storeBillingAvailable,
  visiblePlans,
} from '../plansModel';
import { account, plan } from './plansFixtures';

// CCP-PERSONAL-ARRANGED-1 P-7 — the server's account of a plan arranged with Aramo (no price or term).
const ARRANGED = account({
  subscription: { plan_key: 'standard', plan_name: 'Standard', source: 'MANUAL', status: 'ACTIVE', ended_at: null, arranged: true, list_price: null, commitment_months: null, term: null } as never,
  store_purchase_eligible: false,
  store_purchase_block_reason: 'billing_managed_elsewhere',
  allowance: { limit: 25, used: 4, remaining: 21, period_end: '2026-12-24T00:00:00.000Z' } as never,
});

describe('plans', () => {
  it('shows only active self-service and free plans, never contact-sales or operator', () => {
    const list = visiblePlans([
      plan('free'),
      plan('standard'),
      plan('enterprise', { sales_model: 'CONTACT_SALES' }),
      plan('ops', { sales_model: 'OPERATOR' }),
      plan('old', { status: 'INACTIVE' }),
    ]);
    expect(list.map((p) => p.key)).toEqual(['free', 'standard']);
  });

  it('opens on the plan above the current one', () => {
    expect(initialPlanKey([plan('free'), plan('standard')], account())).toBe('standard');
  });

  it('the interval toggle appears only when MONTH and YEAR both exist for the platform', () => {
    const p = plan('standard');
    expect(intervals(p, 'ios')).toEqual(['MONTH', 'YEAR']);
    expect(showIntervalToggle(p, 'ios')).toBe(true);
    expect(intervals(p, 'android')).toEqual(['MONTH']);
    expect(showIntervalToggle(p, 'android')).toBe(false);
    expect(productFor(p, 'ios', 'YEAR')?.product_id).toBe('std.year.ios');
  });

  it('features come from the catalog: available only, named by the server; the server holds AI back (D-4)', () => {
    const lines = featureLines(plan('standard'));
    // COMING-SOON-1 R-4 — not enabled → not listed, whatever its name.
    expect(lines).not.toContain('Team collaboration');
    expect(lines).toContain('Unlimited documents');
    expect(lines).toContain('Unlimited templates');
    expect(lines).toContain('Custom domain');
    expect(lines.join(' ')).not.toMatch(/\bAI\b|ai assist/i);
  });

  it('store billing is on only when the server says so', () => {
    expect(storeBillingAvailable(account({ store_purchase_eligible: false }), [plan('free')])).toBe(false);
    expect(storeBillingAvailable(account({ store_purchase_eligible: true }), [])).toBe(true);
    expect(storeBillingAvailable(account({ store_purchase_eligible: false }), [plan('standard')])).toBe(true);
  });
});

describe('refusals and actions', () => {
  it('maps every block reason', () => {
    expect(blockCopy('not_billing_manager')).toBe(PLANS_COPY.askAdmin);
    // CCP Billing Products BP-2b — a Business organization's plan is managed by its admin; no link elsewhere.
    expect(blockCopy('store_purchase_seats_unsupported')).toBe(ORG_PLAN_COPY);
    expect(blockCopy('store_purchase_seats_unsupported')).not.toMatch(/sign\.aramo\.ai|web/i);
    expect(PLANS_COPY.askAdmin).toBe(ORG_PLAN_COPY);
    expect(blockCopy('billing_managed_elsewhere')).toBe(PLANS_COPY.billedOnWeb);
    // CCP-PERSONAL-ARRANGED-1 P-7 — on a plan arranged with Aramo it is never "billed on the web".
    expect(blockCopy('billing_managed_elsewhere', ARRANGED)).toBe(PLANS_COPY.arranged);
    expect(PLANS_COPY.arranged).toBe('Your plan is arranged with Aramo. Contact support to change it.');
    expect(blockCopy('billing_managed_elsewhere', ARRANGED)).not.toMatch(/web/);
    expect(blockCopy('not_billing_manager', ARRANGED)).toBe(PLANS_COPY.askAdmin);
    expect(blockCopy('billing_managed_elsewhere', account({ price_unit: 'SEAT' }))).toBe(ORG_PLAN_COPY);
    expect(blockCopy('billing_managed_elsewhere', account({ managed_by: 'GOOGLE_PLAY' }))).toBe(PLANS_COPY.billedInOtherStore);
    expect(blockCopy('store_billing_disabled')).toMatch(MANAGE_ON_WEB);
    expect(blockCopy(null)).toBeNull();
  });

  it('buy only with store billing on, no block, a mapped product and a store price', () => {
    const p = plan('standard');
    const product = productFor(p, 'ios', 'YEAR');
    expect(planAction({ plan: p, account: account(), storeOn: true, product, priced: true })).toEqual({ kind: 'buy', message: null });
    expect(planAction({ plan: p, account: account(), storeOn: false, product, priced: true })).toEqual({ kind: 'blocked', message: MANAGE_ON_WEB });
    expect(planAction({ plan: p, account: account({ store_purchase_block_reason: 'not_billing_manager' }), storeOn: true, product, priced: true }).message).toBe(PLANS_COPY.askAdmin);
    expect(planAction({ plan: p, account: account(), storeOn: true, product, priced: false }).message).toBe(PLANS_COPY.priceUnavailable);
    expect(planAction({ plan: plan('free'), account: account(), storeOn: true, product: null, priced: false }).kind).toBe('current');
  });

  it('the reason line and the platform renewal note', () => {
    expect(reasonLine('templates', [plan('free'), plan('standard')], null)).toBe('Templates come with Standard.');
    expect(reasonLine('home', [], 'You’ve used all 5 documents this month.')).toBe('You’ve used all 5 documents this month.');
    expect(reasonLine('settings', [], null)).toBe(PLANS_COPY.signingFree);
    expect(STORE_NOTE.ios).toMatch(/Apple Account/);
    expect(STORE_NOTE.android).toMatch(/Google Play › Subscriptions/);
  });
});

// Sign Business per-seat directive (v1.0 LOCKED) §3.6 — the server's price_unit; no purchase change.
describe('per-seat price unit', () => {
  it('renders "/ user / month" for a SEAT plan and "/ month" otherwise (absent field = per account)', () => {
    const seat = { ...plan('business', { tenant_kind: 'BUSINESS' }), price_unit: 'SEAT' };
    const account_ = { ...plan('business', { tenant_kind: 'BUSINESS' }), price_unit: 'ACCOUNT' };
    expect(isSeatPriced(seat)).toBe(true);
    expect(perInterval('MONTH', seat)).toBe('/ user / month');
    expect(perInterval('YEAR', seat)).toBe('/ user / year');
    expect(perInterval('MONTH', account_)).toBe('/ month');
    expect(perInterval('MONTH', plan('standard'))).toBe('/ month');
    expect(perInterval('YEAR')).toBe('/ year');
    expect(isSeatPriced(null)).toBe(false);
    expect(isSeatPriced({ price_unit: 'seat' })).toBe(false);
  });
});

// CCP-PERSONAL-ARRANGED-1 P-7 (copy from @aramo/sign-client, PO ruling D-8).
describe('a plan arranged with Aramo', () => {
  it('the current plan reads "Standard · arranged with Aramo"; other plans are blocked with the arranged copy', () => {
    expect(planRowLabel(ARRANGED)).toBe('Standard · arranged with Aramo');
    expect(planRowLabel(account())).toBe('Free');
    expect(arrangedLabel(plan('standard'), ARRANGED)).toBe('Standard · arranged with Aramo');
    expect(arrangedLabel(plan('free'), ARRANGED)).toBeNull();
    expect(arrangedLabel(plan('standard'), account())).toBeNull();
    const p = plan('standard');
    expect(planAction({ plan: p, account: ARRANGED, storeOn: true, product: productFor(p, 'ios', 'YEAR'), priced: true })).toEqual({ kind: 'current', message: null });
    const other = plan('plus');
    expect(planAction({ plan: other, account: ARRANGED, storeOn: true, product: productFor(other, 'ios', 'YEAR'), priced: true })).toEqual({ kind: 'blocked', message: PLANS_COPY.arranged });
  });
});

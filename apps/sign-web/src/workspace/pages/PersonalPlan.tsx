import { useCallback, useEffect, useState } from 'react';
import { ApiError } from '@aramo/fe-foundation';
import { allowanceTermsLine, arrangedPlanLabel, arrangedPurchaseRefusal, isArrangedPlan, planFacts, storageLabel } from '@aramo/sign-client';

import { billingApi, errorMessage, type BillingAccount, type BillingCatalog } from '../api';
import { FREE_PERSONAL_PLAN_KEY, STANDARD_PERSONAL_PLAN_KEY, checkoutPageText, formatMinor, initialTerm, termDisclosureText, termLabel, type TermCode } from '../catalog';
import { Btn, Check, ErrorBox, Loading, fmtDate } from '../ui';

import { checkoutReturn } from './Billing';
import { CancelSubscription } from './CancelSubscription';
import { ComingSoon } from './ComingSoon';
import { TermChoice } from './TermChoice';
import { BUSINESS_SIGNUP_URL, UsageRows } from './PersonalAllowance';

// Aramo-Sign-Catalog-v2-Pricing-and-Features-Directive-v1_0-LOCKED §4.3 / §4.4 — the Personal
// account's plan (Free) and the in-place upgrade (Standard) through the Stripe checkout
// Client Rule Consolidation C3 (audit row 16): every price, document count and storage figure
// on this page comes from the server (/account and GET /v1/sign/billing/plans); a figure the
// server did not send is left out, never filled in from code.
// (the checkout (POST /v1/sign/billing/checkout). The backend is the authority: a return
// from checkout never asserts the upgrade; the page waits for /account to report the new plan.
// Checkout needs the Personal terms accepted ({ plan_key, accept_terms: true }); `upgrade: null`
// on /account (feature off, or nothing to offer) hides the offer entirely.
//
// India Billing Regions + Razorpay (directive v1.0 §4.11) — prices show in the currency the backend
// reports (an India resident sees the INR price once India is ON). A Razorpay checkout shows the auto-pay
// mandate disclosure before the redirect (Razorpay's page carries no Aramo renewal text). A
// Razorpay-billed plan has no provider portal: an Aramo "Manage subscription" section (cancel at the end of
// the period) replaces the portal button.
//
// CCP-PERSONAL-ARRANGED-1 P-7 (PO ruling D-8: the copy is @aramo/sign-client's) — a plan arranged with
// Aramo (the server's `subscription.arranged`) shows "<plan> · arranged with Aramo" with its allowance,
// and no price, commitment, term or manage / cancel controls; a purchase refused for it says so.
// PO ruling D-7 — after a CONVERSION TO_SELF_SERVICE release of the arranged row the server sends the
// normal upgrade offer again (`upgrade` non-null), and the page shows it.

const UNAVAILABLE_REASON: Readonly<Record<string, string>> = {
  not_available_in_country: 'Standard isn’t available in your country yet.',
};

function unavailableText(reason: string | null | undefined): string {
  return (reason != null ? UNAVAILABLE_REASON[reason] : undefined) ?? 'Upgrading to Standard isn’t available yet.';
}

function go(url: string): void {
  window.location.assign(url);
}

function useAccount(waitForUpgrade: boolean, intervalMs: number, maxTries: number) {
  const [account, setAccount] = useState<BillingAccount | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tries, setTries] = useState(0);
  const load = useCallback(() => {
    billingApi
      .account()
      .then((a) => {
        setAccount(a);
        setError(null);
      })
      .catch((e: unknown) => setError(errorMessage(e, 'Could not load your plan.')));
  }, []);
  useEffect(load, [load]);
  const planKey = account?.subscription?.plan_key ?? (account?.allowance.subscribed === true ? account.allowance.plan_key : null);
  // An arranged plan is not the upgrade a checkout waits for (the conversion opens the paid plan).
  const upgraded = planKey !== null && planKey !== FREE_PERSONAL_PLAN_KEY && !isArrangedPlan(account);
  useEffect(() => {
    if (!waitForUpgrade || upgraded || tries >= maxTries) return;
    const t = setTimeout(() => {
      setTries((n) => n + 1);
      load();
    }, intervalMs);
    return () => clearTimeout(t);
  }, [waitForUpgrade, upgraded, tries, maxTries, intervalMs, load, account]);
  return { account, error, planKey, waiting: waitForUpgrade && !upgraded && tries < maxTries, gaveUp: waitForUpgrade && !upgraded && tries >= maxTries, reload: load };
}

export function PersonalPlanPanel({ pollMs = 3000, maxTries = 20 }: { pollMs?: number; maxTries?: number } = {}) {
  const returned = checkoutReturn();
  const { account, error, planKey, waiting, gaveUp, reload } = useAccount(returned === 'success', pollMs, maxTries);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [agreed, setAgreed] = useState(false);
  // The Personal terms a checkout must accept (GET /plans is tenant-kind aware); undefined = loading.
  const [terms, setTerms] = useState<BillingCatalog['terms'] | undefined>(undefined);
  // C3 — the catalog plans (the Free and upgrade plans' facts); null = not read / unavailable.
  const [plans, setPlans] = useState<BillingCatalog['plans'] | null>(null);
  // COMING-SOON-1 R-5 — the server's "coming soon" list for this account's kind.
  const [comingSoon, setComingSoon] = useState<BillingCatalog['coming_soon']>(undefined);
  // Billing terms — the option chosen on a Standard offer that sells Monthly and Annual (null: the default).
  const [termChoice, setTermChoice] = useState<TermCode | null>(null);

  const act = (fn: () => Promise<{ url: string }>) => {
    setBusy(true);
    setActionError(null);
    fn()
      .then((r) => go(r.url))
      .catch((e: unknown) => {
        // P-7 — a purchase refused because the plan is arranged with Aramo says so (the one copy).
        const reason = e instanceof ApiError ? e.details?.['reason'] : undefined;
        setActionError(arrangedPurchaseRefusal(account, typeof reason === 'string' ? reason : null) ?? errorMessage(e));
        setBusy(false);
      });
  };

  const arranged = isArrangedPlan(account);
  const onFree = !arranged && (planKey === null || planKey === FREE_PERSONAL_PLAN_KEY);
  // An older backend has no `upgrade` field: the offer is shown and checkout is the authority.
  const offer = account?.upgrade;
  // D-7 — on an arranged plan the offer shows only when the server sends one (after a release).
  const showUpgrade = account !== null && offer !== null && (onFree || (arranged && offer !== undefined));
  const upgradeOpen = offer === undefined || offer?.available === true;
  useEffect(() => {
    if (account === null || terms !== undefined) return;
    billingApi
      .plans()
      .then((c) => {
        setTerms(c.terms);
        setPlans(c.plans);
        setComingSoon(c.coming_soon);
      })
      .catch(() => {
        setTerms(null);
        setPlans(null);
      });
  }, [account, terms]);

  if (error !== null) return <ErrorBox>{error}</ErrorBox>;
  if (account === null) return <Loading label="Loading your plan…" />;

  const sub = account.subscription;
  const allowance = account.allowance.subscribed ? account.allowance : null;
  const price = offer?.price_minor ?? null;
  const currency = offer?.currency ?? 'USD';
  const gateway = offer?.billing_gateway ?? 'STRIPE';
  const managedByRazorpay = account.managed_by === 'RAZORPAY';
  const currentPrice = account.display_price ?? sub?.list_price ?? null;
  const commitment = offer?.commitment_months ?? null;
  const upgradeKey = offer?.plan_key ?? STANDARD_PERSONAL_PLAN_KEY;
  // C3 — the plans' facts from the catalog (absent = not shown).
  const upgradePlan = plans?.find((p) => p.key === upgradeKey) ?? null;
  // PLAN-NAMES-1 PN-3 — plan names come from the server only (no typed fallback); none known → no name.
  const upgradeName = upgradePlan?.name?.trim() || null;
  const upgradeFacts = planFacts(upgradePlan);
  const currentPlan = plans?.find((p) => p.key === (planKey ?? FREE_PERSONAL_PLAN_KEY)) ?? null;
  const currentFacts = planFacts(currentPlan);
  const currentName = (sub?.plan_name ?? currentPlan?.name ?? '').trim();
  const freeTerms = allowanceTermsLine({
    monthly: allowance?.limit ?? null,
    daily: allowance?.daily?.limit ?? null,
    storageBytes: account.storage != null && !account.storage.unlimited ? account.storage.limit : null,
    templates: currentFacts.templates,
  });
  const priceText = (minor: number | null, cur: string): string => (minor === null ? '' : `${formatMinor(minor, cur)}/month`);
  // Billing terms — a Standard offer selling two terms shows the Monthly / Annual choice (Monthly first).
  const offerTerms = (offer?.billing_terms ?? []).map((t) => ({ term: t.term, amount_minor: t.price.amount_minor, currency: t.price.currency, commitment_months: t.commitment_months, purchasable: t.purchasable, default: t.default }));
  const twoTerms = offerTerms.length > 1;
  const chosenCode = termChoice ?? initialTerm(offerTerms);
  const chosen = twoTerms ? offerTerms.find((t) => t.term === chosenCode) : undefined;

  return (
    <div className="sg-grid" data-testid="personal-plan-panel">
      {returned === 'success' && waiting ? (
        <div className="sg-note" data-testid="personal-plan-confirming">
          Payment received. Confirming your upgrade with Aramo…
        </div>
      ) : null}
      {returned === 'success' && gaveUp ? (
        <div className="sg-note" data-testid="personal-plan-confirm-slow">
          Your upgrade hasn’t been confirmed yet. This can take a few minutes. <Btn size="sm" onClick={reload}>Check again</Btn>
        </div>
      ) : null}
      {returned === 'canceled' ? <div className="sg-note" data-testid="personal-plan-canceled">Checkout was canceled. You haven’t been charged.</div> : null}
      {actionError !== null ? <ErrorBox>{actionError}</ErrorBox> : null}

      <section className="sg-card" data-testid="personal-plan-current">
        <div className="sg-card__head">Current plan</div>
        <div className="sg-card__body sg-grid" style={{ gap: 10 }}>
          <div>
            {arranged ? (
              <strong data-testid="personal-plan-arranged">{arrangedPlanLabel(sub?.plan_name)}</strong>
            ) : (
              <>
                <strong data-testid="personal-plan-name">{currentName}</strong>
                <span className="sg-muted">{onFree ? ' · $0' : currentPrice != null ? ` · ${formatMinor(currentPrice.amount_minor, currentPrice.currency)}/month` : ''}</span>
              </>
            )}
          </div>
          {(onFree || arranged) && freeTerms !== '' ? (
            <div className="sg-muted" data-testid={arranged ? 'personal-plan-arranged-terms' : 'personal-plan-free-terms'}>
              {freeTerms}
            </div>
          ) : null}
          {arranged ? null : !onFree && sub?.commitment_end != null ? (
            <div className="sg-muted" data-testid="personal-plan-commitment">
              {sub.commitment_months != null ? `${sub.commitment_months}-month commitment, billed monthly · commitment ends` : 'Commitment ends'} {fmtDate(sub.commitment_end)}
            </div>
          ) : !onFree && sub?.term === 'MONTHLY' ? (
            <div className="sg-muted" data-testid="personal-plan-term">
              Monthly · no commitment, cancel anytime
            </div>
          ) : null}
          {allowance !== null && allowance.limit !== null ? (
            <UsageRows used={allowance.used} limit={allowance.limit} periodEnd={allowance.period_end} daily={allowance.daily ?? null} />
          ) : null}
          {!onFree && !arranged && sub?.cancel_at_period_end === true && sub.current_period_end !== null ? (
            <div className="sg-note" data-testid="personal-plan-cancel">
              Cancellation requested; Standard ends on {fmtDate(sub.current_period_end)} and your account then returns to the Free plan.
            </div>
          ) : null}
          {!onFree && !arranged && sub?.billing_managed === true && !managedByRazorpay ? (
            <div>
              <Btn disabled={busy} onClick={() => act(billingApi.portal)} data-testid="personal-plan-manage">
                Manage billing or cancel
              </Btn>
              <p className="sg-help">Update your payment method, download invoices or cancel on the secure billing page.</p>
            </div>
          ) : null}
          {!onFree && !arranged && sub?.billing_managed === true && managedByRazorpay ? (
            <div data-testid="personal-plan-manage-razorpay">
              <strong>Manage subscription</strong>
              <p className="sg-help">Your plan is paid by auto-pay through Razorpay. You can cancel it here; it then ends at the end of the current billing period.</p>
            </div>
          ) : null}
          {!onFree && !arranged && sub?.billing_managed === true && sub.source === 'SELF_SERVICE' ? (
            <CancelSubscription personal busy={busy} onKeep={managedByRazorpay ? undefined : () => act(billingApi.portal)} onChanged={reload} />
          ) : null}
        </div>
      </section>

      {showUpgrade ? (
        <section className="sg-card" data-testid="personal-plan-upgrade">
          <div className="sg-card__head">
            {upgradeName !== null ? `Upgrade to ${upgradeName}` : 'Upgrade'}
            <span className="sg-card__end">
              <strong>{chosen !== undefined ? priceText(chosen.amount_minor, chosen.currency) : priceText(price, currency)}</strong>
            </span>
          </div>
          <div className="sg-card__body sg-grid" style={{ gap: 10 }}>
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {typeof upgradeFacts.monthlyDocuments === 'number' ? <li>{upgradeFacts.monthlyDocuments} documents a month</li> : null}
              {upgradeFacts.monthlyDocuments === 'unlimited' ? <li>Unlimited documents</li> : null}
              {typeof upgradeFacts.storageBytes === 'number' ? <li>{storageLabel(upgradeFacts.storageBytes)} storage</li> : null}
              <li>For individuals and sole proprietors</li>
            </ul>
            {twoTerms ? <TermChoice name="personal-term" terms={offerTerms} value={chosenCode} onChange={setTermChoice} testId="personal-plan-terms-choice" /> : null}
            <div className="sg-muted" data-testid="personal-plan-upgrade-terms">
              {chosen !== undefined
                ? `${termDisclosureText(chosen, offerTerms.find((t) => t.term === 'MONTHLY'))} No partial refunds. You then return to Free.`
                : commitment !== null
                ? `${price !== null ? `${priceText(price, currency)}, ` : ''}${commitment}-month commitment billed monthly. Renews month to month after the commitment. Cancel online in Settings, effective at the end of the commitment; no partial refunds. You then return to Free.`
                : `${price !== null ? `${priceText(price, currency)}, billed` : 'Billed'} monthly. Cancel online in Settings; you then return to Free.`}{' '}
              Plus applicable tax. Your documents stay in this account.
            </div>
            {!upgradeOpen ? (
              <p className="sg-help" data-testid="personal-plan-upgrade-unavailable">
                {unavailableText(offer?.reason)}
              </p>
            ) : terms === undefined ? (
              <Loading label="Loading the terms…" />
            ) : terms === null ? (
              <p className="sg-help" data-testid="personal-plan-upgrade-unavailable">
                {unavailableText(null)}
              </p>
            ) : (
              <>
                <label className="sg-check" data-testid="personal-plan-terms">
                  <Check checked={agreed} onChange={(e) => setAgreed(e.target.checked)} data-testid="personal-plan-terms-agree" /> I agree to the{' '}
                  <a href={terms.url} target="_blank" rel="noreferrer" data-testid="personal-plan-terms-link">
                    Aramo Sign Personal terms
                  </a>{' '}
                  (version {terms.version}).
                </label>
                <Btn
                  variant="primary"
                  disabled={busy || !agreed || (chosen !== undefined && !chosen.purchasable)}
                  onClick={() => act(() => (chosen !== undefined ? billingApi.checkout(upgradeKey, true, undefined, chosen.term) : billingApi.checkout(upgradeKey, true)))}
                  data-testid="personal-plan-upgrade-btn"
                >
                  {busy ? 'Opening checkout…' : `${upgradeName !== null ? `Upgrade to ${upgradeName}` : 'Upgrade'}${chosen !== undefined ? ` (${termLabel(chosen.term)})` : ''}`}
                </Btn>
                <p className={gateway === 'RAZORPAY' ? 'sg-note' : 'sg-help'} data-testid="personal-plan-checkout-page">
                  {checkoutPageText(gateway)}
                </p>
              </>
            )}
            <p className="sg-help" style={{ marginBottom: 0 }}>
              Sending for a team? <a href={BUSINESS_SIGNUP_URL}>Create a Business organization</a>.
            </p>
          </div>
        </section>
      ) : null}

      <ComingSoon items={comingSoon} />
    </div>
  );
}

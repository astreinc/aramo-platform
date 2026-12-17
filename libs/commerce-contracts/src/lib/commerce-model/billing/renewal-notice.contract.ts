import { createHash } from 'node:crypto';

import { billingTermOf, hasExplicitTerms, type PlanVersionContent } from '../plan-version.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of renewal-notice.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

/**
 * Sign Monthly and Annual-Commitment Pricing v1.0 (Q2) — the monthly price an ANNUAL_COMMIT subscription
 * continues at after its commitment: the plan's CURRENT published version's MONTHLY term when that version
 * carries explicit terms, else the subscription's own version's MONTHLY term; null when neither sells one
 * (the subscription then continues at its own price, the legacy rule).
 */
export function postCommitmentMonthlyPrice(pinned: Pick<PlanVersionContent, 'plan' | 'terms'>, current: Pick<PlanVersionContent, 'plan' | 'terms'> | null): number | null {
  const from = current !== null && hasExplicitTerms(current) ? current : hasExplicitTerms(pinned) ? pinned : null;
  return from === null ? null : (billingTermOf(from, 'MONTHLY')?.list_price_minor ?? null);
}

// Aramo Sign Remaining-Work Consolidated Directive v1.0 (LOCKED, 32e5e3e1) Workstream A3 — the Aramo
// renewal notice. For each open self-service subscription that continues automatically after a term
// boundary, one email to the subscribing owner a set number of days before that boundary.
//
// The model in force (ToS v2.0 B5.1, Lead Q4 ruling): a subscription starts with a 12-month
// commitment billed monthly and then continues month to month until cancelled; a cancellation takes
// effect at the end of the current monthly billing period. So the one boundary with something to tell
// the Subscriber is the commitment end (notice kind COMMITMENT_END): the plan continues month to month,
// at the monthly price, cancellable in the billing settings. A later annual-term schedule (A2, gated on
// a Lead ruling) adds a notice kind for each term end; the claim, the evidence table and the sender are
// shared, so only the selection and the wording change.
//
// DARK: nothing runs unless SIGN_RENEWAL_NOTICES_ENABLED=1 (the sign-service worker). The lead time is
// SIGN_RENEWAL_NOTICE_DAYS (default 30). Evidence: subscription."RenewalNoticeDelivery" (migration
// 20261102100000_sign_renewal_notice), one row per (subscription, kind, term end, channel); a claim is
// an INSERT … ON CONFLICT DO NOTHING, so a re-run or a second process never sends twice. A FAILED send
// is retried on a later run (up to RENEWAL_NOTICE_MAX_ATTEMPTS); a PENDING row whose send outcome was
// never recorded stays in doubt and is never resent automatically. No address or body is stored.

export const RENEWAL_NOTICE_KINDS = ['COMMITMENT_END'] as const;

export type RenewalNoticeKind = (typeof RENEWAL_NOTICE_KINDS)[number];

export const RENEWAL_NOTICE_DEFAULT_DAYS = 30;

export const RENEWAL_NOTICE_MAX_DAYS = 90;

export const RENEWAL_NOTICE_MAX_ATTEMPTS = 5;

export const RENEWAL_NOTICE_BATCH = 200;

/** SIGN_RENEWAL_NOTICES_ENABLED=1 turns the job on (off by default). */
export function renewalNoticesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env['SIGN_RENEWAL_NOTICES_ENABLED'] === '1';
}

/** SIGN_RENEWAL_NOTICE_DAYS — whole days before the term end, 1 to 90 (anything else: the default 30). */
export function renewalNoticeLeadDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env['SIGN_RENEWAL_NOTICE_DAYS'];
  if (raw === undefined || raw.trim() === '') return RENEWAL_NOTICE_DEFAULT_DAYS;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= RENEWAL_NOTICE_MAX_DAYS ? n : RENEWAL_NOTICE_DEFAULT_DAYS;
}

// ── Template ──────────────────────────────────────────────────────────────────────────────────────

export const RENEWAL_NOTICE_TEMPLATE = { id: 'sign.renewal_notice.commitment_end', version: '1.0' } as const;

export interface RenewalNoticeContent {
  plan_name: string;
  commitment_months: number | null;
  term_end: Date;
  price_minor: number;
  currency: string;
  personal: boolean;
  billing_settings_url: string;
}

export function longDate(d: Date): string {
  return d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

export function priceText(amount_minor: number, currency: string): string {
  const v = (amount_minor / 100).toFixed(2);
  return currency.toUpperCase() === 'USD' ? `$${v}` : `${v} ${currency.toUpperCase()}`;
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** The commitment-end notice: the date, the month-to-month continuation and price, how and when to cancel. */
export function renewalNoticeParagraphs(c: RenewalNoticeContent): { subject: string; paragraphs: string[]; link: string } {
  const date = longDate(c.term_end);
  const price = priceText(c.price_minor, c.currency);
  const term = c.commitment_months !== null ? `${c.commitment_months}-month commitment` : 'commitment';
  return {
    subject: `Your Aramo Sign commitment ends on ${date}`,
    paragraphs: [
      `The ${term} of your Aramo Sign ${c.plan_name} subscription ends on ${date}.`,
      `After that date your subscription continues month to month at ${price} per month, plus applicable tax, until you cancel. If you do nothing, it continues and you are charged each month.`,
      `You can cancel online in your billing settings during the last month of your commitment; your subscription then ends on ${date}. After that date, a cancellation takes effect at the end of the current monthly billing period.`,
      ...(c.personal ? ['When your subscription ends, your account returns to the Free plan.'] : []),
    ],
    link: c.billing_settings_url,
  };
}

export function renderRenewalNotice(c: RenewalNoticeContent): { subject: string; text: string; html: string } {
  const p = renewalNoticeParagraphs(c);
  const text = [...p.paragraphs, `Billing settings: ${p.link}`, 'Aramo Sign'].join('\n\n');
  const html = [
    ...p.paragraphs.map((x) => `<p>${escapeHtml(x)}</p>`),
    `<p><a href="${escapeHtml(p.link)}">Open your billing settings</a></p>`,
    '<p>Aramo Sign</p>',
  ].join('\n');
  return { subject: p.subject, text, html };
}

/** The SHA-256 of the template's fixed wording (a sample render), recorded with each delivery. */
export function renewalNoticeTemplateSha256(): string {
  const sample = (personal: boolean) =>
    renderRenewalNotice({ plan_name: '{plan}', commitment_months: 12, term_end: new Date(Date.UTC(2000, 0, 1)), price_minor: 0, currency: 'USD', personal, billing_settings_url: '{link}' });
  const body = JSON.stringify([RENEWAL_NOTICE_TEMPLATE, sample(false), sample(true)]);
  return createHash('sha256').update(body).digest('hex');
}

// ── Ports ─────────────────────────────────────────────────────────────────────────────────────────

/** Structurally the @aramo/mailer MailerPort (this lib does not depend on the mailer lib). */
export interface RenewalNoticeMailer {
  send(args: { to: string; subject: string; html: string; text?: string }): Promise<{ message_id: string }>;
}

/** Who receives the notice: the subscribing owner (bound in the product service). */
export interface RenewalNoticeRecipientPort {
  recipientFor(args: { tenant_id: string; activated_by: string | null; tenant_kind: string }): Promise<{ email: string } | null>;
}

// ── Evidence store ────────────────────────────────────────────────────────────────────────────────

export interface RenewalNoticeDue {
  subscription_id: string;
  tenant_id: string;
  product_key: string;
  activated_by: string | null;
  tenant_kind: string;
  plan_name: string;
  commitment_months: number | null;
  term_end: Date;
  price_minor: number | null;
  currency: string | null;
  billing_interval: string | null;
}

export type RenewalNoticeClaim = { kind: 'CLAIMED'; delivery_id: string; attempt: number } | { kind: 'ALREADY_DONE' } | { kind: 'IN_DOUBT' } | { kind: 'EXHAUSTED' };

export interface RenewalNoticeIdentity {
  subscription_id: string;
  tenant_id: string;
  product_key: string;
  notice_kind: RenewalNoticeKind;
  term_end: Date;
  lead_days: number;
  template_sha256: string;
}

// ── The run ───────────────────────────────────────────────────────────────────────────────────────

export interface RenewalNoticeRunCounts {
  due: number;
  sent: number;
  failed: number;
  suppressed: number;
  already_done: number;
  in_doubt: number;
}

/** The billing settings page of the tenant's workspace (where Cancel subscription is). */
export function billingSettingsUrl(base: string, tenant_kind: string): string {
  return `${base.replace(/\/+$/, '')}${tenant_kind === 'PERSONAL' ? '/personal/settings/billing' : '/sign/settings/billing'}`;
}

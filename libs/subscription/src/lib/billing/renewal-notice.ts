import { createHash } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';
import {
  billingTermOf,
  hasExplicitTerms,
  type PlanVersionContent,
  planVersionTerms,
  postCommitmentMonthlyPrice,
  RENEWAL_NOTICE_MAX_ATTEMPTS,
  RENEWAL_NOTICE_BATCH,
  RENEWAL_NOTICE_TEMPLATE,
  renderRenewalNotice,
  renewalNoticeTemplateSha256,
  RenewalNoticeMailer,
  RenewalNoticeRecipientPort,
  RenewalNoticeDue,
  RenewalNoticeClaim,
  RenewalNoticeIdentity,
  RenewalNoticeRunCounts,
  billingSettingsUrl,
} from '@aramo/commerce-contracts';

import { currentPublishedVersion } from '../plan-version.repository.js';
import { PrismaService } from '../prisma/prisma.service.js';

@Injectable()
export class RenewalNoticeRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * COMMITMENT_END notices due: open, provider-billed SELF_SERVICE rows that are not set to cancel,
   * whose commitment ends after `now` and no later than `now + lead_days`. Oldest boundary first.
   */
  async commitmentEndDue(now: Date, lead_days: number, limit = RENEWAL_NOTICE_BATCH): Promise<RenewalNoticeDue[]> {
    const horizon = new Date(now.getTime() + lead_days * 86_400_000);
    const rows = await this.prisma.tenantSubscription.findMany({
      where: {
        ended_at: null,
        source: 'SELF_SERVICE',
        // M-A12 — the store sends its own renewal notices for a store-billed subscription.
        billing_provider: 'STRIPE',
        billing_subscription_ref: { not: null },
        cancel_at_period_end: false,
        status: { in: ['ACTIVE', 'TRIALING', 'PAST_DUE'] },
        commitment_end: { gt: now, lte: horizon },
      },
      include: { plan: { select: { name: true, tenant_kind: true } }, plan_version: { select: { id: true, content: true, content_checksum: true } } },
      orderBy: [{ commitment_end: 'asc' }, { id: 'asc' }],
      take: limit,
    });
    const out: RenewalNoticeDue[] = [];
    for (const r of rows) {
      const content = planVersionTerms(r.plan_version);
      const terms = content.plan;
      // Billing terms — an ANNUAL_COMMIT row: its term's commitment, and after it the plan's MONTHLY price (Q2).
      // A legacy row (no term): its version's commitment and list price, exactly as before.
      let commitment_months = terms.commitment_months;
      let price_minor = terms.list_price_minor;
      if (r.term === 'ANNUAL_COMMIT') {
        commitment_months = billingTermOf(content, 'ANNUAL_COMMIT')?.commitment_months ?? null;
        const current = await currentPublishedVersion(this.prisma, r.plan_id);
        price_minor = postCommitmentMonthlyPrice(content, current === null ? null : planVersionTerms(current)) ?? billingTermOf(content, 'ANNUAL_COMMIT')?.list_price_minor ?? null;
      }
      out.push({
        subscription_id: r.id,
        tenant_id: r.tenant_id,
        product_key: r.product_key,
        activated_by: r.activated_by,
        tenant_kind: terms.tenant_kind ?? r.plan.tenant_kind ?? 'BUSINESS',
        plan_name: terms.name || r.plan.name,
        commitment_months,
        term_end: r.commitment_end as Date,
        price_minor,
        currency: terms.currency,
        billing_interval: terms.billing_interval,
      });
    }
    return out;
  }

  /**
   * Claim one notice for sending:
   *   - no row          → a PENDING row is inserted (CLAIMED, attempt 1);
   *   - FAILED          → reset to PENDING (CLAIMED, attempt n+1) while attempts remain, else EXHAUSTED;
   *   - SENT/SUPPRESSED → ALREADY_DONE (never re-sent);
   *   - PENDING         → IN_DOUBT (an earlier run stopped before recording the outcome).
   */
  async claim(n: RenewalNoticeIdentity, now: Date): Promise<RenewalNoticeClaim> {
    const id = uuidv7();
    const inserted = await this.prisma.$queryRaw<{ id: string }[]>`
      INSERT INTO "subscription"."RenewalNoticeDelivery"
        ("id", "subscription_id", "tenant_id", "product_key", "notice_kind", "term_end", "lead_days", "channel",
         "template_id", "template_version", "template_sha256", "status", "attempt_count", "created_at", "updated_at")
      VALUES (${id}::uuid, ${n.subscription_id}::uuid, ${n.tenant_id}::uuid, ${n.product_key}, ${n.notice_kind}, ${n.term_end}, ${n.lead_days}, 'EMAIL',
              ${RENEWAL_NOTICE_TEMPLATE.id}, ${RENEWAL_NOTICE_TEMPLATE.version}, ${n.template_sha256}, 'PENDING', 1, ${now}, ${now})
      ON CONFLICT ("subscription_id", "notice_kind", "term_end", "channel") DO NOTHING
      RETURNING "id"`;
    if (inserted.length === 1) return { kind: 'CLAIMED', delivery_id: inserted[0]!.id, attempt: 1 };

    const existing = await this.prisma.renewalNoticeDelivery.findUnique({
      where: { subscription_id_notice_kind_term_end_channel: { subscription_id: n.subscription_id, notice_kind: n.notice_kind, term_end: n.term_end, channel: 'EMAIL' } },
      select: { id: true, status: true, attempt_count: true },
    });
    if (existing === null) return { kind: 'IN_DOUBT' };
    if (existing.status === 'SENT' || existing.status === 'SUPPRESSED') return { kind: 'ALREADY_DONE' };
    if (existing.status === 'PENDING') return { kind: 'IN_DOUBT' };
    if (existing.attempt_count >= RENEWAL_NOTICE_MAX_ATTEMPTS) return { kind: 'EXHAUSTED' };
    // FAILED: a conditional reset, so a concurrent run that got there first wins and this one backs off.
    const reset = await this.prisma.renewalNoticeDelivery.updateMany({
      where: { id: existing.id, status: 'FAILED', attempt_count: existing.attempt_count },
      data: { status: 'PENDING', attempt_count: existing.attempt_count + 1, error_code: null, lead_days: n.lead_days, template_version: RENEWAL_NOTICE_TEMPLATE.version, template_sha256: n.template_sha256, updated_at: now },
    });
    if (reset.count !== 1) return { kind: 'IN_DOUBT' };
    return { kind: 'CLAIMED', delivery_id: existing.id, attempt: existing.attempt_count + 1 };
  }

  async markSent(delivery_id: string, provider: string, provider_message_id: string, now: Date): Promise<void> {
    await this.prisma.renewalNoticeDelivery.update({ where: { id: delivery_id }, data: { status: 'SENT', provider, provider_message_id, sent_at: now, error_code: null, updated_at: now } });
  }

  async markFailed(delivery_id: string, provider: string, error_code: string, now: Date): Promise<void> {
    await this.prisma.renewalNoticeDelivery.update({ where: { id: delivery_id }, data: { status: 'FAILED', provider, error_code, updated_at: now } });
  }

  async markSuppressed(delivery_id: string, error_code: string, now: Date): Promise<void> {
    await this.prisma.renewalNoticeDelivery.update({ where: { id: delivery_id }, data: { status: 'SUPPRESSED', error_code, updated_at: now } });
  }
}

/** The repository surface the run needs (RenewalNoticeRepository; a fake in unit specs). */
export type RenewalNoticeStore = Pick<RenewalNoticeRepository, 'commitmentEndDue' | 'claim' | 'markSent' | 'markFailed' | 'markSuppressed'>;

export interface RenewalNoticeDeps {
  store: RenewalNoticeStore;
  recipients: RenewalNoticeRecipientPort;
  mailer: RenewalNoticeMailer;
  // ses | stub | outbox — recorded with each delivery.
  provider: string;
  // The Sign web origin (for example https://sign.aramo.ai); the billing settings path is per tenant kind.
  settings_base_url: string;
  lead_days: number;
  now?: () => Date;
}

const EMAIL_PATTERN = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;

/** A short, non-personal error code from a send failure (never the message text). */
function errorCode(err: unknown): string {
  const e = err as { name?: unknown; Code?: unknown; code?: unknown } | null;
  const raw = typeof e?.name === 'string' && e.name !== 'Error' ? e.name : typeof e?.Code === 'string' ? e.Code : typeof e?.code === 'string' ? e.code : 'send_failed';
  return raw.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64) || 'send_failed';
}

export class RenewalNoticeService {
  private readonly now: () => Date;
  private readonly sha: string;

  constructor(private readonly deps: RenewalNoticeDeps) {
    this.now = deps.now ?? (() => new Date());
    this.sha = renewalNoticeTemplateSha256();
  }

  /** One pass over the due COMMITMENT_END notices. */
  async run(): Promise<RenewalNoticeRunCounts> {
    const at = this.now();
    const counts: RenewalNoticeRunCounts = { due: 0, sent: 0, failed: 0, suppressed: 0, already_done: 0, in_doubt: 0 };
    const due = await this.deps.store.commitmentEndDue(at, this.deps.lead_days);
    for (const c of due) {
      counts.due++;
      const claim = await this.deps.store.claim(
        { subscription_id: c.subscription_id, tenant_id: c.tenant_id, product_key: c.product_key, notice_kind: 'COMMITMENT_END', term_end: c.term_end, lead_days: this.deps.lead_days, template_sha256: this.sha },
        this.now(),
      );
      if (claim.kind === 'ALREADY_DONE' || claim.kind === 'EXHAUSTED') {
        counts.already_done++;
        continue;
      }
      if (claim.kind === 'IN_DOUBT') {
        counts.in_doubt++;
        continue;
      }
      // Only a monthly plan with a list price has approved wording (month to month at a monthly price).
      if (c.price_minor === null || c.currency === null || (c.billing_interval ?? 'MONTH').toUpperCase() !== 'MONTH') {
        await this.deps.store.markSuppressed(claim.delivery_id, 'not_monthly_priced', this.now());
        counts.suppressed++;
        continue;
      }
      let to: string | null = null;
      try {
        to = (await this.deps.recipients.recipientFor({ tenant_id: c.tenant_id, activated_by: c.activated_by, tenant_kind: c.tenant_kind }))?.email ?? null;
      } catch (err) {
        // A lookup failure is not a missing recipient: retried on a later run.
        await this.deps.store.markFailed(claim.delivery_id, this.deps.provider, `recipient_${errorCode(err)}`.slice(0, 64), this.now());
        counts.failed++;
        continue;
      }
      if (to === null || !EMAIL_PATTERN.test(to)) {
        await this.deps.store.markSuppressed(claim.delivery_id, to === null ? 'no_recipient' : 'invalid_address', this.now());
        counts.suppressed++;
        continue;
      }
      const rendered = renderRenewalNotice({
        plan_name: c.plan_name,
        commitment_months: c.commitment_months,
        term_end: c.term_end,
        price_minor: c.price_minor,
        currency: c.currency,
        personal: c.tenant_kind === 'PERSONAL',
        billing_settings_url: billingSettingsUrl(this.deps.settings_base_url, c.tenant_kind),
      });
      let message_id: unknown;
      try {
        message_id = (await this.deps.mailer.send({ to, subject: rendered.subject, html: rendered.html, text: rendered.text }))?.message_id;
      } catch (err) {
        // The provider refused it: nothing was sent, so a later run may retry it.
        await this.deps.store.markFailed(claim.delivery_id, this.deps.provider, errorCode(err), this.now());
        counts.failed++;
        continue;
      }
      if (typeof message_id !== 'string' || message_id.length === 0) {
        // Accepted without an id: it may have gone. Left PENDING (in doubt), never retried automatically.
        counts.in_doubt++;
        continue;
      }
      await this.deps.store.markSent(claim.delivery_id, this.deps.provider, message_id, this.now());
      counts.sent++;
    }
    return counts;
  }
}

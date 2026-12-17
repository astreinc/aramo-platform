import { Injectable } from '@nestjs/common';
import {
  BILLING_COMMAND_UNCONFIRMED_STATES,
  isAdjustmentCommandKind,
  REFUND_AUDIT_EVENTS,
  RefundReportRow,
  RefundReportQuery,
  RefundReportQueryError,
  accountingPeriodOf,
  refundReportState,
} from '@aramo/commerce-contracts';

import { PrismaService } from '../prisma/prisma.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function encodeCursor(at: Date, id: string, filter: string): string {
  return Buffer.from(JSON.stringify({ c: at.toISOString(), i: id, f: filter }), 'utf8').toString('base64url');
}
function decodeCursor(cursor: string, filter: string): { at: Date; id: string } {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { c?: unknown; i?: unknown; f?: unknown };
    const at = typeof v.c === 'string' ? new Date(v.c) : null;
    if (at === null || Number.isNaN(at.getTime()) || typeof v.i !== 'string' || !UUID.test(v.i) || v.f !== filter) throw new Error('bad');
    return { at, id: v.i };
  } catch {
    throw new RefundReportQueryError('invalid cursor');
  }
}

@Injectable()
export class CommercialRefundReportService {
  constructor(private readonly prisma: PrismaService) {}

  async list(q: RefundReportQuery): Promise<{ refunds: RefundReportRow[]; next_cursor: string | null }> {
    const limit = Math.min(Math.max(q.limit ?? 50, 1), 200);
    const filter = JSON.stringify([q.tenant_id ?? null, q.product_key ?? null]);
    const after = q.cursor === undefined ? null : decodeCursor(q.cursor, filter);
    const reqs = await this.prisma.commercialChangeRequest.findMany({
      where: {
        action_type: 'REFUND',
        ...(q.tenant_id !== undefined ? { tenant_id: q.tenant_id } : {}),
        ...(q.product_key !== undefined ? { product_key: q.product_key } : {}),
        ...(after !== null ? { OR: [{ created_at: { lt: after.at } }, { created_at: after.at, id: { lt: after.id } }] } : {}),
      },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    const page = reqs.slice(0, limit);
    const ids = page.map((r) => r.id);
    const [cmds, adjs, resolutions] = await Promise.all([
      this.prisma.billingProviderCommand.findMany({ where: { change_request_id: { in: ids } }, orderBy: [{ created_at: 'asc' }, { id: 'asc' }] }),
      this.prisma.commercialBillingAdjustment.findMany({ where: { change_request_id: { in: ids } } }),
      this.prisma.commercialAuditEvent.findMany({ where: { change_request_id: { in: ids }, event_type: REFUND_AUDIT_EVENTS.RESOLVED_NOT_EXECUTED }, select: { change_request_id: true } }),
    ]);
    const resolved = new Set(resolutions.map((r) => r.change_request_id));
    const refunds: RefundReportRow[] = page.map((r) => {
      const p = (r.payload ?? {}) as Record<string, unknown>;
      const mine = cmds.filter((c) => c.change_request_id === r.id && isAdjustmentCommandKind(c.command_kind));
      const adj = adjs.find((a) => a.change_request_id === r.id) ?? null;
      const s = refundReportState(r.state, mine, resolved.has(r.id));
      const confirmedCmd = adj === null ? null : (mine.find((c) => c.id === adj.command_id) ?? null);
      const effective_at = s.refund_state === 'confirmed' ? (confirmedCmd?.confirmed_at ?? adj?.applied_at ?? null) : null;
      return {
        change_request_id: r.id,
        tenant_id: r.tenant_id as string,
        product_key: r.product_key as string,
        request_state: r.state,
        refund_state: s.refund_state,
        reconciliation_status: s.reconciliation_status,
        category: typeof p['category'] === 'string' ? (p['category'] as string) : null,
        provider_invoice_ref: typeof p['provider_invoice_ref'] === 'string' ? (p['provider_invoice_ref'] as string) : null,
        provider_payment_ref: typeof p['provider_payment_ref'] === 'string' ? (p['provider_payment_ref'] as string) : null,
        provider_refund_ref: adj?.provider_object_ref ?? mine.find((c) => c.provider_object_ref !== null)?.provider_object_ref ?? null,
        currency: typeof p['currency'] === 'string' ? (p['currency'] as string) : null,
        amount_minor: typeof p['amount_minor'] === 'number' ? (p['amount_minor'] as number) : null,
        effective_at,
        accounting_period: accountingPeriodOf(effective_at),
        requested_by: r.requested_by,
        created_at: r.created_at,
        applied_at: r.applied_at ?? null,
      };
    });
    const last = page[page.length - 1];
    return { refunds, next_cursor: reqs.length > limit && last !== undefined ? encodeCursor(last.created_at, last.id, filter) : null };
  }
}

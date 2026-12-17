import { Injectable } from '@nestjs/common';
import {
  type ProviderPaymentPicture,
  type BillingStatusAvailability,
  type BillingStatusInvoice,
  type RefundRemainderRefusal,
  refundableRemainder,
  RefundRemainderRefusedError,
  REFUNDABLE_PAYMENTS_INVOICE_LIMIT,
  RefundablePayment,
  RefundablePayments,
  refundablePaymentRow,
} from '@aramo/commerce-contracts';

import { PrismaService } from '../prisma/prisma.service.js';
import { BillingStatusReadService } from '../billing/billing-status-read.service.js';

import { RefundRemainderGate, refundReservations } from './refund-remainder.gate.js';

@Injectable()
export class RefundablePaymentsService {
  constructor(
    private readonly status: BillingStatusReadService,
    private readonly gate: RefundRemainderGate,
    private readonly prisma: PrismaService,
  ) {}

  async list(
    tenant_id: string,
    product_key: unknown,
    opts: { now?: Date } = {},
  ): Promise<RefundablePayments> {
    const s = await this.status.tenantBillingStatus(tenant_id, product_key, {
      invoice_limit: REFUNDABLE_PAYMENTS_INVOICE_LIMIT,
      ...(opts.now ? { now: opts.now } : {}),
    });
    const base: RefundablePayments = {
      tenant_id,
      product_key: s.product_key,
      availability: s.availability,
      mode: s.mode,
      subscription_id: s.subscription?.id ?? null,
      payments: [],
      detail: s.detail,
      read_at: s.read_at,
    };
    if (s.availability !== 'AVAILABLE' || s.subscription === null) return base;
    if (!s.subscription.open) {
      return {
        ...base,
        availability: 'NO_OPEN_SUBSCRIPTION',
        detail:
          'a refund binds the open self-service subscription; this subscription has ended (refund it in the Stripe Dashboard under the refund policy §7.6)',
      };
    }
    const account_ref = s.subscription.account_ref;
    const paid = s.invoices.filter((i) => i.provider_status === 'paid' && i.amount_paid_minor > 0);
    const payments: RefundablePayment[] = [];
    for (const inv of paid) {
      let picture: ProviderPaymentPicture;
      try {
        picture = await this.gate.readPicture(inv.invoice_ref);
      } catch (e) {
        if (e instanceof RefundRemainderRefusedError) {
          payments.push(refundablePaymentRow(inv, account_ref, { refusal: e.refusal }));
          continue;
        }
        throw e;
      }
      const outstanding =
        picture.payment_ref === null
          ? []
          : await refundReservations(this.prisma, {
              provider_payment_ref: picture.payment_ref,
              provider_invoice_ref: inv.invoice_ref,
            });
      payments.push(refundablePaymentRow(inv, account_ref, { picture, outstanding }));
    }
    return { ...base, payments };
  }
}

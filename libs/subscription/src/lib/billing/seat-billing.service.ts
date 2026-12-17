import { Inject, Injectable, Optional } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';
import {
  type BillableProductKey,
  openBaseSubscription,
  type PlanPriceUnit,
  planVersionTerms,
  priceUnitOf,
  BILLING_PROVIDER_SEAT_PORT,
  type BillingProviderSeatPort,
  BillingProviderUnavailableError,
  isWebBillingProvider,
  MAX_SEATS,
  validSeatCount,
  SeatChangeRefusedError,
  SeatState,
  SeatChangeResult,
  SeatRow,
  effectivePurchasedSeats,
} from '@aramo/commerce-contracts';

import { PrismaService } from '../prisma/prisma.service.js';

import { BILLING_GATEWAY_REGISTRY, type BillingGatewayRegistry } from './gateway-registry.js';
import { takeBillingLock } from './governed-subscription.js';


// India Billing Regions + Razorpay (directive v1.0 ruling Q7) — a Razorpay-billed (web) row changes its
// seats too, through its own gateway's seat port (the subscription's billing_provider); a store or
// contract row never does.
function changeable(row: SeatRow): boolean {
  return row.source === 'SELF_SERVICE' && isWebBillingProvider(row.billing_provider) && row.billing_subscription_ref !== null && row.seat_quantity !== null;
}

@Injectable()
export class SeatBillingService {
  constructor(
    private readonly prisma: PrismaService,
    // Bound by SubscriptionModule (the Stripe adapter). Unbound: no seat change is possible.
    @Optional() @Inject(BILLING_PROVIDER_SEAT_PORT) private readonly provider?: BillingProviderSeatPort,
    // India Billing §4.3 — the web gateways by key (Razorpay). Unbound: only the bound (Stripe) seat port.
    @Optional() @Inject(BILLING_GATEWAY_REGISTRY) private readonly gateways?: BillingGatewayRegistry,
  ) {}

  /** The seat port of the row's web gateway: the bound port for STRIPE (unchanged), else the registry's. */
  private seatPortFor(billing_provider: string | null): BillingProviderSeatPort | undefined {
    if (billing_provider === 'STRIPE' && this.provider !== undefined) return this.provider;
    if (!isWebBillingProvider(billing_provider) || this.gateways === undefined) return undefined;
    return this.gateways.seats(billing_provider) ?? undefined;
  }

  /** The tenant's seat state (null: no open subscription of the product). */
  async seatState(tenant_id: string, product_key: BillableProductKey, at: Date = new Date()): Promise<SeatState | null> {
    const row = await this.prisma.tenantSubscription.findFirst({ where: openBaseSubscription(tenant_id, product_key), include: { plan_version: true } });
    if (row === null) return null;
    const price_unit = priceUnitOf(planVersionTerms(row.plan_version));
    if (price_unit !== 'SEAT') return { price_unit, purchased: null, pending_purchased: null, changeable: false };
    const purchased = effectivePurchasedSeats(row, at);
    const pending = purchased !== null && row.seat_pending_quantity !== null && purchased !== row.seat_pending_quantity ? row.seat_pending_quantity : null;
    return { price_unit, purchased, pending_purchased: pending, changeable: changeable(row) };
  }

  /** The seat limit (S-3): the purchased seats, or null when the tenant has no limit. */
  async seatLimit(tenant_id: string, product_key: BillableProductKey, at: Date = new Date()): Promise<number | null> {
    return (await this.seatState(tenant_id, product_key, at))?.purchased ?? null;
  }

  /** O-2 / O-3 — change the purchased seats (the caller is the owner or an admin, and `used` is the S-4 count). */
  async changeSeats(input: { tenant_id: string; product_key: BillableProductKey; seats: number; used: number; at?: Date }): Promise<SeatChangeResult> {
    const at = input.at ?? new Date();
    if (!validSeatCount(input.seats)) throw new SeatChangeRefusedError('seats_not_applicable', { max: MAX_SEATS });
    const row = await this.prisma.tenantSubscription.findFirst({ where: openBaseSubscription(input.tenant_id, input.product_key), include: { plan_version: true } });
    if (row === null || priceUnitOf(planVersionTerms(row.plan_version)) !== 'SEAT' || !changeable(row)) throw new SeatChangeRefusedError('seats_not_applicable');
    const port = this.seatPortFor(row.billing_provider);
    if (port === undefined || !port.isConfigured()) throw new BillingProviderUnavailableError('seat changes need the billing provider');
    if (input.seats < input.used) throw new SeatChangeRefusedError('seats_below_usage', { used: input.used });
    // A decrease whose period already ended has taken effect: compare against what is in force now.
    const paid = effectivePurchasedSeats(row, at) as number;
    const pending = paid === row.seat_quantity ? row.seat_pending_quantity : null;
    if ((pending ?? paid) === input.seats) throw new SeatChangeRefusedError('seats_unchanged');
    const ref = row.billing_subscription_ref as string;
    const key = (step: string): string => `aramo-seats-${row.id}-${step}-${uuidv7()}`;
    let next: { seat_quantity: number; seat_pending_quantity: number | null };
    let effective: 'NOW' | 'PERIOD_END';
    if (input.seats >= paid) {
      // Cancel a scheduled decrease first (the paid quantity, no proration), then prorate only above it.
      if (pending !== null) await port.updateSubscriptionQuantity(ref, paid, 'none', key('restore'));
      if (input.seats > paid) await port.updateSubscriptionQuantity(ref, input.seats, 'create_prorations', key('increase'));
      next = { seat_quantity: input.seats, seat_pending_quantity: null };
      effective = 'NOW';
    } else {
      await port.updateSubscriptionQuantity(ref, input.seats, 'none', key('decrease'));
      next = { seat_quantity: paid, seat_pending_quantity: input.seats };
      effective = 'PERIOD_END';
    }
    await this.prisma.$transaction(async (tx) => {
      await takeBillingLock(tx, input.tenant_id);
      await tx.tenantSubscription.update({ where: { id: row.id }, data: next });
    });
    return { purchased: next.seat_quantity, used: input.used, pending_purchased: next.seat_pending_quantity, effective };
  }
}

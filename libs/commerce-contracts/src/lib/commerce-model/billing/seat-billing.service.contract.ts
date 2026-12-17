import { type PlanPriceUnit } from '../../subscription/subscription-views.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of seat-billing.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

// Aramo Sign Business Per-Seat Pricing, Implementation Directive v1.0 (LOCKED) §3.2-§3.3 with Amendment A1.
//
//   seat limit   applies only while the tenant's open BASE subscription of the product is pinned to a
//                version priced per seat (price_unit SEAT) and carries a purchased quantity; the limit is
//                that quantity. Every other tenant (per-account versions, governed subscriptions without
//                a quantity) has no limit. The SEAT COUNT (S-4) lives in identity; the apps compose the two.
//   seat change  owner / admin (the caller checks O-3). Only a Stripe-billed SELF_SERVICE subscription on a
//                per-seat version (store and contract subscriptions are refused, §3.3.3 / §3.3.5).
//                  increase  the provider item quantity is raised with proration (O-2, the provider default)
//                            and the purchased seats change now.
//                  decrease  refused below the seats in use. The provider item quantity is lowered WITHOUT
//                            proration (no refund, O-2), so the next period is billed at the new quantity;
//                            Aramo keeps the paid seats as the limit until the period ends
//                            (seat_pending_quantity, applied when the provider period rolls over, and by
//                            every read once the stored period end has passed).
//                A change while a decrease is scheduled first restores the paid quantity (no proration),
//                so an increase is prorated only above the seats already paid for.
//   The provider calls run outside any DB transaction; the row is written under the billing lock after.

export type SeatChangeRefusal = 'seats_not_applicable' | 'seats_below_usage' | 'seats_unchanged';

export class SeatChangeRefusedError extends Error {
  constructor(
    readonly reason: SeatChangeRefusal,
    readonly details: Record<string, unknown> = {},
  ) {
    super(reason);
    this.name = 'SeatChangeRefusedError';
  }
}

export interface SeatState {
  /** The pinned version's price unit. */
  price_unit: PlanPriceUnit;
  /** The seats the limit applies now (null: no limit). */
  purchased: number | null;
  /** A decrease scheduled for the end of the current period, or null. */
  pending_purchased: number | null;
  /** True when the seat count may be changed online (Stripe-billed SELF_SERVICE per-seat subscription). */
  changeable: boolean;
}

export interface SeatChangeResult {
  purchased: number;
  used: number;
  pending_purchased: number | null;
  effective: 'NOW' | 'PERIOD_END';
}

export type SeatRow = {
  source: string;
  billing_provider: string | null;
  billing_subscription_ref: string | null;
  current_period_end: Date | null;
  seat_quantity: number | null;
  seat_pending_quantity: number | null;
};

/** The seats the limit applies at `at`: a scheduled decrease applies once the stored period end has passed. */
export function effectivePurchasedSeats(row: Pick<SeatRow, 'current_period_end' | 'seat_quantity' | 'seat_pending_quantity'>, at: Date): number | null {
  if (row.seat_quantity === null) return null;
  if (row.seat_pending_quantity !== null && row.current_period_end !== null && at.getTime() >= row.current_period_end.getTime()) return row.seat_pending_quantity;
  return row.seat_quantity;
}

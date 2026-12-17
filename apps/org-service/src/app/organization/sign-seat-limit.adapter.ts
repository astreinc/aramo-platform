// Sign Business per-seat pricing (directive v1.0 §3.2.3) — the seat limit of the tenant-user invite,
// role grant and re-enable. Phase 3 (LOCKED) M-5 — moved unchanged from ats-service to org-service.
import { Injectable, Inject } from '@nestjs/common';
import { countSignSeatsTx, type SeatLimitCheck, type SeatLimitPort, type SeatLimitTx } from '@aramo/identity';
import { SIGN_PRODUCT_KEY, COMMERCE_SEAT_LIMITS, type CommerceSeatLimits } from '@aramo/commerce-contracts';

// Aramo Sign Business Per-Seat Pricing, Implementation Directive v1.0 (LOCKED) §3.2.3 — the apps/ats-service
// SeatLimitPort: the limit is the tenant's purchased seats on a per-seat Sign version (libs/subscription),
// the count is the S-4 seat count read inside the caller's identity transaction (under its tenant-row lock).
// libs/identity and libs/subscription stay unlinked: the composition happens here, in the app.
@Injectable()
export class SignSeatLimitAdapter implements SeatLimitPort {
  constructor(@Inject(COMMERCE_SEAT_LIMITS) private readonly seats: CommerceSeatLimits) {}

  async check(tenant_id: string, tx: SeatLimitTx): Promise<SeatLimitCheck> {
    const purchased = await this.seats.seatLimit(tenant_id, SIGN_PRODUCT_KEY);
    if (purchased === null) return { limited: false };
    return { limited: true, used: await countSignSeatsTx(tx, tenant_id), purchased };
  }
}

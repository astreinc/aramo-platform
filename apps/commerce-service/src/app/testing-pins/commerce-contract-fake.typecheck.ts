// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-14 (S7) — compile-time pin: every facade of the ONE shared commerce contract fake
// (@aramo/common InMemoryCommerceService, structural because libs/common takes no commerce edge) satisfies the real
// port in @aramo/commerce-contracts. A drift on either side fails the commerce-service typecheck (backend specs are
// not typechecked, so the pin lives in compiled code, as ccp-ports.typecheck.ts). Types only; nothing here runs.
import type { InMemoryCommerceService } from '@aramo/common';
import type {
  CommerceAccounts,
  CommerceAllowances,
  CommerceBillingRegions,
  CommerceCapacity,
  CommerceFreePersonal,
  CommerceLegalAcceptances,
  CommerceLegalNotices,
  CommerceSeatLimits,
  CommerceTemplatePlans,
  CommerceUsage,
} from '@aramo/commerce-contracts';

type Satisfies<Impl extends Port, Port> = [Impl, Port];

export type CommerceContractFakePins = [
  Satisfies<InMemoryCommerceService['accounts'], CommerceAccounts>,
  Satisfies<InMemoryCommerceService['templatePlans'], CommerceTemplatePlans>,
  Satisfies<InMemoryCommerceService['freePersonal'], CommerceFreePersonal>,
  Satisfies<InMemoryCommerceService['allowances'], CommerceAllowances>,
  Satisfies<InMemoryCommerceService['capacity'], CommerceCapacity>,
  Satisfies<InMemoryCommerceService['seatLimits'], CommerceSeatLimits>,
  Satisfies<InMemoryCommerceService['legalAcceptances'], CommerceLegalAcceptances>,
  Satisfies<InMemoryCommerceService['legalNotices'], CommerceLegalNotices>,
  Satisfies<InMemoryCommerceService['billingRegions'], CommerceBillingRegions>,
  Satisfies<InMemoryCommerceService['usage'], CommerceUsage>,
];

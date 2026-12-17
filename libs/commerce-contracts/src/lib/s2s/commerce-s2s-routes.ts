import { COMMERCE_CAPABILITY_TENANTS_PATH, COMMERCE_GRANTS_PATH, COMMERCE_TENANT_CAPABILITIES_PATH } from '../plan-access/plan-access-contract.js';
import {
  COMMERCE_ACCOUNTS_PATH,
  COMMERCE_BILLING_EVENTS_PATH,
  COMMERCE_ALLOWANCE_CONSUME_PATH,
  COMMERCE_ALLOWANCE_RELEASE_PATH,
  COMMERCE_ALLOWANCE_RESERVE_PATH,
  COMMERCE_ALLOWANCE_STALE_PATH,
  COMMERCE_ALLOWANCE_STATUS_PATH,
  COMMERCE_BILLING_REGIONS_PATH,
  COMMERCE_CAPACITY_RELEASE_PATH,
  COMMERCE_CAPACITY_RESERVE_PATH,
  COMMERCE_FREE_PERSONAL_PATH,
  COMMERCE_LEGAL_ACCEPTANCES_PATH,
  COMMERCE_LEGAL_ACCEPTED_PATH,
  COMMERCE_LEGAL_IN_APP_PATH,
  COMMERCE_LEGAL_NOTICE_EVENT_PATH,
  COMMERCE_LEGAL_NOTICES_ACKNOWLEDGED_PATH,
  COMMERCE_SEAT_LIMIT_PATH,
  COMMERCE_TEMPLATE_PLAN_PATH,
} from '../subscription/subscription-contract.js';
import { COMMERCE_CCP_PATHS } from '../console/ccp-contract.js';
import { COMMERCE_USAGE_EVENTS_PATH, COMMERCE_USAGE_SUMMARY_PATH } from '../usage/usage-contract.js';

import type { CommerceS2sCaller } from './commerce-s2s.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-2 / §3 — the callers each /internal/commerce/ route accepts,
// looked up by the exact path. A route that is not listed refuses every caller (403).
//
// The contracts of §3 land with their slices (plan access S2, subscription reads S3, flows and console S4,
// usage ingest S5), each adding its paths and callers here.
export const COMMERCE_S2S_ROUTE_CALLERS: Readonly<Record<string, readonly CommerceS2sCaller[]>> = {
  // S2 — plan access (R-3): every product service reads a tenant's capabilities.
  [COMMERCE_TENANT_CAPABILITIES_PATH]: ['ats', 'sign', 'org', 'documents', 'platform'],
  // S2 — the paged list read (recon D-14): Talent Intelligence sync and backfill (ats, its API and worker).
  [COMMERCE_CAPABILITY_TENANTS_PATH]: ['ats'],
  // S2 — R-11: org signup and platform provisioning grants.
  [COMMERCE_GRANTS_PATH]: ['org', 'platform'],
  // S3 — the account read behind the 7 Sign plan gates; platform-admin's Sign tenant console.
  [COMMERCE_ACCOUNTS_PATH]: ['sign', 'platform'],
  [COMMERCE_BILLING_EVENTS_PATH]: ['platform'],
  [COMMERCE_TEMPLATE_PLAN_PATH]: ['sign'],
  // S3 — Personal send opens the Free Personal subscription when none is open.
  [COMMERCE_FREE_PERSONAL_PATH]: ['sign'],
  // S3 / R-9 — allowance status (sign; ats: the ATS allowance fallback) and the reservation lifecycle (sign).
  [COMMERCE_ALLOWANCE_STATUS_PATH]: ['sign', 'ats'],
  [COMMERCE_ALLOWANCE_RESERVE_PATH]: ['sign'],
  [COMMERCE_ALLOWANCE_CONSUME_PATH]: ['sign'],
  [COMMERCE_ALLOWANCE_RELEASE_PATH]: ['sign'],
  [COMMERCE_ALLOWANCE_STALE_PATH]: ['sign'],
  // S3 / R-9 — storage capacity on upload.
  [COMMERCE_CAPACITY_RESERVE_PATH]: ['sign'],
  [COMMERCE_CAPACITY_RELEASE_PATH]: ['sign'],
  // S3 / R-10 — the purchased seat limit (org reads it before taking the tenant-row lock).
  [COMMERCE_SEAT_LIMIT_PATH]: ['org'],
  // S3 / D-4 — legal acceptance (org: signup; sign: §3 lists it for checkout) and the in-app records (sign).
  [COMMERCE_LEGAL_ACCEPTANCES_PATH]: ['org', 'sign'],
  [COMMERCE_LEGAL_ACCEPTED_PATH]: ['sign'],
  [COMMERCE_LEGAL_IN_APP_PATH]: ['sign'],
  [COMMERCE_LEGAL_NOTICE_EVENT_PATH]: ['sign'],
  [COMMERCE_LEGAL_NOTICES_ACKNOWLEDGED_PATH]: ['sign'],
  // S3 — the business signup's billing-region read (country → region).
  [COMMERCE_BILLING_REGIONS_PATH]: ['org'],
  // S4c / R-7 (PO ruling RQ-2) — the platform console contracts: one route per CCP controller family, platform-admin only.
  ...Object.fromEntries(COMMERCE_CCP_PATHS.map((p) => [p, ['platform'] as const])),
  // S5 / R-8 — the usage ingest from the product outboxes (ats: the 13 ATS metering sites; sign: the metered-usage
  // ledger, F-3) and the tenant-reset usage summary (F-2, ats only).
  [COMMERCE_USAGE_EVENTS_PATH]: ['ats', 'sign'],
  [COMMERCE_USAGE_SUMMARY_PATH]: ['ats'],
};

/** The callers a path accepts (empty: the path is not a commerce internal route, refuse all). */
export function commerceS2sRouteCallers(path: string): readonly CommerceS2sCaller[] {
  return Object.prototype.hasOwnProperty.call(COMMERCE_S2S_ROUTE_CALLERS, path) ? (COMMERCE_S2S_ROUTE_CALLERS[path] ?? []) : [];
}

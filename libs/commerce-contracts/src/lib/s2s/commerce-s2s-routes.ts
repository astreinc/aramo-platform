import { COMMERCE_CAPABILITY_TENANTS_PATH, COMMERCE_GRANTS_PATH, COMMERCE_TENANT_CAPABILITIES_PATH } from '../plan-access/plan-access-contract.js';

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
};

/** The callers a path accepts (empty: the path is not a commerce internal route, refuse all). */
export function commerceS2sRouteCallers(path: string): readonly CommerceS2sCaller[] {
  return Object.prototype.hasOwnProperty.call(COMMERCE_S2S_ROUTE_CALLERS, path) ? (COMMERCE_S2S_ROUTE_CALLERS[path] ?? []) : [];
}

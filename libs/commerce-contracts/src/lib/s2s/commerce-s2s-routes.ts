import type { CommerceS2sCaller } from './commerce-s2s.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-2 / §3 — the callers each /internal/commerce/ route accepts,
// looked up by the exact path. A route that is not listed refuses every caller (403).
//
// S1 registers no route: the contracts of §3 land with their slices (plan access S2, subscription
// reads S3, flows and console S4, usage ingest S5), each adding its paths and callers here.
export const COMMERCE_S2S_ROUTE_CALLERS: Readonly<Record<string, readonly CommerceS2sCaller[]>> = {};

/** The callers a path accepts (empty: the path is not a commerce internal route, refuse all). */
export function commerceS2sRouteCallers(path: string): readonly CommerceS2sCaller[] {
  return Object.prototype.hasOwnProperty.call(COMMERCE_S2S_ROUTE_CALLERS, path) ? (COMMERCE_S2S_ROUTE_CALLERS[path] ?? []) : [];
}

// D-7(b) (LOCKED) R-7 / S6 — the federated sign-in provider vocabulary, database-free: the provider set,
// the Cognito alias normalisation and the per-kind provider rule (Apple Go-Live R-4). Moved from libs/identity's
// IdentityProviderPolicyService so auth-service and sign-service read it without an @aramo/identity edge; the
// policy service (org-service) imports it from here.

export const FEDERATED_IDPS = ['google', 'microsoft', 'apple'] as const;
export type FederatedIdp = (typeof FEDERATED_IDPS)[number];
// Apple Go-Live R-4 — the providers a PERSONAL tenant may use.
export const PERSONAL_IDPS: readonly FederatedIdp[] = ['google', 'apple'];
// Cognito provider names that alias an Aramo value (lowercased).
const IDP_ALIASES: Readonly<Record<string, FederatedIdp>> = { signinwithapple: 'apple' };

export function normalizeIdp(raw: string | null | undefined): FederatedIdp | 'ambiguous' | null {
  if (raw === null || raw === undefined) return null;
  const v = raw.trim().toLowerCase();
  if (v === 'ambiguous') return 'ambiguous';
  const aliased = IDP_ALIASES[v];
  if (aliased !== undefined) return aliased;
  return (FEDERATED_IDPS as readonly string[]).includes(v) ? (v as FederatedIdp) : null;
}

/** Apple Go-Live R-4 — may a tenant of this kind use this provider at all? */
export function idpAllowedForTenantKind(kind: string | null | undefined, idp: FederatedIdp): boolean {
  return kind === 'PERSONAL' ? PERSONAL_IDPS.includes(idp) : true;
}

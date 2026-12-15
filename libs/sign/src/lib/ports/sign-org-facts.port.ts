// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 / S5 — the organization facts libs/sign's
// repositories used to read with raw SQL on the identity schema (legal hold, a user's account state, the
// convenience-data retention triggers). libs/sign stays identity-agnostic: the composition root
// (apps/sign-service) binds this port to org-service's R-3 / R-6 read contracts (caller sign; fail closed —
// a failed read raises, it never answers "not held" or "not triggered").

export const SIGN_ORG_FACTS_PORT = 'SIGN_ORG_FACTS_PORT';

/** A (tenant, user) pair that owns Sign convenience data. */
export interface SignTenantUser {
  tenant_id: string;
  user_id: string;
}

/**
 * The three E-1 retention triggers of one (tenant, user) pair, each evaluated AT the instant asked for
 * (the grace cutoff): the organization closed, the membership removed, the account deactivated.
 */
export interface SignConvenienceLifecycle extends SignTenantUser {
  organization_closed: boolean;
  user_removed: boolean;
  user_deactivated: boolean;
}

export interface SignOrgFactsPort {
  /** True when the tenant is under Aramo's internal legal hold (TM-L12); an unknown tenant is not held. */
  tenantUnderLegalHold(tenant_id: string): Promise<boolean>;
  /** Every tenant under legal hold now (the sweeps exclude their rows). */
  tenantsUnderLegalHold(): Promise<string[]>;
  /**
   * The email of the user, owned by `tenant_id` (IC-1), when the account is active and not deactivated;
   * null otherwise (unknown, of another tenant, inactive or deactivated).
   */
  activeUserEmail(q: SignTenantUser): Promise<string | null>;
  /** The emails of the tenant's users among `user_ids` (an unknown id or a user of another tenant is absent). */
  userEmails(q: { tenant_id: string; user_ids: readonly string[] }): Promise<Array<{ user_id: string; email: string }>>;
  /** The E-1 triggers of each distinct pair at `as_of` (one answer per distinct pair). */
  convenienceLifecycle(as_of: Date, pairs: readonly SignTenantUser[]): Promise<SignConvenienceLifecycle[]>;
}

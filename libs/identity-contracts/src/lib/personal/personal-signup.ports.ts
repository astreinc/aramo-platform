import type { SignPersonalRisk, SignPersonalRiskReviewStatesV1, TenantRiskStateValueV1 } from './personal-risk.contract.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED §2 / D-5 (a) — the Personal signup store
// (PersonalSignupRequest, PersonalSignupInvite) is org-service's: the signup flow runs there. Two facts it
// needs belong to other owners, so the store reaches them only through these ports:
//
//   PERSONAL_SIGNUP_SIGN_IN_LINKS  whether the owner already holds a sign-in link (ExternalIdentity) — the
//                                  "unbound" test of the lapse sweep, the resumable-lapsed lookup and the
//                                  resume re-check. Sign-in links are auth-service's (R-2): org-service binds
//                                  this to auth-service's signed facts route (aramo-auth-s2s-v1, caller org).
//                                  Never bound in any other service; the methods that need it fail closed.
//   PERSONAL_SIGNUP_RISK_STATE     the tenant's Personal risk state (TenantRiskState) — Sign's (R-5, S4b: the
//                                  table is the Sign-owned TenantRiskState table). Bound to sign-service's signed
//                                  /internal/sign/personal-risk/* routes (aramo-sign-s2s-v1): by org-service as
//                                  caller org (signup) and by platform-admin as caller platform (the review
//                                  queue and the pilot cap count). No in-process binding exists.

/** The DI token org-service binds to auth-service's sign-in link facts. */
export const PERSONAL_SIGNUP_SIGN_IN_LINKS = 'PERSONAL_SIGNUP_SIGN_IN_LINKS';

export interface PersonalSignupSignInLinks {
  /** How many sign-in links the user holds (any provider). Throws when auth-service cannot answer. */
  linkCount(user_id: string, request_id: string): Promise<number>;
}

/** The DI token of the Personal risk-state port (bound to the Sign contract). */
export const PERSONAL_SIGNUP_RISK_STATE = 'PERSONAL_SIGNUP_RISK_STATE';

/** The risk state a provisioned Personal tenant starts with (completeProvisioning). */
export interface PersonalSignupRiskSeed {
  tenant_id: string;
  state: TenantRiskStateValueV1;
  step_up_required: boolean;
  phone_e164: string | null;
  phone_verified_at: Date | null;
  reason: string | null;
  now: Date;
}

export interface PersonalSignupRiskState {
  /** §6.2 "Phone already used by another account": a tenant other than `except_tenant_id` holds the number. */
  phoneHeldByTenant(phone_e164: string, except_tenant_id: string | null): Promise<boolean>;
  /** The given tenants whose risk state is `closed` (owner- or operator-closed; releases a pilot slot). */
  closedTenantIds(tenant_ids: readonly string[]): Promise<string[]>;
  /**
   * The tenant's fresh risk state: created, or reset when one exists (a resumed lapsed tenant, or a retry
   * after a failed provisioning). Idempotent for the same input.
   */
  seed(input: PersonalSignupRiskSeed): Promise<void>;
  /** The operator review queue's states (held for review or restricted, oldest change first). */
  reviewStates(limit: number, request_id: string): Promise<SignPersonalRiskReviewStatesV1>;
}

/**
 * The PERSONAL_SIGNUP_RISK_STATE binding over sign-service's Personal risk contract (the client is the
 * caller's: org-service signs as `org`, platform-admin as `platform`). Every call is one signed request;
 * an unreachable or unconfigured sign-service fails the step closed (the client's `unavailable` error).
 */
export function personalSignupRiskStateFrom(sign: SignPersonalRisk): PersonalSignupRiskState {
  return {
    phoneHeldByTenant: (phone_e164, except_tenant_id) => sign.phoneHeld({ phone_e164, except_tenant_id }, 'personal.signup'),
    closedTenantIds: (tenant_ids) => sign.closedTenants(tenant_ids, 'personal.signup'),
    seed: (input) =>
      sign.seed(
        {
          tenant_id: input.tenant_id,
          state: input.state,
          step_up_required: input.step_up_required,
          phone_e164: input.phone_e164,
          phone_verified_at: input.phone_verified_at?.toISOString() ?? null,
          reason: input.reason,
          now: input.now.toISOString(),
        },
        'personal.signup',
      ),
    reviewStates: (limit, request_id) => sign.reviewStates(limit, request_id),
  };
}

import { Injectable } from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service.js';

import type { TenantRiskStateValue } from './personal-risk.service.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED §2 / D-5 (a) — the Personal signup store
// (PersonalSignupRequest, PersonalSignupInvite) is org-service's: the signup flow runs there. Two facts it
// needs belong to other owners, so the store reaches them only through these ports:
//
//   PERSONAL_SIGNUP_SIGN_IN_LINKS  whether the owner already holds a sign-in link (ExternalIdentity) — the
//                                  "unbound" test of the lapse sweep, the resumable-lapsed lookup and the
//                                  resume re-check. Sign-in links are auth-service's (R-2): org-service binds
//                                  this to auth-service's signed facts route (aramo-auth-s2s-v1, caller org).
//                                  Never bound in any other service; the methods that need it fail closed.
//   PERSONAL_SIGNUP_RISK_STATE     the tenant's Personal risk state (TenantRiskState) — Sign's after the
//                                  R-5 move. D-7(b) S4b: the interim binding below reads and writes the
//                                  identity-schema table in-process until S4b moves it to `sign` and binds
//                                  this port to the Sign contract.

/** The DI token org-service binds to auth-service's sign-in link facts. */
export const PERSONAL_SIGNUP_SIGN_IN_LINKS = 'PERSONAL_SIGNUP_SIGN_IN_LINKS';

export interface PersonalSignupSignInLinks {
  /** How many sign-in links the user holds (any provider). Throws when auth-service cannot answer. */
  linkCount(user_id: string, request_id: string): Promise<number>;
}

/** The DI token of the Personal risk-state port (D-7(b) S4b moves the table to Sign). */
export const PERSONAL_SIGNUP_RISK_STATE = 'PERSONAL_SIGNUP_RISK_STATE';

/** The risk state a provisioned Personal tenant starts with (completeProvisioning). */
export interface PersonalSignupRiskSeed {
  tenant_id: string;
  state: TenantRiskStateValue;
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
}

/**
 * D-7(b) S4b — INTERIM binding of PERSONAL_SIGNUP_RISK_STATE: TenantRiskState still sits in `identity`, so
 * this reads and writes it in-process. S4b moves the table to `sign` (R-5) and replaces this binding with
 * the Sign contract; nothing in the signup store changes then.
 */
@Injectable()
export class IdentitySchemaPersonalSignupRiskState implements PersonalSignupRiskState {
  constructor(private readonly prisma: PrismaService) {}

  async phoneHeldByTenant(phone_e164: string, except_tenant_id: string | null): Promise<boolean> {
    const held = await this.prisma.tenantRiskState.count({
      where: { phone_e164, ...(except_tenant_id === null ? {} : { tenant_id: { not: except_tenant_id } }) },
    });
    return held > 0;
  }

  async closedTenantIds(tenant_ids: readonly string[]): Promise<string[]> {
    if (tenant_ids.length === 0) return [];
    const rows = await this.prisma.tenantRiskState.findMany({
      where: { tenant_id: { in: [...tenant_ids] }, state: 'closed' },
      select: { tenant_id: true },
    });
    return rows.map((r) => r.tenant_id);
  }

  async seed(input: PersonalSignupRiskSeed): Promise<void> {
    const fresh = {
      state: input.state,
      step_up_required: input.step_up_required,
      phone_e164: input.phone_e164,
      phone_verified_at: input.phone_verified_at,
      restricted_until: null,
      reason: input.reason,
      decided_by: null,
      step_up_cleared_by: null,
      updated_at: input.now,
    };
    await this.prisma.tenantRiskState.upsert({
      where: { tenant_id: input.tenant_id },
      create: { tenant_id: input.tenant_id, ...fresh, created_at: input.now },
      update: fresh,
    });
  }
}

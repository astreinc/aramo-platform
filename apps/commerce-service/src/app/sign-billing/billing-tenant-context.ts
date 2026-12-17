import { Inject, Injectable, Logger } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import type { AuthContextType } from '@aramo/auth';
import {
  SIGN_PRODUCT_KEY,
  personalSignupMode,
} from '@aramo/commerce-contracts';
import type { TenantDto } from '@aramo/identity-contracts';
import { ORG_IDENTITY_DIRECTORY, type OrgIdentityDirectory, type OrgTenantV1 } from '@aramo/org-connections';
import { FreePersonalSubscriptionService } from '@aramo/subscription';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) S4a — the tenant facts the Sign billing flows read, now that they run
// in commerce-service (R-6). In sign-service these came from SenderContextService and PersonalSendGate; the
// same answers come from the same sources without a commerce → sign edge:
//   - the tenant (kind, status, …) from org-service's tenants/by-id read (signed as `commerce`; a missing
//     tenant is 403 tenant_unknown, an outage 503 ORG_SERVICE_UNAVAILABLE — as before);
//   - "Personal authoring open" is the same rule: a PERSONAL, ACTIVE tenant while the Personal signup mode
//     (SIGN_PERSONAL_SIGNUP_MODE, libs/subscription personalSignupMode) is not `off`;
//   - the lazy FREE subscription is libs/subscription's FreePersonalSubscriptionService, which commerce owns.
// The refusals are byte-identical to sign-service's (R-15).

/** The tenant fields the billing flows read (sign-service's SignTenant). */
export type BillingTenant = Pick<TenantDto, 'id' | 'name' | 'is_active' | 'status' | 'kind' | 'created_at'> & {
  display_name: string | null;
  organization_name: string;
  slug: string | null;
};

export function billingTenantOf(t: OrgTenantV1): BillingTenant {
  return {
    id: t.tenant_id,
    name: t.name,
    is_active: t.is_active,
    status: t.status,
    kind: t.kind,
    created_at: t.created_at,
    display_name: t.display_name,
    organization_name: t.organization_name,
    slug: t.slug,
  };
}

/** The live role keys of the user's ACTIVE membership in the tenant ([] for none or a disabled one). */
export async function activeRoleKeysOf(org: Pick<OrgIdentityDirectory, 'membership'>, tenant_id: string, user_id: string, requestId?: string): Promise<string[]> {
  const m = await org.membership({ tenant_id, user_id }, requestId);
  return m === null || !m.is_active ? [] : m.role_keys;
}

/** The email of the tenant's owner (tenants/by-id owner_user_id, then users/by-id). Null for none. */
export async function tenantOwnerEmail(org: Pick<OrgIdentityDirectory, 'tenant' | 'user'>, tenant_id: string, requestId?: string): Promise<{ user_id: string; email: string } | null> {
  const t = await org.tenant({ tenant_id }, requestId);
  if (t === null || t.owner_user_id === null) return null;
  const u = await org.user({ tenant_id, user_id: t.owner_user_id }, requestId);
  return u === null ? null : { user_id: u.user_id, email: u.email };
}

/** sign-service's personal_sending_not_enabled refusal (verbatim). */
export function personalSendingNotEnabled(requestId: string): AramoError {
  return new AramoError('INSUFFICIENT_PERMISSIONS', 'Sending from a personal account is not enabled', 403, {
    requestId,
    details: { reason: 'personal_sending_not_enabled' },
  });
}

@Injectable()
export class BillingTenantContext {
  private readonly log = new Logger(BillingTenantContext.name);

  constructor(
    @Inject(ORG_IDENTITY_DIRECTORY) private readonly org: OrgIdentityDirectory,
    private readonly free: FreePersonalSubscriptionService,
  ) {}

  async tenantOf(tenant_id: string, requestId: string): Promise<BillingTenant> {
    const t = await this.org.tenant({ tenant_id }, requestId);
    if (t === null) {
      throw new AramoError('INSUFFICIENT_PERMISSIONS', 'Tenant not found for this session', 403, { requestId, details: { reason: 'tenant_unknown' } });
    }
    return billingTenantOf(t);
  }

  async tenantKind(tenant_id: string, requestId: string): Promise<string> {
    return (await this.tenantOf(tenant_id, requestId)).kind;
  }

  /** Personal Free v1.1 — a bound PERSONAL tenant while Personal sending is switched on. */
  personalAuthoringOpen(tenant: Pick<TenantDto, 'kind' | 'status'>): boolean {
    return tenant.kind === 'PERSONAL' && tenant.status === 'ACTIVE' && personalSignupMode() !== 'off';
  }

  /** Personal Free v1.1 §4 — the FREE subscription opens lazily (idempotent). */
  async ensureFreeSubscription(tenant: Pick<TenantDto, 'id' | 'kind' | 'status'>): Promise<void> {
    const r = await this.free.ensure({ tenant_id: tenant.id, product_key: SIGN_PRODUCT_KEY, tenant_kind: tenant.kind, tenant_status: tenant.status, mode: personalSignupMode() });
    if (r.ok && r.opened) this.log.log(`FREE subscription opened for personal tenant ${tenant.id}`);
  }

  /** The tenant may author (BUSINESS, or PERSONAL while Personal sending is open); the FREE plan is in place first. */
  async assertCanAuthorTenant(auth: AuthContextType, requestId: string): Promise<BillingTenant> {
    const tenant = await this.tenantOf(auth.tenant_id, requestId);
    if (tenant.kind === 'BUSINESS') return tenant;
    if (!this.personalAuthoringOpen(tenant)) throw personalSendingNotEnabled(requestId);
    await this.ensureFreeSubscription(tenant);
    return tenant;
  }

  /** Business-only actions (a seat change, an upgrade): refused for every non-BUSINESS tenant. */
  async assertBusiness(auth: AuthContextType, requestId: string): Promise<void> {
    if ((await this.tenantKind(auth.tenant_id, requestId)) !== 'BUSINESS') throw personalSendingNotEnabled(requestId);
  }
}

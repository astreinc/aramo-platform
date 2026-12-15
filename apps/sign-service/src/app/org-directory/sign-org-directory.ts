import { Global, Logger, Module } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import type { TenantDto } from '@aramo/identity-contracts';
import {
  ORG_IDENTITY_DIRECTORY,
  ORG_UUID_RE,
  OrgIdentityDirectoryHttpClient,
  type OrgIdentityDirectory,
  type OrgTenantV1,
} from '@aramo/org-connections';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 — sign-service reads users,
// tenants, memberships, the tenant roster and the Sign seat count from org-service's read contracts
// (signed aramo-org-s2s-v2 as `sign`, tenant-scoped, never cached) instead of the identity tables.
// @Global so the dynamic modules sign-service composes (SubscriptionModule.forRoot's billing adapters,
// EsignModule.forRoot's sender directory and SMS consent facts) inject the same binding. A failed read is
// 503 ORG_SERVICE_UNAVAILABLE (fail closed); a site that tolerated a failed identity read before
// (`.catch(() => null)`, a try/catch) keeps tolerating it.

export function signOrgDirectoryUnavailable(reason: string, requestId: string): AramoError {
  return new AramoError('ORG_SERVICE_UNAVAILABLE', 'The organization details could not be read. Try again in a moment.', 503, { requestId, details: { reason } });
}

@Global()
@Module({
  providers: [
    {
      provide: ORG_IDENTITY_DIRECTORY,
      useFactory: (): OrgIdentityDirectory =>
        new OrgIdentityDirectoryHttpClient({
          caller: 'sign',
          unavailable: signOrgDirectoryUnavailable,
          onFailure: (what, reason) => new Logger('OrgIdentityDirectory').warn(`organization ${what} failed (fail closed): ${reason}`),
        }),
    },
  ],
  exports: [ORG_IDENTITY_DIRECTORY],
})
export class SignOrgDirectoryModule {}

/** The tenant fields Sign reads (the former TenantRepository.findById answer, minus what Sign never read). */
export type SignTenant = Pick<TenantDto, 'id' | 'name' | 'is_active' | 'status' | 'kind' | 'created_at'> & {
  display_name: string | null;
  /** Display name, else legal name, else name (the former TenantRepository.findOrganizationNameById). */
  organization_name: string;
  slug: string | null;
};

export function signTenantOf(t: OrgTenantV1): SignTenant {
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

/** The tenant by id (null when org-service has none). Fails closed on an org-service outage. */
export async function signTenantById(org: Pick<OrgIdentityDirectory, 'tenant'>, tenant_id: string, requestId?: string): Promise<SignTenant | null> {
  const t = await org.tenant({ tenant_id }, requestId);
  return t === null ? null : signTenantOf(t);
}

/**
 * The live role keys of the user's ACTIVE membership in the tenant ([] for none or a disabled one) — the
 * former findMembership + findRoleKeysForMembership pair, one memberships read.
 */
export async function activeRoleKeysOf(org: Pick<OrgIdentityDirectory, 'membership'>, tenant_id: string, user_id: string, requestId?: string): Promise<string[]> {
  const m = await org.membership({ tenant_id, user_id }, requestId);
  return m === null || !m.is_active ? [] : m.role_keys;
}

/**
 * Display names (else emails) of the tenant's users among `ids`, by one batched read (users/batch) in
 * place of a read per id. An id that is not a user id, or not of this tenant, is simply absent; a failed
 * read leaves every name out (the per-id reads it replaces each tolerated a failure).
 */
export async function signUserNames(org: Pick<OrgIdentityDirectory, 'users'>, tenant_id: string, ids: readonly (string | null | undefined)[], requestId?: string): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((x): x is string => typeof x === 'string' && ORG_UUID_RE.test(x)))];
  const out = new Map<string, string>();
  if (wanted.length === 0) return out;
  const users = await org.users({ tenant_id, user_ids: wanted }, requestId).catch(() => []);
  for (const u of users) out.set(u.user_id, u.display_name ?? u.email);
  return out;
}

/**
 * The email of the tenant's owner (the earliest active tenant_owner membership — tenants/by-id
 * owner_user_id — then users/by-id): the former IdentityRepository.findTenantOwner. Null for none.
 */
export async function tenantOwnerEmail(org: Pick<OrgIdentityDirectory, 'tenant' | 'user'>, tenant_id: string, requestId?: string): Promise<{ user_id: string; email: string } | null> {
  const t = await org.tenant({ tenant_id }, requestId);
  if (t === null || t.owner_user_id === null) return null;
  const u = await org.user({ tenant_id, user_id: t.owner_user_id }, requestId);
  return u === null ? null : { user_id: u.user_id, email: u.email };
}

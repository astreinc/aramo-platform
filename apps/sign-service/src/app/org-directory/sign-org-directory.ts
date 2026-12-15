import { Global, Logger, Module } from '@nestjs/common';
import { AUTH_SIGN_IN_LINKS, AuthSignInLinksHttpClient, type AuthSignInLinks } from '@aramo/auth-connections';
import { AramoError, ERROR_CODES } from '@aramo/common';
import { COMMERCIAL_ORG_DIRECTORY, CommercialOrgDirectoryMethodUnavailableError, type CommercialOrgDirectory } from '@aramo/subscription';
import type { TenantDto } from '@aramo/identity-contracts';
import {
  ORG_IDENTITY_COMMANDS,
  ORG_IDENTITY_DIRECTORY,
  ORG_PRIVACY_REQUESTS,
  ORG_TENANT_CAPABILITIES,
  ORG_UUID_RE,
  ORG_VERIFIED_EMAIL_DIRECTORY,
  OrgVerifiedEmailHttpClient,
  type OrgVerifiedEmailDirectory,
  OrgIdentityCommandsHttpClient,
  OrgIdentityDirectoryHttpClient,
  OrgPrivacyRequestsHttpClient,
  OrgTenantCapabilitiesHttpClient,
  type OrgCommandRefusal,
  type OrgIdentityCommands,
  type OrgIdentityDirectory,
  type OrgPrivacyRequests,
  type OrgTenantCapabilitiesReader,
  type OrgTenantV1,
} from '@aramo/org-connections';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 — sign-service reads users,
// tenants, memberships, the tenant roster and the Sign seat count from org-service's read contracts
// (signed aramo-org-s2s-v2 as `sign`, tenant-scoped, never cached) instead of the identity tables.
// @Global so the dynamic modules sign-service composes (SubscriptionModule.forRoot's billing adapters,
// EsignModule.forRoot's sender directory and SMS consent facts) inject the same binding. A failed read is
// 503 ORG_SERVICE_UNAVAILABLE (fail closed); a site that tolerated a failed identity read before
// (`.catch(() => null)`, a try/catch) keeps tolerating it. R-4 — the same module binds the identity
// commands (ORG_IDENTITY_COMMANDS) sign-service changes organization data through.

export function signOrgDirectoryUnavailable(reason: string, requestId: string): AramoError {
  return new AramoError('ORG_SERVICE_UNAVAILABLE', 'The organization details could not be read. Try again in a moment.', 503, { requestId, details: { reason } });
}

type SignErrorCode = ConstructorParameters<typeof AramoError>[0];
const KNOWN_CODES: ReadonlySet<string> = new Set<string>(ERROR_CODES);

/**
 * D-7(b) R-4 — org-service's refusal of a command (a 4xx with the error envelope: the validation, the
 * anti-escalation, not-found and conflict answers the in-process service threw before) re-raised to the
 * person unchanged: same code, status, message and details. An unknown code fails closed as unavailable.
 */
export function signOrgCommandRefused(refusal: OrgCommandRefusal, requestId: string): AramoError {
  if (!KNOWN_CODES.has(refusal.code)) return signOrgDirectoryUnavailable('org_refusal_unknown_code', requestId);
  return new AramoError(refusal.code as SignErrorCode, refusal.message, refusal.status, { requestId, details: refusal.details });
}

/**
 * D-7(b) R-6 — libs/subscription's commercial organization directory as sign-service serves it. The one
 * reachable read is the tenant kind of a governed conversion completed by a provider confirmation (the Stripe
 * webhook / store confirmation → SubscriptionLifecycleService → CommercialConversionLedger.completeConfirmedInTx
 * → pinnedGovernedVersion): served by org-service's tenants/by-id read (signed as `sign`, never cached; an
 * outage throws and the confirmation's transaction rolls back, so the provider retries). The user names and the
 * operator roster belong to the CCP console (platform-admin / org-service) and are refused here (fail closed).
 */
export function signCommercialOrgDirectory(org: Pick<OrgIdentityDirectory, 'tenant'>): CommercialOrgDirectory {
  return {
    tenants: async (ids) => {
      const out = new Map<string, { tenant_id: string; name: string; slug: string | null; kind: string; status: string }>();
      for (const tenant_id of new Set(ids)) {
        const t = await org.tenant({ tenant_id });
        if (t !== null) out.set(t.tenant_id, { tenant_id: t.tenant_id, name: t.name, slug: t.slug, kind: t.kind, status: t.status });
      }
      return out;
    },
    users: async () => {
      throw new CommercialOrgDirectoryMethodUnavailableError('sign-service', 'users');
    },
    operators: async () => {
      throw new CommercialOrgDirectoryMethodUnavailableError('sign-service', 'operators');
    },
  };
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
    {
      // D-7(b) R-4 — the identity commands (roles/replace, the Sign custom roles), signed as `sign`.
      provide: ORG_IDENTITY_COMMANDS,
      useFactory: (): OrgIdentityCommands =>
        new OrgIdentityCommandsHttpClient({
          caller: 'sign',
          unavailable: signOrgDirectoryUnavailable,
          refused: signOrgCommandRefused,
          onFailure: (what, reason) => new Logger('OrgIdentityCommands').warn(`organization ${what} failed (fail closed): ${reason}`),
        }),
    },
    {
      // D-7(b) R-2 — the sign-in link data is auth-service's: the recorded sign-in providers of a user come
      // from its signed read (aramo-auth-s2s-v1 as `sign`, AUTH_S2S_KEY_SIGN, fail closed).
      provide: AUTH_SIGN_IN_LINKS,
      useFactory: (): AuthSignInLinks =>
        new AuthSignInLinksHttpClient({
          caller: 'sign',
          unavailable: (reason, requestId) => new AramoError('AUTH_SERVICE_UNAVAILABLE', 'The sign-in details could not be read. Try again in a moment.', 503, { requestId, details: { reason } }),
          onFailure: (what, reason) => new Logger('AuthSignInLinks').warn(`${what} failed (fail closed): ${reason}`),
        }),
    },
    {
      // D-7(b) D-8 + PO ruling H1 — the privacy-request records and the privacy subject are org-service's:
      // Aramo Sign's privacy flows run through its signed privacy commands (as `sign`, fail closed; a
      // refusal — 404 / 409 / 403 — re-raised unchanged).
      provide: ORG_PRIVACY_REQUESTS,
      useFactory: (): OrgPrivacyRequests =>
        new OrgPrivacyRequestsHttpClient({
          caller: 'sign',
          unavailable: signOrgDirectoryUnavailable,
          refused: signOrgCommandRefused,
          onFailure: (what, reason) => new Logger('OrgPrivacyRequests').warn(`organization ${what} failed (fail closed): ${reason}`),
        }),
    },
    {
      // D-7(b) S4b part 2 — PO ruling 2026-12-15: the verified-email lookup (guest saved marks, signer reuse
      // values) is org-service's POST /internal/org/users/verified-by-email (as `sign`, ORG_S2S_KEY_SIGN).
      provide: ORG_VERIFIED_EMAIL_DIRECTORY,
      useFactory: (): OrgVerifiedEmailDirectory =>
        new OrgVerifiedEmailHttpClient({ onFailure: (reason) => new Logger('OrgVerifiedEmail').warn(`verified-email lookup failed (fail closed): ${reason}`) }),
    },
    {
      // D-7(b) R-3 + D-4 — PO ruling 2026-12-15: the Sign API / MCP token plan check is org-service's
      // GET /internal/org/tenants/capabilities (as `sign`, never cached; a failed read is 503 ORG_SERVICE_UNAVAILABLE
      // and refuses the call).
      provide: ORG_TENANT_CAPABILITIES,
      useFactory: (): OrgTenantCapabilitiesReader =>
        new OrgTenantCapabilitiesHttpClient({
          unavailable: signOrgDirectoryUnavailable,
          onFailure: (reason) => new Logger('OrgTenantCapabilities').warn(`plan check failed (fail closed): ${reason}`),
        }),
    },
    {
      // D-7(b) R-6 — the commercial services of SubscriptionModule.forRoot read the tenant kind through org-service.
      provide: COMMERCIAL_ORG_DIRECTORY,
      useFactory: (org: OrgIdentityDirectory): CommercialOrgDirectory => signCommercialOrgDirectory(org),
      inject: [ORG_IDENTITY_DIRECTORY],
    },
  ],
  exports: [ORG_IDENTITY_DIRECTORY, ORG_IDENTITY_COMMANDS, AUTH_SIGN_IN_LINKS, ORG_PRIVACY_REQUESTS, ORG_VERIFIED_EMAIL_DIRECTORY, ORG_TENANT_CAPABILITIES, COMMERCIAL_ORG_DIRECTORY],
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

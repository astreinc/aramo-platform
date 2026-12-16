import { Global, Logger, Module } from '@nestjs/common';
import { AramoError, ERROR_CODES } from '@aramo/common';
import {
  COMMERCIAL_ORG_DIRECTORY,
  COMMERCIAL_PLATFORM_ROLE_SYNC,
  CommercialOrgDirectoryMethodUnavailableError,
  PLATFORM_OWNER_ROLE_KEY,
  commercialPlatformRoleSyncOverOrg,
  type CommercialOrgDirectory,
  type CommercialPlatformRoleSync,
  type CommercialPlatformRoles,
} from '@aramo/subscription';
import {
  ORG_IDENTITY_COMMANDS,
  ORG_IDENTITY_DIRECTORY,
  OrgIdentityCommandsHttpClient,
  OrgIdentityDirectoryHttpClient,
  OrgPlatformConsoleHttpClient,
  type OrgCommandRefusal,
  type OrgIdentityCommands,
  type OrgIdentityDirectory,
  type OrgPlatformConsole,
} from '@aramo/org-connections';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) F-5 / S4a — commerce-service reads users, tenants, memberships, the
// tenant roster and the Sign seats in use from org-service's read contracts, and changes organization data
// through its commands (roles/replace for the subscribing-owner activation, the billing-region hold), signed
// aramo-org-s2s-v2 as `commerce` (ORG_S2S_KEY_COMMERCE), tenant-scoped, never cached. These are the same
// contracts sign-service's billing flows used (D-7(b) R-3 / R-4) before S4a moved the flows here. @Global so
// SubscriptionModule.forRoot's billing adapters inject the same binding. A failed read is 503
// ORG_SERVICE_UNAVAILABLE (fail closed); an org refusal is re-raised unchanged.

export function commerceOrgDirectoryUnavailable(reason: string, requestId: string): AramoError {
  return new AramoError('ORG_SERVICE_UNAVAILABLE', 'The organization details could not be read. Try again in a moment.', 503, { requestId, details: { reason } });
}

type CommerceErrorCode = ConstructorParameters<typeof AramoError>[0];
const KNOWN_CODES: ReadonlySet<string> = new Set<string>(ERROR_CODES);

/** org-service's refusal of a command, re-raised unchanged (same code, status, message, details); an unknown code fails closed. */
export function commerceOrgCommandRefused(refusal: OrgCommandRefusal, requestId: string): AramoError {
  if (!KNOWN_CODES.has(refusal.code)) return commerceOrgDirectoryUnavailable('org_refusal_unknown_code', requestId);
  return new AramoError(refusal.code as CommerceErrorCode, refusal.message, refusal.status, { requestId, details: refusal.details });
}

/** The two platform-console reads the CCP services make in commerce-service (S4c): users batch and the operator roster. */
export const COMMERCE_PLATFORM_CONSOLE_READS = Symbol.for('aramo.commerce.OrgPlatformConsoleReads');
export type CommercePlatformConsoleReads = Pick<OrgPlatformConsole, 'usersByIds' | 'operators'>;

/**
 * libs/subscription's commercial organization directory in commerce-service:
 *   tenants    the Sign billing flows and the CCP console's tenant facts (tenants/by-id per id; S4a)
 *   users      the CCP console's user names (decoration, the audit export): org's platform users batch (S4c)
 *   operators  the live operator roster (approval eligibility, the roster read): org's platform operator roster (S4c;
 *              typed divergence PU-DV-3 as in platform-admin: no FOR SHARE across services)
 *   platformRoles  the read side of the governed platform role change from the same roster (the create-time target
 *              check, the roster's last-owner flag) — the platform-admin binding's rules (FX-DV-1) unchanged. The role
 *              writes and the bootstrap stay org-service's: refused here (fail closed). The governed role change
 *              reaches the identity side through COMMERCIAL_PLATFORM_ROLE_SYNC (S4d, below) instead.
 * An outage throws 503 ORG_SERVICE_UNAVAILABLE (fail closed).
 */
export function commerceCommercialOrgDirectory(org: Pick<OrgIdentityDirectory, 'tenant'>, console?: CommercePlatformConsoleReads): CommercialOrgDirectory {
  const unavailable = (method: 'users' | 'operators') => async (): Promise<never> => {
    throw new CommercialOrgDirectoryMethodUnavailableError('commerce-service', method);
  };
  const roster = async (tenant_id: string, user_ids: readonly string[] | null) => {
    if (console === undefined) throw new CommercialOrgDirectoryMethodUnavailableError('commerce-service', 'operators');
    return (await console.operators({ tenant_id, user_ids })).operators;
  };
  return {
    tenants: async (ids) => {
      const out = new Map<string, { tenant_id: string; name: string; slug: string | null; kind: string; status: string }>();
      for (const tenant_id of new Set(ids)) {
        const t = await org.tenant({ tenant_id });
        if (t !== null) out.set(t.tenant_id, { tenant_id: t.tenant_id, name: t.name, slug: t.slug, kind: t.kind, status: t.status });
      }
      return out;
    },
    users:
      console === undefined
        ? unavailable('users')
        : async (ids) => new Map((await console.usersByIds(ids)).map((u) => [u.user_id, { user_id: u.user_id, email: u.email, display_name: u.display_name }])),
    operators: console === undefined ? unavailable('operators') : async (q) => roster(q.platform_tenant_id, q.user_ids),
    ...(console === undefined ? {} : { platformRoles: commercePlatformRoles(roster) }),
  };
}

function commercePlatformRoles(
  roster: (tenant_id: string, user_ids: readonly string[] | null) => Promise<Array<{ user_id: string; role_keys: string[] }>>,
): CommercialPlatformRoles {
  const refused = (method: keyof CommercialPlatformRoles) => async (): Promise<never> => {
    throw new CommercialOrgDirectoryMethodUnavailableError('commerce-service', method);
  };
  return {
    subject: async (q) => {
      const r = (await roster(q.platform_tenant_id, [q.user_id])).find((o) => o.user_id === q.user_id);
      return { is_platform_member: r !== undefined, membership_id: null, role_keys: r === undefined ? [] : [...r.role_keys] };
    },
    owners: async (platform_tenant_id) => (await roster(platform_tenant_id, null)).filter((o) => o.role_keys.includes(PLATFORM_OWNER_ROLE_KEY)).map((o) => o.user_id).sort(),
    grant: refused('grant'),
    revoke: refused('revoke'),
    bootstrapTargets: refused('bootstrapTargets'),
    membershipId: refused('membershipId'),
  };
}

@Global()
@Module({
  providers: [
    {
      provide: ORG_IDENTITY_DIRECTORY,
      useFactory: (): OrgIdentityDirectory =>
        new OrgIdentityDirectoryHttpClient({
          caller: 'commerce',
          unavailable: commerceOrgDirectoryUnavailable,
          onFailure: (what, reason) => new Logger('OrgIdentityDirectory').warn(`organization ${what} failed (fail closed): ${reason}`),
        }),
    },
    {
      provide: ORG_IDENTITY_COMMANDS,
      useFactory: (): OrgIdentityCommands =>
        new OrgIdentityCommandsHttpClient({
          caller: 'commerce',
          unavailable: commerceOrgDirectoryUnavailable,
          refused: commerceOrgCommandRefused,
          onFailure: (what, reason) => new Logger('OrgIdentityCommands').warn(`organization ${what} failed (fail closed): ${reason}`),
        }),
    },
    {
      provide: COMMERCE_PLATFORM_CONSOLE_READS,
      useFactory: (): CommercePlatformConsoleReads =>
        new OrgPlatformConsoleHttpClient({
          caller: 'commerce',
          unavailable: commerceOrgDirectoryUnavailable,
          refused: commerceOrgCommandRefused,
          onFailure: (what, reason) => new Logger('OrgPlatformConsole').warn(`organization ${what} failed (fail closed): ${reason}`),
        }),
    },
    // COMMERCE-OWNER-1 (LOCKED bddec0fe) D-3 + RQ-1 (S4d) — the identity side of the governed CCP role change:
    // org-service's roles/replace, governed platform mode (precheck dry run, then the change, idempotent on
    // change_request_id), through the same signed command client.
    {
      provide: COMMERCIAL_PLATFORM_ROLE_SYNC,
      useFactory: (commands: OrgIdentityCommands): CommercialPlatformRoleSync => commercialPlatformRoleSyncOverOrg(commands),
      inject: [ORG_IDENTITY_COMMANDS],
    },
    {
      provide: COMMERCIAL_ORG_DIRECTORY,
      useFactory: (org: OrgIdentityDirectory, console: CommercePlatformConsoleReads): CommercialOrgDirectory => commerceCommercialOrgDirectory(org, console),
      inject: [ORG_IDENTITY_DIRECTORY, COMMERCE_PLATFORM_CONSOLE_READS],
    },
  ],
  exports: [ORG_IDENTITY_DIRECTORY, ORG_IDENTITY_COMMANDS, COMMERCE_PLATFORM_CONSOLE_READS, COMMERCIAL_PLATFORM_ROLE_SYNC, COMMERCIAL_ORG_DIRECTORY],
})
export class CommerceOrgDirectoryModule {}

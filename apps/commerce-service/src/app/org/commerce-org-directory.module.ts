import { Global, Logger, Module } from '@nestjs/common';
import { AramoError, ERROR_CODES } from '@aramo/common';
import { COMMERCIAL_ORG_DIRECTORY, CommercialOrgDirectoryMethodUnavailableError, type CommercialOrgDirectory } from '@aramo/subscription';
import {
  ORG_IDENTITY_COMMANDS,
  ORG_IDENTITY_DIRECTORY,
  OrgIdentityCommandsHttpClient,
  OrgIdentityDirectoryHttpClient,
  type OrgCommandRefusal,
  type OrgIdentityCommands,
  type OrgIdentityDirectory,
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

/**
 * libs/subscription's commercial organization directory as the Sign billing flows use it: the tenant kind of a
 * governed conversion completed by a provider confirmation (tenants/by-id; an outage throws and the provider
 * retries). The user names and the operator roster are the CCP console's (S4c binds them); refused here.
 */
export function commerceCommercialOrgDirectory(org: Pick<OrgIdentityDirectory, 'tenant'>): CommercialOrgDirectory {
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
      throw new CommercialOrgDirectoryMethodUnavailableError('commerce-service', 'users');
    },
    operators: async () => {
      throw new CommercialOrgDirectoryMethodUnavailableError('commerce-service', 'operators');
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
      provide: COMMERCIAL_ORG_DIRECTORY,
      useFactory: (org: OrgIdentityDirectory): CommercialOrgDirectory => commerceCommercialOrgDirectory(org),
      inject: [ORG_IDENTITY_DIRECTORY],
    },
  ],
  exports: [ORG_IDENTITY_DIRECTORY, ORG_IDENTITY_COMMANDS, COMMERCIAL_ORG_DIRECTORY],
})
export class CommerceOrgDirectoryModule {}

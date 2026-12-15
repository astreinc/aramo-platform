import { Global, Logger, Module } from '@nestjs/common';
import { AramoError, ERROR_CODES } from '@aramo/common';
import {
  ORG_IDENTITY_COMMANDS,
  ORG_PLATFORM_COMMANDS,
  ORG_PLATFORM_CONSOLE,
  OrgIdentityCommandsHttpClient,
  OrgPlatformCommandsHttpClient,
  OrgPlatformConsoleHttpClient,
  type OrgCommandRefusal,
  type OrgIdentityCommands,
  type OrgPlatformCommands,
  type OrgPlatformConsole,
} from '@aramo/org-connections';
import {
  COMMERCIAL_ORG_DIRECTORY,
  COMMERCIAL_ROLE_CHANGE_COMMAND,
  CommercialOrgDirectoryMethodUnavailableError,
  PLATFORM_OWNER_ROLE_KEY,
  type CommercialOrgDirectory,
  type CommercialPlatformRoles,
  type CommercialRoleChangeCommand,
} from '@aramo/subscription';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 + D-7 (a) (no operator exception) — every
// organization write of the operator console is an org-service command (signed aramo-org-s2s-v2 as `platform`,
// ORG_S2S_KEY_PLATFORM, never retried). @Global so SubscriptionModule's CommercialChangeRequestService receives the
// role-change port (PO ruling H2: the governed CCP role change is org-service's ONE-transaction command).
//   - unavailable  → 503 ORG_SERVICE_UNAVAILABLE (fail closed);
//   - refused      → org-service's refusal re-raised unchanged (code, status, message, details); an unknown code
//                    fails closed as unavailable.

export function platformOrgUnavailable(reason: string, requestId: string): AramoError {
  return new AramoError('ORG_SERVICE_UNAVAILABLE', 'The organization change could not be made. Try again in a moment.', 503, { requestId, details: { reason } });
}

type PlatformErrorCode = ConstructorParameters<typeof AramoError>[0];
const KNOWN_CODES: ReadonlySet<string> = new Set<string>(ERROR_CODES);

/** A failed organization READ of the console (fail closed). */
export function platformOrgReadUnavailable(reason: string, requestId: string): AramoError {
  return new AramoError('ORG_SERVICE_UNAVAILABLE', 'The organization details could not be read. Try again in a moment.', 503, { requestId, details: { reason } });
}

export function platformOrgRefused(refusal: OrgCommandRefusal, requestId: string): AramoError {
  if (!KNOWN_CODES.has(refusal.code)) return platformOrgUnavailable('org_refusal_unknown_code', requestId);
  return new AramoError(refusal.code as PlatformErrorCode, refusal.message, refusal.status, { requestId, details: refusal.details });
}

/** The governed role change through org-service's command (H2); its answer is the apply outcome. */
export function commercialRoleChangeCommandOf(commands: OrgPlatformCommands): CommercialRoleChangeCommand {
  return {
    apply: async ({ actor, change_request_id, ctx, request_id }) => {
      const r = await commands.applyCommercialRoleChange({
        change_request_id,
        actor: { user_id: actor.user_id, actor_kind: actor.actor_kind },
        correlation_id: ctx.correlation_id,
        request_id,
      });
      return { applied: r.applied, reason: r.reason, detail: r.detail };
    },
  };
}

/**
 * D-7(b) — the CCP commercial console's organization facts (libs/subscription COMMERCIAL_ORG_DIRECTORY) through the
 * operator console's org-service reads: tenant facts and user names for decoration and the tenant kind / status /
 * existence checks, and the live operator roster (typed divergence PU-DV-3: no FOR SHARE across services).
 */
export function commercialOrgDirectoryOf(console: OrgPlatformConsole): CommercialOrgDirectory {
  return {
    tenants: async (ids) => new Map((await console.tenantsByIds(ids)).map((t) => [t.tenant_id, { tenant_id: t.tenant_id, name: t.name, slug: t.slug, kind: t.kind, status: t.status }])),
    users: async (ids) => new Map((await console.usersByIds(ids)).map((u) => [u.user_id, { user_id: u.user_id, email: u.email, display_name: u.display_name }])),
    operators: async (q) => (await console.operators({ tenant_id: q.platform_tenant_id, user_ids: q.user_ids })).operators,
    platformRoles: platformRolesOf(console),
  };
}

/**
 * D-7(b) R-6 — the platform-role reads platform-admin's CCP paths need, from org-service's live operator roster (the
 * same signed read as `operators`): the create-time ROLE_GRANT / ROLE_REVOKE target check and the roster's
 * last-owner flag. Typed divergence FX-DV-1: the roster lists an active User's active platform membership with at
 * least one ACTIVE role, so a member holding no active role reads as not a platform member here (refused at create);
 * the authoritative re-check runs at apply inside org-service, in-process. The role writes and the bootstrap are
 * org-service's commands only: refused here (fail closed).
 */
export function platformRolesOf(console: OrgPlatformConsole): CommercialPlatformRoles {
  const roster = async (tenant_id: string, user_ids: readonly string[] | null) => (await console.operators({ tenant_id, user_ids })).operators;
  const refused = (method: keyof CommercialPlatformRoles) => async (): Promise<never> => {
    throw new CommercialOrgDirectoryMethodUnavailableError('platform-admin', method);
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
      provide: ORG_PLATFORM_COMMANDS,
      useFactory: (): OrgPlatformCommands =>
        new OrgPlatformCommandsHttpClient({
          unavailable: platformOrgUnavailable,
          refused: platformOrgRefused,
          onFailure: (what, reason) => new Logger('OrgPlatformCommands').warn(`organization ${what} failed: ${reason}`),
        }),
    },
    // The operator invite's same-tenant role reconcile: roles/replace, caller policy `platform`.
    {
      provide: ORG_IDENTITY_COMMANDS,
      useFactory: (): OrgIdentityCommands =>
        new OrgIdentityCommandsHttpClient({
          caller: 'platform',
          unavailable: platformOrgUnavailable,
          refused: platformOrgRefused,
          onFailure: (what, reason) => new Logger('OrgIdentityCommands').warn(`organization ${what} failed: ${reason}`),
        }),
    },
    { provide: COMMERCIAL_ROLE_CHANGE_COMMAND, useFactory: commercialRoleChangeCommandOf, inject: [ORG_PLATFORM_COMMANDS] },
    // D-7(b) (LOCKED) R-3 + D-7 (a) — the console's organization READS: org-service's /internal/org/platform/* routes
    // (caller platform, never cached, fail closed 503 ORG_SERVICE_UNAVAILABLE; refusals re-raised unchanged).
    {
      provide: ORG_PLATFORM_CONSOLE,
      useFactory: (): OrgPlatformConsole =>
        new OrgPlatformConsoleHttpClient({
          unavailable: platformOrgReadUnavailable,
          refused: platformOrgRefused,
          onFailure: (what, reason) => new Logger('OrgPlatformConsole').warn(`organization ${what} failed: ${reason}`),
        }),
    },
    { provide: COMMERCIAL_ORG_DIRECTORY, useFactory: commercialOrgDirectoryOf, inject: [ORG_PLATFORM_CONSOLE] },
  ],
  exports: [ORG_PLATFORM_COMMANDS, ORG_IDENTITY_COMMANDS, COMMERCIAL_ROLE_CHANGE_COMMAND, ORG_PLATFORM_CONSOLE, COMMERCIAL_ORG_DIRECTORY],
})
export class PlatformOrgCommandsModule {}

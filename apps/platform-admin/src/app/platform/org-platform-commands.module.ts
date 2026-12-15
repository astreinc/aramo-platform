import { Global, Logger, Module } from '@nestjs/common';
import { AramoError, ERROR_CODES } from '@aramo/common';
import {
  ORG_IDENTITY_COMMANDS,
  ORG_PLATFORM_COMMANDS,
  OrgIdentityCommandsHttpClient,
  OrgPlatformCommandsHttpClient,
  type OrgCommandRefusal,
  type OrgIdentityCommands,
  type OrgPlatformCommands,
} from '@aramo/org-connections';
import { COMMERCIAL_ROLE_CHANGE_COMMAND, type CommercialRoleChangeCommand } from '@aramo/subscription';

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
  ],
  exports: [ORG_PLATFORM_COMMANDS, ORG_IDENTITY_COMMANDS, COMMERCIAL_ROLE_CHANGE_COMMAND],
})
export class PlatformOrgCommandsModule {}

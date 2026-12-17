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

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 + D-7 (a) (no operator exception) — every
// organization write of the operator console is an org-service command (signed aramo-org-s2s-v2 as `platform`,
// ORG_S2S_KEY_PLATFORM, never retried). @Global so every platform module receives the same bindings.
// (The governed CCP role change is no longer applied from here: COMMERCE-OWNER-1 S4c/S4d — the console calls
// commerce-service, which commits it and calls org-service's roles/replace, governed platform mode.)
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
  ],
  exports: [ORG_PLATFORM_COMMANDS, ORG_IDENTITY_COMMANDS, ORG_PLATFORM_CONSOLE],
})
export class PlatformOrgCommandsModule {}

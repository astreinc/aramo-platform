import type { Provider } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { ORG_PLATFORM_COMMANDS, type OrgPlatformCommands } from '@aramo/org-connections';

import { identityOwnerRef, type IdentityOwnerRef } from '../identity-owner-ref.testing.js';
import type { InProcessAuthorizationOverridable } from '../authorization/in-process-resolver.testing.js';
import { SEAT_LIMIT_PORT, type SeatLimitPort } from '../tenant-user/seat-limit.port.js';

import { OrgPlatformIdentityCommandsService } from './org-platform-identity-commands.service.js';

// TEST SUPPORT ONLY — Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 + D-7 (a).
//
// platform-admin binds ORG_PLATFORM_COMMANDS to org-service's signed commands (OrgPlatformCommandsHttpClient,
// caller `platform`). A spec that boots platform-admin's AppModule against a seeded identity database, with no
// org-service to call, overrides the token with THIS: the same OrgPlatformIdentityCommandsService org-service's
// command controllers call, resolved lazily from the app graph (IdentityCoreModule), with the app's seat-limit
// port when one is bound (org-service binds SignSeatLimitAdapter). The commercial commands (role change,
// platform-owner bootstrap) are not identity's: a spec that needs the role-change apply binds
// COMMERCIAL_ROLE_CHANGE_COMMAND itself (libs/subscription/src/lib/commercial/in-process-role-change.testing.ts).
//
// Interim: the S7 shared contract fake (libs/common/src/lib/testing/, directive R-8) replaces this.

class LazyInProcessPlatformCommands implements OrgPlatformCommands {
  private inner: OrgPlatformIdentityCommandsService | undefined;
  private seat: SeatLimitPort | undefined | null = null;

  constructor(private readonly ref: IdentityOwnerRef) {}

  private get c(): OrgPlatformIdentityCommandsService {
    if (this.inner === undefined) {
      const found: OrgPlatformIdentityCommandsService | undefined = this.ref.get(OrgPlatformIdentityCommandsService, { strict: false });
      if (found === undefined) throw new Error('OrgPlatformIdentityCommandsService is not in the application graph (IdentityCoreModule)');
      this.inner = found;
    }
    return this.inner;
  }

  private get seatLimit(): SeatLimitPort | undefined {
    if (this.seat === null) {
      try {
        this.seat = this.ref.get<SeatLimitPort>(SEAT_LIMIT_PORT, { strict: false });
      } catch {
        this.seat = undefined;
      }
    }
    return this.seat ?? undefined;
  }

  applyCommercialRoleChange: OrgPlatformCommands['applyCommercialRoleChange'] = async () => {
    throw new Error('the commercial role change is not an identity command (bind COMMERCIAL_ROLE_CHANGE_COMMAND in the spec)');
  };
  bootstrapPlatformOwner: OrgPlatformCommands['bootstrapPlatformOwner'] = async () => {
    throw new Error('the platform-owner bootstrap is not an identity command');
  };
  provisionTenant: OrgPlatformCommands['provisionTenant'] = (req) => this.c.provisionTenant(req);
  deactivateTenant: OrgPlatformCommands['deactivateTenant'] = (req) => this.c.deactivateTenant(req);
  transitionTenantLifecycle: OrgPlatformCommands['transitionTenantLifecycle'] = (req) => this.c.transitionTenantLifecycle(req);
  setTenantSubdomain: OrgPlatformCommands['setTenantSubdomain'] = (req) => this.c.setTenantSubdomain(req);
  recordOwnerInviteSent: OrgPlatformCommands['recordOwnerInviteSent'] = (req) => this.c.recordOwnerInviteSent(req);
  createUser: OrgPlatformCommands['createUser'] = (req) => this.c.createUser(req, this.seatLimit);
  rejectCrossTenantInvitation: OrgPlatformCommands['rejectCrossTenantInvitation'] = (req) => this.c.rejectCrossTenantInvitation(req);
  releaseDomainClaim: OrgPlatformCommands['releaseDomainClaim'] = (req) => this.c.releaseDomainClaim(req);
  promoteDomainClaim: OrgPlatformCommands['promoteDomainClaim'] = (req) => this.c.promoteDomainClaim(req);
  grantDomainException: OrgPlatformCommands['grantDomainException'] = (req) => this.c.grantDomainException(req);
  revokeDomainException: OrgPlatformCommands['revokeDomainException'] = (req) => this.c.revokeDomainException(req);
}

/** TEST SUPPORT ONLY — overrides ORG_PLATFORM_COMMANDS with the in-process owner commands (caller `platform`). */
export function withInProcessOrgPlatformCommands<B extends InProcessAuthorizationOverridable<B>>(builder: B): B {
  return builder.overrideProvider(ORG_PLATFORM_COMMANDS).useFactory({
    factory: async (ref: ModuleRef) => new LazyInProcessPlatformCommands(await identityOwnerRef(ref)),
    inject: [ModuleRef],
  });
}

/** TEST SUPPORT ONLY — the same binding as a provider, for a slim spec module that does not bind the token at all. */
export function inProcessOrgPlatformCommandsProvider(): Provider {
  return { provide: ORG_PLATFORM_COMMANDS, useFactory: async (ref: ModuleRef) => new LazyInProcessPlatformCommands(await identityOwnerRef(ref)), inject: [ModuleRef] };
}

import type { Provider } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { ORG_IDENTITY_COMMANDS, type OrgIdentityCommands, type OrgS2sProductCaller } from '@aramo/org-connections';

import { identityOwnerRef, type IdentityOwnerRef } from '../identity-owner-ref.testing.js';
import type { InProcessAuthorizationOverridable } from '../authorization/in-process-resolver.testing.js';

import { OrgIdentityCommandsService } from './org-identity-commands.service.js';

// TEST SUPPORT ONLY — Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 / S3.
//
// The services other than org-service bind ORG_IDENTITY_COMMANDS to org-service's command contracts
// (OrgIdentityCommandsHttpClient, signed as the service's own caller). A spec that boots one of those
// AppModules against a seeded identity database, with no org-service to call, overrides the token with
// THIS: the same OrgIdentityCommandsService org-service's command controllers call, resolved lazily from
// the app graph (IdentityCoreModule), with the app's caller id passed exactly as the org-service guard
// passes the verified caller. The answers (and refusals) are the endpoint's for the same rows.
//
// Interim: the S7 shared contract fake (libs/common/src/lib/testing/, directive R-8) replaces this and the
// seeded identity tables these specs use.

class LazyInProcessCommands implements OrgIdentityCommands {
  private inner: OrgIdentityCommandsService | undefined;

  constructor(
    private readonly ref: IdentityOwnerRef,
    private readonly caller: OrgS2sProductCaller,
  ) {}

  private get c(): OrgIdentityCommandsService {
    if (this.inner === undefined) {
      const found: OrgIdentityCommandsService | undefined = this.ref.get(OrgIdentityCommandsService, { strict: false });
      if (found === undefined) throw new Error('OrgIdentityCommandsService is not in the application graph (IdentityCoreModule)');
      this.inner = found;
    }
    return this.inner;
  }

  replaceRoles: OrgIdentityCommands['replaceRoles'] = (req) => this.c.replaceRoles(this.caller, req);
  signCustomRoles: OrgIdentityCommands['signCustomRoles'] = (q) => this.c.signCustomRoles(q);
  signCustomRoleMembers: OrgIdentityCommands['signCustomRoleMembers'] = (q) => this.c.signCustomRoleMembers(q);
  createSignCustomRole: OrgIdentityCommands['createSignCustomRole'] = (req) => this.c.createSignCustomRole(req);
  updateSignCustomRole: OrgIdentityCommands['updateSignCustomRole'] = (req) => this.c.updateSignCustomRole(req);
  deleteSignCustomRole: OrgIdentityCommands['deleteSignCustomRole'] = (req) => this.c.deleteSignCustomRole(req);
  assignSignCustomRole: OrgIdentityCommands['assignSignCustomRole'] = (req) => this.c.assignSignCustomRole(req);
  unassignSignCustomRole: OrgIdentityCommands['unassignSignCustomRole'] = (req) => this.c.unassignSignCustomRole(req);
  lockBillingRegion: OrgIdentityCommands['lockBillingRegion'] = (req) => this.c.lockBillingRegion(this.caller, req);
}

/** TEST SUPPORT ONLY — overrides ORG_IDENTITY_COMMANDS with the in-process owner commands, as `caller`. */
export function withInProcessOrgIdentityCommands<B extends InProcessAuthorizationOverridable<B>>(builder: B, caller: OrgS2sProductCaller): B {
  return builder.overrideProvider(ORG_IDENTITY_COMMANDS).useFactory({
    factory: async (ref: ModuleRef) => new LazyInProcessCommands(await identityOwnerRef(ref), caller),
    inject: [ModuleRef],
  });
}

/** TEST SUPPORT ONLY — the same binding as a provider, for a slim spec module that does not bind the token at all. */
export function inProcessOrgIdentityCommandsProvider(caller: OrgS2sProductCaller): Provider {
  return { provide: ORG_IDENTITY_COMMANDS, useFactory: async (ref: ModuleRef) => new LazyInProcessCommands(await identityOwnerRef(ref), caller), inject: [ModuleRef] };
}

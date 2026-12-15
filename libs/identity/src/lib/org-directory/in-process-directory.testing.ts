import { ModuleRef } from '@nestjs/core';
import { ORG_IDENTITY_DIRECTORY, type OrgIdentityDirectory } from '@aramo/org-connections';

import { identityOwnerRef, type IdentityOwnerRef } from '../identity-owner-ref.testing.js';
import type { InProcessAuthorizationOverridable } from '../authorization/in-process-resolver.testing.js';

import { OrgIdentityReadsService } from './org-identity-reads.service.js';

// TEST SUPPORT ONLY — Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 / S2.
//
// The services other than org-service bind ORG_IDENTITY_DIRECTORY to org-service's read contracts
// (OrgIdentityDirectoryHttpClient). A spec that boots one of those AppModules against a seeded identity
// database, with no org-service to call, overrides the token with THIS: the same OrgIdentityReadsService
// org-service serves the contracts from, resolved lazily from the app graph (IdentityCoreModule). The
// answers are the contracts' answers for the same rows.
//
// Interim: the S7 shared contract fake (libs/common/src/lib/testing/, directive R-8) replaces this and the
// seeded identity tables these specs use.

class LazyInProcessDirectory implements OrgIdentityDirectory {
  private inner: OrgIdentityReadsService | undefined;

  constructor(private readonly ref: IdentityOwnerRef) {}

  private get d(): OrgIdentityReadsService {
    if (this.inner === undefined) {
      const found: OrgIdentityReadsService | undefined = this.ref.get(OrgIdentityReadsService, { strict: false });
      if (found === undefined) throw new Error('OrgIdentityReadsService is not in the application graph (IdentityCoreModule)');
      this.inner = found;
    }
    return this.inner;
  }

  user: OrgIdentityDirectory['user'] = (q) => this.d.user(q);
  users: OrgIdentityDirectory['users'] = (q) => this.d.users(q);
  userByEmail: OrgIdentityDirectory['userByEmail'] = (q) => this.d.userByEmail(q);
  tenant: OrgIdentityDirectory['tenant'] = (q) => this.d.tenant(q);
  tenantBySlug: OrgIdentityDirectory['tenantBySlug'] = (q) => this.d.tenantBySlug(q);
  membership: OrgIdentityDirectory['membership'] = (q) => this.d.membership(q);
  tenantUsers: OrgIdentityDirectory['tenantUsers'] = (q) => this.d.tenantUsers(q);
  seats: OrgIdentityDirectory['seats'] = (q) => this.d.seats(q);
  idpPolicy: OrgIdentityDirectory['idpPolicy'] = (q) => this.d.idpPolicy(q);
  visibility: OrgIdentityDirectory['visibility'] = (q) => this.d.visibility(q);
  teams: OrgIdentityDirectory['teams'] = (q) => this.d.teams(q);
  me: OrgIdentityDirectory['me'] = (q) => this.d.me(q);
  accountHolders: OrgIdentityDirectory['accountHolders'] = (q) => this.d.accountHolders(q);
}

/** TEST SUPPORT ONLY — overrides ORG_IDENTITY_DIRECTORY with the in-process owner reads. */
export function withInProcessOrgIdentityDirectory<B extends InProcessAuthorizationOverridable<B>>(builder: B): B {
  return builder.overrideProvider(ORG_IDENTITY_DIRECTORY).useFactory({
    factory: async (ref: ModuleRef) => new LazyInProcessDirectory(await identityOwnerRef(ref)),
    inject: [ModuleRef],
  });
}

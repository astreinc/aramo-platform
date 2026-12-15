import { ModuleRef } from '@nestjs/core';
import { ORG_SIGN_RETENTION_DIRECTORY, type OrgSignRetentionDirectory } from '@aramo/org-connections';

import { identityOwnerRef, type IdentityOwnerRef } from '../identity-owner-ref.testing.js';
import type { InProcessAuthorizationOverridable } from '../authorization/in-process-resolver.testing.js';

import { OrgSignRetentionReadsService } from './org-sign-retention-reads.service.js';

// TEST SUPPORT ONLY — Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 / S5.
//
// sign-service binds ORG_SIGN_RETENTION_DIRECTORY to org-service's legal-hold and lifecycle reads
// (OrgSignRetentionDirectoryHttpClient, signed as `sign`). A spec that boots sign-service's AppModule against
// a seeded identity database, with no org-service to call, overrides the token with THIS: the same
// OrgSignRetentionReadsService org-service's controllers call, resolved lazily from the app graph
// (IdentityCoreModule). The answers are the endpoint's answers for the same rows.
//
// Interim: the S7 shared contract fake (libs/common/src/lib/testing/, directive R-8) replaces this.

class LazyInProcessSignRetention implements OrgSignRetentionDirectory {
  private inner: OrgSignRetentionReadsService | undefined;

  constructor(private readonly ref: IdentityOwnerRef) {}

  private get d(): OrgSignRetentionReadsService {
    if (this.inner === undefined) {
      const found: OrgSignRetentionReadsService | undefined = this.ref.get(OrgSignRetentionReadsService, { strict: false });
      if (found === undefined) throw new Error('OrgSignRetentionReadsService is not in the application graph (IdentityCoreModule)');
      this.inner = found;
    }
    return this.inner;
  }

  tenantsUnderLegalHold: OrgSignRetentionDirectory['tenantsUnderLegalHold'] = () => this.d.tenantsUnderLegalHold();
  usersLifecycle: OrgSignRetentionDirectory['usersLifecycle'] = (q) => this.d.usersLifecycle(q);
}

/** TEST SUPPORT ONLY — overrides ORG_SIGN_RETENTION_DIRECTORY with the in-process owner reads. */
export function withInProcessOrgSignRetention<B extends InProcessAuthorizationOverridable<B>>(builder: B): B {
  return builder.overrideProvider(ORG_SIGN_RETENTION_DIRECTORY).useFactory({
    factory: async (ref: ModuleRef) => new LazyInProcessSignRetention(await identityOwnerRef(ref)),
    inject: [ModuleRef],
  });
}

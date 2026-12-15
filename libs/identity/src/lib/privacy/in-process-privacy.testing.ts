import { ModuleRef } from '@nestjs/core';
import { ORG_PRIVACY_REQUESTS, type OrgPrivacyRequests } from '@aramo/org-connections';

import { identityOwnerRef, type IdentityOwnerRef } from '../identity-owner-ref.testing.js';
import type { InProcessAuthorizationOverridable } from '../authorization/in-process-resolver.testing.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { inProcessAuthSignInLinks } from '../testing-support-auth-sign-in-links.testing.js';
import { TenantEntitlementReader } from '../tenant-entitlement-reader.service.js';
import { TenantService } from '../tenant.service.js';

import { OrgPrivacyService, type OrgPrivacyCaller, type PrivacySignInLinks } from './org-privacy.service.js';
import { PrivacyRequestService } from './privacy-request.service.js';
import { PrivacySubjectService } from './privacy-subject.service.js';

// TEST SUPPORT ONLY — Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED D-8 + PO ruling H1.
//
// sign-service and platform-admin bind ORG_PRIVACY_REQUESTS to org-service's privacy contracts
// (OrgPrivacyRequestsHttpClient). A spec that boots one of those AppModules against a seeded identity
// database, with no org-service (and no auth-service) to call, overrides the token with THIS: the same
// OrgPrivacyService org-service's privacy controller calls, built lazily from the app graph
// (IdentityCoreModule), with the app's caller id passed exactly as the org-service guard passes the
// verified caller, and auth-service's sign-in link operations answered by the same statements auth-service's
// link store runs (inProcessAuthSignInLinks, on the test database's auth_storage tables). Interim: the S7 shared contract fake replaces it.

class LazyInProcessPrivacy {
  private inner: OrgPrivacyService | undefined;

  constructor(
    private readonly ref: IdentityOwnerRef,
    private readonly caller: OrgPrivacyCaller,
  ) {}

  private get p(): OrgPrivacyService {
    if (this.inner === undefined) {
      const get = <T>(t: new (...a: never[]) => T): T => {
        const found = this.ref.get(t, { strict: false }) as T | undefined;
        if (found === undefined) throw new Error(`${t.name} is not in the application graph (IdentityCoreModule)`);
        return found;
      };
      const auth = inProcessAuthSignInLinks(get(PrismaService));
      const links: PrivacySignInLinks = {
        removeForUser: async (q) => ({ user_id: q.user_id, ...(await auth.removeAllForUser(q.user_id)) }),
        facts: async (q) => ({ user_id: q.user_id, ...(await auth.retirementFacts(q.user_id, q.emails)) }),
      };
      this.inner = new OrgPrivacyService(get(PrivacyRequestService), get(PrivacySubjectService), get(TenantService), get(TenantEntitlementReader), links);
    }
    return this.inner;
  }

  readonly port: OrgPrivacyRequests = {
    create: (q) => this.p.create(this.caller, q),
    transition: (q) => this.p.transition(this.caller, q),
    recordEvent: (q) => this.p.recordEvent(this.caller, q),
    assign: (q) => this.p.assign(this.caller, q),
    find: (q) => this.p.find(this.caller, q),
    list: (q) => this.p.list(this.caller, q),
    events: (q) => this.p.events(q),
    executionAttempts: (q) => this.p.executionAttempts(q),
    contact: (q) => this.p.contact(q),
    availability: async () => this.p.availability(),
    proofCount: (q) => this.p.proofCount(q),
    issueProof: (q) => this.p.issueProof(q),
    consumeProof: (q) => this.p.consumeProof(q),
    subject: (q) => this.p.subject(q),
    dependencies: (q) => this.p.dependencies(q),
    closeTenant: (q) => this.p.closeTenant(q),
    retireAccount: (q) => this.p.retireAccount(q),
  };
}

/** TEST SUPPORT ONLY — overrides ORG_PRIVACY_REQUESTS with the in-process owner commands, as `caller`. */
export function withInProcessOrgPrivacy<B extends InProcessAuthorizationOverridable<B>>(builder: B, caller: OrgPrivacyCaller): B {
  return builder.overrideProvider(ORG_PRIVACY_REQUESTS).useFactory({
    factory: async (ref: ModuleRef) => new LazyInProcessPrivacy(await identityOwnerRef(ref), caller).port,
    inject: [ModuleRef],
  });
}

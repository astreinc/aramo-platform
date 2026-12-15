import { ModuleRef } from '@nestjs/core';

import type { InProcessAuthorizationOverridable } from '../authorization/in-process-resolver.testing.js';
import { IdentityRepository } from '../identity.repository.js';

import { PERSONAL_SIGNUP_SIGN_IN_LINKS, type PersonalSignupSignInLinks } from './personal-signup.ports.js';

// TEST SUPPORT ONLY — Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED D-5 (a).
//
// org-service binds PERSONAL_SIGNUP_SIGN_IN_LINKS to auth-service's signed sign-in link facts
// (AuthSignInLinksHttpClient, caller org). A spec that boots org-service's AppModule (or builds the signup
// store directly) against a seeded identity database, with no auth-service to call, binds THIS instead: the
// link count auth-service's facts route answers, computed by the same IdentityRepository method auth-service's
// link store calls (signInLinkFacts). Interim: the S7 shared contract fake replaces it.

/** The in-process answer of auth-service's facts route (the `links` count), from the given repository. */
export function inProcessPersonalSignupSignInLinks(repo: Pick<IdentityRepository, 'signInLinkFacts'>): PersonalSignupSignInLinks {
  return { linkCount: async (user_id) => (await repo.signInLinkFacts(user_id, [])).links };
}

/** TEST SUPPORT ONLY — overrides PERSONAL_SIGNUP_SIGN_IN_LINKS with the in-process link count. */
export function withInProcessPersonalSignupSignInLinks<B extends InProcessAuthorizationOverridable<B>>(builder: B): B {
  return builder.overrideProvider(PERSONAL_SIGNUP_SIGN_IN_LINKS).useFactory({
    factory: (ref: ModuleRef) => {
      let repo: IdentityRepository | undefined;
      return inProcessPersonalSignupSignInLinks({
        signInLinkFacts: (user_id, emails) => {
          repo ??= ref.get(IdentityRepository, { strict: false });
          if (repo === undefined) throw new Error('IdentityRepository is not in the application graph (IdentityCoreModule)');
          return repo.signInLinkFacts(user_id, emails);
        },
      });
    },
    inject: [ModuleRef],
  });
}

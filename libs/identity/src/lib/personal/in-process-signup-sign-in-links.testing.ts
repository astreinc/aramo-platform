import { ModuleRef } from '@nestjs/core';
import { PERSONAL_SIGNUP_SIGN_IN_LINKS, type PersonalSignupSignInLinks } from '@aramo/identity-contracts';

import { PrismaService } from '../prisma/prisma.service.js';
import { inProcessAuthSignInLinks, type InProcessAuthSignInLinks } from '../testing-support-auth-sign-in-links.testing.js';

// TEST SUPPORT ONLY — Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED D-5 (a).
//
// org-service binds PERSONAL_SIGNUP_SIGN_IN_LINKS to auth-service's signed sign-in link facts
// (AuthSignInLinksHttpClient, caller org). A spec that boots org-service's AppModule (or builds the signup
// store directly) against a seeded identity database, with no auth-service to call, binds THIS instead: the
// link count auth-service's facts route answers, computed by the same statements auth-service's link store runs
// (inProcessAuthSignInLinks, on the test database; the tables are in auth_storage since S4b part 2).
// org-service's own specs keep it (the owner's database; consumer specs use the @aramo/common contract fake).

/** The in-process answer of auth-service's facts route (the `links` count), from the given repository. */
export function inProcessPersonalSignupSignInLinks(links: Pick<InProcessAuthSignInLinks, 'retirementFacts'>): PersonalSignupSignInLinks {
  return { linkCount: async (user_id) => (await links.retirementFacts(user_id, [])).links };
}

/** The structural slice of @nestjs/testing's TestingModuleBuilder this helper uses. */
interface Overridable<B> {
  overrideProvider(token: unknown): { useFactory(options: { factory: (...args: never[]) => unknown; inject?: unknown[] }): B };
}

/** TEST SUPPORT ONLY — overrides PERSONAL_SIGNUP_SIGN_IN_LINKS with the in-process link count. */
export function withInProcessPersonalSignupSignInLinks<B extends Overridable<B>>(builder: B): B {
  return builder.overrideProvider(PERSONAL_SIGNUP_SIGN_IN_LINKS).useFactory({
    factory: (ref: ModuleRef) => {
      let links: InProcessAuthSignInLinks | undefined;
      return inProcessPersonalSignupSignInLinks({
        retirementFacts: (user_id, emails) => {
          if (links === undefined) {
            const prisma = ref.get(PrismaService, { strict: false }) as PrismaService | undefined;
            if (prisma === undefined) throw new Error('PrismaService is not in the application graph (IdentityCoreModule)');
            links = inProcessAuthSignInLinks(prisma);
          }
          return links.retirementFacts(user_id, emails);
        },
      });
    },
    inject: [ModuleRef],
  });
}

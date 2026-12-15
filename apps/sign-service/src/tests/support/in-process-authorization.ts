import {
  withInProcessEffectiveAuthorization,
  withInProcessOrgIdentityCommands,
  withInProcessOrgIdentityDirectory,
  withInProcessOrgPrivacy,
  withInProcessOrgSignRetention,
  type InProcessAuthorizationOverridable,
} from '@aramo/identity';

import { SIGN_CURRENT_AUTHORIZATION } from '../../app/integrations/user-grant-token.service.js';

// D-7(b) (LOCKED) S1 — sign-service's resolver-override harness (interim; the S7 shared contract fake
// replaces it). sign-service resolves authorization through org-service's endpoint; a spec that boots the
// AppModule against a seeded identity database overrides both resolver bindings (the JwtAuthGuard port and
// the delegated-grant refresh's SIGN_CURRENT_AUTHORIZATION) with the in-process resolver org-service runs
// behind that endpoint. Sign config: no portal sessions.
//
// D-7(b) S2 (R-3) — and ORG_IDENTITY_DIRECTORY (users, tenants, memberships, roster, seats) with the
// in-process owner reads org-service answers the read contracts from (OrgIdentityReadsService).
//
// D-7(b) S3a (R-4) — and ORG_IDENTITY_COMMANDS (roles/replace, the Sign custom roles) with the in-process
// owner commands org-service's command controllers call (OrgIdentityCommandsService), as caller `sign`.
//
// D-7(b) D-8 + H1 — and ORG_PRIVACY_REQUESTS (privacy records, subject, retirement) with the in-process
// OrgPrivacyService org-service's privacy controller calls, as caller `sign`.
//
// D-7(b) S5 (R-6) — and ORG_SIGN_RETENTION_DIRECTORY (legal holds, user lifecycle) with the in-process owner
// reads org-service answers them from (OrgSignRetentionReadsService).
export function withSignInProcessAuthorization<B extends InProcessAuthorizationOverridable<B>>(
  builder: B,
): B {
  return withInProcessOrgSignRetention(
    withInProcessOrgPrivacy(
      withInProcessOrgIdentityCommands(
        withInProcessOrgIdentityDirectory(
          withInProcessEffectiveAuthorization(
            builder,
            { portalScopes: [], scopeCacheTtlSeconds: 300 },
            [SIGN_CURRENT_AUTHORIZATION],
          ),
        ),
        'sign',
      ),
      'sign',
    ),
  );
}

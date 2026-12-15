import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';

import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { Test, type TestingModule } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import type { NextFunction, Request, Response } from 'express';
import { v7 as uuidv7 } from 'uuid';
import { Verifier } from '@pact-foundation/pact';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { EffectiveAuthorizationResolverModule } from '@aramo/auth';
import { InMemoryOrgService, RequestIdMiddleware } from '@aramo/common';
import { filterScopesForConsumer } from '@aramo/identity-contracts';
import { AuthServiceModule, SIGN_IN_LINK_STORE, type SignInLinkStore } from '@aramo/auth-service';
import { ORG_SIGN_IN_DIRECTORY } from '@aramo/org-connections';
import {
  AUTH_S2S_CALLER_HEADER,
  AUTH_S2S_SIGNATURE_HEADER,
  AUTH_S2S_TIMESTAMP_HEADER,
  signAuthServiceRequest,
  type AuthS2sCaller,
} from '@aramo/auth-connections';
import {
  CognitoVerifierService,
  JwtIssuerService,
  NATIVE_CODE_EXCHANGE,
  NATIVE_REFRESH_CONSUMER,
  PORTAL_SESSION_SCOPES,
} from '@aramo/auth-core';
import { NativeDeviceSessionService } from '@aramo/auth-storage';

import { generateTestKeyPair } from './auth-helpers.js';
import { stateHandlers } from './state-handlers.js';
import {
  PACT_NATIVE_BEARER,
  PACT_NATIVE_CLIENT_ID,
  PACT_NATIVE_CODE,
  PACT_NATIVE_NONCE,
  PACT_NATIVE_REFRESH,
  PACT_NATIVE_VERIFIER,
  PactFakeCognito,
  sha256Base64Url,
} from './support/native-auth-states.js';

// PR-M0R-1 Pact provider verifier.
//
// Per PR-M0R-1 Directive Amendment v1.0 §2.1: verifies against
// apps/auth-service test instance (NOT apps/ats-service). The 6 auth endpoints
// are served by apps/auth-service per Architecture v2.1 §1.1 + §2.1.
//
// Per directive §4: starts apps/auth-service against a test database.
// Per amendment §2.3: state setup happens via test fixtures + auth-helpers,
// not via apps/ats-service invocation.
//
// Per directive §11 inter-stage verification gates, this verifier exits 0
// when all interactions in the consumer pact verify against the running
// auth-service test instance.
//
// Run condition: gated on ARAMO_RUN_PACT_PROVIDER=1 so it does NOT execute
// during `npm test` (which runs unit tests across all libs). Invoke
// explicitly via `npm run pact:provider` or the Nx `pact-verify` target.

const ROOT = resolve(__dirname, '../../..');
// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-7 / R-8 (S7) — auth-service reads no identity
// table: every organization fact of a sign-in comes from org-service's sign-in contracts (ORG_SIGN_IN_DIRECTORY)
// and its authorization endpoint, both bound below to ONE in-memory org contract fake. The database carries
// auth-service's own schema (auth_storage) only; no identity migration is applied.
const AUTH_STORAGE_MIGRATION = resolve(
  ROOT,
  'libs/auth-storage/prisma/migrations/20260512100000_init_auth_storage/migration.sql',
);
// Auth-Decoupling PR-1 — host auth-profile registry. The booted auth-service now
// SELECTs auth_storage."HostAuthProfile" on host resolution (HostBaseResolver →
// HostAuthProfileService), so the table must exist even when the registry is
// empty (an empty read → fail-open miss → legacy path).
const AUTH_STORAGE_HOST_PROFILE_MIGRATION = resolve(
  ROOT,
  'libs/auth-storage/prisma/migrations/20260719000000_add_host_auth_profile/migration.sql',
);
// AUTH-SIGNIN-1 Amendment M-A1 — native device sessions + the redeemed-code
// ledger (additive: two new auth_storage tables). The booted auth-service writes
// both on the native routes the sign-mobile pact exercises.
const AUTH_STORAGE_NATIVE_DEVICE_SESSIONS_MIGRATION = resolve(
  ROOT,
  'libs/auth-storage/prisma/migrations/20261025120000_native_device_sessions/migration.sql',
);
// AUTH-SIGNIN-1 Amendment A1 — the central sign-in hand-back ledger (additive: one new
// auth_storage table). The booted auth-service's handoff route reads it.
const AUTH_STORAGE_HANDBACK_MIGRATION = resolve(
  ROOT,
  'libs/auth-storage/prisma/migrations/20261129120000_auth_handback_code/migration.sql',
);
// D-7(b) S4b part 2 — the sign-in link tables move to auth_storage (copy / verify / drop of the identity
// tables; empty here). auth-service's account-link adapter reads and writes them there. Applied
// WHOLE-FILE (its move and grant blocks are $$-quoted; splitDdl below is $$-blind).
const AUTH_STORAGE_SIGN_IN_LINKS_MIGRATION = resolve(
  ROOT,
  'libs/auth-storage/prisma/migrations/20261215140000_d7b_sign_in_links_to_auth_storage/migration.sql',
);
const PACT_FILE = resolve(
  ROOT,
  'pact/pacts/auth-service-consumer-aramo-auth-service.json',
);
// AUTH-SIGNIN-1 Amendment M-A1 §5 — the sign-mobile consumer (native auth
// routes), verified by THIS provider but counted separately (its own pact file
// and its own verification below).
const SIGN_MOBILE_PACT_FILE = resolve(
  ROOT,
  'pact/pacts/sign-mobile-aramo-auth-service.json',
);

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED S3b (PO ruling H1) — consumers
// org-service (POST sign-in-links/remove, sign-in-links/facts) and sign-service (GET sign-in-links/idps)
// from pact/consumers/auth-sign-in-links, each its own pact file, verified by THIS provider and
// counted separately. RETURNED SHAPES REGISTERED HERE (engineering law: a new route's returned shape
// is registered with its provider verifier): AuthSignInLinksRemovedV1 { user_id, external_identities,
// external_identity_idps, pending_links } · AuthSignInLinkFactsV1 { user_id, cognito_sub, links,
// shared_identity_users } · AuthSignInIdpsV1 { user_id, idps[] } — from the auth_storage migrations
// listed above (no new migration). The link store is the stubbed SIGN_IN_LINK_STORE below (its DB
// behaviour is covered by libs/identity d7b-sign-in-link-retirement.integration.spec.ts); the STRICT
// production AuthS2sRequestGuard (route caller lists) verifies the re-signed requests.
const ORG_SERVICE_AUTH_PACT_FILE = resolve(ROOT, 'pact/pacts/org-service-aramo-auth-service.json');
const SIGN_SERVICE_AUTH_PACT_FILE = resolve(ROOT, 'pact/pacts/sign-service-aramo-auth-service.json');
// The user the auth-sign-in-links consumer names (AUTH_SIGN_IN_LINKS_PACT_IDS).
const LINKS_PACT_USER_ID = '00000000-0000-7000-8000-0a5100000001';
const LINKS_PACT_EMAIL = 'ada.links@astre.example';
// TEST-ONLY aramo-auth-s2s-v1 keys, one per caller.
const PACT_AUTH_S2S_KEYS: Readonly<Record<AuthS2sCaller, string>> = {
  org: 'pact-test-auth-s2s-key-org',
  sign: 'pact-test-auth-s2s-key-sign',
};

function splitDdl(sql: string): string[] {
  return sql.replace(/--[^\n]*$/gm, '').split(/;\s*\n/);
}

describe.skipIf(process.env['ARAMO_RUN_PACT_PROVIDER'] !== '1')(
  'pact provider verification — aramo-auth-service',
  () => {
    let container: StartedPostgreSqlContainer;
    let app: INestApplication;
    let module: TestingModule;
    let port = 0;
    let fakeCognito: PactFakeCognito;
    let seededDsid: string | null = null;
    let savedEnv: Partial<Record<string, string | undefined>> = {};

    const FIXED_USER_ID = uuidv7();
    const FIXED_TENANT_ID = uuidv7();
    // D-7(b) S7 — the one org contract fake of this verifier (the portal consumer resolves to the fixed set).
    const org = new InMemoryOrgService({ portalScopes: PORTAL_SESSION_SCOPES, consumerScopes: filterScopesForConsumer });

    beforeAll(async () => {
      container = await new PostgreSqlContainer('postgres:17').start();
      const url = container.getConnectionUri();

      // Apply auth-service's own migrations via raw SQL — same pattern as
      // apps/auth-service/src/tests/auth.integration.spec.ts.
      const setup = new Client({ connectionString: url });
      await setup.connect();
      for (const stmt of [
        ...splitDdl(readFileSync(AUTH_STORAGE_MIGRATION, 'utf8')),
        ...splitDdl(readFileSync(AUTH_STORAGE_HOST_PROFILE_MIGRATION, 'utf8')),
        ...splitDdl(readFileSync(AUTH_STORAGE_NATIVE_DEVICE_SESSIONS_MIGRATION, 'utf8')),
        ...splitDdl(readFileSync(AUTH_STORAGE_HANDBACK_MIGRATION, 'utf8')),
      ]) {
        const t = stmt.trim();
        if (t.length === 0) continue;
        await setup.query(t);
      }
      await setup.end();
      const whole = new Client({ connectionString: url });
      await whole.connect();
      await whole.query(readFileSync(AUTH_STORAGE_SIGN_IN_LINKS_MIGRATION, 'utf8'));
      await whole.end();

      const { privatePem, publicPem } = generateTestKeyPair();

      savedEnv = {
        DATABASE_URL: process.env['DATABASE_URL'],
        AUTH_AUDIENCE: process.env['AUTH_AUDIENCE'],
        AUTH_PRIVATE_KEY: process.env['AUTH_PRIVATE_KEY'],
        AUTH_PUBLIC_KEY: process.env['AUTH_PUBLIC_KEY'],
        AUTH_PKCE_STATE_KEY: process.env['AUTH_PKCE_STATE_KEY'],
        AUTH_COGNITO_DOMAIN: process.env['AUTH_COGNITO_DOMAIN'],
        AUTH_COGNITO_CLIENT_ID: process.env['AUTH_COGNITO_CLIENT_ID'],
        AUTH_COGNITO_REDIRECT_URI: process.env['AUTH_COGNITO_REDIRECT_URI'],
        AUTH_REFRESH_GRACE_SECONDS: process.env['AUTH_REFRESH_GRACE_SECONDS'],
        AUTH_ALLOW_INSECURE_COOKIES: process.env['AUTH_ALLOW_INSECURE_COOKIES'],
        AUTH_COGNITO_ISSUER: process.env['AUTH_COGNITO_ISSUER'],
        SIGN_NATIVE_COGNITO_CLIENT_ID: process.env['SIGN_NATIVE_COGNITO_CLIENT_ID'],
        SIGN_NATIVE_REDIRECT_URIS: process.env['SIGN_NATIVE_REDIRECT_URIS'],
        AUTH_S2S_KEY_ORG: process.env['AUTH_S2S_KEY_ORG'],
        AUTH_S2S_KEY_SIGN: process.env['AUTH_S2S_KEY_SIGN'],
      };
      process.env['AUTH_S2S_KEY_ORG'] = PACT_AUTH_S2S_KEYS.org;
      process.env['AUTH_S2S_KEY_SIGN'] = PACT_AUTH_S2S_KEYS.sign;
      process.env['DATABASE_URL'] = url;
      // M-A1 — the native app client (fake Cognito; the default redirect allow-list).
      process.env['SIGN_NATIVE_COGNITO_CLIENT_ID'] = PACT_NATIVE_CLIENT_ID;
      delete process.env['SIGN_NATIVE_REDIRECT_URIS'];
      delete process.env['AUTH_COGNITO_ISSUER'];
      process.env['AUTH_AUDIENCE'] = 'aramo-pact-provider-audience';
      process.env['AUTH_PRIVATE_KEY'] = privatePem;
      process.env['AUTH_PUBLIC_KEY'] = publicPem;
      process.env['AUTH_PKCE_STATE_KEY'] = randomBytes(32).toString('base64url');
      process.env['AUTH_COGNITO_DOMAIN'] = 'auth.example.com';
      process.env['AUTH_COGNITO_CLIENT_ID'] = 'pact-test-client';
      // Inc-3 PR-3.5 (Workstream A) made callback ERRORS a browser NAVIGATION
      // (302 → ${base}/login?error=CODE) instead of JSON. The Pact verifier's
      // HTTP client FOLLOWS 302s (the same reason the /login nominal 302 pact was
      // deferred — see auth.consumer.test.ts), so a redirect here would be
      // followed to a non-existent /login and mismatch. This provider is
      // therefore configured to exercise the callback error's base-independent
      // JSON FALLBACK: no base resolves (the requestFilter below makes the host
      // non-derivable, and the legacy AUTH_COGNITO_REDIRECT_URI origin is
      // neutralized here), so the callback re-throws JSON — exactly the recorded
      // contract (400 VALIDATION_ERROR, reason pkce_state_missing).
      process.env['AUTH_COGNITO_REDIRECT_URI'] = '';
      process.env['AUTH_REFRESH_GRACE_SECONDS'] = '0';
      process.env['AUTH_ALLOW_INSECURE_COOKIES'] = 'true';

      // Import the production AuthServiceModule directly — this brings
      // AramoExceptionFilter (registered via APP_FILTER) so error responses
      // use the locked Phase 5 envelope shape that the consumer pact
      // expects. Overrides isolate the organization facts and the link store.
      fakeCognito = new PactFakeCognito('auth.example.com');
      const nativeVerifier = await fakeCognito.verifier();
      // D-7(b) S7 (R-8) — ONE in-memory org contract fake answers org-service's sign-in contracts
      // (ORG_SIGN_IN_DIRECTORY) and its authorization endpoint (EFFECTIVE_AUTHORIZATION_RESOLVER, the consumer
      // scope policy of @aramo/identity-contracts), seeded with the same pact principal the former stubs
      // returned: one user in one tenant entitled core + ats + sign, holding auth:session:read and one Sign
      // scope (M-A8 §2.4 — a sign / sign_native refresh needs Sign authority), tenant-wide (no site), no
      // pinned sign-in provider.
      org.seedTenant({ tenant_id: FIXED_TENANT_ID, name: 'Pact Provider Tenant', capabilities: ['core', 'ats', 'sign'] });
      org.seedMember({
        tenant_id: FIXED_TENANT_ID,
        user_id: FIXED_USER_ID,
        email: 'pact@aramo.dev',
        display_name: 'Pact Provider User',
        scopes: ['auth:session:read', 'sign:envelope:read'],
      });
      module = await Test.createTestingModule({
        // HF-AUTH-1 — production bootstraps AuthServiceModule via AppModule, which
        // @Global-binds the resolver; importing AuthServiceModule directly here
        // must re-bind it so AuthController (/session) can resolve compact-token
        // scopes server-side — bound to the fake's authorization facade (R-1).
        imports: [AuthServiceModule, EffectiveAuthorizationResolverModule.forRoot(() => org.authorization)],
      })
        .overrideProvider(ORG_SIGN_IN_DIRECTORY)
        .useValue(org.signIn)
        .overrideProvider(SIGN_IN_LINK_STORE)
        .useValue({
          userIdBySubject: async () => FIXED_USER_ID,
          link: async (args: { user_id: string }) => ({ id: 'pact-link', user_id: args.user_id, created: true }),
          recordLinkIdp: async () => undefined,
          recordReturningLinkIdp: async () => false,
          // S3b — the auth-sign-in-links consumer's user has one recorded Google link; everyone else none.
          recordedIdps: async (user_id: string) => (user_id === LINKS_PACT_USER_ID ? ['google'] : []),
          hasUnrecordedLink: async () => false,
          removeAllForUser: async (user_id: string) =>
            user_id === LINKS_PACT_USER_ID
              ? { external_identities: 1, external_identity_idps: 1, pending_links: 0 }
              : { external_identities: 0, external_identity_idps: 0, pending_links: 0 },
          retirementFacts: async (user_id: string) =>
            user_id === LINKS_PACT_USER_ID
              ? { cognito_sub: 'pact-cognito-sub', links: 1, shared_identity_users: 0 }
              : { cognito_sub: null, links: 0, shared_identity_users: 0 },
          // S4b part 2 — the email-proof (sign) and email-matches (org) reads: the links consumer's user
          // holds one Google link proving its email.
          emailProvenAt: async (user_id: string, email: string) =>
            user_id === LINKS_PACT_USER_ID && email.trim().toLowerCase() === LINKS_PACT_EMAIL ? new Date('2026-01-02T03:04:05.000Z') : null,
          usersWithFederatedEmailLink: async (user_ids: readonly string[], email: string) =>
            email.trim().toLowerCase() === LINKS_PACT_EMAIL ? user_ids.filter((u) => u === LINKS_PACT_USER_ID) : [],
        } satisfies SignInLinkStore)
        // M-A1 — the sign-mobile pact. Cognito is a fake behind the exchange port;
        // the ID token is checked by the real verifier against the fake's local
        // key set. The tenant holds `sign` (the org fake); no provider is pinned, so the
        // provider rule admits Google (the pact identity) — org-service's own specs cover the rule.
        .overrideProvider(NATIVE_CODE_EXCHANGE)
        .useValue(fakeCognito)
        .overrideProvider(CognitoVerifierService)
        .useValue(nativeVerifier)
        .compile();

      app = module.createNestApplication();
      app.use(cookieParser());
      // Apply the real RequestIdMiddleware so responses include the
      // X-Request-ID header the consumer pact expects.
      const requestIdMiddleware = new RequestIdMiddleware();
      app.use((req: Request, res: Response, next: NextFunction) =>
        requestIdMiddleware.use(req, res, next),
      );
      await app.init();
      const server = await app.listen(0);
      const address = server.address() as AddressInfo;
      port = address.port;
    }, 180_000);

    afterAll(async () => {
      await app?.close();
      await container?.stop();
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }, 60_000);

    it(
      'verifies all interactions from pact/pacts/auth-service-consumer-aramo-auth-service.json',
      async () => {
        const verifier = new Verifier({
          providerBaseUrl: `http://127.0.0.1:${port}`,
          pactUrls: [PACT_FILE],
          stateHandlers,
          logLevel: 'warn',
          // Rewrite the Host to a reserved, non-derivable value (.invalid, RFC
          // 2606) BEFORE the request reaches the provider. HostBaseResolver then
          // yields derivedBase=null (not localhost/tenant/platform), so together
          // with the neutralized legacy env above, no redirect base resolves and
          // callback errors take their JSON fallback (see the env comment). This
          // affects only host-derivation — the callback is the sole recorded
          // interaction that reads the host.
          requestFilter: (req: Request, _res: Response, next: NextFunction) => {
            req.headers.host = 'pact-provider.invalid';
            next();
          },
        });
        await verifier.verifyProvider();
      },
      120_000,
    );

    // AUTH-SIGNIN-1 Amendment M-A1 §5 — the sign-mobile consumer, verified here
    // and counted separately from auth-service-consumer. State handlers seed the
    // native side through the REAL auth-storage service; the request filter swaps
    // the consumer's placeholder Bearer for a freshly minted native access token
    // of the seeded device session (no Host rewrite: native routes read none).
    it(
      'verifies all interactions from pact/pacts/sign-mobile-aramo-auth-service.json',
      async () => {
        // Raw-SQL resets through a short-lived client on the same database.
        const storage = new Client({ connectionString: container.getConnectionUri() });
        await storage.connect();
        const sessions = module.get(NativeDeviceSessionService);
        const issuer = module.get(JwtIssuerService);
        const resetNative = async (): Promise<void> => {
          await storage.query('DELETE FROM "auth_storage"."NativeDeviceSession"');
          await storage.query('DELETE FROM "auth_storage"."NativeRedeemedCode"');
          await storage.query(`DELETE FROM "auth_storage"."RefreshToken" WHERE "consumer_type" = '${NATIVE_REFRESH_CONSUMER}'`);
          seededDsid = null;
        };
        const verifier = new Verifier({
          providerBaseUrl: `http://127.0.0.1:${port}`,
          pactUrls: [SIGN_MOBILE_PACT_FILE],
          logLevel: 'warn',
          stateHandlers: {
            'no setup required': async () => {
              await resetNative();
            },
            'a native authorization code is redeemable': async () => {
              await resetNative();
              fakeCognito.register(PACT_NATIVE_CODE, PACT_NATIVE_VERIFIER, PACT_NATIVE_NONCE);
            },
            'a native device session exists': async () => {
              await resetNative();
              const created = await sessions.createSession({
                user_id: FIXED_USER_ID,
                tenant_id: FIXED_TENANT_ID,
                consumer_type: 'sign',
                refresh_consumer_type: NATIVE_REFRESH_CONSUMER,
                client_id: PACT_NATIVE_CLIENT_ID,
                installation_id: 'pact-installation-1',
                platform: 'ios',
                app_version: '1.0.0',
                token_hash: sha256Base64Url(PACT_NATIVE_REFRESH),
                expires_at: new Date(Date.now() + 3600 * 1000),
              });
              seededDsid = created.session.id;
            },
          },
          requestFilter: (req: Request, _res: Response, next: NextFunction) => {
            if (req.headers.authorization !== PACT_NATIVE_BEARER || seededDsid === null) {
              next();
              return;
            }
            const dsid = seededDsid;
            void (async () => {
              // The principal's current authorization revision, as org-service holds it (the fake).
              const authz_version = org.authzVersion(FIXED_TENANT_ID, FIXED_USER_ID);
              const token = await issuer.sign({
                sub: FIXED_USER_ID,
                consumer_type: 'sign',
                tenant_id: FIXED_TENANT_ID,
                authz_version,
                client: 'native',
                dsid,
              });
              req.headers.authorization = `Bearer ${token}`;
              next();
            })().catch(next);
          },
        });
        try {
          await verifier.verifyProvider();
        } finally {
          await storage.end();
        }
      },
      120_000,
    );
    // D-7(b) S3b (PO ruling H1) — the auth-sign-in-links consumers (org-service, sign-service), each
    // its own pact file. The recorded aramo-auth-s2s-v1 signature is dynamic: the request filter
    // re-signs caller + method + path + query (body_sha256 stays the recorded, deterministic digest)
    // with the TEST-ONLY key of the declared caller; an unknown caller is left as recorded (refused).
    const authS2sResign = (req: Request, _res: Response, next: NextFunction): void => {
      const declared = req.headers[AUTH_S2S_CALLER_HEADER];
      if (req.headers[AUTH_S2S_SIGNATURE_HEADER] !== undefined && (declared === 'org' || declared === 'sign')) {
        const resigned = signAuthServiceRequest({
          method: req.method,
          url: `http://pact-provider${req.url}`,
          caller: declared,
          secret: PACT_AUTH_S2S_KEYS[declared],
          nowSec: Math.floor(Date.now() / 1000),
        });
        req.headers[AUTH_S2S_TIMESTAMP_HEADER] = resigned[AUTH_S2S_TIMESTAMP_HEADER];
        req.headers[AUTH_S2S_SIGNATURE_HEADER] = resigned[AUTH_S2S_SIGNATURE_HEADER];
      }
      next();
    };
    for (const [name, file] of [
      ['org-service', ORG_SERVICE_AUTH_PACT_FILE],
      ['sign-service', SIGN_SERVICE_AUTH_PACT_FILE],
    ] as const) {
      it(
        `verifies all interactions from pact/pacts/${name}-aramo-auth-service.json`,
        async () => {
          const verifier = new Verifier({
            providerBaseUrl: `http://127.0.0.1:${port}`,
            pactUrls: [file],
            logLevel: 'warn',
            stateHandlers: {
              // The stubbed link store answers for the consumer's user; nothing to seed.
              'a user with sign-in links exists': async () => undefined,
            },
            requestFilter: authS2sResign,
          });
          await verifier.verifyProvider();
        },
        120_000,
      );
    }
  },
);

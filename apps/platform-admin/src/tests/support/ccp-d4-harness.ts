import { randomUUID } from 'node:crypto';

import { Global, Module, RequestMethod, ValidationPipe } from '@nestjs/common';
import { METHOD_METADATA, MODULE_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test, type TestingModule } from '@nestjs/testing';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import cookieParser from 'cookie-parser';
import { SignJWT, exportSPKI, generateKeyPair } from 'jose';
import { Client } from 'pg';
import request from 'supertest';
import { ARAMO_POSTGRES_TEST_IMAGE, type InMemoryOrgService } from '@aramo/common';
import { REQUIRED_SCOPES_KEY } from '@aramo/authorization';
import { BILLING_PROVIDER_READ_PORT, COMMERCIAL_CLOCK, type BillingProviderReadPort, type ProviderInvoiceState, type ProviderPortalConfigurationState, type ProviderSubscriptionState } from '@aramo/commerce-contracts';

import { AppModule } from '../../app/app.module.js';
// eslint-disable-next-line @nx/enforce-module-boundaries -- test-only real-Postgres support shared with the libs/subscription CCP specs (TD-A3-19 precedent; CLAUDE.md "one shared test helper")
import { PLATFORM_TENANT, applyCcpA6Schema } from '../../../../../libs/subscription/src/tests/support/ccp-a3-database.js';
// eslint-disable-next-line @nx/enforce-module-boundaries -- test-only: the real commerce-service in-process (COMMERCE-OWNER-1 S7 R-14)
import { commerceOwnerOrgOverrides, startCommerceOwner } from '../../../../commerce-service/src/testing/commerce-owner.js';

import { addFakeOperator, seedCcpOrg } from './ccp-org-fake.js';
import { newPlatformOrgFake, withPlatformOrgFake } from './org-contract-fake.js';

// CCP-D4 (Aramo-CCP-Program-Build-Directive-v1_0-LOCKED §5.4 row D4) — ONE shared harness for the
// program-level D4 suites (CLAUDE.md: one shared test helper, not N duplicated edits).
//
// It boots the REAL platform-admin AppModule (as main.ts: cookie-parser, the global ValidationPipe)
// on a Postgres testcontainer holding identity + entitlement + metering + EVERY subscription
// migration (applyCcpA6Schema, the same chain the platform-admin Pact provider verifies against).
// D-7(b) (LOCKED) R-8 (S7) — every organization fact is org-service's: the platform-admin org contract
// tokens are bound to ONE shared contract fake (support/org-contract-fake.ts), seeded with the CCP role
// catalog and the operators (support/ccp-org-fake.ts). The real JwtAuthGuard resolves each principal's
// scopes through EFFECTIVE_AUTHORIZATION_RESOLVER (the fake's R-1 RBAC over the seeded roles), the real
// RolesGuard and tier tripwire run, and the real services decide every refusal. Each principal is an
// attested (D9, a subscription row) operator in the platform sentinel tenant. (The governed role change is
// commerce-service's since COMMERCE-OWNER-1 S4c/S4d; its CCP ports reach commerce — the S7 shared commerce
// adapter binds them for this harness.)
//
// Two test seams only:
//   - COMMERCIAL_CLOCK (the services' @Optional clock token) from a @Global test module, so the
//     apply-deadline boundary can be placed to the millisecond; `null` = the wall clock.
//   - BILLING_PROVIDER_READ_PORT, an in-memory reader that records every provider ref it is asked
//     for (no Stripe, no network, no key), as the platform-admin Pact provider does.

export const CCP_ROLES = ['platform_owner', 'finance_admin', 'commercial_ops', 'catalog_manager', 'support_admin', 'read_only_auditor'] as const;
export type CcpRole = (typeof CCP_ROLES)[number];
export const ALL_ROLES = [...CCP_ROLES, 'super_admin'] as const;
export const CR = '/platform/commercial/change-requests';
export const CCP_PREFIX = '/platform/commercial';
export const INCLUDED = 'aramo-sign-included-v1';
export const BUSINESS = 'aramo-sign-standard-business-v1';

const AUTH_ISSUER = 'Aramo Core Auth';
const AUTH_AUDIENCE = 'aramo-ccp-d4-program-suite';

/** In-memory read port; `calls` records every provider ref read (tenant-isolation oracle). */
export class D4BillingReader implements BillingProviderReadPort {
  readonly provider = 'STRIPE' as const;
  readonly subs = new Map<string, ProviderSubscriptionState>();
  readonly invoices = new Map<string, ProviderInvoiceState[]>();
  readonly calls: string[] = [];
  isConfigured(): boolean {
    return true;
  }
  mode(): 'test' | 'live' {
    return 'test';
  }
  async retrieveSubscription(ref: string): Promise<ProviderSubscriptionState> {
    this.calls.push(`subscription:${ref}`);
    const s = this.subs.get(ref);
    if (s === undefined) throw new Error(`d4 reader: no subscription ${ref}`);
    return s;
  }
  async listSubscriptionInvoices(ref: string, limit: number): Promise<ProviderInvoiceState[]> {
    this.calls.push(`invoices:${ref}`);
    return (this.invoices.get(ref) ?? []).slice(0, limit);
  }
  async retrievePortalConfiguration(ref: string): Promise<ProviderPortalConfigurationState | null> {
    this.calls.push(`portal:${ref}`);
    return null;
  }
}

/** The service clock: `fixed` when set, else the wall clock. */
export const clock: { fixed: Date | null } = { fixed: null };

@Global()
@Module({ providers: [{ provide: COMMERCIAL_CLOCK, useValue: () => clock.fixed ?? new Date() }], exports: [COMMERCIAL_CLOCK] })
class D4ClockModule {}

// ── Route enumeration from the AppModule's controller metadata (as the A10 coverage gate) ────
type Ctor = abstract new (...args: never[]) => unknown;
function collectControllers(mod: unknown, seen = new Set<unknown>(), out: Ctor[] = []): Ctor[] {
  if (mod === undefined || mod === null || seen.has(mod)) return out;
  seen.add(mod);
  const ctrls = (Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, mod as object) ?? []) as Ctor[];
  out.push(...ctrls.filter((c) => !out.includes(c)));
  for (const child of (Reflect.getMetadata(MODULE_METADATA.IMPORTS, mod as object) ?? []) as unknown[]) {
    collectControllers((child as { module?: unknown })?.module ?? child, seen, out);
  }
  return out;
}
const join = (...parts: string[]): string => '/' + parts.flatMap((p) => p.split('/')).filter((p) => p.length > 0).join('/');

export interface DeclaredRoute {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  /** With `:param` placeholders, e.g. /platform/commercial/change-requests/:id/apply. */
  path: string;
  /** The @RequireScopes metadata, when present. */
  scopes: string[];
}

/** Every route the AppModule's controllers declare under `prefix`. */
export function declaredRoutes(prefix = CCP_PREFIX): DeclaredRoute[] {
  const routes: DeclaredRoute[] = [];
  for (const ctrl of collectControllers(AppModule)) {
    const base = String(Reflect.getMetadata(PATH_METADATA, ctrl) ?? '');
    const proto = (ctrl as unknown as { prototype: Record<string, unknown> }).prototype;
    for (const name of Object.getOwnPropertyNames(proto)) {
      const handler = proto[name];
      if (name === 'constructor' || typeof handler !== 'function') continue;
      const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
      if (method === undefined) continue;
      const sub = String(Reflect.getMetadata(PATH_METADATA, handler) ?? '');
      const scopes = ((Reflect.getMetadata(REQUIRED_SCOPES_KEY, handler) as string[] | undefined) ?? []).slice();
      routes.push({ method: RequestMethod[method] as DeclaredRoute['method'], path: join(base, sub), scopes });
    }
  }
  return routes.filter((r) => r.path.startsWith(prefix)).sort((a, b) => `${a.path} ${a.method}`.localeCompare(`${b.path} ${b.method}`));
}

/** Fill every `:param` with a fresh uuid. */
export const concrete = (path: string): string => path.replace(/:[A-Za-z_]+/g, () => randomUUID());

export interface D4Harness {
  pg: Client;
  /** The org contract fake every organization read / command of the app goes to. */
  org: InMemoryOrgService;
  url: string;
  app: NestExpressApplication;
  reader: D4BillingReader;
  /** alias → user id (one alias per role is created at boot: the role name). */
  user: Record<string, string>;
  /** Creates (and attests) an operator holding `roles` under `alias`. */
  operator(alias: string, roles: readonly string[], opts?: { attested?: boolean; human?: string }): Promise<string>;
  /** A bearer token for `alias` (platform tier) or a tenant-tier token for a recruiter. */
  token(alias: string, consumer?: 'platform' | 'recruiter', tenant_id?: string): Promise<string>;
  call(alias: string | null, method: string, path: string, body?: unknown, consumer?: 'platform' | 'recruiter'): Promise<request.Response>;
  post(alias: string, path: string, body?: unknown): Promise<request.Response>;
  get(alias: string, path: string): Promise<request.Response>;
  stop(): Promise<void>;
}

/** `[status, error.code, refusal | failure | reason]` — the comparable refusal triple. */
export const out = (res: request.Response): [number, string | null, string | null] => [
  res.status,
  res.body?.error?.code ?? null,
  res.body?.error?.details?.refusal ?? res.body?.error?.details?.failure ?? res.body?.error?.details?.reason ?? null,
];

export async function startD4(): Promise<D4Harness> {
  const container: StartedPostgreSqlContainer = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
  const url = container.getConnectionUri();
  const pg = new Client({ connectionString: url });
  await pg.connect();
  await applyCcpA6Schema(pg);
  const org = seedCcpOrg(newPlatformOrgFake());
  const user: Record<string, string> = {};
  for (const role of ALL_ROLES) user[role] = await addFakeOperator(org, pg, [role]);
  // A second distinct human per role a chain or a requester-only check needs (one role each).
  for (const role of ['finance_admin', 'platform_owner', 'commercial_ops', 'support_admin', 'catalog_manager']) user[`${role}_2`] = await addFakeOperator(org, pg, [role]);

  const kp = await generateKeyPair('RS256');
  const savedEnv: Record<string, string | undefined> = {};
  const env: Record<string, string | undefined> = {
    // Generous Prisma pool / connect timeouts: the shared host runs many suites at once, and a
    // pool-acquire timeout surfaces as a fail-closed 401 (authz_unresolvable), not as a test result.
    DATABASE_URL: `${url}${url.includes('?') ? '&' : '?'}pool_timeout=60&connect_timeout=60`,
    AUTH_AUDIENCE,
    AUTH_PUBLIC_KEY: await exportSPKI(kp.publicKey),
    MAILER_PROVIDER: 'stub',
    REDIS_URL: undefined,
    SIGN_PERSONAL_SIGNUP_PURGE_ENABLED: '0',
    DOMAIN_CLAIM_SWEEP_ENABLED: undefined,
    SIGN_PERSONAL_LAPSE_SWEEP_ENABLED: undefined,
    CCP_USAGE_ROLLUP_ENABLED: undefined,
    STRIPE_PORTAL_CONFIGURATION: undefined,
    CCP_ALERTS_ENABLED: undefined,
  };
  for (const [k, v] of Object.entries(env)) {
    savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const reader = new D4BillingReader();
  // D-7(b) (LOCKED) R-1 / R-3 / R-4 + H2 — no org-service in this harness: the authorization resolver, the console
  // reads (and through them COMMERCIAL_ORG_DIRECTORY), the organization commands and the governed role-change apply
  // all go to the ONE contract fake.
  // COMMERCE-OWNER-1 S7 (R-14, DV-S7-2) — the console's CCP ports and plan reads reach the REAL commerce-service,
  // in-process on this database (startCommerceOwner): the test clock and the provider read port bind there, where the
  // services that read them now run; commerce's own org reads go to the same contract fake.
  const owner = await startCommerceOwner({ imports: [D4ClockModule], overrides: [...commerceOwnerOrgOverrides(org), [BILLING_PROVIDER_READ_PORT, reader]] });
  const builder = withPlatformOrgFake(Test.createTestingModule({ imports: [D4ClockModule, AppModule] }), org, { commerce: false });
  const module: TestingModule = await builder.compile();
  const app = module.createNestApplication<NestExpressApplication>({ logger: ['error'] });
  app.use(cookieParser());
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  await app.init();
  // Merge train (TD-MERGE-40, D4 intermittent): bind ONE loopback port for the whole suite. Without
  // it supertest opens and closes an ephemeral listener per request; under host load a request was
  // occasionally never fully received (no database session, no socket left; the server's
  // headers-timeout check closed it at 30–60 s as "socket hang up" / timeout).
  await app.listen(0, '127.0.0.1');

  const recruiter = randomUUID();
  async function token(alias: string, consumer: 'platform' | 'recruiter' = 'platform', tenant_id = PLATFORM_TENANT): Promise<string> {
    const sub = consumer === 'recruiter' && user[alias] === undefined ? recruiter : (user[alias] as string);
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ sub, actor_kind: 'user', consumer_type: consumer, tenant_id, authz_version: 1 })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
      .setIssuer(AUTH_ISSUER)
      .setAudience(AUTH_AUDIENCE)
      .setSubject(sub)
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(kp.privateKey);
  }
  async function call(alias: string | null, method: string, path: string, body?: unknown, consumer: 'platform' | 'recruiter' = 'platform'): Promise<request.Response> {
    const agent = request(app.getHttpServer());
    const m = method.toLowerCase() as 'get' | 'post' | 'patch' | 'put' | 'delete';
    let req = agent[m](path);
    if (alias !== null) req = req.set('Authorization', `Bearer ${await token(alias, consumer, consumer === 'recruiter' ? randomUUID() : PLATFORM_TENANT)}`);
    req = req.timeout(60_000);
    try {
      return await (m === 'get' ? req : req.send((body ?? {}) as object));
    } catch (e) {
      // A request that never answers: name what the database is doing (lock waits) in the failure.
      const activity = await pg.query(
        `SELECT pid, state, wait_event_type, wait_event, now() - xact_start AS xact_age, left(query, 200) AS query FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND state <> 'idle'`,
      );
      const locks = await pg.query(`SELECT locktype, mode, granted, pid, relation::regclass::text AS rel, objid FROM pg_locks WHERE NOT granted`);
      // Merge train (TD-MERGE-39): also the idle side (a Prisma pool held by idle sessions does not
      // show as active) and the server's own view of its sockets.
      const sessions = await pg.query(
        `SELECT state, count(*)::int AS n, max(now() - state_change) AS oldest FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() GROUP BY state`,
      );
      const server = app.getHttpServer() as unknown as { getConnections?: (cb: (err: Error | null, n: number) => void) => void };
      const sockets = await new Promise<number | string>((ok) => (server.getConnections ? server.getConnections((err, n) => ok(err ? String(err) : n)) : ok('n/a')));
      throw new Error(
        `${method} ${path} as ${alias ?? 'anonymous'}: ${(e as Error).message}\nactivity=${JSON.stringify(activity.rows)}\nwaiting=${JSON.stringify(locks.rows)}\nsessions=${JSON.stringify(sessions.rows)}\nopen_sockets=${String(sockets)}`,
      );
    }
  }
  return {
    pg,
    org,
    url,
    app,
    reader,
    user,
    async operator(alias, roles, opts = {}) {
      user[alias] = await addFakeOperator(org, pg, roles, opts);
      return user[alias] as string;
    },
    token,
    call,
    post: (alias, path, body) => call(alias, 'POST', path, body),
    get: (alias, path) => call(alias, 'GET', path),
    async stop() {
      await app.close();
      await owner.close();
      await pg.end();
      await container.stop();
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    },
  };
}

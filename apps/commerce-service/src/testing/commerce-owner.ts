import { randomBytes } from 'node:crypto';

import { type DynamicModule, Global, Module, type ModuleMetadata, ValidationPipe } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test, type TestingModule } from '@nestjs/testing';
import { EFFECTIVE_AUTHORIZATION_RESOLVER } from '@aramo/auth';
import { fakeOrgPlatformConsole, type InMemoryOrgService } from '@aramo/common';
import { COMMERCE_S2S_CALLERS, COMMERCE_S2S_KEY_ENV, LEGAL_DOCUMENT_REGISTRY, type LegalDocumentVersion } from '@aramo/commerce-contracts';
import { ORG_IDENTITY_COMMANDS, ORG_IDENTITY_DIRECTORY } from '@aramo/org-connections';
import cookieParser from 'cookie-parser';

import { AppModule } from '../app/app.module.js';
import { mountCommerceCatalogBodyParser } from '../app/ccp/catalog-body-parser.js';
import { COMMERCE_PLATFORM_CONSOLE_READS } from '../app/org/commerce-org-directory.module.js';
import { BillingSyncWorker } from '../app/ccp-workers/billing-sync-worker.service.js';
import { CommercialAlertScannerWorker } from '../app/ccp-workers/commercial-alert-scanner.service.js';
import { RoleSyncWorker } from '../app/ccp-workers/role-sync-worker.service.js';
import { UsageRollupWorker } from '../app/ccp-workers/usage-rollup-worker.service.js';
import { EsignBillingCommandWorker } from '../app/sign-billing/esign-billing-command.worker.js';
import { EsignBillingReconcileWorker } from '../app/sign-billing/esign-billing-reconcile.worker.js';
import { SignRenewalNoticeWorker } from '../app/sign-billing/sign-renewal-notice.worker.js';
import { SignUsageReportWorker } from '../app/sign-billing/sign-usage-report.worker.js';

// TEST SUPPORT ONLY — COMMERCE-OWNER-1 (LOCKED bddec0fe) S7 / R-14, typed divergence DV-S7-2.
//
// The real commerce-service, in-process, for a gated real-Postgres spec or a Pact provider run whose behaviour
// depends on commerce state beyond plan access (subscriptions, allowances, legal records, the console): the owner's
// AppModule boots on the spec's own database (DATABASE_URL), listens on an ephemeral loopback port, and every
// product client (signed aramo-commerce-s2s-v1, COMMERCE_SERVICE_URL read per call) reaches it over real HTTP — the
// same wire, guard, dispatcher and services production runs. Fixtures seed commerce state through the owner
// (commerce-owner-states.ts), never by a product writing commerce tables.
//
// The background workers are replaced by inert values (no timers in a spec); `overrides` binds any other token
// (e.g. the org-service reads commerce makes, to the spec's org fake). The caller keys are generated for the run
// when unset. Imported by other projects' specs by relative path (test support; the owner's code is never a
// production dependency of another service).

const WORKERS = [
  BillingSyncWorker,
  CommercialAlertScannerWorker,
  RoleSyncWorker,
  UsageRollupWorker,
  EsignBillingCommandWorker,
  EsignBillingReconcileWorker,
  SignRenewalNoticeWorker,
  SignUsageReportWorker,
] as const;

export interface CommerceOwner {
  /** The owner's base URL (also written to COMMERCE_SERVICE_URL). */
  readonly url: string;
  readonly module: TestingModule;
  /** Resolve an owner provider (a libs/subscription service, for seeding through the owner). */
  get<T>(token: abstract new (...args: never[]) => T): T;
  close(): Promise<void>;
}

export interface CommerceOwnerOptions {
  overrides?: ReadonlyArray<readonly [unknown, unknown]>;
  /** Modules imported beside the AppModule (e.g. a @Global test clock the owner's services read). */
  imports?: ModuleMetadata['imports'];
  env?: NodeJS.ProcessEnv;
}

/** The org-service contracts commerce-service consumes, answered by the spec's org contract fake (caller `commerce`). */
export function commerceOwnerOrgOverrides(org: InMemoryOrgService): ReadonlyArray<readonly [unknown, unknown]> {
  return [
    [EFFECTIVE_AUTHORIZATION_RESOLVER, org.authorization],
    [ORG_IDENTITY_DIRECTORY, org.directory],
    [ORG_IDENTITY_COMMANDS, org.commands('commerce')],
    [COMMERCE_PLATFORM_CONSOLE_READS, fakeOrgPlatformConsole(org)],
  ];
}

/** Sets a run key for every commerce S2S caller that has none (the product client and the owner read the same env). */
export function ensureCommerceS2sKeys(env: NodeJS.ProcessEnv = process.env): void {
  for (const caller of COMMERCE_S2S_CALLERS) {
    const name = COMMERCE_S2S_KEY_ENV[caller];
    if (env[name] === undefined || env[name] === '') env[name] = randomBytes(32).toString('hex');
  }
}

export async function startCommerceOwner(options: CommerceOwnerOptions = {}): Promise<CommerceOwner> {
  const env = options.env ?? process.env;
  ensureCommerceS2sKeys(env);
  let builder = Test.createTestingModule({ imports: [...(options.imports ?? []), AppModule] });
  for (const worker of WORKERS) builder = builder.overrideProvider(worker).useValue({});
  for (const [token, value] of options.overrides ?? []) builder = builder.overrideProvider(token).useValue(value);
  const module = await builder.compile();
  const app = module.createNestApplication<NestExpressApplication>({ rawBody: true, logger: false });
  app.use(cookieParser());
  mountCommerceCatalogBodyParser(app);
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  await app.listen(0, '127.0.0.1');
  const url = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  env['COMMERCE_SERVICE_URL'] = url;
  return {
    url,
    module,
    get: <T>(token: abstract new (...args: never[]) => T): T => module.get(token as never, { strict: false }) as T,
    close: async () => {
      await app.close();
    },
  };
}

@Global()
@Module({})
class CommerceOwnerLegalRegistryModule {}

/**
 * A spec's own legal registry for the owner (startCommerceOwner({ imports: [commerceOwnerLegalRegistry(docs)] })): the
 * same LEGAL_DOCUMENT_REGISTRY binding the spec gives its own service, so the acceptances commerce records are checked
 * against the spec's documents. The array is shared by reference, so later swaps are seen live.
 */
export function commerceOwnerLegalRegistry(docs: readonly LegalDocumentVersion[]): DynamicModule {
  return {
    module: CommerceOwnerLegalRegistryModule,
    providers: [{ provide: LEGAL_DOCUMENT_REGISTRY, useValue: docs }],
    exports: [LEGAL_DOCUMENT_REGISTRY],
  };
}

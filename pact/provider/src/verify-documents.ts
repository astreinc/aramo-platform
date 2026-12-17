import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';

import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { Test, type TestingModule } from '@nestjs/testing';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import { Client } from 'pg';
import { Verifier } from '@pact-foundation/pact';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { exportSPKI, generateKeyPair } from 'jose';
import { AppModule } from '@aramo/documents-service';
import { EFFECTIVE_AUTHORIZATION_RESOLVER } from '@aramo/auth';
import {
  DOCUMENTS_S2S_SECRET_ENV,
  DOCUMENTS_S2S_SIGNATURE_HEADER,
  DOCUMENTS_S2S_TIMESTAMP_HEADER,
  ESIGN_S2S_SIGNATURE_HEADER,
  ESIGN_S2S_TIMESTAMP_HEADER,
  signDocumentsServiceRequest,
  signEsignServiceRequest,
} from '@aramo/documents-contracts';
import { ORG_AUDIT_EVENT_WRITER, ORG_BRANDING_READER, ORG_TENANT_STATUS_READER } from '@aramo/documents-runtime';
import { COMMERCE_FAKE_TOKENS, InMemoryCommerceService, InMemoryOrgService, seededGrants } from '@aramo/common';
import { filterScopesForConsumer } from '@aramo/identity-contracts';
import { ORG_IDENTITY_DIRECTORY } from '@aramo/org-connections';
import { ObjectStorageService } from '@aramo/object-storage';

// eslint-disable-next-line @nx/enforce-module-boundaries -- test-only: the commerce owner's fixture writers (COMMERCE-OWNER-1 S7 R-14, DV-S7-2; ccp-a3-database precedent)
import { commerceOwnerStates } from '../../../apps/commerce-service/src/testing/commerce-owner-states.js';

import { PACT_TENANT_ID } from './support/org-admin-fixtures.js';
import { SIGN_TEMPLATE_TENANT_ID, signTemplateStateHandlers } from './support/sign-template-states.js';
import { atsTemplateStateHandlers } from './support/ats-template-states.js';

// Aramo-Documents-Service-Directive-v1_0-LOCKED R-5 / R-8 (Phase 4a) — provider verification for
// apps/documents-service (provider name `aramo-documents-service`).
//
// Aramo-Documents-Service-Amendment-A2-Sign-Fills-Its-Own-Templates-v1_0-LOCKED A2-6 — the Sign fill
// routes (POST …/:id/preview, …/:id/render) and their 6 interactions are removed; the sign-service
// consumer now reads its chosen template through POST /internal/documents/templates/approved (signed
// aramo-sign-s2s-v1, re-signed below like every Sign interaction; consumer file
// approved-template.consumer.test.ts), in the same sign-service-aramo-documents-service.json.
//
// The Aramo Sign template routes moved, behaviour-identical, from apps/ats-service to
// apps/documents-service: GET /v1/documents/esign/templates, POST …/:id/preview, POST …/:id/render
// (DocumentsEsignTemplatesController) and the Studio / "Use as it is" family under
// /v1/documents/esign/templates/library and …/studio (DocumentsEsignTemplateGallery- and
// -StudioController). The sign-service consumer's template-library and template-studio
// interactions moved from sign-service-aramo-core.json (verify-api.ts) to
// sign-service-aramo-documents-service.json, verified HERE against documents-service's AppModule.
// The source-pull and E-Sign webhook interactions of the same consumer stay on aramo-core (ATS data
// until 4b / 4c).
//
// Booted the SAME way verify-api.ts booted ats-service for these interactions (and the way
// verify-org.ts boots org-service): a Postgres 17 testcontainer, raw-SQL migrations, the
// version-keyed PactConfigurableResolver over EFFECTIVE_AUTHORIZATION_RESOLVER, the TEST-ONLY
// SIGN_WEBHOOK_SIGNING_SECRET, the same object-storage fake (fixed source bytes; the frozen render
// write hashed in memory), the same tenant entitlements, and the same requestFilter re-signing of
// the recorded (dynamic) aramo-sign-s2s-v1 signature against the STRICT production guard. The
// state handlers moved verbatim to ./support/sign-template-states.ts.
//
// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-2 / A1-3 — plus the
// ats-service consumer `ats-documents-template` (pact/consumers/ats-documents-template: the ONE
// approved-template contract, POST /internal/documents/templates/approved and GET …/versions/{id},
// signed aramo-documents-s2s-v1 — re-signed here with the TEST-ONLY DOCUMENTS_S2S_SIGNING_SECRET
// against the STRICT production TemplateContractGuard). documents-service reads tenant branding only
// through org-service's organization-branding contract (ORG_BRANDING_READER); there is no org-service
// in this verification.
//
// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-8 (S7) — every org-service contract
// documents-service consumes (authorization, branding, tenant status, the audit-events command and the
// memberships read of the Personal Studio) is bound to ONE in-memory org contract fake; the provider
// states seed the organization facts there (same ids, names, kinds and role grants the identity rows
// carried), so no identity migration is applied and the recorded responses are unchanged.

const ROOT = resolve(__dirname, '../../..');

// The documents-service schema footprint for these interactions: the entitlement chain (the Sign
// library / Studio entitlement filter) and the documents chain — the same files, in the same order, as
// verify-api.ts applies (the engineering-law registration point for returned-shape migrations: a
// new documents / entitlement migration that changes a returned shape is registered in BOTH lists)
// plus documents-service's own template audit table (R-2). D-7(b) S7: no identity migration — the
// organization facts are the org contract fake's (the Studio's live role grants, the branding, the
// tenant status and the organization audit events).
const DOCUMENTS_SERVICE_MIGRATIONS = [
  'libs/entitlement/prisma/migrations/20260601120000_init_entitlement_model/migration.sql',
  'libs/entitlement/prisma/migrations/20260923173000_add_esign_capability/migration.sql',
  'libs/entitlement/prisma/migrations/20261020130000_sign_naming_capability/migration.sql',
  'libs/entitlement/prisma/migrations/20261024150000_add_intelligence_capability/migration.sql',
  'libs/entitlement/prisma/migrations/20261026000000_ccp_a7_entitlement_revoke_provenance/migration.sql',
  'libs/documents/prisma/migrations/20260921180000_init_documents_model/migration.sql',
  'libs/documents/prisma/migrations/20260922130000_doc2_templates_rendering_requirements/migration.sql',
  'libs/documents/prisma/migrations/20261009120000_doc_template_admin_rtr_1_version_admin/migration.sql',
  'libs/documents/prisma/migrations/20261016160000_doc_template_version_internal_notes/migration.sql',
  'libs/documents/prisma/migrations/20261018140000_provider_completion_evidence_role/migration.sql',
  'libs/documents/prisma/migrations/20261021120000_doclib_t1_template_ownership_foundation/migration.sql',
  'libs/documents/prisma/migrations/20261021140000_doclib_t3_organization_template_variables/migration.sql',
  'libs/documents/prisma/migrations/20261021170000_r2_document_status_declined/migration.sql',
  'libs/documents/prisma/migrations/20261022130000_org_ux_1_template_adoption_and_legacy_selection/migration.sql',
  'libs/documents/prisma/migrations/20261028110000_doc_template_field_definition_immutability/migration.sql',
  'libs/documents/prisma/migrations/20261103100000_template_product_1_lowercase_product_keys/migration.sql',
  'libs/documents/prisma/migrations/20261103110000_template_product_1_document_type_classes/migration.sql',
  'libs/documents/prisma/migrations/20261103120000_template_product_1_tenant_product_tags/migration.sql',
  'libs/documents/prisma/migrations/20261103140000_template_product_1_platform_template_asset/migration.sql',
  'libs/documents/prisma/migrations/20261103140100_template_product_1_tenant_template_visibility/migration.sql',
  'libs/documents/prisma/migrations/20261122100000_field_parity_1_template_field_settings/migration.sql',
  'libs/documents/prisma/migrations/20261122200000_field_parity_1_p3_template_field_types_settings/migration.sql',
  'libs/documents/prisma/migrations/20261123100100_field_parity_2_template_field_condition/migration.sql',
  'libs/documents/prisma/migrations/20261125120000_template_sync_1_master_lineage/migration.sql',
  // R-2 — documents-service's own template audit table (Studio adopt / create write it).
  'libs/documents/prisma/migrations/20261214150000_documents_template_audit/migration.sql',
  // Amendment A3-2 — TemplateVersion.source_template_asset_id (a new returned column), the dropped FK
  // into the ATS's DocumentArtifact and the never-delete-activated guard.
  'libs/documents/prisma/migrations/20261214170000_documents_a3_templates_only/migration.sql',
].map((p) => resolve(ROOT, p));

// Consumer sign-service (pact/consumers/sign-source-consumer: template-library + template-studio).
const SIGN_TEMPLATES_PACT = resolve(ROOT, 'pact/pacts/sign-service-aramo-documents-service.json');
// Amendment A1-2 — consumer ats-service (pact/consumers/ats-documents-template).
const ATS_TEMPLATE_PACT = resolve(ROOT, 'pact/pacts/ats-service-aramo-documents-service.json');
// TEST-ONLY aramo-sign-s2s-v1 key — matches the consumer's signing secret (and verify-api.ts).
const PACT_SIGN_S2S_SECRET = 'pact-test-esign-webhook-secret';
// TEST-ONLY aramo-documents-s2s-v1 key — matches the ats-documents-template consumer's signing secret.
const PACT_DOCUMENTS_S2S_SECRET = 'pact-test-documents-s2s-secret';

describe.skipIf(process.env['ARAMO_RUN_PACT_PROVIDER'] !== '1')(
  'pact provider verification — aramo-documents-service (apps/documents-service)',
  () => {
    let container: StartedPostgreSqlContainer;
    let app: INestApplication;
    let module: TestingModule;
    let port = 0;
    let savedEnv: Partial<Record<string, string | undefined>> = {};
    // D-7(b) S7 (R-8) — the ONE org contract fake of this verifier. Its authorization facade is bound over
    // EFFECTIVE_AUTHORIZATION_RESOLVER (the S2S routes carry no session; the binding keeps the composition
    // identical to the other providers), with org-service's consumer scope policy.
    const org = new InMemoryOrgService({ consumerScopes: filterScopesForConsumer });
    // Assigned in beforeAll before any state handler runs.
    let dbUrl = '';

    async function withClient<T>(fn: (c: Client) => Promise<T>): Promise<T> {
      const c = new Client({ connectionString: dbUrl });
      await c.connect();
      try {
        return await fn(c);
      } finally {
        await c.end();
      }
    }

    beforeAll(async () => {
      container = await new PostgreSqlContainer('postgres:17').start();
      const url = container.getConnectionUri();
      dbUrl = url;

      // pg's Client.query() accepts multi-statement strings (simple query protocol), so each
      // migration file is applied whole (dollar-quoted PL/pgSQL bodies stay intact).
      const setup = new Client({ connectionString: url });
      await setup.connect();
      for (const migrationPath of DOCUMENTS_SERVICE_MIGRATIONS) {
        await setup.query(readFileSync(migrationPath, 'utf8'));
      }
      // The same capabilities verify-api.ts seeds for this tenant (portal, ats, core), so the
      // template library's entitlement filter answers exactly as it did on aramo-core.
      await commerceOwnerStates(setup).grantCapabilities(SIGN_TEMPLATE_TENANT_ID, ['portal', 'ats', 'core']);
      await setup.end();

      // JwtAuthGuard's verification key (the S2S routes never present a session; the guard config
      // is set exactly as for the other providers so the AppModule composition is unchanged).
      const kp = await generateKeyPair('RS256');
      const publicPem = await exportSPKI(kp.publicKey as never);
      savedEnv = {
        DATABASE_URL: process.env['DATABASE_URL'],
        AUTH_AUDIENCE: process.env['AUTH_AUDIENCE'],
        AUTH_PUBLIC_KEY: process.env['AUTH_PUBLIC_KEY'],
        SIGN_WEBHOOK_SIGNING_SECRET: process.env['SIGN_WEBHOOK_SIGNING_SECRET'],
        [DOCUMENTS_S2S_SECRET_ENV]: process.env[DOCUMENTS_S2S_SECRET_ENV],
      };
      process.env['DATABASE_URL'] = url;
      process.env['AUTH_AUDIENCE'] = 'aramo-pact-provider-api-audience';
      process.env['AUTH_PUBLIC_KEY'] = publicPem;
      // The aramo-sign-s2s-v1 key the STRICT EsignServiceRequestGuard verifies with.
      process.env['SIGN_WEBHOOK_SIGNING_SECRET'] = PACT_SIGN_S2S_SECRET;
      // Amendment A1-2 — the aramo-documents-s2s-v1 key the STRICT TemplateContractGuard verifies with.
      process.env[DOCUMENTS_S2S_SECRET_ENV] = PACT_DOCUMENTS_S2S_SECRET;

      // Object storage is external infra — the same fake verify-api.ts used for these
      // interactions: the fixed-form PDF read returns fixed bytes; the frozen-revision write of
      // the Sign template render is hashed in memory.
      const mockObjectStorage = {
        getObjectBytes: async (): Promise<Buffer> => Buffer.from('%PDF-1.4 pact source bytes', 'utf8'),
        putObjectBytes: async (input: { storage_key: string; body: Buffer }): Promise<{ storage_ref: string; sha256: string }> => ({
          storage_ref: input.storage_key,
          sha256: createHash('sha256').update(input.body).digest('hex'),
        }),
      };

      module = await Test.createTestingModule({
        imports: [AppModule],
      })
        .overrideProvider(ObjectStorageService)
        .useValue(mockObjectStorage)
        .overrideProvider(EFFECTIVE_AUTHORIZATION_RESOLVER)
        .useValue(org.authorization)
        // Amendment A1-3 / Documents A3-9 / D-8 / D-7(b) R-3 — org-service's organization-branding, tenant-status
        // and organization audit-event contracts, and the memberships read of the Personal Studio (the person's
        // live role grants), answered by the org contract fake (audit events as caller `documents`).
        .overrideProvider(ORG_BRANDING_READER)
        .useValue(org.branding)
        .overrideProvider(ORG_TENANT_STATUS_READER)
        .useValue(org.tenantStatus)
        .overrideProvider(ORG_AUDIT_EVENT_WRITER)
        .useValue(org.audit('documents'))
        .overrideProvider(ORG_IDENTITY_DIRECTORY)
        .useValue(org.directory)
        // COMMERCE-OWNER-1 S7 (R-14, DV-S7-2) — the plan reads, answered by the shared commerce fake over the org
        // fake's capabilities and the grants the owner's fixture writers made in this database.
        .overrideProvider(COMMERCE_FAKE_TOKENS.planAccess)
        .useValue(new InMemoryCommerceService(org, undefined, seededGrants(() => dbUrl)).planAccess)
        .compile();

      app = module.createNestApplication();
      // Mirror apps/documents-service/src/main.ts: cookieParser() before ValidationPipe, with the
      // production whitelist + transform settings.
      app.use(cookieParser());
      app.useGlobalPipes(
        new ValidationPipe({
          whitelist: true,
          forbidNonWhitelisted: true,
          transform: true,
        }),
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

    // State handlers for sign-service-aramo-documents-service.json (moved from verify-api.ts) and,
    // Amendment A1-2, ats-service-aramo-documents-service.json.
    const stateHandlers = { ...signTemplateStateHandlers(withClient, org), ...atsTemplateStateHandlers(withClient, org) };

    async function requestFilter(
      req: { headers: Record<string, string | string[] | undefined> },
      _res: unknown,
      next: () => void,
    ): Promise<void> {
      // Inc-3 PR-3.7 — backfill an ACTIVE tenant when the interaction seeded none (the
      // TenantWriteFreezeInterceptor never fails a write closed on a missing tenant): the same tenant, name
      // and status the shared backfillActiveTenant wrote as an identity row, now in the org contract fake
      // (a state-seeded tenant is never clobbered).
      if (!org.tenants.has(PACT_TENANT_ID)) org.seedTenant({ tenant_id: PACT_TENANT_ID, name: 'pact-write-freeze', status: 'ACTIVE', is_active: true });
      // ES-2 — re-sign the recorded (dynamic) aramo-sign-s2s-v1 signature with a FRESH timestamp
      // over the replayed method + path + query (body_sha256 stays the recorded, deterministic
      // digest), so the STRICT, unchanged production guard verifies it — exactly as verify-api.ts
      // did for these interactions.
      const r = req as unknown as { method: string; url: string };
      if (req.headers[ESIGN_S2S_SIGNATURE_HEADER] !== undefined) {
        const resigned = signEsignServiceRequest({
          method: r.method,
          url: `http://pact-provider${r.url}`,
          secret: PACT_SIGN_S2S_SECRET,
          nowSec: Math.floor(Date.now() / 1000),
        });
        req.headers[ESIGN_S2S_TIMESTAMP_HEADER] = resigned[ESIGN_S2S_TIMESTAMP_HEADER];
        req.headers[ESIGN_S2S_SIGNATURE_HEADER] = resigned[ESIGN_S2S_SIGNATURE_HEADER];
      }
      // Amendment A1-2 — the same for the ats-service consumer's aramo-documents-s2s-v1 signature.
      if (req.headers[DOCUMENTS_S2S_SIGNATURE_HEADER] !== undefined) {
        const resigned = signDocumentsServiceRequest({
          method: r.method,
          url: `http://pact-provider${r.url}`,
          secret: PACT_DOCUMENTS_S2S_SECRET,
          nowSec: Math.floor(Date.now() / 1000),
        });
        req.headers[DOCUMENTS_S2S_TIMESTAMP_HEADER] = resigned[DOCUMENTS_S2S_TIMESTAMP_HEADER];
        req.headers[DOCUMENTS_S2S_SIGNATURE_HEADER] = resigned[DOCUMENTS_S2S_SIGNATURE_HEADER];
      }
      next();
    }

    it(
      'verifies all interactions from the 2 aramo-documents-service pacts (sign-service templates, ats-documents-template)',
      async () => {
        const verifier = new Verifier({
          providerBaseUrl: `http://127.0.0.1:${port}`,
          pactUrls: [SIGN_TEMPLATES_PACT, ATS_TEMPLATE_PACT],
          stateHandlers,
          requestFilter: requestFilter as never,
          logLevel: 'warn',
        });
        await verifier.verifyProvider();
      },
      600_000,
    );
  },
);

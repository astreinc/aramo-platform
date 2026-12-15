import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';

import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { ModuleRef } from '@nestjs/core';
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
import {
  ORG_AUDIT_EVENT_WRITER,
  ORG_BRANDING_READER,
  ORG_TENANT_STATUS_READER,
  type OrgAuditEventWriter,
  type OrgBrandingReader,
} from '@aramo/documents-runtime';
import {
  IdentityAuditRepository,
  IdentityRepository,
  TenantRepository,
  identityOwnerRef,
  type ActorType,
  type EventType,
} from '@aramo/identity';
import { ObjectStorageService } from '@aramo/object-storage';

import { PactConfigurableResolver } from './auth-helpers.js';
import { backfillActiveTenant } from './support/org-admin-fixtures.js';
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
// in this verification, so ORG_BRANDING_READER is bound to a stand-in that answers the contract from
// this database's identity rows exactly as org-service answers it (OrgTenantBrandingService) — the
// Sign interactions' organization values are therefore unchanged.

const ROOT = resolve(__dirname, '../../..');

// The documents-service schema footprint for these interactions: the entitlement chain (the Sign
// library / Studio entitlement filter), the identity chain the Prisma Tenant / User / Role clients
// SELECT (the Studio reads live role grants; the template audit's organization-visible rows land in
// identity."IdentityAuditEvent"), and the documents chain — the same files, in the same order, as
// verify-api.ts applies (the engineering-law registration point for returned-shape migrations: a
// new documents / identity / entitlement migration that changes a returned shape is registered in
// BOTH lists) plus documents-service's own template audit table (R-2).
const DOCUMENTS_SERVICE_MIGRATIONS = [
  'libs/entitlement/prisma/migrations/20260601120000_init_entitlement_model/migration.sql',
  'libs/entitlement/prisma/migrations/20260923173000_add_esign_capability/migration.sql',
  'libs/entitlement/prisma/migrations/20261020130000_sign_naming_capability/migration.sql',
  'libs/entitlement/prisma/migrations/20261024150000_add_intelligence_capability/migration.sql',
  'libs/entitlement/prisma/migrations/20261026000000_ccp_a7_entitlement_revoke_provenance/migration.sql',
  'libs/identity/prisma/migrations/20260512000000_init_identity_model/migration.sql',
  'libs/identity/prisma/migrations/20260601000000_add_site_axis/migration.sql',
  'libs/identity/prisma/migrations/20260604000000_add_authz_team_models/migration.sql',
  'libs/identity/prisma/migrations/20260619000000_add_tenant_profile/migration.sql',
  'libs/identity/prisma/migrations/20260620000000_add_site_hierarchy/migration.sql',
  'libs/identity/prisma/migrations/20260624000000_add_invitation_and_invite_status/migration.sql',
  'libs/identity/prisma/migrations/20260625000000_add_tenant_allowed_domain/migration.sql',
  'libs/identity/prisma/migrations/20260626000000_add_tenant_domain_verification/migration.sql',
  'libs/identity/prisma/migrations/20260626120000_add_tenant_slug/migration.sql',
  'libs/identity/prisma/migrations/20260627000000_add_tenant_identity_provider/migration.sql',
  'libs/identity/prisma/migrations/20260709130000_add_tenant_lifecycle_status/migration.sql',
  'libs/identity/prisma/migrations/20260901000000_hf_auth_1_authorization_version/migration.sql',
  'libs/identity/prisma/migrations/20261015000000_ic1_user_tenant_owner_expand/migration.sql',
  'libs/identity/prisma/migrations/20261015000001_ic1_user_tenant_owner_backfill/migration.sql',
  'libs/identity/prisma/migrations/20261016000000_ic1_user_tenant_cardinality/migration.sql',
  'libs/identity/prisma/migrations/20261016000001_ic1_user_tenant_immutable/migration.sql',
  'libs/identity/prisma/migrations/20261015000002_ic4_tenant_kind/migration.sql',
  'libs/identity/prisma/migrations/20261022100000_sign_signup_org_details/migration.sql',
  'libs/identity/prisma/migrations/20261022110000_domain_enforcement_p3/migration.sql',
  'libs/identity/prisma/migrations/20261210120000_phone_at_signup/migration.sql',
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
    // HF-AUTH-1 — the version-keyed configurable resolver bound over AppModule (MODE A). The S2S
    // routes carry no session; the binding keeps the composition identical to the other providers.
    const pactAuthzResolver = new PactConfigurableResolver();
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
      for (const capability of ['portal', 'ats', 'core']) {
        await setup.query(
          `INSERT INTO entitlement."TenantEntitlement" (tenant_id, capability, granted_source)
           VALUES ($1::uuid, $2, 'PROVISIONING') ON CONFLICT DO NOTHING`,
          [SIGN_TEMPLATE_TENANT_ID, capability],
        );
      }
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
        .useValue(pactAuthzResolver)
        // Amendment A1-3 — org-service's organization-branding contract answered from this database
        // (the same reads org-service's OrgTenantBrandingService answers it with).
        .overrideProvider(ORG_BRANDING_READER)
        .useFactory({
          // Documents A3-9 — TemplateCapabilitiesModule no longer imports the identity store; D-7(b) S6 —
          // nor does documents-service's AppModule, so the stand-ins resolve the identity owner's repositories
          // through identityOwnerRef (a standalone owner context over this database).
          factory: async (ref: ModuleRef): Promise<OrgBrandingReader> => {
            const refs = await identityOwnerRef(ref);
            return {
            async read(tenant_id: string) {
              const tenants = refs.get<TenantRepository>(TenantRepository, { strict: false });
              const identity = refs.get<IdentityRepository>(IdentityRepository, { strict: false });
              const b = await tenants.findBrandingById(tenant_id);
              if (b === null) return null;
              const owner = await identity.findTenantOwner(tenant_id);
              const user = owner === null ? null : await identity.findUserById(owner.user_id);
              return { tenant_id, ...b, owner_display_name: user?.display_name ?? null };
            },
            };
          },
          inject: [ModuleRef],
        })
        // Documents A3-9 / D-8 — org-service's tenant-status and organization audit-event operations,
        // answered from the same stores org-service's OrgDirectoryService uses.
        .overrideProvider(ORG_TENANT_STATUS_READER)
        .useFactory({
          factory: async (ref: ModuleRef) => {
            const refs = await identityOwnerRef(ref);
            return {
            async read(tenant_id: string) {
              const t = await refs.get<TenantRepository>(TenantRepository, { strict: false }).findById(tenant_id);
              return t === null ? null : { tenant_id, kind: t.kind, status: t.status, is_active: t.is_active };
            },
            findLifecycleById: (tenant_id: string) =>
              refs.get<TenantRepository>(TenantRepository, { strict: false }).findLifecycleById(tenant_id),
            };
          },
          inject: [ModuleRef],
        })
        .overrideProvider(ORG_AUDIT_EVENT_WRITER)
        .useFactory({
          factory: async (ref: ModuleRef): Promise<OrgAuditEventWriter> => {
            const refs = await identityOwnerRef(ref);
            return {
            async write(e, requestId) {
              await refs.get<IdentityAuditRepository>(IdentityAuditRepository, { strict: false }).writeEvent({
                ...e,
                actor_type: e.actor_type as ActorType,
                event_type: e.event_type as EventType,
                ...(requestId !== undefined ? { requestId } : {}),
              });
            },
            };
          },
          inject: [ModuleRef],
        })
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
    const stateHandlers = { ...signTemplateStateHandlers(withClient), ...atsTemplateStateHandlers(withClient) };

    async function requestFilter(
      req: { headers: Record<string, string | string[] | undefined> },
      _res: unknown,
      next: () => void,
    ): Promise<void> {
      // Inc-3 PR-3.7 — backfill an ACTIVE tenant when the interaction seeded none (the
      // TenantWriteFreezeInterceptor never fails a write closed on a missing tenant).
      try {
        await withClient((client) => backfillActiveTenant(client));
      } catch {
        // best-effort.
      }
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

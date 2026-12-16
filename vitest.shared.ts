import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

// Workspace-shared vitest config. Per-lib configs extend this so path-alias
// resolution and coverage settings stay consistent.
const root = resolve(fileURLToPath(import.meta.url), '..');

export default defineConfig({
  resolve: {
    alias: {
      // PR-14 Amendment v1.0 §2.1 (engineering Lead/Architect, 2026-05-17):
      // mirrors the tsconfig.base.json @aramo/ats-service alias so vitest runtime
      // resolves the test-bootstrap import in pact/provider/src/verify-api.ts.
      // eslint-side boundary override extended in the same PR-14 §4.9 edit.
      '@aramo/ats-service': resolve(root, 'apps/ats-service/src/app.module.ts'),
      // PR-A5a Gate 5 — activity leaf (sidecar to the pipeline state
      // machine). Mirrors tsconfig.base.json alias so vitest runtime
      // resolves the apps/ats-service AppModule import + the integration spec.
      '@aramo/activity': resolve(root, 'libs/activity/src/index.ts'),
      '@aramo/common': resolve(root, 'libs/common/src/index.ts'),
      '@aramo/communications': resolve(root, 'libs/communications/src/index.ts'),
      '@aramo/conversation-intelligence': resolve(root, 'libs/conversation-intelligence/src/index.ts'),
      '@aramo/technical-screening': resolve(root, 'libs/technical-screening/src/index.ts'),
      // CI-B3 — provider-neutral conversation-transcript substrate. Mirrors the
      // tsconfig.base.json @aramo/conversation-transcript alias so vitest
      // resolves the lib barrel from its integration/unit specs.
      '@aramo/conversation-transcript': resolve(root, 'libs/conversation-transcript/src/index.ts'),
      '@aramo/auth': resolve(root, 'libs/auth/src/index.ts'),
      // D-ORG-3 — the FE libs resolve from source for any shared-config consumer
      // (the FE apps/libs carry their own vite aliases too); mirrors tsconfig.base.json.
      '@aramo/fe-foundation': resolve(root, 'libs/fe-foundation/src/index.ts'),
      // Org Microsoft Phase 3 R-6 — the Microsoft 365 panel subpath (Sign web); before the root alias.
      '@aramo/org-admin-web/microsoft': resolve(root, 'libs/org-admin-web/src/microsoft/index.ts'),
      '@aramo/org-admin-web': resolve(root, 'libs/org-admin-web/src/index.ts'),
      // DOC-TEMPLATE-LIB-1 T-4 — the shared document-template UI (org-admin-web, ats-web).
      // TEMPLATE-PRODUCT-1 §7.2 — the PDF geometry/rendering subpath (sign-web prepare editor,
      // fixed-form Studio). Listed BEFORE the package root: an alias matches its prefix.
      '@aramo/document-templates-web/pdf': resolve(root, 'libs/document-templates-web/src/pdf/index.ts'),
      // TEMPLATE-SYNC-1 S-11 / S-12 — the shared sync words without the Studio (sign-web Business list).
      '@aramo/document-templates-web/sync': resolve(root, 'libs/document-templates-web/src/template-sync.ts'),
      '@aramo/document-templates-web': resolve(root, 'libs/document-templates-web/src/index.ts'),
      // Auth-Decoupling PR-5b — the portable identity core (scope:auth). Mirrors
      // the tsconfig.base.json @aramo/auth-core alias so vitest resolves the moved
      // classes/ports imported by auth.module.ts + the adapters + the app specs.
      '@aramo/auth-core': resolve(root, 'libs/auth-core/src/index.ts'),
      // Amendment v1.3 §3.2 (engineering Lead/Architect, 2026-05-15):
      // mirrors the tsconfig.base.json @aramo/auth-service alias so vitest
      // runtime resolves the test-bootstrap import in pact/provider/src/
      // verify.ts. eslint-side boundary override is scoped to that file pair.
      '@aramo/auth-service': resolve(root, 'apps/auth-service/src/app/auth/auth.module.ts'),
      '@aramo/sign-service': resolve(root, 'apps/sign-service/src/app/app.module.ts'),
      // ATI-SEP-1 — pact/provider/src/verify-ti.ts test-bootstraps the TI AppModule
      // (test-environment exception; production ATS reaches TI over HTTP only).
      '@aramo/talent-intelligence-service': resolve(root, 'apps/talent-intelligence-service/src/app/app.module.ts'),
      // CCP-A10 (D11; PLATFORM-UX-1 Amendment A1, A1-3) — pact/provider/src/verify-platform-admin.ts
      // test-bootstraps the platform-admin AppModule (test-environment exception only).
      '@aramo/platform-admin': resolve(root, 'apps/platform-admin/src/app/app.module.ts'),
      // Phase-3 M-8 (Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED) — pact/provider/src/verify-org.ts
      // test-bootstraps the org-service AppModule (test-environment exception only).
      '@aramo/org-service': resolve(root, 'apps/org-service/src/app/app.module.ts'),
      // Aramo-Documents-Service-Directive-v1_0-LOCKED R-8 — pact/provider/src/verify-documents.ts
      // test-bootstraps the documents-service AppModule (test-environment exception only).
      '@aramo/documents-service': resolve(root, 'apps/documents-service/src/app/app.module.ts'),
      '@aramo/auth-storage': resolve(root, 'libs/auth-storage/src/index.ts'),
      // PR-A1a §3 — new leaf lib hosting RolesGuard + @RequireScopes /
      // @RequireSiteMatch decorators. Mirrors tsconfig.base.json
      // @aramo/authorization alias so vitest runtime resolves the
      // AppModule import (apps/ats-service wires AuthorizationModule).
      '@aramo/authorization': resolve(root, 'libs/authorization/src/index.ts'),
      // PR-A6 Gate 5+6 (combined) — calendar leaf (recruiter-facing
      // event log; owner-or-admin edit/delete predicate, the A3 shape).
      // Mirrors tsconfig.base.json alias so vitest runtime resolves
      // the apps/ats-service AppModule import + the A6 integration spec.
      '@aramo/calendar': resolve(root, 'libs/calendar/src/index.ts'),
      // T2-2a — canonicalization orchestrator leaf. Mirrors
      // tsconfig.base.json @aramo/canonicalization alias so vitest runtime
      // resolves the apps/ats-service AppModule import + the canonicalization
      // integration / tripwire / drift specs.
      '@aramo/canonicalization': resolve(root, 'libs/canonicalization/src/index.ts'),
      '@aramo/client-selection': resolve(root, 'libs/client-selection/src/index.ts'),
      '@aramo/placement-pipeline-bridge': resolve(root, 'libs/placement-pipeline-bridge/src/index.ts'),
      // Portal P1 — portal-identity leaf (passwordless portal identity +
      // login tokens). Imported by auth-service (login flow) and apps/ats-service
      // (portal reads, P2). Mirrors tsconfig.base.json; the add-alias-in-same-PR lesson.
      '@aramo/portal-identity': resolve(root, 'libs/portal-identity/src/index.ts'),
      // Cold-Ingest Extraction — the resolved-arrival → declared-evidence poll
      // (scope:cip). Mirrors tsconfig.base.json @aramo/cold-ingest-extraction so
      // vitest resolves the apps/ats-service AppModule import + the lib's unit/integration
      // specs.
      '@aramo/cold-ingest-extraction': resolve(root, 'libs/cold-ingest-extraction/src/index.ts'),
      '@aramo/consent': resolve(root, 'libs/consent/src/index.ts'),
      '@aramo/documents': resolve(root, 'libs/documents/src/index.ts'),
      '@aramo/ats-documents': resolve(root, 'libs/ats-documents/src/index.ts'),
      '@aramo/documents-contracts': resolve(root, 'libs/documents-contracts/src/index.ts'),
      '@aramo/documents-rendering': resolve(root, 'libs/documents-rendering/src/index.ts'),
      '@aramo/documents-runtime': resolve(root, 'libs/documents-runtime/src/index.ts'),
      '@aramo/sign': resolve(root, 'libs/sign/src/index.ts'),
      // Client Rule Consolidation C2 — the pure Sign client rules (scope:sign,
      // type:client-shared), imported by libs/sign, apps/sign-web and mobile/sign.
      // Mirrors tsconfig.base.json (the add-alias-in-same-PR lesson).
      '@aramo/sign-client': resolve(root, 'libs/sign-client/src/index.ts'),
      // SIGN-FREE-PARITY-1 S6 — the Sign-scoped cloud storage connector (scope:sign),
      // imported by apps/sign-service. Mirrors tsconfig.base.json.
      '@aramo/sign-cloud-storage': resolve(root, 'libs/sign-cloud-storage/src/index.ts'),
      // FIELD-PARITY-1 P1-1 (ruling R-4) — the one field catalog (scope:shared,
      // type:client-shared). Mirrors tsconfig.base.json.
      '@aramo/sign-fields': resolve(root, 'libs/sign-fields/src/index.ts'),
      '@aramo/template-content': resolve(root, 'libs/template-content/src/index.ts'),
      '@aramo/template-html': resolve(root, 'libs/template-html/src/index.ts'),
      '@aramo/template-fill': resolve(root, 'libs/template-fill/src/index.ts'),
      // SUBDOMAIN-1 S-1 — the one address rule (scope:shared, type:client-shared). Mirrors tsconfig.base.json.
      '@aramo/tenant-address': resolve(root, 'libs/tenant-address/src/index.ts'),
      '@aramo/org-connections': resolve(root, 'libs/org-connections/src/index.ts'),
      '@aramo/auth-connections': resolve(root, 'libs/auth-connections/src/index.ts'),
      '@aramo/org-connections-store': resolve(root, 'libs/org-connections-store/src/index.ts'),
      // FIELD-PARITY-1 P1-5 — the one web placement editor (scope:shared). Mirrors tsconfig.base.json.
      '@aramo/field-placement-web': resolve(root, 'libs/field-placement-web/src/index.ts'),
      // ATI-SEP-1 T0 (ADR-0036) — the Talent Intelligence libs (own database, scope:intelligence)
      // and the shared ATS ⇄ TI contract (scope:shared). Mirrors tsconfig.base.json.
      '@aramo/intelligence-contracts': resolve(root, 'libs/intelligence-contracts/src/index.ts'),
      '@aramo/intelligence-core': resolve(root, 'libs/intelligence-core/src/index.ts'),
      // ATI-SEP-1 T8 — the ATS-side TI integration (scope:ats; HTTP + contracts only).
      '@aramo/intelligence-integration': resolve(root, 'libs/intelligence-integration/src/index.ts'),
      // PR-A2 Gate 5 — first ATS-domain leaves (company + contact). Mirrors
      // tsconfig.base.json aliases so vitest runtime resolves the AppModule
      // imports + cross-lib edge contact -> company in the integration specs.
      '@aramo/client-talent-restriction': resolve(root, 'libs/client-talent-restriction/src/index.ts'),
      '@aramo/company': resolve(root, 'libs/company/src/index.ts'),
      '@aramo/contact': resolve(root, 'libs/contact/src/index.ts'),
      '@aramo/ai-draft': resolve(root, 'libs/ai-draft/src/index.ts'),
      // PR-A4 Gate 5 — attachment leaf (polymorphic file metadata,
      // typed owner_type discriminator). Imports @aramo/talent-record
      // for service-layer owner validation on the `talent` owner path.
      '@aramo/attachment': resolve(root, 'libs/attachment/src/index.ts'),
      '@aramo/audit': resolve(root, 'libs/audit/src/index.ts'),
      // T2-P3B — canonical Selection domain (@aramo/selection). The folded
      // /v1/selections controller + relocated consumers (evidence,
      // outbox-publisher, record-reconcile, seed-e2e) resolve the domain here.
      '@aramo/selection': resolve(root, 'libs/selection/src/index.ts'),
      // COMMERCE-OWNER-1 R-12 — the database-free commerce surface (guard, decorator, billable products).
      '@aramo/commerce-contracts': resolve(root, 'libs/commerce-contracts/src/index.ts'),
      // PR-A1b §2 — new leaf lib hosting EntitlementGuard + @RequireCapability
      // decorator. Mirrors tsconfig.base.json @aramo/entitlement alias so
      // vitest runtime resolves the AppModule import (apps/ats-service wires
      // EntitlementModule).
      '@aramo/entitlement': resolve(root, 'libs/entitlement/src/index.ts'),
      '@aramo/events': resolve(root, 'libs/events/src/index.ts'),
      '@aramo/evidence': resolve(root, 'libs/evidence/src/index.ts'),
      '@aramo/examination': resolve(root, 'libs/examination/src/index.ts'),
      // PR-A8-4 Gate 5 — export leaf (ATS CSV export, R10 + A3-visibility
      // guarded). Mirrors tsconfig.base.json @aramo/export alias so the
      // vitest runtime resolves the AppModule import (apps/ats-service wires
      // ExportModule) and the apps/ats-service integration spec.
      '@aramo/export': resolve(root, 'libs/export/src/index.ts'),
      // AUTHZ-D5 — field-masking leaf (the scope→field-set map + the
      // omit-by-scope function; cycle-safe terminal lib called from the
      // apps/ats-service CompensationFieldMaskInterceptor). Mirrors
      // tsconfig.base.json @aramo/field-masking alias so vitest runtime
      // resolves the apps/ats-service AppModule import + the D5 catalog tests.
      '@aramo/field-masking': resolve(root, 'libs/field-masking/src/index.ts'),
      // D-7(b) (LOCKED) S0 — the database-free identity contracts. Listed BEFORE @aramo/identity:
      // an alias matches its prefix.
      '@aramo/identity-contracts': resolve(root, 'libs/identity-contracts/src/index.ts'),
      '@aramo/identity': resolve(root, 'libs/identity/src/index.ts'),
      // PR-A8-1 Gate 5 — import-engine leaf (audited reversible batches
      // + partial-commit). Mirrors tsconfig.base.json alias so vitest
      // runtime resolves the apps/ats-service AppModule import + the A8-1
      // integration spec.
      '@aramo/import': resolve(root, 'libs/import/src/index.ts'),
      '@aramo/integration': resolve(root, 'libs/integration/src/index.ts'),
      '@aramo/ingestion': resolve(root, 'libs/ingestion/src/index.ts'),
      '@aramo/job-distribution': resolve(root, 'libs/job-distribution/src/index.ts'),
      '@aramo/job-domain': resolve(root, 'libs/job-domain/src/index.ts'),
      '@aramo/matching': resolve(root, 'libs/matching/src/index.ts'),
      // COMM-C3 engagement — Tenant Engagement Policy domain. Mirrors the
      // tsconfig.base.json @aramo/engagement path so vitest resolves it for the
      // submit-talent gate + admin API consumers.
      '@aramo/engagement': resolve(root, 'libs/engagement/src/index.ts'),
      // COMM-C2B microsoft-graph — Microsoft 365 delegated provider (scope:ats).
      // Mirrors the tsconfig.base.json @aramo/microsoft-graph path so vitest
      // resolves the domain/ports for lib specs + the apps/ats-service composition root.
      '@aramo/microsoft-graph': resolve(root, 'libs/microsoft-graph/src/index.ts'),
      // PR-1 policy-engine (ADR-0024 §D7) — the stateless, dependency-free
      // boundary evaluator. Mirrors the tsconfig.base.json @aramo/policy-engine
      // path so vitest resolves it once PR-2/PR-3 consumers import it.
      '@aramo/policy-engine': resolve(root, 'libs/policy-engine/src/index.ts'),
      // PR-2 policy-store (ADR-0024 §D7/§D17b) — persistence/versioning for
      // policy packages. Mirrors the tsconfig.base.json @aramo/policy-store
      // path so vitest resolves it for future consumers; its own tests import
      // it by relative path.
      '@aramo/policy-store': resolve(root, 'libs/policy-store/src/index.ts'),
      // PR-A1c §2 — new leaf lib hosting the recordUsage helper. Mirrors
      // tsconfig.base.json @aramo/metering alias so vitest runtime
      // resolves the helper from selection + submittal repos (the two
      // domains that emit metered events inside their existing
      // $transaction arrays). Leaf: deps = @aramo/common + 'uuid'; no
      // back-edge into any domain.
      '@aramo/metering': resolve(root, 'libs/metering/src/index.ts'),
      // COMMERCE-OWNER-1 S5 (R-8) — the product usage outboxes and their relay.
      '@aramo/usage-outbox': resolve(root, 'libs/usage-outbox/src/index.ts'),
      // Multi-Provider directive §B — plan/subscription/allowance authority.
      '@aramo/subscription': resolve(root, 'libs/subscription/src/index.ts'),
      // Multi-Provider directive §D/§E — provider selection + frozen request routes.
      '@aramo/signature-routing': resolve(root, 'libs/signature-routing/src/index.ts'),
      // Email-S1 — generic transactional mailer leaf. Invite-S2 wires
      // MailerModule into IdentityModule (the invite/acceptance email path),
      // so apps/ats-service + libs/identity specs that boot that graph resolve
      // @aramo/mailer at vitest runtime. Mirrors tsconfig.base.json.
      // (The add-alias-in-same-PR lesson.)
      '@aramo/mailer': resolve(root, 'libs/mailer/src/index.ts'),
      // A8-3a — new leaf lib hosting the S3 object-storage substrate
      // (S3 client + presigned PUT/GET helpers + tenant-scoped key
      // convention + PII-floor access-log redaction). Mirrors
      // tsconfig.base.json @aramo/object-storage alias so vitest
      // runtime resolves the apps/ats-service AppModule import.
      '@aramo/object-storage': resolve(root, 'libs/object-storage/src/index.ts'),
      // M6 PR-2 §4 — new leaf lib hosting the relocated outbox-publisher.
      // Mirrors tsconfig.base.json @aramo/outbox-publisher alias so
      // vitest runtime resolves the apps/ats-service AppModule import.
      '@aramo/outbox-publisher': resolve(root, 'libs/outbox-publisher/src/index.ts'),
      // M3 PR-9 §4.4 — portal lib alias for vitest runtime so the
      // AppModule import in pact/provider/src/verify-api.ts (and the
      // apps/ats-service negative-shape integration spec) resolves PortalModule.
      '@aramo/portal': resolve(root, 'libs/portal/src/index.ts'),
      // PR-A5a Gate 5 — pipeline state-machine leaf (sibling to activity).
      // Mirrors tsconfig.base.json alias so vitest runtime resolves the
      // apps/ats-service AppModule import + the state-machine proof spec.
      '@aramo/pipeline': resolve(root, 'libs/pipeline/src/index.ts'),
      '@aramo/placement': resolve(root, 'libs/placement/src/index.ts'),
      // Track 3 / E2 — pre-start-requirement leaf (scope:ats). Mirrors the
      // tsconfig.base.json @aramo/pre-start-requirement alias so vitest runtime
      // resolves the apps/ats-service AppModule import + the integration specs.
      '@aramo/pre-start-requirement': resolve(root, 'libs/pre-start-requirement/src/index.ts'),
      // PR-A7 Gate 5 — reporting + dashboard leaf (ATS-internal read
      // aggregator over the 8 ATS-side schemas; NO Core/selection/
      // submittal read, the seam-exclusion is structural). Mirrors
      // tsconfig.base.json alias so vitest runtime resolves the
      // apps/ats-service AppModule import + the A7 integration spec.
      '@aramo/reporting': resolve(root, 'libs/reporting/src/index.ts'),
      // PR-A3 Gate 5 — second ATS-domain leaf (requisition). Mirrors
      // tsconfig.base.json alias so vitest runtime resolves the
      // AppModule import + the assignment-visibility integration spec.
      '@aramo/requisition': resolve(root, 'libs/requisition/src/index.ts'),
      // A8-3b — resume parse leaf (deterministic text-extraction + heuristic
      // field-extraction; NO LLM per ADR-0015 Decision 10). Mirrors
      // tsconfig.base.json @aramo/resume-parse alias so vitest runtime
      // resolves the apps/ats-service AppModule import + the A8-3b integration spec.
      //
      // Lesson APPLIED PROACTIVELY (A8-3a 6th-place lesson, confirmed by
      // use here): adding the vitest alias entry IN THE SAME PR as the lib
      // introduction, instead of discovering at suite-load.
      '@aramo/resume-parse': resolve(root, 'libs/resume-parse/src/index.ts'),
      // PR-A6 Gate 5+6 (combined) — saved-list leaf (typed-polymorphic
      // static-list, the A4 shape generalized to all 4 ATS entities).
      // Mirrors tsconfig.base.json alias so vitest runtime resolves
      // the apps/ats-service AppModule import + the A6 integration spec.
      '@aramo/saved-list': resolve(root, 'libs/saved-list/src/index.ts'),
      // Settings S1 — settings leaf (the tenant-config foundation:
      // TenantSettingService + the closed-set KNOWN_SETTINGS registry).
      // Mirrors tsconfig.base.json @aramo/settings alias so vitest runtime
      // resolves the apps/ats-service AppModule import (SettingsModule wiring) +
      // the settings-tenant-get integration spec.
      '@aramo/settings': resolve(root, 'libs/settings/src/index.ts'),
      '@aramo/skills-taxonomy': resolve(root, 'libs/skills-taxonomy/src/index.ts'),
      '@aramo/canonical-reconcile': resolve(root, 'libs/canonical-reconcile/src/index.ts'),
      // Fix-Slice-1 — sourced-talent L1 staging leaf (scope:ats since ATI-SEP-1 T10 WP2). Mirrors the
      // tsconfig.base.json @aramo/sourced-talent path so vitest runtime resolves
      // the public surface. No consumer imports it yet (substrate-only slice);
      // the alias lands now for template parity + fix-slice-2's cross-lib wiring.
      '@aramo/sourced-talent': resolve(root, 'libs/sourced-talent/src/index.ts'),
      '@aramo/client-submittal-policy': resolve(root, 'libs/client-submittal-policy/src/index.ts'),
      '@aramo/submittal': resolve(root, 'libs/submittal/src/index.ts'),
      '@aramo/submittal-eligibility': resolve(
        root,
        'libs/submittal-eligibility/src/index.ts',
      ),
      // Track-0 (Tenant Reset & Archive) — the reset engine + append-only
      // ResetBatch store. Mirrors the tsconfig.base.json @aramo/tenant-reset
      // alias so vitest runtime resolves the apps/ats-service integration spec import.
      '@aramo/tenant-reset': resolve(root, 'libs/tenant-reset/src/index.ts'),
      '@aramo/talent-embedding': resolve(root, 'libs/talent-embedding/src/index.ts'),
      '@aramo/talent-evidence': resolve(root, 'libs/talent-evidence/src/index.ts'),
      // Gate-1 G1-A — talent-extraction (declared-evidence production; 3rd
      // ai-draft consumer per ADR-0015 v1.3).
      '@aramo/talent-extraction': resolve(root, 'libs/talent-extraction/src/index.ts'),
      // PR-A4 Gate 5 — talent-record leaf (the ATS recruiter-facing
      // talent record; renamed from `talent` to avoid collision with
      // Core libs/talent identity. Amendment §3.)
      '@aramo/talent-record': resolve(root, 'libs/talent-record/src/index.ts'),
      '@aramo/talent-intelligence': resolve(root, 'libs/talent-intelligence/src/index.ts'),
      // Tasks backend — task leaf (the actionable/assignable to-do; the last
      // core recruiter surface). Mirrors tsconfig.base.json @aramo/task alias
      // so vitest runtime resolves the apps/ats-service AppModule import (TaskModule +
      // the TASK_ASSIGNEE_VALIDATOR override). The add-alias-in-same-PR lesson.
      '@aramo/task': resolve(root, 'libs/task/src/index.ts'),
      // AUTHZ-D4b Gate 6 — visibility leaf (the composed predicate +
      // global interceptor). Mirrors tsconfig.base.json @aramo/visibility
      // alias so vitest runtime resolves the apps/ats-service AppModule import
      // and the authz-d4b-visibility-matrix integration spec.
      '@aramo/visibility': resolve(root, 'libs/visibility/src/index.ts'),
    },
  },
  test: {
    globals: false,
    environment: 'node',
    // Invite-S2 — the test environment uses the STUB mailer. Once
    // MailerModule is wired into IdentityModule, every spec that boots the
    // apps/ats-service / libs/identity graph instantiates MAILER_PORT, whose factory
    // fails LOUD if MAILER_PROVIDER is unset. Defaulting it to 'stub' here
    // (one touch) keeps the existing integration specs green and preserves
    // the fail-loud posture for real boots (prod sets MAILER_PROVIDER=ses).
    // The mailer's own DI spec save/restores these keys, so it is unaffected.
    env: {
      MAILER_PROVIDER: 'stub',
      // Domain-Enforcement P2b — DnsResolverModule (wired into IdentityModule,
      // apps/ats-service graph) binds DNS_RESOLVER_PORT via a factory that fails LOUD if
      // DNS_PROVIDER is unset. Defaulting it to 'stub' here (one touch) keeps the
      // integration specs green and preserves fail-loud for real boots (the box
      // sets DNS_PROVIDER=node). The DNS DI spec save/restores this key.
      DNS_PROVIDER: 'stub',
      // Step 4b — the canonicalization resolver fingerprints verified emails;
      // loadIdentityPepper fails LOUD if ARAMO_IDENTITY_PEPPER is unset. A
      // test-only default keeps specs that boot the canonicalization graph
      // green and preserves fail-loud for real boots (prod sets a real secret).
      // The pepper fail-loud proof save/restores this key for its one assertion.
      ARAMO_IDENTITY_PEPPER: 'vitest-shared-test-pepper',
      // TR-2b B1 — the canonicalization mint is now gated by the fail-loud
      // IdentityIndexAdmissionPolicy (loadIdentityAdmissionPolicy throws if
      // ARAMO_IDENTITY_ADMISSION_POLICY is unset/unknown). A test-only default
      // keeps specs that boot the canonicalization graph green and preserves
      // fail-loud for real boots (the box sets it explicitly). The loader's own
      // fail-loud unit tests save/restore this key for their assertions.
      ARAMO_IDENTITY_ADMISSION_POLICY: 'PORTABLE_ONLY',
    },
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      // Coverage applies to product source only. Generated Prisma clients,
      // tests themselves, and the PrismaService connection wrapper (covered
      // by the integration suite, not unit tests) are excluded.
      include: ['src/lib/**/*.ts'],
      exclude: [
        'src/tests/**',
        '**/*.spec.ts',
        '**/*.test.ts',
        '**/prisma/generated/**',
        'src/lib/prisma/prisma.service.ts',
      ],
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 80,
        statements: 80,
      },
    },
  },
});

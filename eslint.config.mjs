// Aramo Core ESLint flat config (Nx 22 default format).
//
// Two-tier vocabulary enforcement (per ADR-0001 decision; precedent set in PR-1):
//   - This file: ESLint `no-restricted-syntax` flags identifiers and string
//     literals containing the locked-vocabulary anti-terms listed in
//     doc/02-claude-code-discipline.md Rule 5 (excluding `linkedin`).
//   - scripts/verify-vocabulary.sh: ripgrep gate that enforces the strict
//     R7 LinkedIn refusal across the entire repo with a sealed allowlist.
//
// `linkedin` deliberately does not appear in this file; it lives only in
// scripts/verify-vocabulary.sh and doc/03-refusal-layer.md (per R7).

import nx from '@nx/eslint-plugin';
import importX from 'eslint-plugin-import-x';

// Vocabulary anti-terms (Rule 5) as reusable no-restricted-syntax selectors, so the
// apps/** raw-element guard below can re-declare no-restricted-syntax (flat-config
// overrides per rule id) WITHOUT dropping vocabulary enforcement.
const VOCAB_RESTRICTED = [
  { selector: 'Identifier[name=/candidate/i]', message: "Use 'talent' (not 'candidate') — see doc/02-claude-code-discipline.md Rule 5." },
  { selector: 'Literal[value=/candidate/i]', message: "Use 'talent' (not 'candidate') in string literals — see doc/02-claude-code-discipline.md Rule 5." },
  { selector: 'Identifier[name=/customer/i]', message: "Use 'tenant' (not 'customer') — see doc/02-claude-code-discipline.md Rule 5." },
  { selector: 'Literal[value=/customer/i]', message: "Use 'tenant' (not 'customer') in string literals — see doc/02-claude-code-discipline.md Rule 5." },
  { selector: 'Identifier[name=/outreach/i]', message: "Use 'selection' (not 'outreach' as entity name) — see doc/02-claude-code-discipline.md Rule 5." },
  { selector: 'Literal[value=/outreach/i]', message: "Use 'selection' (not 'outreach' as entity name) in string literals — see doc/02-claude-code-discipline.md Rule 5." },
  { selector: 'Identifier[name=/evaluation/i]', message: "Use 'examination' (not 'evaluation' as entity name) — see doc/02-claude-code-discipline.md Rule 5." },
  { selector: 'Literal[value=/evaluation/i]', message: "Use 'examination' (not 'evaluation' as entity name) in string literals — see doc/02-claude-code-discipline.md Rule 5." },
  { selector: 'Identifier[name=/submission/i]', message: "Use 'submittal' (not 'submission' as entity name) — see doc/02-claude-code-discipline.md Rule 5." },
  { selector: 'Literal[value=/submission/i]', message: "Use 'submittal' (not 'submission' as entity name) in string literals — see doc/02-claude-code-discipline.md Rule 5." },
];

// G1 / R2 (Aramo-UI-HotFix-Console-Defect-Register-v1_0-LOCKED) — the fail-closed
// raw interactive-control guard. Native interactive elements are BANNED in
// application code (apps/**); use the @aramo/fe-foundation primitives (with
// `unstyled` to preserve an existing app-owned presentation class). The native
// elements live ONLY inside libs/fe-foundation (not matched by the apps block).
// A genuinely uncovered native need (file/hidden, custom-layout radio) uses a
// narrowly-commented `eslint-disable-next-line no-restricted-syntax` (A3).
const RAW_ELEMENT_COMPONENT = {
  button: 'Button',
  input: 'Input (or Checkbox for type=checkbox)',
  select: 'Select',
  textarea: 'TextArea',
  dialog: 'Dialog',
};
const RAW_ELEMENT_RESTRICTED = Object.entries(RAW_ELEMENT_COMPONENT).map(([el, comp]) => ({
  selector: `JSXOpeningElement[name.name='${el}']`,
  message: `Raw <${el}> is banned in app code (G1/R2). Use the @aramo/fe-foundation ${comp} component — add \`unstyled\` to keep an existing app-owned class. A genuinely native need uses a commented eslint-disable-next-line no-restricted-syntax.`,
}));

// I15 (ADR-0029) — the CIP(Pipeline)⊥ATS import wall, enforced by nx module
// boundaries via project scope tags (libs/<lib>/project.json "tags").
//   - scope:cip MUST NOT import scope:ats  ← THE WALL
//   - scope:ats MAY import scope:cip       ← the allowed direction (ATS consumes Pipeline)
//   - scope:boundary spans neither cluster's workflow (job-domain, consent)
//   - scope:shared is leaf infra (depends only on shared)
// Platform-Console Increment-1 (ADR-0029 R-TAGS) adds the platform tier:
//   - scope:platform is the Platform Console cluster (apps/platform-admin, the
//     future apps/platform-web FE). It MUST NOT import scope:ats or scope:cip —
//     the platform tier operates on the identity/tenant substrate only, never a
//     tenant's ATS or Pipeline workflow. Its dependency closure is verified
//     scope:shared-only (Increment-1 pre-flight), so the leaf + boundary + self
//     set below covers it with headroom and no ats/cip reach.
// Portal P1 PR-3 (§PR-3.1 boundary-tag rider) adds the portal tier:
//   - scope:portal is the talent-facing Portal cluster (apps/portal-web). Like
//     the platform tier it MUST NOT import scope:ats or scope:cip (a tenant's
//     ATS/Pipeline workflow) — AND, being a distinct cluster, it does not reach
//     scope:platform either. It is HTTP-only against /v1/portal (no backend-lib
//     import); its closure is scope:shared (fe-foundation) + boundary + self.
//     A dedicated tag (over reusing scope:platform) walls it from BOTH the ATS
//     and the console clusters and keeps the portal its own architectural unit.
// The trailing '*' rule leaves untagged sources (apps composition roots, the
// pact provider harness) unconstrained — the wall governs the tagged libs.
// Proven to fire by libs/matching/src/tests/i15-negative-control.spec.ts (CIP⊥ATS),
// apps/platform-admin/src/tests/platform-negative-control.spec.ts (PLATFORM⊥ATS),
// apps/portal-web/src/tests/portal-web-negative-control.spec.ts (PORTAL⊥ATS),
// apps/org-service/src/tests/org-negative-control.spec.ts (ORG⊥ATS, Phase 3 D-a),
// apps/documents-service/src/tests/documents-negative-control.spec.ts (DOCUMENTS⊥ATS, documents R-1),
// apps/commerce-service/src/tests/commerce-negative-control.spec.ts (COMMERCE⊥ATS and ⊥boundary, COMMERCE-OWNER-1),
// apps/sign-service/src/tests/sign-negative-control.spec.ts (SIGN⊥ATS: sign-service is
// tagged scope:sign by Aramo-Sign-Domain-Isolation-Reconciliation-V1 §3 H-1), and
// libs/intelligence-core/src/tests/intelligence-boundary-negative-control.spec.ts
// (ATS⊥INTELLIGENCE, CIP⊥INTELLIGENCE, INTELLIGENCE⊥ATS/CIP — ATI-SEP-1 A7).
const SCOPE_DEP_CONSTRAINTS = [
  { sourceTag: 'scope:cip', onlyDependOnLibsWithTags: ['scope:cip', 'scope:boundary', 'scope:shared'], notDependOnLibsWithTags: ['scope:intelligence'] },
  // ATI-SEP-1 A7 — scope:ats keeps its legacy scope:cip edge until T10 retires the
  // trust substrate, but may NEVER reach scope:intelligence (Add Talent has no TI dependency).
  { sourceTag: 'scope:ats', onlyDependOnLibsWithTags: ['scope:ats', 'scope:cip', 'scope:boundary', 'scope:shared'], notDependOnLibsWithTags: ['scope:intelligence'] },
  // ATI-SEP-1 A7 (ADR-0036 Decision 1) — scope:intelligence is the Talent Intelligence
  // service (apps/talent-intelligence-service + libs/intelligence-core): its own product,
  // its own database. Its legal closure is scope:intelligence + scope:shared ONLY — no
  // scope:ats, scope:cip, scope:boundary, scope:platform, scope:portal or scope:sign.
  // The only code it shares with the ATS is libs/intelligence-contracts (scope:shared).
  { sourceTag: 'scope:intelligence', onlyDependOnLibsWithTags: ['scope:intelligence', 'scope:shared'] },
  { sourceTag: 'scope:platform', onlyDependOnLibsWithTags: ['scope:platform', 'scope:boundary', 'scope:shared'] },
  { sourceTag: 'scope:portal', onlyDependOnLibsWithTags: ['scope:portal', 'scope:boundary', 'scope:shared'] },
  // DOC-4 (R-4-2) + Sign Unified Product S-2 — scope:sign is the ONE Aramo Sign
  // application wall (apps/sign-web at sign.aramo.ai: the signed-in workspace and
  // guest signing). It must NOT reach scope:ats, scope:cip, scope:platform or
  // scope:portal — it talks only to the Sign surfaces over HTTP. Its guest zone
  // additionally imports no @aramo library at all (apps/sign-web/src/zones.spec.ts).
  { sourceTag: 'scope:sign', onlyDependOnLibsWithTags: ['scope:sign', 'scope:boundary', 'scope:shared'] },
  // PX-V1 §8 (D-4) — scope:esign-sender was the separate sender-console wall
  // (apps/esign-web, retired by Sign Unified Product S-2). Kept so a stray
  // project tagged with it stays walled.
  { sourceTag: 'scope:esign-sender', onlyDependOnLibsWithTags: ['scope:esign-sender', 'scope:boundary', 'scope:shared'] },
  // Auth-Decoupling PR-5b (ADR-0021 §4) — scope:auth is the portable identity core
  // (libs/auth-core). It must NOT reach scope:ats, scope:cip, scope:platform, or
  // scope:portal; its legal closure is scope:auth + scope:boundary + scope:shared
  // (common/auth/auth-storage are all scope:shared). The adapters + composition root
  // stay in apps/auth-service, which API-RENAME-1 (LOCKED) R-6 tags scope:auth too (its
  // imports already sit inside this closure).
  { sourceTag: 'scope:auth', onlyDependOnLibsWithTags: ['scope:auth', 'scope:boundary', 'scope:shared'] },
  // API-RENAME-1 (LOCKED) R-6 — the organization layer (Org Home today; org-service in
  // Phase 3): organization code reaches only its own scope plus the boundary and shared libs.
  // SIGNUP-SMS-ORG-1 (LOCKED) AC-2 — no scope:boundary: org-service texts signup codes itself, so no
  // organization project depends on the Sign (libs/sign) or Documents (libs/documents-contracts) libs; scope:sign
  // (libs/sign-client) was never allowed.
  { sourceTag: 'scope:org', onlyDependOnLibsWithTags: ['scope:org', 'scope:shared'], notDependOnLibsWithTags: ['scope:intelligence'] },
  // Aramo-Documents-Service-Directive-v1_0-LOCKED R-1 — the documents service (templates and
  // rendering, apps/documents-service): its own scope plus the boundary and shared libs only — never
  // an ATS, Sign, organization or Talent Intelligence lib. Proven by
  // apps/documents-service/src/tests/documents-negative-control.spec.ts.
  { sourceTag: 'scope:documents', onlyDependOnLibsWithTags: ['scope:documents', 'scope:boundary', 'scope:shared'], notDependOnLibsWithTags: ['scope:intelligence'] },
  // COMMERCE-OWNER-1 (LOCKED bddec0fe) R-1 / R-12 — the commerce service (apps/commerce-service), the
  // only owner of the entitlement, subscription and metering schemas: its own scope plus the shared
  // libs only — never an ATS, Sign, Documents, organization, boundary or Talent Intelligence lib.
  // S6 retagged libs/entitlement, libs/subscription and libs/metering scope:commerce (R-12).
  { sourceTag: 'scope:commerce', onlyDependOnLibsWithTags: ['scope:commerce', 'scope:shared'], notDependOnLibsWithTags: ['scope:intelligence'] },
  // Client Rule Consolidation C2-4 — libs/sign (scope:boundary) imports the pure Sign client
  // rules from libs/sign-client (type:client-shared), so the server uses the same copy.
  { sourceTag: 'scope:boundary', onlyDependOnLibsWithTags: ['scope:boundary', 'scope:shared', 'type:client-shared'] },
  // Aramo-Sign-Client-Rule-Consolidation-Directive-v1_0-LOCKED §1 G-3 / §4 C2-1 —
  // type:client-shared (libs/sign-client) is pure TypeScript that runs on the device
  // (mobile/sign, Hermes) and in the browser (apps/sign-web). It may import only other
  // type:client-shared libs and NO npm package at all (no React, React Native, Prisma,
  // Nest, ...): the one allowed external import is vitest/config for its vitest.config.ts.
  // node:* built-ins, Buffer and DOM globals are banned by the file-scoped rule for
  // libs/sign-client below.
  { sourceTag: 'type:client-shared', onlyDependOnLibsWithTags: ['type:client-shared'], allowedExternalImports: ['vitest/config'] },
  // FIELD-PARITY-1 P1-1 (ruling R-4) — libs/sign-fields is tagged BOTH scope:shared (so the
  // console, Sign, the documents libraries and the shared web UI may import it) and
  // type:client-shared (so libs/sign-client may import and re-export it). It imports nothing.
  { sourceTag: 'scope:shared', onlyDependOnLibsWithTags: ['scope:shared'] },
  { sourceTag: '*', onlyDependOnLibsWithTags: ['*'] },
];

export default [
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/build/**',
      '**/coverage/**',
      '**/.nx/**',
      '**/prisma/generated/**',
      '**/playwright-report/**',
      '**/test-results/**',
      // Generated data module: the embedded Apache-2.0 signature font as one
      // base64 string (too large for the parser; nothing to lint).
      'libs/documents-rendering/src/lib/fonts/*.font.ts',
      // I15 negative-control fixture: a committed, deliberate scope:cip →
      // scope:ats import that must NOT red the real gate. The wall-fires spec
      // (libs/matching/src/tests/i15-negative-control.spec.ts) lints it
      // explicitly with `eslint --no-ignore` to prove the boundary rule rejects
      // it. Also tsconfig.lib.json-excluded from the matching build.
      '**/i15-negative-control/**',
      // Platform-Console Increment-1 negative control: a committed, deliberate
      // scope:platform → scope:ats import that must NOT red the real gate. The
      // wall-fires spec (apps/platform-admin/src/tests/platform-negative-control.spec.ts)
      // lints it explicitly with `eslint --no-ignore` to prove the boundary rule
      // rejects it. Also tsconfig.app.json-excluded from the platform-admin build.
      '**/platform-negative-control/**',
      // Portal P1 PR-3 negative control: a committed, deliberate scope:portal →
      // scope:ats import that must NOT red the real gate. The wall-fires spec
      // (apps/portal-web/src/tests/portal-web-negative-control.spec.ts) lints it
      // explicitly with `eslint --no-ignore` to prove the boundary rule rejects
      // it. Also tsconfig.app.json-excluded from the portal-web build.
      '**/portal-negative-control/**',
      // Auth-Decoupling PR-5b negative control: a committed, deliberate
      // scope:auth → scope:ats import that must NOT red the real gate. The
      // wall-fires spec (libs/auth-core/src/tests/auth-negative-control.spec.ts)
      // lints it explicitly with `eslint --no-ignore` to prove the boundary rule
      // rejects it. Also tsconfig.lib.json-excluded from the auth-core build.
      '**/auth-negative-control/**',
      // ATI-SEP-1 A7 negative controls: committed, deliberate breaches of the
      // ATS / Talent Intelligence wall (tools/intelligence-boundary-probes/*). The
      // wall-fires spec (libs/intelligence-core/src/tests/intelligence-boundary-negative-control.spec.ts)
      // lints them explicitly with `eslint --no-ignore` to prove the rule rejects them.
      '**/intelligence-negative-control/**',
      // Aramo-Sign-Domain-Isolation-Reconciliation-V1 §3 H-1 negative control: a committed,
      // deliberate scope:sign → scope:ats import in apps/sign-service. The wall-fires spec
      // (apps/sign-service/src/tests/sign-negative-control.spec.ts) lints it explicitly with
      // `eslint --no-ignore` to prove the rule rejects it.
      '**/sign-negative-control/**',
      // Phase 3 (LOCKED) D-a — the ORG⊥ATS negative-control fixture; its wall-fires spec
      // (apps/org-service/src/tests/org-negative-control.spec.ts) lints it with --no-ignore.
      '**/org-negative-control/**',
      // Aramo-Documents-Service-Directive-v1_0-LOCKED R-1 — the DOCUMENTS⊥ATS negative-control fixture;
      // its wall-fires spec (apps/documents-service/src/tests/documents-negative-control.spec.ts)
      // lints it with --no-ignore.
      '**/documents-negative-control/**',
      // COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 — the COMMERCE⊥ATS / COMMERCE⊥BOUNDARY negative-control
      // fixture; its wall-fires spec (apps/commerce-service/src/tests/commerce-negative-control.spec.ts)
      // lints it with --no-ignore.
      '**/commerce-negative-control/**',
    ],
  },
  ...nx.configs['flat/base'],
  ...nx.configs['flat/typescript'],
  ...nx.configs['flat/javascript'],
  {
    files: ['**/*.{ts,tsx,js,jsx,mjs,cjs}'],
    rules: {
      '@nx/enforce-module-boundaries': [
        'error',
        {
          enforceBuildableLibDependency: true,
          allow: [],
          depConstraints: SCOPE_DEP_CONSTRAINTS,
        },
      ],
    },
  },
  // Client Rule Consolidation G-3 — libs/sign-client is pure: no Node built-ins, no Buffer,
  // no DOM or Node globals (it runs on Hermes, in the browser and on the server alike).
  // FIELD-PARITY-1 P1-1 — libs/sign-fields (the one field catalog, which libs/sign-client
  // re-exports) runs in the same places and is held to the same rule.
  {
    files: ['libs/sign-client/src/**/*.ts', 'libs/sign-fields/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [{ group: ['node:*', 'fs', 'path', 'crypto', 'buffer', 'util'], message: 'libs/sign-client is pure TypeScript: no Node built-ins (G-3).' }] },
      ],
      'no-restricted-globals': [
        'error',
        { name: 'Buffer', message: 'libs/sign-client runs on device: no Buffer (G-3).' },
        { name: 'process', message: 'libs/sign-client is pure: no process (G-3).' },
        { name: 'require', message: 'libs/sign-client is ESM (G-3).' },
        { name: 'window', message: 'libs/sign-client is pure: no DOM (G-3).' },
        { name: 'document', message: 'libs/sign-client is pure: no DOM (G-3).' },
        { name: 'localStorage', message: 'libs/sign-client is pure: no DOM (G-3).' },
        { name: 'fetch', message: 'libs/sign-client is pure: no network (G-3).' },
      ],
    },
  },
  // ATI-SEP-1 A7 — the UNTAGGED composition roots (apps/ats-service, apps/auth-service,
  // apps/ats-web, apps/home-web) fall under the trailing '*' rule, which would
  // let them import scope:intelligence (apps/sign-service is tagged scope:sign,
  // whose own constraint already excludes it). They must not: the ATS
  // reaches Talent Intelligence over HTTP only, through @aramo/intelligence-contracts
  // (scope:shared). File-scoped override; the TI app itself is excluded.
  {
    files: ['apps/**/*.{ts,tsx,js,jsx,mjs,cjs}'],
    ignores: ['apps/talent-intelligence-service/**'],
    rules: {
      '@nx/enforce-module-boundaries': [
        'error',
        {
          enforceBuildableLibDependency: true,
          allow: [],
          depConstraints: [...SCOPE_DEP_CONSTRAINTS, { sourceTag: '*', notDependOnLibsWithTags: ['scope:intelligence'] }],
        },
      ],
    },
  },
  // COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 / AC-2 (S6) — libs/entitlement, libs/subscription and libs/metering are
  // scope:commerce: no production file outside apps/commerce-service imports them (the scope constraints above;
  // proven independently of lint by apps/commerce-service/src/tests/commerce-owner-imports.spec.ts). Test-environment
  // exception, narrowly scoped (the pact-provider precedent below): the gated real-Postgres *.integration.spec.ts
  // files of the other services keep building the real commerce services in-process to exercise their routes
  // end to end (typed divergence DV-S6-4). Unit specs fake the @aramo/commerce-contracts ports instead.
  {
    files: ['apps/*/src/tests/**/*.integration.spec.ts', 'libs/identity/src/tests/**/*.integration.spec.ts'],
    ignores: ['apps/commerce-service/**', 'apps/talent-intelligence-service/**'],
    rules: {
      '@nx/enforce-module-boundaries': [
        'error',
        {
          enforceBuildableLibDependency: true,
          allow: ['@aramo/entitlement', '@aramo/subscription', '@aramo/metering'],
          depConstraints: [...SCOPE_DEP_CONSTRAINTS, { sourceTag: '*', notDependOnLibsWithTags: ['scope:intelligence'] }],
        },
      ],
    },
  },
  // PR-1 precedent: eslint-plugin-import-x substituted for eslint-plugin-import
  // due to the latter's peer range stopping at ESLint 9. Two rules enabled:
  // import-x/order (style consistency) and import-x/no-cycle (DAG discipline
  // across the 13-module monorepo). ADR-0001 (PR-1.1) will document this
  // substitution in Decision section 2 (tooling pins).
  {
    files: ['**/*.{ts,tsx,js,jsx,mjs,cjs}'],
    plugins: { 'import-x': importX },
    rules: {
      'import-x/order': [
        'error',
        {
          groups: ['builtin', 'external', 'internal', 'parent', 'sibling', 'index'],
          'newlines-between': 'always',
        },
      ],
      'import-x/no-cycle': [
        'error',
        { maxDepth: Infinity },
      ],
    },
  },
  /**
   * Amendment v1.3 §3.2 (engineering Lead/Architect, 2026-05-15):
   * pact-provider verifier test-bootstraps apps/auth-service's
   * AuthServiceModule for contract verification.
   *
   * PR-14 §4.9 (2026-05-17): extended to also allow @aramo/ats-service so the
   * provider verifier can bootstrap apps/ats-service's AppModule for F7
   * (ingestion-consumer + prohibited-source-type pact verification; the
   * tenant-console-consumer suite named in the original amendment is
   * retired). Production code does not cross this app-boundary.
   * Test-environment exception narrowly scoped to this single project
   * (pact/provider/src → {@aramo/auth-service, @aramo/ats-service}). Future
   * cross-app test bootstraps require separate amendment.
   */
  {
    files: ['pact/provider/src/**/*.{ts,tsx,js,jsx}'],
    rules: {
      '@nx/enforce-module-boundaries': [
        'error',
        {
          enforceBuildableLibDependency: true,
          // PC-6 (Gate-5 amendment): the mock-infra increment overrides the
          // resume backends in the provider verifier — overrideProvider(Class)
          // needs the concrete class import, crossing the test boundary.
          // @aramo/ai-draft NOT added: its provider seam is a string token
          // ('DRAFT_PROVIDER_TOKEN'), overridden by value with no import.
          allow: [
            '@aramo/auth-service',
            '@aramo/ats-service',
            '@aramo/object-storage',
            '@aramo/resume-parse',
            // PC-7c — the tenant-user lifecycle injects Symbol()-keyed ports
            // (TENANT_COGNITO_PORT + AUDIT_FINANCIALS_GATE); overrideProvider on
            // a Symbol needs the token imported by construction. @aramo/mailer
            // NOT added (MAILER_PORT is a plain string token). D-7(b) S7: only verify-org.ts (org-service's own
            // provider verifier) imports it; libs/identity is scope:org and the other verifiers use the
            // @aramo/common org contract fake.
            '@aramo/identity',
            // DOC-3 (2026-09-23): verify-sign.ts test-bootstraps
            // apps/sign-service's AppModule to verify the aramo-core →
            // sign-service provider pact. Production apps/ats-service reaches E-Sign
            // ONLY over HTTP (SignatureProviderPort); this app-boundary crossing
            // is the test-environment exception, narrowly scoped to this project.
            '@aramo/sign-service',
            // ATI-SEP-1: verify-ti.ts test-bootstraps apps/talent-intelligence-service's
            // AppModule to verify the intelligence-integration → talent-intelligence-service
            // pact. Production ATS reaches TI ONLY over HTTP (IntelligenceClient).
            '@aramo/talent-intelligence-service',
            // CCP-A10 (D11): verify-platform-admin.ts test-bootstraps apps/platform-admin's
            // AppModule to verify the platform-web → platform-admin pact. Authorized by the
            // LOCKED PLATFORM-UX-1 Amendment A1 (A1-3), the separate amendment this block asks for.
            '@aramo/platform-admin',
            // Phase-3 M-8 (Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED §0A): verify-org.ts
            // test-bootstraps apps/org-service's AppModule to verify the ats-web → aramo-org-service
            // pact for the organization routes that moved out of apps/ats-service (the directive's M-8
            // re-points those consumers to an org-service provider verification). Production services
            // reach org-service ONLY over HTTP.
            '@aramo/org-service',
            // Aramo-Documents-Service-Directive-v1_0-LOCKED R-8: verify-documents.ts test-bootstraps
            // apps/documents-service's AppModule to verify the sign-service template interactions
            // (provider aramo-documents-service). Production services reach documents-service ONLY over HTTP.
            '@aramo/documents-service',
          ],
          depConstraints: SCOPE_DEP_CONSTRAINTS,
        },
      ],
    },
  },
  {
    // Vocabulary discipline (per doc/02-claude-code-discipline.md Rule 5).
    // Scoped to product source only — eslint config, scripts, and docs are
    // not subject to identifier/literal scanning here.
    files: ['apps/**/*.{ts,tsx,js,jsx}', 'libs/**/*.{ts,tsx,js,jsx}'],
    rules: {
      'no-restricted-syntax': ['error', ...VOCAB_RESTRICTED],
    },
  },
  // G1 / R2 (Aramo-UI-HotFix-Console-Defect-Register-v1_0-LOCKED) — the fail-closed
  // raw interactive-control guard, APPLICATION CODE ONLY (apps/**). fe-foundation
  // primitives wrap the native elements inside libs/fe-foundation (not matched
  // here). This block re-declares no-restricted-syntax; because flat-config rules
  // override per rule id, it MUST re-include VOCAB_RESTRICTED so apps/** keeps
  // vocabulary enforcement, then adds RAW_ELEMENT_RESTRICTED.
  {
    // Application UI source only — NOT tests (specs legitimately render raw
    // elements as fixtures; the A3 inventory is tests-excluded).
    files: ['apps/**/*.{ts,tsx,jsx}'],
    ignores: ['**/*.spec.{ts,tsx,jsx}', '**/*.test.{ts,tsx,jsx}'],
    rules: {
      'no-restricted-syntax': ['error', ...VOCAB_RESTRICTED, ...RAW_ELEMENT_RESTRICTED],
    },
  },
  // CI-B0 (Aramo-CI-Conversation-Intelligence-Directive-v1_2-LOCKED §29):
  // exact-file Tier-2 exemption for the repository copy of the LOCKED CI
  // directive. This LOCKED governance artifact names prohibited AI-authority
  // concepts solely to define refusal boundaries. §29 mandates the exemption
  // across all three enforcement surfaces; this is the eslint.config.mjs surface.
  // NOTE (single-surface asymmetry — same precedent as the doc/generated/*.json
  // entries in scripts/verify-vocabulary.sh, lines ~467-473): the
  // no-restricted-syntax vocabulary rule above is scoped to apps/**+libs/**
  // *.{ts,tsx,js,jsx} and cannot fire on a doc/directives/*.md file, so this
  // block is inert today and exists as the §29-mandated third-surface entry /
  // forward-guard. EXACT-FILE scoped — NOT a doc/directives/** or *.md blanket.
  {
    files: ['doc/directives/Aramo-CI-Conversation-Intelligence-Directive-v1_2-LOCKED.md'],
    rules: {
      'no-restricted-syntax': 'off',
    },
  },
  // M5 PR-2 — selection event-log substrate exemption.
  // The SelectionEventType enum carries `outreach_sent` per Group 2 §3
  // canonical "selection outreach" product vocabulary. The substring
  // overlap with the Tier-2 forbidden `outreach` entity-name anti-term
  // is incidental — the canonical enum value names a specific event
  // type within the selection domain, not a misuse of `outreach` as a
  // standalone entity name. Same rationale as the corresponding
  // scripts/verify-vocabulary.sh TIER2_EXCLUDES entries. Per M5 PR-2
  // directive Ruling 4 + §4.12.
  {
    files: [
      // T2-P2 — Selection domain barrel (@aramo/selection). Carries the
      // canonical selection-outreach vocabulary in OutreachSentPayload /
      // OutreachDraftedPayload re-exports; same rationale as the
      // libs/selection/src/index.ts facade-barrel entry below. Mirrored in
      // scripts/verify-vocabulary.sh.
      'libs/selection/src/index.ts',
      'libs/selection/src/lib/selection-event.ts',
      'libs/selection/src/tests/selection-event.repository.integration.spec.ts',
      'libs/evidence/src/tests/evidence.repository.cross-schema-validator.integration.spec.ts',
      // M5 PR-4 — HTTP surface specs + Pact consumer/provider tests for the
      // selection endpoints. Same canonical-vocabulary rationale as the
      // M5 PR-2 entries above: `outreach_sent` appears in state-transition
      // fixture data, not as misuse of `outreach` as a standalone entity name.
      'apps/ats-service/src/tests/selection-create.negative-shape.spec.ts',
      'apps/ats-service/src/tests/selection-transition.negative-shape.spec.ts',
      'libs/selection/src/tests/selection.controller.spec.ts',
      'apps/ats-service/src/tests/selection.controller.integration.spec.ts',
      // M5 PR-6 — outreach-send HTTP surface + delivery port. Same
      // canonical-vocabulary rationale as the M5 PR-2 / PR-4 entries
      // above: `outreach` appears as the canonical selection event-type
      // discriminant + new endpoint name, not as misuse of `outreach`
      // as a standalone entity name.
      // R7 BE-prereq — the selection scope catalog (`selection:outreach`
      // as the canonical scope-action vocabulary; same domain-scope-action
      // pattern as `compensation:edit:pay` / `submittal:create`). The
      // identity files carry the selection scope key + grant bundle —
      // canonical scope naming, not misuse of `outreach` as a standalone
      // entity name. Mirrored in scripts/verify-vocabulary.sh.
      'libs/identity-contracts/src/lib/dto/scope.dto.ts',
      'libs/identity/prisma/seed.ts',
      // §5 Auth-Hardening D1 — recruiter-context integration spec asserts the
      // recruiter scope BUNDLE, which carries the canonical `selection:outreach`
      // scope key (same canonical scope-naming rationale as the identity
      // scope-catalog entries above; not misuse of `outreach` as an entity
      // name). Mirrored in scripts/verify-vocabulary.sh.
      'apps/ats-service/src/tests/auth-hardening-d1-recruiter-context.integration.spec.ts',
      'libs/selection/src/index.ts',
      'libs/selection/src/lib/dto/outreach-send-request.dto.ts',
      'libs/selection/src/lib/dto/outreach-send-response.dto.ts',
      'libs/selection/src/lib/dto/outreach-sent-payload.ts',
      // Outreach Draft/Preview Directive v1.0 / Amendment v1.1 — the draft
      // half of the split. Same canonical selection-outreach vocabulary
      // rationale as the outreach-send DTOs above (`outreach_drafted` event
      // type + the draft endpoint name, not misuse of `outreach` as a
      // standalone entity name).
      'libs/selection/src/lib/dto/outreach-draft-request.dto.ts',
      'libs/selection/src/lib/dto/outreach-draft-response.dto.ts',
      'libs/selection/src/lib/dto/outreach-drafted-payload.ts',
      'libs/selection/src/lib/delivery/delivery-provider.interface.ts',
      'libs/selection/src/lib/delivery/send-stub.provider.ts',
      'libs/selection/src/lib/selection.controller.ts',
      'libs/selection/src/lib/selection.repository.ts',
      'libs/selection/src/tests/selection.repository.spec.ts',
      'libs/selection/src/tests/selection.repository.integration.spec.ts',
      'apps/ats-service/src/tests/outreach-send.negative-shape.spec.ts',
      'apps/ats-service/src/tests/outreach-send.integration.spec.ts',
      'pact/provider/src/verify-api.ts',
      // M5 PR-7 — response-received HTTP surface. DTOs + Pact consumer +
      // negative-shape spec + integration spec carry the canonical
      // `outreach` vocabulary via the cross-event reference
      // `outreach_event_ref_id` (Ruling 4) and references to the prior
      // `outreach_sent` event. Same canonical-vocab rationale as the
      // M5 PR-6 entries above.
      'libs/selection/src/lib/dto/record-response-request.dto.ts',
      'libs/selection/src/lib/dto/record-response-response.dto.ts',
      'libs/selection/src/lib/dto/selection-response-received-payload.ts',
      'apps/ats-service/src/tests/response-received.negative-shape.spec.ts',
      'apps/ats-service/src/tests/response-received.integration.spec.ts',
      // M5 PR-8a — conversation-started specs traverse /outreach + /response to reach
      // responded precondition; same canonical-vocab rationale as M5 PR-6 + PR-7 entries above
      'apps/ats-service/src/tests/conversation-started.negative-shape.spec.ts',
      'apps/ats-service/src/tests/conversation-started.integration.spec.ts',
      'libs/selection/src/lib/dto/record-conversation-started-response.dto.ts',
      'libs/selection/src/lib/dto/selection-conversation-started-payload.ts',
      // M5 PR-9b — consent-at-send refusal integration spec carries the
      // canonical `outreach` selection-endpoint vocabulary by design
      // (the spec exercises POST /v1/selections/{id}/outreach as the
      // gated send code path per Plan v1.5 §M5 Track B item 3 closure).
      'apps/ats-service/src/tests/outreach-send-consent-revoked.integration.spec.ts',
      // M5 PR-11 Ruling 7: 4 BullMQ background job integration specs
      // (stale-consent + outbox-publisher + cross-schema-consistency +
      // skill-canonicalization). Matches F23 standing per-spec ESLint
      // exemption pattern paired with scripts/verify-vocabulary.sh
      // TIER2_EXCLUDES entries (M5 PR-6/PR-7/PR-8a/PR-9b precedent).
      // PR-11 is the first PL-66 Category 5 ratification PR
      // (ADR-0018 Decision 9).
      'libs/consent/src/tests/stale-consent.integration.spec.ts',
      'libs/consent/src/tests/outbox-publisher.integration.spec.ts',
      'libs/common/src/tests/cross-schema-consistency.integration.spec.ts',
      'libs/skills-taxonomy/src/tests/skill-canonicalization.integration.spec.ts',
      // PR-A1a Ruling B extension (Commit Plan v1.0 §1 + Lead authorization
      // on the F1 CI failure): `candidate` here is a JWT role-name (the
      // portal-user principal role identifier), NOT entity vocabulary for
      // the talent record. File-scoped to the same 4 identity paths the
      // scripts/verify-vocabulary.sh TIER2_EXCLUDES carries; the ESLint
      // no-restricted-syntax `candidate` rule still applies to every other
      // file in the tree. Paired with the parallel verify-vocabulary.sh
      // exclusion — the vocabulary enforcement has two surfaces (this
      // ESLint rule + verify-vocabulary.sh) and exclusions must be applied
      // to both in lockstep.
      'libs/identity-contracts/src/lib/dto/role.dto.ts',
      'libs/identity/prisma/seed.ts',
      'libs/identity/src/tests/seed.spec.ts',
      'libs/identity/src/tests/identity.integration.spec.ts',
      // Settings Rebuild D5 (Gate-5): the roles-catalog GET + the read-only
      // matrix + the catalog-backed RolePicker. The `candidate` token here is
      // the JWT role-name (the PR-A1a Ruling B portal-user principal role
      // identifier), NOT entity vocabulary for the talent record. D5 CLOSED
      // the FE hand-mirror — the role DATA now comes from the backend (the
      // seed/DB single source); these files carry the role-key in the catalog
      // metadata, test fixtures and the endpoint proof. (The old S5b
      // hand-mirror files no longer hold the token.) The ESLint `candidate`
      // rule still applies to every other file. Paired with the matching
      // scripts/verify-vocabulary.sh TIER2_EXCLUDES entries.
      'libs/identity/src/lib/role-catalog/role-catalog.view.ts',
      'libs/identity/src/tests/role-catalog.spec.ts',
      'apps/org-service/src/tests/settings-d5-roles-catalog.integration.spec.ts',
      'libs/org-admin-web/src/users/roles.fixture.ts',
      'libs/org-admin-web/src/users/RolePicker.spec.tsx',
      // PR-A8-2: the import-seam INBOUND-vocabulary synonym table. The
      // talent_record identity-field synonym sets accept "candidate" /
      // "applicant" as inbound CSV-header aliases (every OpenCATS /
      // Dice / Indeed / legacy-ATS export carries them) — the
      // heuristic translates them into the canonical `first_name` /
      // `last_name` target fields at the import boundary. NEVER
      // displayed, NEVER stored as a field name. Paired with the
      // parallel scripts/verify-vocabulary.sh TIER2_EXCLUDES entry
      // (vocabulary enforcement has the two surfaces; exclusions
      // applied in lockstep per the PR-A1a precedent above). The
      // ESLint `candidate` rule still applies to every other file in
      // the tree.
      'libs/import/src/lib/mapping/field-catalog.ts',
      // The paired unit spec exercises the inbound-vocabulary
      // carve-out: it constructs "Candidate" / "Applicant" header
      // strings as test input and asserts the heuristic translates
      // them into first_name / last_name. Same lockstep precedent
      // as the M5 PR-6 / PR-7 / PR-8a / PR-9b carve-out + spec
      // entries above (the assertion file needs the exemption the
      // source file needs).
      'libs/import/src/tests/mapping-suggestion.service.spec.ts',
      // PR-A8-4: OUTBOUND-vocabulary enforcement. The export field-
      // catalog unit spec + the integration spec carry an anti-token
      // list containing `candidate` / `applicant` / `joborder`
      // precisely because they assert the export's CSV header row
      // contains ZERO of those tokens (export speaks Talent; the
      // inbound carve-out at libs/import does NOT apply outbound).
      // Same refusal-enforcement-by-listing-the-anti-terms pattern
      // as the pre-existing PR-A8-2 + ci/scripts/verify-*.ts entries
      // above. Lockstep with the matching scripts/verify-vocabulary.sh
      // TIER2_EXCLUDES entries (the vocabulary enforcement has two
      // surfaces; exclusions applied to both per the PR-A1a precedent).
      'libs/export/src/tests/field-catalog.spec.ts',
      'apps/ats-service/src/tests/ats-batch8-pr-a8-4-export.integration.spec.ts',
      // Recruiter R7 — the selection FE surface (the ats-web
      // consumer of the selection backend). `outreach` appears here as the
      // canonical selection event-type discriminant (`outreach_drafted` /
      // `outreach_sent`), the response-picker source (a response answers a
      // prior `outreach_sent` event — `outreach_event_ref_id`), and the
      // recruiter-facing product vocabulary in copy ("Outreach sent" / "the
      // selected outreach") — NOT a misuse of `outreach` as a standalone
      // entity name competing with `selection`. Same canonical-vocabulary
      // rationale as the libs/selection M5 PR-2/PR-6/PR-7 entries above;
      // file-scoped (the rule still applies to every other ats-web
      // file). Paired in lockstep with the scripts/verify-vocabulary.sh
      // TIER2_EXCLUDES entries.
      'apps/ats-web/src/selection/types.ts',
      // selection-api.ts carries `outreach` in comments only (the script
      // surface scripts/verify-vocabulary.sh is grep-based and catches
      // comments; ESLint is AST-based and would not flag it) — listed here
      // for lockstep symmetry with the verify-vocabulary.sh exclusion.
      'apps/ats-web/src/selection/selection-api.ts',
      'apps/ats-web/src/selection/EventLog.tsx',
      'apps/ats-web/src/selection/ResponseLogger.tsx',
      'apps/ats-web/src/selection/SelectionDetailView.tsx',
      'apps/ats-web/src/selection/error-messages.ts',
      'apps/ats-web/src/selection/SelectionDetailView.spec.tsx',
      // Recruiter R7 PR-2 — the draft→preview→send outreach composer. Same
      // canonical-vocabulary rationale as the PR-1 entries above: `outreach`
      // names the selection event-type discriminant + the draft/send
      // endpoints + the recruiter-facing product copy ("Send outreach" /
      // "Outreach prompt"), NOT a misuse of `outreach` as a standalone entity
      // name. Paired in lockstep with the scripts/verify-vocabulary.sh
      // TIER2_EXCLUDES entries.
      'apps/ats-web/src/selection/OutreachComposer.tsx',
      'apps/ats-web/src/selection/OutreachComposer.spec.tsx',
      // Portal P1 PR-3 §PR-3.3 — the reserved-slug gate lists 'candidate' as a
      // reserved subdomain LABEL precisely because candidate.aramo.ai is the
      // portal host that a tenant must never claim. The bare 'candidate' literal
      // is the host-string reservation, not talent-entity vocabulary. File-scoped
      // (the rule still applies everywhere else); paired in lockstep with the
      // scripts/verify-vocabulary.sh TIER2_EXCLUDES entries (Amendment v1.1:
      // the host word is exempt via the standing lockstep mechanism).
      'libs/identity-contracts/src/lib/util/tenant-slug.ts',
      'libs/identity-contracts/src/tests/tenant-slug.spec.ts',
      // Auth-Decoupling PR-1 — the host auth-profile seed carries the PORTAL
      // host string as the §2.4 default (the exact host-string reservation the
      // tenant-slug.ts entry above covers, not talent-entity vocabulary). It is
      // the SINGLE literal home for that host word — every spec derives from the
      // exported DEFAULT_PORTAL_HOST rather than re-typing it, so this one
      // file-scoped exemption covers the whole PR. ESLint has no host-strip, so
      // it needs this file exclude; scripts/verify-vocabulary.sh needs NONE — its
      // host-strip already tolerates the full 'candidate.aramo.ai' literal and
      // this file has no bare label (the lockstep is satisfied natively there).
      'libs/auth-storage/src/lib/host-auth-profile.seed.ts',
      // Aramo Sign launch (commercial lane) — Architect ruling 2026-10-19:
      // vendor-integration exception, APPROVED WITH RESTRICTIONS. Exactly the
      // Stripe wire-translation file + its boundary contract spec, which hold
      // ONLY Stripe's vendor-defined identifiers (account-object field,
      // checkout/portal params, subscription event-type prefix) and their
      // translation to Aramo's `account_ref`. No Aramo-owned logic lives in
      // them; the adapter (stripe-billing.provider.ts) stays fully enforced.
      // Paired in lockstep with scripts/verify-vocabulary.sh.
      'libs/subscription/src/lib/billing/stripe-wire.ts',
      'libs/subscription/src/tests/stripe-wire.spec.ts',
      // CCP Billing Products Directive v1.0 (LOCKED) — PO ruling 2026-11-11: the same
      // exception for the App Store Connect wire file + its boundary spec (Apple's
      // price-point attribute → Aramo's `amount` only). Paired in lockstep with
      // scripts/verify-vocabulary.sh.
      'libs/subscription/src/lib/billing/sync/apple-asc-wire.ts',
      'libs/subscription/src/tests/ccp-apple-asc-wire.spec.ts',
      // India Billing Regions + Razorpay Directive v1.0 (LOCKED) — PO ruling 2026-11-13 (India Billing
      // directive §3 Q4): the same vendor-integration exception for the Razorpay wire file + its
      // boundary spec (Razorpay's account-object field, notify field and account path → Aramo's
      // `account_ref` only). Paired in lockstep with scripts/verify-vocabulary.sh.
      'libs/subscription/src/lib/billing/razorpay-wire.ts',
      'libs/subscription/src/tests/razorpay-wire.spec.ts',
    ],
    rules: {
      'no-restricted-syntax': 'off',
    },
  },
  {
    // Lane 7 / L7-H — the external-integration ⊥ commercial-authority wall. The
    // connector lib (libs/integration) must never reach commercial WRITE truth by
    // importing libs/placement directly; a provider/VMS observation reaches
    // commercial state only through governed apps/ats-service orchestration (the untagged
    // composition root). Structural enforcement of the behavioral rule the recon
    // found held only by convention. This is a DIRECT-import ban (no-restricted-
    // imports), not an nx boundary tag: the connector legitimately depends on
    // requisition, which itself depends on placement, so a transitive
    // notDependOnLibsWithTags rule would (incorrectly) fail the legitimate
    // integration → requisition → placement chain. The risk we actually gate is a
    // NEW direct import of the commercial repository, which this catches exactly.
    files: ['libs/integration/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@aramo/placement', '@aramo/placement/*'],
              message:
                'L7-H: connectors reach commercial truth only through governed apps/ats-service orchestration, never by importing libs/placement directly.',
            },
          ],
        },
      ],
    },
  },
];

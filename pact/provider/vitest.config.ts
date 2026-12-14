import { defineConfig, mergeConfig } from 'vitest/config';

// eslint-disable-next-line @nx/enforce-module-boundaries -- workspace-root vitest config is allowed
import shared from '../../vitest.shared.js';

export default mergeConfig(
  shared,
  defineConfig({
    test: {
      // Directive §4 names `verify.ts` as the main verifier entry point.
      // PR-14 Amendment v1.0 §2.1 adds `verify-api.ts` as a parallel
      // entry point for the apps/ats-service provider target. auth-helpers.ts
      // and state-handlers.ts are imported by verify.ts; they are not
      // test files and are excluded from discovery.
      // CCP-A10 adds `verify-platform-admin.ts` (apps/platform-admin provider, D11).
      // Phase-3 M-8 adds `verify-org.ts` (apps/org-service provider, aramo-org-service).
      // Documents Phase 4a R-8 adds `verify-documents.ts` (apps/documents-service, aramo-documents-service).
      include: ['src/verify.ts', 'src/verify-api.ts', 'src/verify-sign.ts', 'src/verify-ti.ts', 'src/verify-platform-admin.ts', 'src/verify-org.ts', 'src/verify-documents.ts'],
      // Provider verification starts a real Nest app + Postgres container.
      // Match the auth-service integration suite's wall-clock budget.
      testTimeout: 180_000,
      pool: 'forks',
      isolate: false,
    },
  }),
);

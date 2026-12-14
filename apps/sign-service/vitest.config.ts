import { defineConfig, mergeConfig } from 'vitest/config';

// eslint-disable-next-line @nx/enforce-module-boundaries -- workspace-root vitest config is allowed
import shared from '../../vitest.shared.js';

export default mergeConfig(
  shared,
  defineConfig({
    test: {
      include: ['src/tests/**/*.spec.ts'],
      exclude:
        process.env['ARAMO_RUN_INTEGRATION'] === '1'
          ? []
          : ['**/*.integration.spec.ts'],
      testTimeout:
        process.env['ARAMO_RUN_INTEGRATION'] === '1' ? 120_000 : 5_000,
      // Documents Amendment A3-3 — sign-service refuses to boot without the Sign bucket, so
      // specs that compile the real AppModule get a test bucket name (no S3 call is made at
      // boot). The boot spec save/restores it to prove the refusal.
      env: { SIGN_ARTIFACT_BUCKET: 'aramo-test-sign-artifacts' },
    },
  }),
);

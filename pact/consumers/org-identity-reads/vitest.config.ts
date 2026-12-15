import { defineConfig, mergeConfig } from 'vitest/config';

// eslint-disable-next-line @nx/enforce-module-boundaries -- workspace-root vitest config is allowed
import shared from '../../../vitest.shared.js';

export default mergeConfig(
  shared,
  defineConfig({
    test: {
      include: ['src/**/*.test.ts'],
      testTimeout: 30_000,
      pool: 'forks',
      isolate: true,
      // Merges into the ats-service / sign-service / documents-service pact files with the other org
      // consumers (run sequentially by pact:consumer); kept sequential so a
      // second file never races the write.
      fileParallelism: false,
    },
  }),
);

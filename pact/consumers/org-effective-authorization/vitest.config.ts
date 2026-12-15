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
      // Merges into sign-service-aramo-org-service.json with sign-org-token / sign-org-branding /
      // sign-org-microsoft-connection (run sequentially by pact:consumer); kept sequential so a
      // second file never races the write.
      fileParallelism: false,
    },
  }),
);

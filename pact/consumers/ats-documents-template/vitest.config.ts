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
      // One file today; kept sequential so a second file merging into the same
      // ats-service-aramo-documents-service.json never races the write (sign-org-token precedent).
      fileParallelism: false,
    },
  }),
);

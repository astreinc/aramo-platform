import { defineConfig, mergeConfig } from 'vitest/config';

// eslint-disable-next-line @nx/enforce-module-boundaries -- workspace-root vitest config is allowed
import shared from '../../vitest.shared.js';

// TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 7a, L-4 — the adapter now imports the text-in-a-box
// rule from @aramo/sign-fields, so the unit run takes the workspace aliases (vitest.shared.ts).
export default mergeConfig(
  shared,
  defineConfig({
    test: {
      include: ['src/**/*.spec.ts'],
    },
  }),
);

import { defineConfig } from 'vitest/config';

// A3-6 copy job unit spec (fakes only: no database, no S3). Run by `nx test documents-a3-cutover`
// (CI's run-many / affected test target) or `npx vitest run --root tools/documents-a3-cutover`.
export default defineConfig({
  test: {
    root: __dirname,
    environment: 'node',
    include: ['**/*.spec.ts'],
  },
});

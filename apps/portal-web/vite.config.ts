import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const root = resolve(fileURLToPath(import.meta.url), '..');

// Portal P1 PR-3 — the talent-facing portal SPA. Same @nx/vite setup as
// platform-web; the proxy follows the ats-web shape instead (the portal reads
// GET /v1/portal/* from apps/ats-service), plus /auth for the passwordless login flow.
// host: 'localhost' matches the auth callback host so the host-only session
// cookie is present. Ports pick the next free pair (serve 4203 / preview 4303).
export default defineConfig({
  root,
  // Per-app dependency cache. Without it every SPA dev server resolves the SAME
  // node_modules/.vite and they overwrite each other's pre-bundled deps, so a page
  // requests a bundle hash another server already replaced (504 "Outdated Optimize
  // Dep") and renders blank. Dev-only; builds are unaffected.
  cacheDir: resolve(root, '../../node_modules/.vite/portal-web'),
  plugins: [react()],
  resolve: {
    alias: {
      '@aramo/fe-foundation': resolve(root, '../../libs/fe-foundation/src/index.ts'),
    },
  },
  server: {
    port: 4203,
    host: 'localhost',
    proxy: {
      '/auth': { target: 'http://localhost:3001', changeOrigin: false, secure: false }, // auth-service (changeOrigin:false preserves the 4203 FE-origin Host so the auth-service derives the registered :4203 callback; PR-3.1 host-derived auth base)
      '/v1': { target: 'http://localhost:3000', changeOrigin: false, secure: false }, // apps/ats-service (portal reads)
    },
  },
  preview: { port: 4303, host: '127.0.0.1' },
  build: { outDir: '../../dist/apps/portal-web', emptyOutDir: true, sourcemap: true },
  test: {
    globals: false,
    environment: 'jsdom',
    setupFiles: ['./src/test-setup.ts'],
    include: ['src/**/*.spec.ts', 'src/**/*.spec.tsx'],
    css: false,
  },
});

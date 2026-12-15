import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const root = resolve(fileURLToPath(import.meta.url), '..');

// Sign Unified Product S-2 (Aramo-Sign-Unified-Product-Permission-Contract-
// Platform-API-Directive-v1_0-LOCKED §4.1) — the ONE Aramo Sign application on
// sign.aramo.ai: the signed-in workspace (sending, envelopes, members, plan) and
// guest signing (/s/:token, /d/:token) in one SPA, split into separate bundles by
// zone (src/zones.ts). scope:sign wall: no ATS / Documents / Portal / platform imports.
//   - dev port 4206 (the registered local Cognito callback is
//     http://localhost:4206/auth/sign/callback); preview 4306
//   - dev proxies mirror the nginx sign block: /auth → auth-service,
//     /v1/sign/{sender,billing,signing,inbox,report,legal} → sign-service, /v1/signup/sign → org-service (D-7(b) D-5)
export default defineConfig({
  root,
  // Per-app dependency cache. Without it every SPA dev server resolves the SAME
  // node_modules/.vite and they overwrite each other's pre-bundled deps, so a page
  // requests a bundle hash another server already replaced (504 "Outdated Optimize
  // Dep") and renders blank. Dev-only; builds are unaffected.
  cacheDir: resolve(root, '../../node_modules/.vite/sign-web'),
  plugins: [react()],
  resolve: {
    alias: {
      '@aramo/fe-foundation': resolve(root, '../../libs/fe-foundation/src/index.ts'),
      // TEMPLATE-PRODUCT-1 §7.2 — the shared PDF geometry/rendering helpers (prepare editor).
      // The SUBPATH only (not the Studio package root); keep it before any root alias.
      '@aramo/document-templates-web/pdf': resolve(root, '../../libs/document-templates-web/src/pdf/index.ts'),
      // TEMPLATE-SYNC-1 S-11 / S-12 — the shared sync words only (the Business list stays free of
      // the Studio chunk). The SUBPATH; keep it before the root alias.
      '@aramo/document-templates-web/sync': resolve(root, '../../libs/document-templates-web/src/template-sync.ts'),
      // TEMPLATE-PRODUCT-1 §8.4 — the shared Template Studio (scope:shared) for the Personal
      // workspace (platform-web precedent). The guest zone never imports it (zones.spec.ts).
      '@aramo/document-templates-web': resolve(root, '../../libs/document-templates-web/src/index.ts'),
      // Client Rule Consolidation C2-2 — the pure Sign client rules (one copy with mobile/sign
      // and the server). Pure TS whose one import is @aramo/sign-fields, so the guest zone may use it too.
      '@aramo/sign-client': resolve(root, '../../libs/sign-client/src/index.ts'),
      // FIELD-PARITY-1 P1-1 — the one field catalog (scope:shared), imported by
      // @aramo/sign-client and @aramo/document-templates-web.
      '@aramo/sign-fields': resolve(root, '../../libs/sign-fields/src/index.ts'),
      // TEMPLATE-CONTENT-2 C-0 — the one set of content rules (scope:shared), imported by
      // @aramo/document-templates-web.
      '@aramo/template-content': resolve(root, '../../libs/template-content/src/index.ts'),
      '@aramo/tenant-address': resolve(root, '../../libs/tenant-address/src/index.ts'),
      // FIELD-PARITY-1 P1-5 — the one web placement editor (scope:shared), imported by
      // @aramo/document-templates-web (the console form Studio) and sign-web Prepare.
      '@aramo/field-placement-web': resolve(root, '../../libs/field-placement-web/src/index.ts'),
      // Org Microsoft Phase 3 R-6 / R-9 — the ONE organization Microsoft 365 panel (Settings →
      // Integrations, Business). The SUBPATH only: never the Organization route tree.
      '@aramo/org-admin-web/microsoft': resolve(root, '../../libs/org-admin-web/src/microsoft/index.ts'),
    },
  },
  server: {
    port: 4206,
    host: 'localhost',
    // The published legal texts are bundled byte-for-byte from doc/legal (?raw);
    // the dev/test server may read them besides the app and the workspace libs.
    fs: { allow: [root, resolve(root, '../../libs'), resolve(root, '../../node_modules'), resolve(root, '../../doc/legal')] },
    proxy: {
      '/auth': { target: 'http://localhost:3001', changeOrigin: false, secure: false },
      '/v1/sign/sender': { target: 'http://localhost:3003', changeOrigin: false, secure: false },
      '/v1/sign/billing': { target: 'http://localhost:3003', changeOrigin: false, secure: false },
      '/v1/sign/signing': { target: 'http://localhost:3003', changeOrigin: false, secure: false },
      '/v1/sign/inbox': { target: 'http://localhost:3003', changeOrigin: false, secure: false },
      '/v1/sign/report': { target: 'http://localhost:3003', changeOrigin: false, secure: false },
      '/v1/sign/legal': { target: 'http://localhost:3003', changeOrigin: false, secure: false },
      '/v1/sign/account': { target: 'http://localhost:3003', changeOrigin: false, secure: false },
      '/v1/signup/sign': { target: 'http://localhost:3005', changeOrigin: false, secure: false },
    },
  },
  preview: { port: 4306, host: '127.0.0.1' },
  build: { outDir: '../../dist/apps/sign-web', emptyOutDir: true, sourcemap: true },
  test: {
    globals: false,
    environment: 'jsdom',
    setupFiles: ['./src/test-setup.ts'],
    include: ['src/**/*.spec.ts', 'src/**/*.spec.tsx'],
    css: false,
  },
});

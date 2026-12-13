import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const root = resolve(fileURLToPath(import.meta.url), '..');

// apps/platform-web — the platform console (Platform-Console Inc-2 PR-2). Its own
// app at its own origin (:4202). Mirrors ats-web's vite config; the differences
// are deliberate and per the directive:
//   - port 4202 (ats-web is 4201), host 'localhost' (Inc-1 lesson: the printed
//     dev URL must match AUTH_PUBLIC_BASE_URL / the derived callback host so the
//     host-only PKCE cookie is present at the callback).
//   - proxy /auth → auth-service (3001). The /platform provider map is edge-owned
//     (SKILL-TAX-1F-C): /platform/skill* → apps/ats-service (:3000, owns the governance
//     surface); every other /platform/* → platform-admin (:3002, IPv4-pinned). The
//     app addresses only the /auth + /platform namespaces, never apps/ats-service DIRECTLY
//     (R14 revised). Still NO /v1 proxy: the tenant api surface is unreachable here.
export default defineConfig({
  root,
  // Per-app dependency cache. Without it every SPA dev server resolves the SAME
  // node_modules/.vite and they overwrite each other's pre-bundled deps, so a page
  // requests a bundle hash another server already replaced (504 "Outdated Optimize
  // Dep") and renders blank. Dev-only; builds are unaffected.
  cacheDir: resolve(root, '../../node_modules/.vite/platform-web'),
  plugins: [react()],
  resolve: {
    alias: {
      '@aramo/fe-foundation': resolve(root, '../../libs/fe-foundation/src/index.ts'),
      // PLATFORM-UX-1 F-9 (R-11) — the Template Studio reuses the shared rtr-html-v1 codec.
      '@aramo/document-templates-web': resolve(root, '../../libs/document-templates-web/src/index.ts'),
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
    },
  },
  server: {
    port: 4202,
    host: 'localhost',
    proxy: {
      '/auth': {
        target: 'http://localhost:3001', // auth-service
        // changeOrigin:false preserves the 4202 FE-origin Host so the auth-service
        // derives the registered :4202 callback (PR-3.1 host-derived auth base);
        // rewriting to :3001 would emit an unregistered callback Cognito rejects.
        changeOrigin: false,
        secure: false,
      },
      // SKILL-TAX-1F-C — edge-owned /platform provider map. The skill-governance
      // paths (/platform/skill*) are owned by apps/ats-service (:3000) — it bridges cip+ats,
      // which scope:platform cannot import. Listed BEFORE '/platform' so Vite routes
      // these specific prefixes to the api; every other /platform/* falls to admin.
      // Still NO /v1 proxy: the tenant api surface is unreachable from this app.
      '/platform/skills': {
        target: 'http://127.0.0.1:3000', // apps/ats-service (owns the governance surface)
        changeOrigin: true,
        secure: false,
      },
      '/platform/skill-review-queue': {
        target: 'http://127.0.0.1:3000',
        changeOrigin: true,
        secure: false,
      },
      '/platform/skill-proposals': {
        target: 'http://127.0.0.1:3000',
        changeOrigin: true,
        secure: false,
      },
      // DOC-TEMPLATE-LIB-1 T-2 — Aramo default templates + variable catalog (apps/ats-service).
      '/platform/document-templates': {
        target: 'http://127.0.0.1:3000',
        changeOrigin: true,
        secure: false,
      },
      '/platform/template-variables': {
        target: 'http://127.0.0.1:3000',
        changeOrigin: true,
        secure: false,
      },
      // TEMPLATE-PRODUCT-1 §4.3 — Platform Admin document types (apps/ats-service).
      '/platform/document-types': {
        target: 'http://127.0.0.1:3000',
        changeOrigin: true,
        secure: false,
      },
      // ATI-SEP-1 A2 A-c (P1) — the platform-owned MatchingPolicy (apps/ats-service).
      '/platform/matching-policy': {
        target: 'http://127.0.0.1:3000',
        changeOrigin: true,
        secure: false,
      },
      '/platform': {
        target: 'http://127.0.0.1:3002', // apps/platform-admin (IPv4 pin)
        changeOrigin: true,
        secure: false,
      },
    },
  },
  preview: {
    port: 4302,
    host: '127.0.0.1',
  },
  build: {
    outDir: '../../dist/apps/platform-web',
    emptyOutDir: true,
    sourcemap: true,
  },
  test: {
    globals: false,
    environment: 'jsdom',
    setupFiles: ['./src/test-setup.ts'],
    include: ['src/**/*.spec.ts', 'src/**/*.spec.tsx'],
    css: false,
  },
});

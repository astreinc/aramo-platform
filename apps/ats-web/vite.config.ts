import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

const root = resolve(fileURLToPath(import.meta.url), '..');

// D-ORG-2 dev parity: production nginx answers `/ats` with `301 /ats/`
// (deploy/nginx/templates/aramo.conf.template). Vite would otherwise show its
// "did you mean /ats/?" page for the bare path.
const atsTrailingSlash = (): Plugin => ({
  name: 'aramo-ats-trailing-slash',
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const [path, query] = (req.url ?? '').split('?');
      if (path === '/ats') {
        res.statusCode = 301;
        res.setHeader('Location', `/ats/${query !== undefined ? `?${query}` : ''}`);
        res.end();
        return;
      }
      next();
    });
  },
});

export default defineConfig({
  root,
  // Per-app dependency cache. Without it every SPA dev server resolves the SAME
  // node_modules/.vite and they overwrite each other's pre-bundled deps, so a page
  // requests a bundle hash another server already replaced (504 "Outdated Optimize
  // Dep") and renders blank. Dev-only; builds are unaffected.
  cacheDir: resolve(root, '../../node_modules/.vite/ats-web'),
  // D-ORG-2 (topology T1) — the ATS app is served under /ats/ on the tenant host;
  // App Home (apps/home-web) owns `/`. Assets, the router basename and the
  // nginx `location /ats/` all derive from this one value.
  base: '/ats/',
  plugins: [react(), atsTrailingSlash()],
  // Pre-bundle the lazily imported Word→HTML converter at dev-server start.
  // Discovered only on first preview, it forced a mid-session re-optimize and
  // the in-flight dynamic import 504'd ("Failed to fetch dynamically imported
  // module …/.vite/deps/mammoth.js") — the preview then showed nothing.
  optimizeDeps: { include: ['mammoth'] },
  // PL-93 trio leg 3 (Q3 ruling, Recruiter R0): mirrors tenant-console
  // — the same alias covers vite build AND vitest runtime since this
  // config hosts both.
  resolve: {
    alias: {
      '@aramo/fe-foundation': resolve(root, '../../libs/fe-foundation/src/index.ts'),
      // Unified UX — the read-only roles reference + audit log view.
      '@aramo/org-admin-web': resolve(root, '../../libs/org-admin-web/src/index.ts'),
      // DOC-TEMPLATE-LIB-1 T-4 — the shared document-template UI.
      '@aramo/document-templates-web': resolve(root, '../../libs/document-templates-web/src/index.ts'),
      // FIELD-PARITY-1 P1-1 — the one field catalog (scope:shared), imported by
      // @aramo/sign-client and @aramo/document-templates-web.
      '@aramo/sign-fields': resolve(root, '../../libs/sign-fields/src/index.ts'),
      // TEMPLATE-CONTENT-2 C-0 — the one set of content rules (scope:shared), imported by
      // @aramo/document-templates-web.
      '@aramo/template-content': resolve(root, '../../libs/template-content/src/index.ts'),
      // FIELD-PARITY-1 P1-5 — the one web placement editor (scope:shared), imported by
      // @aramo/document-templates-web (the console form Studio) and sign-web Prepare.
      '@aramo/field-placement-web': resolve(root, '../../libs/field-placement-web/src/index.ts'),
    },
  },
  server: {
    port: 4201,
    // Increment-1 v1.1 ruling: bind `localhost` (not 127.0.0.1) so the printed
    // dev URL matches the host in AUTH_PUBLIC_BASE_URL / the derived callback —
    // the host-only PKCE cookie set at login is then present at the callback
    // (the pkce_state_missing host divergence stays closed).
    host: 'localhost',
    // Local-dev same-origin routing (Path B). The FE uses relative paths
    // with an empty base URL, so /auth and /v1 would otherwise hit the
    // Vite dev server (4201) and 404. Proxying them to the backends keeps
    // everything on the 4201 origin — no CORS, and HttpOnly cookies bind
    // to the FE origin. Cognito's hosted-UI callback also lands here
    // (/auth/recruiter/callback → auth-service) so the post-login 302
    // returns the browser to the FE origin coherently.
    proxy: {
      '/auth': {
        target: 'http://localhost:3001', // auth-service
        // changeOrigin:false preserves the 4201 FE-origin Host so the auth-service
        // derives the registered :4201 callback (PR-3.1 host-derived auth base);
        // rewriting to :3001 would emit an unregistered callback Cognito rejects.
        // Dev-proxy only — vite is not used in prod (nginx serves the built FE).
        changeOrigin: false,
        secure: false,
      },
      '/v1': {
        target: 'http://localhost:3000', // apps/ats-service
        changeOrigin: false,
        secure: false,
      },
      // Increment-1 §3.2 (Lead-ruled run-config): the platform-admin backend.
      // 127.0.0.1 (not localhost) is deliberate — pins IPv4 so the proxy is
      // immune to the ::1/127.0.0.1 resolution ambiguity a stray dev server on
      // [::1]:3002 can introduce. The future platform-web FE (Increment-2)
      // reuses this seam.
      '/platform': {
        target: 'http://127.0.0.1:3002', // apps/platform-admin
        changeOrigin: true,
        secure: false,
      },
    },
  },
  preview: {
    port: 4301,
    host: '127.0.0.1',
  },
  build: {
    outDir: '../../dist/apps/ats-web',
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

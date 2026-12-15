# Aramo — apps/org-service (organization service, Phase 3 LOCKED R-1 / D-b) production image.
# Same shape as apps/platform-admin/Dockerfile (Inc-3 PR-3.3).
# Mirrors apps/ats-service/Dockerfile's shape 1:1 (multi-stage Nx build → minimal prod
# image; built dist + production node_modules only; no dev deps, no source).
# Config is RUNTIME env-driven — NO secrets are baked in.
#
# Build from the REPO ROOT (the Nx build graph needs the whole workspace):
#   docker build -f apps/org-service/Dockerfile -t aramo/org-service:local .
#
# Boot mirrors `PORT=3005 node dist/apps/org-service/src/main.js`.

# ---------- Stage 1: builder (full toolchain) ----------
FROM node:24-bookworm-slim AS builder
WORKDIR /app

# Prisma's generator + WASM query-compiler need openssl/ca-certs present.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# Deterministic install first (cache layer keyed on the lockfile only).
COPY package.json package-lock.json ./
COPY vendor/npm ./vendor/npm
RUN npm ci

# Workspace source (.dockerignore keeps out node_modules/dist/.env/secrets).
COPY . .

# Per-module Prisma clients (WASM engine, platform-independent) — must exist
# before the tsc build because the libs (identity/entitlement/common) import
# the generated client types.
RUN npm run prisma:generate

# Build org-service + its Nx lib dependency graph → dist/apps/org-service
# + dist/libs/*.
RUN npx nx build org-service --skip-nx-cache

# Drop dev dependencies (nx, prisma CLI, test tooling) — prod node_modules only.
RUN npm prune --omit=dev

# Reproduce the runtime wiring the compiled output expects (same mechanism as
# apps/ats-service/Dockerfile — materialized into dist so the runtime stage needs
# neither the lib source tree nor symlinks into it):
#   - node_modules/@aramo/<lib>  -> /app/dist/libs/<lib>  (TS path-alias runtime)
#   - dist/libs/<lib>/prisma/generated  (the generated Prisma client)
RUN set -eux; \
    mkdir -p node_modules/@aramo; \
    for d in dist/libs/*/; do n="$(basename "$d")"; ln -sfn "/app/dist/libs/$n" "node_modules/@aramo/$n"; done; \
    for p in libs/*/prisma; do \
      lib="$(basename "$(dirname "$p")")"; \
      if [ -d "dist/libs/$lib" ] && [ -d "$p/generated" ]; then \
        mkdir -p "dist/libs/$lib/prisma"; \
        cp -R "$p/generated" "dist/libs/$lib/prisma/generated"; \
      fi; \
    done; \
    for nm in libs/*/node_modules; do \
      lib="$(basename "$(dirname "$nm")")"; \
      if [ -d "dist/libs/$lib" ] && [ -d "$nm/.prisma" ]; then \
        mkdir -p "dist/libs/$lib/node_modules"; \
        cp -R "$nm/.prisma" "dist/libs/$lib/node_modules/.prisma"; \
      fi; \
    done

# ---------- Stage 2: runtime (slim, non-root) ----------
FROM node:24-bookworm-slim AS runtime
# GLH-2-A (GLH-2 Release Integrity, R3/R9) — stamp the exact source revision into
# the artifact (OCI revision label) and bake it for the runtime. Defaulted so a
# local `docker build` without --build-arg still builds.
ARG GIT_REVISION=unknown
LABEL org.opencontainers.image.revision=$GIT_REVISION
ENV NODE_ENV=production \
    PORT=3005 \
    ARAMO_RELEASE_REVISION=$GIT_REVISION
WORKDIR /app

# Only the resolved prod node_modules (incl. @aramo symlinks) + built dist.
# No source, no dev deps, no .env — config arrives as runtime env.
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/dist ./dist
# Aramo-Sign-Mobile-Amendment-M-A11 §2.2 — the approved legal texts (data, not code), served
# byte-for-byte to the native terms screen from /app/doc/legal (the process working
# directory is /app); each is served only when its bytes hash to the legal registry's sha256.
# D-7(b) (LOCKED) D-5 (a) — moved here from apps/platform-admin with the signup flow.
COPY --from=builder --chown=node:node /app/doc/legal ./doc/legal

USER node
EXPOSE 3005

# Liveness via a TCP connect to the service port — zero app-code change
# (the codebase ships no /health route; see doc/runbooks/run-layer.md).
HEALTHCHECK --interval=30s --timeout=3s --start-period=40s --retries=3 \
  CMD node -e "const s=require('net').connect(Number(process.env.PORT)||3005,'127.0.0.1');s.on('connect',()=>{s.end();process.exit(0)});s.on('error',()=>process.exit(1))"

CMD ["node", "dist/apps/org-service/src/main.js"]

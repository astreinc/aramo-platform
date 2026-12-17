#!/usr/bin/env bash
# §5 Auth-Hardening D5 (3.6) Part A — one-command local stack.
#
# Ends the hand-run `node dist/...` story: brings up the FULL local stack —
# Postgres + Redis (docker compose) + auth-service (:3001) + api (:3000) + FE
# ats-web (:4201) — from a single command, reproducibly. See the runbook:
# doc/runbooks/local-run.md.
#
#   tools/local-stack.sh up        # infra + db sync + seed + build + link + start all 3 apps
#   tools/local-stack.sh down      # stop the 3 apps + `docker compose down`
#   tools/local-stack.sh status    # what's running (apps + infra)
#   tools/local-stack.sh logs      # tail the app logs
#
# Options (env):
#   SKIP_BUILD=1   reuse the existing dist/ (skip the nx build — faster restarts)
#   SKIP_SEED=1    skip ALL seeds (identity catalog + tenant provisioning +
#                  policy-lifecycle + entitlements)
#   COMPOSE_PROJECT_NAME=<name>   override the fixed `aramo-platform` project (the DB
#                  volume is aramo-platform_aramo-pgdata, SAME from any directory —
#                  so the data is NOT lost when launched from another worktree)
#
# The apps run as plain background processes (the established build+link pattern,
# NOT containers); pids + logs live under .local-stack/ (gitignored).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
RUN_DIR=".local-stack"
mkdir -p "$RUN_DIR"

# Pin the Compose project name so the stack — and critically the Postgres DATA
# VOLUME — is INDEPENDENT of the directory it is launched from. Compose otherwise
# derives the project from the working directory, so running this from a
# different worktree/clone (e.g. a .claude/worktrees/* copy) silently selects a
# DIFFERENT, empty `<dir>_aramo-pgdata` volume — your data then LOOKS lost though
# nothing was deleted (it is still in the other project's volume). A fixed name
# means every up/down/status, from anywhere, uses the SAME aramo-platform_aramo-pgdata
# volume. Overridable via COMPOSE_PROJECT_NAME for an intentionally isolated stack.
export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-aramo-platform}"

log()  { printf '\033[36m[local-stack]\033[0m %s\n' "$*"; }
die()  { printf '\033[31m[local-stack] %s\033[0m\n' "$*" >&2; exit 1; }

load_env() {
  [ -f .env ] || die "no .env — copy .env.example to .env and fill it (doc/runbooks/local-run.md)"
  set -a; . ./.env; set +a
  # E-Sign local wiring: api ⇄ sign-service share ONE HMAC secret (the api's
  # sign-service request guard enforces it; sign-service signs its template
  # requests to documents-service with it). A fixed LOCAL-ONLY default unless .env sets one —
  # never a production value. Signing links point at the local sign-web.
  export SIGN_WEBHOOK_SIGNING_SECRET="${SIGN_WEBHOOK_SIGNING_SECRET:-local-dev-esign-webhook-secret}"
  export SIGN_SERVICE_URL="${SIGN_SERVICE_URL:-http://localhost:3003}"
  # Sign Unified Product S-2 — the ONE Aramo Sign app (workspace + guest signing)
  # is the sign-web dev server on :4206 (the registered local Cognito callback).
  export ARAMO_SIGN_BASE_URL="${ARAMO_SIGN_BASE_URL:-http://localhost:4206}"
  # Documents Amendment A3-3 — sign-service stores every envelope file in its own bucket and
  # refuses to boot without one: locally a LocalStack bucket (created in step 1b).
  export SIGN_ARTIFACT_BUCKET="${SIGN_ARTIFACT_BUCKET:-aramo-local-sign-artifacts}"
  export SIGN_ARTIFACT_S3_ENDPOINT="${SIGN_ARTIFACT_S3_ENDPOINT:-http://localhost:4566}"
  # PX-1 — the Sign workspace (sign-web :4206) links back to the tenant host's
  # App Home / Organization administration; locally that host is the App Home dev
  # server (:4205).
  export SIGN_TENANT_HOST_URL_TEMPLATE="${SIGN_TENANT_HOST_URL_TEMPLATE:-http://localhost:4205}"
  # Local email → a local outbox folder (nothing is sent anywhere; read it with
  # `node tools/local-mail.cjs`). Signer invitations then carry real, clickable
  # links to sign-web (:4206/s/…). LOCAL_MAIL=stub restores the log-only stub.
  if [ "${LOCAL_MAIL:-outbox}" = "outbox" ]; then
    export MAILER_PROVIDER=outbox
    export MAILER_OUTBOX_DIR="${MAILER_OUTBOX_DIR:-$ROOT/$RUN_DIR/mail}"
  fi
  # Local secrets → LocalStack Secrets Manager (connector / e-signature provider
  # tokens, Microsoft delegated tokens, tenant LLM keys), so a developer box never
  # writes the real AWS account. Opt out with AWS_SECRETS_MANAGER_ENDPOINT= (empty).
  export AWS_SECRETS_MANAGER_ENDPOINT="${AWS_SECRETS_MANAGER_ENDPOINT-http://localhost:4566}"
  # ATI-SEP-1 T0 (ADR-0036) — Talent Intelligence has its OWN database + role on the
  # same local server. LOCAL-ONLY defaults unless .env sets them (see .env.example).
  export INTELLIGENCE_DB_USER="${INTELLIGENCE_DB_USER:-aramo_intelligence}"
  export INTELLIGENCE_DB_PASSWORD="${INTELLIGENCE_DB_PASSWORD:-aramo-intelligence-local-dev}"
  export INTELLIGENCE_DATABASE_URL="${INTELLIGENCE_DATABASE_URL:-postgresql://${INTELLIGENCE_DB_USER}:${INTELLIGENCE_DB_PASSWORD}@localhost:5432/aramo_intelligence}"
  export INTELLIGENCE_SERVICE_URL="${INTELLIGENCE_SERVICE_URL:-http://localhost:3004}"
  # Org Phase 3 Amendment A2-1 — per-caller organization service keys (aramo-org-s2s-v2): ats-service,
  # sign-service, documents-service and org-service refuse to start without theirs. Fixed LOCAL-ONLY
  # defaults (one distinct value each) unless .env sets them — never production values.
  export ORG_S2S_KEY_SIGN="${ORG_S2S_KEY_SIGN:-local-dev-org-s2s-key-sign}"
  export ORG_S2S_KEY_ATS="${ORG_S2S_KEY_ATS:-local-dev-org-s2s-key-ats}"
  export ORG_S2S_KEY_DOCUMENTS="${ORG_S2S_KEY_DOCUMENTS:-local-dev-org-s2s-key-documents}"
  # D-7(b) R-1/R-2 — auth-service signs its authorization and sign-in calls to org-service as `auth`.
  export ORG_S2S_KEY_AUTH="${ORG_S2S_KEY_AUTH:-local-dev-org-s2s-key-auth}"
  export ORG_TO_ATS_S2S_KEY="${ORG_TO_ATS_S2S_KEY:-local-dev-org-to-ats-s2s-key}"
  # COMMERCE-OWNER-1 (LOCKED) F-5 / R-2 — commerce-service's organization key (org-service and
  # commerce-service refuse to start without it) and the per-caller commerce keys
  # (aramo-commerce-s2s-v1; commerce-service holds all five). LOCAL-ONLY defaults, one distinct value each.
  export ORG_S2S_KEY_COMMERCE="${ORG_S2S_KEY_COMMERCE:-local-dev-org-s2s-key-commerce}"
  export COMMERCE_S2S_KEY_ATS="${COMMERCE_S2S_KEY_ATS:-local-dev-commerce-s2s-key-ats}"
  export COMMERCE_S2S_KEY_SIGN="${COMMERCE_S2S_KEY_SIGN:-local-dev-commerce-s2s-key-sign}"
  export COMMERCE_S2S_KEY_ORG="${COMMERCE_S2S_KEY_ORG:-local-dev-commerce-s2s-key-org}"
  export COMMERCE_S2S_KEY_DOCUMENTS="${COMMERCE_S2S_KEY_DOCUMENTS:-local-dev-commerce-s2s-key-documents}"
  export COMMERCE_S2S_KEY_PLATFORM="${COMMERCE_S2S_KEY_PLATFORM:-local-dev-commerce-s2s-key-platform}"
  # D-7(b) R-2/R-5, PO ruling H1 — auth-service's sign-in link contracts (aramo-auth-s2s-v1): auth-service
  # holds both keys, org-service AUTH_S2S_KEY_ORG, sign-service AUTH_S2S_KEY_SIGN; each refuses to start
  # without its own. LOCAL-ONLY defaults unless .env sets them — never production values.
  export AUTH_S2S_KEY_ORG="${AUTH_S2S_KEY_ORG:-local-dev-auth-s2s-key-org}"
  export AUTH_S2S_KEY_SIGN="${AUTH_S2S_KEY_SIGN:-local-dev-auth-s2s-key-sign}"
  # D-7(b) R-5 (S4b) — sign-service's personal-risk contracts (aramo-sign-s2s-v1): sign-service holds both
  # keys, org-service SIGN_S2S_KEY_ORG, platform-admin SIGN_S2S_KEY_PLATFORM. LOCAL-ONLY defaults.
  export SIGN_S2S_KEY_ORG="${SIGN_S2S_KEY_ORG:-local-dev-sign-s2s-key-org}"
  export SIGN_S2S_KEY_PLATFORM="${SIGN_S2S_KEY_PLATFORM:-local-dev-sign-s2s-key-platform}"
  export AUTH_SERVICE_URL="${AUTH_SERVICE_URL:-http://localhost:3001}"
}

compose() { docker compose "$@"; }

wait_for_pg() {
  log "waiting for Postgres…"
  for _ in $(seq 1 40); do
    if compose exec -T postgres pg_isready -U aramo -d aramo >/dev/null 2>&1; then
      log "Postgres ready"; return 0
    fi
    sleep 1
  done
  die "Postgres did not become ready in time"
}

# ADR-0033 local-dev runtime — LocalStack hosts the Talent Intake EventBridge +
# SQS substrate (same path as prod; only the endpoint differs).
wait_for_localstack() {
  log "waiting for LocalStack (events + sqs)…"
  for _ in $(seq 1 60); do
    if curl -sf http://localhost:4566/_localstack/health 2>/dev/null \
      | grep -Eq '"sqs": ?"(running|available)"'; then
      log "LocalStack ready"; return 0
    fi
    sleep 1
  done
  die "LocalStack did not become ready in time"
}

start_app() { # name  command...
  local name="$1"; shift
  if [ -f "$RUN_DIR/$name.pid" ] && kill -0 "$(cat "$RUN_DIR/$name.pid")" 2>/dev/null; then
    log "$name already running (pid $(cat "$RUN_DIR/$name.pid"))"; return 0
  fi
  "$@" > "$RUN_DIR/$name.log" 2>&1 &
  echo $! > "$RUN_DIR/$name.pid"
  log "$name started (pid $!) → $RUN_DIR/$name.log"
}

stop_app() { # name
  local name="$1" pidf="$RUN_DIR/$1.pid"
  [ -f "$pidf" ] || return 0
  local pid; pid="$(cat "$pidf")"
  if kill -0 "$pid" 2>/dev/null; then kill "$pid" 2>/dev/null || true; log "$name stopped (pid $pid)"; fi
  rm -f "$pidf"
}

cmd_up() {
  command -v docker >/dev/null || die "docker not found (needed for Postgres + Redis)"
  load_env
  # The canonical local tenant (mirrors deploy/seed-prod.sh:82). Overridable.
  ASTRE_TENANT_ID="${ARAMO_ASTRE_TENANT_ID:-019000a0-0000-7000-8000-000000000001}"

  log "1/7 infra: docker compose up -d (postgres + redis + localstack)"
  compose up -d
  wait_for_pg
  wait_for_localstack
  # Provision the Talent Intake transport (bus + source queue + 2 DLQs + policy +
  # rule + target). Idempotent — safe on every up. Writes the queue URL for the
  # dev consumer. Needs only @aws-sdk (node_modules) + the sourced TALENT_INTAKE_* env.
  log "1b/7 aws: provision LocalStack Talent Intake transport (idempotent)"
  node tools/talent-intake-localstack-provision.cjs
  # Documents Amendment A3-3 — the local Sign bucket (idempotent: an existing bucket is kept).
  curl -sf -X PUT "$SIGN_ARTIFACT_S3_ENDPOINT/$SIGN_ARTIFACT_BUCKET" >/dev/null 2>&1 || true

  log "2/7 db: apply migrations (tools/db-sync-local.sh)"
  bash tools/db-sync-local.sh
  # ATI-SEP-1 T0 — the Talent Intelligence database: role + database (idempotent;
  # the local `aramo` user is the server superuser), then its own migration ledger.
  log "2b/7 db: Talent Intelligence database (tools/ensure-intelligence-db.sh + tools/db-sync-intelligence.sh)"
  INTELLIGENCE_ADMIN_DATABASE_URL="${INTELLIGENCE_ADMIN_DATABASE_URL:-$DATABASE_URL}" bash tools/ensure-intelligence-db.sh
  bash tools/db-sync-intelligence.sh

  # Host-jiti seeds (identity + tenant provisioning). These graphs transform
  # cleanly under jiti; the POLICY seed does NOT (see step 5/7) — it must run
  # from the compiled dist, so it is deferred until AFTER the build.
  if [ "${SKIP_SEED:-0}" = "1" ]; then
    log "3/7 seed: skipped (SKIP_SEED=1)"
  else
    log "3/7 seed (host): identity catalog + Astre tenant + platform owner + auth storage"
    node --import jiti/register libs/identity/prisma/seed.ts
    npm run prisma:seed-astre
    npm run prisma:seed-platform-owner
    npm run prisma:seed-auth-storage
  fi

  if [ "${SKIP_BUILD:-0}" = "1" ]; then
    log "4/7 build: skipped (SKIP_BUILD=1) — reusing dist/"
  else
    log "4/7 build: nx build ats-service auth-service sign-service talent-intelligence-service"
    npx nx run-many -t build -p ats-service auth-service sign-service talent-intelligence-service
  fi

  log "5/7 link: runtime deps for node dist/ (tools/local-run-link.sh)"
  bash tools/local-run-link.sh

  # Policy-lifecycle + entitlements seed — AFTER the build AND the link. Mirrors
  # deploy/seed-prod.sh Stage C/D (BUILD precedes policy SEED), and must run from
  # the COMPILED dist, never host-jiti: its import graph pulls the NestJS +
  # class-validator surface, which jiti cannot transform (the repo uses legacy
  # experimentalDecorators). The compiled seed's dist require()s the mirrored
  # @aramo + Prisma generated clients that local-run-link.sh wires up, so the
  # LINK must precede it. Skipping it (SKIP_SEED) leaves policy_store EMPTY and
  # the engine fails closed (NO_POLICY_PUBLISHED) — every governed requisition
  # transition and client-policy publish then 403s.
  if [ "${SKIP_SEED:-0}" = "1" ]; then
    log "6/7 policy+entitlements seed: skipped (SKIP_SEED=1)"
  elif [ ! -f dist/apps/ats-service/src/policy/seed-lifecycle.js ]; then
    log "6/7 policy+entitlements seed: SKIPPED — compiled seed missing at dist/apps/ats-service (build first; do NOT SKIP_BUILD on a fresh env)"
  else
    log "6/7 seed (compiled): policy-lifecycle + tenant entitlements"
    node dist/apps/ats-service/src/policy/seed-lifecycle.js
    ARAMO_ENTITLEMENT_TENANT_ID="$ASTRE_TENANT_ID" npm run prisma:seed-entitlements
    # Multi-Provider directive §B — governed development subscription (Aramo Sign
    # included allowance) so local sends work. Refuses production; never in seed-prod.sh.
    ARAMO_ENV=local ARAMO_SUBSCRIPTION_TENANT_ID="$ASTRE_TENANT_ID" npm run prisma:seed-dev-subscription
  fi

  log "7/7 start: auth-service :3001, api :3000, sign-service :3003, talent-intelligence-service :3004, ats-web :4201, home-web :4205, sign-web :4206, talent-intake-consumer"
  start_app auth-service env PORT=3001 node dist/apps/auth-service/src/main.js
  start_app api          env PORT=3000 node dist/apps/ats-service/src/main.js
  # E-Sign: without it "Send for signature" fails (api → localhost:3003 refused).
  start_app sign-service env PORT=3003 node dist/apps/sign-service/src/main.js
  # ATI-SEP-1 T0 — Talent Intelligence (own DB via INTELLIGENCE_DATABASE_URL; GET /health).
  start_app talent-intelligence-service env PORT=3004 node dist/apps/talent-intelligence-service/src/main.js
  start_app ats-web      npx nx serve aramo-ats-web
  # D-ORG — App Home + Organization Administration; forwards /ats/ to :4201 like nginx.
  start_app home-web     npx nx serve aramo-home-web
  # Sign Unified Product S-2 — the ONE Aramo Sign app (sign.aramo.ai in production):
  # workspace at /sign/ (business) and /personal/, guest signing at /s/ and /d/.
  # Proxies /auth → :3001, /v1/sign/* → sign-service :3003, /v1/signup/sign → org-service :3005 (D-7(b) D-5).
  start_app sign-web     npx nx serve aramo-sign-web
  # ADR-0033 dev-only SQS consumer runner — LocalStack SQS → the SAME
  # processTalentIntakeSqsBatch seam the prod Lambda uses. Redis-INDEPENDENT.
  start_app talent-intake-consumer node tools/talent-intake-dev-consumer.cjs

  log "stack up:"
  log "  FE   → http://localhost:4205 (App Home, /org/, /ats/ — the tenant-host topology)"
  log "         http://localhost:4201/ats/ (ATS dev server directly)"
  log "  api  → http://localhost:3000   auth → http://localhost:3001"
  log "  esign → http://localhost:3003"
  log "  talent intelligence → http://localhost:3004/health"
  log "  Aramo Sign (workspace + guest signing, sign-web) → http://localhost:4206"
  log "  local mailbox (outbox) → node tools/local-mail.cjs"
  log "  intake consumer → LocalStack SQS (http://localhost:4566) → extraction"
  log "  logs → $RUN_DIR/{auth-service,api,ats-web,talent-intake-consumer}.log   (tools/local-stack.sh down to stop)"
}

cmd_down() {
  stop_app talent-intake-consumer; stop_app home-web; stop_app sign-web; stop_app ats-web; stop_app talent-intelligence-service; stop_app sign-service; stop_app api; stop_app auth-service
  if command -v docker >/dev/null; then log "infra: docker compose down"; compose down; fi
}

cmd_status() {
  for name in auth-service api sign-service talent-intelligence-service ats-web sign-web home-web talent-intake-consumer; do
    local pidf="$RUN_DIR/$name.pid"
    if [ -f "$pidf" ] && kill -0 "$(cat "$pidf")" 2>/dev/null; then
      printf '  %-13s UP   (pid %s)\n' "$name" "$(cat "$pidf")"
    else
      printf '  %-13s down\n' "$name"
    fi
  done
  command -v docker >/dev/null && compose ps 2>/dev/null || true
}

cmd_logs() { tail -n 40 -F "$RUN_DIR"/*.log; }

case "${1:-up}" in
  up) cmd_up ;;
  down) cmd_down ;;
  status) cmd_status ;;
  logs) cmd_logs ;;
  *) die "usage: tools/local-stack.sh [up|down|status|logs]" ;;
esac

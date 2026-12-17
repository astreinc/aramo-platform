# Aramo — Box Deploy Runbook v2.8

**Status:** Canonical operational runbook — v2.8 (v2.8: ONE-TIME Documents Amendment A3 cut-over, with Amendment A4)
**Scope:** Planned-window deploys to the single prod box (`/opt/aramo`), build-on-box model
**Operating model:** `origin/main` = continuously integrated; production = deliberately released on
planned windows. The box is NOT expected to track every head — deploy a *known* commit in a managed
window.
**Canonical home:** repo `doc/runbooks/RELEASE-box.md` (tracked — **canonical**) + OneDrive
`…/Aramo/locked/` (**mirror**).
*[v2.1 INVERSION, per PO ruling: the repo-tracked file is now the source of truth — matching the six
sibling runbooks already in `doc/runbooks/`. OneDrive is the mirror. This reverses v2.0's
declaration.]*

**Changelog v2.7 → v2.8** (2026-12-14, Documents Amendment A3)
- **ONE-TIME: Documents Amendment A3 cut-over** section added: write freeze by stopping the document
  writers, snapshot, new `.env` keys, migrate + per-schema roles, the copy job
  (`npm run documents:a3-cutover`: inventory, dry run, copy, verify with VALIDATE CONSTRAINT),
  the ATS ↔ Sign credentials and public-v1 webhook, the start order (org-service first), smoke,
  the separately authorized delete, and rollback.
- **Documents Amendment A4** (same window, same v2.8): the copy job also archives every Sign-group
  row into `sign."LegacyRenderRecord"` and copies every Sign-group file into the Sign bucket (A4
  v1.1, A4-3a: an enveloped document's previews and other files too, not only the never-enveloped
  render PDFs; a purged envelope's files are counted, never copied); A3-5 records
  `sign_group_archive`, verify adds `sign_group_archived` and `sign_legacy_render_objects`, A3-8
  checks the archive counts, and A3-9's delete needs a version 3 verify record (refusals `RECORD_VERSION`, `SIGN_GROUP_NOT_ARCHIVED`, `STALE_ARCHIVE`).

**Changelog v2.5 → v2.6** (2026-11-01, Sign production operations)
- **Per-service database logins (CP-10 / Sign Domain Isolation LC-4).** Every application service connects
  with its own login, never the `POSTGRES_*` owner: `docker-compose.prod.yml` builds each service's
  `DATABASE_URL` from its own pair — api and talent-intake-worker `ATS_DB_USER`/`ATS_DB_PASSWORD`
  (`aramo_api`), auth-service `AUTH_DB_*` (`aramo_auth`), sign-service `SIGN_DB_*` (`aramo_sign`),
  platform-admin `PLATFORM_DB_*` (`aramo_platform`); talent-intelligence-service uses
  `INTELLIGENCE_DATABASE_URL` (`aramo_intelligence`, own database). Each pair is a required interpolation
  (`${…:?}`): compose refuses to start a service whose pair is missing from the sourced `.env`. `POSTGRES_*`
  stays the migration / seed / backup owner only. Example names: `.env.prod.example`.
- **`migrate-prod.sh` re-runs `deploy/db-roles/aramo-domain-roles.sql`** (`apply_domain_roles`) as the owner
  after the zero-pending gate and before the Talent Intelligence step, so a table a migration just created is
  granted to the group roles before new code meets it. STEP 3's gate now includes its success line.
  (The SQL file's own header still says "Nothing in the deploy or migration tooling runs it" — stale since
  CP-10; the script is the source of truth.)
- **Container topology corrected** to the current `docker-compose.prod.yml`: the Sign service is compose
  service `sign-service`, container `aramo-prod-sign` (formerly `esign-service`); 6 governed images; 10
  containers (table under "How to use"). `talent-intake-worker` runs the api image: an api rebuild must
  recreate it too.
- **`deploy/build-images.sh` takes the full 40-hex SHA** (argument or `AUTHORIZED_SHA`): exit 2 = not a 40-hex
  SHA, 3 = `HEAD` ≠ SHA, 4 = dirty tree. It builds all 6 images `--no-cache`, stamps `GIT_REVISION`, and
  bakes the public Turnstile site key from `.env` into the nginx image. **Optional image names after the
  SHA build only those** (e.g. `deploy/build-images.sh "$AUTHORIZED_SHA" sign-service platform-admin nginx`),
  for a release that recreates only those services; exit 5 = unknown name. Build every image you will
  recreate (`api` covers `talent-intake-worker`); the other `:local` images are left as they were.
- **STEP 4 read-back fixed:** the postgres container has no `DATABASE_URL`; queries use
  `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"` (the same defect the STEP 2 history records).
- **STEP 7 adds** the per-service login check and the monitoring probe (`doc/runbooks/sign/monitoring-and-alerts.md`).
- **STEP 8 is now deterministic:** the image revision label written by `build-images.sh` is compared with
  TARGET_SHA for every recreated container (the "future" provenance marker already exists).
- Rollback-floor pin loop covers all 6 images.

**Changelog v2.4 → v2.5**
- **STEP 2 encrypted only (M-A8 §1.2.3–§1.2.4).** The pre-deploy backup is
  `deploy/backup/aramo-backup.sh --label pre-<sha>` (age + SSE-KMS, heartbeat); the interim plaintext
  `pg_dump > /opt/aramo-backups/pre-<sha>-backup-*.sql` path is removed, and a window without an
  encrypted backup stops before STEP 3. `.env` edits are preceded by an encrypted snapshot
  (`deploy/backup/aramo-env-snapshot.sh`), never a plaintext copy. ROLLBACK DB restores go into a new
  standalone container and pass deletion reconciliation first. Procedure: `RUNBOOK-backups.md`.

**Changelog v2.3 → v2.4**
- **nginx ⊥ esign-service HARD STARTUP COUPLING (post-mortem, `e176db48`).** The nginx image's
  baked `sign.aramo.ai` server block renders `proxy_pass http://esign-service:3003` and nginx
  resolves that upstream **at config-load** — so recreating nginx while `esign-service` is NOT a
  running container aborts nginx with `[emerg] host not found in upstream "esign-service"` and
  **crash-loops the front door** (true even when `NGINX_SIGN_SERVER_NAME` is unset — the empty
  server block still parses). **The prod app topology is 5 containers: api · auth-service ·
  platform-admin · esign-service · nginx.** `SERVICES` MUST include `esign-service` whenever it
  includes `nginx`, and `esign-service` must be built + running BEFORE nginx is recreated.
  `deploy/build-images.sh` now builds all 5 images (was 4 — the miss that enabled the incident).
  esign-service is container-internal only (never port-published; externally unreachable while
  `NGINX_SIGN_SERVER_NAME` is unset). See the HARD STOP below.

**Changelog v2.2 → v2.3**
- **BUILD precedes SEED (ordering change).** STAGE C (the requisition-lifecycle
  policy-package publish) now runs the **COMPILED** seed from the built api image,
  not host-jiti — jiti 2.6.1 cannot transform the seed's transitive
  `@aramo/requisition` NestJS + class-validator graph (legacy
  `experimentalDecorators`; the L1-A `CreateRequisitionRequestDto` first exposed
  it). `deploy/seed-prod.sh`'s STAGE C guard fails closed if the api image is
  absent. **So for any RUN_SEED=yes release the order is STEP 3 (migrate) → STEP 5
  (build) → STEP 4 (seed) → STEP 6 (recreate).** (Migrate still first; recreate
  still last — E22 intact. STAGE A/B/B2/D remain host-jiti; only STAGE C moved to
  the compiled image.)

**Changelog v2.1 → v2.2**
- **E22 guardrail (HARD STOPS):** any window that rebuilds/recreates an application container is a
  release and runs this procedure — STEP 2 and STEP 3 included — regardless of what it is called.
- **STEP 2 dump-first correction:** `migrate-prod.sh` does NOT self-dump; the pre-migration backup is
  always taken explicitly here, and its size verified (the 0-byte silent-failure caveat).

**Changelog v2.0 → v2.1**
- **Canonical-home inverted** (repo canonical / OneDrive mirror); filed as `doc/runbooks/RELEASE-box.md`
  to match the `RELEASE-<track>.md` sibling convention (`RELEASE-platform-console.md`).
- **Added STEP 0 — RELEASE ELIGIBILITY (off-box):** merge_group = gate of record; local-prepush
  roots caveat (auth-service portal-session); `override:ok-to-merge` range scan; provider-verification
  split. (Substrate audit baseline `a6ef61f`; F-P4b-1 session lessons.)
- **Deliberately NOT folded** (recorded so the omissions are conscious): per-env secret name
  enumeration (belongs to the *provisioning* path, not steady-state deploy; per-tenant Anthropic
  keys are onboarded at runtime via the admin surface — `tenant-llm-key-onboarding.md` — since
  TENANT-LLM-1 retired the platform secret) and the nginx R14 host nuance (out of v2.0's current smoke scope —
  STEP 9 smokes the tenant front door, which carries on-demand TLS).
- The on-box procedure (PRE-FLIGHT, STEP 1–9, ROLLBACK, HARD STOPS, REPORT, Backlog) is **unchanged
  from v2.0**.

---

## How to use

This is run by **Claude Code on the box** (STEP 1 onward). STEP 0 is the **operator's off-box
eligibility check** (on the Mac), performed before the window opens. For each planned window,
complete STEP 0, fill in the header block, then hand the whole thing to Claude Code. Every on-box
step is GATED — Claude Code STOPS and reports on any failure rather than proceeding. Nothing is
assumed; everything is verified.

```
═══ FILL IN BEFORE RUNNING ═══
TARGET_SHA   = <exact 40-hex commit to deploy>   ← what main should be at; build-images.sh refuses a short SHA
SERVICES     = <compose services to recreate, e.g. ats-service talent-intake-worker auth-service>   ← NOT nginx
                 unless a UI/SPA change requires it (the SPAs are baked into the nginx image — STEP 5 note).
                 ← ats-service ⇒ also talent-intake-worker (same image, ARAMO_ATS_IMAGE).
                 ← If SERVICES includes nginx, sign-service must be built AND running first (nginx resolves
                   the sign-service upstream at config-load; recreating nginx without it crash-loops the
                   front door — see HARD STOPS).
RUN_MIGRATE  = <yes/no>   ← yes if this batch includes new DB migrations
RUN_SEED     = <yes/no>   ← yes if this batch needs seed backfills/assertions
NOTES        = <anything special for THIS deploy, or "none">   ← e.g. the specific proof to run
═════════════════════════════
```

Production topology (`docker-compose.prod.yml`; verify with `docker ps` in PRE-FLIGHT):

| Compose service | Container | Image (built by `deploy/build-images.sh`) | DB login |
|---|---|---|---|
| `nginx` | `aramo-prod-nginx` | `aramo/nginx:local` (SPAs baked in) | — |
| `ats-service` | `aramo-prod-ats-service` | `aramo/ats-service:local` | `ATS_DB_*` (`aramo_api`) |
| `talent-intake-worker` | `aramo-prod-talent-intake-worker` | `aramo/ats-service:local` (same image) | `ATS_DB_*` |
| `auth-service` | `aramo-prod-auth` | `aramo/auth-service:local` | `AUTH_DB_*` (`aramo_auth`) |
| `platform-admin` | `aramo-prod-platform-admin` | `aramo/platform-admin:local` | `PLATFORM_DB_*` (`aramo_platform`) |
| `sign-service` | `aramo-prod-sign` | `aramo/sign-service:local` | `SIGN_DB_*` (`aramo_sign`) |
| `talent-intelligence-service` | `aramo-prod-intelligence` | `aramo/talent-intelligence-service:local` | `INTELLIGENCE_DB_*` (`aramo_intelligence`, own DB) |
| `postgres` | `aramo-prod-postgres` | `pgvector/pgvector:pg17` | owner `POSTGRES_*` |
| `redis` | `aramo-prod-redis` | `redis:7` | — |
| `certbot` | `aramo-prod-certbot` | `certbot/dns-route53:v3.1.0` | — |

---

## The procedure

### STEP 0 — RELEASE ELIGIBILITY (off-box — establishes TARGET_SHA is safe to ship)
> Performed by the **operator on the Mac, NOT Claude Code on the box.** v2.0 assumed a "known
> commit"; STEP 0 makes "known-**good**" explicit. It gates whether the window opens at all.

- **TARGET_SHA is CI-green on the `merge_group` lane — the gate of record.** A green *local* run is
  necessary-not-sufficient: local Docker saturation flakes the integration lane (F-P4b-1). Do not
  judge eligibility off a local run.
- **Local prepush is not authoritative for portal-session coverage:** auth-service integration is in
  `ci-integration.sh` ROOTS but **not** `prepush.ts` roots — real-portal-session tests do not run in
  local prepush. Confirm those in the `merge_group` lane, not locally.
- **Override scan (the manual operator IS the deploy gate — there is NO CI deploy stage):** scan the
  SHA range from the box's current HEAD to TARGET_SHA for any commit merged via
  **`override:ok-to-merge`** (bypasses the deployment-gate aggregator with an `Override-Justification:`).
  Any such commit merged *without* the full green gate — **clear each one individually** before it
  ships. (`contract-update-approved` appears in `doc/04-risks.md` / `doc/06-lead-review-checklist.md`
  but is **prose-only / unwired** — do not rely on it.)
- **"pact green" means BOTH providers:** `aramo-core` verifies 4 consumers (INGESTION, PROHIBITED,
  PORTAL_THIN, ATS_WEB); `auth-service-consumer` is verified by a **separate** provider
  (`aramo-auth-service`). Confirm both, not just core.

**GATE:** if TARGET_SHA is not `merge_group`-green, or an `override:ok-to-merge` commit in range is
not individually cleared, **do NOT open the window.** STEP 1 does not begin.

### PRE-FLIGHT (read-only — establish state before changing anything)
```
cd /opt/aramo
date -u +%FT%TZ
git fetch origin
git log --oneline -1                 → current box HEAD (record it)
git log --oneline -1 origin/main     → where main is
git status --short                   → MUST be clean of TRACKED changes.
```
**GATE:** if ANY *tracked* file shows `M/A/D`, **STOP and report.** A dirty tree silently blocks
`--ff-only` pulls — this is the #1 cause of "deployed but ran stale code." Do NOT force past it;
surface the specific file for a decision. (Untracked `.ROLLBACK`/`.sql` backup files are expected —
ignore those; only tracked changes block.)

### STEP 1 — Land TARGET_SHA
```
git checkout main && git pull --ff-only
git log --oneline -1
```
**GATE:** HEAD MUST equal `TARGET_SHA`. If not (pull failed, behind, wrong commit), **STOP and
report.** Do NOT proceed on the wrong code.

### STEP 2 — DB BACKUP (precondition for migrate)
Before any migration, **take a fresh DB backup here — `migrate-prod.sh` does NOT take one.**

**M-A8 §1.2.3 (encrypted only):** use the encrypted backup script. It dumps every database
(`aramo`, `aramo_intelligence`) plus roles, encrypts with `age` before anything touches the disk,
writes `0600` files in a `0700` root-only directory with a manifest, uploads to the encrypted bucket
with SSE-KMS named explicitly, and writes a heartbeat (`doc/runbooks/RUNBOOK-backups.md` §6):
```
cd /opt/aramo
sudo sh -c 'set -a; . /etc/aramo/backup.conf; set +a; deploy/backup/aramo-backup.sh --label "pre-'"${TARGET_SHA:0:8}"'"'
# stdout: the run directory; stderr: one line per database with bytes / tables / ledger rows
```
**GATE:** exit 0 and a non-zero byte count for every database. The script fails closed on a failed or
empty dump, a missing database, an unsafe directory, a recipients file holding a private key, a missing
KMS key id or an upload whose checksum does not match. Record the printed `run_id` in the window report.

**No plaintext dump.** The deploy procedure no longer writes `pre-<sha>-backup-*.sql` (or any raw
`pg_dump` output) anywhere. If the encrypted backup cannot run (box enablement, M-A8 §4.2, not done
yet, or the script fails), **STOP**: the window does not proceed to STEP 3 without an encrypted backup.

**`.env` changes:** before editing `/opt/aramo/.env` in any window, take an encrypted snapshot, never a
plaintext copy (`cp .env …` is retired):
```
sudo sh -c 'set -a; . /etc/aramo/backup.conf; set +a; deploy/backup/aramo-env-snapshot.sh --label "pre-'"${TARGET_SHA:0:8}"'"'
# → /var/backups/aramo-r15/env/env-pre-<sha>.age (0600; 3 newest kept) + s3://…/historic/env/
```

**GATE:** a verified, complete pre-migration backup must exist before STEP 3. A failed migration
with no backup is the one genuinely unrecoverable scenario. (Skip only if RUN_MIGRATE=no.)
> **Defect history:** the `pg_dump "$DATABASE_URL"` form silently produced a 0-byte file in
> the 2026-09-02 window (DATABASE_URL absent from the container env → fell back to role
> `root` → failed). The script uses `-U "$POSTGRES_USER"` inside the container, never `DATABASE_URL`.
> **History (G-1 / M-A8 recon, 2026-10-28):** 58 plaintext dumps, 3 non-dump `.sql` files and 37
> `.env` copies had accumulated on the box, 56 of the dumps group- or world-readable, with no expiry.
> Hence the encrypted script above; the historic files each get one disposition under
> RUNBOOK-backups.md §10.

### STEP 3 — MIGRATE (only if RUN_MIGRATE=yes)
```
bash deploy/migrate-prod.sh
```
**GATE (pending-set, orphan-immune):** applies the expected migration(s) OR reports them
already-applied — **both are fine** (a prior interrupted run may have applied them). The gate
passes iff **zero on-disk migrations remain unapplied** (`db:sync:local pending — 0 …`) **and** the
per-domain grants converge: `[migrate] OK — per-domain role grants converged (postcondition passed).`
(`apply_domain_roles` re-runs `deploy/db-roles/aramo-domain-roles.sql`, which also re-checks that no ATS
role can touch a `sign` table and that the Sign role has full privilege on every one), followed by the
Talent Intelligence gate and `[migrate] Safe to build + recreate containers.` It does
NOT compare recorded-vs-on-disk counts, so an orphan ledger row (a migration deleted from disk but
still recorded — e.g. a retired net-zero pair) can never false-FATAL the deploy; only a genuinely
unapplied on-disk migration blocks. On ERROR, **STOP** — do NOT build/recreate on a half-migrated DB.

**Bounded apply — `--until` (expand-before-restrict releases).** When a release carries a
*restrict* migration (`SET NOT NULL`, a new uniqueness constraint, a trigger) that may only be
applied AFTER the upgraded writers are the running image, the migrate step is split in two:
```
bash deploy/migrate-prod.sh --until <migration-dir-name>   # Release A: expand + backfill ONLY
```
The name is the exact migration directory name (e.g. `--until 20261015000001_ic1_user_tenant_owner_backfill`).
The runner resolves it against the ordered on-disk manifest — exactly one match, or it refuses with
nothing applied — applies every pending migration at-or-before that position, and verifies against
the ledger that nothing beyond it was applied. The gate for a bounded run passes iff
`db:sync:local pending-before-stop — 0 …`; the `deferred — N` migrations stay pending **on purpose**.
Continue with STEP 5–8 and the release's verification queries, then apply the remainder:
```
bash deploy/migrate-prod.sh                                 # Release B: the deferred restrict files
```
(or a later `--until` to bound Release B too). A plain run's behaviour is unchanged. Precedent:
IC-1 (PR #937), Lead Architect ruling 2026-10-14 — the two-release sequence is MANDATORY there.

### STEP 4 — SEED (only if RUN_SEED=yes)
> ⚠ **ORDER (v2.3):** STAGE C runs the policy seed from the **built api image**, so
> **STEP 5 (BUILD) MUST complete before this step.** Run order for a RUN_SEED=yes
> release: STEP 3 (migrate) → **STEP 5 (build)** → **STEP 4 (seed)** → STEP 6
> (recreate). If the api image is absent, STAGE C fails closed with a clear message.
```
bash deploy/seed-prod.sh
```
**GATE:** passes including any post-seed assertions. On error, **STOP and report.**
Verify the data directly (read-only), e.g.:
```
docker exec aramo-prod-postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT name,slug,identity_provider,is_active FROM identity.\"Tenant\";"'
```
Confirm the expected backfilled values are present. If a required value is NULL, **STOP** (seed
didn't take — the feature depending on it won't work).

### STEP 5 — REBUILD the SERVICES
Builds are **slow on this 4GB box.** Run each build to completion and **explicitly verify exit 0** —
do NOT run in a foreground where a tool-timeout obscures whether the build finished. If a build
appears to "hang," it is almost certainly grinding (especially `--no-cache`), not stuck — let it
finish or run it backgrounded and poll, but DO confirm the actual exit status before STEP 6.
```
# T2-F1-H2: the governed build guard resolves the repo root, validates the
# authorized SHA against a CLEAN checkout, and stamps every image with
# --build-arg GIT_REVISION (an unstamped governed image crash-loops at api boot).
# The SHA argument is REQUIRED and must be the full 40-hex commit:
#   exit 2 = missing / not 40-hex, exit 3 = HEAD != SHA, exit 4 = dirty tree.
# Builds 6 images, all --no-cache: ats-service, auth-service, platform-admin, sign-service,
# talent-intelligence-service, nginx (SERVICES only limits what STEP 6 recreates).
AUTHORIZED_SHA="$(git rev-parse HEAD)"   # after STEP 1 proved HEAD = TARGET_SHA
deploy/build-images.sh "$AUTHORIZED_SHA"            # all 6 images; or append only the images this release recreates
# last line on success: [build] OK — 6 images stamped <sha> from /opt/aramo
```
**PIN THE ROLLBACK FLOOR FIRST (before a `--no-cache` build):** `build-images.sh` tags images
only `:local`, so a `--no-cache` rebuild overwrites the `:local` tag of the currently-running
images and a killed build can GC their layers — destroying the rollback floor (STEP 11/ROLLBACK
would fall back to a weeks-old tag). Before building, pin the running images to the CURRENT box
SHA so they survive the rebuild:
```
CURRENT_SHA=$(git rev-parse --short HEAD)   # run BEFORE STEP 1's checkout, or use the pre-flight HEAD
for svc in ats-service auth-service platform-admin sign-service talent-intelligence-service nginx; do
  docker tag "aramo/$svc:local" "aramo/$svc:$CURRENT_SHA" 2>/dev/null || true
done
docker images 'aramo/*' | grep "$CURRENT_SHA"   # confirm the prior images are now SHA-pinned
```
**GATE:** each build exits 0 (zero TS2307 — the `^build` fix is in-tree on any recent SHA). If any
fails, **STOP** — do NOT recreate. Report the failure.

**SPA / UI note:** `ats-web` (the frontend SPA) is **baked into the nginx image** (`/srv`), not a
standalone service. So a **UI-only change requires rebuilding the nginx image** and recreating nginx.
If your deploy includes a UI change, SERVICES must include `nginx`, and you accept a nginx recreate
(safe — env/TLS config unchanged, only the baked static files change). If you did NOT intend to touch
nginx but the batch contains a UI change, **STOP and confirm scope** before rebuilding nginx.

### STEP 6 — RECREATE the rebuilt SERVICES (only those listed — NOT postgres/redis)
```
set -a && source .env && set +a
docker compose -p aramo-singlebox -f docker-compose.prod.yml up -d --force-recreate <SERVICES>
```

### STEP 7 — VERIFY HEALTHY
```
sleep 15
docker ps --format 'table {{.Names}}\t{{.Status}}' | grep -E '<SERVICES pattern>'
```
**GATE:** each recreated service is `Up (healthy)`. If any is `Restarting`/`unhealthy`/bouncing
`Up X seconds`, **STOP**, capture `docker logs --tail 40 <container>`, and consider ROLLBACK (below).
(`aramo-prod-talent-intake-worker` reports `unhealthy` by design — it inherits the api image's TCP
healthcheck but serves no port; for it the gate is `Up` without restarts.)

**Front door reaches the recreated services (FRONTDOOR-RESOLVE-1).** nginx re-resolves api,
auth-service, platform-admin and sign-service through Docker DNS every 10 s, so a recreated
container is picked up without a reload. Prove it on every release, from outside the box:
```
curl -s -o /dev/null -w '%{http_code}\n' 'https://sign.aramo.ai/auth/sign/login?idp=google'   # expect 302
curl -s -o /dev/null -w '%{http_code}\n' https://astre.aramo.ai/auth/org/login                # expect 302
curl -s -o /dev/null -w '%{http_code}\n' https://manjal.aramo.ai/auth/org/login               # expect 302
curl -s -o /dev/null -w '%{http_code}\n' https://sign.aramo.ai/v1/sign/inbox                  # expect 401
```
A 502 is a STOP: wait 10 s and retry once. If it persists, `docker exec aramo-prod-nginx nginx -t` and
then `docker exec aramo-prod-nginx nginx -s reload` (fallback), and check `docker logs aramo-prod-nginx
--since 5m | grep upstream`. On an nginx image older than FRONTDOOR-RESOLVE-1 the reload is MANDATORY
after recreating any of those four services without nginx (the 2026-11-02 and 2026-12-01 502 incidents).

Per-service logins in use (read-only; one row per login, no secrets printed):
```
docker exec aramo-prod-postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT usename, count(*) FROM pg_stat_activity WHERE datname = current_database() GROUP BY 1 ORDER BY 1;"'
```
Expect `aramo_api`, `aramo_auth`, `aramo_platform`, `aramo_sign` (plus the owner for this query). A service
connecting as the owner, or a missing login, is a STOP: the `.env` pair or the role grant is wrong.

Monitoring (once installed, `doc/runbooks/sign/monitoring-and-alerts.md`): run the probe once and confirm no
FAIL rows — `sudo sh -c 'set -a; . /etc/aramo/monitoring.conf; set +a; deploy/monitoring/aramo-health-probe.sh --dry-run'`.
Recreated containers have new ids, so the probe does not report the release as restarts.

### STEP 8 — VERIFY RUNNING CODE = TARGET_SHA (provenance — "healthy ≠ new code")
Container health does NOT prove the running code is current. Every governed image carries the SHA it
was built from (`deploy/build-images.sh` passes `GIT_REVISION`; each `apps/<service>/Dockerfile` and
`deploy/nginx/Dockerfile` set the label `org.opencontainers.image.revision`, and the five Node images also
set `ARAMO_RELEASE_REVISION`). Check every recreated container:
```
for c in aramo-prod-ats-service aramo-prod-talent-intake-worker aramo-prod-auth aramo-prod-platform-admin \
         aramo-prod-sign aramo-prod-intelligence aramo-prod-nginx; do
  printf '%-34s %s\n' "$c" "$(docker inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$c")"
done
```
**GATE:** each container in SERVICES shows TARGET_SHA (40-hex). `unknown` = an image not built by
`build-images.sh`; another SHA = not recreated. Also spot-check one symbol/file this batch added inside
the container's `/app/dist`, and report how you confirmed.

**Do NOT declare success on container-health alone.**

### STEP 9 — SMOKE / PROOF (per NOTES)
```
curl -sI https://astre.aramo.ai | head -2        → HTTP 200 (front door healthy; the front
                                                    door may answer HTTP/1.1 or HTTP/2 — the
                                                    health signal is the 200, not the version)
```
Plus the deploy-specific proof from NOTES — verify the thing this batch actually changed (a new
endpoint, a routing change, a UI element). Prove the *change*, not just that the app is up.

---

## ONE-TIME CUT-OVER: `api` → `ats-service` (API-RENAME-1, LOCKED, R-4)

The first release that contains API-RENAME-1 renames the ATS compose service and its container.
`docker compose up` will not replace a container whose service name changed, so do this once,
in place of the normal STEP 6 for that service. It needs separate PO authorization.

1. Before STEP 5, pin the rollback image: `docker tag aramo/api:local aramo/api:rollback-pre-<TARGET_SHA8>`.
2. STEP 5 builds `ats-service` (image `aramo/ats-service:local`). **Trap:** the compose image is
   `${ARAMO_ATS_IMAGE:-${ARAMO_API_IMAGE:-aramo/ats-service:local}}`, so a box `.env` that still sets
   `ARAMO_API_IMAGE=aramo/api:local` would keep running the OLD image. Check the key name only
   (never print values): `grep -c '^ARAMO_API_IMAGE=' .env`. If it is set, add
   `ARAMO_ATS_IMAGE=aramo/ats-service:local` to `.env` before step 3.
3. Cut over (a few seconds of ATS downtime):
   ```
   docker stop aramo-prod-api && docker rm aramo-prod-api
   docker compose -p aramo-singlebox -f docker-compose.prod.yml up -d --no-deps --no-build ats-service talent-intake-worker
   docker compose -p aramo-singlebox -f docker-compose.prod.yml up -d --no-deps --no-build nginx   # new upstream aramo_ats
   docker exec aramo-prod-nginx nginx -s reload
   ```
4. Verify: `aramo-prod-ats-service` healthy with the new revision label;
   `docker exec aramo-prod-sign getent hosts api` resolves (the one-release `api` alias);
   `https://astre.aramo.ai/v1/tenant/settings` answers 401; the monitoring probe lists the new name.
5. Rollback: `git checkout` the previous SHA, `docker stop aramo-prod-ats-service && docker rm aramo-prod-ats-service`,
   re-tag `aramo/api:rollback-pre-<TARGET_SHA8>` as `aramo/api:local`, `up -d --no-deps --no-build api talent-intake-worker nginx`, reload nginx.

The `api` alias is removed by a later release (R-5), after `sign."SignWebhookSubscription".target_url`
and the box `.env` (`DOCUMENTS_API_URL`, `INTELLIGENCE_ATS_WEBHOOK_URL`) no longer say `http://api:3000`.

## ONE-TIME: first `org-service` release (Phase 3 LOCKED, Phase 3a M-6 / M-7)

The first release containing Phase 3a adds the `org-service` container and moves the
organization routes (tenant users and invitations, invitation accept, teams and management
lines, sites, domain verification and delegate, Aramo address, profile, role catalog,
organization audit) from ats-service to it. Separate PO authorization.

1. Before STEP 2: create org-service's login and secret (never print values):
   - run `deploy/db-roles/aramo-domain-roles.sql` (adds the `aramo_org_rw` group role) — `migrate-prod.sh` re-runs it after migrations;
   - create the login role named by `ORG_DB_USER` with a URL-safe password and `GRANT aramo_org_rw` to it;
   - add `ORG_DB_USER`, `ORG_DB_PASSWORD` and `ORG_S2S_SIGNING_SECRET` (`openssl rand -base64 48`) to `.env`.
     Check by key name only: `grep -c '^ORG_DB_USER=\|^ORG_DB_PASSWORD=\|^ORG_S2S_SIGNING_SECRET=' .env` → 3.
     (The single shared key is retired by Org Phase 3 Amendment A2: see "ONE-TIME: Org Phase 3
     Amendment A2 release" below.)
2. STEP 5 builds `org-service` with the others (`build-images.sh <sha> ats-service org-service nginx`).
3. Order (M-7): `up -d --no-deps --no-build org-service` first (routes live, unused) → check it is
   healthy → recreate `ats-service` (now without the routes, with `ORG_S2S_SIGNING_SECRET`) and
   `nginx` (upstream `aramo_org`), then `docker exec aramo-prod-nginx nginx -s reload`.
4. Verify: `https://astre.aramo.ai/v1/tenant/profile` and `https://sign.aramo.ai/v1/tenant/subdomain`
   answer 401 (reached org-service); `/v1/tenant/settings` still 401 from ats-service; an owner can
   open Org Home → Users and invite.
5. Rollback: previous `nginx` and `ats-service` images (the prior ats image still serves the
   routes), then stop `aramo-prod-org`.

## ONE-TIME: first `documents-service` release (Aramo-Documents-Service-Directive-v1_0-LOCKED, Phase 4a)

The first release containing Phase 4a adds the `documents-service` container (templates and
rendering, :3006) and moves the template routes from ats-service to it: the admin-host Aramo
default templates, template variables, Platform Admin document types and fixed forms; the
tenant-host `/v1/document-templates*` (library, selections, adopt, sync, tenant templates, tenant
fixed forms) and `/v1/document-types`; and the private Aramo Sign template library / Studio
routes (`/v1/documents/esign/templates*`, no public location any more). `/v1/documents*`, RTR,
offer, the revision source pull and every signing route stay with ats-service. Separate PO
authorization.

1. Before STEP 2: create documents-service's login (never print values):
   - STEP 3's migrations add `documents."TemplateAuditEvent"` (migration
     `20261214150000_documents_template_audit`) — migrate BEFORE the new code starts;
   - run `deploy/db-roles/aramo-domain-roles.sql` (adds the `aramo_documents_rw` group role and its
     reads; its postcondition fails loudly on any wrong grant) — `migrate-prod.sh` re-runs it after
     migrations;
   - create the login role named by `DOCUMENTS_DB_USER` with a URL-safe password and
     `GRANT aramo_documents_rw` to it;
   - add `DOCUMENTS_DB_USER` and `DOCUMENTS_DB_PASSWORD` to `.env` (`DOCUMENTS_SERVICE_URL` is
     optional; compose defaults it to `http://documents-service:3006`).
     Check by key name only: `grep -c '^DOCUMENTS_DB_USER=\|^DOCUMENTS_DB_PASSWORD=' .env` → 2.
   - Documents-Service Amendment A1 (LOCKED): add `DOCUMENTS_S2S_SIGNING_SECRET` to `.env`
     (`openssl rand -base64 48`; ats-service signs and documents-service verifies the
     approved-template contract with it). `ORG_S2S_SIGNING_SECRET` (Phase 3) must already be set:
     ats-service and documents-service now also sign their organization-branding reads to
     org-service with it. `ORG_SERVICE_URL` is optional (compose default
     `http://org-service:3005`). Unset ⇒ every RTR request answers 503 (nothing sent, nothing
     stored) and template logo capture / previews answer 503.
     Check by key name only: `grep -c '^DOCUMENTS_S2S_SIGNING_SECRET=.\|^ORG_S2S_SIGNING_SECRET=.' .env` → 2.
     (Retired by Org Phase 3 Amendment A2: see "ONE-TIME: Org Phase 3 Amendment A2 release".)
   - The role script's A1-4 change: `aramo_documents_rw` no longer reads `identity."User"` (the
     tenant owner's name now comes from org-service); its postcondition checks this.
2. STEP 5 builds `documents-service` with the others
   (`build-images.sh <sha> ats-service documents-service sign-service nginx`).
3. Order: recreate `org-service` FIRST (Amendment A1-3: the private organization-branding route
   `GET /internal/org/tenants/branding` that documents-service and ats-service now read) →
   `up -d --no-deps --no-build documents-service` (routes live, unused) → check it is
   healthy → recreate `sign-service` (reads templates from `DOCUMENTS_SERVICE_URL`; the source pull
   and the webhook target stay on `DOCUMENTS_API_URL` = ats-service) → recreate `ats-service` (now
   without the template routes; Amendment A1-2: its RTR path reads the approved template from
   documents-service and the branding from org-service) and `nginx` (upstream `aramo_documents`),
   then `docker exec aramo-prod-nginx nginx -s reload`. sign-service goes BEFORE ats-service: the
   previous sign-service image still calls ats-service for templates.
4. Verify: `https://admin.aramo.ai/platform/document-templates` and
   `https://astre.aramo.ai/v1/document-templates/library` answer 401 (reached documents-service);
   `https://astre.aramo.ai/v1/documents/esign/templates` answers 404 at the edge;
   `/v1/tenant/settings` still 401 from ats-service; a Sign sender can open Templates and use one; an
   Org Home owner can open Templates and adopt a default; an RTR request still renders (with the
   organization name and letterhead — proof the A1 contracts answer); neither
   `/internal/documents/templates/approved` nor `/internal/org/tenants/branding` answers at the edge
   (404).
5. Rollback: previous `nginx`, `ats-service` and `sign-service` images (the prior ats image still
   serves the template routes; the prior sign image calls it), then stop `aramo-prod-documents`.
   The audit table and the role are additive and can stay. The org-service branding route is
   additive and can stay; the prior ats image reads branding in-process (its own login still reads
   identity).

## ONE-TIME: Documents Amendment A3 cut-over (A2 + A3, one window)

Governing: `Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED` A3-6 (D-1 to D-6),
as amended by `Aramo-Documents-Service-Amendment-A4-Sign-Render-History-Moves-Into-Sign-v1_1-LOCKED`
(A4: the Sign group's rows are archived whole into `sign."LegacyRenderRecord"` (migration
`20261214190000_sign_a4_legacy_render_record`) and every Sign-group file (A4-3a: any role, enveloped
or not, except a file of an envelope Sign's retention already purged) is copied
into the Sign bucket under `tenants/<tenant>/legacy-renders/<document>/<artifact>`, before anything
is deleted).
The release that carries A2 and A3-1 to A3-9 moves the ATS's document rows into `ats_documents`,
every Sign envelope file into the Sign bucket (CORE_REF → OWNED), and the template assets into
documents-service's own bucket, with **one copy job**, `npm run documents:a3-cutover`
(`tools/documents-a3-cutover/`). **Separate PO authorizations:** the window (steps 1 to 9) and,
later, the delete (step 11, naming the verify record's `run_id`).

**Why one window, in this order.** The new migrations and the new images cannot run next to the old
images: `20261214180000_sign_a3_owned_only` refuses every new CORE_REF row (the old ATS send path
creates them), the A3-5 role script removes `aramo_ats_rw`'s, `aramo_auth_rw`'s and
`aramo_platform_rw`'s access to `documents` (the old ats-service and platform-admin read it), and
any document the old ATS writes after the copy would never reach `ats_documents`. So the document
writers stop **before** the migration and only the new images start after the verify. The old
images are never started against the migrated database (rollback below says how to go back).

### A3-0. Before the window (no outage)
1. **Terraform, from the Mac (PO; never from the box):** in `infrastructure-lightsail/`, apply
   `documents-bucket.tf` (bucket `aramo-prod-documents-use1`, its KMS key, IAM user
   `aramo-documents-prod`) and confirm `sign-artifacts.tf` is applied (bucket
   `aramo-prod-sign-artifacts-use1`, IAM user `aramo-sign-prod`). Create the access keys out-of-band
   (`aws iam create-access-key --user-name aramo-documents-prod`, and `aramo-sign-prod` if it has
   none); the secrets never enter Terraform state.
2. **S3 versioning confirmed** on all three buckets (from the Mac):
   `aws s3api get-bucket-versioning --bucket <bucket>` → `"Status": "Enabled"` for
   `aramo-prod-resumes-use1` (the ATS bucket), `aramo-prod-documents-use1` and
   `aramo-prod-sign-artifacts-use1`. Any other answer: **STOP**.
3. PRE-FLIGHT, STEP 1 (land TARGET_SHA), pin the rollback floor (all images), then STEP 5: build
   **every** image (`deploy/build-images.sh "$AUTHORIZED_SHA"`; ats-service, documents-service,
   org-service, sign-service, platform-admin and nginx all change in this release).

### A3-1. Write freeze (outage starts)
There is no maintenance flag for document writes; the freeze is stopping every writer of
`documents`, `ats_documents` and the Sign document rows:
```
docker stop aramo-prod-ats-service aramo-prod-talent-intake-worker aramo-prod-sign aramo-prod-documents
```
nginx stays up (those hosts answer 502 during the window). org-service, auth-service and
platform-admin keep running (they write no document row). **GATE:** `docker ps` shows the four
containers stopped.

### A3-2. Database snapshot
STEP 2 (encrypted backup, `--label "pre-a3-${TARGET_SHA:0:8}"`) **after** the freeze, so the snapshot
is the exact pre-copy state, plus the encrypted `.env` snapshot. Record the `run_id`. **GATE:** as STEP 2.

### A3-3. New environment (`.env`; never print values)
Add or set: `DOCUMENTS_BUCKET` (= `aramo-prod-documents-use1`), `DOCUMENTS_AWS_ACCESS_KEY_ID` /
`DOCUMENTS_AWS_SECRET_ACCESS_KEY` (aramo-documents-prod), `SIGN_ARTIFACT_BUCKET`
(= `aramo-prod-sign-artifacts-use1`), `SIGN_ARTIFACT_AWS_ACCESS_KEY_ID` /
`SIGN_ARTIFACT_AWS_SECRET_ACCESS_KEY` (aramo-sign-prod), `ATS_PRIVACY_S2S_SIGNING_SECRET`
(`openssl rand -base64 48`). Remove the retired `DOCUMENTS_API_URL`, `SIGN_WEBHOOK_TARGET_URL` and
`SIGN_ATS_TRANSPORT`. Check by key name only:
```
grep -c '^DOCUMENTS_BUCKET=.\|^DOCUMENTS_AWS_ACCESS_KEY_ID=.\|^DOCUMENTS_AWS_SECRET_ACCESS_KEY=.\|^SIGN_ARTIFACT_BUCKET=.\|^SIGN_ARTIFACT_AWS_ACCESS_KEY_ID=.\|^SIGN_ARTIFACT_AWS_SECRET_ACCESS_KEY=.\|^ATS_PRIVACY_S2S_SIGNING_SECRET=.' .env   # → 7
grep -c '^DOCUMENTS_API_URL=\|^SIGN_WEBHOOK_TARGET_URL=\|^SIGN_ATS_TRANSPORT=' .env                                        # → 0
```
Compose refuses every command while `DOCUMENTS_BUCKET` or the `DOCUMENTS_AWS_*` pair is unset
(required interpolations), so this step comes before any `docker compose` call below.

### A3-4. Migrate + per-schema roles
STEP 3: `bash deploy/migrate-prod.sh`. It applies `20261214160000_ats_documents_init`,
`20261214170000_documents_a3_templates_only`, `20261214180000_sign_a3_owned_only`,
`20261214190000_sign_a4_legacy_render_record` (A4) and the other
pending migrations of the release, then re-runs `deploy/db-roles/aramo-domain-roles.sql` as the owner.
**GATE:** zero pending and `[migrate] OK — per-domain role grants converged (postcondition passed).`
(A3-5: `aramo_ats_rw` reaches `ats_documents` and not `documents`; `aramo_documents_rw` only
`documents`; `aramo_auth_rw` and `aramo_platform_rw` neither; A4: only `aramo_sign_rw` reaches
`sign."LegacyRenderRecord"`.) On ERROR: **STOP**, rollback (a).

### A3-5. The copy job: inventory → dry run → copy → verify
It runs on the box like the other ops tools (node container on the compose network, the mounted
repo's `node_modules`) as the **owner login** (`POSTGRES_*`): it reads `documents`, writes
`ats_documents`, `sign`, `signature_routing` and reads `consent` / `subscription`, which no service
login may do (A3-5). Each bucket is reached with its own service's principal (the ATS bucket with the
box `AWS_*` pair, the documents bucket with `DOCUMENTS_AWS_*`, the Sign bucket with
`SIGN_ARTIFACT_AWS_*`), so the job needs no cross-bucket grant. Outputs go to a root-only directory:
```
cd /opt/aramo && set -a && . ./.env && set +a
sudo install -d -m 0700 /var/backups/aramo-a3
DBURL="postgresql://${POSTGRES_USER:-aramo}:${POSTGRES_PASSWORD}@postgres:5432/${POSTGRES_DB:-aramo}"
a3() { sudo docker run --rm --network aramo-singlebox_default -v /opt/aramo:/repo -w /repo -v /var/backups/aramo-a3:/out \
  -e DATABASE_URL="$DBURL" -e AWS_REGION="$AWS_REGION" \
  -e S3_RESUME_BUCKET="$S3_RESUME_BUCKET" -e AWS_ACCESS_KEY_ID="$AWS_ACCESS_KEY_ID" -e AWS_SECRET_ACCESS_KEY="$AWS_SECRET_ACCESS_KEY" \
  -e DOCUMENTS_BUCKET="$DOCUMENTS_BUCKET" -e DOCUMENTS_AWS_ACCESS_KEY_ID="$DOCUMENTS_AWS_ACCESS_KEY_ID" -e DOCUMENTS_AWS_SECRET_ACCESS_KEY="$DOCUMENTS_AWS_SECRET_ACCESS_KEY" \
  -e SIGN_ARTIFACT_BUCKET="$SIGN_ARTIFACT_BUCKET" -e SIGN_ARTIFACT_AWS_ACCESS_KEY_ID="$SIGN_ARTIFACT_AWS_ACCESS_KEY_ID" -e SIGN_ARTIFACT_AWS_SECRET_ACCESS_KEY="$SIGN_ARTIFACT_AWS_SECRET_ACCESS_KEY" \
  ${DOCUMENTS_A3_DELETE_AUTHORIZED:+-e DOCUMENTS_A3_DELETE_AUTHORIZED="$DOCUMENTS_A3_DELETE_AUTHORIZED"} \
  node:22-bookworm npm run -s documents:a3-cutover -- "$@"; }
a3 --inventory --out /out/inventory.json      # read-only
a3 --dry-run   --out /out/dry-run.json        # the whole row copy, then ROLLBACK; prints the object plan
a3 --copy      --out /out/copy.json           # exit 1 = some item failed; re-running is safe
a3 --verify    --record /out/verify-record.json --out /out/verify.json
```
**GATES:**
- `--inventory`: `conflicts` = `[]` and `erased_talent_refs` = 0 (else **STOP**: the copy refuses;
  report to the Lead). Record the per-class table counts, `sign_envelope_documents`
  (`core_ref_by_origin`, `legacy_owned`, `by_action`), `routes_missing`,
  `source_artifact_conversions_pending`, `destination` objects/bytes and
  `capacity_refs_on_legacy_keys` (reported only: those storage-allocation rows keep their old
  `sign:object:esign/source/…` ref). Any `UNRESOLVED_*` action, or
  `source_artifact_conversions_unresolved` > 0: **STOP** and report (the copy cannot convert those rows).
  A4: record `sign_group_archive` (`rows` per table, `rows_total`, `already_archived`, `to_write`,
  `legacy_render_objects`, `legacy_render_bytes`, and A4-3a's `legacy_render_objects_enveloped` and
  `legacy_render_purged_no_copy`); on a first run `already_archived` = 0.
- `--dry-run`: `rolled_back: true`, `failures` only the `UNRESOLVED_*` items already accepted, and the
  inserted counts equal the inventory's ATS counts. A4: `archive_rows_inserted` per table equals the
  inventory's `sign_group_archive.rows`, and the `object_plan` lists `legacy_render_objects` items of
  kind `sign_legacy_render`.
- `--copy`: exit 0 and `failures` = `[]`. On exit 1, read `failures` (`sha_mismatch` / `source_missing`
  rows are NOT converted), fix nothing by hand: report, then re-run `--copy` after the ruling.
  A4: `archive_rows_inserted` + `archive_rows_already_present` per table = `sign_group_archive.rows`;
  `legacy_renders` shows only `copied` / `skipped_same_sha` (a `sign_legacy_render` failure is
  reported like any other).
- `--verify`: exit 0, `passed: true`. Every check is listed: `rows:<table>` (count + ordered md5 of
  every column, `documents` vs `ats_documents`), `document_type_keys`, `sign_core_ref_rows` = 0,
  `sign_legacy_keys` = 0, `sign_owned_tenants_keys` = 0, `sign_objects_sha256` (every Sign source
  downloaded and hashed; a purged envelope's bytes are expected absent and counted
  `purged_absent`), `template_assets_sha256`, `source_artifact_conversions_pending` = 0,
  `routes_missing` = 0, A4's `sign_group_archived` (every Sign-group row has its archive row with
  the same md5; per-table detail) and `sign_legacy_render_objects` (every Sign-group file's
  Sign copy present with the source's sha256; detail `checked`, `enveloped`, `purged_no_copy`, `bad`), and last `validate_owned_only_constraint`: the job runs
  `ALTER TABLE "sign"."EnvelopeDocument" VALIDATE CONSTRAINT "EnvelopeDocument_owned_only_check"`
  itself once every other check passed (the in-Postgres proof that no CORE_REF row is left; if it
  must be re-run by hand, that is the exact statement, as the owner). Keep `verify-record.json`
  (0600): its `run_id` is what the delete authorization names. The record is `version` 3 and carries
  `archive_digest` (A4); `verify.json` prints it.

### A3-6. ATS ↔ Sign credentials (new sign-service image, database migrated)
```
set -a && . ./.env && set +a
docker compose -p aramo-singlebox -f docker-compose.prod.yml run --rm --no-deps sign-service \
  node dist/apps/sign-service/src/app/integrations/sign-integration.command.js first-party-credential aramo-ats   # only if SIGN_ATS_CLIENT_ID/SECRET are not set yet
docker compose -p aramo-singlebox -f docker-compose.prod.yml run --rm --no-deps sign-service \
  node dist/apps/sign-service/src/app/integrations/sign-integration.command.js first-party-webhook aramo-ats \
  http://ats-service:3000/v1/integrations/sign/webhooks \
  sign.envelope.executed.v1,sign.envelope.declined.v1,sign.envelope.voided.v1,sign.envelope.expired.v1,sign.envelope.purge.v1
```
Each secret is printed once: put them straight into `.env` as `SIGN_ATS_CLIENT_ID` /
`SIGN_ATS_CLIENT_SECRET` and `SIGN_EVENTS_SUBSCRIPTION_SECRET` (encrypted `.env` snapshot first).
The new subscription is public-v1 to the A3-4 receiver. Read-only check of the older aramo-ats
subscriptions (`SELECT id, target_url, payload_version, status FROM sign."SignWebhookSubscription"
WHERE application_id = (SELECT id FROM sign."SignApplication" WHERE key = 'aramo-ats')`); an ACTIVE
one that still targets the retired `…/v1/integrations/sign/events` receiver is set
`status = 'DISABLED', disabled_reason = 'ADMIN'` (PO decision, recorded in the window report).
**GATE:** `grep -c '^SIGN_ATS_CLIENT_ID=.\|^SIGN_ATS_CLIENT_SECRET=.\|^SIGN_EVENTS_SUBSCRIPTION_SECRET=.' .env` → 3.

### A3-7. Start the new services (in this order)
```
set -a && . ./.env && set +a
C="docker compose -p aramo-singlebox -f docker-compose.prod.yml"
$C up -d --no-deps --no-build --force-recreate org-service          # FIRST: the A3-9 / A1 org routes
# wait for healthy, then:
$C up -d --no-deps --no-build --force-recreate documents-service
$C up -d --no-deps --no-build --force-recreate sign-service
$C up -d --no-deps --no-build --force-recreate ats-service talent-intake-worker
$C up -d --no-deps --no-build --force-recreate platform-admin
$C up -d --no-deps --no-build --force-recreate nginx && docker exec aramo-prod-nginx nginx -s reload
```
org-service goes first: documents-service, ats-service and sign-service call its new routes (user
display names, tenant status, audit events, branding) and fail closed until it serves them.
sign-service goes before nginx (the nginx ⊥ sign-service coupling). Then STEP 7 and STEP 8 for all
seven containers.

### A3-8. Smoke (the change proven)
- a Sign sender opens an **old** envelope's document (a converted CORE_REF one and a legacy OWNED
  one): it is served from the Sign bucket;
- a Sign sender sends a new upload, and uses a template (A2: Sign fills it);
- an ATS RTR is sent through Aramo Sign (public API) and its executed copy comes back (webhook →
  `ats_documents`), including for an envelope sent before the window;
- Templates: an Org Home owner previews a template with a logo (documents bucket);
- platform-admin privacy inspector shows a person's document legal holds (A3-5 ATS privacy API).
- A4 archive (read-only, as the owner): `SELECT legacy_table, count(*) FROM sign."LegacyRenderRecord"
  GROUP BY 1` equals the inventory's `sign_group_archive.rows` per table, and
  `SELECT count(*) FROM sign."LegacyRenderRecord" WHERE sign_object_key IS NOT NULL` equals its
  `legacy_render_objects` (A4-3a: the enveloped documents' files included). No UI or API reads the archive (A4 D-3).

**Rollback decision point** (end of A3-8). Outage ends here.

### A3-9. Delete (later; its own PO authorization naming the verify record's `run_id`)
1. From the Mac: `terraform apply -var a3_cutover_ats_delete_enabled=true` in
   `infrastructure-lightsail/` (lets the ATS principal write delete markers under `documents/*` and
   `esign/source/*` of the ATS bucket; `DeleteObjectVersion` stays denied, so every delete is
   recoverable from the bucket's versions).
2. On the box: `DOCUMENTS_A3_DELETE_AUTHORIZED=<run_id> a3 --delete --record /out/verify-record.json --out /out/delete.json`.
   It refuses (nothing changed) without a passed, untampered record, when the live `documents`
   rows or the Sign state differ from the verified ones (`STALE_INVENTORY`: run `--verify` again), or
   without the authorization. A4: it also refuses a verify record that is not `version` 3
   (`RECORD_VERSION`: run `--verify` again), one whose `sign_group_archived` or
   `sign_legacy_render_objects` check did not pass (`SIGN_GROUP_NOT_ARCHIVED`), and, re-checked under
   the lock, any Sign-group row without its identical archive row (`SIGN_GROUP_NOT_ARCHIVED`) or an
   archive that changed since the verify, e.g. by a Sign erasure or purge (`STALE_ARCHIVE`: run
   `--verify` again). In one transaction it locks the 10 tables and `sign."LegacyRenderRecord"`, re-checks, deletes every row
   of `Document`, `DocumentRevision`, `DocumentArtifact`, `DocumentEvent`, `DocumentAssociation`,
   `DocumentRequirement`, `DocumentPacket`, `DocumentPacketItem`, `IdempotencyKey` and `OutboxEvent`
   in `documents` and asserts they are empty. `DocumentEvent`'s append-only rule admits deletes only
   under the S2 erasure authorization, so the transaction disables `document_event_append_only` for
   itself only, re-enables it and asserts it is enabled before COMMIT (the SX-0 precedent). Then it
   deletes the moved objects from the ATS bucket: the template assets it copied, the legacy
   `esign/source/` sources whose Sign copy is present with the verified hash, and (A4 / A4-3a, reason
   `SIGN_LEGACY_RENDER`) every Sign-group file only after its Sign copy's sha256 is verified
   (downloaded and hashed when the object carries none); a file of an envelope Sign's retention had
   already purged (reason `SIGN_PURGED`) has no copy by design and is deleted as A3 did.
   **ATS-class artifacts stay in the ATS bucket under the same key** (A3-1). An interrupted run is
   re-run with the same command: it resumes the object half only.
3. From the Mac: `terraform apply` with `a3_cutover_ats_delete_enabled=false` (the default).
**GATE:** exit 0, `skipped` = `[]`; `SELECT count(*)` of each of the 10 tables in `documents` = 0;
`document_event_append_only` has `tgenabled = 'O'`.

### Rollback
- **(a) Before A3-7 (no new service started):** stop here, restore the STEP-2 snapshot (A3-2) into the
  database per `RUNBOOK-backups.md` §8, restore the `.env` snapshot, `git checkout` the previous SHA
  and start the previous images (`rollback-pre-…` tags). Objects the copy wrote into the Sign and
  documents buckets are unused by the old images and can stay.
- **(b) After A3-7, before A3-9:** the `documents` rows and ATS-bucket objects are untouched, but the
  old images do NOT run on the migrated database as it is (owned-only check, A3-5 roles). Restore the
  STEP-2 snapshot as in (a). ATS document writes and Sign sends made by the new services since A3-7
  are lost by that restore: decide at the A3-8 decision point, before users write.
- **(c) After A3-9:** restore the snapshot (as in (a)); the deleted objects come back by removing
  their delete markers (the buckets are versioned).

### Evidence (to `Aramo/documents`, never `Aramo/locked`)
`inventory.json`, `dry-run.json`, `copy.json`, `verify.json`, `verify-record.json` (and its
`record_sha256`), `delete.json`, the backup `run_id`, the PO authorizations, the smoke results.

## ONE-TIME: Org Phase 3 Amendment A2 release (Aramo-Org-Microsoft-SharePoint-Phase-3-Amendment-A2-Close-Out-v1_0-LOCKED)

Replaces the single shared organization service key with one key per caller (scheme
`aramo-org-s2s-v2`), moves Sign's Microsoft 365 connection read onto org-service's signed route
`GET /internal/org/microsoft/connection`, revokes Sign's database access to `org_integration`, and
(A2-4 v1.1) gives org-service its own AWS principal in place of the box-wide key. Separate PO
authorization.

1. Before STEP 2 (never print values): add four NEW keys to `.env`, each generated separately with
   `openssl rand -base64 32` (32 random bytes; never one value for two keys): `ORG_S2S_KEY_SIGN`, `ORG_S2S_KEY_ATS`,
   `ORG_S2S_KEY_DOCUMENTS`, `ORG_TO_ATS_S2S_KEY`.
   Check by key name only:
   `grep -c '^ORG_S2S_KEY_SIGN=.\|^ORG_S2S_KEY_ATS=.\|^ORG_S2S_KEY_DOCUMENTS=.\|^ORG_TO_ATS_S2S_KEY=.' .env` → 4.
   org-service, sign-service, ats-service and documents-service refuse to start without their keys.
2. org-service's own AWS principal (A2-4 v1.1). From the Mac (never from the box): set
   `org_cognito_tenant_user_pool_id` (the box's `AUTH_COGNITO_TENANT_USER_POOL_ID`) and
   `org_ses_from_address` (the box's `SES_FROM_ADDRESS`) in `infrastructure-lightsail/terraform.tfvars`, then `terraform plan` → exactly 2 additions
   (`aws_iam_user.org`, `aws_iam_user_policy.org`), 0 changes, 0 destroys → `terraform apply`.
   The user (`org_iam_user_name`, default `aramo-org-prod`) may read only `aramo/<env>/org/*`,
   disable / enable users in the tenant pool, and send mail only as `org_ses_from_address` on `aramo.ai`. Create its key
   out-of-band (`aws iam create-access-key --user-name aramo-org-prod`) and add
   `ORG_AWS_ACCESS_KEY_ID` / `ORG_AWS_SECRET_ACCESS_KEY` to `.env`; compose refuses to start
   org-service without them and never passes it the box-wide key. Check by key name only:
   `grep -c '^ORG_AWS_ACCESS_KEY_ID=.\|^ORG_AWS_SECRET_ACCESS_KEY=.' .env` → 2.
3. `migrate-prod.sh` re-runs `deploy/db-roles/aramo-domain-roles.sql`: it revokes `aramo_sign_rw`'s
   `org_integration` usage and table privileges; its postcondition fails loudly if any remain.
4. Order: all four services switch scheme together (a v1 request is refused 401). Recreate
   `org-service` first, then `ats-service`, `documents-service` and `sign-service` in one window.
5. Verify: an RTR request still renders the organization name; Org Home → Settings can still
   assign the auditor-with-financials role; a Sign organization with SharePoint connected still
   lists its sites; an Org Home owner can disable and re-enable a user and invite one (the
   invitation mail arrives). Then remove `ORG_S2S_SIGNING_SECRET` from `.env` (nothing reads it).
6. Rollback: restore the previous images of the four services and `ORG_S2S_SIGNING_SECRET` together
   (the previous images speak v1 only); the role revoke is re-granted only by the previous SHA's
   role script. The previous compose passes org-service the box-wide key again; the org IAM user can
   stay (unused).

## ONE-TIME: D-7(b) — identity behind org contracts (Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED, S1)

Every service other than org-service now resolves a principal's effective scopes through org-service's
signed route `POST /internal/org/authorization/effective` (`aramo-org-s2s-v2`) instead of reading the
identity schema itself. Two NEW callers sign that route: auth-service and platform-admin. Separate PO
authorization.

1. Before STEP 2 (never print values): add two NEW keys to `.env`, each generated separately with
   `openssl rand -base64 32` (32 random bytes; never one value for two keys, never a value already used
   by another key): `ORG_S2S_KEY_AUTH` (auth-service → org-service) and `ORG_S2S_KEY_PLATFORM`
   (platform-admin → org-service). Compose passes each to its caller AND to org-service (org-service
   now holds all six organization keys). Check by key name only:
   `grep -c '^ORG_S2S_KEY_AUTH=.\|^ORG_S2S_KEY_PLATFORM=.' .env` → 2.
   org-service, auth-service and platform-admin refuse to start without their keys.
2. `ORG_SERVICE_URL` defaults to `http://org-service:3005` for auth-service and platform-admin; set it
   only if the box differs.
3. Order: recreate `org-service` FIRST (it must serve the new route and hold both new keys), then
   `auth-service`, `platform-admin`, `ats-service`, `documents-service` and `sign-service`. A caller
   recreated before org-service answers every authenticated request 401 (`authz_unresolvable`, fail
   closed) until org-service is up.
4. Verify: sign in to ats-web, Org Home, the platform console and Sign web; each loads its home page.
   A revoked role still takes effect on the next request. org-service logs no
   `refused organization service request POST /internal/org/authorization/effective` line; the callers
   log no `authorization unresolvable` warning.
5. Rollback: restore the previous images of the six services together (the previous images resolve
   in-process). The two keys can stay in `.env` (unused by the previous images).

## ONE-TIME: D-7(b) S3b — sign-in links behind auth-service, privacy records behind org-service (same directive, S3b part 1)

auth-service gains its own inbound service-to-service scheme `aramo-auth-s2s-v1` (routes under
`/internal/auth/sign-in-links/`): org-service removes a retired account's sign-in links through it
(PO ruling H1) and sign-service reads a user's recorded sign-in providers through it. The privacy-request
records (D-8) become org-service commands under `/internal/org/privacy-requests/`; sign-service and
platform-admin no longer read or write them. Separate PO authorization.

1. Before STEP 2 (never print values): add two NEW keys to `.env`, each generated separately with
   `openssl rand -base64 32` (never one value for two keys, never a value already used by another key):
   `AUTH_S2S_KEY_ORG` (org-service → auth-service) and `AUTH_S2S_KEY_SIGN` (sign-service → auth-service).
   Compose passes each to its caller AND to auth-service. Check by key name only:
   `grep -c '^AUTH_S2S_KEY_ORG=.\|^AUTH_S2S_KEY_SIGN=.' .env` → 2.
   auth-service, org-service and sign-service refuse to start without their keys.
2. `PRIVACY_REQUEST_EMAIL_KEY` MOVES to org-service: keep the EXISTING value in `.env` (never generate
   a new one — the stored requests' contact emails are keyed with it). Compose now passes it to
   org-service only; sign-service and platform-admin no longer receive it. Check by name only:
   `grep -c '^PRIVACY_REQUEST_EMAIL_KEY=.' .env` → 1.
3. `AUTH_SERVICE_URL` defaults to `http://auth-service:3001` for org-service and sign-service; set it
   only if the box differs.
4. Order: recreate `auth-service` FIRST (it must serve the new routes and hold both new keys), then
   `org-service` (the privacy routes), then `sign-service` and `platform-admin`. A Sign privacy request or
   a console queue read made before org-service is up answers 503 (fail closed); nothing is lost (the
   execution worker retries with back-off).
5. Verify: Sign web Settings shows "Signed in with …" for a federated user; the Sign delete-account page
   and the console privacy queue load; org-service logs no
   `refused organization service request POST /internal/org/privacy-requests/` line and auth-service no
   refused `aramo-auth-s2s-v1` request.
6. Rollback: restore the previous images of the four services together (the previous images read the
   identity schema in-process). Restore `PRIVACY_REQUEST_EMAIL_KEY` to sign-service and platform-admin
   by restoring the previous compose file with them. The two new keys can stay in `.env`.

## ONE-TIME: D-7(b) S3b — the operator console writes through org-service (R-4, D-7 (a), PO ruling H2)

The platform console (platform-admin) no longer writes the identity schema: tenant provisioning, the
provisioning compensation, the lifecycle actions, the console address, the owner-invite record, user
creation for an invitation, the same-tenant role reconcile, the cross-tenant refusal record and the four
domain-claim actions are org-service commands (`POST /internal/org/tenants/*`, `users/create`,
`invitations/reject-cross-tenant`, `domain-claims/*`, `roles/replace` with the `platform` policy), signed
`aramo-org-s2s-v2` with the EXISTING key `ORG_S2S_KEY_PLATFORM` (no new key). The governed CCP role change
(ROLE_GRANT / ROLE_REVOKE) was applied by org-service in ONE transaction (`commercial/role-change/apply`,
retired by COMMERCE-OWNER-1 S4d: commerce-service commits the change request, then calls org `roles/replace`
in its governed platform mode, idempotent on the change request id, with a retry worker); the CCP bootstrap CLI calls
`POST /internal/org/commercial/platform-owner-bootstrap` and no longer touches the database. Separate PO
authorization.

1. Keys: none new. Check by key name only: `grep -c '^ORG_S2S_KEY_PLATFORM=.' .env` → 1.
2. The domain-claim expiry sweep moved to org-service: `DOMAIN_CLAIM_SWEEP_ENABLED` /
   `DOMAIN_CLAIM_SWEEP_INTERVAL_MS` are now passed to org-service (compose), not platform-admin. Values in
   `.env` are unchanged.
3. Order: recreate `org-service` FIRST (it must serve the new routes), then `platform-admin`. A
   platform-admin recreated before org-service answers every console write 503 `ORG_SERVICE_UNAVAILABLE`
   (fail closed; nothing half-written) until org-service is up; reads are unaffected.
4. Verify: in the console, resend an owner invitation and suspend + reactivate a test tenant; both
   succeed and the tenant audit shows the events. org-service logs no
   `refused organization service request POST /internal/org/` line for caller platform; platform-admin logs
   no `organization ... failed` warning.
5. Rollback: restore the previous images of org-service and platform-admin together (the previous
   platform-admin writes in-process; move the two sweep variables back to platform-admin in compose).

## ONE-TIME: D-7(b) D-5 — the Sign signup moves to org-service (same directive, decision D-5 (a))

The public Sign signup (Business `/v1/signup/sign/*` and Personal `/v1/signup/sign/personal/*`) and the
two Personal sweeps (unbound lapse, signup-attempt cleanup) move from platform-admin to org-service, the
owner of the signup tables and of the tenants and users signup creates. The public URLs do not change:
nginx's `location /v1/signup/sign/` now proxies to `aramo_org` (org-service:3005) instead of
`aramo_platform_admin`. The signup store asks auth-service whether an owner holds a sign-in link through
the EXISTING signed facts route (`aramo-auth-s2s-v1`, caller org, EXISTING key `AUTH_S2S_KEY_ORG`). The
approved legal texts (`/app/doc/legal`) are now in the org-service image. Separate PO authorization.

1. Keys: none new. Check by key name only (never print values):
   `grep -c '^AUTH_S2S_KEY_ORG=.' .env` → 1. (The signup-SMS secret this step once listed is retired by
   SIGNUP-SMS-ORG-1: see its section below.)
2. Environment (values in `.env` unchanged; compose now passes them to org-service instead of
   platform-admin): `SIGN_PUBLIC_SIGNUP_ENABLED`, `SIGN_ADDRESS_PROVIDER`, `SIGN_ADDRESS_PROVIDER_KEY`,
   `SIGN_PERSONAL_SIGNUP_MODE`, `SIGN_PERSONAL_ALLOWED_COUNTRIES`, `SIGN_PERSONAL_RISK_CONFIG`,
   `SIGN_GEOIP_DB_PATH`, `SIGN_GEOIP_ASN_DB_PATH`, `SIGN_SIGNUP_PHONE_VERIFY`, `SIGN_SERVICE_URL`,
   `SIGN_TURNSTILE_SECRET`, `SIGN_PLAY_INTEGRITY_PACKAGE`,
   `SIGN_PLAY_INTEGRITY_CERT_SHA256`, `SIGN_PLAY_INTEGRITY_CREDENTIALS_B64`,
   `SIGN_PLAY_INTEGRITY_MAX_AGE_SECONDS`, `SIGN_APP_ATTEST_APP_ID`, `SIGN_APP_ATTEST_ALLOW_DEVELOP`,
   `SIGN_PERSONAL_LAPSE_SWEEP_ENABLED`, `SIGN_PERSONAL_LAPSE_SWEEP_INTERVAL_MS`,
   `SIGN_PERSONAL_SIGNUP_PURGE_ENABLED`, `SIGN_PERSONAL_SIGNUP_PURGE_INTERVAL_MS`. Passed to BOTH
   (the operator's Personal console still reads them): `SIGN_PERSONAL_PILOT_CAP`, `SIGN_SMS_PROVIDER`.
   The read-only GeoLite2 volume `/opt/aramo/geoip:/geoip:ro` moves from platform-admin to org-service.
   The signup mail goes out through org-service's own AWS principal (`ORG_AWS_*`, SES from
   `SES_FROM_ADDRESS`, already granted); no IAM change.
3. Order: rebuild and recreate `org-service` FIRST (it must serve `/v1/signup/sign/*`, hold the env above
   and mount `/geoip`), check it is healthy, THEN rebuild and recreate `nginx` (the new upstream). Recreate
   `platform-admin` in the same window (it no longer serves signup and no longer runs the two sweeps). Until
   nginx is recreated the old nginx still sends signup to the old platform-admin, which keeps working; do
   not recreate platform-admin before nginx points at org-service, or signup answers 404 in between.
4. Verify: `docker compose exec org-service ls /geoip` lists the two `.mmdb` files;
   `curl -s -o /dev/null -w '%{http_code}' https://sign.aramo.ai/v1/signup/sign/personal/terms` answers the
   same code as before the window (404 while `SIGN_PERSONAL_SIGNUP_MODE=off`, 200 when on); the
   org-service log shows one `personal_signup_attempt_purge` line per hour (unless switched off) and the
   platform-admin log shows none; auth-service logs no refused `aramo-auth-s2s-v1` request from caller org.
5. Rollback: restore the previous images of org-service, platform-admin and nginx together (the previous
   nginx proxies `/v1/signup/sign/` to platform-admin and the previous platform-admin serves it), and the
   previous compose file (the env and the `/geoip` volume back on platform-admin). Restore nginx LAST so
   no request reaches a platform-admin without the signup routes. Nothing in the database changes.

## ONE-TIME: D-7(b) S4b — the Personal risk state moves to Sign (same directive, R-5)

The Personal risk state (`TenantRiskState`: review hold, restriction, closure, phone step) is Sign's. Migration
`20261215120000_d7b_tenant_risk_state_to_sign` (libs/sign) moves it from `identity."TenantRiskState"` to
`sign."TenantRiskState"` in ONE transaction: copy every row (ids and timestamps preserved), verify row count
and an md5 checksum over every column, refuse (roll back, nothing moved) on any difference, then drop the
identity table. Only sign-service touches it afterwards: platform-admin's Personal risk console and
org-service's Personal signup reach it through sign-service's private routes `/internal/sign/personal-risk/*`
(scheme `aramo-sign-s2s-v1`, per-caller keys). The role script revokes it from every group role except
`aramo_sign_rw`. The risk audit events are recorded through org-service's audit-events command (caller
`sign`). Separate PO authorization. (The sign-in link tables' move to `auth_storage` is NOT in this
section; it ships with its own section.)

1. Keys, before STEP 2 (never print values): add two NEW keys to `.env`, each generated separately with
   `openssl rand -base64 32` (never one value for two keys, never a value used by another key):
   `SIGN_S2S_KEY_ORG` (org-service → sign-service) and `SIGN_S2S_KEY_PLATFORM` (platform-admin →
   sign-service). Compose passes each to its caller AND to sign-service. Check by key name only:
   `grep -c '^SIGN_S2S_KEY_ORG=.\|^SIGN_S2S_KEY_PLATFORM=.' .env` → 2. sign-service, org-service and
   platform-admin refuse to start without their keys. `SIGN_SERVICE_URL` defaults to
   `http://sign-service:3003` for org-service and platform-admin; set it only if the box differs.
2. Backup (in addition to the STEP 2 full backup): before migrating, dump the one table as the owner, to
   `/opt/aramo-backups/` (encrypted like the full backup; never print its content):
   `pg_dump --table='identity."TenantRiskState"' --data-only` and `--schema-only` (two files). Record the row
   count by number only: `SELECT count(*) FROM identity."TenantRiskState"`.
3. Order (one window; the previous sign-service, org-service and platform-admin images read
   `identity."TenantRiskState"`, which the migration drops):
   a. stop nothing yet; run `bash deploy/migrate-prod.sh` (it applies the move, then re-runs the role
      script, whose postcondition refuses if `identity."TenantRiskState"` still exists or any role other
      than `aramo_sign_rw` reaches `sign."TenantRiskState"`). A refusal (`copy verification failed` or
      `already holds rows`) rolls the move back: STOP, nothing changed, report.
   b. immediately recreate `sign-service` FIRST (it reads the new table and serves the routes), then
      `org-service`, then `platform-admin`. Between a. and b. a Personal send, a Personal signup and the
      console's Personal queue fail (the old images find no table); nothing is half-written.
4. Verify: `SELECT count(*) FROM sign."TenantRiskState"` equals the count recorded in 2 (number only); the
   console's Personal review queue loads; a Personal send by a clear account succeeds; sign-service logs
   no refused `aramo-sign-s2s-v1` request; org-service and platform-admin log no `SIGN_SERVICE_UNAVAILABLE`
   / `Personal risk ... failed` line; org-service logs no refused audit-events request from caller `sign`.
5. Rollback (the move is one-way in SQL; restore from the dumps in 2): stop sign-service, org-service and
   platform-admin; as the owner restore the schema-only dump then the data-only dump of
   `identity."TenantRiskState"`; carry any change made since the window back with
   `INSERT INTO identity."TenantRiskState" SELECT * FROM sign."TenantRiskState" ON CONFLICT (tenant_id) DO
   UPDATE SET ...` (every column); `DROP TABLE sign."TenantRiskState"`; delete the migration's row from
   `public._local_migrations`; restore the previous images of the three services and the previous role script, then
   re-run it. The two new keys can stay in `.env`.

## ONE-TIME: D-7(b) S4b part 2 — the sign-in link tables move to auth_storage (same directive, §2 / R-5)

The sign-in link tables are auth-service's: `ExternalIdentity` (a federated subject → its Aramo user),
`ExternalIdentityIdp` (the providers a user signed in with) and `PendingIdentityLink` (a proven link waiting
for its attach). Migration `20261215140000_d7b_sign_in_links_to_auth_storage` (libs/auth-storage) moves them
from `identity` to `auth_storage` in ONE transaction: create the three tables, copy every row (ids and
timestamps preserved), verify each table by row count and an md5 checksum over every column, refuse (roll back,
nothing moved) on any difference or when an `auth_storage` table already holds rows while its `identity`
source still exists, then drop the sources. The user references stay plain uuids (no foreign key leaves
`auth_storage`). Afterwards only auth-service touches them: org-service asks auth-service through
`/internal/auth/sign-in-links/email-matches` and `/link` (caller `org`), sign-service through
`/internal/auth/sign-in-links/email-proof` (caller `sign`), and auth-service asks org-service for the account
facts through `/internal/org/sign-in/link-attach-policy` (caller `auth`). Sign's verified-email lookup goes
through org-service's `/internal/org/users/verified-by-email` (caller `sign`, PO ruling 2026-12-15). The role
script grants the three tables to `aramo_auth_rw` ONLY (never `aramo_sign_rw`) and its `$verify$`
postcondition refuses if any `identity` source still exists or any other role reaches them. Separate PO
authorization.

1. Keys: NONE new. The routes use the existing `AUTH_S2S_KEY_ORG`, `AUTH_S2S_KEY_SIGN`, `ORG_S2S_KEY_AUTH`
   and `ORG_S2S_KEY_SIGN`. Check by key name only (never print values):
   `grep -c '^AUTH_S2S_KEY_ORG=.\|^AUTH_S2S_KEY_SIGN=.\|^ORG_S2S_KEY_AUTH=.\|^ORG_S2S_KEY_SIGN=.' .env` → 4.
2. Backup (in addition to the STEP 2 full backup): before migrating, dump the three tables as the owner, to
   `/opt/aramo-backups/` (encrypted like the full backup; never print its content):
   `pg_dump --table='identity."ExternalIdentity"' --table='identity."ExternalIdentityIdp"'
   --table='identity."PendingIdentityLink"' --data-only` and `--schema-only` (two files). Record the three row
   counts by number only: `SELECT count(*) FROM identity."ExternalIdentity"` (and the other two).
3. Order (one window; the previous auth-service, org-service and sign-service images read the `identity`
   tables, which the migration drops):
   a. stop nothing yet; run `bash deploy/migrate-prod.sh` (it applies the move, then re-runs the role script
      with its `$auth_sign_in_links$` block and `$verify$` postcondition). A refusal (`already holds sign-in
      link rows` or `copy verification failed`) rolls the move back: STOP, nothing changed, report.
   b. immediately recreate `auth-service` FIRST (it reads the new tables and serves the routes), then
      `org-service`, then `sign-service`. platform-admin is not affected. Between a. and b. sign-in by a
      federated provider, an account link, an operator-created account and Sign's inbox discovery / reuse
      offers fail or answer "no match" (the old images find no table); nothing is half-written.
4. Verify: the three `SELECT count(*) FROM auth_storage."..."` equal the counts recorded in 2 (numbers only);
   `SELECT to_regclass('identity."ExternalIdentity"')` is NULL; a Google / Microsoft / Apple sign-in of an
   existing user succeeds; a Personal signup completes; auth-service logs no refused `aramo-auth-s2s-v1`
   request; org-service logs no refused `aramo-org-s2s-v2` request from `auth` or `sign` and no
   `AUTH_SERVICE_UNAVAILABLE`; sign-service logs no `ORG_SERVICE_UNAVAILABLE` / `AUTH_SERVICE_UNAVAILABLE`.
5. Rollback (the move is one-way in SQL; restore from the dumps in 2): stop auth-service, org-service and
   sign-service; as the owner restore the schema-only dump then the data-only dump of the three `identity`
   tables; carry any change made since the window back with `INSERT INTO identity."..." SELECT * FROM
   auth_storage."..." ON CONFLICT (id) DO NOTHING` (links first, then provider records, then pending links);
   `DROP TABLE` the three `auth_storage` tables (provider records first); delete the migration's row from
   `public._local_migrations`; restore the previous images of the three services and the previous role
   script, then re-run it.

## ONE-TIME: D-7(b) S6 — identity reachable only by org-service (same directive, R-7 / R-10 step 5)

The `identity` schema is org-service's. This release step removes the database privileges of the services
that no longer read it: `aramo_ats_rw` (ats-service, the talent-intake worker and the CLIs of the api image,
the tenant-reset CLI included), `aramo_sign_rw` (sign-service), `aramo_auth_rw` (auth-service),
`aramo_platform_rw` (platform-admin) and `aramo_documents_rw` (documents-service). PUBLIC holds nothing there on every run. `aramo_org_rw` keeps full
DML. Each revoked service reads organization data only through org-service's contracts: ats-service through
its org reads (the tenant-reset CLI included); platform-admin through the operator-console contract
(`/internal/org/platform/*`, caller platform) — the CCP commercial reads, and the CCP role-change checks
(create-time target check, roster last-owner flag) through `COMMERCIAL_ORG_DIRECTORY` over the operator roster;
the CCP role change and the platform-owner bootstrap themselves run inside org-service (PO ruling H2).

`aramo_sign_rw`'s last identity read is gone (PO ruling 2026-12-15): the Sign archive guard
`legacy_render_record_guard` used to read the identity privacy-request ledger when sign-service erases a Personal
account's never-sent legacy archive rows. Sign migration `20261215150000_sign_legacy_render_guard_lock` replaces
the guard: sign-service now asks org-service (privacy-requests find + subject, caller sign) that the Sign DELETION
request is EXECUTING and the tenant is PERSONAL, then deletes under a Sign advisory lock the guard tests. That
migration runs with the normal migration run of this release (before this step); between it and the new
sign-service image, an old image's account-deletion step is refused by the guard and stays EXECUTING for the
worker's retry (fail closed, nothing deleted).

`migrate-prod.sh` re-runs the role script after every migration run, so the revoke is gated on the database
setting `aramo.identity_owner_only`: until this step sets it, every re-run keeps today's identity grants. The
gate is a one-way release-order switch (PO 2026-12-15), not a restore path. Separate PO authorization. Run it
LAST, after every other D-7(b) step of the release.

1. Preconditions: every D-7(b) step above is done and verified; `auth-service`, `documents-service`,
   `org-service`, `api` (ats-service), `talent-intake-worker`, `sign-service` and `platform-admin` all run the
   images of this release (`docker compose ps` — their image digests are the ones just deployed). The previous
   images read `identity` in-process: running this step before they are replaced breaks sign-in, documents
   requests, ATS requests and the operator console (fail closed).
2. Set the gate, as the owner, in the `aramo` database (persisted for every new session):
   `ALTER DATABASE aramo SET aramo.identity_owner_only = 'on';`
3. Re-run the role script in a NEW session (the setting applies to sessions opened after step 2):
   `bash deploy/migrate-prod.sh` (zero pending migrations; it re-runs `deploy/db-roles/aramo-domain-roles.sql`
   as the owner). Its `$verify$` postcondition fails the run if `aramo_ats_rw`, `aramo_auth_rw`,
   `aramo_platform_rw` or `aramo_documents_rw` still holds USAGE, a table, sequence or default privilege in
   `identity`, or `aramo_sign_rw` does; if ANY other role (a login or group role reached by a direct grant) holds
   one, except superusers, the schema / table owner, and `aramo_org_rw` and its members; if PUBLIC holds anything
   there; or if `aramo_org_rw` lacks full DML. A failure leaves the grants as the plan
   converged them: STOP, report.
4. Verify (booleans only):
   `SELECT has_schema_privilege('aramo_ats_rw','identity','USAGE'), has_schema_privilege('aramo_sign_rw','identity','USAGE'), has_schema_privilege('aramo_auth_rw','identity','USAGE'), has_schema_privilege('aramo_platform_rw','identity','USAGE'), has_schema_privilege('aramo_documents_rw','identity','USAGE'), has_schema_privilege('aramo_org_rw','identity','USAGE');`
   → `f | f | f | f | f | t`. Then a Google / Microsoft / Apple sign-in of an existing user succeeds; a token
   refresh succeeds; Org Home and the Template Studio load; a template save succeeds; an ATS requisition list
   loads; the operator console's tenant list and CCP operator roster load; an Aramo Sign web sign-in and its
   document list load; api, talent-intake-worker, auth-service, documents-service, sign-service and
   platform-admin log no `permission denied for schema identity`.
5. Stop condition (no restore path): the gate stays on. A failure in step 3 or 4 is a defect in the service that
   still reads `identity`: STOP and report it with the log line; do not reset the gate without a new PO ruling.

## ONE-TIME: SIGNUP-SMS-ORG-1 — org-service texts the signup codes itself (Aramo-SIGNUP-SMS-ORG-1-Signup-Verification-Texts-From-Org-Service-Directive-v1_0-LOCKED + A1)

org-service now texts the signup verification code itself, through AWS End User Messaging SMS with its OWN AWS
principal (the Org Phase 3 A2-4 user, `ORG_AWS_*`). sign-service's internal signup-SMS route is removed, and so is
the shared secret that signed it. Both services send from the ONE registered Aramo 10DLC origination identity
(R-3). The verification code text now reads "Your Aramo verification code is …" (A1-2). SMS ships DARK:
`SIGN_SIGNUP_PHONE_VERIFY` stays the switch, and nothing changes in prod while it is off and no SMS is live.
Separate PO authorization.

1. Keys: NONE new. org-service uses its existing AWS user and key pair.
2. Environment: org-service gains `ORG_SMS_AWS_ORIGINATION_IDENTITY`, `ORG_SMS_AWS_REGION` (else `AWS_REGION`) and
   `ORG_SMS_AWS_CONFIGURATION_SET` (optional). Leave them unset until SMS goes live (the 10DLC go-live plan):
   unset with the switch off = signup exactly as before; unset with the switch on = every signup phone check
   answers "try again" (fail closed, no account created). When SMS goes live, set the SAME origination identity
   (and configuration set) as `SIGN_SMS_AWS_ORIGINATION_IDENTITY` / `SIGN_SMS_AWS_CONFIGURATION_SET`.
3. Terraform (from the Mac, never from the box), only when SMS goes live: set `org_sms_origination_identity_arn`
   (and `org_sms_configuration_set_arn` if a configuration set is used) and apply. Expected plan: 0 to add,
   1 to change (`aws_iam_user_policy.org` gains `sms-voice:SendTextMessage` on those ARNs only), 0 to destroy.
   Until then the variables stay empty and the plan shows no change.
4. Order: recreate `org-service` FIRST (it no longer calls sign-service for signup SMS), then `sign-service` (the
   route is gone). With the switch off, the order does not matter.
5. Remove the retired secret from `.env` after both are recreated (the removal step): delete the
   `SIGN_SIGNUP_SMS_SECRET` line. Check by name only: `grep -c '^SIGN_SIGNUP_SMS_SECRET=' .env` → 0.
6. Verify: `docker compose exec org-service printenv SIGN_SIGNUP_PHONE_VERIFY` prints nothing or `0` (dark);
   `https://sign.aramo.ai/v1/signup/sign/personal/terms` answers the same code as before the window; org-service
   logs no `signup SMS` error at start-up while the switch is off. After SMS goes live (a separate authorization),
   one signup to a US test number receives "Your Aramo verification code is …".
7. Rollback: restore the previous images of org-service and sign-service together and the previous compose file,
   and put the line removed in step 5 back from the encrypted `.env` snapshot (the previous images sign and
   verify the retired route with it). The IAM statement, if applied, can stay (unused).

## ONE-TIME: COMMERCE-OWNER-1 S1 — the commerce-service container (Aramo-COMMERCE-OWNER-1-Plan-Access-And-Subscriptions-One-Owning-Service-Directive-v1_0-LOCKED)

The first release containing COMMERCE-OWNER-1 adds the `commerce-service` container (:3007, `aramo-prod-commerce`):
the future only owner of the `entitlement`, `subscription` and `metering` schemas. S1 is the skeleton: it serves no
route yet, and every other service keeps reading these schemas exactly as before (the revokes are S6, behind their
own owner-only gate). nginx gains the `aramo_commerce` upstream with no location (the billing routes and webhooks
move there in S4). Separate PO authorization (deploy, keys and the login are all outside the directive's scope).

1. Keys — six NEW keys, each generated SEPARATELY (`openssl rand -base64 32`; never print values; never reuse one
   value for two keys): `COMMERCE_S2S_KEY_ATS`, `COMMERCE_S2S_KEY_SIGN`, `COMMERCE_S2S_KEY_ORG`,
   `COMMERCE_S2S_KEY_DOCUMENTS`, `COMMERCE_S2S_KEY_PLATFORM` (commerce-service holds all five; each caller gets
   its own in the slice where it starts calling commerce), and `ORG_S2S_KEY_COMMERCE` (org-service and
   commerce-service, same value). Check by name only:
   `grep -c '^COMMERCE_S2S_KEY_\(ATS\|SIGN\|ORG\|DOCUMENTS\|PLATFORM\)=.\|^ORG_S2S_KEY_COMMERCE=.' .env` → 6.
2. Login — BEFORE any `docker compose` command on the new compose file (compose refuses to parse the file while
   `COMMERCE_DB_USER` / `COMMERCE_DB_PASSWORD` are unset, for EVERY service):
   - run `deploy/db-roles/aramo-domain-roles.sql` (adds the `aramo_commerce_rw` group role: full DML on
     `entitlement`, `subscription` and `metering` only; its postcondition fails loudly otherwise) —
     `migrate-prod.sh` re-runs it after migrations;
   - create the login role named by `COMMERCE_DB_USER` with a URL-safe password and `GRANT aramo_commerce_rw` to it;
   - add `COMMERCE_DB_USER` and `COMMERCE_DB_PASSWORD` to `.env`.
     Check by name only: `grep -c '^COMMERCE_DB_USER=.\|^COMMERCE_DB_PASSWORD=.' .env` → 2.
3. Images: `build-images.sh <sha> commerce-service org-service nginx` (STEP 5; with the rest of the release).
4. Order: recreate `org-service` FIRST (it now refuses to start without `ORG_S2S_KEY_COMMERCE`), then start
   `commerce-service`, then recreate `nginx` (its `depends_on` names commerce-service).
5. Verify: `aramo-prod-commerce` is `healthy` with 0 restarts and logs
   `aramo commerce-service starting — release revision <sha>`; org-service healthy; nginx `-t` clean; every
   existing smoke unchanged (no route moved). The health probe's container list includes `aramo-prod-commerce`.
6. Rollback: stop `aramo-prod-commerce`, restore the previous org-service and nginx images and the previous
   compose file. The new `.env` lines and the login can stay (unused); the group role is harmless until S6.

### COMMERCE-OWNER-1 S2 — plan access moves to commerce-service (same release as S1)

From S2 every other service reads plan access ONLY through commerce-service (`/internal/commerce/`, 1 s, fail
closed): ats-service, talent-intake-worker, sign-service, org-service, documents-service and platform-admin. The
signup / provisioning grants (org-service, platform-admin) are commerce calls too, and org-service's
`/internal/org/tenants/capabilities` route is retired (sign-service's API / MCP token plan check now reads commerce).

1. Keys — each caller now REFUSES TO START without its own key (same value as commerce-service's):
   ats-service and talent-intake-worker `COMMERCE_S2S_KEY_ATS`, sign-service `COMMERCE_S2S_KEY_SIGN`, org-service
   `COMMERCE_S2S_KEY_ORG`, documents-service `COMMERCE_S2S_KEY_DOCUMENTS`, platform-admin
   `COMMERCE_S2S_KEY_PLATFORM` (all five are already in `.env` from S1 step 1; compose passes them through).
   `COMMERCE_SERVICE_URL` defaults to `http://commerce-service:3007`.
2. Order — `commerce-service` must be up and `healthy` BEFORE any caller is recreated on the new image: while it
   is down every plan-gated request is refused (503 `COMMERCE_SERVICE_UNAVAILABLE`) and every signup / provisioning
   grant fails (the tenant is soft-disabled, as today on a grant failure). Then recreate org-service, sign-service,
   ats-service, talent-intake-worker, documents-service and platform-admin. org-service and sign-service ship
   together (the retired org route has no other caller).
3. Verify: each caller healthy with 0 restarts; no `plan access unresolvable (fail closed)` lines in
   any caller's log after a signed-in Sign request, an ATS request and a Sign API token call; commerce-service logs
   no `refused commerce service request` line (a 403 there is a caller-list defect, a 401 a key mismatch).
4. Rollback: as S1 step 6, plus the previous images of every caller listed in step 2 (they read the schemas
   in-process again).

### COMMERCE-OWNER-1 S3 — subscription reads and commands move to commerce-service (same release as S1)

From S3 sign-service, ats-service, org-service and platform-admin reach the subscription state ONLY through
commerce-service (same signing, 1 s, fail closed): the account view behind the Sign plan gates, the template plan,
the Personal free subscription, allowance status / reserve / consume / release and the stale-reservation sweep
(R-9: reserved outside the caller's transaction, then consumed or released after it; idempotent on the send key),
storage capacity, the org seat limit (R-10, read before the tenant-row lock), billing regions, legal acceptance
(D-4) and the in-service legal change notices.

1. Keys and order — no new key; the S2 keys and the S2 order cover it (commerce-service healthy first).
2. While commerce-service is down: a Sign send, upload or plan-gated action is refused (503
   `COMMERCE_SERVICE_UNAVAILABLE`), a signup that records terms acceptance fails, and the ATS signature
   availability falls back as for an unreadable allowance. Nothing is half-written: a reserve that never reached
   commerce holds nothing, and a reserve whose consume / release did not reach it is resolved by the sweep.
3. Verify: as S2 step 3, plus no `commerce call refused (fail closed)` line in sign-service, ats-service,
   org-service or platform-admin after a Sign send, an upload, a Business signup and the operator's Sign account view.
4. Rollback: as S2 step 4.

### COMMERCE-OWNER-1 S4 — billing, webhooks, store flows, the 8 workers and the CCP console move to commerce-service (same release as S1)

From S4 commerce-service serves `/v1/sign/billing/*` (Sign self-service billing, Stripe checkout / portal, the
Stripe, Razorpay, App Store and Google Play webhooks, the store intent / verify / restore flows) and runs the
commercial workers. The public paths are unchanged (nginx `location /v1/sign/billing/` → `aramo_commerce`), so no
provider webhook URL is re-registered. sign-service's billing handler and workers are REMOVED from its image (not
left dark): once sign-service runs the new image it answers nothing under `/v1/sign/billing/`. platform-admin keeps
its operator routes, JWT, roles and scopes; its 19 CCP controllers call commerce-service
(`/internal/commerce/ccp/<family>`, signed with `COMMERCE_S2S_KEY_PLATFORM`, 30 s, fail closed). The governed CCP
role change (ROLE_GRANT / ROLE_REVOKE) is committed by commerce and then applied by org-service `roles/replace`
(idempotent on the change request id); a change org-service could not confirm stays `role_sync` PENDING and the
role-sync worker completes it.

1. Keys: none new (`ORG_S2S_KEY_COMMERCE` and `COMMERCE_S2S_KEY_PLATFORM` are in `.env` from S1).
2. Environment — compose now passes the billing provider settings and the worker switches to commerce-service
   instead of sign-service / platform-admin. The NAMES and VALUES in `.env` are unchanged; nothing is copied or
   regenerated. Moved: `STRIPE_*`, `RAZORPAY_*`, `SIGN_APPLE_IAP_*`, `SIGN_APPLE_ENVIRONMENT`,
   `SIGN_GOOGLE_PLAY_*`, `SIGN_STRIPE_LIVE_BILLING_ENABLED`, `SIGN_RAZORPAY_BILLING_ENABLED`,
   `SIGN_STORE_BILLING_ENABLED`, `SIGN_PERSONAL_PAID_CHECKOUT_ENABLED`, `CCP_REFUND_EXECUTION_ENABLED`,
   `BILLING_PAST_DUE_GRACE_DAYS`, `SIGN_BILLING_RECONCILE_*`, `SIGN_BILLING_COMMANDS_*`, `SIGN_RENEWAL_NOTICE*`,
   `CCP_ALERTS_*` / `CCP_ALERT_*`, `CCP_USAGE_ROLLUP_*`, `CCP_BILLING_SYNC_*`, `CCP_ASC_*`. New (optional):
   `CCP_ROLE_SYNC_ENABLED` (unset = ON; `0` turns the role-sync worker off) and `CCP_ROLE_SYNC_INTERVAL_MS`
   (default 60000). Check by name only, never values: `grep -c '^STRIPE_SECRET_KEY=.' .env` → 1 (unchanged).
3. Migrations (STEP 3, BEFORE the new images): two subscription migrations add `CommercialRoleSync` (with its
   guard triggers) and the `ROLE_SYNC_REFUSED` alert type. `migrate-prod.sh` re-runs
   `deploy/db-roles/aramo-domain-roles.sql`, which grants the new table to `aramo_commerce_rw` and re-asserts its
   postcondition.
4. Order (STEP 6) — keeps the webhook path served throughout and the worker overlap to minutes:
   1. `commerce-service` on the new image, `healthy` (its billing and CCP workers start);
   2. `nginx` (from here `/v1/sign/billing/` reaches commerce-service; until now the old sign-service image still
      answered it);
   3. `sign-service` and `platform-admin` on the new images (their billing / commercial workers stop).
   Between 1 and 3 the old and new workers both run: the billing command, usage roll-up, alert and billing-sync
   services take row locks, renewal notices are guarded by their unique claim and reconcile is convergent, so the
   overlap is safe; keep it short. A provider webhook refused in the window is retried by the provider.
5. Verify:
   - commerce-service logs no `refused commerce service request` line (with `SIGN_RENEWAL_NOTICES_ENABLED=1` it
     logs `renewal notices enabled (...)` at start, and sign-service no longer does);
   - `curl -s -o /dev/null -w '%{http_code}' -X POST https://sign.aramo.ai/v1/sign/billing/webhook/stripe` → `401`
     (an unsigned body is refused) answered by commerce-service: its log shows the request, sign-service's does not;
   - a signed-in Sign `GET /v1/sign/billing/account` and `GET /v1/sign/billing/plans` answer 200;
   - the operator console's Commercial pages load (no `commerce call refused (fail closed)` in platform-admin);
   - an operator role change (grant then revoke on a test operator) ends with `role_sync` DONE.
6. Rollback: restore the previous sign-service, platform-admin, org-service and nginx images first (billing back on
   sign-service; org-service with it, because the previous platform-admin applies role changes through org-service's
   retired `commercial/role-change/apply`), then stop `aramo-prod-commerce` as S1 step 6. The two migrations are
   ADD-only and stay; the previous code ignores `CommercialRoleSync`. A role change still PENDING at rollback is
   completed when S4 is re-released (the previous code never reads the sync row).

### COMMERCE-OWNER-1 S5 — product usage goes through outboxes to commerce-service (same release as S1)

From S5 no product writes commerce's usage tables. ats-service writes each metering event to its own outbox
`ats_usage."UsageOutbox"` in the same transaction as the domain write (13 sites); sign-service writes each metered
Sign unit (SMS / WhatsApp links, SMS codes, ID verification; dark while `SIGN_USAGE_BILLING_ENABLED` is not `1`) to
`sign."UsageOutbox"`. A relay in each service delivers the rows to commerce-service
(`POST /internal/commerce/usage-events`, signed with `COMMERCE_S2S_KEY_ATS` / `COMMERCE_S2S_KEY_SIGN`, 10 s, batches
of 100); commerce records them in `metering."UsageEvent"` (idempotent on source + event id) or the Sign usage ledger
(idempotent on the ledger key). While commerce is unreachable the rows wait in the outbox and retry with backoff
(30 s doubling, 1 h cap); they are never dropped.

1. Keys: none new.
2. Environment (optional, both ats-service and sign-service): `USAGE_OUTBOX_RELAY_ENABLED` (unset = ON; `0` = usage
   waits in the outbox) and `USAGE_OUTBOX_RELAY_INTERVAL_MS` (default 10000, minimum 1000). Leave both unset.
3. Migrations (STEP 3, BEFORE the new images): `ats_usage` schema + `UsageOutbox` (libs/usage-outbox), the
   `sign."UsageOutbox"` table (libs/sign), and three ADD-only `metering."UsageEvent"` columns (`source`,
   `source_event_id`, `recorded_at`, backfilled from `occurred_at`) with the unique (source, source_event_id) index.
   `migrate-prod.sh` re-runs `deploy/db-roles/aramo-domain-roles.sql`, which grants `ats_usage` to ats only and
   re-asserts it in the postcondition (no other login can read or write it).
4. Order (STEP 6): `commerce-service` first (it must answer the usage route before a relay calls it), then
   `ats-service` and `sign-service`. A relay that starts before commerce answers keeps its rows and retries.
5. Verify:
   - `SELECT count(*) FROM ats_usage."UsageOutbox";` stays near 0 a minute after ATS activity (rows drain);
   - neither ats-service nor sign-service logs `usage_outbox_stuck`; a `usage_outbox_refused` line names a permanent
     refusal (for example a Sign unit not sold) and is expected while Sign usage billing is dark;
   - `SELECT count(*) FROM metering."UsageEvent" WHERE source = 'ats' AND recorded_at > now() - interval '1 hour';`
     grows with ATS activity.
6. Rollback: restore the previous ats-service and sign-service images (they write `metering."UsageEvent"` directly
   again); rows still in the outboxes are delivered when S5 is re-released. The migrations are ADD-only and stay.
7. Tenant reset: the CLI now also needs `COMMERCE_SERVICE_URL` and `COMMERCE_S2S_KEY_ATS` (both already in the
   ats-service container); its retained-usage count is commerce's usage summary.

### COMMERCE-OWNER-1 S6 — entitlement, subscription and metering reachable only by commerce-service (same directive, R-12 / R-13)

From S6 no other service imports or reaches the commerce code or schemas: sign-service, ats-service (the API and the
CLIs run from its image), org-service, platform-admin, auth-service and documents-service hold no in-process commerce
module and read plans, subscriptions and usage only through commerce-service's signed routes.

1. Moved operator command — the legal-change notice (Privacy Notice 1.1 E-6) now runs in the commerce-service image
   (its evidence store is the subscription schema). Same arguments, same exit codes:
   `docker compose -p aramo-singlebox -f docker-compose.prod.yml run --rm commerce-service node dist/apps/commerce-service/src/legal-change-notice.main.js --document <key> --version <v> --effective-date <YYYY-MM-DD> --dry-run`
   It reads the account holders from org-service as caller `commerce` (`ORG_S2S_KEY_COMMERCE`, already set since S1)
   and, with `--send`, mails through commerce-service's mailer (the renewal-notice settings, already set). The
   platform-admin entry point is gone.
2. Retired command — the one-time CCP platform-owner bootstrap (`npm run ccp:bootstrap-platform-owner`,
   `POST /internal/org/commercial/platform-owner-bootstrap`) is removed: it already ran in production and org-service
   no longer holds a commerce schema grant. A fresh environment that needs a first platform owner is a backlog item
   (a commerce-hosted bootstrap), not a release step. `doc/runbooks/RUNBOOK-ccp-platform-owner-bootstrap.md` is
   historical from this release.
3. Keys and environment: none new. ats-service's startup policy-coverage check now lists the ATS tenants through
   commerce-service (`COMMERCE_S2S_KEY_ATS`, already set); an unreachable commerce-service is logged by the check
   and never fails the boot.
4. Order (STEP 6): as S1 to S5 — `commerce-service` first, then the other services.
5. The schema revoke — the LAST step of the release, after every service runs this release's images. Separate PO
   authorization. `migrate-prod.sh` re-runs `deploy/db-roles/aramo-domain-roles.sql` after every migration run, so the
   revoke is gated on the database setting `aramo.commerce_owner_only` (the `aramo.identity_owner_only` precedent): a
   one-way release-order switch, not a restore path.
   1. Preconditions: `commerce-service`, `api` (ats-service), `talent-intake-worker`, `sign-service`, `org-service`,
      `platform-admin`, `auth-service` and `documents-service` all run this release's images (`docker compose ps`).
      An older image that still reads `entitlement`, `subscription` or `metering` in-process fails closed after the
      revoke.
   2. Set the gate, as the owner, in the `aramo` database:
      `ALTER DATABASE aramo SET aramo.commerce_owner_only = 'on';`
   3. Re-run the role script in a NEW session: `bash deploy/migrate-prod.sh` (zero pending migrations). Its
      `$verify$` postcondition fails the run if any role other than `aramo_commerce_rw` and its members (superusers
      and the schema owner excepted) keeps USAGE, CREATE, a table, sequence or default privilege in `entitlement`,
      `subscription` or `metering`, or if PUBLIC does. This includes `aramo_auth_rw` (the recon's over-grant, iii-3).
      A failure: STOP, report.
   4. Verify (booleans only):
      `SELECT r, has_schema_privilege(r,'entitlement','USAGE'), has_schema_privilege(r,'subscription','USAGE'), has_schema_privilege(r,'metering','USAGE') FROM unnest(ARRAY['aramo_ats_rw','aramo_sign_rw','aramo_auth_rw','aramo_platform_rw','aramo_org_rw','aramo_documents_rw','aramo_commerce_rw']) r;`
      → `f | f | f` for every role except `aramo_commerce_rw` (`t | t | t`). Then a sign-in, an ATS requisition list,
      an Aramo Sign send, the operator console's CCP pages and a Sign checkout page load, and no service logs
      `permission denied for schema entitlement` / `subscription` / `metering`.
   5. Stop condition (no restore path): the gate stays on. A failure in 3 or 4 is a defect in the service that still
      reads a commerce schema: STOP and report it with the log line; do not reset the gate without a new PO ruling.

## Tenant reset CLI — runs inside the server (Track-0 Tenant Reset & Archive; D-7(b) PO ruling 2026-12-15)

The `tenant-reset` CLI permanently destroys one tenant's requisition-domain data after archiving it. A real
run needs its own PO approval (Track-0 §8); this section only says WHERE and HOW it runs.

It runs on the box, inside the running `ats-service` container, on that container's own environment:
`DATABASE_URL` (the `aramo_ats_rw` login), `ORG_SERVICE_URL` and `ORG_S2S_KEY_ATS` (the organization read that
proves the tenant exists, caller ats), `COMMERCE_SERVICE_URL` and `COMMERCE_S2S_KEY_ATS` (the retained-usage count,
COMMERCE-OWNER-1 S5). Never from the Mac with a `DATABASE_URL`: the CLI refuses when any of the
five is missing, naming the variable and never printing a value. The ats-service image ships the compiled CLI
at `/app/dist/apps/ats-service/src/tenant-reset/tenant-reset.command.js` (working directory `/app`, user
`node`); the reset batch records the image's `ARAMO_RELEASE_REVISION` as the execution commit unless `--commit`
is given.

```bash
C="docker compose -p aramo-singlebox -f docker-compose.prod.yml"
CLI="node dist/apps/ats-service/src/tenant-reset/tenant-reset.command.js"
# 1. Dry run (the default) — zero mutations; review the report.
$C exec ats-service $CLI <tenant_id> --approved-by "<human>"
# 2. Execute — only with the PO approval for this tenant. The archive is written inside the container.
$C exec ats-service $CLI <tenant_id> --approved-by "<human>" \
  --archive /tmp/tenant-reset-<tenant_id>.json --execute <tenant_id>
# 3. Copy the archive out of the container before anything restarts it (its filesystem does not survive a recreate).
$C cp ats-service:/tmp/tenant-reset-<tenant_id>.json ./tenant-reset-<tenant_id>.json
```

## ROLLBACK (if STEP 7 shows recreated services crash-looping and they won't recover)

1. **Capture first:** `docker logs --tail 60 <container>` — record why it's failing.
2. **Restore prior images if available:** the previous working images may still be tagged
   (`docker images aramo/*`). Recreate from the prior tag to restore service.
3. **If prior images are gone** (e.g. GC'd after a `--no-cache` build): the fallback is
   `git checkout <previous known-good SHA>` + rebuild + recreate — slower, but restores service.
4. **DB:** if a migration is implicated, the STEP-2 encrypted backup (`routine/<run_id>`) is the
   restore point. Restoring DB is a deliberate, last-resort operation — surface options to the PO, do
   not auto-execute. A restore goes into a new standalone container and passes deletion
   reconciliation before it serves traffic (RUNBOOK-backups.md §8).
5. **Astre was serving before STEP 6** — restoring the prior images/SHA restores it.
6. **S2 write-guard triggers (S2 release onward):** these live in the DATABASE — an image
   rollback does NOT remove them. If normal talent writes fail with an `s2_guard_*` / trigger error,
   follow `doc/runbooks/talent-rtbf-erasure.md` → "S2 write-guard triggers — break-glass recovery"
   (level A disables only the 45 guards; restore re-applies the idempotent S2 migration).

> **Known gap (build-on-box):** a previously *killed* `--no-cache` build can GC image layers that
> later block a clean rollback snapshot of the prior api/auth images. Until build-off-box/ECR lands,
> the reliable rollback floor is: older tagged images (if present) + the DB backup + `git checkout`
> previous SHA + rebuild. (This is one of the reasons build-off-box is backlogged.)

---

## HARD STOPS / GUARDRAILS (always)
- **Any window that rebuilds or recreates an application container** (`api`, `talent-intake-worker`,
  `auth-service`, `platform-admin`, `sign-service`, `talent-intelligence-service`, or `nginx`, whose image
  bakes the SPAs) **IS a release — run THIS procedure,
  STEP 2 (backup) and STEP 3 (migrate) included — regardless of what the window is called or what
  motivated it.** An infra-labelled window (a Terraform apply, a compose edit, an image bump, a
  front-door cutover) is still a release the moment it recreates app containers. (E22: the 2026-07-28
  front-door cutover recreated the app containers without migrating; two merged migrations went
  unapplied and requisitions returned 500 until `migrate-prod.sh` was run manually.)
- **NEVER** run bare `npx nx` on the box (rewrites `nx.json`, EACCES on root-owned generated files).
  Containers only.
- Do **NOT** touch Terraform / Route53 / the firewall in a routine deploy — separate deliberate ops.
- Do **NOT** touch nginx unless a UI/SPA change requires the nginx rebuild (STEP 5 note) — and then
  only with that scope confirmed.
- Do **NOT** `git reset --hard` / `git clean` (nukes `.env` + backups). If the tree has tracked
  changes, STOP and report the specific file.
- **STOP at any failed gate** and report the exact output. Never proceed past a failure "to see if
  it works."
- Recreate **ONLY** the listed services — never postgres/redis unless NOTES explicitly says so.
- **nginx ⊥ sign-service coupling — recreating nginx REQUIRES sign-service built + running first.**
  The nginx image bakes the `sign.aramo.ai` block with `proxy_pass http://sign-service:3003`; nginx
  resolves that upstream at config-load, so a recreate with `sign-service` absent fails
  `[emerg] host not found in upstream "sign-service"` and crash-loops the front door (DOWN).
- **Per-service logins:** never point a service at the `POSTGRES_*` owner to "get it working"; a missing
  grant is fixed by re-running `deploy/migrate-prod.sh` (it converges the grants) or escalated.
  `build-images.sh` builds sign-service (6 images in all); before cutting nginx to the new image, confirm
  `aramo-prod-sign` is Up on `aramo-singlebox_default`. Recovery if it bounces: pin the new nginx to
  `aramo/nginx:<sha>`, restore `:local` from the rollback-floor image, recreate nginx (front door
  back in seconds), bring sign-service up, then cut nginx forward. (Service renamed from `esign-service`;
  the v2.4 entry above keeps the name it had then.)
- `migrate`/`seed` reporting **already-applied is FINE** (a prior interrupted run may have done
  them); only ERRORS stop you.

---

## REPORT (what Claude Code returns)
- STEP 0 eligibility result (merge_group-green + override-scan clear) — recorded by the operator.
- Pre-flight HEADs (box + origin/main).
- Each gate's result.
- The DB backup confirmation (STEP 2).
- The running-code provenance confirmation (STEP 8) — how it was verified.
- The smoke/proof results (STEP 9).
- A clear verdict: **SUCCESS** (box on TARGET_SHA, services healthy, code verified, change proven,
  Astre serving) — or **STOPPED-AT-STEP-N** (with the exact failure and, if relevant, rollback state).

---

## Backlog upgrade path (not now)
- ~~SHA-provenance marker~~ — **done** (T2-F1-H2): the image label `org.opencontainers.image.revision`
  and `ARAMO_RELEASE_REVISION`; STEP 8 uses it (v2.6).
- **ECR / build-off-box** — CI builds + publishes SHA-tagged images; box pulls instead of builds.
  Eliminates the build-on-box risks (stale-code, GC'd-rollback-layers, prod build strain). Backlog,
  second-tenant trigger.

---

*End — Aramo Box Deploy Runbook v2.6.*

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED — PO ruling 2026-12-15: the tenant-reset CLI runs
// INSIDE the server, in the running ats-service container (`docker compose exec ats-service node
// dist/apps/ats-service/src/tenant-reset/tenant-reset.command.js …`), never from the Mac with a DATABASE_URL. It
// uses the container's own environment: DATABASE_URL (the aramo_ats_rw login) and the organization read that
// proves the tenant exists (ORG_SERVICE_URL + ORG_S2S_KEY_ATS, caller ats). COMMERCE-OWNER-1 (LOCKED) S5 / F-2: the
// retained-usage PRESERVE count is commerce's usage summary (COMMERCE_SERVICE_URL + COMMERCE_S2S_KEY_ATS, caller ats).
//
// The check runs before any connection is opened. A missing value refuses the run with a message that names the
// variable only — a value (a key, a password inside a URL) is never printed.

/** The variables the CLI needs, in the order they are reported. */
export const TENANT_RESET_REQUIRED_ENV = ['DATABASE_URL', 'ORG_SERVICE_URL', 'ORG_S2S_KEY_ATS', 'COMMERCE_SERVICE_URL', 'COMMERCE_S2S_KEY_ATS'] as const;

/** The refusal message when one or more required variables are missing or empty; `null` when all are set. */
export function tenantResetEnvProblem(env: Readonly<Record<string, string | undefined>>): string | null {
  const missing = TENANT_RESET_REQUIRED_ENV.filter((name) => {
    const v = env[name];
    return v === undefined || v.trim().length === 0;
  });
  if (missing.length === 0) return null;
  return (
    `tenant-reset refused: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set. ` +
    'Run it inside the server, in the ats-service container, which carries them: ' +
    '`docker compose -p aramo-singlebox -f docker-compose.prod.yml exec ats-service ' +
    'node dist/apps/ats-service/src/tenant-reset/tenant-reset.command.js <tenant_id> --approved-by "<human>"` ' +
    '(doc/runbooks/RELEASE-box.md, "Tenant reset CLI"). Never run it from the Mac with a DATABASE_URL.'
  );
}

/**
 * The commit recorded on the reset batch: an explicit `--commit`, else ARAMO_EXECUTION_COMMIT, else the release
 * revision baked into the image (ARAMO_RELEASE_REVISION — the container has no git checkout), else `null` (the
 * caller then tries git, for a run from a source checkout).
 */
export function tenantResetCommitFromEnv(
  explicit: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  if (explicit !== undefined && explicit.length > 0) return explicit;
  for (const name of ['ARAMO_EXECUTION_COMMIT', 'ARAMO_RELEASE_REVISION']) {
    const v = env[name];
    if (v !== undefined && v.length > 0 && v !== 'unknown') return v;
  }
  return null;
}

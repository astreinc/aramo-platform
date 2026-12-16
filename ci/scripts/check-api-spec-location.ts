// DEFAULT-DENY api-spec-location guard.
//
//   node --import jiti/register ci/scripts/check-api-spec-location.ts
//   SELF_TEST=1 node --import jiti/register ci/scripts/check-api-spec-location.ts
//
// apps/ats-service/vitest.config.ts has `include: ['src/tests/**/*.spec.ts']`, so a
// *.spec.ts / *.test.ts that lives ANYWHERE else under apps/ats-service/src is NEVER
// discovered by vitest — it silently never runs (dead coverage, false green).
// This guard fails loudly, naming every offender, so a co-located spec cannot
// slip in unnoticed again. The truth is derived from the file system on every
// run (never a frozen count).
//
// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED M-9 — apps/org-service has
// the same vitest include (src/tests/**/*.spec.ts) and now carries the organization specs
// that moved from apps/ats-service, so the same rule covers it.
// Aramo-Documents-Service-Directive-v1_0-LOCKED (Phase 4a) — likewise apps/documents-service (the
// template specs that moved from apps/ats-service).
// COMMERCE-OWNER-1 (LOCKED bddec0fe) S1 — likewise apps/commerce-service.
import { readdirSync, statSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';

const REPO_ROOT = process.cwd();
// Each app whose vitest include is `src/tests/**/*.spec.ts`.
const GUARDED_APPS = ['apps/ats-service', 'apps/org-service', 'apps/documents-service', 'apps/commerce-service'] as const;
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  '.nx',
  '.git',
  'coverage',
  'generated',
  'tmp',
  'build',
]);
const SPEC_RE = /\.(spec|test)\.ts$/;

// PURE classifier (self-testable): a repo-relative POSIX path is an offender iff
// it is a <guarded app>/src spec/test file NOT under <guarded app>/src/tests/.
export function isApiSpecOffender(relPosix: string): boolean {
  if (!SPEC_RE.test(relPosix)) return false;
  for (const app of GUARDED_APPS) {
    if (relPosix.startsWith(`${app}/src/`)) return !relPosix.startsWith(`${app}/src/tests/`);
  }
  return false;
}

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = resolve(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (SPEC_RE.test(name)) out.push(full);
  }
}

const toPosixRel = (full: string): string =>
  relative(REPO_ROOT, full).split(sep).join('/');

// ── SELF-TEST: prove the classifier flags offenders and allows the legal set ──
if (process.env['SELF_TEST'] === '1') {
  const cases: ReadonlyArray<readonly [string, boolean]> = [
    ['apps/ats-service/src/my-desk/my-desk.service.spec.ts', true],
    ['apps/ats-service/src/foo/bar.test.ts', true],
    ['apps/ats-service/src/tests/my-desk.service.spec.ts', false],
    ['apps/ats-service/src/tests/sub/x.integration.spec.ts', false],
    ['apps/ats-service/src/my-desk/my-desk.service.ts', false], // not a spec
    ['libs/x/src/y.spec.ts', false], // not a guarded app
    ['apps/org-service/src/app/organization/x.spec.ts', true],
    ['apps/org-service/src/tests/x.spec.ts', false],
    ['apps/org-service/src/tests/x.integration.spec.ts', false],
    ['apps/documents-service/src/app/documents/x.spec.ts', true],
    ['apps/documents-service/src/tests/x.spec.ts', false],
    ['apps/documents-service/src/tests/x.integration.spec.ts', false],
    ['apps/commerce-service/src/app/s2s/x.spec.ts', true],
    ['apps/commerce-service/src/tests/x.spec.ts', false],
    ['apps/sign-service/src/app/x.spec.ts', false], // not a guarded app
  ];
  let ok = true;
  for (const [p, want] of cases) {
    const got = isApiSpecOffender(p);
    if (got !== want) {
      ok = false;
      console.error(`self-test FAIL: ${p} — expected ${want}, got ${got}`);
    }
  }
  if (!ok) {
    console.error('api-spec-location self-test FAILED');
    process.exit(1);
  }
  console.log(
    'api-spec-location self-test ok: flags apps/ats-service + apps/org-service + apps/documents-service + apps/commerce-service specs outside src/tests; allows src/tests + non-spec + unguarded paths.',
  );
  process.exit(0);
}

const found: string[] = [];
for (const app of GUARDED_APPS) walk(resolve(REPO_ROOT, app, 'src'), found);
const offenders = found.map(toPosixRel).filter(isApiSpecOffender).sort();

if (offenders.length > 0) {
  console.error(
    `api-spec-location: ${offenders.length} spec file(s) live OUTSIDE their app's src/tests/ (${GUARDED_APPS.join(', ')}) and are NEVER discovered by vitest (dead coverage):`,
  );
  for (const o of offenders) console.error(`  - ${o}`);
  console.error(
    "Fix: move each into its app's src/tests/ (adjust relative imports) so vitest (include: src/tests/**) runs it.",
  );
  process.exit(1);
}

console.log(
  `api-spec-location ok: every *.spec.ts/*.test.ts in ${GUARDED_APPS.join(', ')} lives under src/tests/ (discoverable).`,
);

// COMING-SOON-1 (LOCKED d81df592) §4 — the web keeps no "coming soon" list and no feature names of its
// own: both come from GET /v1/sign/billing/plans (R-3, R-4). This guard fails if a copy comes back.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '..');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sources(p);
    return /\.(ts|tsx)$/.test(name) && !/\.spec\.tsx?$/.test(name) ? [p] : [];
  });
}

describe('COMING-SOON-1 — one list, one set of names, both on the server', () => {
  it('no web source defines COMING_SOON or FEATURE_LABEL', () => {
    const offenders = sources(ROOT).filter((p) => /\b(const|let|var)\s+(COMING_SOON|FEATURE_LABEL)\b/.test(readFileSync(p, 'utf8')));
    expect(offenders).toEqual([]);
  });
});

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) AC-2 (S6, R-12) — "0 production imports of @aramo/entitlement,
// @aramo/subscription or @aramo/metering outside commerce-service; nx boundaries CI-enforce this." The nx scope
// constraint (eslint.config.mjs, scope:commerce) is the CI wall; this spec proves the same fact from the source
// tree, independently of lint: every production .ts / .tsx file under apps/ and libs/ that names one of the three
// libraries belongs to commerce-service or to the three libraries themselves. Test files (specs, tests/ and
// testing/ folders, test support) are outside AC-2 (the gated integration exception, DV-S6-4).

const ROOT = resolve(__dirname, '../../../..');
const OWNERS = ['apps/commerce-service/', 'libs/entitlement/', 'libs/subscription/', 'libs/metering/'];
const IMPORT = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]@aramo\/(entitlement|subscription|metering)(?:\/[^'"]*)?['"]/;

function isTest(rel: string): boolean {
  return /\.(spec|test)\.tsx?$/.test(rel) || /\/(tests|testing|__tests__|e2e)\//.test(rel) || /\.typecheck\.ts$/.test(rel);
}

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(name)) out.push(p);
  }
}

describe('COMMERCE-OWNER-1 AC-2 — the commerce libraries are imported only by their owner', () => {
  const files: string[] = [];
  for (const top of ['apps', 'libs']) walk(resolve(ROOT, top), files);

  it('scans the real tree', () => {
    expect(files.length).toBeGreaterThan(1000);
  });

  it('0 production imports of @aramo/entitlement, @aramo/subscription or @aramo/metering outside commerce-service', () => {
    const offenders: string[] = [];
    for (const f of files) {
      const rel = relative(ROOT, f);
      if (OWNERS.some((o) => rel.startsWith(o)) || isTest(rel)) continue;
      const lines = readFileSync(f, 'utf8').split('\n');
      lines.forEach((line, i) => {
        if (!line.trimStart().startsWith('//') && IMPORT.test(line)) offenders.push(`${rel}:${i + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  it('the three libraries are tagged scope:commerce and commerce-service is their only scope:commerce app', () => {
    for (const lib of ['entitlement', 'subscription', 'metering']) {
      const project = JSON.parse(readFileSync(resolve(ROOT, 'libs', lib, 'project.json'), 'utf8')) as { tags?: string[] };
      expect(project.tags, lib).toEqual(['scope:commerce']);
    }
    const apps = readdirSync(resolve(ROOT, 'apps')).filter((a) => {
      try {
        const p = JSON.parse(readFileSync(resolve(ROOT, 'apps', a, 'project.json'), 'utf8')) as { tags?: string[] };
        return (p.tags ?? []).includes('scope:commerce');
      } catch {
        return false;
      }
    });
    expect(apps).toEqual(['commerce-service']);
  });
});

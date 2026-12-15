import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-4 — the direct-read
// guard (documents-service half; the ats-service half is
// apps/ats-service/src/tests/a1-no-direct-template-branding-reads.guard.spec.ts).
//
//   - documents-service and the shared documents runtime read NO tenant branding and NO tenant owner
//     from `identity` tables: branding comes only from org-service's organization-branding contract
//     (ORG_BRANDING_READER → OrgBrandingHttpClient).
//   - The shared fill-in libraries (@aramo/template-fill's binding core and supplied-values binding —
//     moved from @aramo/documents-runtime / documents-service by Amendment A2-3 — @aramo/template-html,
//     @aramo/template-content, @aramo/documents-rendering) take the template and the branding as
//     INPUTS: they import nothing from @aramo/identity, and the binding code imports no repository.
// Remaining documents-service identity access was NOT branding; Documents Amendment A3 (LOCKED) A3-9
// moved tenant existence / the write freeze and the organization-visible template audit write to
// org-service contracts (guarded by apps/documents-service/src/tests/a3-9-no-direct-identity-reads.guard.spec.ts);
// only the D-7 authorization reads (role grants) stay.

const ROOT = resolve(__dirname, '../../../..');

const BRANDING_READS: ReadonlyArray<{ pattern: RegExp; what: string }> = [
  { pattern: /\.findBrandingById\s*\(/, what: 'tenant branding read (identity)' },
  { pattern: /\.findLegalNameById\s*\(/, what: 'tenant legal name read (identity)' },
  { pattern: /\.findOrganizationNameById\s*\(/, what: 'tenant organization name read (identity)' },
  { pattern: /\.findTenantOwner\s*\(/, what: 'tenant owner read (identity)' },
  { pattern: /\.findUserById\s*\(/, what: 'user display name read (identity)' },
];
const IDENTITY_IMPORT = /from\s+['"]@aramo\/identity['"]/;
const REPOSITORY_IMPORT = /import[^;]*\b\w*Repository\b[^;]*from/;

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

function brandingViolations(src: string): string[] {
  const code = stripComments(src);
  return BRANDING_READS.filter((b) => b.pattern.test(code)).map((b) => b.what);
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === 'tests' || name === 'node_modules') continue;
      out.push(...sourceFiles(p));
    } else if (name.endsWith('.ts') && !name.endsWith('.spec.ts') && !name.endsWith('.test.ts')) {
      out.push(p);
    }
  }
  return out;
}

const scan = (rel: string): string[] => sourceFiles(resolve(ROOT, rel));

describe('A1-4 — documents-service and the shared fill-in libraries read no branding directly', () => {
  it('the scanner is non-vacuous (a planted read is caught; a comment mention is not)', () => {
    expect(brandingViolations('const b = await this.tenants.findBrandingById(t);')).toEqual(['tenant branding read (identity)']);
    expect(brandingViolations('const u = await identity.findUserById(owner.user_id);')).toEqual(['user display name read (identity)']);
    expect(brandingViolations('// the tenant branding (findBrandingById) moved to org-service')).toEqual([]);
    expect(IDENTITY_IMPORT.test("import type { TenantRepository } from '@aramo/identity';")).toBe(true);
    expect(REPOSITORY_IMPORT.test("import type { IdentityRepository, TenantRepository } from '@aramo/identity';")).toBe(true);
  });

  it('no non-test source in apps/documents-service, libs/documents-runtime or libs/template-fill reads branding from identity', () => {
    const files = [...scan('apps/documents-service/src'), ...scan('libs/documents-runtime/src'), ...scan('libs/template-fill/src')];
    expect(files.length).toBeGreaterThan(20);
    const hits = files.flatMap((f) => brandingViolations(readFileSync(f, 'utf8')).map((what) => `${relative(ROOT, f)}: ${what}`));
    expect(hits).toEqual([]);
  });

  it('the shared fill-in libraries import nothing from @aramo/identity; the binding core imports no repository', () => {
    const files = ['libs/documents-runtime/src', 'libs/template-fill/src', 'libs/template-html/src', 'libs/template-content/src', 'libs/documents-rendering/src'].flatMap(scan);
    const hits = files.filter((f) => IDENTITY_IMPORT.test(stripComments(readFileSync(f, 'utf8')))).map((f) => relative(ROOT, f));
    expect(hits).toEqual([]);
    for (const core of ['libs/template-fill/src/lib/template-content-binder.ts', 'libs/template-fill/src/lib/provided-binding.ts', 'libs/template-fill/src/lib/template-fill.ts']) {
      expect(REPOSITORY_IMPORT.test(stripComments(readFileSync(resolve(ROOT, core), 'utf8')))).toBe(false);
    }
  });

  it('documents-service binds its branding reader to the organization-branding contract', () => {
    const caps = readFileSync(resolve(ROOT, 'apps/documents-service/src/app/template-engine/rtr-template-capabilities.module.ts'), 'utf8');
    expect(caps).toMatch(/provide: ORG_BRANDING_READER, useFactory: \(\): OrgBrandingReader => new OrgBrandingHttpClient\('documents'\)/);
  });
});

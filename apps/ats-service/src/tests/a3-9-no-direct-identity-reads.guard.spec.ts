import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

// Documents Amendment A3 (LOCKED) A3-9 / D-8 — the direct-identity guard (ats-service half; the
// documents-service half is apps/documents-service/src/tests/a3-9-no-direct-identity-reads.guard.spec.ts).
//
// The ATS's RTR / offer template fill reads the sending recruiter's display name (recruiter.display_name)
// through org-service's user display-name operation (ORG_USER_DISPLAY_NAME_READER →
// OrgUserDisplayNameHttpClient), never from `identity`: the RTR module and the binding import nothing
// from @aramo/identity and call no user read. There is NO D-7 site in this scope (the ATS's
// authorization resolver is wired at the app root, outside the template fill).

const ATS_SRC = resolve(__dirname, '..');
const ROOT = resolve(ATS_SRC, '../../..');
// The template-fill scope of the ATS: the RTR composition + binding (offers render through it).
const SCOPE = ['rtr', 'offer-document'];

const IDENTITY_IMPORT = /from\s+['"]@aramo\/identity['"]/;
const USER_READ = /\.findUserById\s*\(|\bIdentityRepository\b/;

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p));
    else if (name.endsWith('.ts') && !name.endsWith('.spec.ts') && !name.endsWith('.test.ts')) out.push(p);
  }
  return out;
}

describe('A3-9 — the ATS template fill reads the recruiter name through org-service', () => {
  const files = SCOPE.flatMap((d) => sourceFiles(join(ATS_SRC, d)));

  it('the scanner is non-vacuous', () => {
    expect(files.length).toBeGreaterThan(5);
    expect(USER_READ.test(stripComments('const u = await this.identity.findUserById(id);'))).toBe(true);
    expect(USER_READ.test(stripComments('// IdentityRepository.findUserById moved to org-service'))).toBe(false);
    expect(IDENTITY_IMPORT.test("import { IdentityCoreModule } from '@aramo/identity';")).toBe(true);
  });

  it('no non-test source in the RTR / offer-document scope imports @aramo/identity or reads a user from identity', () => {
    const hits = files.flatMap((f) => {
      const code = stripComments(readFileSync(f, 'utf8'));
      return [
        ...(IDENTITY_IMPORT.test(code) ? [`${relative(ROOT, f)}: @aramo/identity import`] : []),
        ...(USER_READ.test(code) ? [`${relative(ROOT, f)}: identity user read`] : []),
      ];
    });
    expect(hits).toEqual([]);
  });

  it('recruiter.display_name is resolved through OrgUserDisplayNameReader, bound to the org-service client', () => {
    const binding = stripComments(readFileSync(join(ATS_SRC, 'rtr/rtr-template-binding.service.ts'), 'utf8'));
    expect(binding).toMatch(/private readonly users: OrgUserDisplayNameReader/);
    expect(binding).toMatch(/await this\.users\.displayName\(input\.recruiter_user_id, input\.requestId\)/);
    const mod = stripComments(readFileSync(join(ATS_SRC, 'rtr/rtr.module.ts'), 'utf8'));
    expect(mod).toMatch(/provide: ORG_USER_DISPLAY_NAME_READER, useFactory: \(\): OrgUserDisplayNameReader => new OrgUserDisplayNameHttpClient\('ats'\)/);
    expect(mod).toMatch(/inject: \[TalentRecordRepository, RequisitionRepository, CompanyRepository, ORG_BRANDING_READER, ORG_USER_DISPLAY_NAME_READER\]/);
  });
});

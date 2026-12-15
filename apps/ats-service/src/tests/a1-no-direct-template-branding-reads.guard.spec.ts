import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-4 — the direct-read
// guard (ats-service half; documents-service's half is
// apps/documents-service/src/tests/a1-no-direct-branding-reads.guard.spec.ts).
//
// ats-service reads NO template data from `documents` tables or template storage (the template
// repositories, the template resolution service, the template asset / logo reads) and NO tenant
// branding or tenant owner from `identity` tables: the approved template comes from documents-
// service's approved-template contract (rtr/documents-template.client.ts) and the branding from
// org-service's organization-branding contract (OrgBrandingHttpClient). This spec scans every
// non-test source file under apps/ats-service/src and FAILS if any of those reads comes back.
//
// Allowed, the A1-5 temporaries only (nothing in the banned list below covers them):
//   T-1 the ATS still writes the frozen RTR / offer copy and the signed records into `documents`
//       (DocumentsRepository, RenderService, the documents storage adapter) until 4b;
//   T-2 the ATS document-source route and the other `documents` access listed in the 4a report.
// recruiter.display_name (the SENDING user's name) is a user read, not branding, and is not banned
// here; Documents Amendment A3 (LOCKED) A3-9 moved it to org-service's user display-name operation
// (guarded by apps/ats-service/src/tests/a3-9-no-direct-identity-reads.guard.spec.ts).

const ATS_SRC = resolve(__dirname, '..');

// identifier ⇒ why it is banned in ats-service production code
const BANNED: ReadonlyArray<{ pattern: RegExp; what: string }> = [
  { pattern: /\bTemplatesRepository\b/, what: 'template repository (documents tables)' },
  { pattern: /\bTemplateVariablesRepository\b/, what: 'template variable repository (documents tables)' },
  { pattern: /\bTemplateResolutionService\b/, what: 'template resolution service (documents tables)' },
  { pattern: /\bRtrTemplateResolverService\b/, what: 'RTR template resolver (documents tables)' },
  { pattern: /\bApprovedTemplateService\b/, what: "documents-service's own side of the contract" },
  { pattern: /\bRtrTemplateTenantLogoService\b/, what: 'tenant logo capture (template storage)' },
  { pattern: /\b(captureTenantLetterhead|loadLetterhead|previewTenantLetterhead)\b/, what: 'template asset / logo read (template storage)' },
  { pattern: /\.findAssetById\s*\(/, what: 'template asset row read' },
  { pattern: /\.findBrandingById\s*\(/, what: 'tenant branding read (identity)' },
  { pattern: /\.findLegalNameById\s*\(/, what: 'tenant legal name read (identity)' },
  { pattern: /\.findOrganizationNameById\s*\(/, what: 'tenant organization name read (identity)' },
  { pattern: /\.findTenantOwner\s*\(/, what: 'tenant owner read (identity)' },
];

// Strip line and block comments so narrative mentions are not flagged (string contents stay).
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

function violations(src: string): string[] {
  const code = stripComments(src);
  return BANNED.filter((b) => b.pattern.test(code)).map((b) => b.what);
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

describe('A1-4 — ats-service reads no template data and no tenant branding directly', () => {
  it('the scanner is non-vacuous (a planted read is caught; a comment mention is not)', () => {
    expect(violations('const r = new RtrTemplateResolverService(repo);')).toEqual(['RTR template resolver (documents tables)']);
    expect(violations('await this.tenants.findBrandingById(t);')).toEqual(['tenant branding read (identity)']);
    expect(violations('await identity.findTenantOwner(t);')).toEqual(['tenant owner read (identity)']);
    expect(violations('const a = await templates.findAssetById(t, id);')).toEqual(['template asset row read']);
    expect(violations('// findBrandingById( used to live here\nconst x = 1;')).toEqual([]);
    expect(violations('/* TemplatesRepository */ const url = "https://example.test/x";')).toEqual([]);
  });

  it('no non-test source under apps/ats-service/src makes a banned read', () => {
    const files = sourceFiles(ATS_SRC);
    expect(files.length).toBeGreaterThan(100);
    const hits = files.flatMap((f) => violations(readFileSync(f, 'utf8')).map((what) => `${relative(ATS_SRC, f)}: ${what}`));
    expect(hits).toEqual([]);
  });

  it('the RTR path reads through the two contracts', () => {
    const module = readFileSync(join(ATS_SRC, 'rtr/rtr.module.ts'), 'utf8');
    expect(module).toMatch(/new DocumentsTemplateHttpClient\(\)/);
    expect(module).toMatch(/new OrgBrandingHttpClient\('ats'\)/);
  });
});

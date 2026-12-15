import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

// Documents Amendment A3 (LOCKED) A3-9 / D-8 — the direct-identity guard (documents-service half; the
// ats-service half is apps/ats-service/src/tests/a3-9-no-direct-identity-reads.guard.spec.ts, the Sign
// half apps/sign-service/src/tests/a3-9-personal-label-reads.guard.spec.ts).
//
// documents-service and the shared documents libraries read NO tenant existence / kind / lifecycle,
// write NO organization audit row and read NO user from `identity` themselves: tenant status comes from
// org-service's tenant-status operation (ORG_TENANT_STATUS_READER), the organization-visible template
// audit goes through org-service's audit-event operation (ORG_AUDIT_EVENT_WRITER), branding through the
// A1-3 organization-branding contract. The ONLY @aramo/identity imports left in non-test source are the
// D-7 authorization-resolver sites, listed EXACTLY below (a new import, or a new identifier at a listed
// site, fails this spec):
//   - app.module.ts: IdentityCoreModule (its providers) and TenantWriteFreezeInterceptor (the freeze's
//     code — bound over the org-service tenant-status reader). D-7(b) (LOCKED) S1 retired
//     AuthorizationResolverModule here: the effective authorization is now org-service's
//     POST /internal/org/authorization/effective through OrgEffectiveAuthorizationHttpClient;
//   - documents-esign-template-studio.module.ts: IdentityCoreModule, RoleService (the person's live role
//     grants for the Sign Studio — D-7);
//   - sign-template-studio.service.ts: RoleService (type only, same D-7 read).

const ROOT = resolve(__dirname, '../../../..');

const D7_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  'apps/documents-service/src/app/app.module.ts': ['IdentityCoreModule', 'TenantWriteFreezeInterceptor'],
  'apps/documents-service/src/app/documents/documents-esign-template-studio.module.ts': ['IdentityCoreModule', 'RoleService'],
  'apps/documents-service/src/app/documents/sign-template-studio.service.ts': ['RoleService'],
};

// Identity reads / writes the D-8 contracts replaced — banned in every scanned non-test source.
const BANNED: ReadonlyArray<{ pattern: RegExp; what: string }> = [
  { pattern: /\bTenantRepository\b/, what: 'identity tenant repository (tenant status → org-service)' },
  { pattern: /\bIdentityRepository\b/, what: 'identity user repository (display name → org-service)' },
  { pattern: /\bIdentityAuditRepository\b/, what: 'identity audit ledger write (audit → org-service)' },
  { pattern: /\bIdentityAuditService\b/, what: 'identity audit ledger write (audit → org-service)' },
  { pattern: /\.findUserById\s*\(/, what: 'user read (identity)' },
  { pattern: /\.findLifecycleById\s*\(/, what: 'tenant lifecycle read' },
];

const IDENTITY_IMPORT = /import\s+(type\s+)?\{([^}]*)\}\s+from\s+['"]@aramo\/identity['"]/g;

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

function identityImports(src: string): string[] {
  const out: string[] = [];
  for (const m of stripComments(src).matchAll(IDENTITY_IMPORT)) {
    for (const raw of (m[2] ?? '').split(',')) {
      const name = raw.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]?.trim();
      if (name !== undefined && name.length > 0) out.push(name);
    }
  }
  return out.sort();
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

const SCANNED = ['apps/documents-service/src', 'libs/documents/src', 'libs/documents-runtime/src', 'libs/template-fill/src'];

describe('A3-9 — documents-service reads no identity for tenant status, users or audit; only the D-7 sites import @aramo/identity', () => {
  const files = SCANNED.flatMap((d) => sourceFiles(resolve(ROOT, d)));

  it('the scanner is non-vacuous (planted imports / reads are caught; comments are not)', () => {
    expect(identityImports("import { IdentityCoreModule, type RoleService as R } from '@aramo/identity';")).toEqual(['IdentityCoreModule', 'RoleService']);
    expect(identityImports("import type { TenantRepository } from '@aramo/identity';")).toEqual(['TenantRepository']);
    expect(identityImports("// import { TenantRepository } from '@aramo/identity';")).toEqual([]);
    const hit = (src: string) => BANNED.filter((b) => b.pattern.test(stripComments(src))).map((b) => b.what);
    expect(hit('const t = await this.tenants.findLifecycleById(id);')).toEqual(['tenant lifecycle read']);
    expect(hit('constructor(private readonly audit: IdentityAuditRepository) {}')).toEqual(['identity audit ledger write (audit → org-service)']);
    expect(hit('// TenantRepository moved to org-service')).toEqual([]);
    expect(files.length).toBeGreaterThan(40);
  });

  it('the @aramo/identity imports in non-test source are EXACTLY the D-7 allowlist', () => {
    const found: Record<string, string[]> = {};
    for (const f of files) {
      const names = identityImports(readFileSync(f, 'utf8'));
      if (names.length > 0) found[relative(ROOT, f)] = names;
    }
    const expected = Object.fromEntries(Object.entries(D7_ALLOWLIST).map(([k, v]) => [k, [...v].sort()]));
    expect(found).toEqual(expected);
  });

  it('no scanned non-test source uses an identity repository, the identity audit ledger, a user read or a tenant lifecycle read', () => {
    const hits = files.flatMap((f) => {
      const code = stripComments(readFileSync(f, 'utf8'));
      return BANNED.filter((b) => b.pattern.test(code)).map((b) => `${relative(ROOT, f)}: ${b.what}`);
    });
    expect(hits).toEqual([]);
  });

  it('the write freeze, the Sign template paths and the template audit are bound to the org-service contracts', () => {
    const app = readFileSync(resolve(ROOT, 'apps/documents-service/src/app/app.module.ts'), 'utf8');
    expect(app).toMatch(/new TenantWriteFreezeInterceptor\(tenantStatus, reflector\)/);
    expect(app).toMatch(/inject: \[ORG_TENANT_STATUS_READER, Reflector\]/);
    const caps = readFileSync(resolve(ROOT, 'apps/documents-service/src/app/template-engine/rtr-template-capabilities.module.ts'), 'utf8');
    expect(caps).toMatch(/provide: ORG_TENANT_STATUS_READER, useFactory: \(\): OrgTenantStatusHttpClient => new OrgTenantStatusHttpClient\('documents'\)/);
    expect(caps).toMatch(/provide: ORG_AUDIT_EVENT_WRITER, useFactory: \(\): OrgAuditEventWriter => new OrgAuditEventHttpClient\('documents'\)/);
    expect(caps).toMatch(/inject: \[TemplateAuditRepository, ORG_AUDIT_EVENT_WRITER\]/);
    for (const m of ['documents-esign-templates.module.ts', 'documents-esign-template-studio.module.ts']) {
      expect(readFileSync(resolve(ROOT, 'apps/documents-service/src/app/documents', m), 'utf8')).toContain('ORG_TENANT_STATUS_READER,');
    }
  });
});

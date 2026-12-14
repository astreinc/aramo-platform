import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-1 (and "What goes away": the
// ATS reads no `documents` table) — the ATS's own document data lives in ats_documents, owned by
// libs/ats-documents. This guard proves, over every NON-TEST source:
//   1. apps/ats-service, libs/ats-documents and libs/talent-evidence name no `documents` schema object
//      in SQL (raw or quoted: documents."X" / "documents"."X");
//   2. none of them imports @aramo/documents (the template library and its `documents` Prisma client);
//   3. libs/ats-documents' import closure (library level, conservative — the A2 Sign guard's walk) never
//      reaches @aramo/documents or @aramo/documents-runtime.
// Template data reaches the ATS only through documents-service's approved-template contract.

const ROOT = resolve(__dirname, '../../../..');
const SCOPE = ['apps/ats-service/src', 'libs/ats-documents/src', 'libs/talent-evidence/src'] as const;
const DOCUMENTS_SQL_RE = /(?<![A-Za-z0-9_"])"?documents"?\s*\.\s*"[A-Z][A-Za-z]*"/g;
const IMPORT_RE = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]@aramo\/([a-z0-9-]+)['"]/g;
const FORBIDDEN_LIBS = ['documents', 'documents-runtime'] as const;

function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === 'tests' || name === 'node_modules' || name === 'generated') continue;
      out.push(...sourceFiles(p));
    } else if (name.endsWith('.ts') && !name.endsWith('.spec.ts') && !name.endsWith('.test.ts')) {
      out.push(p);
    }
  }
  return out;
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

function documentsSqlRefs(src: string): string[] {
  return [...stripComments(src).matchAll(DOCUMENTS_SQL_RE)].map((m) => m[0]);
}

function importsOf(files: readonly string[], read: (f: string) => string): Set<string> {
  const out = new Set<string>();
  for (const f of files) for (const m of stripComments(read(f)).matchAll(IMPORT_RE)) if (m[1] !== undefined) out.add(m[1]);
  return out;
}

/** lib → the lib that first pulled it in. */
function closure(rootLib: string, libFiles: (lib: string) => string[], read: (f: string) => string): Map<string, string> {
  const via = new Map<string, string>();
  const queue: Array<[string[], string]> = [[libFiles(rootLib), rootLib]];
  while (queue.length > 0) {
    const [files, from] = queue.shift()!;
    for (const lib of importsOf(files, read)) {
      if (via.has(lib) || lib === rootLib) continue;
      via.set(lib, from);
      queue.push([libFiles(lib), lib]);
    }
  }
  return via;
}

const repoRead = (f: string): string => readFileSync(f, 'utf8');
const repoLib = (lib: string): string[] => sourceFiles(resolve(ROOT, 'libs', lib, 'src'));

describe('A3-1 — the ATS reads no `documents` table and never imports the template library', () => {
  it('the SQL matcher is non-vacuous (quoted and unquoted schema forms; ats_documents and comments ignored)', () => {
    expect(documentsSqlRefs('SELECT 1 FROM "documents"."Document" d')).toEqual(['"documents"."Document"']);
    expect(documentsSqlRefs('DELETE FROM documents."DocumentEvent"')).toEqual(['documents."DocumentEvent"']);
    expect(documentsSqlRefs('SELECT 1 FROM ats_documents."Document" JOIN "ats_documents"."DocumentAssociation" a')).toEqual([]);
    expect(documentsSqlRefs('// documents."DocumentType" (comment)\nconst x = 1;')).toEqual([]);
  });

  it('no non-test source of apps/ats-service, libs/ats-documents or libs/talent-evidence names a `documents` table', () => {
    const files = SCOPE.flatMap((d) => sourceFiles(resolve(ROOT, d)));
    expect(files.length).toBeGreaterThan(100);
    const hits = files.flatMap((f) => documentsSqlRefs(repoRead(f)).map((ref) => `${relative(ROOT, f)}: ${ref}`));
    expect(hits).toEqual([]);
  });

  it('no non-test source of those projects imports @aramo/documents', () => {
    const hits = SCOPE.flatMap((d) => sourceFiles(resolve(ROOT, d))).filter((f) => importsOf([f], repoRead).has('documents'));
    expect(hits.map((f) => relative(ROOT, f))).toEqual([]);
  });

  it('libs/ats-documents never reaches @aramo/documents or @aramo/documents-runtime (library-level closure)', () => {
    const via = closure('ats-documents', repoLib, repoRead);
    expect(via.has('documents-contracts')).toBe(true); // non-vacuous: the walk sees its real edges
    expect(FORBIDDEN_LIBS.filter((l) => via.has(l))).toEqual([]);
  });
});

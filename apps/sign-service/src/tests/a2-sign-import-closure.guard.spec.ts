import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

// Aramo-Documents-Service-Amendment-A2-Sign-Fills-Its-Own-Templates-v1_0-LOCKED A2-3 (D-9) / Acceptance 3
// — Aramo Sign's import closure never reaches libs/documents (the Prisma library of the `documents`
// schema), nor @aramo/documents-runtime (which imports it). Sign fills its templates with the
// Prisma-free @aramo/template-fill, @aramo/template-html, @aramo/template-content,
// @aramo/documents-rendering and the shapes in @aramo/documents-contracts.
//
// The walk is CONSERVATIVE (library level): starting from every non-test source of
// apps/sign-service, any `@aramo/<lib>` a non-test source of a reached library imports is reached —
// whether or not the importing file is itself on Sign's path. So a single type import anywhere in a
// reached library fails this spec (that is how InlineFieldRowInput in libs/template-html would have
// pulled libs/documents in).

const ROOT = resolve(__dirname, '../../../..');
const FORBIDDEN = ['documents', 'documents-runtime'] as const;
const IMPORT_RE = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]@aramo\/([a-z0-9-]+)['"]/g;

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

function importsOf(files: readonly string[], read: (f: string) => string): Set<string> {
  const out = new Set<string>();
  for (const f of files) for (const m of stripComments(read(f)).matchAll(IMPORT_RE)) if (m[1] !== undefined) out.add(m[1]);
  return out;
}

/** lib → the lib that first pulled it in ('apps/sign-service' for a direct import). */
function closure(rootFiles: readonly string[], libFiles: (lib: string) => string[], read: (f: string) => string): Map<string, string> {
  const via = new Map<string, string>();
  const queue: Array<[string[], string]> = [[[...rootFiles], 'apps/sign-service']];
  while (queue.length > 0) {
    const [files, from] = queue.shift()!;
    for (const lib of importsOf(files, read)) {
      if (via.has(lib)) continue;
      via.set(lib, from);
      queue.push([libFiles(lib), lib]);
    }
  }
  return via;
}

function chain(via: ReadonlyMap<string, string>, lib: string): string {
  const out = [lib];
  let cur = via.get(lib);
  while (cur !== undefined && cur !== 'apps/sign-service') {
    out.push(cur);
    cur = via.get(cur);
  }
  return [...out, 'apps/sign-service'].join(' <- ');
}

const repoRead = (f: string): string => readFileSync(f, 'utf8');
const repoLib = (lib: string): string[] => sourceFiles(resolve(ROOT, 'libs', lib, 'src'));

describe('A2-3 — Aramo Sign has no import path to libs/documents', () => {
  it('the walk is non-vacuous (a library-level type import two hops away is caught, with its chain)', () => {
    const files: Record<string, string> = {
      'app/a.ts': "import { x } from '@aramo/lib-a';",
      'lib-a/a.ts': "export * from './b.js';\n// import { y } from '@aramo/documents'; (comment only)",
      'lib-a/c.ts': "import type { Row } from '@aramo/lib-b';",
      'lib-b/b.ts': "import type { InlineFieldRowInput } from '@aramo/documents';",
    };
    const read = (f: string): string => files[f] ?? '';
    const libOf = (lib: string): string[] => Object.keys(files).filter((k) => k.startsWith(`${lib}/`));
    const via = closure(['app/a.ts'], libOf, read);
    expect(via.has('documents')).toBe(true);
    expect(chain(via, 'documents')).toBe('documents <- lib-b <- lib-a <- apps/sign-service');
    // A comment mention is not an import.
    expect(closure(['lib-a/a.ts'], () => [], read).has('documents')).toBe(false);
  });

  it('sign-service reaches neither @aramo/documents nor @aramo/documents-runtime', () => {
    const roots = sourceFiles(resolve(ROOT, 'apps/sign-service/src'));
    expect(roots.length).toBeGreaterThan(100);
    const via = closure(roots, repoLib, repoRead);
    // The fill-in libraries ARE on the path (the walk really follows Sign into them).
    for (const lib of ['template-fill', 'template-html', 'template-content', 'documents-rendering', 'documents-contracts']) expect(via.has(lib)).toBe(true);
    const reached = FORBIDDEN.filter((lib) => via.has(lib)).map((lib) => chain(via, lib));
    expect(reached).toEqual([]);
  });
});

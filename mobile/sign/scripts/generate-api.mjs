#!/usr/bin/env node
// Generates the typed API surface for the Aramo Sign mobile app from the repo's
// OpenAPI documents (directive §2 "Shared contracts"):
//   ../../openapi/sign.yaml  -> src/api/generated/sign.ts
//   ../../openapi/auth.yaml  -> src/api/generated/auth.ts
//   ../../openapi/org.yaml, ONLY the native Personal signup paths
//     (/v1/signup/sign/personal/*, Sign Mobile Amendment M-A11 §4; served by org-service since
//     D-7(b) D-5, formerly platform-admin) and the components they reference
//                                   -> src/api/generated/platform-signup.ts
//   ../../openapi/commerce.yaml, ONLY the Sign self-service billing paths (/v1/sign/billing/*,
//     served by commerce-service since COMMERCE-OWNER-1 S4a; moved out of sign.yaml in S4e)
//     and the components they reference -> src/api/generated/sign-billing.ts
//
//   npm run generate:api     regenerate (commit the result)
//   npm run check:api        CI drift check: exit 1 if a checked-in file is stale
//
// Only TYPES are generated; runtime behaviour lives in src/api/*.ts.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import openapiTS, { astToString } from 'openapi-typescript';
import { parse as parseYaml } from 'yaml';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const repo = resolve(root, '..', '..');
const outDir = resolve(root, 'src/api/generated');

const SPECS = [
  { name: 'sign', spec: resolve(repo, 'openapi/sign.yaml') },
  { name: 'auth', spec: resolve(repo, 'openapi/auth.yaml') },
  {
    name: 'platform-signup',
    spec: resolve(repo, 'openapi/org.yaml'),
    pathPrefix: '/v1/signup/sign/personal/',
  },
  {
    name: 'sign-billing',
    spec: resolve(repo, 'openapi/commerce.yaml'),
    pathPrefix: '/v1/sign/billing/',
  },
];

// Keep only the paths under `prefix` and the internal components they reach (transitively).
// External refs (e.g. common.yaml#/…) stay as they are and resolve against the spec's folder.
function prunePaths(doc, prefix) {
  const paths = Object.fromEntries(
    Object.entries(doc.paths ?? {}).filter(([p]) => p.startsWith(prefix)),
  );
  if (Object.keys(paths).length === 0) throw new Error(`no paths under ${prefix}`);
  const keep = new Map();
  const queue = [paths];
  while (queue.length > 0) {
    const node = queue.pop();
    if (Array.isArray(node)) queue.push(...node);
    else if (node !== null && typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        const m =
          k === '$ref' && typeof v === 'string'
            ? v.match(/^#\/components\/([^/]+)\/([^/]+)$/)
            : null;
        if (m) {
          const id = `${m[1]}/${m[2]}`;
          if (!keep.has(id)) {
            const target = doc.components?.[m[1]]?.[m[2]];
            if (target === undefined) throw new Error(`unresolved ${v}`);
            keep.set(id, target);
            queue.push(target);
          }
        } else queue.push(v);
      }
    }
  }
  const components = {};
  for (const [id, value] of [...keep.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const [type, name] = id.split('/');
    components[type] ??= {};
    components[type][name] = value;
  }
  return { openapi: doc.openapi, info: doc.info, paths, components };
}

const check = process.argv.includes('--check');

// The repo's vocabulary gate (scripts/verify-vocabulary.sh) scans mobile/. Shared
// OpenAPI components carry prose that the gate exempts at its source file but not
// in a copy, so any generated doc comment that matches a gated term is dropped.
// The term list is read from the gate itself (never restated here).
async function gatedTermsRegex() {
  const script = await readFile(resolve(repo, 'scripts/verify-vocabulary.sh'), 'utf8');
  const block = script.match(/TIER2_TERMS_REGEX=\(([\s\S]*?)\n\)/);
  if (!block) throw new Error('TIER2_TERMS_REGEX not found in scripts/verify-vocabulary.sh');
  const patterns = [...block[1].matchAll(/"[^:"]+:([^"]+)"/g)].map((m) =>
    m[1].replace(/\\\\/g, '\\'),
  );
  if (patterns.length === 0) throw new Error('no gated terms parsed');
  return new RegExp(patterns.join('|'), 'i');
}

function dropGatedComments(source, gated) {
  const lines = source.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trimStart().startsWith('/**')) {
      let end = i;
      while (end < lines.length && !lines[end].includes('*/')) end += 1;
      const blockLines = lines.slice(i, end + 1);
      if (!gated.test(blockLines.join('\n'))) out.push(...blockLines);
      i = end;
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

async function render({ name, spec, pathPrefix }, gated) {
  const input =
    pathPrefix === undefined
      ? pathToFileURL(spec)
      : prunePaths(parseYaml(await readFile(spec, 'utf8')), pathPrefix);
  const ast = await openapiTS(input, {
    // Stable output: no timestamps, alphabetical enums untouched, readonly off.
    alphabetize: false,
    exportType: false,
    ...(pathPrefix === undefined ? {} : { cwd: pathToFileURL(spec) }),
  });
  const source = relative(root, spec) + (pathPrefix === undefined ? '' : ` (paths ${pathPrefix}*)`);
  const header =
    '/* eslint-disable */\n' +
    `// GENERATED by scripts/generate-api.mjs from ${source}. Do not edit.\n` +
    '// Regenerate with `npm run generate:api`.\n\n';
  return {
    name,
    file: resolve(outDir, `${name}.ts`),
    source: header + dropGatedComments(astToString(ast), gated),
  };
}

const gated = await gatedTermsRegex();
const results = await Promise.all(SPECS.map((s) => render(s, gated)));
let stale = 0;
await mkdir(outDir, { recursive: true });
for (const r of results) {
  if (check) {
    const current = await readFile(r.file, 'utf8').catch(() => '');
    if (current !== r.source) {
      stale += 1;
      console.error(`stale: ${relative(root, r.file)} (run npm run generate:api)`);
    }
  } else {
    await writeFile(r.file, r.source);
    console.log(`wrote ${relative(root, r.file)}`);
  }
}
if (check) {
  if (stale > 0) process.exit(1);
  console.log(`generated API types are current (${results.length} files)`);
}

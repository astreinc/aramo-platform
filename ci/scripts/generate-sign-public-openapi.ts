// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-8 — the public Sign API reference.
//
// openapi/sign-public.yaml is DERIVED from openapi/sign.yaml: the operations tagged `platform`
// (the token endpoint, revocation and /v1/sign/api/*), the top-level `webhooks` (the public
// event payload), and only the components they reference. Internal service-to-service paths
// are never published. The derived file must not reference openapi/common.yaml (exempt from
// the vocabulary scan), so everything it publishes is scanned.
//
//   node --import jiti/register ci/scripts/generate-sign-public-openapi.ts          writes the file
//   node --import jiti/register ci/scripts/generate-sign-public-openapi.ts --check  fails on drift

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

const ROOT = resolve(process.cwd());
const SOURCE = resolve(ROOT, 'openapi', 'sign.yaml');
const TARGET = resolve(ROOT, 'openapi', 'sign-public.yaml');
// R-8 — the same reference served by the web app at sign.aramo.ai/developers/.
const WEB_YAML = resolve(ROOT, 'apps', 'sign-web', 'public', 'developers', 'openapi.yaml');
const WEB_OPERATIONS = resolve(ROOT, 'apps', 'sign-web', 'public', 'developers', 'operations.json');
// MCP Phase 2 (R-14) — the MCP tools, generated from the one tool module.
const WEB_MCP_TOOLS = resolve(ROOT, 'apps', 'sign-web', 'public', 'developers', 'mcp-tools.json');
const PUBLIC_TAG = 'platform';
const METHODS = ['get', 'put', 'post', 'patch', 'delete'] as const;

type Json = Record<string, unknown>;

function refsIn(node: unknown, out: Set<string>): void {
  if (Array.isArray(node)) {
    for (const n of node) refsIn(n, out);
  } else if (node !== null && typeof node === 'object') {
    for (const [k, v] of Object.entries(node as Json)) {
      if (k === '$ref' && typeof v === 'string') out.add(v);
      else refsIn(v, out);
    }
  }
}

export function derive(source: Json): Json {
  const paths: Json = {};
  for (const [path, item] of Object.entries((source['paths'] ?? {}) as Record<string, Json>)) {
    const kept: Json = {};
    for (const m of METHODS) {
      const op = item[m] as Json | undefined;
      if (op !== undefined && Array.isArray(op['tags']) && (op['tags'] as string[]).includes(PUBLIC_TAG)) kept[m] = op;
    }
    if (Object.keys(kept).length > 0) paths[path] = { ...(item['parameters'] !== undefined ? { parameters: item['parameters'] } : {}), ...kept };
  }
  const webhooks = (source['webhooks'] ?? {}) as Json;

  // The transitive closure of local component references.
  const components = (source['components'] ?? {}) as Record<string, Json>;
  const wanted = new Set<string>();
  refsIn({ paths, webhooks }, wanted);
  const external = [...wanted].filter((r) => !r.startsWith('#/'));
  if (external.length > 0) throw new Error(`the public API must not reference other files: ${external.join(', ')}`);
  const picked: Record<string, Json> = {};
  const queue = [...wanted];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const ref = queue.shift() as string;
    if (seen.has(ref)) continue;
    seen.add(ref);
    const m = /^#\/components\/([^/]+)\/(.+)$/.exec(ref);
    if (m === null) continue;
    const [, section, name] = m as unknown as [string, string, string];
    const def = components[section]?.[name];
    if (def === undefined) throw new Error(`unresolved reference ${ref}`);
    (picked[section] ??= {})[name] = def;
    const more = new Set<string>();
    refsIn(def, more);
    for (const r of more) {
      if (!r.startsWith('#/')) throw new Error(`the public API must not reference other files: ${r}`);
      queue.push(r);
    }
  }
  const schemes = (components['securitySchemes'] ?? {}) as Json;
  picked['securitySchemes'] = { signApiToken: schemes['signApiToken'] };
  const sorted: Json = {};
  for (const section of Object.keys(picked).sort()) {
    const entries = picked[section] as Json;
    sorted[section] = Object.fromEntries(Object.keys(entries).sort().map((k) => [k, entries[k]]));
  }
  return {
    openapi: source['openapi'],
    info: {
      title: 'Aramo Sign API',
      version: (source['info'] as Json | undefined)?.['version'] ?? '1.0.0',
      description:
        'The public Aramo Sign API: OAuth 2.0 tokens (client credentials; authorization code with PKCE for apps acting as a user), envelopes, templates and signed webhooks. Generated from openapi/sign.yaml — do not edit by hand.',
    },
    servers: [{ url: 'https://sign.aramo.ai' }],
    tags: [{ name: PUBLIC_TAG, description: 'The Aramo Sign API.' }],
    paths,
    webhooks,
    components: sorted,
  };
}

export function operations(doc: Json): { method: string; path: string; summary: string }[] {
  const out: { method: string; path: string; summary: string }[] = [];
  for (const [path, item] of Object.entries((doc['paths'] ?? {}) as Record<string, Json>)) {
    for (const m of METHODS) {
      const op = item[m] as Json | undefined;
      if (op !== undefined) out.push({ method: m.toUpperCase(), path, summary: String(op['summary'] ?? '') });
    }
  }
  return out;
}

async function mcpTools(): Promise<string> {
  const mod = (await import(resolve(ROOT, 'apps', 'sign-service', 'src', 'app', 'mcp', 'mcp-tools.ts'))) as {
    MCP_TOOLS: readonly { name: string; title: string; description: string; destructive: boolean }[];
  };
  const tools = mod.MCP_TOOLS.map((t) => ({ name: t.name, title: t.title, description: t.description, asks_first: t.destructive }));
  return `${JSON.stringify(tools, null, 2)}\n`;
}

function render(): { yaml: string; ops: string } {
  const source = parseYaml(readFileSync(SOURCE, 'utf8')) as Json;
  const doc = derive(source);
  return {
    yaml: `# GENERATED by ci/scripts/generate-sign-public-openapi.ts from openapi/sign.yaml — do not edit.\n${stringifyYaml(doc, { lineWidth: 0 })}`,
    ops: `${JSON.stringify(operations(doc), null, 2)}\n`,
  };
}

const read = (p: string): string => {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return '';
  }
};

if ((process.argv[1] ?? '').endsWith('generate-sign-public-openapi.ts')) {
  const out = render();
  const files: [string, string][] = [
    [TARGET, out.yaml],
    [WEB_YAML, out.yaml],
    [WEB_OPERATIONS, out.ops],
    [WEB_MCP_TOOLS, await mcpTools()],
  ];
  if (process.argv.includes('--check')) {
    const stale = files.filter(([p, body]) => read(p) !== body).map(([p]) => p.slice(ROOT.length + 1));
    if (stale.length > 0) {
      console.error(`out of date: ${stale.join(', ')} — run npm run openapi:sign-public`);
      process.exit(1);
    }
    console.log(`sign-public openapi: current (${files.length} files)`);
  } else {
    mkdirSync(dirname(WEB_YAML), { recursive: true });
    for (const [p, body] of files) writeFileSync(p, body);
    console.log(`wrote ${files.length} files`);
  }
}

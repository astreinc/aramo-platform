// Front-Door (Ruling 6) — the deploy-path wall for nginx front-door conf
// semantics. Modeled on the refusal-check family. Asserts, against the template
// and compose AS TEXT, the walls that keep the nginx front door faithful to the
// retired front door's three host classes (ADR-0023), plus the post-flip
// front-door invariant.
//
// Assertions:
//   (a) the webhook route literal from apps/ats-service/src/webhooks/indeed-apply.constants.ts
//       appears in the TENANT block as an exact-match location with
//       `client_max_body_size 3m` — constant/conf parity, both read fresh here.
//   (b) the ADMIN server block contains NO `/v1` location token (R14 negative control).
//   (c) the PORTAL block's only `/v1` location is `/v1/portal/`.
//   (d) all four Ruling-3 header lines are present in each proxied (443) server block.
//   (e) the certbot issuance documentation is WILDCARD-ONLY (contains `-d '*.aramo.ai'`,
//       NOT a bare `-d aramo.ai`) per Ruling 4 / PR-0b R4.
//   (f') post-flip front-door invariant (PR-3, inverting PR-2's inertness (f)):
//       nginx is the live front door — it HAS ports 80/443, NO `profiles:` entry
//       remains anywhere in compose, and no retired-front-door service exists.
//   (g) compose top-level `name: aramo-singlebox` is present (E17 — the pinned
//       project name that kills the directory-name default-project collision).
//   (h) all four NGINX_* entries use the `${VAR:-default}` shape with EXACTLY the
//       Ruling-1 defaults (E19 — always-defined so envsubst never leaves a literal).
//   (i) the nginx command chains through `/docker-entrypoint.sh nginx` (E18 — the
//       inner exec must re-enter the image entrypoint so the template renders).
//   (j) D-ORG-2 T1 topology on the TENANT host: `location /ats/` aliases /srv/ats/
//       with an `/ats/index.html` fallback (ATS deep links + refresh), and the
//       catch-all `location /` roots /srv/home with an `/index.html` fallback
//       (App Home + `/org/*`). The tenant catch-all must NOT root /srv/ats any
//       more (the ATS app never owns the product-neutral host root, §3.A).
//   (k) the Sign host's EXACT /v1 location map (incl. /v1/sign/me/, Aramo Sign Mobile).
//   Aramo Sign Mobile (Native Application Implementation Directive v1.0 LOCKED §4 B-13,
//   §9, §12.12; Amendments M-A1, M-A2 §3):
//   (n) every Sign-host location in SIGN_LIMITS carries `limit_req` in its named zone.
//   (o) `/auth/native/` proxies to auth-service with a body cap.
//   (p) every referenced limit_req zone is defined; refusals are 429.
//   (q) `= /.well-known/apple-app-site-association` and `= /.well-known/assetlinks.json`
//       are exact, application/json, served from the rendered dir, 404 when absent (no
//       redirect / proxy / SPA fallback), cacheable, nosniff; Sign host only.
//   (r) the render wiring: the Dockerfile installs the dedicated entrypoint step, the
//       envsubst filter stays ^NGINX_, the template never references ${SIGN_*}, compose
//       passes the three SIGN_* vars defaulted empty.
//   (s) the render step's behaviour, executed under sh: unset / malformed input ⇒ valid
//       associate-nothing JSON; valid input ⇒ exactly the three M-A2 §3.1 paths.
//   (t) `/v1/sign/sender/` sets `gzip off`: nginx turns a compressed response's strong
//       ETag into a weak W/"..." one, which sign-service refuses as If-Match (M-A3 §6).
//   (y) Phase 3 (LOCKED) R-1 / R-3 — the organization Microsoft 365 connection: on the tenant AND
//       the Sign host, `= /v1/org/microsoft` and `/v1/org/microsoft/` proxy to aramo_org in the
//       org_admin edge zone; on the Sign host the fixed callback `= /v1/org/microsoft/callback`
//       proxies to aramo_org with `error_log … crit`; no location ever proxies /internal/.
//   (z) Aramo-Documents-Service-Directive-v1_0-LOCKED R-7 (Phase 4a) — the template routes go to
//       documents-service: the tenant host's `/v1/document-templates`, `/v1/document-types` and
//       the template version-write regex (2m), and the admin host's six template locations (the
//       fixed-form PDF and Word import regexes at 15m, the version-write regex at 2m, the
//       document-templates / template-variables / document-types prefixes) proxy to
//       aramo_documents with the SAME limits they had; the Aramo Sign template S2S family
//       (`/v1/documents/esign/`) has no public location (the tenant host refuses it, 404); no
//       other location (and no other host) proxies aramo_documents — /v1/documents* stays ATS.
//   (u) the session-less vendor webhooks (SIGN_VENDOR_WEBHOOKS) are proxied with the body
//       untouched — no proxy_set_body, no sub_filter, no rewrite — because sign-service checks
//       each vendor's signature over the raw bytes (Remaining-Work Directive §3 B1, B5).
//
// Negative tests: `--self-test` (also run before every default run) mutates the real
// repo text once per rule above and requires that rule to fire. Set
// FRONTDOOR_SELFTEST_VERBOSE=1 to print each mutation's violations.
//
// PATH-COUPLING (standing lesson): this script references files by literal path.
// Any future move of deploy/nginx/** or the constants file must grep for it.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const ROOT = resolve(__dirname, '../..');
const R = (p: string): string => resolve(ROOT, p);

const CONSTANTS = 'apps/ats-service/src/webhooks/indeed-apply.constants.ts';
const TEMPLATE = 'deploy/nginx/templates/aramo.conf.template';
const COMPOSE = 'docker-compose.prod.yml';
const NGINX_CONF = 'deploy/nginx/nginx.conf';
const DOCKERFILE = 'deploy/nginx/Dockerfile';
// Aramo Sign Mobile — the app-association render step (M-A2 §3.2).
const RENDER_SCRIPT = 'deploy/nginx/app-links/render-app-links.sh';
const APP_LINKS_DIR = '/etc/nginx/aramo-app-links';
const ENTRYPOINT_STEP = '/docker-entrypoint.d/40-aramo-app-links.sh';
const APP_LINK_ENV = ['SIGN_IOS_APP_ID', 'SIGN_ANDROID_PACKAGE', 'SIGN_ANDROID_CERT_SHA256S'];
// M-A2 §3.1 — the ONLY paths the app claims on the Sign host.
const AASA_PATHS = ['/s/*', '/d/*', '/auth/native/callback'];

const HEADER_LINES = [
  'proxy_set_header Host',
  'proxy_set_header X-Forwarded-For',
  'proxy_set_header X-Forwarded-Host',
  'proxy_set_header X-Forwarded-Proto',
];

// (n) Sign-host location → its limit_req zone (directive §4 B-13, §9, §12.12).
const SIGN_LIMITS = new Map<string, string>([
  ['/v1/sign/signing/', 'sign_guest'],
  ['/v1/sign/report', 'sign_report'],
  // Aramo-Sign-Forms-1-Directive-v1_0-LOCKED R-7 — the public form steps (page, start, verify).
  ['/v1/sign/forms/public/', 'sign_form'],
  // Aramo-Sign-Mobile-Amendment-M-A7 §3.3 — public privacy requests (/delete-account).
  ['/v1/sign/privacy-requests/', 'sign_report'],
  ['/v1/signup/sign/', 'sign_signup'],
  ['/v1/domain-verification/delegate', 'domain_delegate'],
  ['/v1/sign/sender/', 'sign_workspace'],
  ['/v1/sign/billing/', 'sign_workspace'],
  // Aramo Sign 1.14 — the Stripe Connect webhook (payments collected for organizations).
  ['/v1/sign/payments/webhook/', 'sign_workspace'],
  // Remaining-Work Directive §3 B1 / B5 — the WhatsApp, inbound-SMS and Stripe Identity webhooks.
  ['/v1/sign/messaging/whatsapp/webhook', 'sign_workspace'],
  ['/v1/sign/messaging/sms/inbound/', 'sign_workspace'],
  ['/v1/sign/identity-verification/webhook/', 'sign_workspace'],
  ['/v1/sign/inbox', 'sign_workspace'],
  ['/v1/sign/legal/', 'sign_workspace'],
  ['/v1/sign/account/', 'sign_workspace'],
  ['/v1/sign/me/', 'sign_workspace'],
  // Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-5 / R-9 — the public Sign API.
  ['/v1/sign/oauth/', 'sign_api'],
  ['/v1/sign/api/', 'sign_api'],
  // Aramo-Sign-MCP-Phase-2-Directive-v1_0-LOCKED R-1, R-3, R-12 — the MCP endpoint and OAuth discovery.
  ['= /mcp', 'sign_mcp'],
  // Phase 3 (LOCKED) R-1 — the organization Microsoft 365 connection (org-service).
  ['= /v1/org/microsoft', 'org_admin'],
  ['/v1/org/microsoft/', 'org_admin'],
  ['= /v1/org/microsoft/callback', 'org_admin'],
  ['= /.well-known/oauth-protected-resource', 'sign_api'],
  ['= /.well-known/oauth-protected-resource/mcp', 'sign_api'],
  ['= /.well-known/oauth-authorization-server', 'sign_api'],
  ['/auth/', 'sign_auth'],
  ['/auth/native/', 'sign_native_auth'],
]);

// (u) the session-less vendor webhook locations: the raw body must reach sign-service unchanged.
const SIGN_VENDOR_WEBHOOKS = ['/v1/sign/payments/webhook/', '/v1/sign/messaging/whatsapp/webhook', '/v1/sign/messaging/sms/inbound/', '/v1/sign/identity-verification/webhook/'];

interface Issue {
  where: string;
  reason: string;
}

// Extract the balanced-brace body of each `server { … }` block, tagged by which
// NGINX_*_SERVER_NAME (or the port-80 default) it declares.
function serverBlocks(template: string): Array<{ tag: string; body: string }> {
  const out: Array<{ tag: string; body: string }> = [];
  let i = 0;
  while (true) {
    const start = template.indexOf('server {', i);
    if (start === -1) break;
    let depth = 0;
    let j = template.indexOf('{', start);
    const bodyStart = j + 1;
    for (; j < template.length; j++) {
      if (template[j] === '{') depth++;
      else if (template[j] === '}') {
        depth--;
        if (depth === 0) break;
      }
    }
    const body = template.slice(bodyStart, j);
    let tag = 'unknown';
    if (body.includes('${NGINX_TENANT_SERVER_NAME}')) tag = 'tenant';
    else if (body.includes('${NGINX_ADMIN_SERVER_NAME}')) tag = 'admin';
    else if (body.includes('${NGINX_PORTAL_SERVER_NAME}')) tag = 'portal';
    else if (body.includes('${NGINX_SIGN_SERVER_NAME}')) tag = 'sign';
    else if (body.includes('${NGINX_AUTH_SERVER_NAME}')) tag = 'relay';
    else if (/listen\s+80\b/.test(body)) tag = 'port80';
    out.push({ tag, body });
    i = j + 1;
  }
  return out;
}

// Extract the balanced-brace body of the first `location <header> {` in a block.
function locationBody(blockBody: string, header: string): string | null {
  const idx = blockBody.indexOf(header);
  if (idx === -1) return null;
  const braceStart = blockBody.indexOf('{', idx);
  if (braceStart === -1) return null;
  let depth = 0;
  let k = braceStart;
  for (; k < blockBody.length; k++) {
    if (blockBody[k] === '{') depth++;
    else if (blockBody[k] === '}') {
      depth--;
      if (depth === 0) break;
    }
  }
  return blockBody.slice(braceStart, k);
}

// Like locationBody, but the header must be EXACTLY `location <spec> {` — so
// `/auth/` never resolves to `/auth/native/` (or any longer prefix) by accident.
// Phase 3 (LOCKED) M-6 — the organization routes the tenant host sends to org-service.
const TENANT_ORG_LOCATIONS: readonly string[] = [
  '/v1/tenant/users',
  '/v1/tenant/domain-verification',
  '/v1/domain-verification/delegate',
  '/v1/tenant/subdomain',
  '/v1/tenant/profile',
  '/v1/tenant/sites',
  '/v1/tenant/roles-catalog',
  '/v1/tenant/audit-events',
  '= /v1/teams',
  '~ ^/v1/teams/[^/]+/members(/[^/]+)?$',
  '/v1/management/edges',
  '= /v1/invitations/accept',
  // Phase 3 (LOCKED) R-1 — the organization Microsoft 365 connection.
  '= /v1/org/microsoft',
  '/v1/org/microsoft/',
];

// Aramo-Documents-Service-Directive-v1_0-LOCKED R-7 (Phase 4a) — the template locations documents-service
// serves, with the body cap each carried before the move (null = the server default /v1/ gave it).
const TENANT_DOCUMENTS_LOCATIONS: ReadonlyArray<readonly [string, string | null]> = [
  ['~ ^/v1/document-templates/([^/]+/versions|versions/[^/]+)/?$', '2m'],
  ['/v1/document-templates', null],
  ['/v1/document-types', null],
];
const ADMIN_DOCUMENTS_LOCATIONS: ReadonlyArray<readonly [string, string | null]> = [
  ['~ ^/platform/document-templates/versions/[^/]+/fixed-form/pdf$', '15m'],
  ['~ ^/platform/document-templates/[^/]+/versions/import$', '15m'],
  ['~ ^/platform/document-templates/([^/]+/versions|versions/[^/]+)/?$', '2m'],
  ['/platform/document-templates', null],
  ['/platform/template-variables', null],
  ['/platform/document-types', null],
];

function exactLocationBody(blockBody: string, spec: string): string | null {
  const esc = spec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`location\\s+${esc}\\s*\\{`).exec(blockBody);
  if (m === null) return null;
  return locationBody(blockBody.slice(m.index), 'location');
}

function parseWebhookRoute(constantsSrc: string): string | null {
  const m = constantsSrc.match(
    /INDEED_APPLY_WEBHOOK_ROUTE\s*=\s*'([^']+)'/,
  );
  return m ? m[1] : null;
}

// Everything the wall reads, as TEXT. The self-test feeds mutated copies of these
// through the same checks (negative tests), so every check reads only from here.
interface Inputs {
  constantsSrc: string;
  template: string;
  compose: string;
  nginxConf: string;
  dockerfile: string;
  renderScript: string;
}

function readRepoInputs(): Inputs {
  return {
    constantsSrc: readFileSync(R(CONSTANTS), 'utf8'),
    template: readFileSync(R(TEMPLATE), 'utf8'),
    compose: readFileSync(R(COMPOSE), 'utf8'),
    nginxConf: readFileSync(R(NGINX_CONF), 'utf8'),
    dockerfile: readFileSync(R(DOCKERFILE), 'utf8'),
    renderScript: readFileSync(R(RENDER_SCRIPT), 'utf8'),
  };
}

function checkRepo(inputs: Inputs = readRepoInputs()): Issue[] {
  const issues: Issue[] = [];
  const { constantsSrc, template, compose, nginxConf } = inputs;
  // (w) FRONTDOOR-RESOLVE-1 (LOCKED 7e086818) — nginx re-resolves every backend through
  // Docker DNS, so a recreated container's new IP is picked up without a reload: exactly
  // the seven upstream groups (Phase 3 LOCKED R-1 adds aramo_org, documents R-1 aramo_documents,
  // COMMERCE-OWNER-1 R-1 aramo_commerce), each `zone` +
  // `server <svc>:<port> resolve;`, the Docker DNS
  // resolver at http level, every proxy_pass targeting a group (no literal host:port, no
  // URI part), and the exact nginx image pin (`resolve` needs open-source nginx >= 1.27.3).
  {
    const GROUPS: Array<[string, string]> = [
      ['aramo_ats', 'ats-service:3000'],
      ['aramo_auth', 'auth-service:3001'],
      ['aramo_platform_admin', 'platform-admin:3002'],
      ['aramo_sign', 'sign-service:3003'],
      ['aramo_org', 'org-service:3005'],
      // Aramo-Documents-Service-Directive-v1_0-LOCKED R-1 / R-7 — the sixth group.
      ['aramo_documents', 'documents-service:3006'],
      // COMMERCE-OWNER-1 (LOCKED bddec0fe) R-1 / S1 — the seventh group (its locations land in S4, R-6).
      ['aramo_commerce', 'commerce-service:3007'],
    ];
    const declared = [...template.matchAll(/^upstream\s+([A-Za-z0-9_]+)\s*\{([^}]*)\}/gm)];
    const names = declared.map((m) => m[1]).sort();
    if (names.join('|') !== GROUPS.map(([g]) => g).sort().join('|')) {
      issues.push({ where: TEMPLATE, reason: `(w) the upstream groups must be exactly ${GROUPS.map(([g]) => g).join(', ')} (found: ${names.join(', ') || 'none'})` });
    }
    for (const [group, server] of GROUPS) {
      const body = declared.find((m) => m[1] === group)?.[2] ?? '';
      if (!new RegExp(`\\bzone\\s+${group}\\s+\\d+k;`).test(body)) issues.push({ where: TEMPLATE, reason: `(w) upstream ${group} must declare its shared-memory zone` });
      if (!body.includes(`server ${server} resolve;`)) issues.push({ where: TEMPLATE, reason: `(w) upstream ${group} must be exactly \`server ${server} resolve;\`` });
    }
    if (!/^resolver\s+127\.0\.0\.11\s+valid=10s\s+ipv6=off;/m.test(template)) issues.push({ where: TEMPLATE, reason: '(w) the Docker DNS resolver (resolver 127.0.0.11 valid=10s ipv6=off;) must be declared at http level' });
    for (const m of template.matchAll(/^\s*proxy_pass\s+([^;\n]+);/gm)) {
      const target = (m[1] ?? '').trim();
      if (!GROUPS.some(([g]) => target === `http://${g}`)) issues.push({ where: TEMPLATE, reason: `(w) every proxy_pass must target an upstream group with no URI part (found: proxy_pass ${target})` });
    }
    const froms = [...inputs.dockerfile.matchAll(/^FROM\s+nginx:(\S+)/gm)].map((m) => m[1]);
    if (froms.length === 0 || froms.some((t) => t !== '1.30.8-alpine')) issues.push({ where: DOCKERFILE, reason: `(w) every nginx stage must be pinned to nginx:1.30.8-alpine (found: ${froms.join(', ') || 'none'})` });
  }
  // (m) ES-module assets (.mjs, e.g. the pdf.js worker) must be served as JavaScript:
  // the host sends `nosniff`, so an octet-stream .mjs is refused by the browser.
  if (!/types\s*\{[^}]*application\/javascript\s+[^;]*\bmjs\b[^;]*;/.test(nginxConf)) {
    issues.push({ where: 'deploy/nginx/nginx.conf', reason: '(m) .mjs must map to application/javascript (types { application/javascript mjs; })' });
  }

  const blocks = serverBlocks(template);
  const tenant = blocks.find((b) => b.tag === 'tenant');
  const admin = blocks.find((b) => b.tag === 'admin');
  const portal = blocks.find((b) => b.tag === 'portal');
  const sign = blocks.find((b) => b.tag === 'sign');
  // Every proxied 443 block carries the four forwarding headers and the /auth/
  // buffer tuning.
  const ssl = blocks.filter((b) => ['tenant', 'admin', 'portal', 'sign', 'relay'].includes(b.tag));
  const sslAuth = blocks.filter((b) => ['tenant', 'admin', 'portal', 'sign', 'relay'].includes(b.tag));
  const relay = blocks.find((b) => b.tag === 'relay');

  if (!tenant || !admin || !portal || !sign) {
    issues.push({ where: TEMPLATE, reason: 'missing one of tenant/admin/portal/sign server blocks' });
    return issues;
  }

  // (x) Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED M-6 — the tenant host sends the
  // organization administration to org-service: each of these locations exists and proxies to
  // aramo_org (ats-service keeps /v1/ and everything else, e.g. /v1/tenant/settings).
  for (const path of TENANT_ORG_LOCATIONS) {
    const loc = exactLocationBody(tenant.body, path);
    if (loc === null) issues.push({ where: TEMPLATE, reason: `(x) tenant host must route ${path} to org-service (location missing)` });
    else if (!loc.includes('proxy_pass http://aramo_org;')) issues.push({ where: TEMPLATE, reason: `(x) tenant host ${path} must proxy_pass to aramo_org` });
  }
  if (/location\s+\/v1\/tenant\/settings\b[^{]*\{[^}]*aramo_org/.test(tenant.body)) issues.push({ where: TEMPLATE, reason: '(x) /v1/tenant/settings stays with ats-service' });

  // (z) Aramo-Documents-Service-Directive-v1_0-LOCKED R-7 (Phase 4a) — the template routes.
  for (const [host, body, specs] of [['tenant', tenant.body, TENANT_DOCUMENTS_LOCATIONS], ['admin', admin.body, ADMIN_DOCUMENTS_LOCATIONS]] as const) {
    for (const [spec, cap] of specs) {
      const loc = exactLocationBody(body, spec);
      if (loc === null) {
        issues.push({ where: TEMPLATE, reason: `(z) ${host} host must route ${spec} to documents-service (location missing)` });
        continue;
      }
      if (!loc.includes('proxy_pass http://aramo_documents;')) issues.push({ where: TEMPLATE, reason: `(z) ${host} host ${spec} must proxy_pass to aramo_documents` });
      const found = /client_max_body_size\s+(\S+);/.exec(loc)?.[1] ?? null;
      if (found !== cap) issues.push({ where: TEMPLATE, reason: `(z) ${host} host ${spec} must keep client_max_body_size ${cap ?? '(server default)'} (found: ${found ?? '(server default)'})` });
    }
    const routed = [...body.matchAll(/^\s*location\s+([^{\n]+?)\s*\{[^}]*proxy_pass\s+http:\/\/aramo_documents;/gm)].map((m) => (m[1] ?? '').trim());
    for (const r of routed) {
      if (!specs.some(([spec]) => spec === r)) issues.push({ where: TEMPLATE, reason: `(z) ${host} host proxies an unlisted location to aramo_documents: ${r}` });
    }
  }
  {
    const s2s = exactLocationBody(tenant.body, '^~ /v1/documents/esign/');
    if (s2s === null || !/return\s+404;/.test(s2s) || /proxy_pass/.test(s2s)) {
      issues.push({ where: TEMPLATE, reason: '(z) the Aramo Sign template S2S routes (/v1/documents/esign/) must have no public location: the tenant host returns 404 for ^~ /v1/documents/esign/' });
    }
    for (const b of blocks.filter((x) => x.tag !== 'tenant' && x.tag !== 'admin')) {
      if (/proxy_pass\s+http:\/\/aramo_documents;/.test(b.body)) issues.push({ where: TEMPLATE, reason: `(z) the ${b.tag} host must not proxy aramo_documents (documents-service is reached on the tenant / admin hosts and the private network only)` });
    }
  }

  // (y) Phase 3 (LOCKED) R-1 / R-3 — the organization Microsoft 365 connection.
  for (const [host, body] of [['tenant', tenant.body], ['sign', sign.body]] as const) {
    for (const spec of ['= /v1/org/microsoft', '/v1/org/microsoft/']) {
      const loc = exactLocationBody(body, spec) ?? '';
      if (!loc.includes('proxy_pass http://aramo_org;')) issues.push({ where: TEMPLATE, reason: `(y) ${host} host ${spec} must proxy_pass to aramo_org` });
      if (!/limit_req\s+zone=org_admin\s+burst=\d+\s+nodelay;/.test(loc)) issues.push({ where: TEMPLATE, reason: `(y) ${host} host ${spec} must be rate-limited in zone org_admin` });
    }
  }
  {
    const cb = exactLocationBody(sign.body, '= /v1/org/microsoft/callback') ?? '';
    if (!cb.includes('proxy_pass http://aramo_org;')) issues.push({ where: TEMPLATE, reason: '(y) sign host = /v1/org/microsoft/callback must proxy_pass to aramo_org' });
    if (!/error_log\s+\S+\s+crit;/.test(cb)) issues.push({ where: TEMPLATE, reason: '(y) the Microsoft callback must log at crit only (?code= is a credential)' });
  }
  if (!/limit_req_zone\s+\$binary_remote_addr\s+zone=org_admin:/.test(template)) issues.push({ where: TEMPLATE, reason: '(y) the org_admin limit_req_zone definition is missing' });
  if (/location\s+[=~^]*\s*\/internal\b/.test(template)) issues.push({ where: TEMPLATE, reason: '(y) no location may expose /internal/' });
  // /v1/teams/{id}/clients is ATS (libs/company D4a): a /v1/teams PREFIX to org-service would take it.
  if (/location\s+\/v1\/teams\s*\{/.test(tenant.body)) issues.push({ where: TEMPLATE, reason: '(x) no /v1/teams prefix location: /v1/teams/{id}/clients stays with ats-service' });

  // (v) AUTH-SIGNIN-1 Amendment A1 (LOCKED) — the central sign-in relay host exists and
  // serves ONLY /auth/ (to auth-service, rate-limited) plus a 404 for everything else:
  // no /v1, no SPA root, no tenant data. It holds no session.
  if (!relay) {
    issues.push({ where: TEMPLATE, reason: '(v) the central sign-in relay block (server_name ${NGINX_AUTH_SERVER_NAME}) is missing' });
  } else {
    const relayLocations = [...relay.body.matchAll(/location\s+([=~^]*\s*[^\s{]+)\s*\{/g)].map((m) => (m[1] ?? '').replace(/\s+/g, ' ').trim()).sort();
    if (relayLocations.join('|') !== ['/', '/auth/'].join('|')) {
      issues.push({ where: TEMPLATE, reason: `(v) the relay block must have exactly the locations /auth/ and / (found: ${relayLocations.join(', ') || 'none'})` });
    }
    const relayAuth = exactLocationBody(relay.body, '/auth/') ?? '';
    if (!relayAuth.includes('proxy_pass http://aramo_auth;')) issues.push({ where: TEMPLATE, reason: '(v) the relay /auth/ must proxy_pass to aramo_auth' });
    if (!/limit_req\s+zone=sign_auth\s+burst=\d+\s+nodelay;/.test(relayAuth)) issues.push({ where: TEMPLATE, reason: '(v) the relay /auth/ must be rate-limited (zone=sign_auth)' });
    if (!/return\s+404;/.test(exactLocationBody(relay.body, '/') ?? '')) issues.push({ where: TEMPLATE, reason: '(v) the relay root must return 404' });
    if (/proxy_pass\s+http:\/\/(aramo_ats|aramo_sign|aramo_platform_admin|aramo_org|aramo_documents)\b/.test(relay.body) || /\broot\s+\/srv\//.test(relay.body)) {
      issues.push({ where: TEMPLATE, reason: '(v) the relay block must not proxy an app API or serve an SPA' });
    }
  }

  // (k) Sign Unified Product S-2 (Aramo-Sign-Unified-Product-Permission-Contract-
  // Platform-API-Directive-v1_0-LOCKED §4.1) — ONE Aramo Sign host. The sign block's
  // /v1 locations are EXACTLY: guest signing, the authenticated sender zone,
  // self-service billing and the recipient inbox (S-7) (sign-service), and public
  // signup (org-service since D-7(b) D-5) — plus the Domain-Enforcement P3 (LOCKED) §4 named
  // exception: the domain-verification routes and the delegate link (apps/ats-service).
  // Nothing else of apps/ats-service, never the internal envelopes surface. Guest signing and signup
  // are rate-limited; the SPA is /srv/sign; security headers are set host-wide and
  // the guest pages carry their own stricter, uncached policy.
  const SIGN_V1 = new Map<string, string>([
    ['/v1/sign/signing/', 'aramo_sign'],
    ['/v1/sign/sender/', 'aramo_sign'],
    // Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-9 — the Sign API and its OAuth endpoints.
    ['/v1/sign/oauth/', 'aramo_sign'],
    ['/v1/sign/api/', 'aramo_sign'],
    ['/v1/sign/billing/', 'aramo_commerce'], // COMMERCE-OWNER-1 S4a (R-6) — the billing routes and webhooks are commerce-service's
    // Aramo Sign 1.14 — the Stripe Connect webhook (session-less; signature-verified).
    ['/v1/sign/payments/webhook/', 'aramo_sign'],
    // Remaining-Work Directive §3 B1 — the Meta WhatsApp webhook and the Stripe Identity webhook;
    // §3 B5 — inbound SMS STOP through Amazon SNS (all session-less; signature-verified).
    ['/v1/sign/messaging/whatsapp/webhook', 'aramo_sign'],
    ['/v1/sign/messaging/sms/inbound/', 'aramo_sign'],
    ['/v1/sign/identity-verification/webhook/', 'aramo_sign'],
    ['/v1/sign/inbox', 'aramo_sign'],
    // Personal Free v1.1 §6.4 — "Report this email".
    ['/v1/sign/report', 'aramo_sign'],
    // Aramo-Sign-Forms-1-Directive-v1_0-LOCKED R-7 — the public form steps (session-less, link token).
    ['/v1/sign/forms/public/', 'aramo_sign'],
    // Aramo-Sign-Mobile-Amendment-M-A7 §3.3 — public privacy requests (start / verify / status).
    ['/v1/sign/privacy-requests/', 'aramo_sign'],
    // Personal Free — legal re-acceptance in the workspace (status / accept).
    ['/v1/sign/legal/', 'aramo_sign'],
    // Personal Free — the workspace account surface (status / close).
    ['/v1/sign/account/', 'aramo_sign'],
    // Aramo Sign Mobile (M-A3) — the per-user surface (feed, devices, preferences,
    // saved signature).
    ['/v1/sign/me/', 'aramo_sign'],
    // SIGN-FREE-PARITY-1 S7 — the user's own folders; S2 — the Personal sender's phone step-up.
    ['/v1/sign/folders', 'aramo_sign'],
    ['/v1/sign/personal/step-up/', 'aramo_sign'],
    // D-7(b) (LOCKED) D-5 (a) — public signup is served by org-service (formerly platform-admin).
    ['/v1/signup/sign/', 'aramo_org'],
    // Domain-Enforcement P3 §4 / SUBDOMAIN-1 S-3 — the organization exceptions, served by
    // org-service since Phase 3 (LOCKED) M-6 (no longer ats-service).
    ['/v1/tenant/domain-verification', 'aramo_org'],
    ['/v1/domain-verification/delegate', 'aramo_org'],
    ['/v1/tenant/subdomain', 'aramo_org'],
    // Phase 3 (LOCKED) R-1 / R-3 — the organization Microsoft 365 connection and its fixed callback
    // (exact locations are keyed by path; the check below looks them up as `= <path>`).
    ['/v1/org/microsoft', 'aramo_org'],
    ['/v1/org/microsoft/', 'aramo_org'],
    ['/v1/org/microsoft/callback', 'aramo_org'],
  ]);
  const signV1 = [...sign.body.matchAll(/location\s+[=~^]*\s*(\/v1[^\s{]*)/g)].map((m) => m[1] ?? '');
  const expected = [...SIGN_V1.keys()];
  if (signV1.length !== expected.length || [...signV1].sort().join('|') !== [...expected].sort().join('|')) {
    issues.push({ where: TEMPLATE, reason: `(k) sign block must expose exactly the /v1 locations ${expected.join(', ')} (found: ${signV1.join(', ') || 'none'})` });
  } else {
    for (const [path, upstream] of SIGN_V1) {
      const loc = exactLocationBody(sign.body, path) ?? exactLocationBody(sign.body, `= ${path}`) ?? '';
      if (!loc.includes(`proxy_pass http://${upstream};`)) issues.push({ where: TEMPLATE, reason: `(k) ${path} must proxy_pass to ${upstream}` });
      if (!/client_max_body_size\s+\d+[mk];/.test(loc)) issues.push({ where: TEMPLATE, reason: `(k) ${path} must set client_max_body_size` });
    }
  }
  // (n) every Sign-host location the app or the web uses is rate-limited at the
  // edge, each in its NAMED zone (directive §4 B-13, §9; §12.12 "nginx limits are
  // active on all app-used locations"). The /v1/tenant/domain-verification
  // exception (apps/ats-service, settings pages only) is the one proxied location left to
  // the upstream's own budgets.
  for (const [path, zone] of SIGN_LIMITS) {
    const loc = exactLocationBody(sign.body, path) ?? '';
    if (!new RegExp(`limit_req\\s+zone=${zone}\\s+burst=\\d+\\s+nodelay;`).test(loc)) {
      issues.push({ where: TEMPLATE, reason: `(n) ${path} must be rate-limited (limit_req zone=${zone} burst=<n> nodelay)` });
    }
  }
  // (t) the sender API keeps its strong ETag "{envelope_id}.{revision}" end to end
  // (M-A3 §6): nginx weakens the ETag of any response it compresses, and a weak
  // If-Match is refused with 412, which broke every native draft write.
  if (!/^\s*gzip\s+off;/m.test(exactLocationBody(sign.body, '/v1/sign/sender/') ?? '')) {
    issues.push({ where: TEMPLATE, reason: '(t) /v1/sign/sender/ must set gzip off (a compressed response gets a weak ETag)' });
  }
  // (u) a vendor webhook's signature is over the raw body: nginx must not alter it.
  for (const path of SIGN_VENDOR_WEBHOOKS) {
    const loc = exactLocationBody(sign.body, path);
    if (loc === null) continue; // a missing location is reported by (k)
    if (/\b(proxy_set_body|sub_filter|rewrite|proxy_pass_request_body\s+off)\b/.test(loc)) {
      issues.push({ where: TEMPLATE, reason: `(u) ${path} must proxy the raw body unchanged (no proxy_set_body / sub_filter / rewrite)` });
    }
  }
  if (!/limit_req_zone\s+\$binary_remote_addr\s+zone=sign_guest:/.test(template) || !/limit_req_zone\s+\$binary_remote_addr\s+zone=sign_signup:/.test(template)) {
    issues.push({ where: TEMPLATE, reason: '(k) the sign_guest and sign_signup limit_req_zone definitions are missing' });
  }
  const signRoot = locationBody(sign.body, 'location / {') ?? '';
  if (!/root\s+\/srv\/sign;/.test(signRoot)) issues.push({ where: TEMPLATE, reason: '(k) sign catch-all `location /` must `root /srv/sign;`' });
  const signServerLevel = sign.body.replace(/^\s*location\b[^{]*\{[^}]*\}/gm, '');
  for (const h of ['Content-Security-Policy', 'Strict-Transport-Security', 'X-Content-Type-Options', 'X-Frame-Options', 'Referrer-Policy']) {
    if (!new RegExp(`add_header\\s+${h}\\s+"[^"]*"\\s+always;`).test(signServerLevel)) issues.push({ where: TEMPLATE, reason: `(k) sign block must set ${h} host-wide (add_header … always)` });
  }
  // Personal Free — the workspace CSP admits the robot-check origin for scripts
  // and frames, and nothing else third-party beyond fonts.
  const workspaceCsp = /add_header\s+Content-Security-Policy\s+"([^"]+)"/.exec(signServerLevel)?.[1] ?? '';
  for (const d of ['script-src', 'frame-src']) {
    const directive = new RegExp(`${d}\\s+([^;]+)`).exec(workspaceCsp)?.[1] ?? '';
    if (!directive.split(/\s+/).includes('https://challenges.cloudflare.com')) issues.push({ where: TEMPLATE, reason: `(k) sign workspace CSP ${d} must allow https://challenges.cloudflare.com (Personal signup robot check)` });
  }
  const guest = locationBody(sign.body, 'location ~ ^/(s|d)/') ?? '';
  if (guest === '') {
    issues.push({ where: TEMPLATE, reason: '(k) sign block missing the guest-signing location `~ ^/(s|d)/`' });
  } else {
    if (!/root\s+\/srv\/sign;/.test(guest)) issues.push({ where: TEMPLATE, reason: '(k) guest-signing location must `root /srv/sign;`' });
    if (!/try_files\s+\/index\.html\s+=404;/.test(guest)) issues.push({ where: TEMPLATE, reason: '(k) guest-signing location must serve the shell in place (`try_files /index.html =404;`), never an internal redirect that loses its headers' });
    if (!/add_header\s+Cache-Control\s+"no-store"\s+always;/.test(guest)) issues.push({ where: TEMPLATE, reason: '(k) guest-signing pages must be `Cache-Control: no-store`' });
    const csp = /add_header\s+Content-Security-Policy\s+"([^"]+)"/.exec(guest)?.[1] ?? '';
    if (csp === '' || /https?:/.test(csp)) issues.push({ where: TEMPLATE, reason: '(k) guest-signing CSP must exist and allow no third-party origin' });
    for (const h of ['Strict-Transport-Security', 'X-Content-Type-Options', 'X-Frame-Options', 'Referrer-Policy']) {
      if (!new RegExp(`add_header\\s+${h}\\b`).test(guest)) issues.push({ where: TEMPLATE, reason: `(k) guest-signing location must repeat ${h} (add_header is not inherited)` });
    }
  }
  // (k3) Aramo-Sign-Forms-1-Directive-v1_0-LOCKED R-8 — the public form page /f/<token> is a guest
  // page: served in place, never cached, the guest headers repeated, and its CSP admits exactly one
  // third-party origin, the robot check (F-D4).
  const formPage = exactLocationBody(sign.body, '^~ /f/');
  if (formPage === null) {
    issues.push({ where: TEMPLATE, reason: '(k3) sign block missing the public form page location `^~ /f/`' });
  } else {
    if (!/root\s+\/srv\/sign;/.test(formPage)) issues.push({ where: TEMPLATE, reason: '(k3) form page location must `root /srv/sign;`' });
    if (!/try_files\s+\/index\.html\s+=404;/.test(formPage)) issues.push({ where: TEMPLATE, reason: '(k3) form page location must serve the shell in place (`try_files /index.html =404;`)' });
    if (!/add_header\s+Cache-Control\s+"no-store"\s+always;/.test(formPage)) issues.push({ where: TEMPLATE, reason: '(k3) form pages must be `Cache-Control: no-store`' });
    const csp = /add_header\s+Content-Security-Policy\s+"([^"]+)"/.exec(formPage)?.[1] ?? '';
    const origins = [...new Set(csp.match(/https?:\/\/[^\s;]+/g) ?? [])];
    if (csp === '' || origins.length !== 1 || origins[0] !== 'https://challenges.cloudflare.com') {
      issues.push({ where: TEMPLATE, reason: '(k3) form page CSP must exist and allow no third-party origin but https://challenges.cloudflare.com' });
    }
    for (const h of ['Strict-Transport-Security', 'X-Content-Type-Options', 'X-Frame-Options', 'Referrer-Policy']) {
      if (!new RegExp(`add_header\\s+${h}\\b`).test(formPage)) issues.push({ where: TEMPLATE, reason: `(k3) form page location must repeat ${h} (add_header is not inherited)` });
    }
  }
  // (k2) Aramo-Sign-Unified-Product-D1-Host-Retirement-Addendum-v1_0-LOCKED — the
  // retired esign host is gone: its DNS name owns a TXT record only (no address;
  // infrastructure-lightsail/main.tf aws_route53_record.esign_retired), so the
  // front door has no esign server block and never names the retired host.
  if (template.includes('NGINX_ESIGN_SERVER_NAME') || /server_name[^;]*\besign\./.test(template)) {
    issues.push({ where: TEMPLATE, reason: '(k2) the retired esign host must not appear in the front door (no server block, no redirect)' });
  }

  // (s) WEB-STALE-1 — every SPA serves its built assets as files only: a missing asset (a tab
  // opened before a deploy) is a 404, never the index.html fallback, so the app can reload once.
  const assetRules: Array<[string, string, string, string]> = [
    ['tenant', tenant.body, '/assets/', 'root /srv/home;'],
    ['tenant', tenant.body, '/ats/assets/', 'alias /srv/ats/assets/;'],
    ['admin', admin.body, '/assets/', 'root /srv/admin;'],
    ['portal', portal.body, '/assets/', 'root /srv/portal;'],
    ['sign', sign.body, '/assets/', 'root /srv/sign;'],
  ];
  for (const [tag, body, path, source] of assetRules) {
    const loc = exactLocationBody(body, `^~ ${path}`);
    if (loc === null) issues.push({ where: TEMPLATE, reason: `(s) ${tag} block missing \`location ^~ ${path}\` (assets as files only, 404 when missing)` });
    else {
      if (!loc.includes(source)) issues.push({ where: TEMPLATE, reason: `(s) ${tag} ${path} must serve from \`${source}\`` });
      if (/try_files|index\.html/.test(loc)) issues.push({ where: TEMPLATE, reason: `(s) ${tag} ${path} must not fall back to index.html (a missing asset is a 404)` });
    }
  }

  // (o) Aramo Sign Mobile (M-A1) — native authentication reaches auth-service on the
  // Sign host through its own exact prefix, with a body cap.
  const nativeAuth = exactLocationBody(sign.body, '/auth/native/');
  if (nativeAuth === null) {
    issues.push({ where: TEMPLATE, reason: '(o) sign block missing `location /auth/native/` (native authentication, M-A1)' });
  } else {
    if (!nativeAuth.includes('proxy_pass http://aramo_auth;')) issues.push({ where: TEMPLATE, reason: '(o) /auth/native/ must proxy_pass to aramo_auth' });
    if (!/client_max_body_size\s+\d+[mk];/.test(nativeAuth)) issues.push({ where: TEMPLATE, reason: '(o) /auth/native/ must set client_max_body_size' });
  }

  // (p) every `limit_req zone=X` names a DEFINED `limit_req_zone … zone=X:`, and a
  // refusal is a 429 (the app renders it as rate limited, never as a server error).
  for (const m of template.matchAll(/limit_req\s+zone=([a-z_]+)/g)) {
    const zone = m[1] ?? '';
    if (!new RegExp(`limit_req_zone\\s+\\$binary_remote_addr\\s+zone=${zone}:\\d+m\\s+rate=\\d+r/[sm];`).test(template)) {
      issues.push({ where: TEMPLATE, reason: `(p) limit_req zone=${zone} has no limit_req_zone definition` });
    }
  }
  if (!/^limit_req_status\s+429;/m.test(template)) issues.push({ where: TEMPLATE, reason: '(p) limit_req_status 429; is missing' });

  // (q) M-A2 §3.2 — the two app-association files: EXACT locations on the Sign
  // host, application/json, served from the rendered directory, a 404 when absent
  // (no redirect, never the SPA fallback, never proxied), cacheable, nosniff.
  for (const file of ['apple-app-site-association', 'assetlinks.json']) {
    const loc = exactLocationBody(sign.body, `= /.well-known/${file}`);
    const tag = `(q) /.well-known/${file}`;
    if (loc === null) {
      issues.push({ where: TEMPLATE, reason: `${tag} must be an exact location (\`location = /.well-known/${file}\`) in the sign block` });
      continue;
    }
    if (!/default_type\s+application\/json;/.test(loc)) issues.push({ where: TEMPLATE, reason: `${tag} must set \`default_type application/json;\`` });
    if (!loc.includes(`root ${APP_LINKS_DIR};`)) issues.push({ where: TEMPLATE, reason: `${tag} must \`root ${APP_LINKS_DIR};\` (the rendered files)` });
    if (!loc.includes(`try_files /${file} =404;`)) issues.push({ where: TEMPLATE, reason: `${tag} must \`try_files /${file} =404;\` (a missing file is a 404, never the SPA)` });
    if (/\b(return|rewrite|proxy_pass|alias)\b|index\.html|\$uri/.test(loc)) issues.push({ where: TEMPLATE, reason: `${tag} must not redirect, rewrite, proxy or fall back to the SPA` });
    if (/^\s*types\b/m.test(loc)) issues.push({ where: TEMPLATE, reason: `${tag} must not declare a types block (default_type alone decides; nested braces also break the server-level header scan)` });
    if (!/add_header\s+Cache-Control\s+"public, max-age=\d+"\s+always;/.test(loc)) issues.push({ where: TEMPLATE, reason: `${tag} must set a public Cache-Control (platform verification fetches it)` });
    if (!/add_header\s+X-Content-Type-Options\s+"nosniff"\s+always;/.test(loc)) issues.push({ where: TEMPLATE, reason: `${tag} must repeat X-Content-Type-Options nosniff (add_header is not inherited)` });
  }
  // Only the Sign host claims the app: no other server block serves either file.
  for (const b of blocks.filter((x) => x.tag !== 'sign')) {
    if (/apple-app-site-association|assetlinks\.json/.test(b.body)) issues.push({ where: TEMPLATE, reason: `(q) the ${b.tag} block must not serve an app-association file (Sign host only)` });
  }

  // (r) the render wiring: a DEDICATED entrypoint step renders the files at every
  // container start from the three SIGN_* vars; the conf template's envsubst stays
  // filtered to ^NGINX_ and never references them (an unsubstituted ${SIGN_*} would
  // be left literal in the conf).
  const { dockerfile, renderScript } = inputs;
  const nginxSvcEnv = extractComposeService(compose, 'nginx');
  if (!dockerfile.includes(`COPY ${RENDER_SCRIPT} ${ENTRYPOINT_STEP}`)) issues.push({ where: DOCKERFILE, reason: `(r) the runtime image must COPY ${RENDER_SCRIPT} to ${ENTRYPOINT_STEP}` });
  if (!dockerfile.includes(`chmod 0755 ${ENTRYPOINT_STEP}`)) issues.push({ where: DOCKERFILE, reason: `(r) ${ENTRYPOINT_STEP} must be executable (the entrypoint skips non-executable steps)` });
  if (!/^ENV NGINX_ENVSUBST_FILTER=\^NGINX_$/m.test(dockerfile)) issues.push({ where: DOCKERFILE, reason: '(r) NGINX_ENVSUBST_FILTER must stay exactly ^NGINX_' });
  if (/\$\{SIGN_/.test(template)) issues.push({ where: TEMPLATE, reason: '(r) the conf template must not reference ${SIGN_*} (envsubst is filtered to ^NGINX_)' });
  if (!renderScript.includes(`\${ARAMO_APP_LINKS_DIR:-${APP_LINKS_DIR}}`)) issues.push({ where: RENDER_SCRIPT, reason: `(r) the render step must write to ${APP_LINKS_DIR} by default` });
  for (const v of APP_LINK_ENV) {
    if (!renderScript.includes(`\${${v}:-}`)) issues.push({ where: RENDER_SCRIPT, reason: `(r) the render step must read ${v}` });
    if (nginxSvcEnv === null || !nginxSvcEnv.includes(`- ${v}=\${${v}:-}`)) issues.push({ where: COMPOSE, reason: `(r) nginx environment must pass \`${v}=\${${v}:-}\` (optional, defaulted empty)` });
  }

  // (s) the render step's BEHAVIOUR (executed under sh): unset or malformed input
  // renders valid associate-nothing JSON; valid input renders exactly the M-A2 §3.1
  // paths for the one app.
  issues.push(...checkRender(inputs.renderScript));

  // (a) webhook parity — constant appears in the tenant block as an exact-match
  // location carrying client_max_body_size 3m.
  const route = parseWebhookRoute(constantsSrc);
  if (route === null) {
    issues.push({ where: CONSTANTS, reason: 'INDEED_APPLY_WEBHOOK_ROUTE literal not found' });
  } else {
    const loc = `location = ${route}`;
    const idx = tenant.body.indexOf(loc);
    if (idx === -1) {
      issues.push({ where: TEMPLATE, reason: `(a) tenant block missing exact-match "${loc}"` });
    } else {
      // The client_max_body_size 3m must be inside this location's block.
      const braceStart = tenant.body.indexOf('{', idx);
      let depth = 0;
      let k = braceStart;
      for (; k < tenant.body.length; k++) {
        if (tenant.body[k] === '{') depth++;
        else if (tenant.body[k] === '}') {
          depth--;
          if (depth === 0) break;
        }
      }
      const locBody = tenant.body.slice(braceStart, k);
      if (!/client_max_body_size\s+3m\b/.test(locBody)) {
        issues.push({ where: TEMPLATE, reason: '(a) webhook location missing client_max_body_size 3m' });
      }
      if (!/proxy_pass\s+http:\/\/aramo_ats;/.test(locBody)) {
        issues.push({ where: TEMPLATE, reason: '(a) webhook location does not proxy_pass to aramo_ats' });
      }
    }
  }

  // (j) D-ORG-2 — T1 topology on the tenant host.
  if (tenant) {
    const atsLoc = locationBody(tenant.body, 'location /ats/');
    if (!atsLoc) {
      issues.push({ where: TEMPLATE, reason: '(j) tenant block missing `location /ats/` (ATS SPA under /ats/)' });
    } else {
      if (!/alias\s+\/srv\/ats\/;/.test(atsLoc)) issues.push({ where: TEMPLATE, reason: '(j) `location /ats/` must `alias /srv/ats/;`' });
      if (!/try_files[^;]*\/ats\/index\.html;/.test(atsLoc)) issues.push({ where: TEMPLATE, reason: '(j) `location /ats/` must fall back to /ats/index.html (deep links + refresh)' });
    }
    const rootLoc = locationBody(tenant.body, 'location / ');
    if (!rootLoc) {
      issues.push({ where: TEMPLATE, reason: '(j) tenant block missing the catch-all `location /`' });
    } else {
      if (!/root\s+\/srv\/home;/.test(rootLoc)) issues.push({ where: TEMPLATE, reason: '(j) tenant catch-all `location /` must `root /srv/home;` (App Home), never the ATS SPA' });
      if (/\/srv\/ats/.test(rootLoc)) issues.push({ where: TEMPLATE, reason: '(j) tenant catch-all `location /` references /srv/ats — the ATS app must not own the host root' });
      if (!/try_files[^;]*\/index\.html;/.test(rootLoc)) issues.push({ where: TEMPLATE, reason: '(j) tenant catch-all `location /` must fall back to /index.html (App Home + /org/* client routing)' });
    }
  }

  // (b) admin block — NO `/v1` location token (R14 negative control).
  if (/location\s*=?\s*\/v1/.test(admin.body)) {
    issues.push({ where: TEMPLATE, reason: '(b) admin block contains a /v1 location — R14 violation' });
  }

  // (c) portal block — the only /v1 location is /v1/portal/.
  const portalV1 = [...portal.body.matchAll(/location\s*=?\s*(\/v1\S*)/g)].map((m) => m[1]);
  const badPortal = portalV1.filter((l) => l !== '/v1/portal/');
  if (badPortal.length > 0) {
    issues.push({ where: TEMPLATE, reason: `(c) portal block has non-portal /v1 location(s): ${badPortal.join(', ')}` });
  }
  if (!portalV1.includes('/v1/portal/')) {
    issues.push({ where: TEMPLATE, reason: '(c) portal block missing /v1/portal/ location' });
  }

  // (d) all four header lines present in each 443 server block.
  for (const b of ssl) {
    for (const h of HEADER_LINES) {
      if (!b.body.includes(h)) {
        issues.push({ where: TEMPLATE, reason: `(d) ${b.tag} block missing header "${h}"` });
      }
    }
  }

  // (j) HF1-A regression — every /auth/ location in the three 443 blocks must
  // carry the proxy response-header buffer tuning. Without it the auth callback's
  // large Set-Cookie session JWT overflows nginx's default 4k/8k header buffers
  // and nginx 502s ("upstream sent too big header") before login completes. This
  // assertion fails if the buffer directives are removed from any /auth/ block.
  const AUTH_BUFFERS: Array<[RegExp, string]> = [
    [/proxy_buffer_size\s+32k\b/, 'proxy_buffer_size 32k'],
    [/proxy_buffers\s+8\s+32k\b/, 'proxy_buffers 8 32k'],
    [/proxy_busy_buffers_size\s+64k\b/, 'proxy_busy_buffers_size 64k'],
  ];
  for (const b of sslAuth) {
    const authLoc = exactLocationBody(b.body, '/auth/');
    if (authLoc === null) {
      issues.push({ where: TEMPLATE, reason: `(j) ${b.tag} block missing /auth/ location` });
      continue;
    }
    for (const [re, label] of AUTH_BUFFERS) {
      if (!re.test(authLoc)) {
        issues.push({ where: TEMPLATE, reason: `(j) ${b.tag} /auth/ location missing "${label}" (HF1-A auth-callback buffer tuning)` });
      }
    }
  }

  // (e) certbot issuance documentation — wildcard-only.
  if (!compose.includes("-d '*.aramo.ai'")) {
    issues.push({ where: COMPOSE, reason: "(e) certbot issuance docs missing -d '*.aramo.ai'" });
  }
  if (/-d\s+aramo\.ai(?![.\w*])/.test(compose)) {
    issues.push({ where: COMPOSE, reason: '(e) certbot issuance docs contain a bare -d aramo.ai (apex SAN forbidden — PR-0b R4)' });
  }

  // (f') post-flip front-door invariant — nginx is the live front door (HAS
  // 80/443), NO profiles remain, and the retired front door's service is gone.
  const nginxSvc = extractComposeService(compose, 'nginx');
  const certbotSvc = extractComposeService(compose, 'certbot');
  if (nginxSvc === null) issues.push({ where: COMPOSE, reason: '(f′) nginx service not found' });
  if (certbotSvc === null) issues.push({ where: COMPOSE, reason: '(f′) certbot service not found' });
  if (nginxSvc && !/-\s*['"]80:80['"]/.test(nginxSvc)) {
    issues.push({ where: COMPOSE, reason: "(f′) nginx service missing published port 80:80 (nginx is the live front door)" });
  }
  if (nginxSvc && !/-\s*['"]443:443['"]/.test(nginxSvc)) {
    issues.push({ where: COMPOSE, reason: "(f′) nginx service missing published port 443:443" });
  }
  if (/^\s*profiles:/m.test(compose)) {
    issues.push({ where: COMPOSE, reason: "(f′) a profiles: entry remains — the flip retires all frontdoor profiles" });
  }
  // The retired front door is gone: exactly ONE service publishes each ingress
  // port (nginx). A lingering second front door would double the count. Asserted
  // by port count rather than by a retired service name (keeps this file itself
  // free of the retired-front-door term).
  const p80 = (compose.match(/-\s*['"]80:80['"]/g) ?? []).length;
  const p443 = (compose.match(/-\s*['"]443:443['"]/g) ?? []).length;
  if (p80 !== 1) issues.push({ where: COMPOSE, reason: `(f′) expected exactly one service publishing 80:80, found ${p80}` });
  if (p443 !== 1) issues.push({ where: COMPOSE, reason: `(f′) expected exactly one service publishing 443:443, found ${p443}` });

  // (g) compose top-level project name pinned (E17). Presence of the exact name
  // is what matters (YAML is key-order-insensitive to the engine); the Dockerfile
  // ENV + this pin together make the collision structurally impossible.
  if (!/^name:\s*aramo-singlebox\s*$/m.test(compose)) {
    issues.push({ where: COMPOSE, reason: '(g) top-level `name: aramo-singlebox` not found (E17 project-name pin)' });
  }

  // (h) the four NGINX_* entries use the ${VAR:-default} shape with EXACTLY the
  // Ruling-1 defaults (E19). Exact-string match: a changed default fails the wall.
  const nginxDefaults: Array<[string, string]> = [
    ['NGINX_TENANT_SERVER_NAME', 'localhost'],
    ['NGINX_ADMIN_SERVER_NAME', 'admin.localhost'],
    ['NGINX_PORTAL_SERVER_NAME', 'portal.localhost'],
    ['NGINX_SIGN_SERVER_NAME', 'sign.localhost'],
    ['NGINX_AUTH_SERVER_NAME', 'auth.localhost'],
    ['NGINX_CERT_DIR', '/etc/letsencrypt/live/aramo.ai'],
  ];
  for (const [varName, def] of nginxDefaults) {
    const needle = `${varName}=\${${varName}:-${def}}`;
    if (nginxSvc === null || !nginxSvc.includes(needle)) {
      issues.push({ where: COMPOSE, reason: `(h) nginx environment missing defaulted interpolation "${needle}"` });
    }
  }

  // (i) the nginx command chains through the image entrypoint (E18): the inner
  // exec must be `/docker-entrypoint.sh nginx …`, not a bare `nginx …`.
  if (nginxSvc === null || !nginxSvc.includes('/docker-entrypoint.sh nginx')) {
    issues.push({ where: COMPOSE, reason: '(i) nginx command does not chain through /docker-entrypoint.sh nginx (E18)' });
  }

  return issues;
}

// (s) Executes the render step (the given script TEXT) in a scratch dir and checks
// what it writes. Returns issues; never throws on a script defect.
const FP_A = Array.from({ length: 32 }, (_, i) => (i * 7 + 16).toString(16).toUpperCase().padStart(2, '0').slice(-2)).join(':');
const FP_B = 'ab:'.repeat(31) + 'cd';
function checkRender(scriptText: string): Issue[] {
  const issues: Issue[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'aramo-app-links-'));
  const script = join(dir, 'render.sh');
  writeFileSync(script, scriptText);
  const render = (label: string, env: Record<string, string>): { aasa: unknown; links: unknown } | null => {
    const out = join(dir, label);
    const base: Record<string, string> = { PATH: process.env['PATH'] ?? '/usr/bin:/bin', ARAMO_APP_LINKS_DIR: out };
    const r = spawnSync('sh', [script], { env: { ...base, ...env }, encoding: 'utf8' });
    if (r.status !== 0) {
      issues.push({ where: RENDER_SCRIPT, reason: `(s) [${label}] the render step exited ${String(r.status)}: ${(r.stderr ?? '').trim().slice(0, 200)}` });
      return null;
    }
    try {
      return {
        aasa: JSON.parse(readFileSync(join(out, 'apple-app-site-association'), 'utf8')) as unknown,
        links: JSON.parse(readFileSync(join(out, 'assetlinks.json'), 'utf8')) as unknown,
      };
    } catch (e) {
      issues.push({ where: RENDER_SCRIPT, reason: `(s) [${label}] the rendered files are missing or not valid JSON (${(e as Error).message})` });
      return null;
    }
  };
  const EMPTY_AASA = { applinks: { details: [] } };
  const expectEmpty = (label: string, env: Record<string, string>): void => {
    const got = render(label, env);
    if (got === null) return;
    if (!isDeepStrictEqual(got.aasa, EMPTY_AASA)) issues.push({ where: RENDER_SCRIPT, reason: `(s) [${label}] apple-app-site-association must associate nothing (got ${JSON.stringify(got.aasa)})` });
    if (!isDeepStrictEqual(got.links, [])) issues.push({ where: RENDER_SCRIPT, reason: `(s) [${label}] assetlinks.json must be [] (got ${JSON.stringify(got.links)})` });
  };
  try {
    expectEmpty('unset', {});
    expectEmpty('malformed', {
      SIGN_IOS_APP_ID: 'ABCDE12345.ai.aramo.sign"],"x":["y',
      SIGN_ANDROID_PACKAGE: 'ai.aramo.sign',
      SIGN_ANDROID_CERT_SHA256S: `${FP_A},not-a-fingerprint`,
    });
    expectEmpty('package-without-certs', { SIGN_ANDROID_PACKAGE: 'ai.aramo.sign' });
    expectEmpty('bad-package', { SIGN_ANDROID_PACKAGE: 'ai.aramo.sign"', SIGN_ANDROID_CERT_SHA256S: FP_A });
    const got = render('valid', {
      SIGN_IOS_APP_ID: 'ABCDE12345.ai.aramo.sign',
      SIGN_ANDROID_PACKAGE: 'ai.aramo.sign',
      SIGN_ANDROID_CERT_SHA256S: ` ${FP_A} , ${FP_B} `,
    });
    if (got !== null) {
      const details = (got.aasa as { applinks?: { details?: Array<{ appIDs?: unknown; components?: Array<Record<string, unknown>> }> } }).applinks?.details ?? [];
      const d0 = details[0];
      if (details.length !== 1 || !isDeepStrictEqual(d0?.appIDs, ['ABCDE12345.ai.aramo.sign'])) {
        issues.push({ where: RENDER_SCRIPT, reason: `(s) [valid] apple-app-site-association must carry exactly one detail for ABCDE12345.ai.aramo.sign (got ${JSON.stringify(got.aasa)})` });
      } else {
        const paths = (d0?.components ?? []).map((c) => c['/']);
        if (!isDeepStrictEqual(paths, AASA_PATHS)) issues.push({ where: RENDER_SCRIPT, reason: `(s) [valid] applinks paths must be exactly ${AASA_PATHS.join(', ')} (got ${JSON.stringify(paths)})` });
        if ((d0?.components ?? []).some((c) => 'exclude' in c || '?' in c || '#' in c)) issues.push({ where: RENDER_SCRIPT, reason: '(s) [valid] applinks components must be plain path matches' });
      }
      // iOS 17.4+ hands the https sign-in callback back to the app's auth session only
      // when the host is associated for webcredentials.
      const webcredentials = (got.aasa as { webcredentials?: { apps?: unknown } }).webcredentials;
      if (!isDeepStrictEqual(webcredentials, { apps: ['ABCDE12345.ai.aramo.sign'] })) {
        issues.push({ where: RENDER_SCRIPT, reason: `(s) [valid] apple-app-site-association webcredentials must be exactly {"apps":["ABCDE12345.ai.aramo.sign"]} (got ${JSON.stringify(webcredentials)})` });
      }
      const expectLinks = [{
        relation: ['delegate_permission/common.handle_all_urls'],
        target: { namespace: 'android_app', package_name: 'ai.aramo.sign', sha256_cert_fingerprints: [FP_A, FP_B.toUpperCase()] },
      }];
      if (!isDeepStrictEqual(got.links, expectLinks)) issues.push({ where: RENDER_SCRIPT, reason: `(s) [valid] assetlinks.json must be exactly ${JSON.stringify(expectLinks)} (got ${JSON.stringify(got.links)})` });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return issues;
}

// Extract a top-level compose service body (from `  <name>:` to the next
// same-indent `  <key>:` or the `volumes:` block).
function extractComposeService(compose: string, name: string): string | null {
  const lines = compose.split('\n');
  const startRe = new RegExp(`^  ${name}:\\s*$`);
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (startRe.test(lines[i])) {
      start = i;
      break;
    }
  }
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\S/.test(lines[i]) || /^ {2}\S/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

// ── Self-test (negative tests): each Aramo Sign Mobile rule must FIRE on a mutation
// of the real repo text that breaks exactly that rule. A fixture string that no
// longer exists fails the self-test itself (the mutation silently stopped testing).
type Mutation = { name: string; tag: string; apply: (i: Inputs) => Inputs };

function swap(text: string, from: string, to: string, name: string): string {
  if (!text.includes(from)) throw new Error(`self-test fixture drift [${name}]: ${JSON.stringify(from.slice(0, 80))} not found`);
  return text.replace(from, to);
}
// Apply `from → to` INSIDE one exact location of the SIGN server block only.
function swapInLocation(template: string, spec: string, from: string, to: string, name: string): string {
  const signAt = template.indexOf('server_name ${NGINX_SIGN_SERVER_NAME};');
  const re = new RegExp(`location\\s+${spec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{`, 'g');
  re.lastIndex = signAt;
  const m = signAt === -1 ? null : re.exec(template);
  if (m === null) throw new Error(`self-test fixture drift [${name}]: location ${spec} not found in the sign block`);
  const body = locationBody(template.slice(m.index), 'location') ?? '';
  const start = m.index + template.slice(m.index).indexOf(body);
  return template.slice(0, start) + swap(body, from, to, name) + template.slice(start + body.length);
}
const T = (name: string, tag: string, f: (t: string) => string): Mutation => ({ name, tag, apply: (i) => ({ ...i, template: f(i.template) }) });

function mutations(): Mutation[] {
  const out: Mutation[] = [];
  // (w) — FRONTDOOR-RESOLVE-1: a literal host:port, a missing resolve / zone / resolver,
  // a URI part, and a floating image tag must each fail.
  out.push(T('literal sign upstream', '(w) every proxy_pass must target', (t) => swapInLocation(t, '/v1/sign/inbox', 'proxy_pass http://aramo_sign;', 'proxy_pass http://sign-service:3003;', 'literal upstream')));
  out.push(T('upstream without resolve', '(w) upstream aramo_auth must be exactly', (t) => swap(t, 'server auth-service:3001 resolve;', 'server auth-service:3001;', 'no resolve')));
  out.push(T('upstream without zone', '(w) upstream aramo_sign must declare', (t) => swap(t, 'zone aramo_sign 64k;', '', 'no zone')));
  out.push(T('no resolver', '(w) the Docker DNS resolver', (t) => swap(t, 'resolver 127.0.0.11 valid=10s ipv6=off;', '#resolver removed', 'no resolver')));
  out.push(T('proxy_pass with a URI part', '(w) every proxy_pass must target', (t) => swapInLocation(t, '/v1/sign/inbox', 'proxy_pass http://aramo_sign;', 'proxy_pass http://aramo_sign/;', 'uri part')));
  out.push({ name: 'floating nginx tag', tag: '(w) every nginx stage must be pinned', apply: (i) => ({ ...i, dockerfile: i.dockerfile.replace('FROM nginx:1.30.8-alpine AS runtime', 'FROM nginx:stable-alpine AS runtime') }) });
  // (x) — an organization route sent back to ats-service, or missing, must fail.
  out.push(T('org users back to ats', '(x) tenant host /v1/tenant/users must proxy_pass to aramo_org', (t) => swap(t, 'location /v1/tenant/users {\n    proxy_pass http://aramo_org;', 'location /v1/tenant/users {\n    proxy_pass http://aramo_ats;', 'users upstream')));
  out.push(T('org teams missing', '(x) tenant host must route = /v1/teams', (t) => swap(t, 'location = /v1/teams {', 'location = /v1/teamz {', 'teams location')));
  // (y) — the organization Microsoft 365 connection.
  out.push(T('org microsoft to ats on the tenant host', '(y) tenant host /v1/org/microsoft/ must proxy_pass to aramo_org', (t) => swap(t, 'location /v1/org/microsoft/ {\n    limit_req zone=org_admin burst=20 nodelay;\n    client_max_body_size 16k;\n    proxy_pass http://aramo_org;', 'location /v1/org/microsoft/ {\n    limit_req zone=org_admin burst=20 nodelay;\n    client_max_body_size 16k;\n    proxy_pass http://aramo_ats;', 'tenant org microsoft')));
  out.push(T('org microsoft status unlimited on the tenant host', '(y) tenant host = /v1/org/microsoft must be rate-limited', (t) => swap(t, 'location = /v1/org/microsoft {\n    limit_req zone=org_admin burst=20 nodelay;', 'location = /v1/org/microsoft {\n    #nolimit', 'tenant status limit')));
  out.push(T('callback logged at error level', '(y) the Microsoft callback must log at crit only', (t) => swapInLocation(t, '= /v1/org/microsoft/callback', 'error_log /var/log/nginx/error.log crit;', '#error_log default', 'callback crit')));
  // FORMS-1 R-8 — the public form page.
  out.push(T('no form page', '(k3) sign block missing the public form page location', (t) => swap(t, 'location ^~ /f/ {', 'location ^~ /f-gone/ {', 'form page')));
  out.push(T('form page extra origin', '(k3) form page CSP must exist and allow no third-party origin but', (t) => swapInLocation(t, '^~ /f/', "connect-src 'self';", "connect-src 'self' https://evil.example;", 'form csp')));
  out.push(T('form page cached', '(k3) form pages must be `Cache-Control: no-store`', (t) => swapInLocation(t, '^~ /f/', 'add_header Cache-Control "no-store" always;', '#cache', 'form cache')));
  out.push(T('callback to ats', '(y) sign host = /v1/org/microsoft/callback must proxy_pass to aramo_org', (t) => swapInLocation(t, '= /v1/org/microsoft/callback', 'proxy_pass http://aramo_org;', 'proxy_pass http://aramo_ats;', 'callback upstream')));
  out.push(T('no org_admin zone', '(y) the org_admin limit_req_zone definition is missing', (t) => swap(t, 'zone=org_admin:10m', 'zone=org_admin_gone:10m', 'org zone')));
  out.push(T('internal exposed', '(y) no location may expose /internal/', (t) => swap(t, '  location /v1/ {\n    proxy_pass http://aramo_ats;\n  }', '  location /internal/ {\n    proxy_pass http://aramo_org;\n  }\n  location /v1/ {\n    proxy_pass http://aramo_ats;\n  }', 'internal')));
  out.push(T('no sign callback', '(k) sign block must expose exactly', (t) => swap(t, 'location = /v1/org/microsoft/callback {', 'location = /v1/org/microsoft/callbacc {', 'sign callback')));
  out.push(T('teams prefix swallows clients', '(x) no /v1/teams prefix location', (t) => swap(t, 'location = /v1/teams {', 'location /v1/teams {', 'teams prefix')));
  // (z) — a documents template route sent back to ats-service, missing, uncapped, or the Sign
  // template S2S family exposed at the edge, must fail.
  out.push(T('tenant templates back to ats', '(z) tenant host /v1/document-templates must proxy_pass to aramo_documents', (t) => swap(t, 'location /v1/document-templates {\n    proxy_pass http://aramo_documents;', 'location /v1/document-templates {\n    proxy_pass http://aramo_ats;', 'tenant templates upstream')));
  out.push(T('tenant document-types missing', '(z) tenant host must route /v1/document-types', (t) => swap(t, 'location /v1/document-types {', 'location /v1/document-typez {', 'document-types location')));
  out.push(T('admin document-types back to ats', '(z) admin host /platform/document-types must proxy_pass to aramo_documents', (t) => swap(t, 'location /platform/document-types {\n    proxy_pass http://aramo_documents;', 'location /platform/document-types {\n    proxy_pass http://aramo_ats;', 'admin document-types upstream')));
  out.push(T('fixed-form PDF cap lost', '(z) admin host ~ ^/platform/document-templates/versions/[^/]+/fixed-form/pdf$ must keep client_max_body_size 15m', (t) => swap(t, 'fixed-form/pdf$ {\n    client_max_body_size 15m;', 'fixed-form/pdf$ {\n    client_max_body_size 1m;', 'fixed-form cap')));
  out.push(T('sign template S2S exposed', '(z) the Aramo Sign template S2S routes (/v1/documents/esign/) must have no public location', (t) => swap(t, 'location ^~ /v1/documents/esign/ {\n    return 404;', 'location ^~ /v1/documents/esign/ {\n    proxy_pass http://aramo_documents;', 'esign s2s')));
  out.push(T('ats documents to documents-service', '(z) tenant host proxies an unlisted location to aramo_documents', (t) => swap(t, '  location /v1/ {\n    proxy_pass http://aramo_ats;\n  }', '  location /v1/documents {\n    proxy_pass http://aramo_documents;\n  }\n  location /v1/ {\n    proxy_pass http://aramo_ats;\n  }', 'ats documents')));
  // (n) — one negative per rate-limited location: drop its limit_req line.
  for (const [path, zone] of SIGN_LIMITS) {
    out.push(T(`unlimited ${path}`, `(n) ${path}`, (t) => swapInLocation(t, path, `limit_req zone=${zone}`, '#limit_req_removed', path)));
  }
  // (n) — the right location in the WRONG zone.
  out.push(T('native auth in the browser zone', '(n) /auth/native/', (t) => swapInLocation(t, '/auth/native/', 'zone=sign_native_auth', 'zone=sign_auth', 'native zone')));
  // (k) — the /v1/sign/me/ location is missing / mis-proxied.
  out.push(T('no /v1/sign/me/', '(k) sign block must expose exactly', (t) => swap(t, 'location /v1/sign/me/ {', 'location /v1/sign/me-gone/ {', 'me')));
  out.push(T('/v1/sign/me/ to api', '(k) /v1/sign/me/ must proxy_pass', (t) => swapInLocation(t, '/v1/sign/me/', 'http://aramo_sign', 'http://aramo_ats', 'me upstream')));
  // (o) — native auth missing / mis-proxied / uncapped.
  out.push(T('no /auth/native/', '(o) sign block missing', (t) => swap(t, 'location /auth/native/ {', 'location /auth/nativ/ {', 'native')));
  out.push(T('/auth/native/ to api', '(o) /auth/native/ must proxy_pass', (t) => swapInLocation(t, '/auth/native/', 'http://aramo_auth', 'http://aramo_ats', 'native upstream')));
  out.push(T('/auth/native/ uncapped', '(o) /auth/native/ must set client_max_body_size', (t) => swapInLocation(t, '/auth/native/', 'client_max_body_size', '#cmbs', 'native cap')));
  // (p) — a referenced zone with no definition; the 429 status dropped.
  out.push(T('undefined sign_workspace zone', '(p) limit_req zone=sign_workspace', (t) => swap(t, 'zone=sign_workspace:10m', 'zone=sign_workspace_gone:10m', 'zone def')));
  out.push(T('undefined sign_native_auth zone', '(p) limit_req zone=sign_native_auth', (t) => swap(t, 'zone=sign_native_auth:10m', 'zone=other_native:10m', 'zone def')));
  out.push(T('no 429', '(p) limit_req_status 429', (t) => swap(t, 'limit_req_status 429;', 'limit_req_status 503;', 'status')));
  // (s) — the admin asset rule missing, and the sign one falling back to index.html.
  out.push(T('no admin /assets/ rule', '(s) admin block missing', (t) => swap(t, 'location ^~ /assets/ {\n    root /srv/admin;', 'location ^~ /asset-gone/ {\n    root /srv/admin;', 'admin assets')));
  out.push(T('sign /assets/ falls back', '(s) sign /assets/ must not fall back', (t) => swap(t, 'location ^~ /assets/ {\n    root /srv/sign;\n  }', 'location ^~ /assets/ {\n    root /srv/sign;\n    try_files $uri /index.html;\n  }', 'sign assets')));
  // (q) — one negative per well-known rule, on each file.
  for (const file of ['apple-app-site-association', 'assetlinks.json']) {
    const spec = `= /.well-known/${file}`;
    const tag = `(q) /.well-known/${file}`;
    out.push(T(`${file} prefix not exact`, tag, (t) => swap(t, `location ${spec} {`, `location /.well-known/${file} {`, file)));
    out.push(T(`${file} no json type`, tag, (t) => swapInLocation(t, spec, 'default_type application/json;', 'default_type text/plain;', file)));
    out.push(T(`${file} SPA fallback`, tag, (t) => swapInLocation(t, spec, `try_files /${file} =404;`, 'try_files $uri /index.html;', file)));
    out.push(T(`${file} redirect`, tag, (t) => swapInLocation(t, spec, 'default_type application/json;', 'default_type application/json;\n    return 301 https://$host/;', file)));
    out.push(T(`${file} proxied`, tag, (t) => swapInLocation(t, spec, 'default_type application/json;', 'default_type application/json;\n    proxy_pass http://aramo_sign;', file)));
    out.push(T(`${file} wrong root`, tag, (t) => swapInLocation(t, spec, `root ${APP_LINKS_DIR};`, 'root /srv/sign;', file)));
    out.push(T(`${file} types block`, tag, (t) => swapInLocation(t, spec, 'default_type application/json;', 'types { }\n    default_type application/json;', file)));
    out.push(T(`${file} no cache policy`, tag, (t) => swapInLocation(t, spec, 'add_header Cache-Control', 'add_header X-Cache-Gone', file)));
    out.push(T(`${file} no nosniff`, tag, (t) => swapInLocation(t, spec, 'add_header X-Content-Type-Options', 'add_header X-Nosniff-Gone', file)));
  }
  out.push(T('AASA on the tenant host', '(q) the tenant block must not serve', (t) => swap(t, '  location = /.well-known/jwks.json {', '  location = /.well-known/apple-app-site-association { return 404; }\n  location = /.well-known/jwks.json {', 'tenant')));
  // (r) — the render wiring.
  out.push({ name: 'render step not installed', tag: '(r) the runtime image must COPY', apply: (i) => ({ ...i, dockerfile: swap(i.dockerfile, `COPY ${RENDER_SCRIPT} ${ENTRYPOINT_STEP}`, '# copy removed', 'dockerfile copy') }) });
  out.push({ name: 'render step not executable', tag: '(r) /docker-entrypoint.d/40-aramo-app-links.sh must be executable', apply: (i) => ({ ...i, dockerfile: swap(i.dockerfile, `chmod 0755 ${ENTRYPOINT_STEP}`, `chmod 0644 ${ENTRYPOINT_STEP}`, 'chmod') }) });
  out.push({ name: 'envsubst filter widened', tag: '(r) NGINX_ENVSUBST_FILTER', apply: (i) => ({ ...i, dockerfile: swap(i.dockerfile, 'ENV NGINX_ENVSUBST_FILTER=^NGINX_', 'ENV NGINX_ENVSUBST_FILTER=^(NGINX|SIGN)_', 'filter') }) });
  // (v) — the central sign-in relay block missing, serving /v1, or unlimited.
  out.push(T('no relay block', '(v) the central sign-in relay block', (t) => swap(t, 'server_name ${NGINX_AUTH_SERVER_NAME};', 'server_name relay-gone.localhost;', 'relay')));
  out.push(T('relay proxies /v1', '(v) the relay block must have exactly the locations', (t) => swap(t, '  location / {\n    return 404;\n  }\n}\n\n# ── Port-80', '  location /v1/ {\n    proxy_pass http://aramo_ats;\n  }\n  location / {\n    return 404;\n  }\n}\n\n# ── Port-80', 'relay v1')));
  out.push(T('relay /auth/ unlimited', '(v) the relay /auth/ must be rate-limited', (t) => swap(t, "limit_req zone=sign_auth burst=40 nodelay;\n    proxy_pass http://aramo_auth;\n    proxy_buffer_size       32k;\n    proxy_buffers           8 32k;\n    proxy_busy_buffers_size 64k;\n  }\n  location / {\n    return 404;", "#nolimit\n    proxy_pass http://aramo_auth;\n    proxy_buffer_size       32k;\n    proxy_buffers           8 32k;\n    proxy_busy_buffers_size 64k;\n  }\n  location / {\n    return 404;", 'relay limit')));
  // (t) — the sender API compressed again.
  out.push(T('sender API gzipped', '(t) /v1/sign/sender/ must set gzip off', (t) => swapInLocation(t, '/v1/sign/sender/', 'gzip off;', '#gzip_on_again', 'sender gzip')));
  // (k) / (n) / (u) — the vendor webhook locations (Remaining-Work Directive §3 B1, B5).
  out.push(T('no WhatsApp webhook', '(k) sign block must expose exactly', (t) => swap(t, 'location /v1/sign/messaging/whatsapp/webhook {', 'location /v1/sign/messaging/whatsapp/webhook-gone {', 'whatsapp')));
  out.push(T('no Stripe Identity webhook', '(k) sign block must expose exactly', (t) => swap(t, 'location /v1/sign/identity-verification/webhook/ {', 'location /v1/sign/identity-verification/hook/ {', 'identity')));
  out.push(T('inbound SMS to api', '(k) /v1/sign/messaging/sms/inbound/ must proxy_pass', (t) => swapInLocation(t, '/v1/sign/messaging/sms/inbound/', 'http://aramo_sign', 'http://aramo_ats', 'sms inbound upstream')));
  out.push(T('WhatsApp webhook unlimited', '(n) /v1/sign/messaging/whatsapp/webhook must be rate-limited', (t) => swapInLocation(t, '/v1/sign/messaging/whatsapp/webhook', 'limit_req zone=sign_workspace burst=20 nodelay;', '# no limit', 'whatsapp limit')));
  out.push(T('identity webhook body rewritten', '(u) /v1/sign/identity-verification/webhook/ must proxy the raw body', (t) => swapInLocation(t, '/v1/sign/identity-verification/webhook/', 'proxy_pass http://aramo_sign;', 'proxy_set_body "{}";\n    proxy_pass http://aramo_sign;', 'identity body')));
  out.push(T('template references SIGN_*', '(r) the conf template must not reference', (t) => swap(t, 'default_type application/json;', 'default_type application/json; # ${SIGN_IOS_APP_ID}', 'template var')));
  for (const v of APP_LINK_ENV) {
    out.push({ name: `compose drops ${v}`, tag: `(r) nginx environment must pass \`${v}=`, apply: (i) => ({ ...i, compose: swap(i.compose, `- ${v}=\${${v}:-}`, `- ${v}_GONE=\${${v}:-}`, v) }) });
    out.push({ name: `render ignores ${v}`, tag: `(r) the render step must read ${v}`, apply: (i) => ({ ...i, renderScript: i.renderScript.split(`\${${v}:-}`).join('') }) });
  }
  // (s) — the render step's behaviour.
  out.push({ name: 'render accepts any iOS id', tag: '(s) [malformed] apple-app-site-association', apply: (i) => ({ ...i, renderScript: swap(i.renderScript, "grep -Eq '^[A-Z0-9]{10}", "grep -Eq '^.*|[A-Z0-9]{10}", 'ios regex') }) });
  out.push({ name: 'render drops /d/*', tag: '(s) [valid] applinks paths', apply: (i) => ({ ...i, renderScript: swap(i.renderScript, '{"/":"/d/*","comment":"guest signing link"},', '', 'd path') }) });
  out.push({ name: 'render drops webcredentials', tag: '(s) [valid] apple-app-site-association webcredentials', apply: (i) => ({ ...i, renderScript: swap(i.renderScript, ',\\"webcredentials\\":{\\"apps\\":[\\"$IOS_APP_ID\\"]}}"', '}"', 'webcredentials') }) });
  out.push({ name: 'render claims every path', tag: '(s) [valid] applinks paths', apply: (i) => ({ ...i, renderScript: swap(i.renderScript, '{"/":"/s/*"', '{"/":"*"', 's path') }) });
  out.push({ name: 'render keeps a bad fingerprint list', tag: '(s) [malformed] assetlinks.json', apply: (i) => ({ ...i, renderScript: swap(i.renderScript, 'if [ "$bad" -eq 1 ] || [ -z "$fps" ]; then', 'if [ -z "$fps" ]; then', 'fp gate') }) });
  out.push({ name: 'render leaves fingerprints lower-case', tag: '(s) [valid] assetlinks.json', apply: (i) => ({ ...i, renderScript: swap(i.renderScript, " | tr 'abcdef' 'ABCDEF'", '', 'upper') }) });
  out.push({ name: 'render emits invalid JSON when unset', tag: '(s) [unset]', apply: (i) => ({ ...i, renderScript: swap(i.renderScript, "android_json='[]'", "android_json='['", 'json') }) });
  return out;
}

function runSelfTest(): void {
  const base = readRepoInputs();
  const baseIssues = checkRepo(base);
  if (baseIssues.length !== 0) throw new Error(`self-test: the repo itself must pass first (${baseIssues.length} violation(s)): ${JSON.stringify(baseIssues)}`);
  const failures: string[] = [];
  const ms = mutations();
  for (const m of ms) {
    const issues = checkRepo(m.apply(base));
    if (process.env['FRONTDOOR_SELFTEST_VERBOSE'] === '1') console.log(`  [${m.name}] → ${issues.map((i) => i.reason).join(' | ')}`);
    if (!issues.some((i) => i.reason.startsWith(m.tag) || i.reason.includes(m.tag))) {
      failures.push(`[${m.name}] expected a violation matching ${JSON.stringify(m.tag)}; got ${JSON.stringify(issues.map((i) => i.reason))}`);
    }
  }
  if (failures.length > 0) throw new Error(`self-test FAILED — ${failures.length} of ${ms.length} negative test(s) did not fire:\n  ${failures.join('\n  ')}`);
  console.log(`frontdoor:conf-check self-test ok (${ms.length} negative tests fired)`);
}

// Default run: the negative tests first (the wall must still be able to fail), then
// the repo check. `--self-test` runs only the negative tests.
function main(): void {
  if (process.env['SELF_TEST'] === '1' || process.argv.includes('--self-test')) {
    runSelfTest();
    return;
  }
  const issues = checkRepo();
  if (issues.length === 0) {
    runSelfTest();
    console.log(`frontdoor:conf-check ok (${TEMPLATE} + ${COMPOSE} + ${DOCKERFILE} + ${RENDER_SCRIPT} vs ${CONSTANTS})`);
    return;
  }
  console.error(`frontdoor:conf-check FAILED — ${issues.length} violation(s):`);
  for (const i of issues) console.error(`  ${i.where}: ${i.reason}`);
  process.exit(1);
}

main();

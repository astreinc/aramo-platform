// GLH-1 (ATS Go-Live Hardening Charter v1.5) D — production env-passthrough parity wall.
//
// The prod stack (docker-compose.prod.yml) reads secrets/config from the SHELL env: a
// bare-name `environment:` entry (`- FOO`) is PASSED THROUGH from the sourced `.env`, and a
// `${FOO}` interpolation WITHOUT a `:-default` REQUIRES that shell var to exist. Two silent
// failure modes (the D-AUTH-PLATFORM-HOSTS-1 defect class, self-documented at
// docker-compose.prod.yml:191-195):
//   (1) a var a container REQUIRES is dropped from that service's passthrough → the
//       container boots without it (crash-loop, or silently degraded/dark);
//   (2) a var the compose passes through is absent from the operator contract
//       (.env.prod.example) → the operator never sets it → it arrives empty.
//
// This wall enforces, from the two config files ONLY (no whole-repo process.env scan, per
// the GLH-1 §7 ownership rule):
//   ASSERTION 1 — every var in the per-service REQUIRED manifest (below) is a passthrough of
//                 that service. The manifest is the "fails LOUD if unset" set the compose +
//                 .env.prod.example comments already declare — the actual runtime-ownership
//                 rule, NOT every env var.
//   ASSERTION 2 — every var the compose passes through (bare-name, anchor-resolved) or
//                 requires via a no-default `${VAR}` interpolation is DOCUMENTED in
//                 .env.prod.example (incl. commented `# VAR=` optional entries).
//
// Optional (`${VAR:-default}`) interpolations, literal assignments, and build/deploy image
// overrides are NOT required — the wall never fails on them (§7: distinguish required from
// optional/build-time/host-only). YAML anchors/aliases are resolved by the parser, so the
// single-sourced `&identity_pepper ARAMO_IDENTITY_PEPPER` / `*identity_pepper` entries are
// seen on BOTH api and auth-service.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { parse } from 'yaml';

const ROOT = resolve(__dirname, '..', '..');
const COMPOSE = resolve(ROOT, 'docker-compose.prod.yml');
const ENV_EXAMPLE = resolve(ROOT, '.env.prod.example');

// Per-service REQUIRED runtime passthroughs — the vars whose absence breaks the container
// ("REQUIRED — fails LOUD if unset" per docker-compose.prod.yml / .env.prod.example). This
// is the runtime-ownership rule; adding a new fail-loud var here forces it into the compose
// passthrough AND (via assertion 2) the operator contract.
export const REQUIRED_PASSTHROUGH: Record<string, string[]> = {
  'ats-service': [
    'ARAMO_IDENTITY_PEPPER', // loadIdentityPepper fails loud (canonicalization stops)
    'ARAMO_IDENTITY_ADMISSION_POLICY', // loadIdentityAdmissionPolicy fails loud on the mint path
    'DNS_PROVIDER', // loadDnsConfig fails loud (api crash-loops)
    'MAILER_PROVIDER', // no default → fails loud at module binding
    // E-Sign production wiring (Aramo-E-Sign-Production-Service-URL-Wiring-Authorization-v1_0)
    // — failure mode (1) "silently degraded/dark": without these the api boots but every
    // E-Sign call targets its own localhost / every sign-service request is refused.
    'SIGN_SERVICE_URL', // api → sign-service origin (http://sign-service:3003)
    // Documents Amendment A3-4 — the ATS reaches Aramo Sign only through its public API as the
    // first-party aramo-ats application, and verifies Sign's webhook with its subscription secret.
    'SIGN_ATS_CLIENT_ID', // the aramo-ats application credential (token exchange + event grant)
    'SIGN_ATS_CLIENT_SECRET',
    'SIGN_EVENTS_SUBSCRIPTION_SECRET', // verifies POST /v1/integrations/sign/webhooks
    // Documents-Service Amendment A1-2 / A1-3 — failure mode (1) "silently dark": without these every
    // RTR request / compose fails closed (503) — the approved template and the tenant branding are
    // read only through the documents-service and org-service contracts.
    'DOCUMENTS_S2S_SIGNING_SECRET', // signs the approved-template contract (aramo-documents-s2s-v1)
    // Org Phase 3 Amendment A2-1 — per-caller keys (aramo-org-s2s-v2); assertOrgS2sKeys refuses boot.
    'ORG_S2S_KEY_ATS', // signs the organization-branding and display-name reads
    'ORG_TO_ATS_S2S_KEY', // verifies org-service's financials-audit read
    // Documents Amendment A3-5 — verifies platform-admin's ATS privacy read (aramo-ats-privacy-s2s-v1).
    'ATS_PRIVACY_S2S_SIGNING_SECRET',
    // COMMERCE-OWNER-1 (LOCKED) R-2 — signs the plan-access calls; assertCommerceS2sKeys refuses boot.
    'COMMERCE_S2S_KEY_ATS',
  ],
  // COMMERCE-OWNER-1 (LOCKED) R-2 / F-11 — the intake worker reads plan access (Talent Intelligence sync).
  'talent-intake-worker': ['COMMERCE_S2S_KEY_ATS'],
  // D-7(b) (LOCKED) S6 — the privacy console's ATS legal-hold reader had no caller after S3b (the Sign-scope
  // dependency rule never reads ATS documents) and is deleted, so platform-admin signs no ATS privacy read.
  'platform-admin': [
    // D-7(b) (LOCKED) R-1 — signs the authorization endpoint calls; assertOrgS2sKeys refuses boot without it.
    'ORG_S2S_KEY_PLATFORM',
    // D-7(b) (LOCKED) R-5 (S4b) — signs the personal-risk console calls (aramo-sign-s2s-v1); assertSignS2sKeys refuses boot.
    'SIGN_S2S_KEY_PLATFORM',
    // COMMERCE-OWNER-1 (LOCKED) R-11 — signs the provisioning grant and plan reads; assertCommerceS2sKeys refuses boot.
    'COMMERCE_S2S_KEY_PLATFORM',
  ],
  // Documents-Service Amendment A1-2 / A1-3 — the approved-template contract refuses the ATS without
  // its key, and every branding read (logo capture, previews, the Sign render letterhead) needs the
  // org key.
  'documents-service': [
    'DOCUMENTS_S2S_SIGNING_SECRET', // verifies the ATS's approved-template requests
    'ORG_S2S_KEY_DOCUMENTS', // signs the organization calls (Org Phase 3 A2-1; refuses boot without it)
    'COMMERCE_S2S_KEY_DOCUMENTS', // COMMERCE-OWNER-1 R-2 — signs the plan reads (refuses boot without it)
  ],
  // Org Phase 3 Amendment A2-1 — org-service verifies each product with its own key and signs its
  // financials-audit read of the ATS; assertOrgS2sKeys('org-service') refuses boot without any.
  // D-7(b) (LOCKED) R-1 — plus the auth-service and platform-admin keys (authorization endpoint callers).
  // D-7(b) (LOCKED) PO ruling H1 — plus AUTH_S2S_KEY_ORG (the account-retirement sign-in link removal;
  // assertAuthS2sKeys('org-service') refuses boot without it).
  // COMMERCE-OWNER-1 (LOCKED) F-5 — plus ORG_S2S_KEY_COMMERCE (commerce-service is an organization caller);
  // R-2 — plus COMMERCE_S2S_KEY_ORG (signs the signup grant and the R-1 plan read).
  'org-service': ['ORG_S2S_KEY_SIGN', 'ORG_S2S_KEY_ATS', 'ORG_S2S_KEY_DOCUMENTS', 'ORG_S2S_KEY_AUTH', 'ORG_S2S_KEY_PLATFORM', 'ORG_S2S_KEY_COMMERCE', 'ORG_TO_ATS_S2S_KEY', 'AUTH_S2S_KEY_ORG', 'SIGN_S2S_KEY_ORG', 'COMMERCE_S2S_KEY_ORG'],
  // COMMERCE-OWNER-1 (LOCKED bddec0fe) R-2 / F-5 — commerce-service verifies every caller with its own key
  // (assertCommerceS2sKeys refuses boot without any) and signs its organization calls (assertOrgS2sKeys).
  'commerce-service': [
    'COMMERCE_S2S_KEY_ATS',
    'COMMERCE_S2S_KEY_SIGN',
    'COMMERCE_S2S_KEY_ORG',
    'COMMERCE_S2S_KEY_DOCUMENTS',
    'COMMERCE_S2S_KEY_PLATFORM',
    'ORG_S2S_KEY_COMMERCE',
    // COMMERCE-OWNER-1 (LOCKED) S4a — the Sign billing routes and workers moved here (R-6): the Sign session's
    // token audience and key (every billing route is 401 without them), the mailer (no default ⇒ fails loud at
    // module binding) and its SES credentials (the renewal notice; same as sign-service).
    'AUTH_AUDIENCE',
    'AUTH_PUBLIC_KEY',
    'MAILER_PROVIDER',
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
  ],
  'sign-service': [
    // Documents Amendment A3-3 (D-4) — sign-service refuses to boot without the Sign bucket.
    'SIGN_ARTIFACT_BUCKET',
    'SIGN_WEBHOOK_SIGNING_SECRET', // signs the aramo-sign-s2s-v1 template requests to documents-service
    'ORG_S2S_KEY_SIGN', // signs the organization calls (Org Phase 3 A2-1; refuses boot without it)
    // D-7(b) (LOCKED) R-2 — signs the sign-in provider read (aramo-auth-s2s-v1); assertAuthS2sKeys refuses boot.
    'AUTH_S2S_KEY_SIGN',
    // D-7(b) (LOCKED) R-5 (S4b) — verifies the personal-risk callers (aramo-sign-s2s-v1); assertSignS2sKeys refuses boot.
    'SIGN_S2S_KEY_ORG',
    'SIGN_S2S_KEY_PLATFORM',
    'COMMERCE_S2S_KEY_SIGN', // COMMERCE-OWNER-1 R-2 / R-4 / F-7 — signs the plan reads (refuses boot without it)
    'SIGN_WEB_BASE_URL', // signer link base (https://sign.aramo.ai); unset ⇒ no invitation sent
    // SES credentials — without them the SDK uses the Lightsail instance role (no ses:SendEmail)
    // and every signer invitation/reminder is dropped.
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
  ],
  'auth-service': [
    'ARAMO_IDENTITY_PEPPER', // shared pepper (Portal P1 eligibility fingerprint) — must match api
    'MAILER_PROVIDER', // portal login mail rides the SES mailer path
    // D-7(b) (LOCKED) R-1 — signs the authorization endpoint calls; assertOrgS2sKeys refuses boot without it.
    'ORG_S2S_KEY_AUTH',
    // D-7(b) (LOCKED) R-2 / R-5, PO ruling H1 — verifies the sign-in link contracts (aramo-auth-s2s-v1);
    // assertAuthS2sKeys('auth-service') refuses boot without either.
    'AUTH_S2S_KEY_ORG',
    'AUTH_S2S_KEY_SIGN',
  ],
};

// Per-service REQUIRED guarded interpolations — vars a service consumes INSIDE a built value
// (e.g. a URL assembled from parts) behind a `${VAR:?message}` guard, so compose refuses to
// start without them. ATI-SEP-1 T0: talent-intelligence-service builds
// INTELLIGENCE_DATABASE_URL from INTELLIGENCE_DB_PASSWORD; dropping the guard would boot the
// service against an empty password. ASSERTION 1b keeps the guard; ASSERTION 2b documents
// every guarded var (incl. POSTGRES_PASSWORD) in the operator contract.
export const REQUIRED_GUARDED: Record<string, string[]> = {
  'talent-intelligence-service': ['INTELLIGENCE_DB_PASSWORD'],
  // Org Phase 3 Amendment A2-4 (v1.1) — org-service's own AWS principal (org-service-iam.tf).
  'org-service': ['ORG_AWS_ACCESS_KEY_ID', 'ORG_AWS_SECRET_ACCESS_KEY'],
};

// Per-service REQUIRED literal pins — `VAR=value` assignments whose exact value is the
// topology contract, so a dropped or flipped pin silently changes which container does the
// work. ATI-SEP-1 A3: the ATS talent outbox is drained by the talent-intake-worker ONLY; an
// api that also drained would double-dispatch, a worker that did not would leave every
// talent.* event undelivered. ASSERTION 1c keeps both pins.
export const REQUIRED_LITERAL: Record<string, Record<string, string>> = {
  'ats-service': { ATS_TALENT_EVENTS_DRAIN_ENABLED: '0' },
  'talent-intake-worker': { ATS_TALENT_EVENTS_DRAIN_ENABLED: '1' },
};

export interface ComposeEnvModel {
  /** service id -> bare-name passthrough vars (anchor-resolved) */
  passthroughByService: Record<string, string[]>;
  /** every bare-name passthrough var across all services */
  allPassthrough: Set<string>;
  /** vars required via a no-default `${VAR}` interpolation anywhere in the file */
  requiredInterpolations: Set<string>;
  /** service id -> vars referenced behind a `${VAR:?message}` guard in its environment */
  guardedByService: Record<string, string[]>;
  /** every `${VAR:?message}` guarded var anywhere in the file */
  requiredGuards: Set<string>;
  /** service id -> literal `VAR=value` assignments (list-form environment) */
  literalByService: Record<string, Record<string, string>>;
}

/** Extract passthrough + required-interpolation vars from a compose document + its raw text. */
export function parseComposeEnv(composeText: string): ComposeEnvModel {
  const doc = parse(composeText) as {
    services?: Record<string, { environment?: unknown }>;
  };
  const services = doc.services ?? {};
  const passthroughByService: Record<string, string[]> = {};
  const allPassthrough = new Set<string>();
  const guardedByService: Record<string, string[]> = {};
  const literalByService: Record<string, Record<string, string>> = {};

  for (const [svc, def] of Object.entries(services)) {
    const env = def?.environment;
    const bare: string[] = [];
    const literal: Record<string, string> = {};
    if (Array.isArray(env)) {
      for (const raw of env) {
        const entry = String(raw);
        // Bare-name passthrough = a list entry with NO '=' (value comes from the shell env).
        if (!entry.includes('=')) bare.push(entry.trim());
        else {
          const eq = entry.indexOf('=');
          literal[entry.slice(0, eq).trim()] = entry.slice(eq + 1).trim();
        }
      }
    }
    if (Object.keys(literal).length) literalByService[svc] = literal;
    // Map-form environment (e.g. postgres) is always assigned key: value — never a
    // bare-name passthrough — so it contributes nothing here.
    if (bare.length) {
      passthroughByService[svc] = bare;
      for (const v of bare) allPassthrough.add(v);
    }
    const entries = Array.isArray(env)
      ? env.map(String)
      : Object.values((env ?? {}) as Record<string, unknown>).map(String);
    const guarded = new Set<string>();
    for (const entry of entries) {
      for (const g of entry.matchAll(/\$\{([A-Z_][A-Z0-9_]*):\?/g)) guarded.add(g[1]);
    }
    if (guarded.size) guardedByService[svc] = [...guarded];
  }

  // No-default interpolations `${VAR}` (a `${VAR:-...}` / `${VAR:?...}` has a default/guard
  // and is therefore optional). Scanned from raw text — interpolations are literal.
  const requiredInterpolations = new Set<string>();
  const noDefault = /\$\{([A-Z_][A-Z0-9_]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = noDefault.exec(composeText)) !== null) requiredInterpolations.add(m[1]);

  const requiredGuards = new Set<string>();
  for (const g of composeText.matchAll(/\$\{([A-Z_][A-Z0-9_]*):\?/g)) requiredGuards.add(g[1]);

  return {
    passthroughByService,
    allPassthrough,
    requiredInterpolations,
    guardedByService,
    requiredGuards,
    literalByService,
  };
}

/** Keys documented in .env.prod.example (incl. commented `# VAR=` optional entries). */
export function documentedKeys(envExampleText: string): Set<string> {
  const keys = new Set<string>();
  const re = /^\s*#?\s*([A-Z_][A-Z0-9_]*)=/;
  for (const line of envExampleText.split('\n')) {
    const mm = re.exec(line);
    if (mm) keys.add(mm[1]);
  }
  return keys;
}

export interface EnvViolation {
  kind:
    | 'required-not-passed-through'
    | 'passthrough-not-documented'
    | 'required-interp-not-documented'
    | 'required-guard-missing'
    | 'guarded-not-documented'
    | 'required-literal-mismatch';
  var: string;
  service?: string;
  /** required-literal-mismatch: the pinned value the manifest expects */
  expected?: string;
}

export function validateEnvPassthrough(
  model: ComposeEnvModel,
  documented: Set<string>,
  requiredManifest: Record<string, string[]> = REQUIRED_PASSTHROUGH,
  guardedManifest: Record<string, string[]> = REQUIRED_GUARDED,
  literalManifest: Record<string, Record<string, string>> = REQUIRED_LITERAL,
): EnvViolation[] {
  const violations: EnvViolation[] = [];

  // ASSERTION 1 — every manifest-required var is a passthrough of its service.
  for (const [svc, vars] of Object.entries(requiredManifest)) {
    const have = new Set(model.passthroughByService[svc] ?? []);
    for (const v of vars) {
      if (!have.has(v))
        violations.push({ kind: 'required-not-passed-through', var: v, service: svc });
    }
  }

  // ASSERTION 1b — every manifest-guarded var is `${VAR:?}`-guarded in its service.
  for (const [svc, vars] of Object.entries(guardedManifest)) {
    const have = new Set(model.guardedByService[svc] ?? []);
    for (const v of vars) {
      if (!have.has(v)) violations.push({ kind: 'required-guard-missing', var: v, service: svc });
    }
  }

  // ASSERTION 1c — every manifest-pinned literal is assigned exactly that value.
  for (const [svc, pins] of Object.entries(literalManifest)) {
    const have = model.literalByService[svc] ?? {};
    for (const [v, expected] of Object.entries(pins)) {
      if (have[v] !== expected)
        violations.push({ kind: 'required-literal-mismatch', var: v, service: svc, expected });
    }
  }

  // ASSERTION 2 — every passthrough var is documented in the operator contract.
  for (const v of model.allPassthrough) {
    if (!documented.has(v)) violations.push({ kind: 'passthrough-not-documented', var: v });
  }
  // ... and every no-default interpolation var is documented too.
  for (const v of model.requiredInterpolations) {
    if (!documented.has(v)) violations.push({ kind: 'required-interp-not-documented', var: v });
  }
  // ASSERTION 2b — and every `${VAR:?}`-guarded var (the compose refuses to start without it).
  for (const v of model.requiredGuards) {
    if (!documented.has(v)) violations.push({ kind: 'guarded-not-documented', var: v });
  }

  return violations;
}

// ASSERTION 3 — local-development settings never reach production. These are read
// by code only to make a laptop stack usable (local mailbox, LocalStack endpoints,
// local tenant-host links, the dark Sign tile switch); none may appear in the prod
// compose. And every service that sends mail must run NODE_ENV=production — the
// guard that makes the local outbox mailer refuse to start there.
export const LOCAL_ONLY_VARS: readonly RegExp[] = [/\bMAILER_OUTBOX_[A-Z_]*\b/, /\bSES_ENDPOINT\b/, /\bAWS_SECRETS_MANAGER_ENDPOINT\b/, /\bLOCAL_MAIL\b/, /MAILER_PROVIDER\s*=\s*outbox/];

export function validateLocalOnly(composeText: string): string[] {
  const problems: string[] = [];
  for (const re of LOCAL_ONLY_VARS) {
    if (re.test(composeText)) problems.push(`local-development setting ${re.source} appears in docker-compose.prod.yml`);
  }
  const doc = parse(composeText) as { services?: Record<string, { environment?: unknown }> } | null;
  for (const [svc, def] of Object.entries(doc?.services ?? {})) {
    const env = Array.isArray(def.environment) ? def.environment.map(String) : Object.entries((def.environment ?? {}) as Record<string, unknown>).map(([k, v]) => `${k}=${String(v)}`);
    const sendsMail = env.some((e) => e === 'MAILER_PROVIDER' || e.startsWith('MAILER_PROVIDER='));
    if (sendsMail && !env.includes('NODE_ENV=production')) problems.push(`service "${svc}" sends mail but does not set NODE_ENV=production`);
  }
  return problems;
}

// ASSERTION 4 — ATI-SEP-1 (ADR-0036) "the ATS works with Talent Intelligence absent":
// in the ATS services NO Talent Intelligence var (INTELLIGENCE_* / TI_*) may be
// required — never a `${VAR:?}` guard, never a no-default `${VAR}` interpolation,
// never a REQUIRED_PASSTHROUGH entry. Bare-name passthroughs and `${VAR:-default}`
// are fine (unset ⇒ the integration is inert, outcome TI_NOT_CONFIGURED).
export const TI_ABSENT_SERVICES: readonly string[] = ['ats-service', 'talent-intake-worker'];
const TI_VAR = /^(INTELLIGENCE_|TI_)/;

export function validateIntelligenceOptional(
  composeText: string,
  requiredManifest: Record<string, string[]> = REQUIRED_PASSTHROUGH,
  services: readonly string[] = TI_ABSENT_SERVICES,
): string[] {
  const problems: string[] = [];
  const doc = parse(composeText) as { services?: Record<string, { environment?: unknown }> } | null;
  for (const svc of services) {
    const def = doc?.services?.[svc];
    if (def === undefined) continue;
    const env = Array.isArray(def.environment)
      ? def.environment.map(String)
      : Object.entries((def.environment ?? {}) as Record<string, unknown>).map(([k, v]) => `${k}=${String(v)}`);
    for (const entry of env) {
      for (const g of entry.matchAll(/\$\{([A-Z_][A-Z0-9_]*)(:\?|\})/g)) {
        if (TI_VAR.test(g[1])) problems.push(`service "${svc}" REQUIRES Talent Intelligence var ${g[1]} (\${${g[1]}${g[2] === ':?' ? ':?' : ''}…}) — TI must stay optional for the ATS`);
      }
    }
    for (const v of requiredManifest[svc] ?? []) {
      if (TI_VAR.test(v)) problems.push(`REQUIRED_PASSTHROUGH lists Talent Intelligence var ${v} for "${svc}" — TI must stay optional for the ATS`);
    }
  }
  return problems;
}

// ASSERTION 5 — Org Phase 3 Amendment A2-4 (v1.1): a service with its OWN AWS principal runs on
// exactly that credential. Its AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY must be mapped from its own
// guarded pair (`AWS_ACCESS_KEY_ID=\${ORG_AWS_ACCESS_KEY_ID:?…}`); a bare-name passthrough of the
// box-wide key, or any other source, is refused.
export const OWN_AWS_PRINCIPAL: Readonly<Record<string, string>> = {
  'org-service': 'ORG_AWS_',
  'documents-service': 'DOCUMENTS_AWS_',
};

export function validateOwnAwsPrincipal(composeText: string, owners: Readonly<Record<string, string>> = OWN_AWS_PRINCIPAL): string[] {
  const problems: string[] = [];
  const doc = parse(composeText) as { services?: Record<string, { environment?: unknown }> } | null;
  for (const [svc, prefix] of Object.entries(owners)) {
    const def = doc?.services?.[svc];
    if (def === undefined) {
      problems.push(`service "${svc}" is missing (it must run on its own AWS principal ${prefix}*)`);
      continue;
    }
    const env = Array.isArray(def.environment)
      ? def.environment.map(String)
      : Object.entries((def.environment ?? {}) as Record<string, unknown>).map(([k, v]) => `${k}=${String(v)}`);
    for (const key of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY']) {
      const entries = env.filter((e) => e === key || e.startsWith(`${key}=`));
      const want = new RegExp(`^${key}=\\$\\{${prefix}${key.slice('AWS_'.length)}:\\?[^}]*\\}$`);
      if (entries.length !== 1 || !want.test(entries[0] ?? '')) {
        problems.push(`service "${svc}" must set ${key} only from its own principal (${key}=\${${prefix}${key.slice('AWS_'.length)}:?…}); found ${entries.length === 0 ? 'none' : entries.join(' | ')}`);
      }
    }
  }
  return problems;
}

// ── Embedded selftest (isolated fixtures; the "seeded missing-passthrough" proof) ────────
function selftest(): void {
  // Fixture 1 — a service that DROPS a required passthrough (assertion 1).
  const dropCompose = `
services:
  api:
    environment:
      - MAILER_PROVIDER
`; // ARAMO_IDENTITY_PEPPER / ADMISSION_POLICY / DNS_PROVIDER omitted
  const dropModel = parseComposeEnv(dropCompose);
  const dropDocs = new Set([
    'MAILER_PROVIDER',
    'ARAMO_IDENTITY_PEPPER',
    'ARAMO_IDENTITY_ADMISSION_POLICY',
    'DNS_PROVIDER',
  ]);
  const v1 = validateEnvPassthrough(dropModel, dropDocs, {
    api: ['ARAMO_IDENTITY_PEPPER', 'MAILER_PROVIDER'],
  });
  const caughtDrop = v1.some(
    (x) => x.kind === 'required-not-passed-through' && x.var === 'ARAMO_IDENTITY_PEPPER',
  );

  // Fixture 2 — a passthrough var absent from the operator contract (assertion 2).
  const undocCompose = `
services:
  api:
    environment:
      - GLH1_FIXTURE_UNDOCUMENTED
`;
  const undocModel = parseComposeEnv(undocCompose);
  const v2 = validateEnvPassthrough(undocModel, new Set(), {});
  const caughtUndoc = v2.some(
    (x) => x.kind === 'passthrough-not-documented' && x.var === 'GLH1_FIXTURE_UNDOCUMENTED',
  );

  // Fixture 3 — YAML anchor/alias resolution (the pepper is single-sourced across services).
  const anchorCompose = `
services:
  api:
    environment:
      - &p ARAMO_IDENTITY_PEPPER
  auth-service:
    environment:
      - *p
`;
  const anchorModel = parseComposeEnv(anchorCompose);
  const resolvedBoth =
    (anchorModel.passthroughByService['api'] ?? []).includes('ARAMO_IDENTITY_PEPPER') &&
    (anchorModel.passthroughByService['auth-service'] ?? []).includes('ARAMO_IDENTITY_PEPPER');

  // Fixture 4 — a local-only setting and a mail service without NODE_ENV=production.
  const localProblems = validateLocalOnly(`
services:
  sign-service:
    environment:
      - MAILER_PROVIDER
      - MAILER_OUTBOX_DIR=/tmp/mail
`);
  const caughtLocal = localProblems.some((x) => x.includes('MAILER_OUTBOX')) && localProblems.some((x) => x.includes('NODE_ENV=production'));

  // Fixture 5 — a guarded URL part: dropped guard (1b) and undocumented guard (2b).
  const guardModel = parseComposeEnv(`
services:
  talent-intelligence-service:
    environment:
      - INTELLIGENCE_DATABASE_URL=postgresql://u:\${FIXTURE_GUARDED_PW:?must be set}@postgres:5432/db
  other:
    environment:
      - X=\${FIXTURE_UNGUARDED:-x}
`);
  const v5 = validateEnvPassthrough(guardModel, new Set(), {}, {
    'talent-intelligence-service': ['FIXTURE_GUARDED_PW'],
    other: ['FIXTURE_UNGUARDED'],
  });
  const caughtGuard =
    v5.some((x) => x.kind === 'guarded-not-documented' && x.var === 'FIXTURE_GUARDED_PW') &&
    v5.some((x) => x.kind === 'required-guard-missing' && x.var === 'FIXTURE_UNGUARDED') &&
    !v5.some((x) => x.kind === 'required-guard-missing' && x.var === 'FIXTURE_GUARDED_PW');

  // Fixture 6 — a flipped literal pin and a dropped one (assertion 1c).
  const pinModel = parseComposeEnv(`
services:
  api:
    environment:
      - FIXTURE_PIN=1
  worker:
    environment:
      - OTHER=1
`);
  const v6 = validateEnvPassthrough(pinModel, new Set(['OTHER', 'FIXTURE_PIN']), {}, {}, {
    api: { FIXTURE_PIN: '0' },
    worker: { FIXTURE_PIN: '1', OTHER: '1' },
  });
  const caughtPin =
    v6.some((x) => x.kind === 'required-literal-mismatch' && x.service === 'api' && x.var === 'FIXTURE_PIN') &&
    v6.some((x) => x.kind === 'required-literal-mismatch' && x.service === 'worker' && x.var === 'FIXTURE_PIN') &&
    !v6.some((x) => x.kind === 'required-literal-mismatch' && x.var === 'OTHER');

  // Fixture 7 — a Talent Intelligence var made REQUIRED in an ATS service (assertion 4).
  const tiProblems = validateIntelligenceOptional(
    `
services:
  ats-service:
    environment:
      - INTELLIGENCE_ATS_CLIENT_ID=\${INTELLIGENCE_ATS_CLIENT_ID:?must be set}
      - INTELLIGENCE_SERVICE_URL=\${INTELLIGENCE_SERVICE_URL:-http://ti:3004}
      - INTELLIGENCE_ATS_CLIENT_SECRET
  talent-intake-worker:
    environment:
      - TI_FIXTURE=\${TI_FIXTURE}
`,
    { 'ats-service': ['INTELLIGENCE_WEBHOOK_SIGNING_SECRET'] },
  );
  const caughtTi =
    tiProblems.some((x) => x.includes('INTELLIGENCE_ATS_CLIENT_ID')) &&
    tiProblems.some((x) => x.includes('TI_FIXTURE')) &&
    tiProblems.some((x) => x.includes('REQUIRED_PASSTHROUGH')) &&
    !tiProblems.some((x) => x.includes('INTELLIGENCE_SERVICE_URL') || x.includes('INTELLIGENCE_ATS_CLIENT_SECRET'));

  // Fixture 8 — a service with its own principal that also gets (or only gets) the box-wide key (assertion 5).
  const ownOk = validateOwnAwsPrincipal(
    `
services:
  org-service:
    environment:
      - AWS_ACCESS_KEY_ID=\${ORG_AWS_ACCESS_KEY_ID:?must be set}
      - AWS_SECRET_ACCESS_KEY=\${ORG_AWS_SECRET_ACCESS_KEY:?must be set}
`,
    { 'org-service': 'ORG_AWS_' },
  );
  const ownBox = validateOwnAwsPrincipal(
    `
services:
  org-service:
    environment:
      - AWS_ACCESS_KEY_ID
      - AWS_SECRET_ACCESS_KEY=\${ORG_AWS_SECRET_ACCESS_KEY:?must be set}
`,
    { 'org-service': 'ORG_AWS_' },
  );
  const caughtOwn = ownOk.length === 0 && ownBox.length === 1 && (ownBox[0] ?? '').includes('AWS_ACCESS_KEY_ID');

  if (!caughtDrop || !caughtUndoc || !resolvedBoth || !caughtLocal || !caughtGuard || !caughtPin || !caughtTi || !caughtOwn) {
    console.error(
      `SELFTEST FAILED: env-passthrough checker vacuous (drop=${caughtDrop} undoc=${caughtUndoc} anchor=${resolvedBoth} local=${caughtLocal} guard=${caughtGuard} pin=${caughtPin} ti=${caughtTi} own=${caughtOwn}).`,
    );
    process.exit(2);
  }
}

function main(): void {
  selftest();
  const model = parseComposeEnv(readFileSync(COMPOSE, 'utf8'));
  const documented = documentedKeys(readFileSync(ENV_EXAMPLE, 'utf8'));
  const violations = validateEnvPassthrough(model, documented);
  const localOnly = validateLocalOnly(readFileSync(COMPOSE, 'utf8'));
  if (localOnly.length > 0) {
    console.error('✗ local-development settings would reach production:');
    for (const p of localOnly) console.error(`  - ${p}`);
    process.exit(1);
  }
  const ownAws = validateOwnAwsPrincipal(readFileSync(COMPOSE, 'utf8'));
  if (ownAws.length > 0) {
    console.error('✗ a service with its own AWS principal must not get the box-wide key (Org Phase 3 A2-4):');
    for (const p of ownAws) console.error(`  - ${p}`);
    process.exit(1);
  }
  const tiRequired = validateIntelligenceOptional(readFileSync(COMPOSE, 'utf8'));
  if (tiRequired.length > 0) {
    console.error('✗ Talent Intelligence must stay optional for the ATS (ATI-SEP-1):');
    for (const p of tiRequired) console.error(`  - ${p}`);
    process.exit(1);
  }
  if (violations.length > 0) {
    console.error('✗ env-passthrough parity violations:');
    for (const v of violations) {
      if (v.kind === 'required-not-passed-through')
        console.error(
          `  - REQUIRED var "${v.var}" is not passed through to service "${v.service}" (container would boot without it).`,
        );
      else if (v.kind === 'required-guard-missing')
        console.error(
          `  - REQUIRED guarded var "${v.var}" is not \${${v.var}:?} -guarded in service "${v.service}" (it would boot with an empty value).`,
        );
      else if (v.kind === 'required-literal-mismatch')
        console.error(
          `  - REQUIRED pin "${v.var}=${v.expected ?? ''}" is missing or different in service "${v.service}".`,
        );
      else if (v.kind === 'guarded-not-documented')
        console.error(
          `  - guarded var "${v.var}" (compose refuses to start without it) is NOT documented in .env.prod.example.`,
        );
      else if (v.kind === 'passthrough-not-documented')
        console.error(
          `  - passthrough var "${v.var}" is NOT documented in .env.prod.example (operator never sets it → arrives empty).`,
        );
      else
        console.error(
          `  - required interpolation var "${v.var}" is NOT documented in .env.prod.example.`,
        );
    }
    process.exit(1);
  }
  console.log(
    `✓ env-passthrough: ${model.allPassthrough.size} passthrough + ${model.requiredInterpolations.size} required-interp + ${model.requiredGuards.size} guarded vars all documented; ${Object.values(REQUIRED_PASSTHROUGH).flat().length} required-manifest + ${Object.values(REQUIRED_GUARDED).flat().length} guarded-manifest + ${Object.values(REQUIRED_LITERAL).flatMap((p) => Object.keys(p)).length} literal-pin entries wired.`,
  );
}

main();

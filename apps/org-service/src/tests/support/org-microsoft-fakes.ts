import { generateKeyPairSync } from 'node:crypto';

import { SignJWT, exportJWK, importPKCS8, importSPKI } from 'jose';

import type { OrgMicrosoftAppCredential, OrgMicrosoftAppCredentialSource } from '../../app/microsoft/microsoft-app-credential.source.js';
import { OrgMicrosoftConnectionService } from '../../app/microsoft/microsoft-connection.service.js';
import { OrgMicrosoftGraphClient } from '../../app/microsoft/microsoft-graph.client.js';
import type { OrgMicrosoftFetch } from '../../app/microsoft/microsoft-http.js';
import { OrgMicrosoftOAuthStateService } from '../../app/microsoft/microsoft-oauth-state.service.js';
import { OrgMicrosoftTokenCache } from '../../app/microsoft/microsoft-token-cache.js';

// Phase 3b test support — an in-memory org_integration store, a recording fetch (nothing reaches
// Microsoft), a runtime-generated test key (no key material is checked in) and the wired service.

export const TENANT = '01900000-0000-7000-8000-0000000000aa';
export const OTHER_TENANT = '01900000-0000-7000-8000-0000000000bb';
export const ADMIN = '01900000-0000-7000-8000-0000000000c1';
export const MS_TENANT = '72f988bf-86f1-41af-91ab-2d7cd011db47';
export const CLIENT_ID = '11111111-2222-3333-4444-555555555555';

type Row = Record<string, unknown>;

function matches(row: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (v !== null && typeof v === 'object' && !(v instanceof Date) && 'gt' in (v as Row)) {
      const gt = (v as { gt: Date }).gt;
      return row[k] instanceof Date && (row[k] as Date).getTime() > gt.getTime();
    }
    if (v instanceof Date) return row[k] instanceof Date && (row[k] as Date).getTime() === v.getTime();
    return row[k] === v;
  });
}

export class FakeOrgIntegrationDb {
  connections: Row[] = [];
  sites: Row[] = [];
  states: Row[] = [];
  /** Every value ever written, for "never persisted" assertions. */
  writes: unknown[] = [];

  private uniqueConn(data: Row, selfId?: unknown): void {
    for (const c of this.connections) {
      if (c['id'] === selfId) continue;
      if (c['tenant_id'] === data['tenant_id'] || (data['ms_tenant_id'] != null && c['ms_tenant_id'] === data['ms_tenant_id'])) {
        throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
      }
    }
  }

  microsoftConnection = {
    findUnique: async (args: { where: Row; select?: unknown }): Promise<unknown> => {
      const row = this.connections.find((c) => matches(c, args.where));
      if (row === undefined) return null;
      if (args.select === undefined) return { ...row };
      const sites = this.sites
        .filter((s) => s['connection_id'] === row['id'])
        .sort((a, b) => (a['granted_at'] as Date).getTime() - (b['granted_at'] as Date).getTime());
      return { ...row, sites: sites.map((s) => ({ ...s })) };
    },
    create: async (args: { data: Row }): Promise<unknown> => {
      this.writes.push(args.data);
      const row = { status: 'PENDING', sign_enabled: false, ats_enabled: false, ms_tenant_id: null, ...args.data };
      this.uniqueConn(row);
      this.connections.push(row);
      return row;
    },
    update: async (args: { where: { id: string }; data: Row }): Promise<unknown> => {
      this.writes.push(args.data);
      const row = this.connections.find((c) => c['id'] === args.where.id);
      if (row === undefined) throw new Error('not found');
      this.uniqueConn({ ...row, ...args.data }, row['id']);
      Object.assign(row, args.data);
      return row;
    },
  };

  sharePointSite = {
    findUnique: async (args: { where: { connection_id_site_id: { connection_id: string; site_id: string } } }): Promise<unknown> => {
      const k = args.where.connection_id_site_id;
      const row = this.sites.find((s) => s['connection_id'] === k.connection_id && s['site_id'] === k.site_id);
      return row === undefined ? null : { ...row };
    },
    upsert: async (args: { where: { connection_id_site_id: { connection_id: string; site_id: string } }; create: Row; update: Row }): Promise<unknown> => {
      this.writes.push(args.create, args.update);
      const k = args.where.connection_id_site_id;
      const row = this.sites.find((s) => s['connection_id'] === k.connection_id && s['site_id'] === k.site_id);
      if (row !== undefined) return Object.assign(row, args.update);
      const created = { ...args.create };
      this.sites.push(created);
      return created;
    },
    update: async (args: { where: { id: string }; data: Row }): Promise<unknown> => {
      this.writes.push(args.data);
      const row = this.sites.find((s) => s['id'] === args.where.id);
      if (row === undefined) throw new Error('not found');
      return Object.assign(row, args.data);
    },
    updateMany: async (args: { where: Row; data: Row }): Promise<{ count: number }> => {
      this.writes.push(args.data);
      const rows = this.sites.filter((s) => matches(s, args.where));
      for (const r of rows) Object.assign(r, args.data);
      return { count: rows.length };
    },
  };

  microsoftOAuthState = {
    create: async (args: { data: Row }): Promise<unknown> => {
      this.writes.push(args.data);
      this.states.push({ used_at: null, ...args.data });
      return args.data;
    },
    findUnique: async (args: { where: { state_digest: string } }): Promise<never> => {
      const row = this.states.find((s) => s['state_digest'] === args.where.state_digest);
      return (row === undefined ? null : { ...row }) as never;
    },
    updateMany: async (args: { where: Row; data: Row }): Promise<{ count: number }> => {
      this.writes.push(args.data);
      const rows = this.states.filter((s) => matches(s, args.where));
      for (const r of rows) Object.assign(r, args.data);
      return { count: rows.length };
    },
  };
}

export interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

export type FetchRoute = (call: FetchCall) => { status: number; body?: unknown } | undefined | Promise<{ status: number; body?: unknown } | undefined>;

export function recordingFetch(routes: FetchRoute[]): { fetch: OrgMicrosoftFetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetch: OrgMicrosoftFetch = async (url, init) => {
    const call: FetchCall = { url, method: init.method, headers: init.headers, ...(init.body === undefined ? {} : { body: init.body }) };
    calls.push(call);
    for (const r of routes) {
      const out = await r(call);
      if (out !== undefined) return { ok: out.status >= 200 && out.status < 300, status: out.status, json: async () => out.body ?? {} };
    }
    return { ok: false, status: 599, json: async () => ({}) };
  };
  return { fetch, calls };
}

let keyPair: { publicKey: string; privateKey: string } | null = null;
export function testKeys(): { publicKey: string; privateKey: string } {
  keyPair ??= generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  return keyPair;
}

export const TEST_X5T = Buffer.from('ab'.repeat(20), 'hex').toString('base64url');

export function testCredentialSource(): OrgMicrosoftAppCredentialSource & { reads: number } {
  const src = {
    reads: 0,
    get: async (): Promise<OrgMicrosoftAppCredential> => {
      src.reads++;
      return { private_key_pem: testKeys().privateKey, x5t: TEST_X5T };
    },
  };
  return src;
}

/** A fake Microsoft access token (JWT-shaped, unsigned) carrying a tenant id. */
export function fakeMsToken(tid: string, marker: string): string {
  const b = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');
  return `${b({ alg: 'none' })}.${b({ tid, marker })}.sig-${marker}`;
}

// ── Amendment A1-1 — the proof-of-tenant sign-in (ID token signed by a runtime key, JWKS served) ──

export const PROOF_KID = 'pact-test-kid';
export const PROOF_CODE = 'proof-code-secret-marker';

export interface ProofScript {
  /** tid / iss tenant of the ID token Microsoft "returns". */
  tid: string;
  /** The nonce the ID token carries; '' ⇒ the one in the last proof sign-in URL. */
  nonce: string;
  aud?: string;
  iss?: string;
  expSec?: number;
  /** Sign with a different key than the JWKS publishes. */
  wrongKey?: boolean;
  lastNonce: string;
  idTokens: string[];
  jwksFetches: number;
}

let otherKey: string | null = null;

export async function signIdToken(p: ProofScript): Promise<string> {
  otherKey ??= generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
  const key = await importPKCS8(p.wrongKey === true ? otherKey : testKeys().privateKey, 'RS256');
  const now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({ tid: p.tid, nonce: p.nonce === '' ? p.lastNonce : p.nonce, name: 'Admin', marker: 'id-token-secret-marker' })
    .setProtectedHeader({ alg: 'RS256', kid: PROOF_KID, typ: 'JWT' })
    .setIssuer(p.iss ?? `https://login.microsoftonline.com/${p.tid}/v2.0`)
    .setAudience(p.aud ?? CLIENT_ID)
    .setIssuedAt(now)
    .setExpirationTime(p.expSec ?? now + 3600)
    .sign(key);
  p.idTokens.push(token);
  return token;
}

export async function testJwks(): Promise<{ keys: Array<Record<string, unknown>> }> {
  const jwk = await exportJWK(await importSPKI(testKeys().publicKey, 'RS256'));
  return { keys: [{ ...jwk, kid: PROOF_KID, use: 'sig', alg: 'RS256' }] };
}

/** Async routes for the proof: the token endpoint (for the consent tenant) and the JWKS. */
export function proofRoutes(p: ProofScript, consentTenant: string = MS_TENANT): AsyncFetchRoute[] {
  return [
    async (c) => {
      if (c.url !== `https://login.microsoftonline.com/${consentTenant}/oauth2/v2.0/token`) return undefined;
      const form = new URLSearchParams(c.body);
      if (form.get('scope') !== 'openid profile') return undefined;
      return { status: 200, body: { id_token: await signIdToken(p), access_token: 'proof-access-secret-marker', token_type: 'Bearer', expires_in: 3599 } };
    },
    async (c) => {
      if (c.url !== `https://login.microsoftonline.com/${consentTenant}/discovery/v2.0/keys`) return undefined;
      p.jwksFetches++;
      return { status: 200, body: await testJwks() };
    },
  ];
}

export function proofScript(over: Partial<ProofScript> = {}): ProofScript {
  return { tid: MS_TENANT, nonce: '', lastNonce: '', idTokens: [], jwksFetches: 0, ...over };
}

export type AsyncFetchRoute = (call: FetchCall) => Promise<{ status: number; body?: unknown } | undefined>;

export interface Harness {
  db: FakeOrgIntegrationDb;
  calls: FetchCall[];
  audit: Array<Record<string, unknown>>;
  service: OrgMicrosoftConnectionService;
  cache: OrgMicrosoftTokenCache;
  graph: OrgMicrosoftGraphClient;
  states: OrgMicrosoftOAuthStateService;
  tenantKind: { value: string; slug: string | null };
  proof: ProofScript;
}

export function harness(routes: FetchRoute[] = [], proof: ProofScript = proofScript()): Harness {
  const db = new FakeOrgIntegrationDb();
  const { fetch, calls } = recordingFetch([...proofRoutes(proof), ...routes]);
  const audit: Array<Record<string, unknown>> = [];
  const tenantKind = { value: 'BUSINESS', slug: 'acme' as string | null };
  const graph = new OrgMicrosoftGraphClient(fetch, testCredentialSource());
  const states = new OrgMicrosoftOAuthStateService(db);
  const cache = new OrgMicrosoftTokenCache();
  const tenants = { findSubdomainState: async () => ({ slug: tenantKind.slug, kind: tenantKind.value, allowed_domain: null }) };
  const auditWriter = { writeEvent: async (p: Record<string, unknown>) => void audit.push(p) };
  const service = new OrgMicrosoftConnectionService(db, tenants, auditWriter as never, graph, states, cache);
  return { db, calls, audit, service, cache, graph, states, tenantKind, proof };
}

export function setMicrosoftEnv(over: Record<string, string | undefined> = {}): void {
  const base: Record<string, string | undefined> = {
    ORG_MICROSOFT_ENABLED: '1',
    ORG_MICROSOFT_CLIENT_ID: CLIENT_ID,
    ORG_MICROSOFT_PUBLIC_BASE_URL: 'https://sign.aramo.ai',
    ARAMO_ENV: 'test',
    ...over,
  };
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

export const ADMIN_AUTH = { sub: ADMIN, tenant_id: TENANT, scopes: ['tenant:admin:integrations', 'auth:session:read'] };
export const MEMBER_AUTH = { sub: ADMIN, tenant_id: TENANT, scopes: ['auth:session:read'] };

/**
 * A1-1 — the whole connect round trip: connect → admin consent callback (returns the proof sign-in)
 * → proof callback. Returns both redirect URLs. `consentTenant` is what the consent returns.
 */
export async function connectRoundTrip(
  h: Harness,
  opts: { origin?: string; consentTenant?: string; proofQuery?: Record<string, unknown> } = {},
): Promise<{ proofUrl: string; back: string }> {
  const { consent_url } = await h.service.connect(ADMIN_AUTH, opts.origin ?? 'sign.aramo.ai', 'r');
  const proofUrl = await h.service.completeCallback({ admin_consent: 'True', tenant: opts.consentTenant ?? MS_TENANT, state: new URL(consent_url).searchParams.get('state') });
  const u = new URL(proofUrl);
  h.proof.lastNonce = u.searchParams.get('nonce') ?? '';
  const back = await h.service.completeCallback(opts.proofQuery ?? { code: PROOF_CODE, state: u.searchParams.get('state'), session_state: 's' });
  return { proofUrl, back };
}

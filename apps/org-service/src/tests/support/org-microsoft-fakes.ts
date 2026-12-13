import { generateKeyPairSync } from 'node:crypto';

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

export type FetchRoute = (call: FetchCall) => { status: number; body?: unknown } | undefined;

export function recordingFetch(routes: FetchRoute[]): { fetch: OrgMicrosoftFetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetch: OrgMicrosoftFetch = async (url, init) => {
    const call: FetchCall = { url, method: init.method, headers: init.headers, ...(init.body === undefined ? {} : { body: init.body }) };
    calls.push(call);
    for (const r of routes) {
      const out = r(call);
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

export interface Harness {
  db: FakeOrgIntegrationDb;
  calls: FetchCall[];
  audit: Array<Record<string, unknown>>;
  service: OrgMicrosoftConnectionService;
  cache: OrgMicrosoftTokenCache;
  graph: OrgMicrosoftGraphClient;
  states: OrgMicrosoftOAuthStateService;
  tenantKind: { value: string; slug: string | null };
}

export function harness(routes: FetchRoute[] = []): Harness {
  const db = new FakeOrgIntegrationDb();
  const { fetch, calls } = recordingFetch(routes);
  const audit: Array<Record<string, unknown>> = [];
  const tenantKind = { value: 'BUSINESS', slug: 'acme' as string | null };
  const graph = new OrgMicrosoftGraphClient(fetch, testCredentialSource());
  const states = new OrgMicrosoftOAuthStateService(db);
  const cache = new OrgMicrosoftTokenCache();
  const tenants = { findSubdomainState: async () => ({ slug: tenantKind.slug, kind: tenantKind.value, allowed_domain: null }) };
  const auditWriter = { writeEvent: async (p: Record<string, unknown>) => void audit.push(p) };
  const service = new OrgMicrosoftConnectionService(db, tenants, auditWriter as never, graph, states, cache);
  return { db, calls, audit, service, cache, graph, states, tenantKind };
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

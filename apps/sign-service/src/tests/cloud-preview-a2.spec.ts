import 'reflect-metadata';
import { randomBytes } from 'node:crypto';

import { type AuthContextType } from '@aramo/auth';
import { AramoError } from '@aramo/common';
import type { CloudConnectionRow, CloudOAuthStateRow, CloudOwner } from '@aramo/sign';
import { FEATURE_AVAILABILITY, FEATURE_PREVIEW } from '@aramo/commerce-contracts';
import { describe, expect, it, vi } from 'vitest';

import { cloudProviderOffered, offeredCloudProviders } from '../app/cloud-storage/cloud-storage.config.js';
import { CloudStorageService } from '../app/cloud-storage/cloud-storage.service.js';
import { SignFeatureGate } from '../app/sign-feature.gate.js';

// SIGN-FREE-PARITY-1 Amendment A2 (LOCKED e20b27a5) — OneDrive joins the preview under A1's
// rules: NOT_AVAILABLE for everyone, offered only to the Aramo users in SIGN_CLOUD_PREVIEW_USERS
// (one list for every previewed provider, A2-2), and only once its Entra app is configured.
// The shipped registry is used throughout.

const TENANT = 'a2000000-0000-7000-8000-000000000001';
const LISTED = 'a2000000-0000-7000-8000-00000000000a';
const OTHER = 'a2000000-0000-7000-8000-00000000000b';
const NOW = new Date('2026-12-11T12:00:00.000Z');
const auth = (sub: string) => ({ sub, tenant_id: TENANT, scopes: ['sign:envelope:create', 'sign:envelope:read'], consumer_type: 'sign' }) as unknown as AuthContextType;

const ENV: NodeJS.ProcessEnv = {
  SIGN_CLOUD_TOKEN_KEY: randomBytes(32).toString('base64'),
  SIGN_CLOUD_REDIRECT_BASE_URL: 'https://sign.example.com',
  SIGN_CLOUD_GOOGLE_DRIVE_CLIENT_ID: 'g-id',
  SIGN_CLOUD_GOOGLE_DRIVE_CLIENT_SECRET: 'g-secret',
  // A4 — Google Drive is offered only with Google's picker configured.
  SIGN_CLOUD_GOOGLE_PICKER_API_KEY: 'AIzaTestPickerKey000000000000000000',
  SIGN_CLOUD_GOOGLE_PICKER_APP_ID: '123456789012',
  SIGN_CLOUD_ONEDRIVE_CLIENT_ID: 'o-id',
  SIGN_CLOUD_ONEDRIVE_CLIENT_SECRET: 'o-secret',
  SIGN_CLOUD_DROPBOX_CLIENT_ID: 'd-id',
  SIGN_CLOUD_DROPBOX_CLIENT_SECRET: 'd-secret',
  SIGN_CLOUD_BOX_CLIENT_ID: 'b-id',
  SIGN_CLOUD_BOX_CLIENT_SECRET: 'b-secret',
  SIGN_CLOUD_PREVIEW_USERS: LISTED,
};

const shipped = new SignFeatureGate(FEATURE_AVAILABILITY as never);
const isShipped = (k: string) => shipped.isAvailable(k);

class FakeRepo {
  states: CloudOAuthStateRow[] = [];
  rows: CloudConnectionRow[] = [];
  async createState(row: Omit<CloudOAuthStateRow, 'id' | 'created_at' | 'consumed_at'>, now: Date) {
    this.states.push({ ...row, id: `s${this.states.length}`, created_at: now, consumed_at: null });
  }
  async consumeState(state_sha256: string, provider: string, now: Date) {
    const s = this.states.find((x) => x.state_sha256 === state_sha256 && x.provider === provider && x.consumed_at === null && x.expires_at > now);
    if (s === undefined) return null;
    s.consumed_at = now;
    return s;
  }
  async listConnections(o: CloudOwner) {
    return this.rows.filter((r) => r.tenant_id === o.tenant_id && r.user_id === o.user_id);
  }
  async getConnection(o: CloudOwner, provider: string) {
    return this.rows.find((r) => r.tenant_id === o.tenant_id && r.user_id === o.user_id && r.provider === provider) ?? null;
  }
  async upsertConnection(o: CloudOwner, provider: string, data: Omit<CloudConnectionRow, 'id' | 'tenant_id' | 'user_id' | 'provider' | 'created_at' | 'updated_at' | 'last_used_at'>, now: Date) {
    this.rows.push({ id: `c${this.rows.length}`, ...o, provider, ...data, created_at: now, updated_at: now, last_used_at: null });
    return this.rows[this.rows.length - 1] as CloudConnectionRow;
  }
  async deleteConnection(o: CloudOwner, provider: string) {
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => !(r.tenant_id === o.tenant_id && r.user_id === o.user_id && r.provider === provider));
    return before - this.rows.length;
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function build(env: NodeJS.ProcessEnv = ENV) {
  const repo = new FakeRepo();
  const fetchFn = vi.fn(async (url: string) => {
    if (url === 'https://login.microsoftonline.com/common/oauth2/v2.0/token') return json({ access_token: 'A', refresh_token: 'R', expires_in: 3600, scope: 'Files.ReadWrite User.Read offline_access' });
    if (url.startsWith('https://graph.microsoft.com/v1.0/me?')) return json({ mail: 'me@outlook.com' });
    throw new Error(`unexpected ${url}`);
  });
  const context = { tenantKind: vi.fn(async () => 'PERSONAL'), assertCanAuthor: vi.fn(async () => undefined) };
  const svc = new CloudStorageService(repo as never, { upload: vi.fn(), executed: vi.fn() } as never, context as never, shipped, { enabled: false, convert: vi.fn() } as never, fetchFn as never, env);
  return { svc, repo };
}

async function statusOf(p: Promise<unknown>): Promise<number | 'ok'> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof AramoError) return e.statusCode;
    throw e;
  }
}

describe('A2 — the shipped decision (code)', () => {
  it('OneDrive is in preview and NOT_AVAILABLE; Dropbox and Box are not in preview; all four stay NOT_AVAILABLE', () => {
    expect(FEATURE_PREVIEW['sign.cloud_onedrive']).toBe(true);
    expect(FEATURE_PREVIEW['sign.cloud_dropbox']).toBeUndefined();
    expect(FEATURE_PREVIEW['sign.cloud_box']).toBeUndefined();
    for (const k of ['sign.cloud_google_drive', 'sign.cloud_onedrive', 'sign.cloud_dropbox', 'sign.cloud_box']) {
      expect(FEATURE_AVAILABILITY[k as keyof typeof FEATURE_AVAILABILITY]).toBe('NOT_AVAILABLE');
    }
  });
});

describe('A2 — the one rule (one preview list for every previewed provider)', () => {
  it('a listed user is offered Google Drive and OneDrive; an unlisted user in the same tenant, nothing', () => {
    expect(offeredCloudProviders(isShipped, ENV, LISTED)).toEqual(['google_drive', 'onedrive']);
    expect(offeredCloudProviders(isShipped, ENV, OTHER)).toEqual([]);
    expect(offeredCloudProviders(isShipped, ENV, null)).toEqual([]);
  });

  it('OneDrive without its client ID or secret stays off even for a listed user', () => {
    expect(cloudProviderOffered('onedrive', isShipped, { ...ENV, SIGN_CLOUD_ONEDRIVE_CLIENT_ID: '' }, LISTED)).toBe(false);
    expect(cloudProviderOffered('onedrive', isShipped, { ...ENV, SIGN_CLOUD_ONEDRIVE_CLIENT_SECRET: ' ' }, LISTED)).toBe(false);
  });
});

describe('A2 — OneDrive routes follow the caller', () => {
  it('list and connect: the listed user passes; anyone else gets the same 403 as today', async () => {
    const { svc } = build();
    expect((await svc.list(auth(LISTED))).providers.map((p) => p.provider)).toEqual(['google_drive', 'onedrive']);
    expect((await svc.list(auth(OTHER))).providers).toEqual([]);
    expect(await statusOf(svc.connect(auth(OTHER), 'onedrive', {}, 'r', NOW))).toBe(403);
    expect(await statusOf(svc.items(auth(OTHER), 'onedrive', {}, 'r'))).toBe(403);
  });

  it("a listed user's connect goes to Microsoft's common endpoint with the registered scopes, and the return stores the connection", async () => {
    const { svc, repo } = build();
    const u = new URL((await svc.connect(auth(LISTED), 'onedrive', {}, 'r', NOW)).authorize_url);
    expect(`${u.origin}${u.pathname}`).toBe('https://login.microsoftonline.com/common/oauth2/v2.0/authorize');
    expect(u.searchParams.get('scope')).toBe('Files.ReadWrite User.Read offline_access');
    expect(u.searchParams.get('redirect_uri')).toBe('https://sign.example.com/v1/sign/sender/cloud-storage/onedrive/callback');
    expect(await svc.callback('onedrive', { code: 'C', state: u.searchParams.get('state') }, NOW)).toContain('cloud_storage=connected');
    expect(repo.rows.map((r) => [r.provider, r.user_id])).toEqual([['onedrive', LISTED]]);
  });
});

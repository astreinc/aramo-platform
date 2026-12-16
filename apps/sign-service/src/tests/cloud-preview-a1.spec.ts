import 'reflect-metadata';
import { randomBytes } from 'node:crypto';

import { type AuthContextType } from '@aramo/auth';
import { AramoError } from '@aramo/common';
import type { CloudConnectionRow, CloudOAuthStateRow, CloudOwner } from '@aramo/sign';
import { FEATURE_AVAILABILITY, FEATURE_PREVIEW } from '@aramo/commerce-contracts';
import { describe, expect, it, vi } from 'vitest';

import { cloudPreviewUsers, cloudProviderOffered, offeredCloudProviders } from '../app/cloud-storage/cloud-storage.config.js';
import { CloudStorageService } from '../app/cloud-storage/cloud-storage.service.js';
import { SignFeatureGate } from '../app/sign-feature.gate.js';

// SIGN-FREE-PARITY-1 Amendment A1 (LOCKED ce3c3eff) — a provider in PREVIEW (FEATURE_PREVIEW)
// stays NOT_AVAILABLE for everyone except the Aramo users listed in SIGN_CLOUD_PREVIEW_USERS.
// One rule (cloudProviderOffered) for list, every route, the provider's return and the sender
// context. The shipped registry is used throughout (Google Drive NOT_AVAILABLE + in preview).

const TENANT = 'a1000000-0000-7000-8000-000000000001';
const LISTED = 'a1000000-0000-7000-8000-00000000000a';
const OTHER = 'a1000000-0000-7000-8000-00000000000b';
const ENV_ID = 'a1000000-0000-7000-8000-0000000000e1';
const NOW = new Date('2026-12-10T12:00:00.000Z');
const auth = (sub: string) => ({ sub, tenant_id: TENANT, scopes: ['sign:envelope:create', 'sign:envelope:read'], consumer_type: 'sign' }) as unknown as AuthContextType;

const BASE_ENV: NodeJS.ProcessEnv = {
  SIGN_CLOUD_TOKEN_KEY: randomBytes(32).toString('base64'),
  SIGN_CLOUD_REDIRECT_BASE_URL: 'https://sign.example.com',
  SIGN_CLOUD_GOOGLE_DRIVE_CLIENT_ID: 'g-id',
  SIGN_CLOUD_GOOGLE_DRIVE_CLIENT_SECRET: 'g-secret',
  // A4 — Google Drive is offered only with Google's picker configured.
  SIGN_CLOUD_GOOGLE_PICKER_API_KEY: 'AIzaTestPickerKey000000000000000000',
  SIGN_CLOUD_GOOGLE_PICKER_APP_ID: '123456789012',
  SIGN_CLOUD_BOX_CLIENT_ID: 'b-id',
  SIGN_CLOUD_BOX_CLIENT_SECRET: 'b-secret',
};
const ENV: NodeJS.ProcessEnv = { ...BASE_ENV, SIGN_CLOUD_PREVIEW_USERS: ` ${LISTED.toUpperCase()} , not-a-uuid,,` };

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
  // SIGN-FREE-PARITY-1 A6 — provenance and saved copies (not under test here).
  async recordOrigin() {
    return undefined;
  }
  async deleteSavedCopies() {
    return 0;
  }
  async savedCopies() {
    return [];
  }
  async putSavedCopy() {
    return undefined;
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function build(env: NodeJS.ProcessEnv = ENV) {
  const repo = new FakeRepo();
  const fetchFn = vi.fn(async (url: string) => {
    if (url === 'https://oauth2.googleapis.com/token') return json({ access_token: 'A', refresh_token: 'R', expires_in: 3600, scope: 's' });
    if (url.startsWith('https://www.googleapis.com/drive/v3/about')) return json({ user: { emailAddress: 'me@gmail.com' } });
    throw new Error(`unexpected ${url}`);
  });
  const envelopes = { upload: vi.fn(), executed: vi.fn() };
  const context = { tenantKind: vi.fn(async () => 'PERSONAL'), assertCanAuthor: vi.fn(async () => undefined) };
  const svc = new CloudStorageService(repo as never, envelopes as never, context as never, shipped, { enabled: false, convert: vi.fn() } as never, fetchFn as never, env);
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

describe('A1 — the shipped decision (code)', () => {
  it('Google Drive is NOT_AVAILABLE for everyone and in preview (A2 adds OneDrive: cloud-preview-a2.spec)', () => {
    expect(FEATURE_AVAILABILITY['sign.cloud_google_drive']).toBe('NOT_AVAILABLE');
    // Org Microsoft SharePoint Phase 3 R-8 adds sign.cloud_sharepoint (an organization source, not a per-user provider).
    expect(Object.keys(FEATURE_PREVIEW).filter((k) => FEATURE_PREVIEW[k] === true)).toEqual(['sign.cloud_google_drive', 'sign.cloud_onedrive', 'sign.cloud_sharepoint']);
  });
});

describe('A1 — who may preview (configuration)', () => {
  it('parses user ids in any case; malformed entries are dropped and counted; unset or junk lists nobody', () => {
    expect(cloudPreviewUsers(ENV)).toEqual({ users: new Set([LISTED]), dropped: 1 });
    expect(cloudPreviewUsers({}).users.size).toBe(0);
    expect(cloudPreviewUsers({ SIGN_CLOUD_PREVIEW_USERS: '*' })).toEqual({ users: new Set(), dropped: 1 });
    expect(cloudPreviewUsers({ SIGN_CLOUD_PREVIEW_USERS: `${LISTED},${LISTED}` }).users.size).toBe(1);
  });
});

describe('A1 — the one rule', () => {
  it('a provider in preview is offered only to a listed user; no user = not offered', () => {
    expect(offeredCloudProviders(isShipped, ENV, LISTED)).toEqual(['google_drive']);
    expect(offeredCloudProviders(isShipped, ENV, LISTED.toUpperCase())).toEqual(['google_drive']);
    expect(offeredCloudProviders(isShipped, ENV, OTHER)).toEqual([]);
    expect(offeredCloudProviders(isShipped, ENV, null)).toEqual([]);
    expect(offeredCloudProviders(isShipped, ENV)).toEqual([]);
  });

  it('a provider NOT in preview stays off even for a listed user (Box is configured but not in preview)', () => {
    expect(cloudProviderOffered('box', isShipped, ENV, LISTED)).toBe(false);
  });

  it('AVAILABLE is everyone, regardless of the list', () => {
    const on = (k: string) => k === 'sign.cloud_box';
    expect(cloudProviderOffered('box', on, ENV, OTHER)).toBe(true);
    expect(cloudProviderOffered('box', on, ENV, null)).toBe(true);
  });

  it('preview still needs the provider configuration, the token key and the return base', () => {
    expect(cloudProviderOffered('google_drive', isShipped, { ...ENV, SIGN_CLOUD_GOOGLE_DRIVE_CLIENT_SECRET: '' }, LISTED)).toBe(false);
    expect(cloudProviderOffered('google_drive', isShipped, { ...ENV, SIGN_CLOUD_TOKEN_KEY: '' }, LISTED)).toBe(false);
    expect(cloudProviderOffered('google_drive', isShipped, { ...ENV, SIGN_CLOUD_REDIRECT_BASE_URL: 'http://sign.example.com' }, LISTED)).toBe(false);
  });

  it('a key removed from preview turns preview off', () => {
    expect(cloudProviderOffered('google_drive', isShipped, ENV, LISTED, {})).toBe(false);
  });
});

describe('A1 — every route follows the caller', () => {
  it('list shows Google Drive to the listed user only', async () => {
    const { svc } = build();
    expect((await svc.list(auth(LISTED))).providers.map((p) => p.provider)).toEqual(['google_drive']);
    expect((await svc.list(auth(OTHER))).providers).toEqual([]);
  });

  it('connect, items, import and export: the listed user passes the gate; anyone else gets the same 403 as today', async () => {
    const { svc } = build();
    expect(await statusOf(svc.connect(auth(LISTED), 'google_drive', {}, 'r', NOW))).toBe('ok');
    expect(await statusOf(svc.connect(auth(OTHER), 'google_drive', {}, 'r', NOW))).toBe(403);
    expect(await statusOf(svc.items(auth(OTHER), 'google_drive', {}, 'r'))).toBe(403);
    expect(await statusOf(svc.importFile(auth(OTHER), ENV_ID, { provider: 'google_drive', file_id: 'f' }, 'r'))).toBe(403);
    expect(await statusOf(svc.exportExecuted(auth(OTHER), ENV_ID, { provider: 'google_drive' }, 'r'))).toBe(403);
    // Past the gate, a listed user without a connection gets the usual 409, not the 403.
    expect(await statusOf(svc.items(auth(LISTED), 'google_drive', {}, 'r'))).toBe(409);
  });

  it("the provider's return is judged by the pending connect's own user", async () => {
    const { svc, repo } = build();
    const state = new URL((await svc.connect(auth(LISTED), 'google_drive', {}, 'r', NOW)).authorize_url).searchParams.get('state');
    expect(await svc.callback('google_drive', { code: 'C', state }, NOW)).toContain('cloud_storage=connected');
    expect(repo.rows[0]?.user_id).toBe(LISTED);
  });

  it('a pending connect whose user is no longer listed fails at the return (nothing stored)', async () => {
    const listed = build();
    const state = new URL((await listed.svc.connect(auth(LISTED), 'google_drive', {}, 'r', NOW)).authorize_url).searchParams.get('state');
    // The list changed (container restarted with the user removed) before Google returned.
    const after = new CloudStorageService(listed.repo as never, {} as never, {} as never, shipped, { enabled: false } as never, vi.fn() as never, BASE_ENV);
    expect(await after.callback('google_drive', { code: 'C', state }, NOW)).toContain('cloud_storage=failed');
    expect(listed.repo.rows).toEqual([]);
  });

  it('disconnect still works for anyone with a connection (unchanged: users can always remove their tokens)', async () => {
    const { svc, repo } = build(BASE_ENV);
    await repo.upsertConnection({ tenant_id: TENANT, user_id: OTHER }, 'google_drive', { account_label: null, access_token_ciphertext: 'x', refresh_token_ciphertext: null, access_token_expires_at: null, scopes: 's' }, NOW);
    expect(await statusOf(svc.disconnect(auth(OTHER), 'google_drive', 'r'))).toBe('ok');
    expect(repo.rows).toEqual([]);
  });
});

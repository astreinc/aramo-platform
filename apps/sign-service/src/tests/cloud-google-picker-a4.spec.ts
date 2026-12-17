import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { type AuthContextType } from '@aramo/auth';
import { AramoError } from '@aramo/common';
import type { CloudConnectionRow, CloudOAuthStateRow, CloudOwner } from '@aramo/sign';
import { sha256Hex } from '@aramo/sign-cloud-storage';
import { FEATURE_AVAILABILITY } from '@aramo/commerce-contracts';
import { describe, expect, it, vi } from 'vitest';

import { cloudProviderOffered, googlePickerConfig } from '../app/cloud-storage/cloud-storage.config.js';
import { CloudStorageService, GOOGLE_PICKER_MARKER, staleGoogleGrant } from '../app/cloud-storage/cloud-storage.service.js';
import { encryptCloudToken } from '../app/cloud-storage/cloud-token-crypto.js';
import { SignFeatureGate } from '../app/sign-feature.gate.js';

// SIGN-FREE-PARITY-1 Amendment A4 (LOCKED 1029237b) — Google Drive through Google's own picker:
// drive.file only (G-1), a picker session for the signed-in web page (G-2), a single-use link
// for the app's hosted page (G-4), the earlier drive.readonly grant reconnecting once, and the
// page security policy allowing exactly Google's picker hosts (G-5).

const TENANT = 'a4000000-0000-7000-8000-000000000001';
const LISTED = 'a4000000-0000-7000-8000-00000000000a';
const OTHER = 'a4000000-0000-7000-8000-00000000000b';
const NOW = new Date('2026-12-11T12:00:00.000Z');
const auth = (sub: string) => ({ sub, tenant_id: TENANT, scopes: ['sign:envelope:create', 'sign:envelope:read'], consumer_type: 'sign' }) as unknown as AuthContextType;

const ENV: NodeJS.ProcessEnv = {
  SIGN_CLOUD_TOKEN_KEY: randomBytes(32).toString('base64'),
  SIGN_CLOUD_REDIRECT_BASE_URL: 'https://sign.example.com',
  SIGN_CLOUD_GOOGLE_DRIVE_CLIENT_ID: 'g-id',
  SIGN_CLOUD_GOOGLE_DRIVE_CLIENT_SECRET: 'g-secret',
  SIGN_CLOUD_GOOGLE_PICKER_API_KEY: 'AIzaTestPickerKey000000000000000000',
  SIGN_CLOUD_GOOGLE_PICKER_APP_ID: '123456789012',
  SIGN_CLOUD_ONEDRIVE_CLIENT_ID: 'o-id',
  SIGN_CLOUD_ONEDRIVE_CLIENT_SECRET: 'o-secret',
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
    this.rows = this.rows.filter((r) => !(r.tenant_id === o.tenant_id && r.user_id === o.user_id && r.provider === provider));
    this.rows.push({ id: `c${this.rows.length}`, ...o, provider, ...data, created_at: now, updated_at: now, last_used_at: null });
    return this.rows[this.rows.length - 1] as CloudConnectionRow;
  }
  async updateTokens(o: CloudOwner, provider: string, t: { access_token_ciphertext: string; refresh_token_ciphertext?: string; access_token_expires_at: Date | null }) {
    const r = this.rows.find((x) => x.tenant_id === o.tenant_id && x.user_id === o.user_id && x.provider === provider);
    if (r !== undefined) Object.assign(r, t);
  }
  async touch(): Promise<void> {
    return undefined;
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
  const calls: string[] = [];
  const fetchFn = vi.fn(async (url: string) => {
    calls.push(url);
    if (url === 'https://oauth2.googleapis.com/token') return json({ access_token: 'FRESH', expires_in: 3600, scope: 'https://www.googleapis.com/auth/drive.file' });
    if (url === 'https://oauth2.googleapis.com/revoke') return json({});
    throw new Error(`unexpected ${url}`);
  });
  const context = { tenantKind: vi.fn(async () => 'PERSONAL'), assertCanAuthor: vi.fn(async () => undefined) };
  const svc = new CloudStorageService(repo as never, {} as never, context as never, shipped, { enabled: false } as never, fetchFn as never, env);
  return { svc, repo, calls };
}

async function connectGoogle(repo: FakeRepo, user: string, over: Partial<CloudConnectionRow> = {}) {
  await repo.upsertConnection(
    { tenant_id: TENANT, user_id: user },
    'google_drive',
    {
      account_label: 'me@gmail.com',
      access_token_ciphertext: encryptCloudToken('LIVE', ENV),
      refresh_token_ciphertext: encryptCloudToken('REFRESH', ENV),
      access_token_expires_at: new Date(Date.now() + 50 * 60 * 1000),
      scopes: 'https://www.googleapis.com/auth/drive.file',
      ...over,
    },
    NOW,
  );
}

async function refusalOf(p: Promise<unknown>): Promise<AramoError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof AramoError) return e;
    throw e;
  }
  throw new Error('expected a refusal');
}
const reasonOf = (e: AramoError) => (e.context.details as { reason?: string } | undefined)?.reason;

describe('A4 G-1 — Google asks for drive.file only', () => {
  it('the Google sign-in asks for drive.file and does not bring back earlier grants', async () => {
    const { svc } = build();
    const u = new URL((await svc.connect(auth(LISTED), 'google_drive', {}, 'r', NOW)).authorize_url);
    expect(u.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/drive.file');
    expect(u.searchParams.get('include_granted_scopes')).toBeNull();
  });

  it('a connection still holding drive.readonly shows as not connected and reconnects once (grant revoked, tokens deleted)', async () => {
    expect(staleGoogleGrant({ provider: 'google_drive', scopes: 'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file' })).toBe(true);
    expect(staleGoogleGrant({ provider: 'google_drive', scopes: 'https://www.googleapis.com/auth/drive.file' })).toBe(false);
    expect(staleGoogleGrant({ provider: 'onedrive', scopes: 'drive.readonly' })).toBe(false);
    const { svc, repo, calls } = build();
    await connectGoogle(repo, LISTED, { scopes: 'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file' });
    const listed = (await svc.list(auth(LISTED))).providers.find((p) => p.provider === 'google_drive');
    expect(listed?.connected).toBe(false);
    const e = await refusalOf(svc.pickerSession(auth(LISTED), 'google_drive', 'r', NOW));
    expect(e.statusCode).toBe(409);
    expect(reasonOf(e)).toBe('cloud_reconnect_required');
    expect(repo.rows).toEqual([]);
    expect(calls).toContain('https://oauth2.googleapis.com/revoke');
  });
});

describe('A4 G-2 — the picker session (signed-in web page)', () => {
  it('a listed user gets a drive.file token and the picker settings; never a refresh token', async () => {
    const { svc, repo } = build();
    await connectGoogle(repo, LISTED, { access_token_expires_at: new Date(NOW.getTime() + 50 * 60 * 1000) });
    const s = await svc.pickerSession(auth(LISTED), 'google_drive', 'r', NOW);
    expect(s).toEqual({
      access_token: 'LIVE',
      expires_at: new Date(NOW.getTime() + 50 * 60 * 1000).toISOString(),
      api_key: ENV['SIGN_CLOUD_GOOGLE_PICKER_API_KEY'],
      app_id: '123456789012',
      mime_types: ['application/pdf'],
      max_files: 10,
    });
    expect(JSON.stringify(s)).not.toContain('REFRESH');
  });

  it('a token with under 10 minutes left is refreshed first', async () => {
    const { svc, repo } = build();
    await connectGoogle(repo, LISTED, { access_token_expires_at: new Date(NOW.getTime() + 5 * 60 * 1000) });
    expect((await svc.pickerSession(auth(LISTED), 'google_drive', 'r', NOW)).access_token).toBe('FRESH');
  });

  it('an unlisted user gets the same 403 as every cloud route; another provider has no picker; not connected is 409', async () => {
    const { svc, repo } = build();
    await connectGoogle(repo, OTHER);
    expect((await refusalOf(svc.pickerSession(auth(OTHER), 'google_drive', 'r', NOW))).statusCode).toBe(403);
    const od = await refusalOf(svc.pickerSession(auth(LISTED), 'onedrive', 'r', NOW));
    expect([od.statusCode, reasonOf(od)]).toEqual([400, 'cloud_picker_unsupported']);
    const nc = await refusalOf(svc.pickerSession(auth(LISTED), 'google_drive', 'r', NOW));
    expect([nc.statusCode, reasonOf(nc)]).toEqual([409, 'cloud_not_connected']);
  });

  it("Google Drive is offered only with the picker's key and App ID", () => {
    expect(googlePickerConfig(ENV)).toEqual({ api_key: ENV['SIGN_CLOUD_GOOGLE_PICKER_API_KEY'], app_id: '123456789012' });
    expect(cloudProviderOffered('google_drive', isShipped, { ...ENV, SIGN_CLOUD_GOOGLE_PICKER_API_KEY: '' }, LISTED)).toBe(false);
    expect(cloudProviderOffered('google_drive', isShipped, { ...ENV, SIGN_CLOUD_GOOGLE_PICKER_APP_ID: 'not-a-number' }, LISTED)).toBe(false);
    expect(cloudProviderOffered('google_drive', isShipped, ENV, LISTED)).toBe(true);
    // Other providers don't need it.
    expect(cloudProviderOffered('onedrive', isShipped, { ...ENV, SIGN_CLOUD_GOOGLE_PICKER_API_KEY: '' }, LISTED)).toBe(true);
  });
});

describe("A4 G-4 — the app's single-use picker link", () => {
  async function link() {
    const b = build();
    await connectGoogle(b.repo, LISTED);
    const out = await b.svc.pickerLink(auth(LISTED), 'google_drive', 'r', NOW);
    const code = new URL(out.url).hash.replace('#code=', '');
    return { ...b, out, code };
  }

  it('the link points at the hosted page with the code in the fragment; only its sha256 is stored, marked as a picker code', async () => {
    const { out, code, repo } = await link();
    expect(out.url.startsWith('https://sign.example.com/cloud/google-picker#code=')).toBe(true);
    expect(out.expires_at).toBe(new Date(NOW.getTime() + 5 * 60 * 1000).toISOString());
    expect(repo.states).toHaveLength(1);
    expect(repo.states[0]?.state_sha256).toBe(sha256Hex(code));
    expect(repo.states[0]?.return_path).toBe(GOOGLE_PICKER_MARKER);
    expect(JSON.stringify(repo.states)).not.toContain(code);
  });

  it("redeems once, for the code's own user; a second use, an expired or a malformed code is 404 cloud_picker_link_expired", async () => {
    const { svc, code } = await link();
    expect((await svc.redeemPicker('google_drive', { code }, 'r', NOW)).access_token).toBe('LIVE');
    const again = await refusalOf(svc.redeemPicker('google_drive', { code }, 'r', NOW));
    expect([again.statusCode, reasonOf(again)]).toEqual([404, 'cloud_picker_link_expired']);
    const late = await link();
    const expired = await refusalOf(late.svc.redeemPicker('google_drive', { code: late.code }, 'r', new Date(NOW.getTime() + 5 * 60 * 1000 + 1)));
    expect(reasonOf(expired)).toBe('cloud_picker_link_expired');
    expect(reasonOf(await refusalOf(svc.redeemPicker('google_drive', { code: 'short' }, 'r', NOW)))).toBe('cloud_picker_link_expired');
    expect(reasonOf(await refusalOf(svc.redeemPicker('google_drive', {}, 'r', NOW)))).toBe('cloud_picker_link_expired');
  });

  it('a code whose user is no longer in the preview is refused 403; an unlisted user gets no link', async () => {
    const { repo, code } = await link();
    const after = new CloudStorageService(repo as never, {} as never, {} as never, shipped, { enabled: false } as never, vi.fn() as never, { ...ENV, SIGN_CLOUD_PREVIEW_USERS: OTHER });
    expect((await refusalOf(after.redeemPicker('google_drive', { code }, 'r', NOW))).statusCode).toBe(403);
    const b = build();
    await connectGoogle(b.repo, OTHER);
    expect((await refusalOf(b.svc.pickerLink(auth(OTHER), 'google_drive', 'r', NOW))).statusCode).toBe(403);
  });

  it("a picker code used as an OAuth state at the callback fails and stores nothing (the code is used up)", async () => {
    const { svc, repo, code } = await link();
    const before = repo.rows.length;
    expect(await svc.callback('google_drive', { code: 'X', state: code }, NOW)).toBe('https://sign.example.com/?cloud_storage=failed');
    expect(repo.rows.length).toBe(before);
    expect(reasonOf(await refusalOf(svc.redeemPicker('google_drive', { code }, 'r', NOW)))).toBe('cloud_picker_link_expired');
  });

  it('an OAuth state redeemed as a picker code is refused', async () => {
    const { svc, repo } = build();
    const state = new URL((await svc.connect(auth(LISTED), 'google_drive', {}, 'r', NOW)).authorize_url).searchParams.get('state') ?? '';
    expect(reasonOf(await refusalOf(svc.redeemPicker('google_drive', { code: state }, 'r', NOW)))).toBe('cloud_picker_link_expired');
    expect(repo.rows).toEqual([]);
  });
});

describe('A4 G-5 — the sign.aramo.ai page security policy', () => {
  const template = readFileSync(resolve(__dirname, '../../../../deploy/nginx/templates/aramo.conf.template'), 'utf8');
  const policies = [...template.matchAll(/add_header Content-Security-Policy "([^"]+)"/g)].map((m) => m[1] ?? '');
  const workspace = policies.filter((p) => p.includes('https://apis.google.com'));

  it('the workspace policy (and its sw.js / manifest copies) adds exactly Google picker hosts', () => {
    expect(workspace).toHaveLength(3);
    for (const p of workspace) {
      expect(p).toContain("script-src 'self' https://challenges.cloudflare.com https://apis.google.com;");
      expect(p).toContain("frame-src 'self' blob: https://challenges.cloudflare.com https://docs.google.com;");
      expect(p).toContain("connect-src 'self';");
      expect(p).toContain("frame-ancestors 'none'");
    }
  });

  it('no other policy allows Google hosts (guest signing pages stay strict)', () => {
    for (const p of policies.filter((x) => !workspace.includes(x))) {
      expect(p).not.toContain('google.com');
    }
  });

  // FORMS-1 R-8 / F-D4 — the public form page (/f/) is the one guest policy with a third-party origin:
  // the robot check, for script and frame only.
  it('the form page policy adds only the robot check origin', () => {
    const robotOnly = policies.filter((p) => p.includes('https://challenges.cloudflare.com') && !workspace.includes(p));
    expect(robotOnly).toHaveLength(1);
    expect(robotOnly[0]).toContain("script-src 'self' https://challenges.cloudflare.com;");
    expect(robotOnly[0]).toContain("frame-src 'self' blob: https://challenges.cloudflare.com;");
    expect(robotOnly[0]).toContain("connect-src 'self';");
  });
});

// SIGN-FREE-PARITY-1 A5 (LOCKED 1267b218) K-4 — R-B changes no page policy: every nginx
// Referrer-Policy and the sign-web page shell stay `no-referrer`; only the web picker code
// switches to the origin while Google's picker is open (apps/sign-web/src/google-picker.ts).
describe('A5 K-4 — the page referrer policy stays no-referrer', () => {
  const root = resolve(__dirname, '../../../..');
  const template = readFileSync(resolve(root, 'deploy/nginx/templates/aramo.conf.template'), 'utf8');

  it('every nginx Referrer-Policy (workspace, sw.js, manifest, guest, form page, app links, auth host) is no-referrer', () => {
    const values = [...template.matchAll(/add_header Referrer-Policy "([^"]+)"/g)].map((m) => m[1]);
    // FORMS-1 R-8 — the public form page (/f/) repeats the guest headers: 8.
    expect(values).toHaveLength(8);
    expect(new Set(values)).toEqual(new Set(['no-referrer']));
  });

  it('the sign-web page shell and offline page keep their no-referrer meta', () => {
    for (const f of ['apps/sign-web/index.html', 'apps/sign-web/public/offline.html']) {
      expect(readFileSync(resolve(root, f), 'utf8')).toContain('<meta name="referrer" content="no-referrer" />');
    }
  });
});

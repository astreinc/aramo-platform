import 'reflect-metadata';
import { createHash } from 'node:crypto';

import { type AuthContextType } from '@aramo/auth';
import { AramoError } from '@aramo/common';
import { SIGN_CLOUD_SHAREPOINT_FEATURE, orgS2sBodyDigest, verifyOrgServiceRequest, type OrgMicrosoftConnectionV1 } from '@aramo/org-connections';
import type { SharePointFiledCopyRow, SharePointFiledCopyWrite, SharePointFilingJobRow, SharePointFilingRow, SharePointFilingWrite } from '@aramo/sign';
import { CLOUD_PROVIDER_FEATURE_KEYS, SHAREPOINT_FEATURE_KEY } from '@aramo/sign-client';
import { FEATURE_AVAILABILITY } from '@aramo/commerce-contracts';
import { describe, expect, it, vi } from 'vitest';

import { OrgMicrosoftConnectionClient } from '../app/sharepoint/org-microsoft-connection.client.js';
import { OrgMicrosoftTokenClient, OrgMicrosoftTokenError } from '../app/sharepoint/org-microsoft-token.client.js';
import { SHAREPOINT_LEASE_MS, SignSharePointFilingWorker } from '../app/sharepoint/sharepoint-filing.worker.js';
import { SignSharePointService } from '../app/sharepoint/sharepoint.service.js';
import { SignFeatureGate } from '../app/sign-feature.gate.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED §3 (Sign) — filing configuration
// (granted sites only), the filing worker (files once, replaces, retries, FAILED after 8, skipped
// when disconnected or the site is revoked), the picker's SharePoint source, the plan key and the
// org-service token client. Graph and org-service are a mocked fetch; nothing calls Microsoft.

const TENANT = 'c7000000-0000-7000-8000-000000000001';
const ADMIN = 'c7000000-0000-7000-8000-000000000002';
const MEMBER = 'c7000000-0000-7000-8000-000000000003';
const ENV_ID = 'c7000000-0000-7000-8000-0000000000e1';
const NOW = new Date('2026-12-14T12:00:00.000Z');
const COMPLETED = new Date('2026-12-02T09:00:00.000Z');
const G = 'https://graph.microsoft.com/v1.0';
const S2S = 'org-s2s-test-secret';
const ENV: NodeJS.ProcessEnv = { ORG_S2S_KEY_SIGN: S2S, SIGN_CLOUD_PREVIEW_USERS: ADMIN };

const ADMIN_AUTH = { sub: ADMIN, tenant_id: TENANT, scopes: ['sign:envelope:read', 'sign:envelope:create', 'sign:settings:manage'], consumer_type: 'sign' } as unknown as AuthContextType;
const MEMBER_AUTH = { sub: MEMBER, tenant_id: TENANT, scopes: ['sign:envelope:read', 'sign:envelope:create'], consumer_type: 'sign' } as unknown as AuthContextType;

const SITE_A = { site_id: 'contoso.sharepoint.com,a,1', site_url: 'https://contoso.sharepoint.com/sites/legal', display_name: 'Legal', granted: true, granted_at: '2026-12-01T00:00:00Z', revoked_at: null };
const SITE_REVOKED = { site_id: 'contoso.sharepoint.com,b,2', site_url: 'https://contoso.sharepoint.com/sites/hr', display_name: 'HR', granted: false, granted_at: '2026-12-01T00:00:00Z', revoked_at: '2026-12-10T00:00:00Z' };

function connection(over: Partial<OrgMicrosoftConnectionV1> = {}): OrgMicrosoftConnectionV1 {
  return { status: 'CONNECTED', ms_tenant_id: 'ms-tenant', sign_enabled: true, ats_enabled: false, sites: [SITE_A, SITE_REVOKED], ...over };
}

class FakeRepo {
  filingRow: SharePointFilingRow | null = null;
  copies: SharePointFiledCopyRow[] = [];
  jobs: SharePointFilingJobRow[] = [];
  async filing() {
    return this.filingRow;
  }
  async putFiling(tenant_id: string, w: SharePointFilingWrite, now: Date) {
    this.filingRow = { tenant_id, enabled: true, ...w, configured_at: now, updated_at: now };
    return this.filingRow;
  }
  async disableFiling() {
    if (this.filingRow === null || !this.filingRow.enabled) return 0;
    this.filingRow.enabled = false;
    return 1;
  }
  async filedCopies(tenant_id: string, envelope_id: string) {
    return this.copies.filter((c) => c.tenant_id === tenant_id && c.envelope_id === envelope_id);
  }
  async putFiledCopy(tenant_id: string, envelope_id: string, w: SharePointFiledCopyWrite, now: Date) {
    const have = this.copies.find((c) => c.tenant_id === tenant_id && c.envelope_id === envelope_id && c.document_id === w.document_id);
    if (have !== undefined) Object.assign(have, w, { filed_at: now });
    else this.copies.push({ id: `k${this.copies.length}`, tenant_id, envelope_id, ...w, filed_at: now });
  }
  async filingJobFor(tenant_id: string, envelope_id: string) {
    return this.jobs.find((j) => j.tenant_id === tenant_id && j.envelope_id === envelope_id) ?? null;
  }
  async completedAt() {
    return COMPLETED;
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

type Route = (url: string, init?: RequestInit) => Response | undefined;
function fetchOf(...routes: Route[]) {
  const calls: Array<{ url: string; method: string; init?: RequestInit }> = [];
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? 'GET', ...(init !== undefined ? { init } : {}) });
    for (const r of routes) {
      const out = r(url, init);
      if (out !== undefined) return out;
    }
    throw new Error(`unexpected ${init?.method ?? 'GET'} ${url}`);
  });
  return Object.assign(fn, { calls });
}

const TOKEN_ROUTE: Route = (url) => (url.startsWith('http://org-service:3005/internal/org/microsoft/token') ? json({ access_token: 'APP-ONLY', expires_at: '2099-01-01T00:00:00.000Z' }) : undefined);
const LIBS_ROUTE: Route = (url) =>
  url.startsWith(`${G}/sites/${encodeURIComponent(SITE_A.site_id)}/drives`)
    ? json({ value: [{ id: 'drive-1', name: 'Contracts', driveType: 'documentLibrary' }, { id: 'drive-2', name: 'Documents', driveType: 'documentLibrary' }] })
    : undefined;
/** Every folder of the walk exists; the month folder id is "f-<name>". */
const FOLDER_ROUTE: Route = (url, init) => {
  const m = /\/drives\/drive-1\/(?:root|items\/[^/:]+):\/([^?]+)\?\$select=id,name,folder$/.exec(url);
  if (m !== null && (init?.method ?? 'GET') === 'GET') return json({ id: `f-${decodeURIComponent(m[1] ?? '')}`, name: decodeURIComponent(m[1] ?? ''), folder: {} });
  return undefined;
};
let uploads = 0;
const UPLOAD_ROUTE: Route = (url, init) => {
  if (url.includes(':/createUploadSession')) return json({ uploadUrl: 'https://upload.example/s' });
  if (url === 'https://upload.example/s' && init?.method === 'PUT') {
    uploads += 1;
    return json({ id: `item-${uploads}`, name: 'Offer (signed).pdf', webUrl: `https://contoso.sharepoint.com/item-${uploads}` }, 201);
  }
  return undefined;
};

const PDF = Buffer.from('%PDF-1.7\n%%EOF');

function build(opts: { kind?: string; registry?: Record<string, string>; conn?: OrgMicrosoftConnectionV1 | null; noReader?: boolean; fetch?: ReturnType<typeof fetchOf>; plan?: boolean | 'throw'; env?: NodeJS.ProcessEnv } = {}) {
  const repo = new FakeRepo();
  const envelopes = {
    upload: vi.fn(async () => ({ id: 'doc1', envelope_id: ENV_ID, title: 'Offer', ordinal: 0, byte_size: PDF.length, page_count: 1, pages: [], revision: 7 })),
    executed: vi.fn(async () => ({
      envelope_id: ENV_ID,
      documents: [{ envelope_document_id: 'd1', title: 'Offer', executed_sha256: 'x', byte_size: PDF.length, executed_base64: PDF.toString('base64') }],
      certificate: null,
    })),
    assertVisible: vi.fn(async () => undefined),
  };
  const context = { tenantKind: vi.fn(async () => opts.kind ?? 'BUSINESS'), assertCanAuthor: vi.fn(async () => undefined) };
  const gate = new SignFeatureGate((opts.registry ?? FEATURE_AVAILABILITY) as never);
  const plans = {
    planFeatureEnabled: vi.fn(async () => {
      if (opts.plan === 'throw') throw new Error('store down');
      return opts.plan ?? false;
    }),
  };
  const reader = { connection: vi.fn(async () => (opts.conn === undefined ? connection() : opts.conn)) };
  const f = opts.fetch ?? fetchOf(TOKEN_ROUTE, LIBS_ROUTE, FOLDER_ROUTE, UPLOAD_ROUTE);
  const env = opts.env ?? ENV;
  const tokens = new OrgMicrosoftTokenClient(f, env);
  const word = { enabled: false, convert: vi.fn() };
  const svc = new SignSharePointService(repo as never, envelopes as never, context as never, tokens, gate, plans, opts.noReader === true ? undefined : reader, word as never, f, env);
  return { svc, repo, envelopes, context, reader, plans, fetch: f, tokens };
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
const reasonOf = (e: AramoError) => (e.context.details as { reason?: string; feature_key?: string } | undefined)?.reason;

function job(over: Partial<SharePointFilingJobRow> = {}): SharePointFilingJobRow {
  return { id: 'j1', tenant_id: TENANT, envelope_id: ENV_ID, status: 'PENDING', attempts: 0, next_attempt_at: NOW, leased_until: null, reason: null, created_at: NOW, updated_at: NOW, ...over };
}

async function configured(b: ReturnType<typeof build>) {
  await b.repo.putFiling(TENANT, { site_id: SITE_A.site_id, site_name: 'Legal', drive_id: 'drive-1', drive_name: 'Contracts', folder_path: 'Signed', configured_by: ADMIN }, NOW);
}

describe('plan key sign.cloud_sharepoint (R-8)', () => {
  it('one key string: the contract, the shared lib and the cloud key list agree', () => {
    expect(SHAREPOINT_FEATURE_KEY).toBe(SIGN_CLOUD_SHAREPOINT_FEATURE);
    expect(CLOUD_PROVIDER_FEATURE_KEYS.sharepoint).toBe(SIGN_CLOUD_SHAREPOINT_FEATURE);
    expect(FEATURE_AVAILABILITY['sign.cloud_sharepoint']).toBe('NOT_AVAILABLE');
  });

  it('NOT_AVAILABLE: only a preview-listed user is allowed (A1 rule); nobody without a user', async () => {
    const { svc } = build();
    expect(await svc.planAllows(TENANT, ADMIN)).toBe(true);
    expect(await svc.planAllows(TENANT, MEMBER)).toBe(false);
    expect(await svc.planAllows(TENANT, null)).toBe(false);
    // An unlisted member sees nothing new while SharePoint is in preview.
    expect((await svc.filingView(MEMBER_AUTH, 'r')).available).toBe(false);
  });

  it('AVAILABLE: the organization’s plan must include it (read live, fails closed)', async () => {
    const on = { ...FEATURE_AVAILABILITY, 'sign.cloud_sharepoint': 'AVAILABLE' };
    expect(await build({ registry: on, plan: true }).svc.planAllows(TENANT, MEMBER)).toBe(true);
    expect(await build({ registry: on, plan: false }).svc.planAllows(TENANT, ADMIN)).toBe(false);
    expect(await build({ registry: on, plan: 'throw' }).svc.planAllows(TENANT, MEMBER)).toBe(false);
  });

  it('is enforced on the setting, the picker and filing', async () => {
    const b = build({ env: { ORG_S2S_KEY_SIGN: S2S } });
    const put = await refusalOf(b.svc.putFiling(ADMIN_AUTH, { site_id: SITE_A.site_id, drive_id: 'drive-1' }, 'r'));
    expect(put.code).toBe('ESIGN_FEATURE_NOT_AVAILABLE');
    expect((put.context.details as { feature_key?: string }).feature_key).toBe('sign.cloud_sharepoint');
    expect(await b.svc.sources(ADMIN_AUTH, 'r')).toEqual({ available: false, libraries: [] });
    expect((await refusalOf(b.svc.items(ADMIN_AUTH, { site_id: SITE_A.site_id, drive_id: 'drive-1' }, 'r'))).code).toBe('ESIGN_FEATURE_NOT_AVAILABLE');
    await configured(b);
    expect((await b.svc.runFilingJob(job(), NOW)).reason).toBe('plan_key_off');
  });
});

describe('Business only (R-9)', () => {
  it('a Personal account sees nothing new and cannot configure', async () => {
    const b = build({ kind: 'PERSONAL' });
    expect(await b.svc.filingView(ADMIN_AUTH, 'r')).toEqual({ available: false, can_manage: false, connected: false, sites: [], filing: null });
    expect(await b.svc.sources(ADMIN_AUTH, 'r')).toEqual({ available: false, libraries: [] });
    expect(reasonOf(await refusalOf(b.svc.putFiling(ADMIN_AUTH, { site_id: SITE_A.site_id, drive_id: 'drive-1' }, 'r')))).toBe('sharepoint_business_only');
    expect(await b.svc.copy(ADMIN_AUTH, ENV_ID, 'r')).toEqual({ filed: null, status: null });
    expect(b.reader.connection).not.toHaveBeenCalled();
  });
});

describe('filing configuration (granted sites only)', () => {
  it('lists only granted sites, never a revoked one; can_manage follows sign:settings:manage', async () => {
    const b = build();
    const v = await b.svc.filingView(ADMIN_AUTH, 'r');
    expect(v.available).toBe(true);
    expect(v.can_manage).toBe(true);
    expect(v.connected).toBe(true);
    expect(v.sites).toEqual([{ site_id: SITE_A.site_id, site_url: SITE_A.site_url, display_name: 'Legal' }]);
    expect(v.filing).toBeNull();
  });

  it('no sites and not connected when Sign is off for the connection, or no reader is bound yet', async () => {
    expect(await build({ conn: connection({ sign_enabled: false }) }).svc.filingView(ADMIN_AUTH, 'r')).toMatchObject({ connected: false, sites: [] });
    expect(await build({ conn: connection({ status: 'REVOKED' }) }).svc.filingView(ADMIN_AUTH, 'r')).toMatchObject({ connected: false, sites: [] });
    expect(await build({ noReader: true }).svc.filingView(ADMIN_AUTH, 'r')).toMatchObject({ connected: false, sites: [] });
  });

  it('saves site → library → folder from a granted site; the library must be one of that site', async () => {
    const b = build();
    const v = await b.svc.putFiling(ADMIN_AUTH, { site_id: SITE_A.site_id, drive_id: 'drive-1', folder_path: ' Contracts / Signed ' }, 'r', NOW);
    expect(b.repo.filingRow).toMatchObject({ enabled: true, site_id: SITE_A.site_id, site_name: 'Legal', drive_id: 'drive-1', drive_name: 'Contracts', folder_path: 'Contracts/Signed', configured_by: ADMIN });
    expect(v.filing).toMatchObject({ enabled: true, drive_name: 'Contracts', folder_path: 'Contracts/Signed', site_granted: true });
    // The library listing went to Graph with the app-only token from org-service.
    const graph = b.fetch.calls.find((c) => c.url.startsWith(`${G}/sites/`));
    expect(new Headers(graph?.init?.headers).get('authorization')).toBe('Bearer APP-ONLY');
  });

  it('refuses a revoked or unknown site, a library of another site, a bad folder, a missing connection', async () => {
    const b = build();
    expect(reasonOf(await refusalOf(b.svc.putFiling(ADMIN_AUTH, { site_id: SITE_REVOKED.site_id, drive_id: 'drive-1' }, 'r')))).toBe('sharepoint_site_not_granted');
    expect(reasonOf(await refusalOf(b.svc.putFiling(ADMIN_AUTH, { site_id: 'other', drive_id: 'drive-1' }, 'r')))).toBe('sharepoint_site_not_granted');
    expect(reasonOf(await refusalOf(b.svc.putFiling(ADMIN_AUTH, { site_id: SITE_A.site_id, drive_id: 'drive-9' }, 'r')))).toBe('sharepoint_library_not_found');
    expect(reasonOf(await refusalOf(b.svc.putFiling(ADMIN_AUTH, { site_id: SITE_A.site_id, drive_id: 'drive-1', folder_path: 'a/../b' }, 'r')))).toBe('sharepoint_folder_invalid');
    expect(reasonOf(await refusalOf(build({ conn: null }).svc.putFiling(ADMIN_AUTH, { site_id: SITE_A.site_id, drive_id: 'drive-1' }, 'r')))).toBe('sharepoint_not_connected');
    expect(b.repo.filingRow).toBeNull();
  });

  it('a refused token (org-service: product not enabled) reads as not connected', async () => {
    const f = fetchOf((url) => (url.includes('/internal/org/microsoft/token') ? json({ error: { code: 'INVALID_REQUEST', message: 'x', details: { reason: 'product_not_enabled' } } }, 409) : undefined));
    expect(reasonOf(await refusalOf(build({ fetch: f }).svc.putFiling(ADMIN_AUTH, { site_id: SITE_A.site_id, drive_id: 'drive-1' }, 'r')))).toBe('sharepoint_not_connected');
  });

  it('turning off keeps the choice; the view reports a choice whose site was revoked since', async () => {
    const b = build();
    await configured(b);
    const off = await b.svc.disableFiling(ADMIN_AUTH, 'r', NOW);
    expect(off.filing).toMatchObject({ enabled: false, site_id: SITE_A.site_id });
    b.repo.filingRow = { ...(b.repo.filingRow as SharePointFilingRow), site_id: SITE_REVOKED.site_id };
    expect((await b.svc.filingView(ADMIN_AUTH, 'r')).filing?.site_granted).toBe(false);
  });

  it('a site’s libraries are listed for a granted site only', async () => {
    const b = build();
    expect(await b.svc.siteLibraries(ADMIN_AUTH, SITE_A.site_id, 'r')).toEqual({
      libraries: [
        { site_id: SITE_A.site_id, site_name: 'Legal', drive_id: 'drive-1', name: 'Contracts' },
        { site_id: SITE_A.site_id, site_name: 'Legal', drive_id: 'drive-2', name: 'Documents' },
      ],
    });
    expect(reasonOf(await refusalOf(b.svc.siteLibraries(ADMIN_AUTH, SITE_REVOKED.site_id, 'r')))).toBe('sharepoint_site_not_granted');
  });
});

describe('picker SharePoint source (granted libraries only, never personal OneDrive)', () => {
  it('sources lists the libraries of granted sites only', async () => {
    const b = build();
    const s = await b.svc.sources(ADMIN_AUTH, 'r');
    expect(s.available).toBe(true);
    expect(s.libraries.map((l) => `${l.site_name}/${l.name}`)).toEqual(['Legal/Contracts', 'Legal/Documents']);
    expect(b.fetch.calls.some((c) => c.url.includes(encodeURIComponent(SITE_REVOKED.site_id)))).toBe(false);
  });

  it('lists a library through /drives/{id} (never /me/drive) with the app-only token', async () => {
    const f = fetchOf(TOKEN_ROUTE, LIBS_ROUTE, (url) => (url.startsWith(`${G}/drives/drive-1/root/children`) ? json({ value: [{ id: 'p1', name: 'NDA.pdf', size: 10, file: {} }, { id: 'x', name: 'a.xlsx', file: {} }] }) : undefined));
    const b = build({ fetch: f });
    const page = await b.svc.items(ADMIN_AUTH, { site_id: SITE_A.site_id, drive_id: 'drive-1' }, 'r');
    expect(page.items.map((i) => i.id)).toEqual(['p1']);
    expect(f.calls.some((c) => c.url.includes('/me/drive') || c.url.endsWith('/me'))).toBe(false);
  });

  it('adds a file to a draft through the same upload as a device file', async () => {
    const f = fetchOf(
      TOKEN_ROUTE,
      LIBS_ROUTE,
      (url) => (url.startsWith(`${G}/drives/drive-1/items/p1?`) ? json({ id: 'p1', name: 'NDA.pdf', size: PDF.length, file: { mimeType: 'application/pdf' } }) : undefined),
      (url) => (url === `${G}/drives/drive-1/items/p1/content` ? new Response(new Uint8Array(PDF), { status: 200 }) : undefined),
    );
    const b = build({ fetch: f });
    const doc = await b.svc.importFile(ADMIN_AUTH, ENV_ID, { site_id: SITE_A.site_id, drive_id: 'drive-1', file_id: 'p1' }, 'r', { ifMatch: 'W/"x"' });
    expect(doc.revision).toBe(7);
    expect(b.context.assertCanAuthor).toHaveBeenCalled();
    expect(b.envelopes.upload).toHaveBeenCalledWith(ADMIN_AUTH, ENV_ID, { filename: 'NDA.pdf', title: 'NDA', content_base64: PDF.toString('base64') }, 'r', { ifMatch: 'W/"x"' });
  });

  it('refuses a file over the limit, a folder, a revoked site and a library of another site', async () => {
    const big = fetchOf(TOKEN_ROUTE, LIBS_ROUTE, (url) => (url.startsWith(`${G}/drives/drive-1/items/`) ? json({ id: 'p1', name: 'Huge.pdf', size: 26 * 1024 * 1024, file: {} }) : undefined));
    expect(reasonOf(await refusalOf(build({ fetch: big }).svc.importFile(ADMIN_AUTH, ENV_ID, { site_id: SITE_A.site_id, drive_id: 'drive-1', file_id: 'p1' }, 'r')))).toBe('cloud_file_too_large');
    const dir = fetchOf(TOKEN_ROUTE, LIBS_ROUTE, (url) => (url.startsWith(`${G}/drives/drive-1/items/`) ? json({ id: 'f', name: 'Folder', folder: {} }) : undefined));
    expect(reasonOf(await refusalOf(build({ fetch: dir }).svc.importFile(ADMIN_AUTH, ENV_ID, { site_id: SITE_A.site_id, drive_id: 'drive-1', file_id: 'f' }, 'r')))).toBe('cloud_not_a_file');
    const b = build();
    expect(reasonOf(await refusalOf(b.svc.importFile(ADMIN_AUTH, ENV_ID, { site_id: SITE_REVOKED.site_id, drive_id: 'drive-1', file_id: 'p1' }, 'r')))).toBe('sharepoint_site_not_granted');
    expect(reasonOf(await refusalOf(b.svc.importFile(ADMIN_AUTH, ENV_ID, { site_id: SITE_A.site_id, drive_id: 'personal-onedrive', file_id: 'p1' }, 'r')))).toBe('sharepoint_library_not_found');
    expect(b.envelopes.upload).not.toHaveBeenCalled();
  });

  it('a site whose grant was removed at Microsoft (403) reads as not granted', async () => {
    const f = fetchOf(TOKEN_ROUTE, LIBS_ROUTE, (url) => (url.startsWith(`${G}/drives/drive-1/`) ? new Response('', { status: 403 }) : undefined));
    expect(reasonOf(await refusalOf(build({ fetch: f }).svc.items(ADMIN_AUTH, { site_id: SITE_A.site_id, drive_id: 'drive-1' }, 'r')))).toBe('sharepoint_site_not_granted');
  });
});

describe('filing worker (R-7)', () => {
  it('files each signed PDF once into <folder>/<year>/<month>, named by signedCopyName, and records it', async () => {
    uploads = 0;
    const b = build();
    await configured(b);
    const out = await b.svc.runFilingJob(job(), NOW);
    expect(out).toEqual({ status: 'DONE', reason: null, attempts: 1, next_attempt_at: NOW });
    const walk = b.fetch.calls.filter((c) => c.url.includes('?$select=id,name,folder')).map((c) => c.url);
    expect(walk).toEqual([
      `${G}/drives/drive-1/root:/Signed?$select=id,name,folder`,
      `${G}/drives/drive-1/items/f-Signed:/2026?$select=id,name,folder`,
      `${G}/drives/drive-1/items/f-2026:/12?$select=id,name,folder`,
    ]);
    expect(b.fetch.calls.some((c) => c.url === `${G}/drives/drive-1/items/f-12:/Offer%20(signed).pdf:/createUploadSession`)).toBe(true);
    expect(b.repo.copies).toEqual([
      expect.objectContaining({ document_id: 'd1', site_id: SITE_A.site_id, drive_id: 'drive-1', item_id: 'item-1', folder_id: 'f-12', web_url: 'https://contoso.sharepoint.com/item-1' }),
    ]);
    // The executed copy is read under the configuring admin's organization-wide read.
    const auth = b.envelopes.executed.mock.calls[0]?.[0] as unknown as AuthContextType;
    expect(auth.sub).toBe(ADMIN);
    expect(auth.scopes).toContain('sign:envelope:read:all');
  });

  it('filing again REPLACES the recorded item (A6 R-4): no second file', async () => {
    uploads = 0;
    const replace = fetchOf(TOKEN_ROUTE, FOLDER_ROUTE, UPLOAD_ROUTE, (url, init) =>
      url === `${G}/drives/drive-1/items/item-1/content` && init?.method === 'PUT' ? json({ id: 'item-1', name: 'Offer (signed).pdf', webUrl: 'https://contoso.sharepoint.com/item-1' }) : undefined,
    );
    const b = build({ fetch: replace });
    await configured(b);
    await b.svc.runFilingJob(job(), NOW);
    await b.svc.runFilingJob(job(), NOW);
    expect(uploads).toBe(1);
    expect(replace.calls.filter((c) => c.url.endsWith('/items/item-1/content') && c.method === 'PUT')).toHaveLength(1);
    expect(b.repo.copies).toHaveLength(1);
  });

  it('a recorded item deleted in SharePoint gets a new upload', async () => {
    uploads = 0;
    const f = fetchOf(TOKEN_ROUTE, FOLDER_ROUTE, UPLOAD_ROUTE, (url, init) => (url.endsWith('/items/gone/content') && init?.method === 'PUT' ? new Response('', { status: 404 }) : undefined));
    const b = build({ fetch: f });
    await configured(b);
    b.repo.copies.push({ id: 'k0', tenant_id: TENANT, envelope_id: ENV_ID, document_id: 'd1', site_id: SITE_A.site_id, drive_id: 'drive-1', item_id: 'gone', folder_id: 'f-12', name: 'x', web_url: null, filed_at: NOW });
    expect((await b.svc.runFilingJob(job(), NOW)).status).toBe('DONE');
    expect(b.repo.copies[0]?.item_id).toBe('item-1');
  });

  it('a Graph failure is retried with backoff, then FAILED after 8 attempts', async () => {
    const down = fetchOf(TOKEN_ROUTE, (url) => (url.startsWith(`${G}/drives/`) ? new Response('', { status: 503 }) : undefined));
    const b = build({ fetch: down });
    await configured(b);
    const first = await b.svc.runFilingJob(job(), NOW);
    expect(first.status).toBe('PENDING');
    expect(first.attempts).toBe(1);
    expect(first.next_attempt_at.getTime()).toBe(NOW.getTime() + 30_000);
    expect((await b.svc.runFilingJob(job({ attempts: 6 }), NOW)).status).toBe('PENDING');
    expect(await b.svc.runFilingJob(job({ attempts: 7 }), NOW)).toEqual({ status: 'FAILED', reason: 'sharepoint_unavailable', attempts: 8, next_attempt_at: NOW });
  });

  it('org-service unreachable is retried; a deleted library is FAILED at once', async () => {
    const noOrg = fetchOf(() => {
      throw new Error('ECONNREFUSED');
    });
    const b = build({ fetch: noOrg });
    await configured(b);
    expect((await b.svc.runFilingJob(job(), NOW)).status).toBe('PENDING');
    const gone = fetchOf(TOKEN_ROUTE, (url) => (url.startsWith(`${G}/drives/`) ? new Response('', { status: 404 }) : undefined));
    const c = build({ fetch: gone });
    await configured(c);
    expect(await c.svc.runFilingJob(job(), NOW)).toMatchObject({ status: 'FAILED', reason: 'sharepoint_library_not_found' });
  });

  it('is SKIPPED (terminal, recorded) when disconnected, Sign is off, the site is revoked, or filing is off', async () => {
    const cases: Array<[OrgMicrosoftConnectionV1 | null, string]> = [
      [null, 'sharepoint_not_connected'],
      [connection({ status: 'REVOKED' }), 'sharepoint_not_connected'],
      [connection({ status: 'PENDING' }), 'sharepoint_not_connected'],
      [connection({ sign_enabled: false }), 'sign_not_enabled'],
      [connection({ sites: [SITE_REVOKED] }), 'site_revoked'],
    ];
    for (const [conn, reason] of cases) {
      const b = build({ conn });
      await configured(b);
      expect(await b.svc.runFilingJob(job(), NOW)).toEqual({ status: 'SKIPPED', reason, attempts: 1, next_attempt_at: NOW });
      expect(b.envelopes.executed).not.toHaveBeenCalled();
    }
    const off = build();
    expect((await off.svc.runFilingJob(job(), NOW)).reason).toBe('filing_off');
    const revokedAtMicrosoft = fetchOf(TOKEN_ROUTE, (url) => (url.startsWith(`${G}/drives/`) ? new Response('', { status: 403 }) : undefined));
    const r = build({ fetch: revokedAtMicrosoft });
    await configured(r);
    expect((await r.svc.runFilingJob(job(), NOW)).reason).toBe('site_revoked');
  });

  it('an envelope that is gone or purged is SKIPPED', async () => {
    const b = build();
    await configured(b);
    b.envelopes.executed.mockRejectedValueOnce(new AramoError('ENVELOPE_NOT_FOUND', 'gone', 404, { requestId: 'r' }));
    expect(await b.svc.runFilingJob(job(), NOW)).toMatchObject({ status: 'SKIPPED', reason: 'envelope_unavailable' });
  });

  it('the worker discovers, claims (lease), runs and records each job; one tick at a time', async () => {
    const repo = {
      discoverFilingJobs: vi.fn(async () => 2),
      claimFilingJobs: vi.fn(async () => [job({ id: 'a' }), job({ id: 'b' })]),
      finishFilingJob: vi.fn(async () => undefined),
    };
    const outcomes = [
      { status: 'DONE', reason: null, attempts: 1, next_attempt_at: NOW },
      { status: 'PENDING', reason: 'sharepoint_unavailable', attempts: 1, next_attempt_at: NOW },
    ];
    const sharepoint = { runFilingJob: vi.fn(async () => outcomes.shift()) };
    const w = new SignSharePointFilingWorker(repo as never, sharepoint as never);
    const [r1, r2] = await Promise.all([w.tick(NOW), w.tick(NOW)]);
    expect(r2).toBeNull();
    expect(r1).toEqual({ discovered: 2, claimed: 2, done: 1, skipped: 0, failed: 0, retrying: 1 });
    expect(repo.claimFilingJobs).toHaveBeenCalledWith(5, SHAREPOINT_LEASE_MS, NOW);
    expect(repo.finishFilingJob).toHaveBeenCalledTimes(2);
  });

  it('the worker stays off unless SIGN_SHAREPOINT_FILING_ENABLED=1', () => {
    const w = new SignSharePointFilingWorker({} as never, {} as never);
    const spy = vi.spyOn(globalThis, 'setInterval');
    delete process.env['SIGN_SHAREPOINT_FILING_ENABLED'];
    w.onApplicationBootstrap();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('Filed in SharePoint (agreement page)', () => {
  it('reports the filed copy (sender’s view) and the job state; nothing when not filed', async () => {
    const b = build();
    expect(await b.svc.copy(ADMIN_AUTH, ENV_ID, 'r')).toEqual({ filed: null, status: null });
    b.repo.jobs.push(job({ status: 'DONE' }));
    b.repo.copies.push({ id: 'k0', tenant_id: TENANT, envelope_id: ENV_ID, document_id: 'd1', site_id: SITE_A.site_id, drive_id: 'drive-1', item_id: 'i', folder_id: 'f', name: 'Offer (signed).pdf', web_url: 'https://contoso.sharepoint.com/i', filed_at: NOW });
    expect(await b.svc.copy(ADMIN_AUTH, ENV_ID, 'r')).toEqual({ filed: { filed_at: NOW.toISOString(), web_url: 'https://contoso.sharepoint.com/i', files: 1 }, status: null });
    expect(b.envelopes.assertVisible).toHaveBeenCalledWith(ADMIN_AUTH, ENV_ID, 'r');
    const other = build();
    other.repo.jobs.push(job({ status: 'FAILED' }));
    expect(await other.svc.copy(ADMIN_AUTH, ENV_ID, 'r')).toEqual({ filed: null, status: 'failed' });
    expect((await refusalOf(other.svc.copy(ADMIN_AUTH, 'not-a-uuid', 'r'))).statusCode).toBe(404);
  });
});

describe('org-service token client (R-4, aramo-org-s2s-v2 caller sign)', () => {
  it('signs POST /internal/org/microsoft/token, binds the body by body_sha256, and caches until a minute before expiry', async () => {
    const f = fetchOf((url) => (url.includes('/internal/org/microsoft/token') ? json({ access_token: 'T1', expires_at: '2026-12-14T13:00:00.000Z' }) : undefined));
    const c = new OrgMicrosoftTokenClient(f, { ORG_S2S_KEY_SIGN: S2S, ORG_SERVICE_URL: 'http://org.internal:3005/' });
    expect(await c.token(TENANT, NOW)).toBe('T1');
    expect(await c.token(TENANT, new Date('2026-12-14T12:58:00.000Z'))).toBe('T1');
    expect(f.calls).toHaveLength(1);
    const call = f.calls[0];
    const u = new URL(call?.url ?? '');
    expect(`${u.origin}${u.pathname}`).toBe('http://org.internal:3005/internal/org/microsoft/token');
    const body = String(call?.init?.body);
    expect(JSON.parse(body)).toEqual({ product: 'sign', tenant_id: TENANT });
    // The digest org-service recomputes over the body it receives (one helper for both sides).
    expect(u.searchParams.get('body_sha256')).toBe(orgS2sBodyDigest(JSON.parse(body)));
    expect(u.searchParams.get('body_sha256')).toBe(createHash('sha256').update(`{"product":"sign","tenant_id":"${TENANT}"}`, 'utf8').digest('hex'));
    const h = new Headers(call?.init?.headers);
    const verdict = verifyOrgServiceRequest({
      method: 'POST',
      path: u.pathname,
      rawQuery: u.search,
      callerHeader: h.get('x-aramo-org-s2s-caller') ?? undefined,
      timestampHeader: h.get('x-aramo-org-s2s-timestamp') ?? undefined,
      signatureHeader: h.get('x-aramo-org-s2s-signature') ?? undefined,
      allowedCallers: ['sign'],
      keyFor: () => S2S,
      nowSec: Math.floor(NOW.getTime() / 1000),
    });
    expect(verdict).toEqual({ ok: true, caller: 'sign' });
    // Past the cache (less than a minute left): asks again.
    await c.token(TENANT, new Date('2026-12-14T12:59:30.000Z'));
    expect(f.calls).toHaveLength(2);
  });

  it('defaults to http://org-service:3005; no secret sends nothing (fail closed)', async () => {
    const f = fetchOf(TOKEN_ROUTE);
    await new OrgMicrosoftTokenClient(f, { ORG_S2S_KEY_SIGN: S2S }).token(TENANT, NOW);
    expect(f.calls[0]?.url.startsWith('http://org-service:3005/internal/org/microsoft/token?body_sha256=')).toBe(true);
    const none = fetchOf();
    await expect(new OrgMicrosoftTokenClient(none, {}).token(TENANT, NOW)).rejects.toMatchObject({ reason: 'unavailable' });
    expect(none.calls).toHaveLength(0);
  });

  it('maps the contract refusals and failures', async () => {
    const answer = (status: number, body: unknown) => new OrgMicrosoftTokenClient(fetchOf(() => json(body, status)), { ORG_S2S_KEY_SIGN: S2S });
    await expect(answer(409, { error: { details: { reason: 'not_connected' } } }).token(TENANT, NOW)).rejects.toMatchObject({ reason: 'not_connected' });
    await expect(answer(409, { error: { details: { reason: 'product_not_enabled' } } }).token(TENANT, NOW)).rejects.toMatchObject({ reason: 'product_not_enabled' });
    await expect(answer(503, { error: { details: { reason: 'not_available' } } }).token(TENANT, NOW)).rejects.toMatchObject({ reason: 'not_available' });
    // org-service up but Microsoft unreachable: transient (the worker retries), never "not connected".
    await expect(answer(503, { error: { details: { reason: 'microsoft_unreachable' } } }).token(TENANT, NOW)).rejects.toMatchObject({ reason: 'unavailable' });
    await expect(answer(500, {}).token(TENANT, NOW)).rejects.toBeInstanceOf(OrgMicrosoftTokenError);
    await expect(answer(200, { access_token: '' }).token(TENANT, NOW)).rejects.toMatchObject({ reason: 'unavailable' });
  });

  it('invalidate() forgets the cached token', async () => {
    const f = fetchOf(TOKEN_ROUTE);
    const c = new OrgMicrosoftTokenClient(f, { ORG_S2S_KEY_SIGN: S2S });
    await c.token(TENANT, NOW);
    c.invalidate(TENANT);
    await c.token(TENANT, NOW);
    expect(f.calls).toHaveLength(2);
  });
});

// Phase 3 Amendment A2-2 (LOCKED) — the connection is read from org-service's signed route (caller sign),
// never from org_integration; 404 not_connected ⇒ null, anything else fails closed; nothing cached.
describe('org-service connection client (A2-2, aramo-org-s2s-v2 caller sign)', () => {
  const CONN_ROUTE = (body: unknown, status = 200): Route => (url) => (url.includes('/internal/org/microsoft/connection') ? json(body, status) : undefined);

  it('signs GET /internal/org/microsoft/connection for the tenant and returns the v1 connection', async () => {
    const f = fetchOf(CONN_ROUTE(connection()));
    const c = new OrgMicrosoftConnectionClient(f, { ORG_S2S_KEY_SIGN: S2S, ORG_SERVICE_URL: 'http://org.internal:3005/' });
    expect(await c.connection(TENANT, NOW)).toEqual(connection());
    const call = f.calls[0];
    const u = new URL(call?.url ?? '');
    expect(`${u.origin}${u.pathname}`).toBe('http://org.internal:3005/internal/org/microsoft/connection');
    expect(u.searchParams.get('tenant_id')).toBe(TENANT);
    expect(call?.method).toBe('GET');
    const h = new Headers(call?.init?.headers);
    expect(h.get('x-aramo-org-s2s-caller')).toBe('sign');
    const verdict = verifyOrgServiceRequest({
      method: 'GET',
      path: u.pathname,
      rawQuery: u.search,
      callerHeader: h.get('x-aramo-org-s2s-caller') ?? undefined,
      timestampHeader: h.get('x-aramo-org-s2s-timestamp') ?? undefined,
      signatureHeader: h.get('x-aramo-org-s2s-signature') ?? undefined,
      allowedCallers: ['sign'],
      keyFor: () => S2S,
      nowSec: Math.floor(NOW.getTime() / 1000),
    });
    expect(verdict).toEqual({ ok: true, caller: 'sign' });
  });

  it('every read is live (no cache): two reads, two requests', async () => {
    const f = fetchOf(CONN_ROUTE(connection()));
    const c = new OrgMicrosoftConnectionClient(f, { ORG_S2S_KEY_SIGN: S2S });
    await c.connection(TENANT, NOW);
    await c.connection(TENANT, NOW);
    expect(f.calls).toHaveLength(2);
    expect(f.calls[0]?.url.startsWith('http://org-service:3005/internal/org/microsoft/connection?tenant_id=')).toBe(true);
  });

  it('404 not_connected ⇒ null (what the in-process port answered)', async () => {
    const f = fetchOf(CONN_ROUTE({ error: { code: 'NOT_FOUND', details: { reason: 'not_connected' } } }, 404));
    expect(await new OrgMicrosoftConnectionClient(f, { ORG_S2S_KEY_SIGN: S2S }).connection(TENANT, NOW)).toBeNull();
  });

  it('fails closed (503 ORG_SERVICE_UNAVAILABLE): no key (nothing sent), unreachable, refused, another 404, malformed', async () => {
    const none = fetchOf();
    await expect(new OrgMicrosoftConnectionClient(none, { ORG_S2S_SIGNING_SECRET: S2S }).connection(TENANT, NOW)).rejects.toMatchObject({
      code: 'ORG_SERVICE_UNAVAILABLE',
      statusCode: 503,
      context: { details: { reason: 'not_configured' } },
    });
    expect(none.calls).toHaveLength(0);
    const down = fetchOf(() => {
      throw new Error('ECONNREFUSED');
    });
    await expect(new OrgMicrosoftConnectionClient(down, { ORG_S2S_KEY_SIGN: S2S }).connection(TENANT, NOW)).rejects.toMatchObject({ context: { details: { reason: 'org_unreachable' } } });
    for (const [status, body] of [
      [403, { error: { details: { reason: 'caller_not_allowed' } } }],
      [401, {}],
      [404, { error: { details: { reason: 'route_missing' } } }],
      [503, {}],
    ] as const) {
      await expect(new OrgMicrosoftConnectionClient(fetchOf(CONN_ROUTE(body, status)), { ORG_S2S_KEY_SIGN: S2S }).connection(TENANT, NOW)).rejects.toMatchObject({
        statusCode: 503,
        context: { details: { reason: 'org_unreachable' } },
      });
    }
    await expect(new OrgMicrosoftConnectionClient(fetchOf(CONN_ROUTE({ ...connection(), extra: true })), { ORG_S2S_KEY_SIGN: S2S }).connection(TENANT, NOW)).rejects.toMatchObject({
      context: { details: { reason: 'org_malformed' } },
    });
  });
});

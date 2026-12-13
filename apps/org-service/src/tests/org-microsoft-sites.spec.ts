import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MANUAL_SITE_REMOVAL, parseSharePointSiteUrl } from '../app/microsoft/microsoft-connection.service.js';
import { pkceChallenge } from '../app/microsoft/microsoft-graph.client.js';

import {
  ADMIN,
  ADMIN_AUTH,
  CLIENT_ID,
  MS_TENANT,
  fakeMsToken,
  harness,
  setMicrosoftEnv,
  type FetchCall,
  type FetchRoute,
  type Harness,
} from './support/org-microsoft-fakes.js';

// Phase 3 R-3 / §3 — add a site (URL resolve, delegated grant made, token discarded: never persisted,
// never logged, never in audit or redirect) and remove a site.

const SAVED = { ...process.env };
const SITE_ID = 'acme.sharepoint.com,2c1f,9a7b';
const DELEGATED = fakeMsToken(MS_TENANT, 'delegated-secret-marker');
const CODE = 'auth-code-secret-marker';

beforeEach(() => setMicrosoftEnv());
afterEach(() => {
  process.env = { ...SAVED };
  vi.restoreAllMocks();
});

const tokenRoute = (token = DELEGATED, status = 200): FetchRoute => (c) =>
  c.url === `https://login.microsoftonline.com/${MS_TENANT}/oauth2/v2.0/token` ? { status, body: { access_token: token, expires_in: 3599, token_type: 'Bearer' } } : undefined;
const resolveRoute = (status = 200): FetchRoute => (c) =>
  c.method === 'GET' && c.url === 'https://graph.microsoft.com/v1.0/sites/acme.sharepoint.com:/sites/legal'
    ? { status, body: { id: SITE_ID, webUrl: 'https://acme.sharepoint.com/sites/legal', displayName: 'Legal' } }
    : undefined;
const grantRoute = (status = 201): FetchRoute => (c) =>
  c.method === 'POST' && c.url === `https://graph.microsoft.com/v1.0/sites/${encodeURIComponent(SITE_ID)}/permissions` ? { status, body: { id: 'perm-1', roles: ['write'] } } : undefined;
const deleteRoute = (status = 204): FetchRoute => (c) =>
  c.method === 'DELETE' && c.url.startsWith(`https://graph.microsoft.com/v1.0/sites/${encodeURIComponent(SITE_ID)}/permissions/`) ? { status } : undefined;

async function connectedHarness(routes: FetchRoute[]): Promise<Harness> {
  const h = harness(routes);
  const { consent_url } = await h.service.connect(ADMIN_AUTH, 'sign.aramo.ai', 'r');
  await h.service.completeCallback({ admin_consent: 'True', tenant: MS_TENANT, state: new URL(consent_url).searchParams.get('state') });
  h.audit.length = 0;
  return h;
}

function q(url: string, k: string): string | null {
  return new URL(url).searchParams.get(k);
}

async function grantRoundTrip(h: Harness, code = CODE): Promise<string> {
  const { sign_in_url } = await h.service.addSite(ADMIN_AUTH, { site_url: 'https://acme.sharepoint.com/sites/legal/Shared%20Documents/Forms/AllItems.aspx' }, 'sign.aramo.ai', 'r');
  return h.service.completeCallback({ code, state: q(sign_in_url, 'state'), session_state: 'x' });
}

describe('parseSharePointSiteUrl', () => {
  it('keeps https *.sharepoint.com site URLs (site path only) and refuses everything else', () => {
    expect(parseSharePointSiteUrl('https://acme.sharepoint.com/sites/legal/Shared Documents')).toEqual({ host: 'acme.sharepoint.com', path: '/sites/legal', url: 'https://acme.sharepoint.com/sites/legal' });
    expect(parseSharePointSiteUrl('https://acme.sharepoint.com/teams/hr')?.path).toBe('/teams/hr');
    expect(parseSharePointSiteUrl('https://acme.sharepoint.com/')?.path).toBe('');
    for (const bad of ['http://acme.sharepoint.com/sites/x', 'https://evil.com/sites/x', 'https://acme.sharepoint.com.evil.com/sites/x', 'https://u:p@acme.sharepoint.com/sites/x', 'https://acme.sharepoint.com:8443/sites/x', 'not a url', 42, '']) {
      expect(parseSharePointSiteUrl(bad), String(bad)).toBeNull();
    }
  });
});

describe('add a site (POST /v1/org/microsoft/sites → sign-in → callback)', () => {
  it('returns the one-time delegated PKCE sign-in in the connected Microsoft tenant', async () => {
    const h = await connectedHarness([]);
    const out = await h.service.addSite(ADMIN_AUTH, { site_url: 'https://acme.sharepoint.com/sites/legal' }, 'sign.aramo.ai', 'r');
    const u = new URL(out.sign_in_url);
    expect(`${u.origin}${u.pathname}`).toBe(`https://login.microsoftonline.com/${MS_TENANT}/oauth2/v2.0/authorize`);
    expect(q(out.sign_in_url, 'client_id')).toBe(CLIENT_ID);
    expect(q(out.sign_in_url, 'scope')).toBe('https://graph.microsoft.com/Sites.FullControl.All');
    expect(q(out.sign_in_url, 'redirect_uri')).toBe('https://sign.aramo.ai/v1/org/microsoft/callback');
    expect(q(out.sign_in_url, 'code_challenge_method')).toBe('S256');
    expect(q(out.sign_in_url, 'code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(out.site).toEqual({ site_id: '', site_url: 'https://acme.sharepoint.com/sites/legal', display_name: 'legal' });
    expect(h.db.states.at(-1)).toMatchObject({ kind: 'SITE_GRANT', site_url: 'https://acme.sharepoint.com/sites/legal' });
    expect(h.calls).toEqual([]);
  });

  it('refuses a bad URL (400 site_not_found) and an unconnected organization (409 not_connected)', async () => {
    const h = await connectedHarness([]);
    await expect(h.service.addSite(ADMIN_AUTH, { site_url: 'https://evil.com/x' }, 'sign.aramo.ai', 'r')).rejects.toMatchObject({ code: 'VALIDATION_ERROR', context: { details: { reason: 'site_not_found' } } });
    await expect(harness().service.addSite(ADMIN_AUTH, { site_url: 'https://acme.sharepoint.com/sites/legal' }, 'sign.aramo.ai', 'r')).rejects.toMatchObject({ code: 'ORG_MICROSOFT_CONFLICT', context: { details: { reason: 'not_connected' } } });
  });

  it('callback: redeems the code with the PKCE verifier, resolves the site, grants write to the Aramo app, stores the site, audits', async () => {
    const h = await connectedHarness([tokenRoute(), resolveRoute(), grantRoute()]);
    const back = await grantRoundTrip(h);
    expect(new URL(back).searchParams.get('microsoft')).toBe('site_granted');
    const [redeem, resolve, grant] = h.calls as [FetchCall, FetchCall, FetchCall];
    const form = new URLSearchParams(redeem.body);
    expect(form.get('grant_type')).toBe('authorization_code');
    expect(form.get('code')).toBe(CODE);
    expect(pkceChallenge(form.get('code_verifier') ?? '')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(form.get('client_assertion_type')).toBe('urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
    expect(resolve.headers['authorization']).toBe(`Bearer ${DELEGATED}`);
    expect(JSON.parse(grant.body ?? '{}')).toEqual({ roles: ['write'], grantedToIdentities: [{ application: { id: CLIENT_ID, displayName: 'Aramo' } }] });
    expect(h.db.sites).toEqual([expect.objectContaining({ site_id: SITE_ID, site_url: 'https://acme.sharepoint.com/sites/legal', display_name: 'Legal', granted_role: 'write', granted_by: ADMIN, permission_id: 'perm-1', revoked_at: null })]);
    expect(h.audit).toEqual([expect.objectContaining({ event_type: 'identity.org_microsoft.site_granted', subject_id: SITE_ID, payload: { site_id: SITE_ID, site_url: 'https://acme.sharepoint.com/sites/legal', display_name: 'Legal', role: 'write' } })]);
    const status = await h.service.status(ADMIN_AUTH, 'r');
    expect(status.connection?.sites).toEqual([expect.objectContaining({ site_id: SITE_ID, granted: true })]);
  });

  it('the delegated token (and the code) are DISCARDED: never persisted, logged, audited or put in the redirect', async () => {
    const logs: string[] = [];
    for (const m of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      vi.spyOn(Logger.prototype, m).mockImplementation((msg: unknown) => void logs.push(String(msg)));
    }
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const h = await connectedHarness([tokenRoute(), resolveRoute(), grantRoute()]);
    const back = await grantRoundTrip(h);
    const everything = JSON.stringify({ writes: h.db.writes, connections: h.db.connections, sites: h.db.sites, states: h.db.states, audit: h.audit, logs, back, console: consoleSpy.mock.calls });
    for (const secret of [DELEGATED, 'delegated-secret-marker', CODE]) expect(everything).not.toContain(secret);
  });

  it('a failing grant also never logs the token (errors carry the HTTP status only)', async () => {
    const logs: string[] = [];
    vi.spyOn(Logger.prototype, 'warn').mockImplementation((msg: unknown) => void logs.push(String(msg)));
    const h = await connectedHarness([tokenRoute(), resolveRoute(), grantRoute(403)]);
    expect(new URL(await grantRoundTrip(h)).searchParams.get('reason')).toBe('grant_failed');
    expect(logs.join('\n')).not.toContain('delegated-secret-marker');
    expect(logs.join('\n')).toContain('HTTP 403');
    expect(h.db.sites).toEqual([]);
  });

  it('refusals: wrong Microsoft tenant (tenant_mismatch), site not found, site in another tenant, code not redeemed, cancelled sign-in', async () => {
    const cases: Array<[FetchRoute[], string, string]> = [
      [[tokenRoute(fakeMsToken('00000000-0000-0000-0000-000000000000', 'm'))], 'error', 'tenant_mismatch'],
      [[tokenRoute(), resolveRoute(404)], 'error', 'site_not_found'],
      [[tokenRoute(), resolveRoute(403)], 'error', 'site_not_in_tenant'],
      [[tokenRoute(DELEGATED, 400)], 'error', 'grant_failed'],
    ];
    for (const [routes, outcome, reason] of cases) {
      const h = await connectedHarness(routes);
      const back = await grantRoundTrip(h);
      expect([new URL(back).searchParams.get('microsoft'), new URL(back).searchParams.get('reason')], reason).toEqual([outcome, reason]);
      expect(h.db.sites).toEqual([]);
    }
    const h = await connectedHarness([]);
    const { sign_in_url } = await h.service.addSite(ADMIN_AUTH, { site_url: 'https://acme.sharepoint.com/sites/legal' }, 'sign.aramo.ai', 'r');
    const back = await h.service.completeCallback({ error: 'access_denied', state: q(sign_in_url, 'state') });
    expect([q(back, 'microsoft'), q(back, 'reason')]).toEqual(['cancelled', 'consent_denied']);
    expect(h.calls).toEqual([]);
  });
});

describe('remove a site (DELETE /v1/org/microsoft/sites/:site_id → optional sign-in → callback)', () => {
  async function withGrantedSite(routes: FetchRoute[]): Promise<Harness> {
    const h = await connectedHarness([tokenRoute(), resolveRoute(), grantRoute(), ...routes]);
    await grantRoundTrip(h);
    h.audit.length = 0;
    h.calls.length = 0;
    return h;
  }

  it('revokes in Aramo at once, audits, and returns the removal sign-in + manual steps', async () => {
    const h = await withGrantedSite([]);
    const out = await h.service.removeSite(ADMIN_AUTH, SITE_ID, 'acme.aramo.ai', 'r');
    expect(out.revoked).toBe(true);
    expect(out.manual_removal).toBe(MANUAL_SITE_REMOVAL);
    expect(q(out.sign_in_url, 'scope')).toBe('https://graph.microsoft.com/Sites.FullControl.All');
    expect(h.db.sites[0]?.['revoked_at']).toBeInstanceOf(Date);
    expect(h.audit).toEqual([expect.objectContaining({ event_type: 'identity.org_microsoft.site_revoked', payload: expect.objectContaining({ removed_in_microsoft: false }) })]);
    expect((await h.service.status(ADMIN_AUTH, 'r')).connection?.sites[0]?.granted).toBe(false);
    await expect(h.service.removeSite(ADMIN_AUTH, SITE_ID, 'acme.aramo.ai', 'r')).rejects.toMatchObject({ code: 'NOT_FOUND', context: { details: { reason: 'site_not_found' } } });
  });

  it('the removal sign-in deletes the Aramo app permission in Microsoft and returns to Org Home', async () => {
    const h = await withGrantedSite([deleteRoute()]);
    const out = await h.service.removeSite(ADMIN_AUTH, SITE_ID, 'acme.aramo.ai', 'r');
    const back = await h.service.completeCallback({ code: CODE, state: q(out.sign_in_url, 'state') });
    expect(new URL(back).host).toBe('acme.aramo.ai');
    expect([q(back, 'microsoft'), q(back, 'reason')]).toEqual(['site_removed', null]);
    expect(h.calls.map((c) => `${c.method} ${c.url}`)).toContain(`DELETE https://graph.microsoft.com/v1.0/sites/${encodeURIComponent(SITE_ID)}/permissions/perm-1`);
    expect(h.db.sites[0]?.['permission_id']).toBeNull();
    expect(h.audit.at(-1)).toMatchObject({ event_type: 'identity.org_microsoft.site_revoked', payload: { removed_in_microsoft: true } });
  });

  it('skipping the removal sign-in leaves the site revoked in Aramo (cancelled)', async () => {
    const h = await withGrantedSite([]);
    const out = await h.service.removeSite(ADMIN_AUTH, SITE_ID, 'sign.aramo.ai', 'r');
    const back = await h.service.completeCallback({ error: 'access_denied', state: q(out.sign_in_url, 'state') });
    expect(q(back, 'microsoft')).toBe('cancelled');
    expect(h.db.sites[0]?.['revoked_at']).toBeInstanceOf(Date);
  });
});

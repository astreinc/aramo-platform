import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { orgMicrosoftConfigFromEnv } from '../app/microsoft/microsoft-config.js';
import { MANUAL_DISCONNECT } from '../app/microsoft/microsoft-connection.service.js';

import {
  ADMIN,
  ADMIN_AUTH,
  CLIENT_ID,
  MEMBER_AUTH,
  MS_TENANT,
  OTHER_TENANT,
  PROOF_CODE,
  TENANT,
  connectRoundTrip,
  harness,
  proofScript,
  setMicrosoftEnv,
} from './support/org-microsoft-fakes.js';

// Phase 3 R-1 / R-2 / R-3 / R-8 / R-9 / §3 — status, the switch, BUSINESS only, connect (admin consent
// URL exactly per R-3), the callback (success and refusals), one Microsoft tenant per organization,
// disconnect.

const SAVED = { ...process.env };
beforeEach(() => setMicrosoftEnv());
afterEach(() => {
  process.env = { ...SAVED };
});

function stateOf(url: string): string {
  return new URL(url).searchParams.get('state') ?? '';
}

function outcome(url: string): { path: string; host: string; microsoft: string | null; reason: string | null } {
  const u = new URL(url);
  return { host: u.host, path: u.pathname, microsoft: u.searchParams.get('microsoft'), reason: u.searchParams.get('reason') };
}

describe('status (GET /v1/org/microsoft)', () => {
  it('any member reads it; can_manage follows tenant:admin:integrations; no connection yet', async () => {
    const h = harness();
    expect(await h.service.status(MEMBER_AUTH, 'r')).toEqual({ available: true, can_manage: false, connection: null });
    expect((await h.service.status(ADMIN_AUTH, 'r')).can_manage).toBe(true);
  });

  it('the switch unset ⇒ available:false (the read still answers)', async () => {
    setMicrosoftEnv({ ORG_MICROSOFT_ENABLED: undefined });
    expect((await harness().service.status(ADMIN_AUTH, 'r')).available).toBe(false);
  });

  it('BUSINESS only — a PERSONAL tenant is refused (not_business)', async () => {
    const h = harness();
    h.tenantKind.value = 'PERSONAL';
    await expect(h.service.status(ADMIN_AUTH, 'r')).rejects.toMatchObject({ code: 'INSUFFICIENT_PERMISSIONS', statusCode: 403, context: { details: { reason: 'not_business' } } });
    await expect(h.service.connect(ADMIN_AUTH, 'sign.aramo.ai', 'r')).rejects.toMatchObject({ context: { details: { reason: 'not_business' } } });
  });
});

describe('the switch (ORG_MICROSOFT_ENABLED)', () => {
  it('unset ⇒ every write is refused 503 ORG_MICROSOFT_NOT_AVAILABLE (not_available)', async () => {
    setMicrosoftEnv({ ORG_MICROSOFT_ENABLED: undefined });
    const h = harness();
    const calls = [
      () => h.service.connect(ADMIN_AUTH, 'sign.aramo.ai', 'r'),
      () => h.service.setProducts(ADMIN_AUTH, { sign_enabled: true }, 'r'),
      () => h.service.addSite(ADMIN_AUTH, { site_url: 'https://acme.sharepoint.com/sites/x' }, 'sign.aramo.ai', 'r'),
      () => h.service.removeSite(ADMIN_AUTH, 'acme.sharepoint.com,1,2', 'sign.aramo.ai', 'r'),
      () => h.service.disconnect(ADMIN_AUTH, 'r'),
      () => h.service.mintToken(TENANT, 'r'),
    ];
    for (const c of calls) await expect(c()).rejects.toMatchObject({ code: 'ORG_MICROSOFT_NOT_AVAILABLE', statusCode: 503, context: { details: { reason: 'not_available' } } });
    expect(h.db.writes).toEqual([]);
  });

  it('"true" or "yes" is not "1"', () => {
    setMicrosoftEnv({ ORG_MICROSOFT_ENABLED: 'true' });
    expect(orgMicrosoftConfigFromEnv().enabled).toBe(false);
  });
});

describe('connect → admin consent → callback', () => {
  it('connect returns exactly the R-3 admin consent URL and creates a PENDING connection', async () => {
    const h = harness();
    const { consent_url } = await h.service.connect(ADMIN_AUTH, 'sign.aramo.ai', 'r');
    const state = stateOf(consent_url);
    expect(consent_url).toBe(
      `https://login.microsoftonline.com/organizations/v2.0/adminconsent?client_id=${CLIENT_ID}&scope=https://graph.microsoft.com/Sites.Selected&redirect_uri=https://sign.aramo.ai/v1/org/microsoft/callback&state=${state}`,
    );
    expect(h.db.connections).toHaveLength(1);
    expect(h.db.connections[0]).toMatchObject({ tenant_id: TENANT, status: 'PENDING', app: 'aramo', ms_tenant_id: null });
    expect(h.db.states[0]).toMatchObject({ kind: 'CONSENT', tenant_id: TENANT, user_id: ADMIN, return_to: 'sign' });
  });

  it('success (A1-1): consent → proof sign-in → ID token tid matches ⇒ CONNECTED, audited, back to the Sign page', async () => {
    const h = harness();
    const { proofUrl, back } = await connectRoundTrip(h);
    expect(new URL(proofUrl).host).toBe('login.microsoftonline.com');
    expect(outcome(back)).toEqual({ host: 'sign.aramo.ai', path: '/sign/settings/integrations', microsoft: 'connected', reason: null });
    expect(h.db.connections[0]).toMatchObject({ status: 'CONNECTED', ms_tenant_id: MS_TENANT, consented_by: ADMIN });
    expect(h.db.connections[0]?.['consented_at']).toBeInstanceOf(Date);
    expect(h.audit).toEqual([expect.objectContaining({ event_type: 'identity.org_microsoft.connected', tenant_id: TENANT, actor_id: ADMIN, payload: { ms_tenant_id: MS_TENANT, app: 'aramo' } })]);
    // Only the proof's token endpoint and Microsoft's signing keys were called (through the fake fetch).
    expect(h.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `POST https://login.microsoftonline.com/${MS_TENANT}/oauth2/v2.0/token`,
      `GET https://login.microsoftonline.com/${MS_TENANT}/discovery/v2.0/keys`,
    ]);
  });

  it('started from Org Home ⇒ returns to the organization address; an unknown host falls back to Sign', async () => {
    const h = harness();
    expect(outcome((await connectRoundTrip(h, { origin: 'acme.aramo.ai' })).back)).toMatchObject({ host: 'acme.aramo.ai', path: '/org/microsoft', microsoft: 'connected' });
    expect(h.service.returnToFor('evil.example.com', 'acme')).toBe('sign');
    expect(h.service.returnToFor('other.aramo.ai', 'acme')).toBe('sign');
    expect(h.service.returnToFor('SIGN.ARAMO.AI', 'acme')).toBe('sign');
  });

  it('refusal: the admin declines ⇒ cancelled / consent_denied, nothing connected', async () => {
    const h = harness();
    const { consent_url } = await h.service.connect(ADMIN_AUTH, 'sign.aramo.ai', 'r');
    const back = await h.service.completeCallback({ error: 'access_denied', error_description: 'declined', state: stateOf(consent_url) });
    expect(outcome(back)).toMatchObject({ microsoft: 'cancelled', reason: 'consent_denied' });
    expect(h.db.connections[0]?.['status']).toBe('PENDING');
    expect(h.audit).toEqual([]);
  });

  it('refusal: no admin_consent=True / no tenant ⇒ error consent_denied', async () => {
    const h = harness();
    const { consent_url } = await h.service.connect(ADMIN_AUTH, 'sign.aramo.ai', 'r');
    expect(outcome(await h.service.completeCallback({ tenant: MS_TENANT, state: stateOf(consent_url) }))).toMatchObject({ microsoft: 'error', reason: 'consent_denied' });
  });

  it('refusal: a replayed or unknown state ⇒ error state_invalid (Sign page)', async () => {
    const h = harness();
    const { consent_url } = await h.service.connect(ADMIN_AUTH, 'sign.aramo.ai', 'r');
    const state = stateOf(consent_url);
    expect(new URL(await h.service.completeCallback({ admin_consent: 'True', tenant: MS_TENANT, state })).host).toBe('login.microsoftonline.com');
    expect(outcome(await h.service.completeCallback({ admin_consent: 'True', tenant: MS_TENANT, state }))).toMatchObject({ microsoft: 'error', reason: 'state_invalid' });
    expect(outcome(await h.service.completeCallback({ admin_consent: 'True', tenant: MS_TENANT, state: 'x'.repeat(43) }))).toMatchObject({ host: 'sign.aramo.ai', microsoft: 'error', reason: 'state_invalid' });
  });

  it('refusal: the switch turned off before the return ⇒ not_available; a PERSONAL tenant ⇒ not_business', async () => {
    const h = harness();
    const a = await h.service.connect(ADMIN_AUTH, 'sign.aramo.ai', 'r');
    setMicrosoftEnv({ ORG_MICROSOFT_ENABLED: undefined });
    expect(outcome(await h.service.completeCallback({ admin_consent: 'True', tenant: MS_TENANT, state: stateOf(a.consent_url) }))).toMatchObject({ reason: 'not_available' });
    setMicrosoftEnv();
    const b = await h.service.connect(ADMIN_AUTH, 'sign.aramo.ai', 'r');
    h.tenantKind.value = 'PERSONAL';
    expect(outcome(await h.service.completeCallback({ admin_consent: 'True', tenant: MS_TENANT, state: stateOf(b.consent_url) }))).toMatchObject({ reason: 'not_business' });
  });

  it('connect while CONNECTED ⇒ 409 already_connected', async () => {
    const h = harness();
    await connectRoundTrip(h);
    await expect(h.service.connect(ADMIN_AUTH, 'sign.aramo.ai', 'r')).rejects.toMatchObject({ code: 'ORG_MICROSOFT_CONFLICT', statusCode: 409, context: { details: { reason: 'already_connected' } } });
  });
});

describe('one Microsoft tenant per organization (R-2)', () => {
  it('a second organization consenting with the same Microsoft tenant is refused ms_tenant_already_connected', async () => {
    const h = harness();
    h.db.connections.push({ id: 'c-other', tenant_id: OTHER_TENANT, ms_tenant_id: MS_TENANT, status: 'CONNECTED', sign_enabled: true });
    const { consent_url } = await h.service.connect(ADMIN_AUTH, 'sign.aramo.ai', 'r');
    const back = await h.service.completeCallback({ admin_consent: 'True', tenant: MS_TENANT.toUpperCase(), state: stateOf(consent_url) });
    expect(outcome(back)).toMatchObject({ microsoft: 'error', reason: 'ms_tenant_already_connected' });
    expect(h.db.connections.find((c) => c['tenant_id'] === TENANT)?.['status']).toBe('PENDING');
  });

  it('another organization connecting the same tenant during the proof, or a unique violation at write time, is the same refusal', async () => {
    const h = harness();
    const findUnique = h.db.microsoftConnection.findUnique;
    let lookups = 0;
    h.db.microsoftConnection.findUnique = async (args) => {
      // 1st ms_tenant lookup = at consent (free); 2nd = at proof completion (race: now taken, but hidden).
      if ('ms_tenant_id' in args.where && ++lookups === 2) {
        h.db.connections.push({ id: 'c-race', tenant_id: OTHER_TENANT, ms_tenant_id: MS_TENANT, status: 'CONNECTED' });
        return null;
      }
      return findUnique(args);
    };
    expect(outcome((await connectRoundTrip(h)).back)).toMatchObject({ reason: 'ms_tenant_already_connected' });
    expect(h.db.connections.find((c) => c['tenant_id'] === TENANT)?.['status']).toBe('PENDING');
  });
});

describe('products and disconnect', () => {
  async function connected() {
    const h = harness();
    await connectRoundTrip(h);
    h.audit.length = 0;
    return h;
  }

  it('PATCH products sets sign_enabled, audits the change only, and returns the status', async () => {
    const h = await connected();
    const out = await h.service.setProducts(ADMIN_AUTH, { sign_enabled: false }, 'r');
    expect(out.connection?.sign_enabled).toBe(false);
    expect(out.connection?.ats_enabled).toBe(false);
    await h.service.setProducts(ADMIN_AUTH, { sign_enabled: false }, 'r');
    expect(h.audit).toHaveLength(1);
    expect(h.audit[0]).toMatchObject({ event_type: 'identity.org_microsoft.products_updated', payload: { sign_enabled: false } });
    await expect(h.service.setProducts(ADMIN_AUTH, { sign_enabled: 'yes' }, 'r')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(h.service.setProducts(ADMIN_AUTH, { sign_enabled: true, ats_enabled: true }, 'r')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('PATCH products before connecting ⇒ 409 not_connected', async () => {
    await expect(harness().service.setProducts(ADMIN_AUTH, { sign_enabled: true }, 'r')).rejects.toMatchObject({ code: 'ORG_MICROSOFT_CONFLICT', context: { details: { reason: 'not_connected' } } });
  });

  it('disconnect sets REVOKED, drops the cached token, audits, and returns the manual Entra steps', async () => {
    const h = await connected();
    h.cache.set(TENANT, MS_TENANT, 'cached', Date.now() + 3_600_000);
    const out = await h.service.disconnect(ADMIN_AUTH, 'r');
    expect(out).toEqual({ status: 'REVOKED', manual_removal: MANUAL_DISCONNECT });
    expect(h.db.connections[0]?.['status']).toBe('REVOKED');
    expect(h.cache.size()).toBe(0);
    expect(h.audit).toEqual([expect.objectContaining({ event_type: 'identity.org_microsoft.disconnected', payload: { ms_tenant_id: MS_TENANT } })]);
    await expect(h.service.disconnect(ADMIN_AUTH, 'r')).rejects.toMatchObject({ context: { details: { reason: 'not_connected' } } });
  });

  it('reconnecting after disconnect works again (connect is allowed when REVOKED)', async () => {
    const h = await connected();
    await h.service.disconnect(ADMIN_AUTH, 'r');
    expect(outcome((await connectRoundTrip(h)).back).microsoft).toBe('connected');
    expect(h.db.connections[0]?.['status']).toBe('CONNECTED');
  });
});

// ── Amendment A1-1 — proving the Microsoft tenant at connect ──

describe('A1-1 proof of tenant', () => {
  it('the proof sign-in is code + PKCE, openid profile, a nonce, prompt=select_account, in the consent tenant; state kind CONSENT_PROOF', async () => {
    const h = harness();
    const { consent_url } = await h.service.connect(ADMIN_AUTH, 'sign.aramo.ai', 'r');
    const proofUrl = await h.service.completeCallback({ admin_consent: 'True', tenant: MS_TENANT, state: stateOf(consent_url) });
    const u = new URL(proofUrl);
    expect(`${u.origin}${u.pathname}`).toBe(`https://login.microsoftonline.com/${MS_TENANT}/oauth2/v2.0/authorize`);
    for (const [k, v] of [['client_id', CLIENT_ID], ['response_type', 'code'], ['scope', 'openid profile'], ['prompt', 'select_account'], ['code_challenge_method', 'S256'], ['redirect_uri', 'https://sign.aramo.ai/v1/org/microsoft/callback']]) {
      expect(u.searchParams.get(k ?? ''), k).toBe(v);
    }
    expect(u.searchParams.get('nonce')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const proofState = h.db.states.at(-1) ?? {};
    expect(proofState).toMatchObject({ kind: 'CONSENT_PROOF', tenant_id: TENANT, user_id: ADMIN, consent_ms_tenant_id: MS_TENANT });
    expect(proofState['nonce_digest']).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(h.db.states)).not.toContain(u.searchParams.get('nonce') ?? '-');
    expect(h.db.connections[0]?.['status']).toBe('PENDING'); // nothing connected after step 1
  });

  it('a proof tid that differs from the consent tenant ⇒ tenant_mismatch, stays PENDING, nothing audited', async () => {
    const h = harness([], proofScript({ tid: '00000000-0000-4000-8000-000000000999' }));
    expect(outcome((await connectRoundTrip(h)).back)).toMatchObject({ microsoft: 'error', reason: 'tenant_mismatch' });
    expect(h.db.connections[0]).toMatchObject({ status: 'PENDING', ms_tenant_id: null });
    expect(h.audit).toEqual([]);
  });

  it('a cancelled proof ⇒ cancelled, stays PENDING', async () => {
    const h = harness();
    const { consent_url } = await h.service.connect(ADMIN_AUTH, 'sign.aramo.ai', 'r');
    const proofUrl = await h.service.completeCallback({ admin_consent: 'True', tenant: MS_TENANT, state: stateOf(consent_url) });
    const back = await h.service.completeCallback({ error: 'access_denied', state: new URL(proofUrl).searchParams.get('state') });
    expect(outcome(back)).toMatchObject({ microsoft: 'cancelled', reason: 'consent_denied' });
    expect(h.db.connections[0]?.['status']).toBe('PENDING');
  });

  it('a replayed proof state ⇒ state_invalid; an expired one ⇒ state_expired; both stay PENDING after a refusal', async () => {
    const h = harness();
    const { proofUrl } = await connectRoundTrip(h);
    const state = new URL(proofUrl).searchParams.get('state');
    expect(outcome(await h.service.completeCallback({ code: PROOF_CODE, state }))).toMatchObject({ microsoft: 'error', reason: 'state_invalid' });

    const h2 = harness([], proofScript({ tid: '00000000-0000-4000-8000-000000000999' }));
    const { consent_url } = await h2.service.connect(ADMIN_AUTH, 'sign.aramo.ai', 'r');
    const url2 = await h2.service.completeCallback({ admin_consent: 'True', tenant: MS_TENANT, state: stateOf(consent_url) });
    for (const st of h2.db.states) if (st['kind'] === 'CONSENT_PROOF') st['expires_at'] = new Date(Date.now() - 1);
    expect(outcome(await h2.service.completeCallback({ code: PROOF_CODE, state: new URL(url2).searchParams.get('state') }))).toMatchObject({ microsoft: 'error', reason: 'state_expired' });
    expect(h2.db.connections[0]?.['status']).toBe('PENDING');
  });

  it('an invalid ID token is refused and stays PENDING: wrong audience, wrong issuer, expired, bad signature (consent_denied), wrong nonce (state_invalid)', async () => {
    const now = Math.floor(Date.now() / 1000);
    const cases: Array<[Parameters<typeof proofScript>[0], string]> = [
      [{ aud: '99999999-9999-9999-9999-999999999999' }, 'consent_denied'],
      [{ iss: 'https://evil.example.com/v2.0' }, 'consent_denied'],
      [{ expSec: now - 3600 }, 'consent_denied'],
      [{ wrongKey: true }, 'consent_denied'],
      [{ nonce: 'not-the-nonce-that-was-sent' }, 'state_invalid'],
    ];
    for (const [over, reason] of cases) {
      const h = harness([], proofScript(over));
      expect(outcome((await connectRoundTrip(h)).back), JSON.stringify(over)).toMatchObject({ microsoft: 'error', reason });
      expect(h.db.connections[0]?.['status']).toBe('PENDING');
    }
  });

  it('Microsoft signing keys are fetched through the injectable fetch and cached in memory', async () => {
    const h = harness();
    await connectRoundTrip(h);
    await h.service.disconnect(ADMIN_AUTH, 'r');
    await connectRoundTrip(h);
    expect(h.proof.jwksFetches).toBe(1);
  });

  it('the ID token and the codes are never persisted, logged, audited or put in a redirect', async () => {
    const { Logger } = await import('@nestjs/common');
    const logs: string[] = [];
    const spies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((m) => vi.spyOn(Logger.prototype, m).mockImplementation((msg: unknown) => void logs.push(String(msg))));
    const h = harness();
    const { proofUrl, back } = await connectRoundTrip(h);
    const everything = JSON.stringify({ writes: h.db.writes, connections: h.db.connections, states: h.db.states, audit: h.audit, logs, back, proofUrl });
    expect(h.proof.idTokens).toHaveLength(1);
    for (const secret of [h.proof.idTokens[0] ?? '-', 'id-token-secret-marker', PROOF_CODE, 'proof-access-secret-marker']) expect(everything).not.toContain(secret);
    for (const s of spies) s.mockRestore();
  });
});

// ── Amendment A1-2 — Sign on by default after connect ──

describe('A1-2 sign_enabled default', () => {
  it('the first connect turns Sign on (ats stays off)', async () => {
    const h = harness();
    await connectRoundTrip(h);
    expect(h.db.connections[0]).toMatchObject({ status: 'CONNECTED', sign_enabled: true, ats_enabled: false });
    expect((await h.service.status(ADMIN_AUTH, 'r')).connection?.sign_enabled).toBe(true);
  });

  it('a reconnect after REVOKED keeps the last saved value (Sign off stays off)', async () => {
    const h = harness();
    await connectRoundTrip(h);
    await h.service.setProducts(ADMIN_AUTH, { sign_enabled: false }, 'r');
    await h.service.disconnect(ADMIN_AUTH, 'r');
    await connectRoundTrip(h);
    expect(h.db.connections[0]).toMatchObject({ status: 'CONNECTED', sign_enabled: false });
  });
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { orgMicrosoftConfigFromEnv } from '../app/microsoft/microsoft-config.js';
import { MANUAL_DISCONNECT } from '../app/microsoft/microsoft-connection.service.js';

import {
  ADMIN,
  ADMIN_AUTH,
  CLIENT_ID,
  MEMBER_AUTH,
  MS_TENANT,
  OTHER_TENANT,
  TENANT,
  harness,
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

  it('success: records ms_tenant_id, CONNECTED, consented_by/at, audits, and returns to the Sign page', async () => {
    const h = harness();
    const { consent_url } = await h.service.connect(ADMIN_AUTH, 'sign.aramo.ai', 'r');
    const back = await h.service.completeCallback({ admin_consent: 'True', tenant: MS_TENANT, state: stateOf(consent_url) });
    expect(outcome(back)).toEqual({ host: 'sign.aramo.ai', path: '/sign/settings/integrations', microsoft: 'connected', reason: null });
    expect(h.db.connections[0]).toMatchObject({ status: 'CONNECTED', ms_tenant_id: MS_TENANT, consented_by: ADMIN });
    expect(h.db.connections[0]?.['consented_at']).toBeInstanceOf(Date);
    expect(h.audit).toEqual([expect.objectContaining({ event_type: 'identity.org_microsoft.connected', tenant_id: TENANT, actor_id: ADMIN, payload: { ms_tenant_id: MS_TENANT, app: 'aramo' } })]);
    expect(h.calls).toEqual([]); // nothing was sent to Microsoft
  });

  it('started from Org Home ⇒ returns to the organization address; an unknown host falls back to Sign', async () => {
    const h = harness();
    const a = await h.service.connect(ADMIN_AUTH, 'acme.aramo.ai', 'r');
    expect(outcome(await h.service.completeCallback({ admin_consent: 'True', tenant: MS_TENANT, state: stateOf(a.consent_url) }))).toMatchObject({ host: 'acme.aramo.ai', path: '/org/microsoft', microsoft: 'connected' });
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
    await h.service.completeCallback({ admin_consent: 'True', tenant: MS_TENANT, state });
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
    const { consent_url } = await h.service.connect(ADMIN_AUTH, 'sign.aramo.ai', 'r');
    await h.service.completeCallback({ admin_consent: 'True', tenant: MS_TENANT, state: stateOf(consent_url) });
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

  it('a unique violation at write time (a race) is the same refusal', async () => {
    const h = harness();
    const { consent_url } = await h.service.connect(ADMIN_AUTH, 'sign.aramo.ai', 'r');
    const findUnique = h.db.microsoftConnection.findUnique;
    let first = true;
    h.db.microsoftConnection.findUnique = async (args) => {
      if (first && 'ms_tenant_id' in args.where) {
        first = false;
        h.db.connections.push({ id: 'c-race', tenant_id: OTHER_TENANT, ms_tenant_id: MS_TENANT, status: 'CONNECTED' });
        return null;
      }
      return findUnique(args);
    };
    expect(outcome(await h.service.completeCallback({ admin_consent: 'True', tenant: MS_TENANT, state: stateOf(consent_url) }))).toMatchObject({ reason: 'ms_tenant_already_connected' });
  });
});

describe('products and disconnect', () => {
  async function connected() {
    const h = harness();
    const { consent_url } = await h.service.connect(ADMIN_AUTH, 'sign.aramo.ai', 'r');
    await h.service.completeCallback({ admin_consent: 'True', tenant: MS_TENANT, state: stateOf(consent_url) });
    h.audit.length = 0;
    return h;
  }

  it('PATCH products sets sign_enabled, audits the change only, and returns the status', async () => {
    const h = await connected();
    const out = await h.service.setProducts(ADMIN_AUTH, { sign_enabled: true }, 'r');
    expect(out.connection?.sign_enabled).toBe(true);
    expect(out.connection?.ats_enabled).toBe(false);
    await h.service.setProducts(ADMIN_AUTH, { sign_enabled: true }, 'r');
    expect(h.audit).toHaveLength(1);
    expect(h.audit[0]).toMatchObject({ event_type: 'identity.org_microsoft.products_updated', payload: { sign_enabled: true } });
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
    const { consent_url } = await h.service.connect(ADMIN_AUTH, 'sign.aramo.ai', 'r');
    expect(outcome(await h.service.completeCallback({ admin_consent: 'True', tenant: MS_TENANT, state: stateOf(consent_url) })).microsoft).toBe('connected');
    expect(h.db.connections[0]?.['status']).toBe('CONNECTED');
  });
});

import 'reflect-metadata';
import type { ExecutionContext } from '@nestjs/common';
import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import {
  ORG_MICROSOFT_CONNECTION_PATH,
  buildOrgMicrosoftConnectionRequest,
  isOrgMicrosoftConnectionV1,
  signOrgServiceRequest,
} from '@aramo/org-connections';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { OrgMicrosoftInternalConnectionController } from '../app/microsoft/microsoft-internal-connection.controller.js';
import { OrgS2sRequestGuard } from '../app/microsoft/org-service-request.guard.js';

import { MS_TENANT, OTHER_TENANT, TENANT, harness, setMicrosoftEnv } from './support/org-microsoft-fakes.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Amendment-A2-Close-Out-v1_0-LOCKED A2-2 — Sign's connection read
// moves from an in-process org_integration read to org-service's signed route
// GET /internal/org/microsoft/connection?tenant_id=: OrgMicrosoftConnectionV1 unchanged, 404
// not_connected when there is no row, caller `sign` only (another product's key ⇒ 403).

const SAVED = { ...process.env };
const SIGN_KEY = 'org-s2s-sign-test-key';

beforeEach(() => setMicrosoftEnv({ ORG_S2S_KEY_SIGN: SIGN_KEY, ORG_S2S_KEY_ATS: 'ats-key', ORG_S2S_KEY_DOCUMENTS: 'documents-key' }));
afterEach(() => {
  process.env = { ...SAVED };
});

function seeded() {
  const h = harness([]);
  h.db.connections.push({ id: 'c1', tenant_id: TENANT, ms_tenant_id: MS_TENANT, status: 'CONNECTED', sign_enabled: true, ats_enabled: false });
  h.db.sites.push(
    { id: 's1', connection_id: 'c1', site_id: 'contoso.sharepoint.com,1,2', site_url: 'https://contoso.sharepoint.com/sites/legal', display_name: 'Legal', granted_at: new Date('2026-12-14T10:00:00Z'), revoked_at: null, permission_id: 'p1' },
    { id: 's2', connection_id: 'c1', site_id: 'contoso.sharepoint.com,3,4', site_url: 'https://contoso.sharepoint.com/sites/hr', display_name: 'HR', granted_at: new Date('2026-12-14T11:00:00Z'), revoked_at: null, permission_id: 'p2' },
  );
  return h;
}

describe('OrgMicrosoftInternalConnectionController', () => {
  it('is mounted at the contract path behind the S2S guard', () => {
    expect(`/${Reflect.getMetadata(PATH_METADATA, OrgMicrosoftInternalConnectionController) as string}`).toBe(ORG_MICROSOFT_CONNECTION_PATH);
    expect(Reflect.getMetadata(GUARDS_METADATA, OrgMicrosoftInternalConnectionController)).toEqual([OrgS2sRequestGuard]);
  });

  it('answers the v1 connection (exactly its keys) with the granted sites; no Microsoft call', async () => {
    const h = seeded();
    const out = await new OrgMicrosoftInternalConnectionController(h.service).read(TENANT, 'r');
    expect(isOrgMicrosoftConnectionV1(out)).toBe(true);
    expect(out).toMatchObject({ status: 'CONNECTED', ms_tenant_id: MS_TENANT, sign_enabled: true, ats_enabled: false });
    expect(out.sites.map((s) => s.display_name)).toEqual(['Legal', 'HR']);
    expect(h.calls).toEqual([]);
    expect(h.db.writes).toEqual([]);
  });

  it('answers sign_enabled=false and REVOKED as stored (Sign decides what it may use)', async () => {
    const h = seeded();
    h.db.connections[0] = { ...h.db.connections[0], sign_enabled: false };
    expect((await new OrgMicrosoftInternalConnectionController(h.service).read(TENANT, 'r')).sign_enabled).toBe(false);
    h.db.connections[0] = { ...h.db.connections[0], status: 'REVOKED' };
    expect((await new OrgMicrosoftInternalConnectionController(h.service).read(TENANT, 'r')).status).toBe('REVOKED');
  });

  it('is not gated by ORG_MICROSOFT_ENABLED (the in-process port never was)', async () => {
    process.env['ORG_MICROSOFT_ENABLED'] = '';
    const h = seeded();
    expect((await new OrgMicrosoftInternalConnectionController(h.service).read(TENANT, 'r')).status).toBe('CONNECTED');
  });

  it('404 NOT_FOUND not_connected when the tenant has no connection; 400 for a tenant_id that is not a uuid', async () => {
    const c = new OrgMicrosoftInternalConnectionController(seeded().service);
    await expect(c.read(OTHER_TENANT, 'r')).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404, context: { details: { reason: 'not_connected' } } });
    await expect(c.read('not-a-uuid', 'r')).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 });
    await expect(c.read(undefined, 'r')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });
});

function ctx(req: Record<string, unknown>): ExecutionContext {
  return { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
}

function asRequest(r: { url: string; method: string; headers: Record<string, string> }): Record<string, unknown> {
  const u = new URL(r.url);
  return { method: r.method, originalUrl: `${u.pathname}${u.search}`, url: `${u.pathname}${u.search}`, headers: r.headers, requestId: 'r' };
}

describe('the connection route takes caller sign only (aramo-org-s2s-v2)', () => {
  const guard = new OrgS2sRequestGuard();
  const now = (): number => Math.floor(Date.now() / 1000);
  const base = 'http://org-service:3005';

  it('a sign-signed request passes', () => {
    expect(guard.canActivate(ctx(asRequest(buildOrgMicrosoftConnectionRequest({ baseUrl: base, tenant_id: TENANT, secret: SIGN_KEY, nowSec: now() }))))).toBe(true);
  });

  it('an ats or documents key is refused 403', () => {
    const url = `${base}${ORG_MICROSOFT_CONNECTION_PATH}?tenant_id=${TENANT}`;
    for (const [caller, key] of [['ats', 'ats-key'], ['documents', 'documents-key']] as const) {
      const headers = signOrgServiceRequest({ method: 'GET', url, caller, secret: key, nowSec: now() });
      expect(() => guard.canActivate(ctx(asRequest({ url, method: 'GET', headers })))).toThrow(expect.objectContaining({ code: 'INSUFFICIENT_PERMISSIONS', statusCode: 403 }));
    }
  });

  it('re-targeted to another tenant, signed with another key, or stale ⇒ 401', () => {
    const r = asRequest(buildOrgMicrosoftConnectionRequest({ baseUrl: base, tenant_id: TENANT, secret: SIGN_KEY, nowSec: now() }));
    const swapped = { ...r, originalUrl: `${ORG_MICROSOFT_CONNECTION_PATH}?tenant_id=${OTHER_TENANT}`, url: `${ORG_MICROSOFT_CONNECTION_PATH}?tenant_id=${OTHER_TENANT}` };
    expect(() => guard.canActivate(ctx(swapped))).toThrow(expect.objectContaining({ code: 'AUTH_REQUIRED', statusCode: 401 }));
    expect(() => guard.canActivate(ctx(asRequest(buildOrgMicrosoftConnectionRequest({ baseUrl: base, tenant_id: TENANT, secret: 'wrong', nowSec: now() }))))).toThrow(
      expect.objectContaining({ statusCode: 401 }),
    );
    expect(() => guard.canActivate(ctx(asRequest(buildOrgMicrosoftConnectionRequest({ baseUrl: base, tenant_id: TENANT, secret: SIGN_KEY, nowSec: now() - 301 }))))).toThrow(
      expect.objectContaining({ statusCode: 401 }),
    );
  });
});

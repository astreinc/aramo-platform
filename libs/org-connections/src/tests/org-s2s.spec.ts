import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  ORG_MICROSOFT_CONNECTION_PATH,
  ORG_MICROSOFT_TOKEN_PATH,
  ORG_S2S_CALLER_HEADER,
  ORG_S2S_KEY_ENV,
  ORG_S2S_ROUTE_CALLERS,
  ORG_S2S_SCHEME,
  ORG_S2S_SIGNATURE_HEADER,
  ORG_S2S_TIMESTAMP_HEADER,
  ORG_TENANT_BRANDING_PATH,
  assertOrgS2sKeys,
  missingOrgS2sKeys,
  orgS2sKey,
  orgS2sRefusalStatus,
  orgS2sRouteCallers,
  signOrgServiceRequest,
  verifyOrgServiceRequest,
  type OrgS2sCaller,
} from '../index.js';

// Phase 3 Amendment A2-1 (LOCKED) — the aramo-org-s2s-v2 scheme: the caller is signed and named in a
// header, one key per caller, each route lists its callers.
const KEYS: Record<OrgS2sCaller, string> = { sign: 'k-sign', ats: 'k-ats', documents: 'k-documents', auth: 'k-auth', platform: 'k-platform', commerce: 'k-commerce', org: 'k-org' };
const NOW = 1_800_000_000;
const URL_ = 'http://ats-service:3000/internal/ats/settings/audit-financials?tenant_id=t1';

function verify(
  headers: Record<string, string>,
  over: { path?: string; rawQuery?: string; nowSec?: number; method?: string; allowed?: readonly OrgS2sCaller[]; keys?: Partial<Record<OrgS2sCaller, string>> } = {},
) {
  const keys = over.keys ?? KEYS;
  return verifyOrgServiceRequest({
    method: over.method ?? 'GET',
    path: over.path ?? '/internal/ats/settings/audit-financials',
    rawQuery: over.rawQuery ?? 'tenant_id=t1',
    callerHeader: headers[ORG_S2S_CALLER_HEADER],
    timestampHeader: headers[ORG_S2S_TIMESTAMP_HEADER],
    signatureHeader: headers[ORG_S2S_SIGNATURE_HEADER],
    allowedCallers: over.allowed ?? ['org'],
    keyFor: (c) => keys[c],
    nowSec: over.nowSec ?? NOW,
  });
}

// What a v1 signer sent: no caller header, the v1 canonical string (no caller line).
function v1Headers(secret: string, nowSec: number): Record<string, string> {
  const ts = String(nowSec);
  const text = ['aramo-org-s2s-v1', 'GET', '/internal/ats/settings/audit-financials', 'tenant_id=t1', ts].join('\n');
  return { [ORG_S2S_TIMESTAMP_HEADER]: ts, [ORG_S2S_SIGNATURE_HEADER]: createHmac('sha256', secret).update(text, 'utf8').digest('base64') };
}

describe('aramo-org-s2s-v2', () => {
  const headers = signOrgServiceRequest({ method: 'GET', url: URL_, caller: 'org', secret: KEYS.org, nowSec: NOW });

  it('the scheme is v2 and the caller rides in its own header', () => {
    expect(ORG_S2S_SCHEME).toBe('aramo-org-s2s-v2');
    expect(ORG_S2S_CALLER_HEADER).toBe('x-aramo-org-s2s-caller');
    expect(headers[ORG_S2S_CALLER_HEADER]).toBe('org');
  });

  it('a signed request from a listed caller verifies, and names its caller', () => expect(verify(headers)).toEqual({ ok: true, caller: 'org' }));

  it('another path, query, method or key is refused (BAD_SIGNATURE)', () => {
    expect(verify(headers, { path: '/internal/ats/other' }).ok).toBe(false);
    expect(verify(headers, { path: '/internal/ats/other' })).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(verify(headers, { rawQuery: 'tenant_id=t2' })).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(verify(headers, { method: 'POST' })).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(verify(headers, { keys: { ...KEYS, org: 'other' } })).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
  });

  it('replay outside ±300 s is refused 401 (STALE)', () => {
    expect(verify(headers, { nowSec: NOW + 301 })).toEqual({ ok: false, reason: 'STALE' });
    expect(verify(headers, { nowSec: NOW - 301 })).toEqual({ ok: false, reason: 'STALE' });
    expect(verify(headers, { nowSec: NOW + 299 }).ok).toBe(true);
    expect(orgS2sRefusalStatus('STALE')).toBe(401);
  });

  it('a v1-signed request is refused 401 (no caller header; with one added, the v1 signature does not match)', () => {
    const v1 = v1Headers(KEYS.org, NOW);
    const bare = verify(v1);
    expect(bare).toEqual({ ok: false, reason: 'MISSING' });
    const withCaller = verify({ ...v1, [ORG_S2S_CALLER_HEADER]: 'org' });
    expect(withCaller).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(orgS2sRefusalStatus('MISSING')).toBe(401);
    expect(orgS2sRefusalStatus('BAD_SIGNATURE')).toBe(401);
  });

  it('an unknown caller, or a caller not on the route list, is refused 403 before the signature is checked', () => {
    const forged = { ...headers, [ORG_S2S_SIGNATURE_HEADER]: 'not-even-base64' };
    expect(verify({ ...forged, [ORG_S2S_CALLER_HEADER]: 'billing' })).toEqual({ ok: false, reason: 'UNKNOWN_CALLER' });
    expect(verify({ ...forged, [ORG_S2S_CALLER_HEADER]: 'ats' })).toEqual({ ok: false, reason: 'CALLER_NOT_ALLOWED' });
    expect(orgS2sRefusalStatus('UNKNOWN_CALLER')).toBe(403);
    expect(orgS2sRefusalStatus('CALLER_NOT_ALLOWED')).toBe(403);
  });

  it('an ats or documents key on the token route is refused 403; sign is accepted', () => {
    const url = `http://org-service:3005${ORG_MICROSOFT_TOKEN_PATH}?body_sha256=${'a'.repeat(64)}`;
    for (const caller of ['ats', 'documents'] as const) {
      const h = signOrgServiceRequest({ method: 'POST', url, caller, secret: KEYS[caller], nowSec: NOW });
      expect(verify(h, { method: 'POST', path: ORG_MICROSOFT_TOKEN_PATH, rawQuery: `body_sha256=${'a'.repeat(64)}`, allowed: orgS2sRouteCallers(ORG_MICROSOFT_TOKEN_PATH) })).toEqual({ ok: false, reason: 'CALLER_NOT_ALLOWED' });
    }
    const h = signOrgServiceRequest({ method: 'POST', url, caller: 'sign', secret: KEYS.sign, nowSec: NOW });
    expect(verify(h, { method: 'POST', path: ORG_MICROSOFT_TOKEN_PATH, rawQuery: `body_sha256=${'a'.repeat(64)}`, allowed: orgS2sRouteCallers(ORG_MICROSOFT_TOKEN_PATH) })).toEqual({ ok: true, caller: 'sign' });
  });

  it('a sign key with a mismatched caller header is refused 401 (the key is picked by the declared caller)', () => {
    const url = `http://org-service:3005${ORG_TENANT_BRANDING_PATH}?tenant_id=t1`;
    const h = signOrgServiceRequest({ method: 'GET', url, caller: 'sign', secret: KEYS.sign, nowSec: NOW });
    const lied = { ...h, [ORG_S2S_CALLER_HEADER]: 'ats' };
    const v = verify(lied, { path: ORG_TENANT_BRANDING_PATH, rawQuery: 'tenant_id=t1', allowed: orgS2sRouteCallers(ORG_TENANT_BRANDING_PATH) });
    expect(v).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    // Even signed with the ATS key under the sign caller line it does not verify as ats.
    const crossed = { ...signOrgServiceRequest({ method: 'GET', url, caller: 'sign', secret: KEYS.ats, nowSec: NOW }), [ORG_S2S_CALLER_HEADER]: 'ats' };
    expect(verify(crossed, { path: ORG_TENANT_BRANDING_PATH, rawQuery: 'tenant_id=t1', allowed: ['ats', 'sign', 'documents'] })).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
  });

  it('missing headers are 401; the verifier holding no key for the caller is 503 (NO_SECRET)', () => {
    expect(verify({})).toEqual({ ok: false, reason: 'MISSING' });
    expect(verify({ [ORG_S2S_CALLER_HEADER]: 'org' })).toEqual({ ok: false, reason: 'MISSING' });
    expect(verify(headers, { keys: { ...KEYS, org: '' } })).toEqual({ ok: false, reason: 'NO_SECRET' });
    expect(orgS2sRefusalStatus('NO_SECRET')).toBe(503);
  });

  it('a repeated query key cannot be signed or verified', () => {
    expect(() => signOrgServiceRequest({ method: 'GET', url: `${URL_}&tenant_id=t2`, caller: 'org', secret: KEYS.org, nowSec: NOW })).toThrow();
    expect(verify(headers, { rawQuery: 'tenant_id=t1&tenant_id=t2' })).toEqual({ ok: false, reason: 'MALFORMED' });
  });
});

describe('the route caller lists', () => {
  it('names the callers of every internal route of the family (confirmed against the call sites)', () => {
    expect(ORG_S2S_ROUTE_CALLERS).toEqual({
      '/internal/org/microsoft/token': ['sign'],
      '/internal/org/microsoft/connection': ['sign'],
      '/internal/org/users/display-name': ['ats', 'sign'],
      '/internal/org/tenants/status': ['documents', 'ats'],
      // D-7(b) R-4 — ats joins the audit route (its own allowlist of event types).
      '/internal/org/audit-events': ['documents', 'ats', 'auth', 'sign'],
      '/internal/org/tenants/branding': ['ats', 'sign', 'documents'],
      '/internal/ats/settings/audit-financials': ['org'],
      '/internal/org/authorization/effective': ['ats', 'auth', 'documents', 'platform', 'sign', 'commerce'],
      // D-7(b) (LOCKED) R-3 — the read contracts.
      '/internal/org/users/by-id': ['ats', 'sign', 'commerce'],
      '/internal/org/users/batch': ['ats', 'sign'],
      '/internal/org/users/by-email': ['sign'],
      '/internal/org/users/verified-by-email': ['sign'],
      '/internal/org/tenants/by-id': ['ats', 'sign', 'commerce'],
      '/internal/org/tenants/by-slug': ['ats'],
      '/internal/org/memberships': ['ats', 'sign', 'documents', 'commerce'],
      '/internal/org/tenants/users': ['ats', 'sign', 'commerce'],
      // COMMERCE-OWNER-1 S4a — the Sign billing flows moved to commerce-service (seats, roles/replace, region lock).
      '/internal/org/tenants/seats': ['commerce'],
      '/internal/org/tenants/idp-policy': ['sign'],
      '/internal/org/visibility': ['ats'],
      '/internal/org/teams': ['ats'],
      '/internal/org/me': ['ats'],
      '/internal/org/account-holders': ['platform'],
      // D-7(b) (LOCKED) R-4 — the command contracts (S3a).
      '/internal/org/roles/replace': ['commerce', 'platform'],
      '/internal/org/sign-custom-roles': ['sign'],
      '/internal/org/sign-custom-roles/members': ['sign'],
      '/internal/org/sign-custom-roles/create': ['sign'],
      '/internal/org/sign-custom-roles/update': ['sign'],
      '/internal/org/sign-custom-roles/delete': ['sign'],
      '/internal/org/sign-custom-roles/assign': ['sign'],
      '/internal/org/sign-custom-roles/unassign': ['sign'],
      '/internal/org/tenants/billing-region/lock': ['commerce'],
      // D-7(b) (LOCKED) R-2 — the sign-in contracts (S4).
      '/internal/org/sign-in/users/by-id': ['auth'],
      '/internal/org/sign-in/users/by-email': ['auth'],
      '/internal/org/sign-in/tenants': ['auth'],
      '/internal/org/sign-in/mint': ['auth'],
      '/internal/org/sign-in/host': ['auth'],
      '/internal/org/sign-in/idp-policy': ['auth'],
      '/internal/org/sign-in/link-attach-policy': ['auth'],
      '/internal/org/invitations/activate-accepted': ['auth'],
      '/internal/org/tenants/status/transition': ['auth'],
      // D-7(b) D-8 + PO ruling H1 — the privacy-request contracts.
      '/internal/org/privacy-requests/create': ['sign', 'platform'],
      '/internal/org/privacy-requests/transition': ['sign', 'platform'],
      '/internal/org/privacy-requests/event': ['sign', 'platform'],
      '/internal/org/privacy-requests/assign': ['platform'],
      '/internal/org/privacy-requests/find': ['sign', 'platform'],
      '/internal/org/privacy-requests/list': ['sign', 'platform'],
      '/internal/org/privacy-requests/events': ['platform'],
      '/internal/org/privacy-requests/execution-attempts': ['sign', 'platform'],
      '/internal/org/privacy-requests/contact': ['platform'],
      '/internal/org/privacy-requests/availability': ['sign', 'platform'],
      '/internal/org/privacy-requests/email-proofs/count': ['sign'],
      '/internal/org/privacy-requests/email-proofs/issue': ['sign'],
      '/internal/org/privacy-requests/email-proofs/consume': ['sign'],
      '/internal/org/privacy-requests/subject': ['sign', 'platform'],
      '/internal/org/privacy-requests/dependencies': ['sign', 'platform'],
      '/internal/org/privacy-requests/close-tenant': ['sign'],
      '/internal/org/privacy-requests/retire-account': ['sign'],
      // D-7(b) (LOCKED) R-6 — Sign's batch-job reads (S5).
      '/internal/org/tenants/legal-holds': ['sign', 'ats'],
      '/internal/org/users/lifecycle': ['sign'],
      // D-7(b) (LOCKED) R-4 + D-7 (a) — the operator console's commands (S3b; PO ruling H2 for the CCP pair).
      '/internal/org/commercial/role-change/apply': ['platform'],
      '/internal/org/commercial/platform-owner-bootstrap': ['platform'],
      '/internal/org/tenants/provision': ['platform'],
      '/internal/org/tenants/deactivate': ['platform'],
      '/internal/org/tenants/lifecycle': ['platform'],
      '/internal/org/tenants/subdomain': ['platform'],
      '/internal/org/tenants/owner-invite-recorded': ['platform'],
      '/internal/org/users/create': ['platform'],
      '/internal/org/invitations/reject-cross-tenant': ['platform'],
      '/internal/org/domain-claims/release': ['platform'],
      '/internal/org/domain-claims/promote': ['platform'],
      '/internal/org/domain-claims/exception/grant': ['platform'],
      '/internal/org/domain-claims/exception/revoke': ['platform'],
      // D-7(b) (LOCKED) R-3 + D-7 (a) — the operator console's reads (PU-DV-1: a platform-only route family).
      '/internal/org/platform/me': ['platform'],
      '/internal/org/platform/tenants': ['platform'],
      '/internal/org/platform/dashboard': ['platform'],
      '/internal/org/platform/tenants/detail': ['platform'],
      '/internal/org/platform/tenants/audit': ['platform'],
      '/internal/org/platform/tenants/domain': ['platform'],
      '/internal/org/platform/tenants/owner-invite': ['platform'],
      '/internal/org/platform/tenants/batch': ['platform'],
      '/internal/org/platform/users/batch': ['platform', 'commerce'],
      '/internal/org/platform/operators': ['platform', 'commerce'],
      '/internal/org/platform/provision-precheck': ['platform'],
      '/internal/org/platform/invite-precheck': ['platform'],
      '/internal/org/platform/personal/review-evidence': ['platform'],
      '/internal/org/platform/personal/invites/issue': ['platform'],
    });
    expect(orgS2sRouteCallers(ORG_MICROSOFT_CONNECTION_PATH)).toEqual(['sign']);
  });

  it('an unlisted path takes no caller', () => {
    expect(orgS2sRouteCallers('/internal/org/other')).toEqual([]);
    expect(orgS2sRouteCallers('toString')).toEqual([]);
  });
});

describe('the keys (one per direction) and the boot check', () => {
  it('names one env var per caller', () => {
    expect(ORG_S2S_KEY_ENV).toEqual({ sign: 'ORG_S2S_KEY_SIGN', ats: 'ORG_S2S_KEY_ATS', documents: 'ORG_S2S_KEY_DOCUMENTS', auth: 'ORG_S2S_KEY_AUTH', platform: 'ORG_S2S_KEY_PLATFORM', commerce: 'ORG_S2S_KEY_COMMERCE', org: 'ORG_TO_ATS_S2S_KEY' });
    expect(orgS2sKey('sign', { ORG_S2S_KEY_SIGN: 'x' })).toBe('x');
    expect(orgS2sKey('sign', { ORG_S2S_KEY_SIGN: '' })).toBeUndefined();
    expect(orgS2sKey('sign', { ORG_S2S_SIGNING_SECRET: 'x' })).toBeUndefined();
  });

  it('each service fails to boot when one of its keys is missing (and needs only its own)', () => {
    const all = { ORG_S2S_KEY_SIGN: 'a', ORG_S2S_KEY_ATS: 'b', ORG_S2S_KEY_DOCUMENTS: 'c', ORG_S2S_KEY_AUTH: 'e', ORG_S2S_KEY_PLATFORM: 'f', ORG_S2S_KEY_COMMERCE: 'g', ORG_TO_ATS_S2S_KEY: 'd' };
    expect(() => assertOrgS2sKeys('org-service', all)).not.toThrow();
    expect(() => assertOrgS2sKeys('org-service', { ...all, ORG_S2S_KEY_DOCUMENTS: '' })).toThrow(/org-service refuses to start: .*ORG_S2S_KEY_DOCUMENTS/);
    expect(() => assertOrgS2sKeys('sign-service', { ORG_S2S_KEY_SIGN: 'a' })).not.toThrow();
    expect(() => assertOrgS2sKeys('sign-service', {})).toThrow(/sign-service refuses to start: .*ORG_S2S_KEY_SIGN/);
    expect(() => assertOrgS2sKeys('sign-service', { ORG_S2S_SIGNING_SECRET: 'old' })).toThrow(/ORG_S2S_KEY_SIGN/);
    expect(() => assertOrgS2sKeys('ats-service', { ORG_S2S_KEY_ATS: 'b', ORG_TO_ATS_S2S_KEY: 'd' })).not.toThrow();
    expect(missingOrgS2sKeys('ats-service', { ORG_S2S_KEY_ATS: 'b' })).toEqual(['ORG_TO_ATS_S2S_KEY']);
    expect(() => assertOrgS2sKeys('documents-service', { ORG_S2S_KEY_DOCUMENTS: 'c' })).not.toThrow();
    expect(() => assertOrgS2sKeys('documents-service', { ORG_S2S_KEY_SIGN: 'a' })).toThrow(/ORG_S2S_KEY_DOCUMENTS/);
    // D-7(b) (LOCKED) S1 — the two new callers of the effective-authorization route.
    expect(() => assertOrgS2sKeys('org-service', { ...all, ORG_S2S_KEY_AUTH: '' })).toThrow(/org-service refuses to start: .*ORG_S2S_KEY_AUTH/);
    expect(() => assertOrgS2sKeys('org-service', { ...all, ORG_S2S_KEY_PLATFORM: '' })).toThrow(/org-service refuses to start: .*ORG_S2S_KEY_PLATFORM/);
    expect(() => assertOrgS2sKeys('auth-service', { ORG_S2S_KEY_AUTH: 'e' })).not.toThrow();
    expect(() => assertOrgS2sKeys('auth-service', { ORG_S2S_KEY_SIGN: 'a' })).toThrow(/auth-service refuses to start: .*ORG_S2S_KEY_AUTH/);
    expect(() => assertOrgS2sKeys('platform-admin', { ORG_S2S_KEY_PLATFORM: 'f' })).not.toThrow();
    expect(() => assertOrgS2sKeys('platform-admin', {})).toThrow(/platform-admin refuses to start: .*ORG_S2S_KEY_PLATFORM/);
    // COMMERCE-OWNER-1 (LOCKED bddec0fe) F-5 — commerce-service is an organization caller with its own key.
    expect(() => assertOrgS2sKeys('org-service', { ...all, ORG_S2S_KEY_COMMERCE: '' })).toThrow(/org-service refuses to start: .*ORG_S2S_KEY_COMMERCE/);
    expect(() => assertOrgS2sKeys('commerce-service', { ORG_S2S_KEY_COMMERCE: 'g' })).not.toThrow();
    expect(() => assertOrgS2sKeys('commerce-service', { ORG_S2S_KEY_PLATFORM: 'f' })).toThrow(/commerce-service refuses to start: .*ORG_S2S_KEY_COMMERCE/);
  });

  it('the boot error names the keys, never a value', () => {
    try {
      assertOrgS2sKeys('org-service', { ORG_S2S_KEY_SIGN: 'secret-value-1' });
    } catch (e) {
      expect((e as Error).message).not.toContain('secret-value-1');
    }
  });
});

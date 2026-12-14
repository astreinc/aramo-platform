import { describe, expect, it } from 'vitest';

import {
  ORG_MICROSOFT_STATE_TTL_MS,
  OrgMicrosoftOAuthStateService,
  OrgMicrosoftStateError,
  decryptVerifier,
  stateDigest,
} from '../app/microsoft/microsoft-oauth-state.service.js';

import { ADMIN, FakeOrgIntegrationDb, TENANT } from './support/org-microsoft-fakes.js';

// Phase 3 R-3 / §3 — consent state: single use, 10-minute expiry, bound to the tenant and the admin;
// only the digest is stored; the PKCE verifier is encrypted under a key only the state value opens.

const NOW = Date.UTC(2026, 11, 14, 10, 0, 0);

describe('OrgMicrosoftOAuthStateService', () => {
  it('stores only the digest, bound to the tenant and admin, expiring in 10 minutes', async () => {
    const db = new FakeOrgIntegrationDb();
    const svc = new OrgMicrosoftOAuthStateService(db);
    const { state } = await svc.create({ tenant_id: TENANT, user_id: ADMIN, kind: 'CONSENT', return_to: 'sign', pkce: false, nowMs: NOW });
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const row = db.states[0] ?? {};
    expect(row['state_digest']).toBe(stateDigest(state));
    expect(JSON.stringify(db.states)).not.toContain(state);
    expect(row['tenant_id']).toBe(TENANT);
    expect(row['user_id']).toBe(ADMIN);
    expect((row['expires_at'] as Date).getTime()).toBe(NOW + ORG_MICROSOFT_STATE_TTL_MS);
    expect(ORG_MICROSOFT_STATE_TTL_MS).toBe(600_000);
  });

  it('is single use: the second consume is refused (state_invalid)', async () => {
    const db = new FakeOrgIntegrationDb();
    const svc = new OrgMicrosoftOAuthStateService(db);
    const { state } = await svc.create({ tenant_id: TENANT, user_id: ADMIN, kind: 'CONSENT', return_to: 'org', pkce: false, nowMs: NOW });
    const first = await svc.consume(state, NOW + 1000);
    expect(first.row.tenant_id).toBe(TENANT);
    expect(first.row.user_id).toBe(ADMIN);
    await expect(svc.consume(state, NOW + 2000)).rejects.toMatchObject({ reason: 'state_invalid', tenantId: TENANT, returnTo: 'org' });
  });

  it('expires after 10 minutes (state_expired), and an expired state is never marked used', async () => {
    const db = new FakeOrgIntegrationDb();
    const svc = new OrgMicrosoftOAuthStateService(db);
    const { state } = await svc.create({ tenant_id: TENANT, user_id: ADMIN, kind: 'CONSENT', return_to: 'sign', pkce: false, nowMs: NOW });
    await expect(svc.consume(state, NOW + ORG_MICROSOFT_STATE_TTL_MS)).rejects.toBeInstanceOf(OrgMicrosoftStateError);
    await expect(svc.consume(state, NOW + ORG_MICROSOFT_STATE_TTL_MS + 1)).rejects.toMatchObject({ reason: 'state_expired' });
    expect(db.states[0]?.['used_at']).toBeNull();
  });

  it('an unknown, short or missing state is refused without a tenant', async () => {
    const svc = new OrgMicrosoftOAuthStateService(new FakeOrgIntegrationDb());
    for (const s of [undefined, '', 'short', 'x'.repeat(43)]) {
      await expect(svc.consume(s, NOW)).rejects.toMatchObject({ reason: 'state_invalid', tenantId: null });
    }
  });

  it('the PKCE verifier is stored encrypted and only the state value decrypts it', async () => {
    const db = new FakeOrgIntegrationDb();
    const svc = new OrgMicrosoftOAuthStateService(db);
    const { state, code_verifier } = await svc.create({ tenant_id: TENANT, user_id: ADMIN, kind: 'SITE_GRANT', return_to: 'sign', site_url: 'https://acme.sharepoint.com/sites/legal', pkce: true, nowMs: NOW });
    expect(code_verifier).toMatch(/^[A-Za-z0-9_-]{64}$/);
    const enc = db.states[0]?.['pkce_verifier_enc'] as string;
    expect(enc).not.toContain(code_verifier ?? '-');
    expect(decryptVerifier(state, enc)).toBe(code_verifier);
    expect(() => decryptVerifier(`${state}x`, enc)).toThrow();
    const used = await svc.consume(state, NOW);
    expect(used.code_verifier).toBe(code_verifier);
  });
});

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it, vi } from 'vitest';
import { AramoError } from '@aramo/common';
import { signEsignServiceRequest } from '@aramo/documents-contracts';
import {
  SIGN_PERSONAL_RISK_RESTRICT_PATH,
  SIGN_PERSONAL_RISK_STATE_PATH,
  SIGN_S2S_SIGNATURE_HEADER,
  SIGN_S2S_TIMESTAMP_HEADER,
  buildSignS2sPost,
  signS2sBodyDigest,
  signSignServiceRequest,
} from '@aramo/identity-contracts';

import { OrgPersonalRiskAudit, SignPersonalRiskInternalController, SignS2sRequestGuard } from '../app/personal/personal-risk-internal.controller.js';

// D-7(b) (LOCKED) R-5 (S4b) — sign-service's /internal/sign/personal-risk/* routes: the guard (caller list,
// per-caller key), the signed body, the exact-key checks, Sign's refusals and the audit adapter.

const T = '0190a000-0000-7000-8000-000000000001';
const U = '0190a000-0000-7000-8000-000000000002';
const NOW = new Date('2026-12-15T10:00:00.000Z');

function ctx(req: Record<string, unknown>) {
  return { switchToHttp: () => ({ getRequest: () => req }) } as never;
}

describe('aramo-sign-s2s-v1 — one canonical form', () => {
  it('the personal-risk signer and the documents-contracts signer produce the same signature', () => {
    const url = `http://sign:3003${SIGN_PERSONAL_RISK_STATE_PATH}?caller=platform&tenant_id=${T}`;
    expect(signSignServiceRequest({ method: 'GET', url, secret: 'k', nowSec: 1_800_000_000 })).toEqual(signEsignServiceRequest({ method: 'GET', url, secret: 'k', nowSec: 1_800_000_000 }));
  });
});

describe('SignS2sRequestGuard', () => {
  const guard = new SignS2sRequestGuard();
  const signed = (caller: 'org' | 'platform', key: string) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const r = buildSignS2sPost({ baseUrl: 'http://sign:3003', path: SIGN_PERSONAL_RISK_RESTRICT_PATH, body: { a: 1 }, caller, secret: key, nowSec });
    const u = new URL(r.url);
    return { method: 'POST', originalUrl: `${u.pathname}${u.search}`, headers: { [SIGN_S2S_TIMESTAMP_HEADER]: r.headers[SIGN_S2S_TIMESTAMP_HEADER], [SIGN_S2S_SIGNATURE_HEADER]: r.headers[SIGN_S2S_SIGNATURE_HEADER] } };
  };

  it('admits platform on an operator route with its own key; refuses org (403), a bad key (401), no key (503)', () => {
    vi.stubEnv('SIGN_S2S_KEY_PLATFORM', 'pk');
    vi.stubEnv('SIGN_S2S_KEY_ORG', 'ok');
    expect(guard.canActivate(ctx(signed('platform', 'pk')))).toBe(true);
    expect(() => guard.canActivate(ctx(signed('org', 'ok')))).toThrow(expect.objectContaining({ statusCode: 403 }));
    expect(() => guard.canActivate(ctx(signed('platform', 'ok')))).toThrow(expect.objectContaining({ statusCode: 401 }));
    vi.stubEnv('SIGN_S2S_KEY_PLATFORM', '');
    expect(() => guard.canActivate(ctx(signed('platform', 'pk')))).toThrow(expect.objectContaining({ statusCode: 503 }));
    vi.unstubAllEnvs();
  });
});

describe('SignPersonalRiskInternalController', () => {
  const view = {
    tenant_id: T,
    state: 'restricted' as const,
    step_up_required: false,
    review_pending: false,
    phone_e164: '+14155550100',
    phone_verified_at: null,
    restricted_until: null,
    reason: 'abuse',
    decided_by: U,
    step_up_cleared_by: null,
    created_at: NOW,
    updated_at: NOW,
  };
  const wire = { ...view, phone_e164: undefined };
  const risk = () => ({
    riskStateOf: vi.fn(async () => view),
    restrict: vi.fn(async () => view),
    reinstate: vi.fn(async () => {
      throw new AramoError('VALIDATION_ERROR', 'Cannot reinstate', 400, { requestId: 'personal.risk', details: { reason: 'illegal_risk_transition' } });
    }),
    seed: vi.fn(async () => undefined),
    toWire: vi.fn(() => wire),
  });

  it('restrict: the signed body is checked (digest, exact keys) before PersonalRiskService runs', async () => {
    const r = risk();
    const c = new SignPersonalRiskInternalController(r as never);
    const body = { tenant_id: T, actor_id: U, reason: 'abuse', until: null };
    await expect(c.restrict(body, signS2sBodyDigest(body), 'req')).resolves.toBe(wire);
    expect(r.restrict).toHaveBeenCalledWith(T, 'abuse', null, U);
    await expect(c.restrict(body, signS2sBodyDigest({ ...body, reason: 'other' }), 'req')).rejects.toMatchObject({ statusCode: 401 });
    const extra = { ...body, phone_e164: '+1' };
    await expect(c.restrict(extra, signS2sBodyDigest(extra), 'req')).rejects.toMatchObject({ statusCode: 400, context: { details: { field: 'phone_e164' } } });
  });

  it('a PersonalRiskService refusal keeps its code and details', async () => {
    const c = new SignPersonalRiskInternalController(risk() as never);
    const body = { tenant_id: T, actor_id: U, reason: null };
    await expect(c.reinstate(body, signS2sBodyDigest(body), 'req-9')).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400, context: { requestId: 'req-9', details: { reason: 'illegal_risk_transition' } } });
  });

  it('state: 404 no_personal_risk_state when Sign holds none; seed converts the ISO instants', async () => {
    const r = risk();
    r.riskStateOf.mockResolvedValueOnce(null as never);
    const c = new SignPersonalRiskInternalController(r as never);
    await expect(c.state(T, 'req')).rejects.toMatchObject({ statusCode: 404, context: { details: { reason: 'no_personal_risk_state' } } });
    const seed = { tenant_id: T, state: 'clear', step_up_required: false, phone_e164: null, phone_verified_at: null, reason: null, now: NOW.toISOString() };
    await expect(c.seed(seed, signS2sBodyDigest(seed), 'req')).resolves.toEqual({ tenant_id: T });
    expect(r.seed).toHaveBeenCalledWith(expect.objectContaining({ tenant_id: T, now: NOW, phone_verified_at: null }));
  });
});

describe('OrgPersonalRiskAudit', () => {
  it('records the event through org-service as caller sign (system when no actor)', async () => {
    const org = { write: vi.fn(async () => undefined) };
    await new OrgPersonalRiskAudit(org).record({ event_type: 'identity.personal.risk.closed', tenant_id: T, subject_id: T, actor_id: null, payload: { to: 'closed' } });
    expect(org.write).toHaveBeenCalledWith(
      { tenant_id: T, actor_type: 'system', actor_id: null, event_type: 'identity.personal.risk.closed', subject_id: T, event_payload: { to: 'closed' } },
      'personal.risk',
    );
  });
});

describe('R-5 — the move migration and the grants (read as text; the Postgres proof is the gated roles specs)', () => {
  const ROOT = resolve(__dirname, '../../../..');
  const MIGRATION = readFileSync(resolve(ROOT, 'libs/sign/prisma/migrations/20261215120000_d7b_tenant_risk_state_to_sign/migration.sql'), 'utf8');
  const ROLES_SQL = readFileSync(resolve(ROOT, 'deploy/db-roles/aramo-domain-roles.sql'), 'utf8');

  it('copies, verifies count and checksum, refuses on a mismatch, then drops the identity source', () => {
    const copy = MIGRATION.indexOf('INSERT INTO "sign"."TenantRiskState"');
    const refuse = MIGRATION.lastIndexOf('RAISE EXCEPTION');
    const drop = MIGRATION.indexOf('DROP TABLE "identity"."TenantRiskState"');
    expect(copy).toBeGreaterThan(0);
    expect(MIGRATION).toMatch(/count\(\*\)/);
    expect(MIGRATION).toMatch(/md5\(/);
    expect(refuse).toBeGreaterThan(copy);
    expect(drop).toBeGreaterThan(refuse);
  });

  it('the roles script leaves sign."TenantRiskState" to aramo_sign_rw only and proves the identity copy is gone', () => {
    const block = ROLES_SQL.slice(ROLES_SQL.indexOf('DO $sign_risk_state$'), ROLES_SQL.indexOf('$sign_risk_state$;'));
    expect(block).toContain('REVOKE ALL ON TABLE sign."TenantRiskState" FROM PUBLIC');
    expect(block).toContain("'aramo_platform_rw'");
    expect(block).toContain("'aramo_org_rw'");
    expect(block).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE sign."TenantRiskState" TO aramo_sign_rw');
    const verify = ROLES_SQL.slice(ROLES_SQL.indexOf('DO $verify$'));
    expect(verify).toContain('reaches sign."TenantRiskState"');
    expect(verify).toContain('identity."TenantRiskState" still exists');
  });
});

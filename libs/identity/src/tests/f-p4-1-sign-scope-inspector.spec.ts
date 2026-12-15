import { describe, expect, it, vi } from 'vitest';
import type { IdentityRetirementPort } from '@aramo/identity-contracts';

import { IdentityDependencyInspector } from '../lib/privacy/identity-dependency-inspector.service.js';

// Retention and Purge directive (ebd41d99) W9 / finding F-P4-1 — the Sign deletion path
// never reads an ATS schema. Under the aramo_sign database role even to_regclass on
// documents."DocumentArtifact" raises "permission denied for schema documents", so the
// Sign scope must issue no query naming the documents schema at all. Documents Amendment A3-5:
// no scope reads an ATS or documents schema any more — the default ('platform') scope asks the ATS
// privacy read API through the reader its caller passes, and the Sign scope never asks it.

const USER = 'u-1';
const TENANT = 't-1';

function build(opts: { tenantHold: boolean; docHolds: number }) {
  const sqls: string[] = [];
  const queryRaw = vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join('?');
    sqls.push(`${sql} ${values.map(String).join(' ')}`);
    if (sql.includes('to_regclass')) return [{ present: true }];
    return [{ n: 0n }];
  });
  const prisma = {
    user: { findUnique: vi.fn(async () => ({ email: 'pat@gmail.com', tenant_id: TENANT })) },
    tenant: { findUnique: vi.fn(async () => ({ legal_hold: opts.tenantHold })) },
    userTenantMembership: { count: vi.fn(async () => 0) },
    userTenantMembershipRole: { findMany: vi.fn(async () => []) },
    $queryRaw: queryRaw,
  };
  const entitlements = { getCapabilities: vi.fn(async () => new Set(['core', 'sign'])) };
  const pool: IdentityRetirementPort = {
    lookup: vi.fn(async () => ({ status: 'ok' as const, subject_found: true, linked_providers: 0, other_users_same_email: 0 })),
    retire: vi.fn(),
  };
  const ats = { countOnLegalHold: vi.fn(async () => opts.docHolds) };
  // D-7(b) S4b part 2 — (c) comes from auth-service's facts route (PRIVACY_SIGN_IN_LINKS).
  const links = { removeForUser: vi.fn(), facts: vi.fn(async (q: { user_id: string }) => ({ user_id: q.user_id, cognito_sub: null, links: 0, shared_identity_users: 0 })) };
  return { inspector: new IdentityDependencyInspector(prisma as never, entitlements as never, pool, links), sqls, ats };
}

describe('F-P4-1 — IdentityDependencyInspector Sign scope', () => {
  it('sign scope issues no query against the documents schema and never asks the ATS', async () => {
    const { inspector, sqls, ats } = build({ tenantHold: false, docHolds: 3 });
    const r = await inspector.inspect(USER, TENANT, { scope: 'sign', ats_document_legal_holds: ats });
    expect(sqls.length).toBeGreaterThan(0);
    expect(sqls.filter((s) => s.includes('documents'))).toEqual([]);
    expect(ats.countOnLegalHold).not.toHaveBeenCalled();
    expect(r.f_legal_hold).toEqual({ tenant: false, document_artifacts: 0 });
    expect(r.legal_hold).toBe(false);
  });

  it('sign scope still honors the identity Tenant legal hold', async () => {
    const { inspector, sqls } = build({ tenantHold: true, docHolds: 0 });
    const r = await inspector.inspect(USER, TENANT, { scope: 'sign' });
    expect(sqls.filter((s) => s.includes('documents'))).toEqual([]);
    expect(r).toMatchObject({ legal_hold: true, retire_identity: false, f_legal_hold: { tenant: true, document_artifacts: 0 } });
  });

  it('default scope: the ATS legal-hold count comes from the ATS privacy read API, with no documents SQL (A3-5)', async () => {
    const { inspector, sqls, ats } = build({ tenantHold: false, docHolds: 2 });
    const r = await inspector.inspect(USER, TENANT, { ats_document_legal_holds: ats });
    expect(ats.countOnLegalHold).toHaveBeenCalledWith(TENANT);
    expect(sqls.filter((s) => s.includes('documents'))).toEqual([]);
    expect(r).toMatchObject({ legal_hold: true, f_legal_hold: { tenant: false, document_artifacts: 2 } });
  });

  it("explicit 'platform' scope behaves as the default; without the ATS reader it fails closed", async () => {
    const { inspector, sqls, ats } = build({ tenantHold: false, docHolds: 1 });
    const r = await inspector.inspect(USER, TENANT, { scope: 'platform', ats_document_legal_holds: ats });
    expect(sqls.filter((s) => s.includes('documents'))).toEqual([]);
    expect(r.f_legal_hold.document_artifacts).toBe(1);
    await expect(inspector.inspect(USER, TENANT, { scope: 'platform' })).rejects.toThrow(/identity_dependency_ats_legal_hold_reader_missing/);
  });
});

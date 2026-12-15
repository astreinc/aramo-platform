import { describe, expect, it } from 'vitest';

import { ERASURE_HOLDER_GUARDS, TENANT_LEGAL_HOLD_HOLDER, TalentErasureService, type PgExec } from '../talent-identity/talent-erasure.service.js';

import { fakeSignErasure } from './helpers/fake-sign-erasure.js';
import { fakeTenantLegalHolds } from './helpers/fake-tenant-legal-holds.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED + PO ruling 2026-12-15 — the talent-erasure
// preflight reads the TENANT legal hold from org-service (GET /internal/org/tenants/legal-holds, caller ats),
// never from the identity schema, and fails closed when org-service cannot answer.

const TENANT = '01900000-0000-7000-8000-00000000d7b1';
const OTHER = '01900000-0000-7000-8000-00000000d7b2';
const SCOPE = { record_ids: ['01900000-0000-7000-8000-00000000d7b3'], sourced_talent_ids: [], s3_keys: [] };

// Every holder count answers 0: only the legal-hold read and Sign decide the outcome.
const sql: string[] = [];
const pg: PgExec = {
  async query<T>(text: string) {
    sql.push(text);
    return { rows: [] as T[], rowCount: 0 };
  },
};

describe('D-7(b) — the erasure tenant legal hold comes from org-service', () => {
  it('a held tenant blocks with LEGAL_HOLD (TM-L12)', async () => {
    const holds = fakeTenantLegalHolds([TENANT]);
    const blockers = await new TalentErasureService(fakeSignErasure(), holds).preflight(pg, TENANT, SCOPE);
    expect(blockers).toEqual([{ holder: TENANT_LEGAL_HOLD_HOLDER, classification: 'LEGAL_HOLD', count: 1, reason: 'the tenant is under legal hold', authority: 'TM-L12' }]);
    expect(holds.reads).toBe(1);
  });

  it('a tenant that is not held raises no blocker (another tenant held)', async () => {
    const blockers = await new TalentErasureService(fakeSignErasure(), fakeTenantLegalHolds([OTHER])).preflight(pg, TENANT, SCOPE);
    expect(blockers).toEqual([]);
  });

  it('org-service unreachable blocks PENDING_EXTERNAL (fail closed, never erase-by-default)', async () => {
    const holds = fakeTenantLegalHolds();
    holds.fail = 'organization service unavailable';
    const blockers = await new TalentErasureService(fakeSignErasure(), holds).preflight(pg, TENANT, SCOPE);
    expect(blockers.map((b) => [b.classification, b.authority])).toEqual([['PENDING_EXTERNAL', 'none (transient)']]);
    expect(blockers[0]?.reason).toContain('organization service unavailable');
  });

  it('no erasure guard, and no query the preflight runs, reads the identity schema', async () => {
    expect(ERASURE_HOLDER_GUARDS.filter((g) => /\bidentity\./.test(g.sql)).map((g) => g.holder)).toEqual([]);
    sql.length = 0;
    await new TalentErasureService(fakeSignErasure(), fakeTenantLegalHolds()).preflight(pg, TENANT, SCOPE);
    expect(sql.length).toBeGreaterThan(0);
    expect(sql.filter((q) => /\bidentity\./.test(q))).toEqual([]);
  });
});

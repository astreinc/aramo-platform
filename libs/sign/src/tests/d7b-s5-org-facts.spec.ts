import { describe, expect, it, vi } from 'vitest';

import { RecipientInboxRepository } from '../lib/recipient-inbox.repository.js';
import { SignPurgeRepository } from '../lib/retention/sign-purge.repository.js';
import { CONVENIENCE_PURGE_GRACE_MS, SignRetentionRepository, convenienceReasonOf } from '../lib/retention/sign-retention.repository.js';
import { SignTalentErasureRepository } from '../lib/privacy/sign-talent-erasure.repository.js';
import type { SignConvenienceLifecycle, SignOrgFactsPort, SignTenantUser } from '../lib/ports/sign-org-facts.port.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 / S5 — libs/sign reads no identity table: the
// legal hold, the E-1 retention triggers, the creators' emails and the verified-email proof come through its
// ports, with the same answers the inline identity SQL gave.

const T1 = '01900000-0000-7000-8000-0000000000a1';
const T2 = '01900000-0000-7000-8000-0000000000a2';
const HELD = '01900000-0000-7000-8000-0000000000a9';
const U1 = '01900000-0000-7000-8000-0000000000b1';
const U2 = '01900000-0000-7000-8000-0000000000b2';
const U3 = '01900000-0000-7000-8000-0000000000b3';
const NOW = new Date('2026-12-15T12:00:00.000Z');

function orgFacts(over: Partial<Record<keyof SignOrgFactsPort, unknown>> = {}) {
  return {
    tenantUnderLegalHold: vi.fn(async (t: string) => t === HELD),
    tenantsUnderLegalHold: vi.fn(async () => [HELD]),
    activeUserEmail: vi.fn(async () => null),
    userEmails: vi.fn(async () => [] as Array<{ user_id: string; email: string }>),
    convenienceLifecycle: vi.fn(async (_as_of: Date, pairs: readonly SignTenantUser[]): Promise<SignConvenienceLifecycle[]> =>
      pairs.map((p) => ({ ...p, organization_closed: false, user_removed: false, user_deactivated: false })),
    ),
    ...over,
  };
}

type RawQuery = (sql: string, ...params: unknown[]) => Promise<unknown[]>;
const allSql = (calls: unknown[][]): string => calls.map((c) => String(c[0])).join('\n');

describe('no identity SQL in the rewired repositories', () => {
  it('the trigger reason keeps the priority order: closed organization, removed membership, deactivated account', () => {
    expect(convenienceReasonOf({ organization_closed: true, user_removed: true, user_deactivated: true })).toBe('organization_closed');
    expect(convenienceReasonOf({ organization_closed: false, user_removed: true, user_deactivated: true })).toBe('user_removed');
    expect(convenienceReasonOf({ organization_closed: false, user_removed: false, user_deactivated: true })).toBe('user_deactivated');
    expect(convenienceReasonOf({ organization_closed: false, user_removed: false, user_deactivated: false })).toBeNull();
  });
});

describe('E-1 selection — SignRetentionRepository.dueConvenienceTargets', () => {
  it('requests first (held tenants excluded), then triggered owners in (tenant, user) order with their highest-priority reason, evaluated at the grace cutoff', async () => {
    const query = vi.fn<RawQuery>(async (sql: string) => {
      if (sql.includes('SignConvenienceDeletionRequest')) return [{ id: 'req-1', tenant_id: T1, user_id: U3 }];
      return [
        { tenant_id: T1, user_id: U1 },
        { tenant_id: T1, user_id: U2 },
        { tenant_id: T2, user_id: U1 },
      ];
    });
    const org = orgFacts({
      convenienceLifecycle: vi.fn(async (_a: Date, pairs: readonly SignTenantUser[]) =>
        pairs.map((p) => ({ ...p, organization_closed: p.tenant_id === T2, user_removed: p.user_id === U2, user_deactivated: p.user_id === U2 })),
      ),
    });
    const repo = new SignRetentionRepository({ $queryRawUnsafe: query } as never, org as never);
    const out = await repo.dueConvenienceTargets(NOW, 10);
    expect(out).toEqual([
      { tenant_id: T1, user_id: U3, reason: 'verified_request', request_id: 'req-1' },
      { tenant_id: T1, user_id: U2, reason: 'user_removed', request_id: null },
      { tenant_id: T2, user_id: U1, reason: 'organization_closed', request_id: null },
    ]);
    // The held set is a parameter of both statements; the owners page is keyset-ordered on text (tenant, user).
    expect(query.mock.calls[0]?.slice(1)).toEqual([10, [HELD]]);
    expect(query.mock.calls[1]?.[1]).toEqual([HELD]);
    expect(String(query.mock.calls[1]?.[0])).toContain('ORDER BY 1, 2');
    expect(org.convenienceLifecycle).toHaveBeenCalledWith(new Date(NOW.getTime() - CONVENIENCE_PURGE_GRACE_MS), expect.any(Array));
    expect(allSql(query.mock.calls)).not.toMatch(/identity\./);
  });

  it('stops at the limit', async () => {
    const query = vi.fn<RawQuery>(async (sql: string) => (sql.includes('SignConvenienceDeletionRequest') ? [] : [{ tenant_id: T1, user_id: U1 }, { tenant_id: T1, user_id: U2 }]));
    const org = orgFacts({ convenienceLifecycle: vi.fn(async (_a: Date, pairs: readonly SignTenantUser[]) => pairs.map((p) => ({ ...p, organization_closed: true, user_removed: false, user_deactivated: false }))) });
    const repo = new SignRetentionRepository({ $queryRawUnsafe: query } as never, org as never);
    expect(await repo.dueConvenienceTargets(NOW, 1)).toEqual([{ tenant_id: T1, user_id: U1, reason: 'organization_closed', request_id: null }]);
  });

  it('a failed org read fails closed (nothing selected, the error raised)', async () => {
    const org = orgFacts({ tenantsUnderLegalHold: vi.fn(async () => Promise.reject(new Error('ORG_SERVICE_UNAVAILABLE'))) });
    const repo = new SignRetentionRepository({ $queryRawUnsafe: vi.fn(async () => []) } as never, org as never);
    await expect(repo.dueConvenienceTargets(NOW, 10)).rejects.toThrow('ORG_SERVICE_UNAVAILABLE');
  });
});

describe('E-1 purge — the hold and the trigger re-read under the (tenant, user) lock', () => {
  function txWith(owns: boolean) {
    const sql: string[] = [];
    const tx = {
      $executeRawUnsafe: vi.fn(async (q: string) => { sql.push(q); return 1; }),
      $queryRawUnsafe: vi.fn(async (q: string) => { sql.push(q); return owns ? [{ one: 1 }] : []; }),
    };
    return { prisma: { $transaction: async (fn: (t: unknown) => unknown) => fn(tx) }, sql };
  }

  it('held ⇒ held, nothing else read', async () => {
    const { prisma, sql } = txWith(true);
    const org = orgFacts();
    const out = await new SignRetentionRepository(prisma as never, org as never).purgeConvenienceData({ tenant_id: HELD, user_id: U1, reason: 'user_removed', request_id: null }, NOW);
    expect(out).toEqual({ status: 'held' });
    expect(sql).toHaveLength(1);
    expect(org.convenienceLifecycle).not.toHaveBeenCalled();
  });

  it('no longer an owner, or no longer triggered ⇒ skipped', async () => {
    const a = txWith(false);
    const orgA = orgFacts();
    expect(await new SignRetentionRepository(a.prisma as never, orgA as never).purgeConvenienceData({ tenant_id: T1, user_id: U1, reason: 'user_removed', request_id: null }, NOW)).toEqual({ status: 'skipped' });
    expect(orgA.convenienceLifecycle).not.toHaveBeenCalled();
    const b = txWith(true);
    const orgB = orgFacts();
    expect(await new SignRetentionRepository(b.prisma as never, orgB as never).purgeConvenienceData({ tenant_id: T1, user_id: U1, reason: 'user_removed', request_id: null }, NOW)).toEqual({ status: 'skipped' });
    expect(orgB.convenienceLifecycle).toHaveBeenCalledWith(new Date(NOW.getTime() - CONVENIENCE_PURGE_GRACE_MS), [{ tenant_id: T1, user_id: U1 }]);
    expect([...a.sql, ...b.sql].join('\n')).not.toMatch(/identity\./);
  });
});

describe('E-2 / E-4 sweeps — the held set is the statement parameter $3 (E-3 takes none)', () => {
  it('each hold-filtered sweep passes the org-service hold set; the idempotency sweep does not', async () => {
    const query = vi.fn(async () => []);
    const org = orgFacts();
    const repo = new SignRetentionRepository({ $queryRawUnsafe: query } as never, org as never);
    await repo.sweepRevokedPushDevices(NOW, 5);
    await repo.sweepNotificationOutbox(NOW, 5);
    await repo.sweepFinishedPushJobs(NOW, 5);
    await repo.sweepIdempotencyKeys(NOW, 5);
    expect(query.mock.calls.map((c) => (c as unknown[]).length)).toEqual([4, 4, 4, 3]);
    for (const c of query.mock.calls.slice(0, 3)) expect((c as unknown[])[3]).toEqual([HELD]);
    expect(allSql(query.mock.calls)).toContain('= ANY($3::uuid[])');
    expect(allSql(query.mock.calls)).not.toMatch(/identity\./);
  });
});

describe('purge — SignPurgeRepository', () => {
  const purge = (prisma: unknown, org: unknown) => new SignPurgeRepository(prisma as never, {} as never, {} as never, org as never);

  it('selections pass the hold set as a parameter', async () => {
    const query = vi.fn(async () => []);
    const repo = purge({ $queryRawUnsafe: query }, orgFacts());
    await repo.retentionDue(NOW, 7);
    await repo.allPartiesDeletedDue(7);
    await repo.dueForExecution(NOW, 7);
    expect(query.mock.calls.map((c) => (c as unknown[]).slice(1))).toEqual([[NOW, 7, [HELD]], [7, [HELD]], [NOW, 7, [HELD]]]);
    expect(allSql(query.mock.calls)).not.toMatch(/identity\./);
  });

  it('tenantHeld is the org-service hold (unknown tenant ⇒ not held)', async () => {
    const repo = purge({}, orgFacts());
    expect(await repo.tenantHeld(HELD)).toBe(true);
    expect(await repo.tenantHeld(T1)).toBe(false);
  });

  it('R-9 targeted: the creators of the tenant\'s terminal envelopes whose account email matches (case-insensitive) are the "sent from" set', async () => {
    const query = vi.fn<RawQuery>(async (sql: string) => (sql.includes('DISTINCT e.created_by') ? [{ created_by: U1 }, { created_by: U2 }] : [{ id: 'env-1' }]));
    const org = orgFacts({ userEmails: vi.fn(async () => [{ user_id: U1, email: 'Owner@Astre.test' }, { user_id: U2, email: 'other@astre.test' }]) });
    const out = await purge({ $queryRawUnsafe: query }, org).targetedEnvelopeIds(T1, 'owner@astre.TEST');
    expect(out).toEqual(['env-1']);
    expect(org.userEmails).toHaveBeenCalledWith({ tenant_id: T1, user_ids: [U1, U2] });
    expect(query.mock.calls[1]?.slice(1)).toEqual([T1, 'owner@astre.TEST', [U1]]);
    expect(allSql(query.mock.calls)).not.toMatch(/FROM identity\./);
  });

  it('R-9 targeted: a tenant without terminal envelopes reads no user', async () => {
    const query = vi.fn<RawQuery>(async (sql: string) => (sql.includes('DISTINCT e.created_by') ? [] : []));
    const org = orgFacts();
    await purge({ $queryRawUnsafe: query }, org).targetedEnvelopeIds(T1, 'a@b.test');
    expect(org.userEmails).not.toHaveBeenCalled();
    expect(query.mock.calls[1]?.[3]).toEqual([]);
  });
});

describe('talent erasure — the legal-hold holder', () => {
  it('a held tenant blocks with the same holder entry as before', async () => {
    const prisma = { $queryRawUnsafe: vi.fn(async () => [{ n: 0 }]) };
    const out = await new SignTalentErasureRepository(prisma as never, orgFacts() as never).preflight({ tenant_id: HELD, record_ids: [], document_refs: [], envelope_refs: [] });
    expect(out.holders).toEqual([{ holder: 'identity."Tenant".legal_hold', classification: 'LEGAL_HOLD', count: 1, reason: 'the tenant is under legal hold' }]);
    const free = await new SignTalentErasureRepository(prisma as never, orgFacts() as never).preflight({ tenant_id: T1, record_ids: [], document_refs: [], envelope_refs: [] });
    expect(free.holders).toEqual([]);
    expect(allSql(prisma.$queryRawUnsafe.mock.calls as unknown[][])).not.toMatch(/identity\./);
  });
});

describe('inbox — the verified-email proof comes from the port', () => {
  it('verifiedEmailProof delegates to SignVerifiedEmailPort', async () => {
    const proof = { email: 'pat@example.test', proven_at: new Date('2026-01-01T00:00:00.000Z') };
    const verified = { verifiedEmailProof: vi.fn(async () => proof), verifiedUserByEmail: vi.fn() };
    const repo = new RecipientInboxRepository({} as never, {} as never, verified as never);
    // S4b part 2 — the account's tenant rides along (org-service's users/{id} read is tenant-keyed).
    expect(await repo.verifiedEmailProof(U1, T1)).toBe(proof);
    expect(verified.verifiedEmailProof).toHaveBeenCalledWith(U1, T1);
  });
});

import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE } from '@aramo/common';
import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  RequisitionLifecycleEventStore,
  RequisitionPrismaService,
  RequisitionRepository,
  RequisitionTransitionPolicyService,
} from '@aramo/requisition';
import { PolicyStore, PrismaService as PolicyStorePrismaService } from '@aramo/policy-store';
import { deriveCapacity } from '@aramo/placement';

import { SEE_ALL_VISIBILITY } from './support/see-all-visibility.js';
import { publishLifecyclePackage } from './publish-lifecycle-package.js';
import { TEST_HOLD } from './helpers/hold-fixture.js';

// Track 1 T1-c — the lifecycle-event WIRING against real Postgres. PR-0c shipped
// the append-only store with no producer; this asserts every path that changes
// requisition.status now emits exactly one lifecycle event, atomically, and that
// the paths that do NOT change status (or delete) emit nothing. Lives in apps/ats-service
// (an integration ROOT that re-exports @aramo/requisition). Skipped unless
// ARAMO_RUN_INTEGRATION=1.
//
// The repository is constructed with a stub SetPriorityPolicyService ({} as
// never): the SET_PRIORITY gate short-circuits to null whenever is_hot !== true,
// and no test sets is_hot, so the stub is never invoked (mirrors
// job-distribution-sync.integration.spec.ts). Only the requisition schema is
// needed — the lifecycle write is same-schema, same-client.

const ROOT = resolve(__dirname, '../../../..');
const TENANT_A = '01900000-0000-7000-8000-0000000000e1';
// entered_by_id / recruiter_id / owner_id are @db.Uuid on Requisition, so the
// actor ids must be UUIDs (the lifecycle event's actor_id column is TEXT and
// stores them verbatim).
const ACTOR_1 = '01900000-0000-7000-8000-000000000a01';
const ACTOR_2 = '01900000-0000-7000-8000-000000000a02';
const COMPANY = '01900000-0000-7000-8000-0000000000f1';

function migrationsFor(lib: string): string[] {
  const dir = resolve(ROOT, `libs/${lib}/prisma/migrations`);
  return readdirSync(dir)
    .filter((n) => /^\d/.test(n))
    .sort()
    .map((n) => resolve(dir, n, 'migration.sql'));
}
// T1-e — status changes are now GOVERNED: update() routes through the
// transition policy, which resolves the published requisition-lifecycle package
// (policy_store schema) and records a §D17a decision the lifecycle event
// references. So the wiring test now needs the policy-store schema + a published
// package, not just the requisition schema.
const MIGRATIONS = [...migrationsFor('requisition'), ...migrationsFor('policy-store')];

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')(
  'RequisitionRepository — lifecycle-event wiring (T1-c) — real Postgres 17',
  () => {
    let container: StartedPostgreSqlContainer;
    let db: Client;
    let prisma: RequisitionPrismaService;
    let storePrisma: PolicyStorePrismaService;
    let repo: RequisitionRepository;
    let store: RequisitionLifecycleEventStore;

    beforeAll(async () => {
      container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
      const url = container.getConnectionUri();
      db = new Client({ connectionString: url });
      await db.connect();
      for (const p of MIGRATIONS) await db.query(readFileSync(p, 'utf8'));
      // T1-e — publish the requisition-lifecycle package so the transition gate
      // resolves ALLOW instead of failing closed (NO_POLICY_PUBLISHED → DENY).
      await publishLifecyclePackage(url, TENANT_A);
      prisma = new RequisitionPrismaService(url);
      await prisma.$connect();
      storePrisma = new PolicyStorePrismaService(url);
      await storePrisma.$connect();
      // Stub SetPriorityPolicyService — never called (no test sets is_hot). The
      // transition policy is REAL (T1-e): every status-changing update routes
      // through it, and the §D17a decision it records is what the lifecycle
      // event's policy_decision_id references.
      const transitionPolicy = new RequisitionTransitionPolicyService(
        new PolicyStore(storePrisma),
      );
      // Track 4 / T4-B2 — 4th ctor arg (capacity projection). No ContractAssignment
      // rows are seeded here, so consuming_count is 0 and openings_available equals
      // the requisition's total openings. A local stub avoids needing the placement
      // schema in this container.
      const capacityStub = {
        projectCapacity: async (_t: string, _r: string, openings: number) =>
          deriveCapacity({ openings, consuming_count: 0 }),
        countActiveByRequisitionIds: async () => new Map<string, number>(),
      } as never;
      repo = new RequisitionRepository(prisma, {} as never, transitionPolicy, capacityStub, { deriveByRequisitionIds: async () => new Map() } as never);
      store = new RequisitionLifecycleEventStore(prisma);
    }, 120_000);

    afterAll(async () => {
      await prisma?.onModuleDestroy();
      await storePrisma?.onModuleDestroy();
      await db?.end();
      await container?.stop();
    }, 60_000);

    // L1-A — these lifecycle-wiring proofs need requisitions established in
    // arbitrary OPERATIONAL statuses (lead/on_hold/closed/…) to drive the
    // governed transition machinery. Under create-governance only the
    // INTEGRATION path (createForImport / create() with creation_mode
    // INTEGRATION + requisition:import:write) may establish those states; a
    // MANUAL create is capped at { draft }. So the helper establishes via
    // INTEGRATION mode (default open preserved). The MANUAL-default behaviour
    // (→ draft) is asserted on its own below.
    const IMPORT_WRITE = 'requisition:import:write';
    const ESTABLISH = 'requisition:create:establish';

    async function createReq(
      status?: 'open' | 'on_hold' | 'submittals_closed' | 'closed' | 'canceled' | 'lead',
      requestId: string = uuidv7(),
    ) {
      return repo.create({
        tenant_id: TENANT_A,
        entered_by_id: ACTOR_1,
        input: {
          title: 'Senior Engineer',
          company_id: COMPANY,
          ...(status === undefined ? {} : { status }),
        } as never,
        scopes: [IMPORT_WRITE],
        creation_mode: 'INTEGRATION',
        requestId,
      });
    }

    // L1-A proof 1 — a MANUAL create with no status now establishes DRAFT (the
    // repository formerly defaulted `input.status ?? 'open'`). Non-vacuous: the
    // prior default was 'open'; the new one is exactly 'draft'.
    it('L1-A P1: MANUAL create (no status) establishes draft, NOT the former open default', async () => {
      const requestId = uuidv7();
      const view = await repo.create({
        tenant_id: TENANT_A,
        entered_by_id: ACTOR_1,
        input: { title: 'Manual Draft', company_id: COMPANY } as never,
        scopes: [], // ordinary manual — no establish
        creation_mode: 'MANUAL',
        requestId,
      });
      expect(view.status).toBe('draft');
      expect(view.status).not.toBe('open');
      const events = await store.listByRequisition(TENANT_A, view.id);
      expect(events).toHaveLength(1);
      expect(events[0]?.previous_status).toBeNull(); // R1
      expect(events[0]?.next_status).toBe('draft'); // was 'open' before L1-A
      expect(events[0]?.origin).toBe('ui');
      expect(events[0]?.actor_id).toBe(ACTOR_1);
      // L1-A proof 9 — a manual draft is REQUISITION_CREATED.
      expect(events[0]?.reason_code).toBe('REQUISITION_CREATED');
      expect(events[0]?.policy_decision_id).toBeNull(); // T1-e supplies one
      expect(events[0]?.correlation_id).toBe(requestId);
    });

    // L1-A proof 9 (SYSTEM establishment) — a SYSTEM non-draft establishment is
    // REQUISITION_ESTABLISHED (distinct from the manual-draft REQUISITION_CREATED).
    it('L1-A P9: SYSTEM establishment of open is REQUISITION_ESTABLISHED; MANUAL draft is REQUISITION_CREATED', async () => {
      const sys = await repo.create({
        tenant_id: TENANT_A,
        entered_by_id: ACTOR_1,
        input: { title: 'System Established', company_id: COMPANY, status: 'open' } as never,
        scopes: [ESTABLISH],
        creation_mode: 'SYSTEM',
        requestId: uuidv7(),
      });
      expect(sys.status).toBe('open');
      const sysEvents = await store.listByRequisition(TENANT_A, sys.id);
      expect(sysEvents[0]?.reason_code).toBe('REQUISITION_ESTABLISHED');
    });

    // L1-A proof 2 / 6b — a MANUAL create requesting a non-draft state WITHOUT
    // requisition:create:establish is refused 403 at the repository floor,
    // BEFORE any row is written.
    it('L1-A P2/P6b: MANUAL create requesting open without create:establish → 403 (no row)', async () => {
      await expect(
        repo.create({
          tenant_id: TENANT_A,
          entered_by_id: ACTOR_1,
          input: { title: 'Forbidden Open', company_id: COMPANY, status: 'open' } as never,
          scopes: ['requisition:create', 'requisition:edit'],
          creation_mode: 'MANUAL',
          requestId: uuidv7(),
        }),
      ).rejects.toMatchObject({
        code: 'REQUISITION_INITIAL_STATE_FORBIDDEN',
        statusCode: 403,
      });
    });

    // L1-A proof 6a — the INTEGRATION (createForImport) floor re-asserts
    // requisition:import:write; absent it, the import is refused 403.
    it('L1-A P6a: createForImport WITHOUT requisition:import:write → 403', async () => {
      await expect(
        repo.createForImport({
          tenant_id: TENANT_A,
          entered_by_id: ACTOR_1,
          import_batch_id: uuidv7(),
          input: { title: 'No Authority', company_id: COMPANY, status: 'open' } as never,
          scopes: [], // no import:write
          requestId: uuidv7(),
        }),
      ).rejects.toMatchObject({
        code: 'REQUISITION_INITIAL_STATE_FORBIDDEN',
        statusCode: 403,
      });
    });

    it('create → ONE event, previous_status NULL, next_status the created status (R1)', async () => {
      const requestId = uuidv7();
      const view = await createReq(undefined, requestId);

      const events = await store.listByRequisition(TENANT_A, view.id);
      expect(events).toHaveLength(1);
      expect(events[0]?.previous_status).toBeNull(); // R1
      expect(events[0]?.next_status).toBe('open'); // INTEGRATION default preserved
      expect(events[0]?.actor_id).toBe(ACTOR_1);
      expect(events[0]?.policy_decision_id).toBeNull(); // T1-e supplies one
      expect(events[0]?.correlation_id).toBe(requestId);
    });

    it('create with an explicit status → next_status is that status, previous_status NULL', async () => {
      const view = await createReq('lead');
      const events = await store.listByRequisition(TENANT_A, view.id);
      expect(events).toHaveLength(1);
      expect(events[0]?.previous_status).toBeNull();
      expect(events[0]?.next_status).toBe('lead');
    });

    it('update changing status → ONE event with the correct previous and next', async () => {
      const created = await createReq(); // event 1: null → active
      const requestId = uuidv7();
      await repo.update({
        visibility: SEE_ALL_VISIBILITY,
        tenant_id: TENANT_A,
        id: created.id,
        input: { status: 'on_hold', version: 0, hold: TEST_HOLD } as never,
        scopes: ['requisition:edit'],
        actor_id: ACTOR_2,
        requestId,
      });

      const events = await store.listByRequisition(TENANT_A, created.id);
      expect(events).toHaveLength(2);
      const upd = events[1];
      expect(upd?.previous_status).toBe('open');
      expect(upd?.next_status).toBe('on_hold');
      expect(upd?.actor_id).toBe(ACTOR_2);
      expect(upd?.correlation_id).toBe(requestId);
      // T1-e (§2.2) — a GOVERNED transition (open → on_hold = PUT_ON_HOLD)
      // carries the id of the §D17a decision the policy engine recorded.
      expect(upd?.policy_decision_id).not.toBeNull();
    });

    it('update NOT touching status → ZERO events (R2)', async () => {
      const created = await createReq();
      const before = (await store.listByRequisition(TENANT_A, created.id)).length;
      await repo.update({
        visibility: SEE_ALL_VISIBILITY,
        tenant_id: TENANT_A,
        id: created.id,
        input: { title: 'Renamed role' } as never,
        scopes: ['requisition:edit'],
        actor_id: ACTOR_2,
        requestId: uuidv7(),
      });
      const after = (await store.listByRequisition(TENANT_A, created.id)).length;
      expect(after).toBe(before); // no new event
    });

    it('update setting status to its CURRENT value → ZERO events (R2)', async () => {
      const created = await createReq(); // status active
      const before = (await store.listByRequisition(TENANT_A, created.id)).length;
      await repo.update({
        visibility: SEE_ALL_VISIBILITY,
        tenant_id: TENANT_A,
        id: created.id,
        input: { status: 'open' } as never, // same value
        scopes: ['requisition:edit'],
        actor_id: ACTOR_2,
        requestId: uuidv7(),
      });
      const after = (await store.listByRequisition(TENANT_A, created.id)).length;
      expect(after).toBe(before); // no new event
    });

    it('createForImport → ONE event, origin=integration (R4), previous_status NULL [L1-A P4: import:write establishes open]', async () => {
      const view = await repo.createForImport({
        tenant_id: TENANT_A,
        entered_by_id: ACTOR_1,
        import_batch_id: uuidv7(),
        input: { title: 'Imported role', company_id: COMPANY, status: 'open' } as never,
        scopes: [IMPORT_WRITE], // L1-A — INTEGRATION authority = existing import:write
        requestId: uuidv7(),
      });
      const events = await store.listByRequisition(TENANT_A, view.id);
      expect(events).toHaveLength(1);
      expect(events[0]?.origin).toBe('integration'); // R4
      expect(events[0]?.previous_status).toBeNull(); // still a create
      expect(events[0]?.next_status).toBe('open'); // L1-A P4 — preserved
      // L1-A P9 — an integration establishment is REQUISITION_IMPORTED.
      expect(events[0]?.reason_code).toBe('REQUISITION_IMPORTED');
    });

    it('delete → appends a terminal REQUISITION_DELETED event (next_status NULL); PRIOR events SURVIVE (R5, FIX 5)', async () => {
      const created = await createReq(); // event 1
      await repo.update({
        visibility: SEE_ALL_VISIBILITY,
        tenant_id: TENANT_A,
        id: created.id,
        input: { status: 'closed', version: 0 } as never,
        scopes: ['requisition:edit'],
        actor_id: ACTOR_2,
        requestId: uuidv7(),
      }); // event 2
      const before = await store.listByRequisition(TENANT_A, created.id);
      expect(before).toHaveLength(2);

      await repo.delete({ tenant_id: TENANT_A, id: created.id, actor_id: ACTOR_2, visibility: SEE_ALL_VISIBILITY, requestId: uuidv7() });

      // The requisition row is gone…
      expect(
        await repo.findByIdAdmin({ tenant_id: TENANT_A, id: created.id }),
      ).toBeNull();
      // …but its history survives (bare-UUID, no FK — R5) AND now carries the
      // terminal delete-audit event (FIX 5): a deletion is NOT a transition, so
      // next_status is NULL and the reason_code is REQUISITION_DELETED.
      const after = await store.listByRequisition(TENANT_A, created.id);
      expect(after).toHaveLength(3);
      expect(after.map((e) => e.next_status)).toEqual(['open', 'closed', null]);
      const del = after[2];
      expect(del?.reason_code).toBe('REQUISITION_DELETED');
      expect(del?.previous_status).toBe('closed'); // the actual status before deletion
      expect(del?.next_status).toBeNull();
      expect(del?.actor_id).toBe(ACTOR_2);
    });

    it('deleteByImportBatch → prior events SURVIVE the bulk reversion (R5)', async () => {
      const batch = uuidv7();
      const view = await repo.createForImport({
        tenant_id: TENANT_A,
        entered_by_id: ACTOR_1,
        import_batch_id: batch,
        input: { title: 'Batch role', company_id: COMPANY, status: 'open' } as never,
        scopes: [IMPORT_WRITE],
        requestId: uuidv7(),
      });
      expect(await store.listByRequisition(TENANT_A, view.id)).toHaveLength(1);

      await repo.deleteByImportBatch({ tenant_id: TENANT_A, import_batch_id: batch });

      expect(await repo.findByIdAdmin({ tenant_id: TENANT_A, id: view.id })).toBeNull();
      expect(await store.listByRequisition(TENANT_A, view.id)).toHaveLength(1); // survives
    });

    it('correlation_id groups the events of one command', async () => {
      const r1 = uuidv7();
      const created = await createReq(undefined, r1);
      const r2 = uuidv7();
      await repo.update({
        visibility: SEE_ALL_VISIBILITY,
        tenant_id: TENANT_A,
        id: created.id,
        input: { status: 'on_hold', version: 0, hold: TEST_HOLD } as never,
        scopes: ['requisition:edit'],
        actor_id: ACTOR_2,
        requestId: r2,
      });

      const g1 = await store.listByCorrelation(TENANT_A, r1);
      expect(g1).toHaveLength(1);
      expect(g1[0]?.next_status).toBe('open'); // the create command

      const g2 = await store.listByCorrelation(TENANT_A, r2);
      expect(g2).toHaveLength(1);
      expect(g2[0]?.next_status).toBe('on_hold'); // the update command
    });

    it('previous_status is NULL ONLY on create — no update path yields a null previous_status', async () => {
      const created = await createReq(); // event 1: null → active
      await repo.update({
        visibility: SEE_ALL_VISIBILITY,
        tenant_id: TENANT_A,
        id: created.id,
        input: { status: 'on_hold', version: 0, hold: TEST_HOLD } as never,
        scopes: ['requisition:edit'],
        actor_id: ACTOR_2,
        requestId: uuidv7(),
      }); // event 2: active → on_hold
      await repo.update({
        visibility: SEE_ALL_VISIBILITY,
        tenant_id: TENANT_A,
        id: created.id,
        input: { status: 'closed', version: 1 } as never, // version bumped by event 2
        scopes: ['requisition:edit'],
        actor_id: ACTOR_2,
        requestId: uuidv7(),
      }); // event 3: on_hold → closed

      const events = await store.listByRequisition(TENANT_A, created.id);
      expect(events).toHaveLength(3);
      expect(events[0]?.previous_status).toBeNull(); // the create
      expect(events.slice(1).every((e) => e.previous_status !== null)).toBe(true);
      expect(events.filter((e) => e.previous_status === null)).toHaveLength(1);
    });

    it('ATOMICITY (R3) — when the event write fails on a status change, the status is UNCHANGED', async () => {
      const created = await createReq(); // status active, 1 event committed
      const spy = vi
        .spyOn(
          repo as unknown as { recordLifecycleEventInTx: () => Promise<void> },
          'recordLifecycleEventInTx',
        )
        .mockRejectedValue(new Error('injected lifecycle write failure'));

      // The injection throws AFTER the status UPDATE runs inside the transaction
      // (recordLifecycleEventInTx is awaited after tx.requisition.update), so a
      // fail-closed transaction must roll the status change back.
      await expect(
        repo.update({
          visibility: SEE_ALL_VISIBILITY,
          tenant_id: TENANT_A,
          id: created.id,
          input: { status: 'closed', version: 0 } as never,
          scopes: ['requisition:edit'],
          actor_id: ACTOR_2,
          requestId: uuidv7(),
        }),
      ).rejects.toThrow(/injected lifecycle write failure/);

      spy.mockRestore();

      // Status rolled back to 'open' — the mutation never committed without
      // its lifecycle event.
      const after = await repo.findByIdAdmin({ tenant_id: TENANT_A, id: created.id });
      expect(after?.status).toBe('open');
      // …and no update event was written (only the original create survives).
      const events = await store.listByRequisition(TENANT_A, created.id);
      expect(events).toHaveLength(1);
      expect(events[0]?.next_status).toBe('open');
    });

    it('ATOMICITY (R3) — when the event write fails on a create, NO requisition row is committed', async () => {
      const spy = vi
        .spyOn(
          repo as unknown as { recordLifecycleEventInTx: () => Promise<void> },
          'recordLifecycleEventInTx',
        )
        .mockRejectedValue(new Error('injected lifecycle write failure'));

      const requestId = uuidv7();
      await expect(createReq(undefined, requestId)).rejects.toThrow(
        /injected lifecycle write failure/,
      );
      spy.mockRestore();

      // No requisition row exists for that correlation — the create rolled back.
      const { rows } = await db.query(
        `SELECT id FROM requisition."Requisition" WHERE tenant_id = $1 AND title = 'Senior Engineer' AND id NOT IN (SELECT requisition_id FROM requisition."RequisitionLifecycleEvent")`,
        [TENANT_A],
      );
      // Any surviving 'Senior Engineer' row must still have its create event —
      // the rolled-back create left neither row nor event.
      expect(rows).toHaveLength(0);
    });

    // T1-b × T1-c composition — the interaction neither PR could cover alone.
    // The version compare-and-swap (T1-b) runs FIRST inside the update
    // transaction; a stale-version write matches zero rows and throws
    // REQUISITION_VERSION_CONFLICT before recordLifecycleEventInTx is reached.
    // A rejected write that still recorded history would produce a lifecycle
    // event for a status change that never happened — this proves it does not.
    it('a stale-version update fails the CAS and writes NO lifecycle event', async () => {
      const created = await createReq(); // version 0; 1 create event
      // Supply a STALE expected version with a real status change.
      let caught: unknown;
      try {
        await repo.update({
          visibility: SEE_ALL_VISIBILITY,
          tenant_id: TENANT_A,
          id: created.id,
          input: { status: 'closed', version: 99 } as never, // 99 !== current (0)
          scopes: ['requisition:edit'],
          actor_id: ACTOR_2,
          requestId: uuidv7(),
        });
      } catch (err) {
        caught = err;
      }
      expect((caught as { code?: string } | undefined)?.code).toBe(
        'REQUISITION_VERSION_CONFLICT',
      );

      // The CAS matched zero rows → status unchanged …
      const after = await repo.findByIdAdmin({ tenant_id: TENANT_A, id: created.id });
      expect(after?.status).toBe('open');
      // … and NO lifecycle event was written (only the original create survives).
      const events = await store.listByRequisition(TENANT_A, created.id);
      expect(events).toHaveLength(1);
      expect(events[0]?.next_status).toBe('open');
    });
  },
);

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE } from '@aramo/common';

import { PrismaService } from '../lib/prisma/prisma.service.js';
import { PipelineRepository } from '../lib/pipeline.repository.js';

import { ensureOpenRequisition, openRequisition, REQUISITION_FIXTURE_MIGRATIONS } from './helpers/requisition-fixture.js';
import { ACCEPTING_EVIDENCE_VERIFIER } from './helpers/evidence-verifier.stub.js';

// Lane 2 / L2-A — Pipeline INTEGRITY proofs (real Postgres 17).
//
// Two integrity guarantees, each proven non-vacuously (assert the BEFORE value,
// then the EXACT after value) with its negative control described inline:
//
//   1. Optimistic-concurrency CAS. transition() requires expected_version; a
//      stale value is refused with PIPELINE_TRANSITION_CONFLICT (409) carrying
//      current_status + current_version, and the losing write commits NOTHING
//      (no status change, no history row). Version increments by exactly 1 per
//      committed transition. NEGATIVE CONTROL: before L2-A there was no CAS —
//      the second (stale) transition would commit a second history row and
//      advance the status; this spec is RED against that pin behaviour.
//
//   2. Write-visibility concealment. transition / delete / listHistory of a
//      pipeline whose requisition is OUTSIDE the actor's visible set are
//      concealed as 404 (identical to a missing row) and mutate nothing; a
//      see-all actor (visible_requisition_ids = null) succeeds. NEGATIVE
//      CONTROL: before L2-A these three paths were tenant-only (no visibility
//      predicate) — a non-visible actor would transition/delete/read the row;
//      this spec is RED against that pin behaviour.
//
// Pipeline references its requisition by UUID only (no FK, Architecture §7.3),
// so no requisition schema is seeded — the requisition_id is any UUID the test
// controls, which is exactly what the visible-set predicate keys on.

const MIGRATIONS = [
  '../../../../libs/activity/prisma/migrations/20260602140000_init_activity_model/migration.sql',
  '../../../../libs/activity/prisma/migrations/20260801120000_add_activity_redaction_fields/migration.sql',
  '../../../../libs/activity/prisma/migrations/20260921160000_rn1_activity_note_extension/migration.sql',
  '../../../../libs/metering/prisma/migrations/20260601150000_init_metering_model/migration.sql',
  // COMMERCE-OWNER-1 S5/S7 — the ATS usage outbox the metering sites now write (recordAtsUsage).
  '../../../../libs/usage-outbox/prisma/migrations/20261216200000_ats_usage_outbox/migration.sql',
  '../../prisma/migrations/20260602150000_init_pipeline_model/migration.sql',
  '../../prisma/migrations/20260807100000_e6_pipeline_live_episode_unique/migration.sql',
  '../../prisma/migrations/20260827120000_l2a_pipeline_version_column/migration.sql',
  // L2-B — append-only history trigger; nullable status_from + ended_at/ended_by_id cols; pipeline OutboxEvent table.
  '../../prisma/migrations/20260828100000_l2b_pipeline_history_append_only/migration.sql',
  '../../prisma/migrations/20260828110000_l2b_pipeline_ended_at_nullable_status_from/migration.sql',
  '../../prisma/migrations/20260828120000_l2b_pipeline_outbox_event/migration.sql',
  '../../prisma/migrations/20260828130000_l2c_pipeline_qualified_completed_enum/migration.sql',
  '../../prisma/migrations/20260828140000_l2c_pipeline_live_episode_recreate/migration.sql',
  '../../prisma/migrations/20260828150000_l2c_pipeline_disposition/migration.sql',
  '../../prisma/migrations/20260828160000_l2d_pipeline_entry_provenance/migration.sql',
  '../../prisma/migrations/20260831120000_pipeline_canonicalize_status_enum/migration.sql',
  '../../prisma/migrations/20260925120000_pipeline_void_add_enum_value/migration.sql',
  '../../prisma/migrations/20260925120100_pipeline_void_live_index_recreate/migration.sql',
  // v1.2 §5.3 — Pipeline writes read the requisition status in-tx.
  ...REQUISITION_FIXTURE_MIGRATIONS,
].map((p) => resolve(__dirname, p));

// Dollar-quote- AND line-comment-aware DDL splitter (an older activity migration
// carries a `;` inside a `--` comment).
function splitDdl(sql: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inDollar = false;
  let inLineComment = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (inLineComment) {
      cur += ch;
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (!inDollar && ch === '-' && sql[i + 1] === '-') {
      inLineComment = true;
      cur += ch;
      continue;
    }
    if (sql.startsWith('$$', i)) {
      inDollar = !inDollar;
      cur += '$$';
      i += 1;
      continue;
    }
    if (ch === ';' && !inDollar) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur);
  return out;
}

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')(
  'Pipeline integrity — L2-A CAS + write-visibility (real Postgres 17)',
  () => {
    let container: StartedPostgreSqlContainer;
    let setup: PrismaService;
    let prisma: PrismaService;
    let repo: PipelineRepository;

    beforeAll(async () => {
      container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
      const url = container.getConnectionUri();
      setup = new PrismaService(url);
      await setup.$connect();
      for (const m of MIGRATIONS) {
        for (const s of splitDdl(readFileSync(m, 'utf8'))) {
          if (s.trim()) await setup.$executeRawUnsafe(s.trim());
        }
      }
      prisma = new PrismaService(url);
      await prisma.$connect();
      repo = new PipelineRepository(prisma, undefined, ACCEPTING_EVIDENCE_VERIFIER);
    }, 120_000);

    afterAll(async () => {
      await setup?.$disconnect();
      await prisma?.$disconnect();
      await container?.stop();
    });

    async function historyCount(pipelineId: string): Promise<number> {
      const rows = await prisma.$queryRawUnsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM pipeline."PipelineStatusHistory" WHERE pipeline_id = '${pipelineId}'`,
      );
      return Number(rows[0]!.n);
    }

    // ---- CAS-1 — a stale expected_version is refused; the losing write commits nothing ----
    it('CAS: a stale expected_version is refused with PIPELINE_TRANSITION_CONFLICT; nothing is written', async () => {
      const tenant = randomUUID();
      const req = randomUUID();
      await ensureOpenRequisition(setup, tenant, req);
      const created = await repo.create({
        tenant_id: tenant,
        input: { talent_record_id: randomUUID(), requisition_id: req }, entry_provenance: { origin_type: 'MANUAL_RECRUITER', initiated_by_kind: 'user' },
      });
      expect(created.version).toBe(0); // BEFORE — fresh episode at version 0

      // A committed advance (evidence-backed contacted) moves version 0 -> 1.
      const first = await repo.recordContactEvidence({
        tenant_id: tenant,
        id: created.id,
        changed_by_id: randomUUID(),
        requestId: 'cas-1a',
        expected_version: 0,
        visible_requisition_ids: null,
        evidence: { kind: 'communication_interaction', id: randomUUID() },
      });
      expect(first.version).toBe(1); // EXACT after
      // Two history rows now: the L2-B birth row + this committed transition.
      expect(await historyCount(created.id)).toBe(2);

      // The second advance presents the STALE version 0 (it should be 1 now).
      await expect(
        repo.recordResponseEvidence({
          tenant_id: tenant,
          id: created.id,
          changed_by_id: randomUUID(),
          requestId: 'cas-1b',
          expected_version: 0,
          visible_requisition_ids: null,
          evidence: { kind: 'recruiter_response_confirmation', id: randomUUID() },
        }),
      ).rejects.toMatchObject({
        code: 'PIPELINE_TRANSITION_CONFLICT',
        statusCode: 409,
        context: { details: { current_status: 'contacted', current_version: 1 } },
      });

      // The losing write committed NOTHING: still contacted, still version 1,
      // still just the two rows (birth + the one committed transition).
      const after = await repo.findById({ tenant_id: tenant, id: created.id });
      expect(after?.status).toBe('contacted');
      expect(after?.version).toBe(1);
      expect(await historyCount(created.id)).toBe(2);
    });

    // ---- CAS-2 — version increments by exactly 1 per committed transition ----
    it('CAS: version increments by exactly 1 per committed transition (monotonic)', async () => {
      const tenant = randomUUID();
      const created = await repo.create({
        tenant_id: tenant,
        input: { talent_record_id: randomUUID(), requisition_id: await openRequisition(setup, tenant) }, entry_provenance: { origin_type: 'MANUAL_RECRUITER', initiated_by_kind: 'user' },
      });
      let v = created.version; // 0
      // contacted + talent_responded are evidence-backed (evidence-bearing commands);
      // qualifying is a recruiter DECISION edge (naked transition, no evidence).
      const contacted = await repo.recordContactEvidence({
        tenant_id: tenant, id: created.id, changed_by_id: randomUUID(),
        requestId: 'mono-contacted', expected_version: v, visible_requisition_ids: null,
        evidence: { kind: 'communication_interaction', id: randomUUID() },
      });
      expect(contacted.version).toBe(v + 1); v = contacted.version;
      const responded = await repo.recordResponseEvidence({
        tenant_id: tenant, id: created.id, changed_by_id: randomUUID(),
        requestId: 'mono-responded', expected_version: v, visible_requisition_ids: null,
        evidence: { kind: 'recruiter_response_confirmation', id: randomUUID() },
      });
      expect(responded.version).toBe(v + 1); v = responded.version;
      const qualifying = await repo.transition({
        tenant_id: tenant, id: created.id, to_status: 'qualifying', changed_by_id: randomUUID(),
        requestId: 'mono-qualifying', expected_version: v, visible_requisition_ids: null,
      });
      expect(qualifying.version).toBe(v + 1); v = qualifying.version;
      expect(v).toBe(3);
    });

    // ---- CAS-3 — write-skew guard: a concurrent advance landing BETWEEN the read
    // and the guarded write cannot clobber (deterministic read-barrier) ----
    //
    // CAS-1 only proves the JS pre-check: a version already stale at findFirst time.
    // The write-SKEW hazard is a second writer that commits AFTER this caller's
    // findFirst passed but BEFORE its own write executes — two same-version writers
    // both clear the JS compare, and an unguarded `update WHERE id` lets the loser
    // silently clobber the winner. We make the interleave DETERMINISTIC (never a
    // flaky race) by advancing the row on a side-channel connection exactly at the
    // $transaction boundary — i.e. strictly after the repo's findFirst (which read
    // v0 and cleared the pre-check) and strictly before its guarded write.
    //
    // NEGATIVE CONTROL: against an unguarded `update WHERE id`, the stale writer
    // commits talent_responded at version 2 with a stale (no_contact ->
    // talent_responded) history row, clobbering writer A's contacted/v1 — this test
    // is RED against that pin. With the version-guarded write the stale write
    // matches 0 rows and resolves as PIPELINE_TRANSITION_CONFLICT, committing nothing.
    it('CAS: a concurrent advance between read and guarded write cannot clobber (write-skew)', async () => {
      const tenant = randomUUID();
      const created = await repo.create({
        tenant_id: tenant,
        input: { talent_record_id: randomUUID(), requisition_id: await openRequisition(setup, tenant) },
        entry_provenance: { origin_type: 'MANUAL_RECRUITER', initiated_by_kind: 'user' },
      });
      expect(created.version).toBe(0); // BEFORE — fresh episode at version 0

      // Deterministic read-barrier: at the FIRST $transaction (the stale writer's
      // write tx) simulate writer A committing no_contact -> contacted (v0 -> v1) on
      // a separate connection — strictly between the stale writer's findFirst and
      // its guarded write.
      const realTx = prisma.$transaction.bind(prisma);
      let barrierFired = false;
      (prisma as unknown as { $transaction: unknown }).$transaction = (async (
        fn: unknown,
        opts: unknown,
      ) => {
        if (!barrierFired) {
          barrierFired = true;
          await setup.$executeRawUnsafe(
            `UPDATE pipeline."Pipeline" SET status = 'contacted', version = version + 1 WHERE id = '${created.id}'`,
          );
        }
        return (realTx as (fn: unknown, opts: unknown) => unknown)(fn, opts);
      }) as unknown as typeof prisma.$transaction;

      try {
        // The stale writer presents the version it read (0) and a LEGAL,
        // evidence-backed target (no_contact -> talent_responded). Writer A has since
        // advanced the row to contacted/v1 — the guarded write must see 0 rows and
        // conflict (the evidence gate is satisfied; the CAS guard is what refuses).
        await expect(
          repo.recordResponseEvidence({
            tenant_id: tenant,
            id: created.id,
            changed_by_id: randomUUID(),
            requestId: 'cas-3-stale',
            expected_version: 0,
            visible_requisition_ids: null,
            evidence: { kind: 'recruiter_response_confirmation', id: randomUUID() },
          }),
        ).rejects.toMatchObject({ code: 'PIPELINE_TRANSITION_CONFLICT', statusCode: 409 });
      } finally {
        (prisma as unknown as { $transaction: unknown }).$transaction = realTx;
      }

      expect(barrierFired).toBe(true); // the barrier DID interleave

      // Writer A's commit SURVIVES; the stale writer clobbered NOTHING: contacted,
      // version EXACTLY 1, and only the L2-B birth row in history (writer A's
      // side-channel UPDATE writes no history row; the stale transition committed
      // none). Against the unguarded pin this reads talent_responded / v2 / 2 rows.
      const after = await repo.findById({ tenant_id: tenant, id: created.id });
      expect(after?.status).toBe('contacted');
      expect(after?.version).toBe(1);
      expect(await historyCount(created.id)).toBe(1);
    });

    // ---- VIS-1 — transition on a non-visible pipeline is concealed as 404, mutates nothing ----
    it('VISIBILITY: a transition on a pipeline outside the visible set conceals as 404 and mutates nothing', async () => {
      const tenant = randomUUID();
      const req = randomUUID();
      await ensureOpenRequisition(setup, tenant, req);
      const created = await repo.create({
        tenant_id: tenant,
        input: { talent_record_id: randomUUID(), requisition_id: req }, entry_provenance: { origin_type: 'MANUAL_RECRUITER', initiated_by_kind: 'user' },
      });
      // Visible set that EXCLUDES this pipeline's requisition.
      const excludes = new Set<string>([randomUUID()]);

      await expect(
        repo.recordContactEvidence({
          tenant_id: tenant,
          id: created.id,
          changed_by_id: randomUUID(),
          requestId: 'vis-1',
          expected_version: 0,
          visible_requisition_ids: excludes,
          evidence: { kind: 'communication_interaction', id: randomUUID() },
        }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });

      // Unmutated: still no_contact, version 0, and no NEW history — only the
      // L2-B birth row (NULL -> no_contact) written by create() is present; the
      // concealed transition added nothing.
      const after = await repo.findById({ tenant_id: tenant, id: created.id });
      expect(after?.status).toBe('no_contact');
      expect(after?.version).toBe(0);
      expect(await historyCount(created.id)).toBe(1);

      // Control: see-all (null) advances successfully — the row IS mutable when visible.
      const ok = await repo.recordContactEvidence({
        tenant_id: tenant,
        id: created.id,
        changed_by_id: randomUUID(),
        requestId: 'vis-1-ok',
        expected_version: 0,
        visible_requisition_ids: null,
        evidence: { kind: 'communication_interaction', id: randomUUID() },
      });
      expect(ok.status).toBe('contacted');
    });

    // ---- VIS-2 — L2-B RETIRES the delete-visibility case ----
    // PipelineRepository.delete no longer exists (L2-B: the episode is durable /
    // append-only — there is no destructive delete write path to conceal). The
    // write-visibility parity invariant is fully carried by VIS-1 above (a
    // transition on a pipeline outside the visible set conceals as 404 and does
    // not mutate); the transition path is now the ONLY mutating write, so no
    // separate delete case remains to prove.

    // ---- VIS-3 — listHistory of a non-visible pipeline is concealed as 404 ----
    it('VISIBILITY: listHistory of a pipeline outside the visible set conceals as 404', async () => {
      const tenant = randomUUID();
      const req = randomUUID();
      await ensureOpenRequisition(setup, tenant, req);
      const created = await repo.create({
        tenant_id: tenant,
        input: { talent_record_id: randomUUID(), requisition_id: req }, entry_provenance: { origin_type: 'MANUAL_RECRUITER', initiated_by_kind: 'user' },
      });
      await repo.recordContactEvidence({
        tenant_id: tenant,
        id: created.id,
        changed_by_id: randomUUID(),
        requestId: 'vis-3-seed',
        expected_version: 0,
        visible_requisition_ids: null,
        evidence: { kind: 'communication_interaction', id: randomUUID() },
      });
      const excludes = new Set<string>([randomUUID()]);

      await expect(
        repo.listHistory({
          tenant_id: tenant,
          pipeline_id: created.id,
          requestId: 'vis-3',
          visible_requisition_ids: excludes,
        }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });

      // Control: see-all returns BOTH history rows — the L2-B birth row
      // (NULL -> no_contact) and the seeded transition (no_contact -> contacted).
      const rows = await repo.listHistory({
        tenant_id: tenant,
        pipeline_id: created.id,
        requestId: 'vis-3-ok',
        visible_requisition_ids: null,
      });
      expect(rows).toHaveLength(2);
      const birth = rows.find((r) => r.status_from === null)!;
      expect(birth.status_to).toBe('no_contact');
      expect(rows.map((r) => r.status_to)).toContain('contacted');
    });
  },
);

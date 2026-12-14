import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE, resolveDocumentsWithAtsDocumentsMigrations } from '@aramo/common';
import { Client } from 'pg';

import { PrismaService } from '../lib/prisma/prisma.service.js';
import { TalentEvidenceRepository } from '../lib/talent-evidence.repository.js';

// M3 PR-5 integration test. Brings up a Postgres testcontainer, applies the
// init migration, and asserts:
//
//   - Each of the 7 entities persists and reads back round-trip;
//   - talent_id / tenant_id and the forward-reference UUID columns
//     (skill_id, source_record_id, source_document_id,
//     uploaded_by_actor_id) round-trip verbatim;
//   - TalentRateExpectation.employment_type "1099" — the §2.2 literal that
//     the schema's @map renames at the Prisma identifier layer — round-trips
//     as the spec literal "1099" through the repository's translation;
//   - TalentSelectionEvent is NOT present on the Prisma client (the 8th
//     EvidenceReference target is deferred to M5 per directive §2 Ruling 1);
//   - The migration emits zero FOREIGN KEY / REFERENCES — verified by
//     inserting an entity whose UUID references point at non-existent rows
//     (no insert failure; the application layer is responsible for
//     referential integrity per Architecture §7.3).

// DOC-1b — the whole schema is now applied by globbing each lib's migrations dir
// and applying every migration WHOLE-FILE (pg supports multi-statement + the
// documents trigger's dollar-quoted body, which a naive `;`-split would break).
// documents is applied FIRST (DOC-1b writers/backfill target it), then
// talent-evidence (incl. the DOC-1b reconciliation migration). Documents Amendment
// A3-1 — the minted canonical documents now live in the ATS's own schema
// (ats_documents), applied with documents from the ONE shared set.
const ROOT = resolve(__dirname, '../../../..');
function migrationFiles(libDir: string): string[] {
  const dir = resolve(ROOT, libDir, 'prisma/migrations');
  return readdirSync(dir)
    .filter((n) => /^\d/.test(n))
    .sort()
    .map((n) => resolve(dir, n, 'migration.sql'));
}

// All test UUIDs use hex-only characters per RFC 4122. Tags chosen for
// mnemonic clarity within the hex set: 1=tenant, 2=skill, 3=source-record,
// 4=document, 5=actor, a=talent, b=rate (b≈bill), c=contact, d=doc-suffix,
// e=evidence, f=work-history (w→f). Non-hex initials ('s', 'r', 'w') are
// avoided.
const TENANT = '11111111-1111-7111-8111-111111111111';
const TALENT = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa';
const SKILL = '22222222-2222-7222-8222-222222222222';
const SKILL_SOURCE_RECORD = '33333333-3333-7333-8333-333333333333';
const DOC_ID = '44444444-4444-7444-8444-444444444444';
const ACTOR = '55555555-5555-7555-8555-555555555555';

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')(
  'TalentEvidenceRepository — schema integration (real Postgres 17)',
  () => {
    let container: StartedPostgreSqlContainer;
    let prisma: PrismaService;
    let repo: TalentEvidenceRepository;

    beforeAll(async () => {
      container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
      const url = container.getConnectionUri();

      const setup = new Client({ connectionString: url });
      await setup.connect();
      for (const p of resolveDocumentsWithAtsDocumentsMigrations(ROOT)) await setup.query(readFileSync(p, 'utf8'));
      for (const p of migrationFiles('libs/talent-evidence')) await setup.query(readFileSync(p, 'utf8'));
      await setup.end();

      prisma = new PrismaService(url);
      await prisma.$connect();
      repo = new TalentEvidenceRepository(prisma);
    }, 120_000);

    afterAll(async () => {
      await prisma?.$disconnect();
      await container?.stop();
    });

    it('persists and reads back TalentSkillEvidence with skill_id + source_record_id forward refs (§2.2 #16)', async () => {
      const created = await repo.createTalentSkillEvidence({
        id: '00000000-0000-7000-8000-0000000000e1',
        talent_id: TALENT,
        tenant_id: TENANT,
        skill_id: SKILL,
        source_record_id: SKILL_SOURCE_RECORD,
        surface_form: 'TypeScript',
        source: 'ingested',
        evidence_text: 'Built three production TypeScript services',
        proficiency_claim: 'expert',
        years_claimed: 7.5,
        confidence_score: 0.92,
        created_at: new Date('2026-05-19T10:00:00Z'),
      });

      expect(created.skill_id).toBe(SKILL);
      expect(created.source_record_id).toBe(SKILL_SOURCE_RECORD);
      expect(created.source).toBe('ingested');

      const read = await repo.findTalentSkillEvidenceById(created.id);
      expect(read?.skill_id).toBe(SKILL);
      expect(read?.source_record_id).toBe(SKILL_SOURCE_RECORD);
      expect(read?.years_claimed).toBe(7.5);
      expect(read?.confidence_score).toBe(0.92);
    });

    it('persists TalentSkillEvidence without optional fields (round-trip null forward ref + nullables)', async () => {
      const created = await repo.createTalentSkillEvidence({
        id: '00000000-0000-7000-8000-0000000000e2',
        talent_id: TALENT,
        tenant_id: TENANT,
        skill_id: SKILL,
        surface_form: 'AWS',
        source: 'declared',
        created_at: new Date('2026-05-19T10:00:00Z'),
      });

      const read = await repo.findTalentSkillEvidenceById(created.id);
      expect(read?.source_record_id).toBeNull();
      expect(read?.evidence_text).toBeNull();
      expect(read?.years_claimed).toBeNull();
    });

    // Gate-1 G1-B — by-talent list + count reads (tenant/talent-scoped). A
    // second talent's row must NOT leak into the first talent's read.
    it('findTalentSkillEvidenceByTalent + countTalentSkillEvidenceByTalent are tenant+talent-scoped', async () => {
      const OTHER_TALENT = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaff';
      await repo.createTalentSkillEvidence({
        id: '00000000-0000-7000-8000-0000000000f1',
        talent_id: TALENT,
        tenant_id: TENANT,
        skill_id: SKILL,
        surface_form: 'Kubernetes',
        source: 'ingested',
        created_at: new Date('2026-07-03T10:00:00Z'),
      });
      await repo.createTalentSkillEvidence({
        id: '00000000-0000-7000-8000-0000000000f2',
        talent_id: OTHER_TALENT,
        tenant_id: TENANT,
        skill_id: SKILL,
        surface_form: 'Rust',
        source: 'declared',
        created_at: new Date('2026-07-03T10:00:00Z'),
      });

      const rows = await repo.findTalentSkillEvidenceByTalent({
        tenant_id: TENANT,
        talent_id: OTHER_TALENT,
      });
      expect(rows).toEqual([
        { surface_form: 'Rust', source: 'declared', skill_id: SKILL },
      ]);
      expect(
        await repo.countTalentSkillEvidenceByTalent({
          tenant_id: TENANT,
          talent_id: OTHER_TALENT,
        }),
      ).toBe(1);
      // A never-seen talent has zero (the examine exists-check → lazy extract).
      expect(
        await repo.countTalentSkillEvidenceByTalent({
          tenant_id: TENANT,
          talent_id: '99999999-9999-7999-8999-999999999999',
        }),
      ).toBe(0);
    });

    it('persists TalentDocument and TalentWorkHistoryEntry; source_document_id intra-lib UUID round-trips (§2.2 #8, #10)', async () => {
      await repo.createTalentDocument({
        id: DOC_ID,
        talent_id: TALENT,
        tenant_id: TENANT,
        uploaded_by_actor_id: ACTOR,
        uploaded_at: new Date('2026-05-19T11:00:00Z'),
        document_type: 'resume',
        filename: 'resume.pdf',
        file_storage_ref: 's3://aramo-docs/talent/aaa.../resume.pdf',
        mime_type: 'application/pdf',
        size_bytes: 524288,
        parse_status: 'parsed',
        consent_scope_at_upload: ['matching', 'contacting'],
        retention_policy: 'default',
        is_active: true,
      });

      const wh = await repo.createTalentWorkHistoryEntry({
        id: '00000000-0000-7000-8000-0000000000f1',
        talent_id: TALENT,
        tenant_id: TENANT,
        employer_name: 'Acme Corp',
        role_title: 'Senior Engineer',
        start_date: new Date('2020-01-15'),
        end_date: new Date('2024-12-31'),
        location: 'Remote (US)',
        employment_type: 'FTE',
        description_text: 'Led platform team',
        source: 'resume',
        source_document_id: DOC_ID,
        is_authoritative: true,
        created_at: new Date('2026-05-19T11:05:00Z'),
      });

      expect(wh.source_document_id).toBe(DOC_ID);

      const readDoc = await repo.findTalentDocumentById(DOC_ID);
      // DOC-1b — TalentDocument keeps only the talent-specific fields.
      expect(readDoc?.consent_scope_at_upload).toEqual(['matching', 'contacting']);
      expect(readDoc?.parse_status).toBe('parsed');
      expect(readDoc?.retention_policy).toBe('default');
      expect(readDoc?.document_id).not.toBeNull();
      // The generic file metadata now lives on ats_documents.Document (created_by,
      // type key — stored with the row, A3-1) + DocumentRevision (byte_size), linked by document_id.
      const docMeta = await prisma.$queryRawUnsafe<Array<{ created_by: string; key: string; byte_size: number }>>(
        `SELECT d.created_by, d.document_type_key AS key, r.byte_size
           FROM "ats_documents"."Document" d
           JOIN "ats_documents"."DocumentRevision" r ON r.document_id = d.id AND r.revision_number = 1
          WHERE d.id = $1`,
        readDoc?.document_id,
      );
      expect(docMeta[0]).toMatchObject({ created_by: ACTOR, key: 'TALENT_RESUME', byte_size: 524288 });

      const readWh = await repo.findTalentWorkHistoryEntryById(wh.id);
      expect(readWh?.source_document_id).toBe(DOC_ID);
      expect(readWh?.source).toBe('resume');
    });

    it('HF1: persists + reads back durable resume provenance on WH + skill evidence (Gate-6 R1/R2/R8)', async () => {
      const wh = await repo.createTalentWorkHistoryEntry({
        id: '00000000-0000-7000-8000-0000000000fa',
        talent_id: TALENT,
        tenant_id: TENANT,
        employer_name: 'Northstar Systems',
        role_title: 'Cloud Engineer',
        source: 'resume',
        source_document_id: DOC_ID,
        source_refs: ['B004', 'B005'],
        source_map_version: 'resume-source-map/v1',
        resume_text_hash: 'abc123',
        created_at: new Date('2026-09-15T10:00:00Z'),
      });
      const readWh = await repo.findTalentWorkHistoryEntryById(wh.id);
      expect(readWh?.source_document_id).toBe(DOC_ID);
      expect(readWh?.source_refs).toEqual(['B004', 'B005']);
      expect(readWh?.source_map_version).toBe('resume-source-map/v1');
      expect(readWh?.resume_text_hash).toBe('abc123');

      const sk = await repo.createTalentSkillEvidence({
        id: '00000000-0000-7000-8000-0000000000fb',
        talent_id: TALENT,
        tenant_id: TENANT,
        skill_id: SKILL,
        surface_form: 'C#',
        source: 'declared',
        source_document_id: DOC_ID,
        source_refs: ['B003'],
        source_map_version: 'resume-source-map/v1',
        resume_text_hash: 'abc123',
        created_at: new Date('2026-09-15T10:00:00Z'),
      });
      const readSk = await repo.findTalentSkillEvidenceById(sk.id);
      expect(readSk?.source_document_id).toBe(DOC_ID);
      expect(readSk?.source_refs).toEqual(['B003']);
      expect(readSk?.source_map_version).toBe('resume-source-map/v1');
      expect(readSk?.resume_text_hash).toBe('abc123');
    });

    it('HF1: pre-HF1 rows (no provenance) still persist — empty refs, NULL anchors (Gate-6 step 10)', async () => {
      const wh = await repo.createTalentWorkHistoryEntry({
        id: '00000000-0000-7000-8000-0000000000fc',
        talent_id: TALENT,
        tenant_id: TENANT,
        employer_name: 'LegacyCo',
        role_title: 'Engineer',
        source: 'manual',
        created_at: new Date('2026-09-15T10:00:00Z'),
      });
      const readWh = await repo.findTalentWorkHistoryEntryById(wh.id);
      expect(readWh?.source_refs).toEqual([]); // DB default ARRAY[]
      expect(readWh?.source_document_id).toBeNull();
      expect(readWh?.source_map_version).toBeNull();
      expect(readWh?.resume_text_hash).toBeNull();
    });

    it('replaceWorkHistoryForTalent swaps the source=resume set atomically, preserving non-resume rows (full-profile EDIT)', async () => {
      const RTAL = '00000000-0000-7000-8000-0000000000e9';
      // Two resume-sourced rows + one non-resume (manual) row for the same talent.
      await repo.createTalentWorkHistoryEntry({
        id: '00000000-0000-7000-8000-0000000000e1',
        talent_id: RTAL,
        tenant_id: TENANT,
        employer_name: 'OldCo A',
        role_title: 'Engineer',
        source: 'resume',
        created_at: new Date('2026-05-19T11:05:00Z'),
      });
      await repo.createTalentWorkHistoryEntry({
        id: '00000000-0000-7000-8000-0000000000e2',
        talent_id: RTAL,
        tenant_id: TENANT,
        employer_name: 'OldCo B',
        role_title: 'Engineer',
        source: 'resume',
        created_at: new Date('2026-05-19T11:05:00Z'),
      });
      await repo.createTalentWorkHistoryEntry({
        id: '00000000-0000-7000-8000-0000000000e3',
        talent_id: RTAL,
        tenant_id: TENANT,
        employer_name: 'ManualCo',
        role_title: 'Advisor',
        source: 'manual',
        created_at: new Date('2026-05-19T11:05:00Z'),
      });

      // Replace the resume set with a single new row.
      const ids = await repo.replaceWorkHistoryForTalent({
        tenant_id: TENANT,
        talent_id: RTAL,
        entries: [
          {
            id: '00000000-0000-7000-8000-0000000000e4',
            talent_id: RTAL,
            tenant_id: TENANT,
            employer_name: 'NewCo',
            role_title: 'Staff Engineer',
            source: 'resume',
            created_at: new Date('2026-06-01T09:00:00Z'),
          },
        ],
      });
      expect(ids).toEqual(['00000000-0000-7000-8000-0000000000e4']);

      const rows = await repo.findWorkHistoryByTalent({ tenant_id: TENANT, talent_id: RTAL });
      const employers = rows.map((r) => r.employer_name).sort();
      // Both old resume rows gone; the new resume row + the untouched manual row remain.
      expect(employers).toEqual(['ManualCo', 'NewCo']);
    });

    it('persists TalentContactMethod with the §2.2 6-value type enum and 4-value verification enum (§2.2 #4)', async () => {
      const created = await repo.createTalentContactMethod({
        id: '00000000-0000-7000-8000-0000000000cc',
        talent_id: TALENT,
        tenant_id: TENANT,
        type: 'email',
        value: 'talent@example.com',
        is_primary: true,
        verification_status: 'verified',
        verified_at: new Date('2026-05-19T09:00:00Z'),
        created_at: new Date('2026-05-19T09:00:00Z'),
      });

      const read = await repo.findTalentContactMethodById(created.id);
      expect(read?.type).toBe('email');
      expect(read?.verification_status).toBe('verified');
      expect(read?.is_primary).toBe(true);
    });

    it('persists TalentRateExpectation employment_type "1099" — spec literal round-trips through @map translation (§2.2 #7)', async () => {
      // The §2.2 spec literal "1099" cannot be a Prisma enum identifier
      // (identifier rule forbids leading digits). The schema's
      // @map("1099") makes the DB value "1099" while the Prisma client
      // identifier is CONTRACT_1099. The repository accepts the spec
      // literal "1099" and translates internally; the returned row carries
      // the spec literal back.
      const created = await repo.createTalentRateExpectation({
        id: '00000000-0000-7000-8000-0000000000b1',
        talent_id: TALENT,
        tenant_id: TENANT,
        employment_type: '1099',
        min_rate: 85,
        target_rate: 110,
        currency: 'USD',
        period: 'HOURLY',
        source: 'talent_declared',
        updated_at: new Date('2026-05-19T09:30:00Z'),
      });

      expect(created.employment_type).toBe('1099');

      const read = await repo.findTalentRateExpectationById(created.id);
      expect(read?.employment_type).toBe('1099');
      expect(read?.min_rate).toBe(85);
      expect(read?.target_rate).toBe(110);
      expect(read?.period).toBe('HOURLY');
    });

    it('persists TalentRateExpectation across the other 3 employment_type values (W2 / C2C / FTE)', async () => {
      for (const [idx, et] of (['W2', 'C2C', 'FTE'] as const).entries()) {
        const id = `00000000-0000-7000-8000-0000000000b${idx + 2}`;
        const created = await repo.createTalentRateExpectation({
          id,
          talent_id: TALENT,
          tenant_id: TENANT,
          employment_type: et,
          min_rate: 100 + idx,
          currency: 'USD',
          period: 'ANNUAL',
          source: 'recruiter_entered',
          updated_at: new Date('2026-05-19T09:30:00Z'),
        });
        expect(created.employment_type).toBe(et);
        const read = await repo.findTalentRateExpectationById(id);
        expect(read?.employment_type).toBe(et);
      }
    });

    it('persists TalentWorkAuthorization with column shape; §14.4 treatment is deferred to F16 (§2.2 #6 — Sensitive)', async () => {
      const created = await repo.createTalentWorkAuthorization({
        id: '00000000-0000-7000-8000-0000000000aa',
        talent_id: TALENT,
        tenant_id: TENANT,
        work_authorization_status: 'US_CITIZEN',
        authorized_to_work_in: ['US'],
        visa_type: undefined,
        requires_sponsorship: false,
        updated_at: new Date('2026-05-19T09:00:00Z'),
      });

      const read = await repo.findTalentWorkAuthorizationById(created.id);
      expect(read?.work_authorization_status).toBe('US_CITIZEN');
      expect(read?.authorized_to_work_in).toEqual(['US']);
      expect(read?.visa_type).toBeNull();
      expect(read?.requires_sponsorship).toBe(false);
    });

    it('persists TalentDerivedSnapshot with the §2.2 Json fields opaque (§2.2 #17)', async () => {
      const skillConfidence = { typescript: 0.92, aws: 0.6 };
      const yearsBySkill = { typescript: 7.5, aws: 3 };
      const created = await repo.createTalentDerivedSnapshot({
        id: '00000000-0000-7000-8000-0000000000fa',
        talent_id: TALENT,
        tenant_id: TENANT,
        skill_confidence_scores: skillConfidence,
        estimated_years_experience_overall: 8.5,
        estimated_years_experience_by_skill: yearsBySkill,
        career_trajectory_pattern: 'steady_growth',
        availability_confidence: 0.8,
        trust_level: 'high',
        data_completeness_score: 0.95,
        computed_at: new Date('2026-05-19T12:00:00Z'),
      });

      const read = await repo.findTalentDerivedSnapshotById(created.id);
      expect(read?.skill_confidence_scores).toEqual(skillConfidence);
      expect(read?.estimated_years_experience_by_skill).toEqual(yearsBySkill);
      expect(read?.career_trajectory_pattern).toBe('steady_growth');
      expect(read?.availability_confidence).toBe(0.8);
      expect(read?.skill_domains).toBeNull();
    });

    it('allows TalentDocument.uploaded_by_actor_id to be a UUID that does not exist (no FK; Architecture §7.3)', async () => {
      // The migration emits zero FOREIGN KEY constraints — a forward-reference
      // UUID may point at a row that does not exist. The application layer
      // (and Architecture §9's weekly consistency-check job) is responsible
      // for referential integrity; the schema is not.
      const created = await repo.createTalentDocument({
        id: '00000000-0000-7000-8000-0000000000d9',
        talent_id: TALENT,
        tenant_id: TENANT,
        uploaded_by_actor_id: '00000000-0000-7000-8000-deadbeef0000',
        uploaded_at: new Date('2026-05-19T11:00:00Z'),
        document_type: 'other',
        filename: 'unknown.bin',
        file_storage_ref: 's3://aramo-docs/orphan/unknown.bin',
        mime_type: 'application/octet-stream',
        size_bytes: 1,
        parse_status: 'no_parse_attempted',
        consent_scope_at_upload: [],
        retention_policy: 'default',
        is_active: false,
      });

      // DOC-1b — the forward-ref actor UUID (no FK) now lives on the canonical
      // ats_documents.Document.created_by; a non-existent UUID still persists.
      expect(created.document_id).not.toBeNull();
      const orphan = await prisma.$queryRawUnsafe<Array<{ created_by: string }>>(
        `SELECT created_by FROM "ats_documents"."Document" WHERE id = $1`,
        created.document_id,
      );
      expect(orphan[0]?.created_by).toBe('00000000-0000-7000-8000-deadbeef0000');
    });

    it('TalentSelectionEvent is NOT present on the Prisma client (deferred to M5 per directive §2 Ruling 1)', () => {
      // The 8th EvidenceReference target entity is named only in Group 2
      // (no inline shape in §2.2); its full shape lives in the selection
      // domain (Plan v1.5 §M5). PR-5 builds the 7 fully-specified entities.
      // EvidenceReference with entity_type: "TalentSelectionEvent" remains
      // a structurally-valid closed-list value but is unresolvable until M5.
      const client = prisma as unknown as Record<string, unknown>;
      expect(client['talentSelectionEvent']).toBeUndefined();
    });

    it('TALENT-INTEL-1 §5 (TI-1A) — resume editions coexist; default is separate; document_id is UNIQUE', async () => {
      const DOCA = '4a000000-0000-7000-8000-000000000001';
      const DOCB = '4b000000-0000-7000-8000-000000000002';
      const EDA = 'ed000000-0000-7000-8000-00000000000a';
      const EDB = 'ed000000-0000-7000-8000-00000000000b';

      const a = await repo.createTalentResumeEdition({
        id: EDA,
        tenant_id: TENANT,
        talent_id: TALENT,
        talent_document_id: DOCA,
        content_hash: 'hash-a',
        purpose: 'CLIENT_SUBMITTAL',
        label: 'GenAI submittal',
        requisition_id: '99999999-9999-7999-8999-999999999999',
        created_at: new Date(),
        created_by: ACTOR,
      });
      expect(a.purpose).toBe('CLIENT_SUBMITTAL');
      expect(a.lifecycle_status).toBe('active'); // DB default
      expect(a.attachment_id).toBeNull();

      const b = await repo.createTalentResumeEdition({
        id: EDB,
        tenant_id: TENANT,
        talent_id: TALENT,
        talent_document_id: DOCB,
        content_hash: 'hash-b',
        created_at: new Date(),
        created_by: ACTOR,
      });
      expect(b.purpose).toBe('GENERAL'); // omitted → DB default

      // Ruling 2 — multiple editions coexist (the newest is NOT the sole truth).
      const editions = await repo.findResumeEditionsByTalent({
        tenant_id: TENANT,
        talent_id: TALENT,
      });
      expect(editions.map((e) => e.id).sort()).toEqual([EDA, EDB].sort());

      // Ruling 1 — one edition per document (UNIQUE talent_document_id).
      await expect(
        repo.createTalentResumeEdition({
          id: 'ed000000-0000-7000-8000-00000000000c',
          tenant_id: TENANT,
          talent_id: TALENT,
          talent_document_id: DOCA,
          content_hash: 'dup',
          created_at: new Date(),
          created_by: ACTOR,
        }),
      ).rejects.toThrow();

      // Default-selection is SEPARATE from evidence validity (rulings 2/10) and
      // idempotent per (tenant, talent): setting it again MOVES the default and
      // never touches any edition's lifecycle.
      await repo.setDefaultResumeEdition({
        id: 'de000000-0000-7000-8000-00000000000a',
        tenant_id: TENANT,
        talent_id: TALENT,
        resume_edition_id: EDA,
        set_at: new Date(),
        set_by: ACTOR,
      });
      await repo.setDefaultResumeEdition({
        id: 'de000000-0000-7000-8000-00000000000b',
        tenant_id: TENANT,
        talent_id: TALENT,
        resume_edition_id: EDB,
        set_at: new Date(),
        set_by: ACTOR,
      });
      const def = await repo.findDefaultResumeEdition({ tenant_id: TENANT, talent_id: TALENT });
      expect(def?.resume_edition_id).toBe(EDB);
      expect((await repo.findTalentResumeEditionById(EDA))?.lifecycle_status).toBe('active');
    });

    it('TALENT-INTEL-1 (TI-1D-C) — editions project their TalentDocument metadata + default marker; document lookup is idempotency boundary', async () => {
      const DOCA = '4c000000-0000-7000-8000-000000000001';
      const DOCB = '4c000000-0000-7000-8000-000000000002';
      const EDA = 'ec000000-0000-7000-8000-00000000000a';
      const EDB = 'ec000000-0000-7000-8000-00000000000b';
      const TAL = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaac';

      // Seed the real TalentDocuments the projection joins to (file_type /
      // ingestion_at are DERIVED from these, never stored on the edition).
      await repo.createTalentDocument({
        id: DOCA, talent_id: TAL, tenant_id: TENANT, uploaded_by_actor_id: ACTOR,
        uploaded_at: new Date('2026-07-01T00:00:00.000Z'), document_type: 'resume',
        filename: 'alan-general.pdf', file_storage_ref: 'k/a', mime_type: 'application/pdf',
        size_bytes: 1000, parse_status: 'parsed', consent_scope_at_upload: [],
        retention_policy: 'default', is_active: true,
      });
      await repo.createTalentDocument({
        id: DOCB, talent_id: TAL, tenant_id: TENANT, uploaded_by_actor_id: ACTOR,
        uploaded_at: new Date('2026-07-05T00:00:00.000Z'), document_type: 'resume',
        filename: 'alan-genai.docx', file_storage_ref: 'k/b',
        mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        size_bytes: 2000, parse_status: 'parsed', consent_scope_at_upload: [],
        retention_policy: 'default', is_active: true,
      });
      await repo.createTalentResumeEdition({
        id: EDA, tenant_id: TENANT, talent_id: TAL, talent_document_id: DOCA,
        content_hash: 'hash-a', purpose: 'GENERAL',
        created_at: new Date('2026-07-01T00:00:00.000Z'), created_by: ACTOR,
      });
      await repo.createTalentResumeEdition({
        id: EDB, tenant_id: TENANT, talent_id: TAL, talent_document_id: DOCB,
        content_hash: 'hash-b', purpose: 'CLIENT_SUBMITTAL', label: 'GenAI',
        created_at: new Date('2026-07-05T00:00:00.000Z'), created_by: ACTOR,
      });
      await repo.setDefaultResumeEdition({
        id: 'dc000000-0000-7000-8000-00000000000a', tenant_id: TENANT, talent_id: TAL,
        resume_edition_id: EDA, set_at: new Date(), set_by: ACTOR,
      });

      const rows = await repo.findResumeEditionsWithDocumentByTalent({
        tenant_id: TENANT, talent_id: TAL,
      });
      // Newest-first, but default (the OLDER EDA) is authoritative for presentation.
      expect(rows.map((r) => r.id)).toEqual([EDB, EDA]);
      const a = rows.find((r) => r.id === EDA)!;
      const b = rows.find((r) => r.id === EDB)!;
      expect(a.document_filename).toBe('alan-general.pdf');
      expect(a.document_mime_type).toBe('application/pdf');
      expect(a.document_uploaded_at).toEqual(new Date('2026-07-01T00:00:00.000Z'));
      expect(a.is_default).toBe(true); // the explicit default, NOT the newest
      expect(b.is_default).toBe(false);
      expect(b.document_filename).toBe('alan-genai.docx');

      // Idempotency boundary: a document has at most one edition.
      expect((await repo.findResumeEditionByDocumentId(DOCA))?.id).toBe(EDA);
      expect(await repo.findResumeEditionByDocumentId('4c000000-0000-7000-8000-0000000000ff')).toBeNull();
    });

    it('Requisition Talent Board (prototype-fidelity) — findResumeEditionsByIds selects exactly the requested ids (tenant-scoped), projects label/date/requisition_id; empty id set short-circuits', async () => {
      const DOCA = '4f000000-0000-7000-8000-000000000001';
      const DOCB = '4f000000-0000-7000-8000-000000000002';
      const DOCC = '4f000000-0000-7000-8000-000000000003';
      const EDA = 'ef000000-0000-7000-8000-00000000000a';
      const EDB = 'ef000000-0000-7000-8000-00000000000b';
      const EDC = 'ef000000-0000-7000-8000-00000000000c';
      const TAL = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaad';
      const REQ = 'bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbd';

      for (const [doc, name] of [
        [DOCA, 'a.pdf'],
        [DOCB, 'b.pdf'],
        [DOCC, 'c.pdf'],
      ] as const) {
        await repo.createTalentDocument({
          id: doc, talent_id: TAL, tenant_id: TENANT, uploaded_by_actor_id: ACTOR,
          uploaded_at: new Date('2026-08-01T00:00:00.000Z'), document_type: 'resume',
          filename: name, file_storage_ref: `k/${name}`, mime_type: 'application/pdf',
          size_bytes: 1000, parse_status: 'parsed', consent_scope_at_upload: [],
          retention_policy: 'default', is_active: true,
        });
      }
      // EDA — a GENERAL edition (no requisition). EDB — tailored FOR REQ (label set).
      await repo.createTalentResumeEdition({
        id: EDA, tenant_id: TENANT, talent_id: TAL, talent_document_id: DOCA,
        content_hash: 'h-a', purpose: 'GENERAL',
        created_at: new Date('2026-08-01T00:00:00.000Z'), created_by: ACTOR,
      });
      await repo.createTalentResumeEdition({
        id: EDB, tenant_id: TENANT, talent_id: TAL, talent_document_id: DOCB,
        content_hash: 'h-b', purpose: 'CLIENT_SUBMITTAL', label: 'Tailored for Acme',
        requisition_id: REQ,
        created_at: new Date('2026-08-05T00:00:00.000Z'), created_by: ACTOR,
      });
      // EDC — present in the tenant but NEVER requested (proves exact-id selection).
      await repo.createTalentResumeEdition({
        id: EDC, tenant_id: TENANT, talent_id: TAL, talent_document_id: DOCC,
        content_hash: 'h-c', purpose: 'GENERAL',
        created_at: new Date('2026-08-10T00:00:00.000Z'), created_by: ACTOR,
      });

      const rows = await repo.findResumeEditionsByIds({ tenant_id: TENANT, edition_ids: [EDA, EDB] });
      expect(rows.map((r) => r.id).sort()).toEqual([EDA, EDB].sort());
      const a = rows.find((r) => r.id === EDA)!;
      const b = rows.find((r) => r.id === EDB)!;
      expect(a.requisition_id).toBeNull();
      expect(a.document_filename).toBe('a.pdf');
      expect(b.label).toBe('Tailored for Acme');
      expect(b.requisition_id).toBe(REQ);
      expect(b.created_at).toEqual(new Date('2026-08-05T00:00:00.000Z'));

      // Tenant isolation — the same ids under a different tenant never leak.
      expect(await repo.findResumeEditionsByIds({ tenant_id: ACTOR, edition_ids: [EDA, EDB] })).toEqual([]);
      // Empty id set short-circuits to [] (no query, no per-id loop).
      expect(await repo.findResumeEditionsByIds({ tenant_id: TENANT, edition_ids: [] })).toEqual([]);
    });
  },
);

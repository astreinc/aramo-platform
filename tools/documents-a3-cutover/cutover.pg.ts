// A3-6 copy job — the Postgres adapter of CutoverStore. Runs as an operator/owner login that
// reaches `documents`, `ats_documents`, `sign`, `signature_routing`, `consent` and `subscription`
// (A3-5: no service login reaches all of them, by design). Every statement names its schema.
//
// Trigger handling:
//   - INSERT into ats_documents fires the recreated guards as for any writer:
//     trg_s2_guard_talent_write (DocumentAssociation / DocumentRequirement: refuses a TALENT row
//     naming an erased talent — the inventory counts those first and the copy refuses before
//     writing), document_artifact_document_invariant (revisions are copied before artifacts).
//     The DocumentEvent append-only rule fires on UPDATE / DELETE only; the copy only inserts.
//   - documents.TemplateVersion: the A3-2 immutability function admits exactly this job's
//     conversion (source_template_asset_id NULL -> value while source_artifact_id is set).
//   - sign.EnvelopeDocument: EnvelopeDocument_owned_only_check (NOT VALID) and
//     EnvelopeDocument_source_shape_check both pass the conversion UPDATE; the revision-touch
//     trigger bumps the envelope's revision (its ETag changes once, as for any document write).
//   - DELETE of documents.DocumentEvent: its append-only rule admits a delete ONLY under the S2
//     erasure authorization, which does not apply to a cut-over. The delete transaction therefore
//     disables `document_event_append_only` on documents.DocumentEvent for that transaction only,
//     re-enables it before COMMIT and asserts it is enabled (the SX-0 precedent,
//     tools/sign-sx0-cleanup RUNBOOK "Triggers"); any failure rolls the disable back with the
//     rest (Postgres DDL is transactional). Amendment A4-4 records this ruling and adds its
//     condition, enforced here: the switch happens only AFTER the check proved, under the locks
//     (sign."LegacyRenderRecord" included), that every row about to be deleted has its verified copy.
//   - INSERT into sign."LegacyRenderRecord" (A4-2): the archive's guard fires on UPDATE / DELETE /
//     TRUNCATE only; the copy only inserts (as the owner login, which owns the table). Each row is
//     to_jsonb(<the documents row>) with md5(to_jsonb(...)::text); the session runs in UTC so the
//     JSON text of a timestamptz is the same in --copy, --verify and --delete.

import { Client } from 'pg';

import {
  type ArchiveItem,
  type ArchiveRowState,
  type CutoverStore,
  CutoverRefusal,
  DELETE_ORDER,
  MOVING_TABLES,
  type MovingTable,
  OWNED_ONLY_CONSTRAINT,
  type RouteItem,
  type SourceSnapshot,
  type TableComparison,
  VALIDATE_CONSTRAINT_SQL,
} from './cutover.lib.js';

/** Columns common to documents.<T> and ats_documents.<T> (the A3-1 init migration: same columns). */
export const COMMON_COLUMNS: Record<MovingTable, readonly string[]> = {
  Document: ['id', 'tenant_id', 'document_type_id', 'template_version_id', 'title', 'status', 'execution_mode', 'current_revision_id', 'source_kind', 'created_by', 'created_at', 'prepared_at', 'execution_started_at', 'executed_at', 'voided_at', 'superseded_at'],
  DocumentRevision: ['id', 'tenant_id', 'document_id', 'revision_number', 'template_version_id', 'render_manifest', 'source_artifact_id', 'prepared_artifact_id', 'content_sha256', 'mime_type', 'byte_size', 'status', 'created_by', 'created_at', 'frozen_at'],
  DocumentArtifact: ['id', 'tenant_id', 'revision_id', 'document_id', 'artifact_role', 'storage_profile_id', 'storage_provider', 'storage_locator', 'provider_version_id', 'mime_type', 'byte_size', 'sha256', 'immutability_state', 'retention_class', 'retain_until', 'legal_hold', 'created_at', 'created_by'],
  DocumentEvent: ['id', 'tenant_id', 'document_id', 'revision_id', 'event_type', 'actor_type', 'actor_id', 'correlation_id', 'request_id', 'payload', 'occurred_at'],
  DocumentAssociation: ['id', 'tenant_id', 'document_id', 'resource_type', 'resource_id', 'relationship', 'created_at', 'created_by'],
  DocumentRequirement: ['id', 'tenant_id', 'document_type_id', 'resource_type', 'resource_id', 'relationship', 'status', 'satisfied_by_document_id', 'waived_by', 'waived_reason', 'waived_at', 'created_by', 'created_at', 'updated_at'],
  DocumentPacket: ['id', 'tenant_id', 'packet_type', 'title', 'status', 'created_by', 'created_at', 'completed_at'],
  DocumentPacketItem: ['id', 'tenant_id', 'packet_id', 'document_id', 'sequence', 'required', 'created_at'],
  IdempotencyKey: ['id', 'tenant_id', 'key', 'request_hash', 'response_status', 'response_body', 'created_at'],
  OutboxEvent: ['id', 'tenant_id', 'event_type', 'event_payload', 'created_at', 'published_at'],
};

const q = (c: string): string => `"${c}"`;
const src = (t: MovingTable): string => `"documents"."${t}"`;
const dst = (t: MovingTable): string => `"ats_documents"."${t}"`;

/** The INSERT … SELECT for one table (exported for the unit spec's shape checks). */
export function insertSql(t: MovingTable): string {
  const cols = COMMON_COLUMNS[t];
  if (t === 'Document') {
    // current_revision_id is linked after the revisions exist (circular FK, not deferrable).
    const sel = cols.map((c) => (c === 'current_revision_id' ? 'NULL::uuid' : `s.${q(c)}`));
    return `INSERT INTO ${dst(t)} (${[...cols, 'document_type_key', 'document_type_name'].map(q).join(', ')})
SELECT ${[...sel, 'ty."key"', 'ty."name"'].join(', ')}
  FROM ${src(t)} s JOIN "documents"."DocumentType" ty ON ty."id" = s."document_type_id"
 WHERE s."id" = ANY($1::uuid[])
ON CONFLICT DO NOTHING`;
  }
  if (t === 'DocumentRequirement') {
    return `INSERT INTO ${dst(t)} (${[...cols, 'document_type_key'].map(q).join(', ')})
SELECT ${[...cols.map((c) => `s.${q(c)}`), 'ty."key"'].join(', ')}
  FROM ${src(t)} s JOIN "documents"."DocumentType" ty ON ty."id" = s."document_type_id"
 WHERE s."id" = ANY($1::uuid[])
ON CONFLICT DO NOTHING`;
  }
  return `INSERT INTO ${dst(t)} (${cols.map(q).join(', ')})
SELECT ${cols.map((c) => `s.${q(c)}`).join(', ')} FROM ${src(t)} s WHERE s."id" = ANY($1::uuid[])
ON CONFLICT DO NOTHING`;
}

function compareSql(schema: 'documents' | 'ats_documents', t: MovingTable): string {
  const cols = COMMON_COLUMNS[t].map((c) => `x.${q(c)}`).join(', ');
  return `SELECT count(*)::int AS n,
       md5(coalesce(string_agg(r.t, '|' ORDER BY r.id), '')) AS h
  FROM (SELECT x."id" AS id, ROW(${cols})::text AS t FROM "${schema}"."${t}" x WHERE x."id" = ANY($1::uuid[])) r`;
}

/** A4-2 — the archive copy of one table's Sign-group rows: the whole row (JSONB), its md5, its references. */
export function archiveInsertSql(t: MovingTable): string {
  const time = t === 'DocumentEvent' ? 'occurred_at' : 'created_at';
  return `INSERT INTO "sign"."LegacyRenderRecord" ("id", "tenant_id", "legacy_table", "legacy_document_id", "envelope_document_id", "sign_object_key", "occurred_at", "row", "row_md5")
SELECT s."id", s."tenant_id", '${t}', m.legacy_document_id, m.envelope_document_id, m.sign_object_key, s."${time}", to_jsonb(s), md5(to_jsonb(s)::text)
  FROM ${src(t)} s
  JOIN unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::text[]) AS m(id, legacy_document_id, envelope_document_id, sign_object_key) ON m.id = s."id"
ON CONFLICT ("legacy_table", "id") DO NOTHING`;
}

/** A4-2 — each listed documents row next to its archive copy (verify and the locked delete check). */
export function archiveCompareSql(t: MovingTable): string {
  return `SELECT m.id::text AS id,
       CASE WHEN s."id" IS NULL THEN NULL ELSE md5(to_jsonb(s)::text) END AS live_md5,
       a."row_md5" AS row_md5,
       CASE WHEN a."id" IS NULL THEN NULL ELSE md5(a."row"::text) END AS stored_md5,
       a."legacy_document_id"::text AS legacy_document_id,
       a."envelope_document_id"::text AS envelope_document_id,
       a."sign_object_key" AS sign_object_key
  FROM unnest($1::uuid[]) AS m(id)
  LEFT JOIN ${src(t)} s ON s."id" = m.id
  LEFT JOIN "sign"."LegacyRenderRecord" a ON a."legacy_table" = '${t}' AND a."id" = m.id
 ORDER BY m.id`;
}

const UUID_RE = `'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'`;

export class PgCutoverStore implements CutoverStore {
  private outerOpen = false;

  constructor(
    private readonly db: Client,
    /** dry run: everything runs inside ONE transaction the caller rolls back. */
    private readonly outer: boolean,
  ) {}

  static async connect(url: string, outer: boolean): Promise<PgCutoverStore> {
    const db = new Client({ connectionString: url, application_name: 'aramo-documents-a3-cutover' });
    await db.connect();
    // A4-2 — the archive's row text (to_jsonb of a timestamptz) depends on the session time zone.
    await db.query(`SET TIME ZONE 'UTC'`);
    const s = new PgCutoverStore(db, outer);
    if (outer) {
      await db.query('BEGIN');
      s.outerOpen = true;
    }
    return s;
  }

  async close(): Promise<void> {
    try {
      if (this.outerOpen) await this.db.query('ROLLBACK');
    } finally {
      this.outerOpen = false;
      await this.db.end();
    }
  }

  private async rows<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await this.db.query(sql, params)).rows as T[];
  }

  async snapshot(): Promise<SourceSnapshot> {
    const iso = (d: unknown): string => (d instanceof Date ? d.toISOString() : String(d));
    const artifacts = await this.rows<Record<string, unknown>>(
      `SELECT id, tenant_id, document_id, revision_id, artifact_role, storage_locator, byte_size, sha256, mime_type, created_at, created_by
         FROM "documents"."DocumentArtifact" ORDER BY id`,
    );
    const ed = await this.rows<Record<string, unknown>>(
      `SELECT d.id, d.tenant_id, d.envelope_id, d.ordinal, d.source_mode, d.document_ref, d.document_revision_ref,
              d.source_object_key, d.source_sha256, d.byte_size, d.content_type, e.source_application,
              (e.purge_state IS NOT DISTINCT FROM 'EXECUTED') AS purged
         FROM "sign"."EnvelopeDocument" d JOIN "sign"."SignatureEnvelope" e ON e.id = d.envelope_id
        ORDER BY d.id`,
    );
    const erased = await this.rows<{ n: number }>(
      `SELECT ((SELECT count(*) FROM "documents"."DocumentAssociation" a
                 WHERE a.resource_type = 'TALENT'
                   AND EXISTS (SELECT 1 FROM "consent"."TalentErasureRun" r WHERE r.record_ids @> ARRAY[a.resource_id]))
             + (SELECT count(*) FROM "documents"."DocumentRequirement" q
                 WHERE q.resource_type = 'TALENT'
                   AND EXISTS (SELECT 1 FROM "consent"."TalentErasureRun" r WHERE r.record_ids @> ARRAY[q.resource_id])))::int AS n`,
    );
    const capacity = await this.rows<{ n: number }>(
      `SELECT count(*)::int AS n FROM "subscription"."CapacityUsage" WHERE state = 'ACTIVE' AND ref LIKE 'sign:object:esign/source/%'`,
    );
    return {
      documents: await this.rows(`SELECT id, tenant_id FROM "documents"."Document" ORDER BY id`),
      revisions: await this.rows(`SELECT id, document_id FROM "documents"."DocumentRevision" ORDER BY id`),
      artifacts: artifacts.map((a) => ({
        id: String(a['id']),
        tenant_id: String(a['tenant_id']),
        document_id: String(a['document_id']),
        revision_id: String(a['revision_id']),
        artifact_role: String(a['artifact_role']),
        storage_locator: String(a['storage_locator']),
        byte_size: Number(a['byte_size']),
        sha256: String(a['sha256']),
        mime_type: String(a['mime_type']),
        created_at: iso(a['created_at']),
        created_by: String(a['created_by']),
      })),
      events: await this.rows(`SELECT id, document_id FROM "documents"."DocumentEvent" ORDER BY id`),
      associations: await this.rows(`SELECT id, document_id FROM "documents"."DocumentAssociation" ORDER BY id`),
      requirements: await this.rows(`SELECT id, satisfied_by_document_id FROM "documents"."DocumentRequirement" ORDER BY id`),
      packets: await this.rows(`SELECT id FROM "documents"."DocumentPacket" ORDER BY id`),
      packetItems: await this.rows(`SELECT id, document_id FROM "documents"."DocumentPacketItem" ORDER BY id`),
      idempotencyKeys: await this.rows(
        `SELECT id, key,
                CASE WHEN jsonb_typeof(response_body) = 'object' AND (response_body->>'document_id') ~ ${UUID_RE}
                     THEN lower(response_body->>'document_id') END AS response_document_id
           FROM "documents"."IdempotencyKey" ORDER BY id`,
      ),
      outboxEvents: await this.rows(
        `SELECT id,
                CASE WHEN jsonb_typeof(event_payload) = 'object' AND (event_payload->>'document_id') ~ ${UUID_RE}
                     THEN lower(event_payload->>'document_id') END AS document_id
           FROM "documents"."OutboxEvent" ORDER BY id`,
      ),
      envelopeDocuments: ed.map((e) => ({
        id: String(e['id']),
        tenant_id: String(e['tenant_id']),
        envelope_id: String(e['envelope_id']),
        ordinal: Number(e['ordinal']),
        source_application: String(e['source_application']),
        source_mode: String(e['source_mode']),
        document_ref: e['document_ref'] === null ? null : String(e['document_ref']),
        document_revision_ref: e['document_revision_ref'] === null ? null : String(e['document_revision_ref']),
        source_object_key: e['source_object_key'] === null ? null : String(e['source_object_key']),
        source_sha256: String(e['source_sha256']),
        byte_size: e['byte_size'] === null ? null : Number(e['byte_size']),
        content_type: e['content_type'] === null ? null : String(e['content_type']),
        purged: e['purged'] === true,
      })),
      templateAssets: (
        await this.rows<Record<string, unknown>>(
          `SELECT id, 'TENANT' AS owner, storage_locator AS key, sha256, NULL::int AS byte_size, mime_type FROM "documents"."TemplateAsset"
           UNION ALL
           SELECT id, 'PLATFORM' AS owner, storage_key AS key, sha256, byte_size, mime AS mime_type FROM "documents"."PlatformTemplateAsset"
           ORDER BY id`,
        )
      ).map((t) => ({
        id: String(t['id']),
        owner: t['owner'] === 'PLATFORM' ? ('PLATFORM' as const) : ('TENANT' as const),
        key: String(t['key']),
        sha256: String(t['sha256']),
        byte_size: t['byte_size'] === null ? null : Number(t['byte_size']),
        mime_type: String(t['mime_type']),
      })),
      sourceConversions: await this.rows(
        `SELECT id AS template_version_id, source_artifact_id, source_template_asset_id
           FROM "documents"."TemplateVersion" WHERE source_artifact_id IS NOT NULL ORDER BY id`,
      ),
      routes: (
        await this.rows<{ r: string }>(
          `SELECT tenant_id::text || ':' || provider_envelope_ref AS r FROM "signature_routing"."SignatureRequestRoute" WHERE provider = 'aramo_sign'`,
        )
      ).map((x) => x.r),
      erasedTalentRefs: erased[0]?.n ?? 0,
      capacityRefsOnLegacyKeys: capacity[0]?.n ?? 0,
      archived: (await this.rows<{ k: string }>(`SELECT legacy_table || ':' || id::text AS k FROM "sign"."LegacyRenderRecord" ORDER BY 1`)).map((x) => x.k),
    };
  }

  async unit<T>(fn: () => Promise<T>): Promise<T> {
    if (this.outer) return fn();
    await this.db.query('BEGIN');
    try {
      const out = await fn();
      await this.db.query('COMMIT');
      return out;
    } catch (e) {
      await this.db.query('ROLLBACK');
      throw e;
    }
  }

  async copiedIds(table: MovingTable, ids: string[]): Promise<Set<string>> {
    const out = new Set<string>();
    for (let i = 0; i < ids.length; i += 5000) {
      const r = await this.rows<{ id: string }>(`SELECT id FROM ${dst(table)} WHERE id = ANY($1::uuid[])`, [ids.slice(i, i + 5000)]);
      for (const x of r) out.add(x.id);
    }
    return out;
  }

  async insertRows(table: MovingTable, ids: string[]): Promise<number> {
    if (ids.length === 0) return 0;
    return (await this.db.query(insertSql(table), [ids])).rowCount ?? 0;
  }

  async linkCurrentRevisions(documentIds: string[]): Promise<number> {
    if (documentIds.length === 0) return 0;
    const r = await this.db.query(
      `UPDATE "ats_documents"."Document" t SET current_revision_id = s.current_revision_id
         FROM "documents"."Document" s
        WHERE t.id = s.id AND t.id = ANY($1::uuid[]) AND t.current_revision_id IS DISTINCT FROM s.current_revision_id`,
      [documentIds],
    );
    return r.rowCount ?? 0;
  }

  async convertSourceArtifact(i: { template_version_id: string; source_artifact_id: string; asset_id: string; tenant_id: string; key: string; sha256: string; mime_type: string; created_by: string }): Promise<boolean> {
    // Lock the version first: the asset row is written only while the version is still unconverted.
    const v = await this.rows<{ id: string }>(
      `SELECT id FROM "documents"."TemplateVersion"
        WHERE id = $1 AND source_artifact_id = $2 AND source_template_asset_id IS NULL FOR UPDATE`,
      [i.template_version_id, i.source_artifact_id],
    );
    if (v.length === 0) return false;
    await this.db.query(
      `INSERT INTO "documents"."TemplateAsset" (id, tenant_id, asset_kind, sha256, mime_type, storage_provider, storage_locator, name, created_by)
       VALUES ($1, $2, 'SOURCE_PDF', $3, $4, 'aramo-s3', $5, $6, $7)`,
      [i.asset_id, i.tenant_id, i.sha256, i.mime_type, i.key, `source-${i.template_version_id}.pdf`, i.created_by],
    );
    const u = await this.db.query(
      `UPDATE "documents"."TemplateVersion" SET source_template_asset_id = $2
        WHERE id = $1 AND source_template_asset_id IS NULL AND source_artifact_id = $3`,
      [i.template_version_id, i.asset_id, i.source_artifact_id],
    );
    if (u.rowCount !== 1) throw new Error(`TemplateVersion ${i.template_version_id} conversion updated ${u.rowCount} row(s)`);
    return true;
  }

  async convertEnvelopeDocument(i: { id: string; key: string; byte_size: number | null; content_type: string; old_key: string | null }): Promise<boolean> {
    const r =
      i.old_key === null
        ? await this.db.query(
            `UPDATE "sign"."EnvelopeDocument"
                SET source_mode = 'OWNED', source_object_key = $2, byte_size = $3, content_type = $4
              WHERE id = $1 AND source_mode = 'CORE_REF'`,
            [i.id, i.key, i.byte_size, i.content_type],
          )
        : await this.db.query(`UPDATE "sign"."EnvelopeDocument" SET source_object_key = $2 WHERE id = $1 AND source_object_key = $3`, [i.id, i.key, i.old_key]);
    return (r.rowCount ?? 0) === 1;
  }

  async insertRoute(i: RouteItem): Promise<boolean> {
    const r = await this.db.query(
      `INSERT INTO "signature_routing"."SignatureRequestRoute" (id, tenant_id, document_id, document_revision_id, provider, provider_envelope_ref)
       VALUES (gen_random_uuid(), $1, $2, $3, 'aramo_sign', $4)
       ON CONFLICT DO NOTHING`,
      [i.tenant_id, i.document_id, i.document_revision_id, i.envelope_id],
    );
    return (r.rowCount ?? 0) === 1;
  }

  async compareCopied(table: MovingTable, ids: string[]): Promise<TableComparison> {
    const s = (await this.rows<{ n: number; h: string }>(compareSql('documents', table), [ids]))[0];
    const t = (await this.rows<{ n: number; h: string }>(compareSql('ats_documents', table), [ids]))[0];
    return { source_rows: s?.n ?? 0, target_rows: t?.n ?? 0, source_md5: s?.h ?? '', target_md5: t?.h ?? '' };
  }

  async typeKeyMismatches(): Promise<number> {
    const r = await this.rows<{ n: number }>(
      `SELECT ((SELECT count(*) FROM "ats_documents"."Document" a JOIN "documents"."DocumentType" ty ON ty.id = a.document_type_id
                 WHERE a.document_type_key IS DISTINCT FROM ty.key OR a.document_type_name IS DISTINCT FROM ty.name)
             + (SELECT count(*) FROM "ats_documents"."DocumentRequirement" a JOIN "documents"."DocumentType" ty ON ty.id = a.document_type_id
                 WHERE a.document_type_key IS DISTINCT FROM ty.key)
             + (SELECT count(*) FROM "ats_documents"."Document" a
                 WHERE NOT EXISTS (SELECT 1 FROM "documents"."DocumentType" ty WHERE ty.id = a.document_type_id)))::int AS n`,
    );
    return r[0]?.n ?? 0;
  }

  async validateOwnedOnly(): Promise<{ ok: boolean; error: string | null }> {
    const c = await this.rows<{ convalidated: boolean }>(
      `SELECT c.convalidated FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'sign' AND t.relname = 'EnvelopeDocument' AND c.conname = $1`,
      [OWNED_ONLY_CONSTRAINT],
    );
    if (c.length === 0) return { ok: false, error: `constraint ${OWNED_ONLY_CONSTRAINT} not found (migration 20261214180000 not applied)` };
    if (c[0]?.convalidated === true) return { ok: true, error: null };
    try {
      await this.unit(() => this.db.query(VALIDATE_CONSTRAINT_SQL));
      return { ok: true, error: null };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async atsReferencedKeys(keys: string[]): Promise<Set<string>> {
    if (keys.length === 0) return new Set();
    const r = await this.rows<{ k: string }>(`SELECT DISTINCT storage_locator AS k FROM "ats_documents"."DocumentArtifact" WHERE storage_locator = ANY($1::text[])`, [keys]);
    return new Set(r.map((x) => x.k));
  }

  async insertArchiveRows(table: MovingTable, items: ArchiveItem[]): Promise<number> {
    if (items.length === 0) return 0;
    const r = await this.db.query(archiveInsertSql(table), [
      items.map((i) => i.id),
      items.map((i) => i.legacy_document_id),
      items.map((i) => i.envelope_document_id),
      items.map((i) => i.sign_object_key),
    ]);
    return r.rowCount ?? 0;
  }

  async compareArchived(table: MovingTable, ids: string[]): Promise<ArchiveRowState[]> {
    const out: ArchiveRowState[] = [];
    for (let i = 0; i < ids.length; i += 5000) {
      out.push(...(await this.rows<ArchiveRowState>(archiveCompareSql(table), [ids.slice(i, i + 5000)])));
    }
    return out;
  }

  async lockedDelete(
    check: (s: SourceSnapshot, archived: (table: MovingTable, ids: string[]) => Promise<ArchiveRowState[]>) => Promise<void>,
    rows: Record<MovingTable, string[]>,
  ): Promise<Record<MovingTable, number>> {
    if (this.outer) throw new CutoverRefusal('BAD_ARGUMENT', 'delete never runs inside the dry-run transaction');
    const out = Object.fromEntries(MOVING_TABLES.map((t) => [t, 0])) as Record<MovingTable, number>;
    await this.db.query('BEGIN');
    try {
      await this.db.query(`LOCK TABLE ${MOVING_TABLES.map(src).join(', ')} IN EXCLUSIVE MODE`);
      await this.db.query(`LOCK TABLE "sign"."EnvelopeDocument" IN SHARE MODE`);
      // A4-4 — no erasure or purge may remove an archive row between the check and COMMIT.
      await this.db.query(`LOCK TABLE "sign"."LegacyRenderRecord" IN SHARE MODE`);
      await check(await this.snapshot(), (t, ids) => this.compareArchived(t, ids));
      await this.db.query(`ALTER TABLE "documents"."DocumentEvent" DISABLE TRIGGER document_event_append_only`);
      for (const t of DELETE_ORDER) {
        const ids = rows[t];
        if (t === 'DocumentRevision' && rows.Document.length > 0) {
          // Document.current_revision_id points at a revision (ON DELETE SET NULL would also do it; explicit is clearer).
          await this.db.query(`UPDATE "documents"."Document" SET current_revision_id = NULL WHERE id = ANY($1::uuid[]) AND current_revision_id IS NOT NULL`, [rows.Document]);
        }
        if (ids.length === 0) continue;
        out[t] = (await this.db.query(`DELETE FROM ${src(t)} WHERE id = ANY($1::uuid[])`, [ids])).rowCount ?? 0;
        if (out[t] !== ids.length) throw new Error(`documents.${t}: deleted ${out[t]} of ${ids.length}`);
      }
      await this.db.query(`ALTER TABLE "documents"."DocumentEvent" ENABLE TRIGGER document_event_append_only`);
      const trg = await this.rows<{ tgenabled: string }>(
        `SELECT tgenabled FROM pg_trigger WHERE tgname = 'document_event_append_only' AND tgrelid = '"documents"."DocumentEvent"'::regclass`,
      );
      if (trg[0]?.tgenabled !== 'O') throw new Error('document_event_append_only is not enabled after the delete');
      for (const t of MOVING_TABLES) {
        const left = await this.rows<{ n: number }>(`SELECT count(*)::int AS n FROM ${src(t)}`);
        if ((left[0]?.n ?? -1) !== 0) throw new Error(`documents.${t} still holds ${left[0]?.n} row(s) after the delete`);
      }
      await this.db.query('COMMIT');
      return out;
    } catch (e) {
      await this.db.query('ROLLBACK');
      throw e;
    }
  }
}

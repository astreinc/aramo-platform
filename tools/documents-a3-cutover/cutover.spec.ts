// A3-6 copy job — unit spec with in-memory fakes (no database, no S3). The SQL of cutover.pg.ts is
// exercised only against a real database (the production dry run); here: the classifier, the
// orchestration (order, resumability, idempotence), sha-mismatch handling, the verify record and
// the delete gate.
//   npx vitest run --root tools/documents-a3-cutover   (also: nx test documents-a3-cutover)

import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  type ArchiveItem,
  type ArchiveRowState,
  type ArtifactRow,
  type BucketRole,
  type CutoverStore,
  CutoverRefusal,
  DELETE_ENV,
  type EnvelopeDocumentRow,
  MOVING_TABLES,
  type MovingTable,
  type ObjectPort,
  type RouteItem,
  type SourceSnapshot,
  type TemplateAssetRow,
  type VerifyRecord,
  RECORD_VERSION,
  assertDeleteAuthorized,
  buildInventory,
  canonicalJson,
  classify,
  digest,
  makeRecord,
  runCopy,
  runDelete,
  runVerify,
  signPlan,
  sourceSideState,
} from './cutover.lib.js';
import { COMMON_COLUMNS, archiveCompareSql, archiveInsertSql, insertSql } from './cutover.pg.js';
import { loadBucketConfigs } from './cutover.s3.js';
import { parseArgs, scriptArgs } from './cutover.js';

const u = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const md5 = (v: unknown): string => createHash('md5').update(canonicalJson(v)).digest('hex');
const T = u(1);
type Row = Record<string, unknown> & { id: string };

// ── Fakes ──

class FakeObjects implements ObjectPort {
  buckets: Record<BucketRole, Map<string, Buffer>> = { ats: new Map(), documents: new Map(), sign: new Map() };
  meta = new Map<string, string>();
  calls = 0;
  async head(b: BucketRole, k: string): Promise<{ sha256: string | null; source: string | null } | null> {
    this.calls += 1;
    const v = this.buckets[b].get(k);
    return v === undefined ? null : { sha256: sha(v), source: this.meta.get(`${b}:${k}`) ?? null };
  }
  async get(b: BucketRole, k: string): Promise<Buffer | null> {
    this.calls += 1;
    return this.buckets[b].get(k) ?? null;
  }
  async put(b: BucketRole, k: string, body: Buffer, _ct: string, _sha: string, source: string): Promise<void> {
    this.calls += 1;
    this.buckets[b].set(k, body);
    this.meta.set(`${b}:${k}`, source);
  }
  async delete(b: BucketRole, k: string): Promise<void> {
    this.calls += 1;
    this.buckets[b].delete(k);
  }
}

interface World {
  source: Record<MovingTable, Map<string, Row>>;
  ats: Record<MovingTable, Map<string, Row>>;
  envelopeDocs: EnvelopeDocumentRow[];
  templateAssets: TemplateAssetRow[];
  versions: Map<string, { source_artifact_id: string; source_template_asset_id: string | null }>;
  routes: RouteItem[];
  erased: number;
  /** A4: sign."LegacyRenderRecord", keyed `${legacy_table}:${id}`. */
  archive: Map<string, { item: ArchiveItem; row: Row; row_md5: string }>;
}

function emptyTables(): Record<MovingTable, Map<string, Row>> {
  return Object.fromEntries(MOVING_TABLES.map((t) => [t, new Map()])) as Record<MovingTable, Map<string, Row>>;
}

class FakeStore implements CutoverStore {
  units = 0;
  /** Throw inside the Nth unit (after its writes) to simulate a crash; the unit is rolled back. */
  crashAtUnit: number | null = null;
  constructor(public w: World) {}

  async snapshot(): Promise<SourceSnapshot> {
    const s = this.w.source;
    const list = (t: MovingTable): Row[] => [...s[t].values()];
    return {
      documents: list('Document').map((r) => ({ id: r.id, tenant_id: String(r['tenant_id']) })),
      revisions: list('DocumentRevision').map((r) => ({ id: r.id, document_id: String(r['document_id']) })),
      artifacts: list('DocumentArtifact') as unknown as ArtifactRow[],
      events: list('DocumentEvent').map((r) => ({ id: r.id, document_id: String(r['document_id']) })),
      associations: list('DocumentAssociation').map((r) => ({ id: r.id, document_id: String(r['document_id']) })),
      requirements: list('DocumentRequirement').map((r) => ({ id: r.id, satisfied_by_document_id: (r['satisfied_by_document_id'] as string | null) ?? null })),
      packets: list('DocumentPacket').map((r) => ({ id: r.id })),
      packetItems: list('DocumentPacketItem').map((r) => ({ id: r.id, document_id: String(r['document_id']) })),
      idempotencyKeys: list('IdempotencyKey').map((r) => ({ id: r.id, key: String(r['key']), response_document_id: (r['response_document_id'] as string | null) ?? null })),
      outboxEvents: list('OutboxEvent').map((r) => ({ id: r.id, document_id: (r['document_id'] as string | null) ?? null })),
      envelopeDocuments: this.w.envelopeDocs.map((e) => ({ ...e })),
      templateAssets: this.w.templateAssets.map((t) => ({ ...t })),
      sourceConversions: [...this.w.versions.entries()].map(([id, v]) => ({ template_version_id: id, ...v })),
      routes: this.w.routes.map((r) => `${r.tenant_id}:${r.envelope_id}`),
      erasedTalentRefs: this.w.erased,
      capacityRefsOnLegacyKeys: 0,
      archived: [...this.w.archive.keys()].sort(),
    };
  }

  async unit<X>(fn: () => Promise<X>): Promise<X> {
    this.units += 1;
    const before = structuredClone(this.w);
    try {
      const out = await fn();
      if (this.crashAtUnit !== null && this.units === this.crashAtUnit) throw new Error('simulated crash');
      return out;
    } catch (e) {
      this.w = before;
      throw e;
    }
  }

  async copiedIds(t: MovingTable, ids: string[]): Promise<Set<string>> {
    return new Set(ids.filter((id) => this.w.ats[t].has(id)));
  }

  async insertRows(t: MovingTable, ids: string[]): Promise<number> {
    let n = 0;
    for (const id of ids) {
      const r = this.w.source[t].get(id);
      if (r === undefined || this.w.ats[t].has(id)) continue;
      this.w.ats[t].set(id, t === 'Document' ? { ...r, current_revision_id: null } : { ...r });
      n += 1;
    }
    return n;
  }

  async linkCurrentRevisions(ids: string[]): Promise<number> {
    let n = 0;
    for (const id of ids) {
      const t = this.w.ats.Document.get(id);
      const s = this.w.source.Document.get(id);
      if (t !== undefined && s !== undefined && t['current_revision_id'] !== s['current_revision_id']) {
        t['current_revision_id'] = s['current_revision_id'];
        n += 1;
      }
    }
    return n;
  }

  async convertSourceArtifact(i: { template_version_id: string; source_artifact_id: string; asset_id: string; tenant_id: string; key: string; sha256: string; mime_type: string }): Promise<boolean> {
    const v = this.w.versions.get(i.template_version_id);
    if (v === undefined || v.source_template_asset_id !== null || v.source_artifact_id !== i.source_artifact_id) return false;
    this.w.templateAssets.push({ id: i.asset_id, owner: 'TENANT', key: i.key, sha256: i.sha256, byte_size: null, mime_type: i.mime_type });
    v.source_template_asset_id = i.asset_id;
    return true;
  }

  async convertEnvelopeDocument(i: { id: string; key: string; byte_size: number | null; content_type: string; old_key: string | null }): Promise<boolean> {
    const e = this.w.envelopeDocs.find((x) => x.id === i.id);
    if (e === undefined) return false;
    if (i.old_key === null) {
      if (e.source_mode !== 'CORE_REF') return false;
      Object.assign(e, { source_mode: 'OWNED', source_object_key: i.key, byte_size: i.byte_size, content_type: i.content_type });
      return true;
    }
    if (e.source_object_key !== i.old_key) return false;
    e.source_object_key = i.key;
    return true;
  }

  async insertRoute(i: RouteItem): Promise<boolean> {
    if (this.w.routes.some((r) => r.tenant_id === i.tenant_id && r.envelope_id === i.envelope_id)) return false;
    this.w.routes.push(i);
    return true;
  }

  async compareCopied(t: MovingTable, ids: string[]): Promise<{ source_rows: number; target_rows: number; source_md5: string; target_md5: string }> {
    const pick = (m: Map<string, Row>): Row[] => ids.filter((id) => m.has(id)).map((id) => m.get(id) as Row);
    const s = pick(this.w.source[t]);
    const a = pick(this.w.ats[t]);
    return { source_rows: s.length, target_rows: a.length, source_md5: digest(s), target_md5: digest(a) };
  }

  async typeKeyMismatches(): Promise<number> {
    return 0;
  }

  async validateOwnedOnly(): Promise<{ ok: boolean; error: string | null }> {
    const bad = this.w.envelopeDocs.some((e) => e.source_mode !== 'OWNED');
    return { ok: !bad, error: bad ? 'check constraint is violated by some row' : null };
  }

  async atsReferencedKeys(keys: string[]): Promise<Set<string>> {
    const refs = new Set([...this.w.ats.DocumentArtifact.values()].map((r) => String(r['storage_locator'])));
    return new Set(keys.filter((k) => refs.has(k)));
  }

  async insertArchiveRows(t: MovingTable, items: ArchiveItem[]): Promise<number> {
    let n = 0;
    for (const item of items) {
      const r = this.w.source[t].get(item.id);
      const k = `${t}:${item.id}`;
      if (r === undefined || this.w.archive.has(k)) continue;
      const row = structuredClone(r);
      this.w.archive.set(k, { item: { ...item }, row, row_md5: md5(row) });
      n += 1;
    }
    return n;
  }

  async compareArchived(t: MovingTable, ids: string[]): Promise<ArchiveRowState[]> {
    return ids.map((id) => {
      const live = this.w.source[t].get(id);
      const a = this.w.archive.get(`${t}:${id}`);
      return {
        id,
        live_md5: live === undefined ? null : md5(live),
        row_md5: a?.row_md5 ?? null,
        stored_md5: a === undefined ? null : md5(a.row),
        legacy_document_id: a?.item.legacy_document_id ?? null,
        envelope_document_id: a?.item.envelope_document_id ?? null,
        sign_object_key: a?.item.sign_object_key ?? null,
      };
    });
  }

  async lockedDelete(
    check: (s: SourceSnapshot, archived: (t: MovingTable, ids: string[]) => Promise<ArchiveRowState[]>) => Promise<void>,
    rows: Record<MovingTable, string[]>,
  ): Promise<Record<MovingTable, number>> {
    await check(await this.snapshot(), (t, ids) => this.compareArchived(t, ids));
    const out = {} as Record<MovingTable, number>;
    for (const t of MOVING_TABLES) {
      out[t] = rows[t].filter((id) => this.w.source[t].delete(id)).length;
    }
    return out;
  }
}

// ── Fixture ──
// D1 ATS RTR (association, requirement, packet, client idempotency key, outbox), sent through an
// 'aramo-ats' CORE_REF envelope with NO route; D2 a Sign template render (sign-template-render:
// key, no envelope); D3 a Sign render on an 'aramo-sign' CORE_REF envelope; ED4 a legacy OWNED
// esign/source row; ED5 already OWNED in the Sign bucket; two template assets; one TemplateVersion
// with a legacy source_artifact_id (A1).

const BYTES: Record<string, Buffer> = { A1: Buffer.from('%PDF ats rtr'), A2: Buffer.from('%PDF sign render 2'), A3: Buffer.from('%PDF sign render 3'), L4: Buffer.from('%PDF legacy owned'), S5: Buffer.from('%PDF owned'), TA: Buffer.from('png'), PA: Buffer.from('%PDF form') };
const KEY = {
  A1: `documents/${T}/${u(11)}/rendered/a1.pdf`,
  A2: `documents/${T}/${u(12)}/rendered/a2.pdf`,
  A3: `documents/${T}/${u(13)}/rendered/a3.pdf`,
  L4: `esign/source/${T}/${u(104)}/${u(204)}`,
  S5: `tenants/${T}/envelopes/${u(105)}/source/${u(205)}`,
  TA: `documents/${T}/template-assets/logo/${sha(Buffer.from('png'))}.png`,
  PA: `documents/platform/template-assets/${u(70)}/${sha(Buffer.from('%PDF form'))}.pdf`,
};

function artifact(id: number, doc: number, rev: number, k: keyof typeof KEY): Row {
  const b = BYTES[k] as Buffer;
  return { id: u(id), tenant_id: T, document_id: u(doc), revision_id: u(rev), artifact_role: 'RENDERED_UNSIGNED', storage_locator: KEY[k], byte_size: b.length, sha256: sha(b), mime_type: 'application/pdf', created_at: '2026-12-01T00:00:00.000Z', created_by: u(2) };
}

function envelopeDoc(id: number, env: number, app: string, mode: string, ref: { doc?: number; rev?: number; key?: string }, sha256: string, purged = false): EnvelopeDocumentRow {
  return {
    id: u(id), tenant_id: T, envelope_id: u(env), ordinal: 0, source_application: app, source_mode: mode,
    document_ref: ref.doc !== undefined ? u(ref.doc) : null, document_revision_ref: ref.rev !== undefined ? u(ref.rev) : null,
    source_object_key: ref.key ?? null, source_sha256: sha256, byte_size: ref.key !== undefined ? 10 : null, content_type: ref.key !== undefined ? 'application/pdf' : null, purged,
  };
}

function world(): { w: World; objects: FakeObjects } {
  const source = emptyTables();
  const put = (t: MovingTable, r: Row): void => void source[t].set(r.id, r);
  for (const [d, r] of [[11, 21], [12, 22], [13, 23]] as const) {
    put('Document', { id: u(d), tenant_id: T, current_revision_id: u(r) });
    put('DocumentRevision', { id: u(r), document_id: u(d) });
    put('DocumentEvent', { id: u(d + 300), document_id: u(d) });
  }
  put('DocumentArtifact', artifact(31, 11, 21, 'A1'));
  put('DocumentArtifact', artifact(32, 12, 22, 'A2'));
  put('DocumentArtifact', artifact(33, 13, 23, 'A3'));
  put('DocumentAssociation', { id: u(41), document_id: u(11) });
  put('DocumentRequirement', { id: u(42), satisfied_by_document_id: u(11) });
  put('DocumentPacket', { id: u(43) });
  put('DocumentPacketItem', { id: u(44), document_id: u(11) });
  put('IdempotencyKey', { id: u(51), key: 'client-key-1', response_document_id: u(11) });
  put('IdempotencyKey', { id: u(52), key: 'sign-template-render:abc', response_document_id: u(12) });
  put('OutboxEvent', { id: u(61), document_id: u(11) });
  put('OutboxEvent', { id: u(62), document_id: u(12) });
  put('OutboxEvent', { id: u(63), document_id: null });
  const w: World = {
    source,
    ats: emptyTables(),
    envelopeDocs: [
      envelopeDoc(201, 101, 'aramo-ats', 'CORE_REF', { doc: 11, rev: 21 }, sha(BYTES.A1 as Buffer)),
      envelopeDoc(203, 103, 'aramo-sign', 'CORE_REF', { doc: 13, rev: 23 }, sha(BYTES.A3 as Buffer)),
      envelopeDoc(204, 104, 'aramo-sign', 'OWNED', { key: KEY.L4 }, sha(BYTES.L4 as Buffer)),
      envelopeDoc(205, 105, 'aramo-sign', 'OWNED', { key: KEY.S5 }, sha(BYTES.S5 as Buffer)),
    ],
    templateAssets: [
      { id: u(71), owner: 'TENANT', key: KEY.TA, sha256: sha(BYTES.TA as Buffer), byte_size: null, mime_type: 'image/png' },
      { id: u(72), owner: 'PLATFORM', key: KEY.PA, sha256: sha(BYTES.PA as Buffer), byte_size: (BYTES.PA as Buffer).length, mime_type: 'application/pdf' },
    ],
    versions: new Map([[u(81), { source_artifact_id: u(31), source_template_asset_id: null }]]),
    routes: [],
    erased: 0,
    archive: new Map(),
  };
  const objects = new FakeObjects();
  for (const k of ['A1', 'A2', 'A3', 'L4', 'TA', 'PA'] as const) objects.buckets.ats.set(KEY[k], BYTES[k] as Buffer);
  objects.buckets.sign.set(KEY.S5, BYTES.S5 as Buffer);
  return { w, objects };
}

const COPY = { dryRun: false, pageSize: 1 };

// ── Specs ──

describe('A3-6 classifier', () => {
  it('sign-template-render keys and aramo-sign CORE_REF make SIGN; aramo-ats CORE_REF stays ATS; children follow', async () => {
    const { w } = world();
    const c = classify(await new FakeStore(w).snapshot());
    expect([...c.signDocuments].sort()).toEqual([u(12), u(13)]);
    expect(c.rows.Document).toEqual({ ats: [u(11)], sign: [u(12), u(13)] });
    expect(c.rows.DocumentRevision).toEqual({ ats: [u(21)], sign: [u(22), u(23)] });
    expect(c.rows.DocumentArtifact).toEqual({ ats: [u(31)], sign: [u(32), u(33)] });
    expect(c.rows.IdempotencyKey).toEqual({ ats: [u(51)], sign: [u(52)] });
    expect(c.rows.OutboxEvent).toEqual({ ats: [u(61), u(63)], sign: [u(62)] });
    expect(c.rows.DocumentRequirement.ats).toEqual([u(42)]);
    expect(c.rows.DocumentPacketItem.ats).toEqual([u(44)]);
    expect(c.conflicts).toEqual([]);
  });

  it('an aramo-sign CORE_REF found only through its revision ref still makes the document SIGN', async () => {
    const { w } = world();
    const e = w.envelopeDocs.find((x) => x.id === u(203)) as EnvelopeDocumentRow;
    e.document_ref = u(999); // not a documents row
    expect([...classify(await new FakeStore(w).snapshot()).signDocuments]).toContain(u(13));
  });

  it('a prefixed key whose stored response names no document is SIGN-class itself and marks nothing', async () => {
    const { w } = world();
    w.source.IdempotencyKey.set(u(53), { id: u(53), key: 'sign-template-render:zzz', response_document_id: null });
    const c = classify(await new FakeStore(w).snapshot());
    expect(c.rows.IdempotencyKey.sign).toContain(u(53));
    expect(c.rows.Document.ats).toEqual([u(11)]);
  });

  it('mixed: a document that is both an ATS record and an aramo-sign render is a CONFLICT and the copy refuses', async () => {
    const { w, objects } = world();
    w.envelopeDocs.push(envelopeDoc(209, 109, 'aramo-sign', 'CORE_REF', { doc: 11, rev: 21 }, sha(BYTES.A1 as Buffer)));
    const store = new FakeStore(w);
    const c = classify(await store.snapshot());
    expect(c.conflicts.map((x) => x.reason).sort()).toEqual([
      'SIGN_DOCUMENT_HAS_ASSOCIATION',
      'SIGN_DOCUMENT_IN_PACKET',
      'SIGN_DOCUMENT_REFERENCED_BY_aramo-ats',
      'SIGN_DOCUMENT_SATISFIES_REQUIREMENT',
    ]);
    await expect(runCopy(store, objects, COPY)).rejects.toMatchObject({ code: 'CLASSIFICATION_CONFLICT' });
    expect(store.units).toBe(0);
  });

  it('an erased-talent reference refuses the copy before any write (the S2 guard would refuse the insert)', async () => {
    const { w, objects } = world();
    w.erased = 1;
    const store = new FakeStore(w);
    await expect(runCopy(store, objects, COPY)).rejects.toMatchObject({ code: 'ERASED_TALENT_REFERENCE' });
    expect(store.units).toBe(0);
  });
});

describe('A3-6 inventory and plans', () => {
  it('counts per class, Sign actions, routes missing and bytes per destination bucket', async () => {
    const { w } = world();
    const inv = buildInventory(await new FakeStore(w).snapshot());
    expect(inv.tables.Document).toEqual({ ats: 1, sign: 2 });
    expect(inv.sign_envelope_documents.core_ref_by_origin).toEqual({ 'aramo-ats': 1, 'aramo-sign': 1 });
    expect(inv.sign_envelope_documents.legacy_owned).toBe(1);
    expect(inv.sign_envelope_documents.by_action).toEqual({ COPY_CONVERT: 2, COPY_REKEY: 1, DONE: 1 });
    expect(inv.routes_missing).toBe(1);
    expect(inv.source_artifact_conversions_pending).toBe(1);
    // A3-3's three envelope sources + A4-3's never-enveloped render (D2's A2) + A4-3a's enveloped file (D3's A3).
    expect(inv.destination.sign.objects).toBe(5);
    expect(inv.destination.documents).toEqual({ objects: 3, bytes: (BYTES.PA as Buffer).length + (BYTES.A1 as Buffer).length, bytes_unknown: 1 });
  });

  it('maps CORE_REF to tenants/<t>/envelopes/<e>/source/<envelope_document_id> and legacy keys to the same object id', async () => {
    const { w } = world();
    const p = signPlan(await new FakeStore(w).snapshot());
    expect(p.find((i) => i.envelope_document_id === u(201))?.to?.key).toBe(`tenants/${T}/envelopes/${u(101)}/source/${u(201)}`);
    expect(p.find((i) => i.envelope_document_id === u(204))?.to?.key).toBe(`tenants/${T}/envelopes/${u(104)}/source/${u(204)}`);
  });

  it('a purged envelope is converted without re-introducing its bytes', async () => {
    const { w, objects } = world();
    (w.envelopeDocs.find((x) => x.id === u(203)) as EnvelopeDocumentRow).purged = true;
    const store = new FakeStore(w);
    await runCopy(store, objects, COPY);
    expect(objects.buckets.sign.has(`tenants/${T}/envelopes/${u(103)}/source/${u(203)}`)).toBe(false);
    expect(store.w.envelopeDocs.find((x) => x.id === u(203))?.source_mode).toBe('OWNED');
    const rec = await runVerify(store, objects);
    expect(rec.body.checks.find((k) => k.name === 'sign_objects_sha256')).toMatchObject({ ok: true, detail: { purged_absent: 1 } });
  });
});

describe('A3-6 dry run', () => {
  it('reads and writes no object and prints the object plan', async () => {
    const { w } = world();
    const r = await runCopy(new FakeStore(w), null, { dryRun: true, pageSize: 500 });
    expect(r.mode).toBe('dry-run');
    expect(r.rows_inserted.Document).toBe(1);
    expect(r.object_plan?.map((o) => o.kind).sort()).toEqual(['sign_legacy_render', 'sign_legacy_render', 'sign_source', 'sign_source', 'sign_source', 'source_conversion', 'template_asset', 'template_asset']);
    expect(r.object_plan?.find((o) => o.id === u(201))).toMatchObject({ from: { bucket: 'ats', key: KEY.A1 }, to: { bucket: 'sign' }, expected_sha256: sha(BYTES.A1 as Buffer) });
  });

  it('copy without buckets is refused', async () => {
    const { w } = world();
    await expect(runCopy(new FakeStore(w), null, COPY)).rejects.toBeInstanceOf(CutoverRefusal);
  });
});

describe('A3-6 copy: resumable and idempotent', () => {
  it('an interrupted copy resumes without duplicates, and a second full run is a no-op', async () => {
    const { w, objects } = world();
    const store = new FakeStore(w);
    store.crashAtUnit = 5;
    await expect(runCopy(store, objects, COPY)).rejects.toThrow('simulated crash');
    const partial = store.w.ats.Document.size + store.w.ats.DocumentRevision.size;
    expect(partial).toBeGreaterThan(0);

    store.crashAtUnit = null;
    const second = await runCopy(store, objects, COPY);
    expect(second.failures).toEqual([]);
    for (const t of MOVING_TABLES) {
      expect(store.w.ats[t].size).toBe(classify(await store.snapshot()).rows[t].ats.length);
    }
    expect(store.w.ats.Document.get(u(11))?.['current_revision_id']).toBe(u(21));
    expect(store.w.routes).toEqual([{ tenant_id: T, envelope_id: u(101), document_id: u(11), document_revision_id: u(21) }]);
    expect(store.w.envelopeDocs.every((e) => e.source_mode === 'OWNED' && (e.source_object_key ?? '').startsWith('tenants/'))).toBe(true);
    expect(objects.buckets.sign.get(`tenants/${T}/envelopes/${u(101)}/source/${u(201)}`)).toEqual(BYTES.A1);
    expect(objects.buckets.documents.get(KEY.TA)).toEqual(BYTES.TA);
    expect(store.w.versions.get(u(81))?.source_template_asset_id).not.toBeNull();
    const assetsAfterSecond = store.w.templateAssets.length;

    const third = await runCopy(store, objects, COPY);
    expect(Object.values(third.rows_inserted).every((n) => n === 0)).toBe(true);
    expect(third.current_revision_links).toBe(0);
    expect(third.routes_inserted).toBe(0);
    expect(third.sign).toEqual({ already_owned: 4 });
    expect(third.source_conversions).toEqual({ DONE: 1 });
    expect(third.template_assets).toEqual({ skipped_same_sha: 3 });
    expect(third.legacy_renders).toEqual({ skipped_same_sha: 2 });
    expect(Object.values(third.archive_rows_inserted).every((n) => n === 0)).toBe(true);
    expect(store.w.templateAssets.length).toBe(assetsAfterSecond);
    expect(third.failures).toEqual([]);
  });

  it('a Sign source whose bytes do not hash to source_sha256 is not copied or converted, and verify fails', async () => {
    const { w, objects } = world();
    objects.buckets.ats.set(KEY.A3, Buffer.from('tampered'));
    const store = new FakeStore(w);
    const r = await runCopy(store, objects, COPY);
    // A4-3a: the same file's archive copy refuses the bad bytes too.
    expect(r.failures).toEqual([{ kind: 'sign_legacy_render', id: u(33), outcome: 'sha_mismatch' }, { kind: 'sign', id: u(203), outcome: 'sha_mismatch' }]);
    expect(store.w.envelopeDocs.find((e) => e.id === u(203))?.source_mode).toBe('CORE_REF');
    expect(objects.buckets.sign.has(`tenants/${T}/envelopes/${u(103)}/source/${u(203)}`)).toBe(false);
    const rec = await runVerify(store, objects);
    expect(rec.body.passed).toBe(false);
    expect(rec.body.checks.find((k) => k.name === 'sign_core_ref_rows')).toMatchObject({ ok: false, detail: 1 });
    expect(rec.body.checks.find((k) => k.name === 'validate_owned_only_constraint')?.ok).toBe(false);
  });
});

describe('A3-6 verify record and the delete gate', () => {
  async function verified(): Promise<{ store: FakeStore; objects: FakeObjects; rec: VerifyRecord }> {
    const { w, objects } = world();
    const store = new FakeStore(w);
    await runCopy(store, objects, COPY);
    const rec = await runVerify(store, objects, new Date('2026-12-14T00:00:00Z'));
    return { store, objects, rec };
  }

  it('verify passes after a full copy and records the delete plan (ATS-class artifacts are never in it)', async () => {
    const { rec } = await verified();
    expect(rec.body.passed).toBe(true);
    expect(rec.record_sha256).toBe(digest(rec.body));
    const keys = rec.body.delete_plan.objects.map((o) => o.key).sort();
    expect(keys).toEqual([KEY.A2, KEY.A3, KEY.TA, KEY.PA, KEY.L4].sort());
    expect(keys).not.toContain(KEY.A1);
    expect(rec.body.delete_plan.rows.Document).toBe(3);
    // The SOURCE_PDF asset this job created lives only in the documents bucket: never planned for the ATS bucket.
    expect(rec.body.delete_plan.template_assets_left_in_ats_bucket).toBe(1);
  });

  it('refuses with no verify record', async () => {
    const { store } = await verified();
    expect(() => assertDeleteAuthorized({ record: null, liveInventoryDigest: 'x', env: {} })).toThrow(/NO_VERIFY_RECORD/);
    await expect(runDelete(store, new FakeObjects(), null, {})).rejects.toMatchObject({ code: 'NO_VERIFY_RECORD' });
  });

  it('refuses a record that did not pass, or was edited', async () => {
    const { store, rec } = await verified();
    const live = digest(sourceSideState(await store.snapshot()));
    const failed = makeRecord({ ...rec.body, passed: false });
    expect(() => assertDeleteAuthorized({ record: failed, liveInventoryDigest: live, env: { [DELETE_ENV]: rec.body.run_id } })).toThrow(/VERIFY_NOT_PASSED/);
    const edited: VerifyRecord = { ...rec, body: { ...rec.body, run_id: u(999) } };
    expect(() => assertDeleteAuthorized({ record: edited, liveInventoryDigest: live, env: { [DELETE_ENV]: u(999) } })).toThrow(/RECORD_INVALID/);
  });

  it('refuses a stale digest (a documents row changed after verify)', async () => {
    const { store, objects, rec } = await verified();
    store.w.source.DocumentEvent.set(u(399), { id: u(399), document_id: u(11) });
    await expect(runDelete(store, objects, rec, { [DELETE_ENV]: rec.body.run_id })).rejects.toMatchObject({ code: 'STALE_INVENTORY' });
    expect(store.w.source.Document.size).toBe(3);
  });

  it('refuses without the env authorization naming the run id', async () => {
    const { store, objects, rec } = await verified();
    await expect(runDelete(store, objects, rec, {})).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' });
    await expect(runDelete(store, objects, rec, { [DELETE_ENV]: u(1234) })).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' });
    expect(store.w.source.Document.size).toBe(3);
    expect(objects.buckets.ats.has(KEY.A2)).toBe(true);
  });

  it('with all three present: deletes every documents row and only the moved objects', async () => {
    const { store, objects, rec } = await verified();
    // The new services run between verify and delete: an ATS-side change does not stale the record.
    store.w.ats.DocumentEvent.set(u(500), { id: u(500), document_id: u(11) });
    const r = await runDelete(store, objects, rec, { [DELETE_ENV]: rec.body.run_id });
    for (const t of MOVING_TABLES) expect(store.w.source[t].size).toBe(0);
    expect(r.rows_deleted.Document).toBe(3);
    expect(r.phase).toBe('rows_and_objects');
    expect(r.objects).toEqual({ requested: 5, deleted: 5, already_absent: 0, skipped: [] });
    expect(objects.buckets.ats.has(KEY.A1)).toBe(true); // ATS-class render stays in the ATS bucket
    for (const k of [KEY.A2, KEY.A3, KEY.TA, KEY.PA, KEY.L4]) expect(objects.buckets.ats.has(k)).toBe(false);
    // Four envelope sources + the copies of both Sign-group files (A4-3, A4-3a); every Sign-group row is archived.
    expect(objects.buckets.sign.size).toBe(6);
    expect(store.w.archive.size).toBe(10);
  });

  it('an interrupted delete resumes its object half only (the rows are already gone)', async () => {
    const { store, objects, rec } = await verified();
    const realDelete = objects.delete.bind(objects);
    let n = 0;
    objects.delete = async (b, k) => {
      n += 1;
      if (n === 3) throw new Error('network');
      return realDelete(b, k);
    };
    await expect(runDelete(store, objects, rec, { [DELETE_ENV]: rec.body.run_id })).rejects.toThrow('network');
    for (const t of MOVING_TABLES) expect(store.w.source[t].size).toBe(0);
    objects.delete = realDelete;
    const again = await runDelete(store, objects, rec, { [DELETE_ENV]: rec.body.run_id });
    expect(again.phase).toBe('objects_only');
    expect(again.rows_deleted.Document).toBe(0);
    expect(again.objects).toMatchObject({ requested: 5, deleted: 3, already_absent: 2, skipped: [] });
    for (const k of [KEY.A2, KEY.A3, KEY.TA, KEY.PA, KEY.L4]) expect(objects.buckets.ats.has(k)).toBe(false);
  });

  it('never deletes an object whose copy has gone missing', async () => {
    const { store, objects, rec } = await verified();
    objects.buckets.documents.delete(KEY.TA);
    const r = await runDelete(store, objects, rec, { [DELETE_ENV]: rec.body.run_id });
    expect(r.objects.skipped).toEqual([{ key: KEY.TA, reason: 'COPY_NOT_PRESENT' }]);
    expect(objects.buckets.ats.has(KEY.TA)).toBe(true);
  });
});

// ── Amendment A4: the Sign group is archived in sign."LegacyRenderRecord", never deleted without a copy ──

const LEGACY_A2 = `tenants/${T}/legacy-renders/${u(12)}/${u(32)}`;
const LEGACY_A3 = `tenants/${T}/legacy-renders/${u(13)}/${u(33)}`;

describe('A4-2 / A4-3 the Sign group is archived (D-1, D-2, D-4)', () => {
  it('inventory and dry run report the Sign-group rows per table, the archive rows to write and the render objects', async () => {
    const { w } = world();
    const inv = buildInventory(await new FakeStore(w).snapshot());
    expect(inv.sign_group_archive).toEqual({
      rows: { Document: 2, DocumentRevision: 2, DocumentArtifact: 2, DocumentEvent: 2, DocumentAssociation: 0, DocumentRequirement: 0, DocumentPacket: 0, DocumentPacketItem: 0, IdempotencyKey: 1, OutboxEvent: 1 },
      rows_total: 10,
      already_archived: 0,
      to_write: 10,
      legacy_render_objects: 2,
      legacy_render_bytes: (BYTES.A2 as Buffer).length + (BYTES.A3 as Buffer).length,
      legacy_render_objects_enveloped: 1,
      legacy_render_purged_no_copy: 0,
    });
    const r = await runCopy(new FakeStore(w), null, { dryRun: true, pageSize: 500 });
    expect(Object.values(r.archive_rows_inserted).reduce((a, b) => a + b, 0)).toBe(10);
    expect(r.object_plan?.find((o) => o.kind === 'sign_legacy_render')).toEqual({ kind: 'sign_legacy_render', id: u(32), from: { bucket: 'ats', key: KEY.A2 }, to: { bucket: 'sign', key: LEGACY_A2 }, byte_size: (BYTES.A2 as Buffer).length, expected_sha256: sha(BYTES.A2 as Buffer) });
  });

  it('--copy archives every Sign-group row whole, with its document / envelope references, and copies every Sign-group file', async () => {
    const { w, objects } = world();
    const store = new FakeStore(w);
    const r = await runCopy(store, objects, COPY);
    expect(r.failures).toEqual([]);
    expect(r.legacy_renders).toEqual({ copied: 2 });
    const a = (t: MovingTable, n: number) => store.w.archive.get(`${t}:${u(n)}`);
    expect(store.w.archive.size).toBe(10);
    for (const [k, v] of store.w.archive) {
      const [t, id] = k.split(':') as [MovingTable, string];
      expect(v.row).toEqual(store.w.source[t].get(id)); // the whole row, unchanged
      expect(v.row_md5).toBe(md5(store.w.source[t].get(id)));
    }
    // D2: never enveloped (sign-template-render key only); D3: referenced by aramo-sign envelope document 203.
    expect(a('Document', 12)?.item).toMatchObject({ legacy_document_id: u(12), envelope_document_id: null, sign_object_key: null });
    expect(a('DocumentArtifact', 32)?.item).toMatchObject({ legacy_document_id: u(12), envelope_document_id: null, sign_object_key: LEGACY_A2 });
    expect(a('DocumentEvent', 313)?.item).toMatchObject({ legacy_document_id: u(13), envelope_document_id: u(203), sign_object_key: null });
    // A4-3a: the enveloped document's file is copied too, and its archive row references the copy.
    expect(a('DocumentArtifact', 33)?.item).toMatchObject({ legacy_document_id: u(13), envelope_document_id: u(203), sign_object_key: LEGACY_A3 });
    expect(a('IdempotencyKey', 52)?.item).toMatchObject({ legacy_document_id: u(12), envelope_document_id: null }); // D-4
    expect(a('OutboxEvent', 62)?.item).toMatchObject({ legacy_document_id: u(12) });
    // No ATS-group row is archived; no Sign-group row went to ats_documents.
    expect(store.w.archive.has(`Document:${u(11)}`)).toBe(false);
    expect(store.w.ats.Document.has(u(12))).toBe(false);
    expect(objects.buckets.sign.get(LEGACY_A2)).toEqual(BYTES.A2);
    expect(objects.buckets.sign.get(LEGACY_A3)).toEqual(BYTES.A3);
    expect(objects.meta.get(`sign:${LEGACY_A2}`)).toBe(`ats:${KEY.A2}`);
  });

  it('resume after a partial archive: no duplicate, the rest is written, a further run is a no-op', async () => {
    const { w, objects } = world();
    const store = new FakeStore(w);
    // Units: the ATS rows and current-revision links take the first ones (page size 1); crash inside the archive phase.
    const s0 = await store.snapshot();
    const c0 = classify(s0);
    const atsRowUnits = MOVING_TABLES.reduce((n, t) => n + c0.rows[t].ats.length, 0) + c0.rows.Document.ats.length; // + current-revision links
    store.crashAtUnit = atsRowUnits + 4;
    await expect(runCopy(store, objects, COPY)).rejects.toThrow('simulated crash');
    expect(store.w.archive.size).toBe(3);
    store.crashAtUnit = null;
    const second = await runCopy(store, objects, COPY);
    expect(Object.values(second.archive_rows_already_present).reduce((a, b) => a + b, 0)).toBe(3);
    expect(Object.values(second.archive_rows_inserted).reduce((a, b) => a + b, 0)).toBe(7);
    expect(store.w.archive.size).toBe(10);
    const third = await runCopy(store, objects, COPY);
    expect(Object.values(third.archive_rows_inserted).every((n) => n === 0)).toBe(true);
    expect(Object.values(third.archive_rows_already_present).reduce((a, b) => a + b, 0)).toBe(10);
  });
});

describe('A4-2 / A4-4 verify and the delete gate', () => {
  async function copied(): Promise<{ store: FakeStore; objects: FakeObjects }> {
    const { w, objects } = world();
    const store = new FakeStore(w);
    await runCopy(store, objects, COPY);
    return { store, objects };
  }
  const check = (rec: VerifyRecord, name: string) => rec.body.checks.find((k) => k.name === name);

  it('verify passes with sign_group_archived (counts per table) and sign_legacy_render_objects; the record is version 3', async () => {
    const { store, objects } = await copied();
    const rec = await runVerify(store, objects);
    expect(rec.body.passed).toBe(true);
    expect(rec.body.version).toBe(RECORD_VERSION);
    expect(check(rec, 'sign_group_archived')).toMatchObject({ ok: true, detail: { DocumentEvent: { sign_group: 2, archived: 2, missing: [], mismatched: [] }, IdempotencyKey: { sign_group: 1, archived: 1 } } });
    expect(check(rec, 'sign_legacy_render_objects')).toEqual({ name: 'sign_legacy_render_objects', ok: true, detail: { checked: 2, enveloped: 1, purged_no_copy: 0, bad: [] } });
    expect(rec.body.delete_plan.objects.find((o) => o.key === KEY.A3)).toEqual({ key: KEY.A3, reason: 'SIGN_LEGACY_RENDER', copy: { bucket: 'sign', key: LEGACY_A3 }, copy_sha256: sha(BYTES.A3 as Buffer) });
    expect(rec.body.delete_plan.objects.find((o) => o.key === KEY.A2)).toEqual({ key: KEY.A2, reason: 'SIGN_LEGACY_RENDER', copy: { bucket: 'sign', key: LEGACY_A2 }, copy_sha256: sha(BYTES.A2 as Buffer) });
  });

  it('verify fails on ONE missing archive row', async () => {
    const { store, objects } = await copied();
    store.w.archive.delete(`DocumentEvent:${u(312)}`);
    const rec = await runVerify(store, objects);
    expect(rec.body.passed).toBe(false);
    expect(check(rec, 'sign_group_archived')).toMatchObject({ ok: false, detail: { DocumentEvent: { sign_group: 2, archived: 1, missing: [u(312)] } } });
    expect(check(rec, 'validate_owned_only_constraint')?.ok).toBe(false);
  });

  it('verify fails on ONE changed archive row (stored row, row_md5, or a reference)', async () => {
    for (const change of [
      (st: FakeStore) => void ((st.w.archive.get(`Document:${u(12)}`) as { row: Row }).row['title'] = 'changed'),
      (st: FakeStore) => void ((st.w.archive.get(`IdempotencyKey:${u(52)}`) as { row_md5: string }).row_md5 = '0'.repeat(32)),
      (st: FakeStore) => void ((st.w.archive.get(`DocumentArtifact:${u(32)}`) as { item: ArchiveItem }).item.sign_object_key = null),
      // the live documents row changed after the copy
      (st: FakeStore) => void ((st.w.source.OutboxEvent.get(u(62)) as Row)['published_at'] = '2026-12-14T00:00:00.000Z'),
    ]) {
      const { store, objects } = await copied();
      change(store);
      const rec = await runVerify(store, objects);
      const mismatched = Object.values(check(rec, 'sign_group_archived')?.detail as Record<string, { mismatched: string[] }>).flatMap((d) => d.mismatched);
      expect([rec.body.passed, mismatched.length]).toEqual([false, 1]);
    }
  });

  it('verify fails when the never-enveloped render copy is missing or different in the Sign bucket', async () => {
    const { store, objects } = await copied();
    objects.buckets.sign.set(LEGACY_A2, Buffer.from('other'));
    const rec = await runVerify(store, objects);
    expect(check(rec, 'sign_legacy_render_objects')).toMatchObject({ ok: false, detail: { checked: 2, bad: [{ id: u(32), outcome: 'sha_mismatch' }] } });
    objects.buckets.sign.delete(LEGACY_A2);
    expect(check(await runVerify(store, objects), 'sign_legacy_render_objects')).toMatchObject({ ok: false, detail: { bad: [{ id: u(32), outcome: 'missing' }] } });
  });

  it('delete refuses a record without a passed sign_group_archived, and an A3 (version 1) record; nothing changes', async () => {
    const { store, objects } = await copied();
    const rec = await runVerify(store, objects);
    const env = { [DELETE_ENV]: rec.body.run_id };
    const live = digest(sourceSideState(await store.snapshot()));
    const without = makeRecord({ ...rec.body, checks: rec.body.checks.filter((k) => k.name !== 'sign_group_archived') });
    expect(() => assertDeleteAuthorized({ record: without, liveInventoryDigest: live, env })).toThrow(/SIGN_GROUP_NOT_ARCHIVED/);
    const failedCheck = makeRecord({ ...rec.body, checks: rec.body.checks.map((k) => (k.name === 'sign_group_archived' ? { ...k, ok: false } : k)) });
    await expect(runDelete(store, objects, failedCheck, env)).rejects.toMatchObject({ code: 'SIGN_GROUP_NOT_ARCHIVED' });
    const noRenders = makeRecord({ ...rec.body, checks: rec.body.checks.filter((k) => k.name !== 'sign_legacy_render_objects') });
    expect(() => assertDeleteAuthorized({ record: noRenders, liveInventoryDigest: live, env })).toThrow(/SIGN_GROUP_NOT_ARCHIVED/);
    const v1 = makeRecord({ ...rec.body, version: 1 as never });
    expect(() => assertDeleteAuthorized({ record: v1, liveInventoryDigest: live, env })).toThrow(/RECORD_VERSION/);
    expect(store.w.source.Document.size).toBe(3);
    expect(objects.buckets.ats.has(KEY.A2)).toBe(true);
  });

  it('delete refuses under its locks when an archive row went after verify (STALE_ARCHIVE); nothing is deleted', async () => {
    const { store, objects } = await copied();
    const rec = await runVerify(store, objects);
    // e.g. a Sign erasure between verify and delete removed one archived replay cache.
    store.w.archive.delete(`IdempotencyKey:${u(52)}`);
    await expect(runDelete(store, objects, rec, { [DELETE_ENV]: rec.body.run_id })).rejects.toMatchObject({ code: 'SIGN_GROUP_NOT_ARCHIVED' });
    expect(store.w.source.IdempotencyKey.size).toBe(2);
    expect(store.w.source.DocumentEvent.size).toBe(3);
    expect(objects.buckets.ats.has(KEY.A2)).toBe(true);
  });

  it('after the delete every deleted row has a verified copy: ATS group in ats_documents, Sign group in the archive', async () => {
    const { store, objects } = await copied();
    const before = structuredClone(store.w.source);
    const rec = await runVerify(store, objects);
    const r = await runDelete(store, objects, rec, { [DELETE_ENV]: rec.body.run_id });
    expect(r.objects.skipped).toEqual([]);
    for (const t of MOVING_TABLES) {
      expect(store.w.source[t].size).toBe(0);
      for (const [id, row] of before[t]) {
        const copy = store.w.ats[t].get(id) ?? store.w.archive.get(`${t}:${id}`)?.row;
        expect(copy, `${t} ${id}`).toBeDefined();
        if (store.w.ats[t].has(id)) continue;
        expect(copy).toEqual(row);
      }
    }
  });

  it('never deletes a never-enveloped render whose Sign copy does not hash to the recorded sha256 (no stored checksum: downloaded and hashed)', async () => {
    const { store, objects } = await copied();
    const rec = await runVerify(store, objects);
    // S3 holds no full-object checksum for the copy: head answers sha256 null.
    const realHead = objects.head.bind(objects);
    objects.head = async (b, k) => {
      const h = await realHead(b, k);
      return h === null || k !== LEGACY_A2 ? h : { ...h, sha256: null };
    };
    objects.buckets.sign.set(LEGACY_A2, Buffer.from('replaced after verify'));
    const r = await runDelete(store, objects, rec, { [DELETE_ENV]: rec.body.run_id });
    expect(r.objects.skipped).toEqual([{ key: KEY.A2, reason: 'COPY_NOT_PRESENT' }]);
    expect(objects.buckets.ats.has(KEY.A2)).toBe(true);
    // Restored copy (still no stored checksum): the re-run (objects half) deletes it.
    objects.buckets.sign.set(LEGACY_A2, BYTES.A2 as Buffer);
    const again = await runDelete(store, objects, rec, { [DELETE_ENV]: rec.body.run_id });
    expect(again.phase).toBe('objects_only');
    expect(objects.buckets.ats.has(KEY.A2)).toBe(false);
  });
});

// ── Amendment A4 v1.1 (A4-3a): every other Sign-group file is copied too ──

describe('A4-3a every Sign-group file has a verified Sign copy before the delete', () => {
  const PREVIEW = Buffer.from('png preview of the sign render 3');
  const PREVIEW_KEY = `documents/${T}/${u(13)}/preview/p.png`;
  const LEGACY_P = `tenants/${T}/legacy-renders/${u(13)}/${u(34)}`;
  // D3 (enveloped by aramo-sign 203) also carries a preview: not the envelope's source, any other role.
  function withPreview(): { w: World; objects: FakeObjects } {
    const { w, objects } = world();
    w.source.DocumentArtifact.set(u(34), { id: u(34), tenant_id: T, document_id: u(13), revision_id: u(23), artifact_role: 'PREVIEW', storage_locator: PREVIEW_KEY, byte_size: PREVIEW.length, sha256: sha(PREVIEW), mime_type: 'image/png', created_at: '2026-12-01T00:00:00.000Z', created_by: u(2) });
    objects.buckets.ats.set(PREVIEW_KEY, PREVIEW);
    return { w, objects };
  }
  const check = (rec: VerifyRecord, name: string) => rec.body.checks.find((k) => k.name === name);

  it('an enveloped document\'s other file is copied under the tenant, referenced by its archive row, proven by sha256 and only then deleted', async () => {
    const { w, objects } = withPreview();
    const store = new FakeStore(w);
    const inv = buildInventory(await store.snapshot());
    expect(inv.sign_group_archive).toMatchObject({ legacy_render_objects: 3, legacy_render_objects_enveloped: 2, legacy_render_purged_no_copy: 0 });
    const r = await runCopy(store, objects, COPY);
    expect(r.failures).toEqual([]);
    expect(objects.buckets.sign.get(LEGACY_P)).toEqual(PREVIEW);
    expect(objects.meta.get(`sign:${LEGACY_P}`)).toBe(`ats:${PREVIEW_KEY}`);
    expect(store.w.archive.get(`DocumentArtifact:${u(34)}`)?.item).toMatchObject({ envelope_document_id: u(203), sign_object_key: LEGACY_P });
    const rec = await runVerify(store, objects);
    expect(rec.body.passed).toBe(true);
    expect(check(rec, 'sign_legacy_render_objects')).toMatchObject({ ok: true, detail: { checked: 3, enveloped: 2, purged_no_copy: 0 } });
    expect(rec.body.delete_plan.objects.find((o) => o.key === PREVIEW_KEY)).toEqual({ key: PREVIEW_KEY, reason: 'SIGN_LEGACY_RENDER', copy: { bucket: 'sign', key: LEGACY_P }, copy_sha256: sha(PREVIEW) });
    // No Sign-group object is planned without a copy.
    expect(rec.body.delete_plan.objects.filter((o) => o.copy === null)).toEqual([]);
    const d = await runDelete(store, objects, rec, { [DELETE_ENV]: rec.body.run_id });
    expect(d.objects.skipped).toEqual([]);
    expect(objects.buckets.ats.has(PREVIEW_KEY)).toBe(false);
    expect(objects.buckets.sign.get(LEGACY_P)).toEqual(PREVIEW);
  });

  it('verify fails, and delete keeps the ATS object, when an enveloped file\'s copy is missing or different', async () => {
    const { w, objects } = withPreview();
    const store = new FakeStore(w);
    await runCopy(store, objects, COPY);
    objects.buckets.sign.delete(LEGACY_P);
    const bad = await runVerify(store, objects);
    expect(bad.body.passed).toBe(false);
    expect(check(bad, 'sign_legacy_render_objects')).toMatchObject({ ok: false, detail: { bad: [{ id: u(34), outcome: 'missing' }] } });
    // A passed record, then the copy changes before the delete: the object stays.
    objects.buckets.sign.set(LEGACY_P, PREVIEW);
    const rec = await runVerify(store, objects);
    objects.buckets.sign.set(LEGACY_P, Buffer.from('replaced after verify'));
    const d = await runDelete(store, objects, rec, { [DELETE_ENV]: rec.body.run_id });
    expect(d.objects.skipped).toEqual([{ key: PREVIEW_KEY, reason: 'COPY_NOT_PRESENT' }]);
    expect(objects.buckets.ats.has(PREVIEW_KEY)).toBe(true);
  });

  it('a file of an envelope Sign already purged is never re-introduced: no copy, no key, counted as purged, deleted as A3 did', async () => {
    const { w, objects } = withPreview();
    (w.envelopeDocs.find((x) => x.id === u(203)) as EnvelopeDocumentRow).purged = true;
    const store = new FakeStore(w);
    expect(buildInventory(await store.snapshot()).sign_group_archive).toMatchObject({ legacy_render_objects: 1, legacy_render_objects_enveloped: 0, legacy_render_purged_no_copy: 2 });
    const r = await runCopy(store, objects, COPY);
    expect(r.failures).toEqual([]);
    expect(objects.buckets.sign.has(LEGACY_P)).toBe(false);
    expect(objects.buckets.sign.has(LEGACY_A3)).toBe(false);
    expect(store.w.archive.get(`DocumentArtifact:${u(34)}`)?.item).toMatchObject({ envelope_document_id: u(203), sign_object_key: null });
    const rec = await runVerify(store, objects);
    expect(rec.body.passed).toBe(true);
    expect(check(rec, 'sign_legacy_render_objects')).toMatchObject({ ok: true, detail: { checked: 1, enveloped: 0, purged_no_copy: 2, bad: [] } });
    expect(rec.body.delete_plan.objects.filter((o) => o.reason === 'SIGN_PURGED').map((o) => o.key).sort()).toEqual([KEY.A3, PREVIEW_KEY].sort());
    await runDelete(store, objects, rec, { [DELETE_ENV]: rec.body.run_id });
    expect(objects.buckets.ats.has(PREVIEW_KEY)).toBe(false);
    expect(objects.buckets.sign.has(LEGACY_P)).toBe(false);
  });

  it('Sign purges the envelope after the copy: the archive row keeps its key (append-only), verify accepts it, the copy is not re-made', async () => {
    const { w, objects } = withPreview();
    const store = new FakeStore(w);
    await runCopy(store, objects, COPY);
    // The retention purge runs between copy and verify: the copies go with the envelope's objects.
    (store.w.envelopeDocs.find((x) => x.id === u(203)) as EnvelopeDocumentRow).purged = true;
    objects.buckets.sign.delete(LEGACY_P);
    objects.buckets.sign.delete(LEGACY_A3);
    const again = await runCopy(store, objects, COPY);
    expect(again.failures).toEqual([]);
    expect(objects.buckets.sign.has(LEGACY_P)).toBe(false);
    const rec = await runVerify(store, objects);
    expect(rec.body.passed).toBe(true);
    expect(store.w.archive.get(`DocumentArtifact:${u(34)}`)?.item.sign_object_key).toBe(LEGACY_P);
    expect(rec.body.delete_plan.objects.find((o) => o.key === PREVIEW_KEY)?.reason).toBe('SIGN_PURGED');
  });

  it('an A4 v1.0 (version 2) verify record is refused: it carries no copy of an enveloped document\'s files', async () => {
    const { w, objects } = withPreview();
    const store = new FakeStore(w);
    await runCopy(store, objects, COPY);
    const rec = await runVerify(store, objects);
    expect(rec.body.version).toBe(3);
    const v2 = makeRecord({ ...rec.body, version: 2 as never });
    await expect(runDelete(store, objects, v2, { [DELETE_ENV]: rec.body.run_id })).rejects.toMatchObject({ code: 'RECORD_VERSION' });
    expect(store.w.source.Document.size).toBe(3);
    expect(objects.buckets.ats.has(PREVIEW_KEY)).toBe(true);
  });
});

describe('A3-6 command line, SQL shape and bucket settings', () => {
  it('parses exactly one mode and requires --record for verify / delete', () => {
    expect(parseArgs(['--inventory'])).toEqual({ mode: '--inventory', pageSize: 500 });
    expect(parseArgs(['--copy', '--page-size', '50', '--out', 'c.json'])).toEqual({ mode: '--copy', pageSize: 50, out: 'c.json' });
    expect(() => parseArgs([])).toThrow(/exactly one mode/);
    expect(() => parseArgs(['--copy', '--verify'])).toThrow(/exactly one mode/);
    expect(() => parseArgs(['--verify'])).toThrow(/--record/);
    expect(() => parseArgs(['--delete', '--bogus', 'x'])).toThrow(/unknown argument/);
    expect(scriptArgs(['node', 'deploy/jiti-tsconfig-runner.mjs', 'tools/documents-a3-cutover/cutover.ts', '--inventory'])).toEqual(['--inventory']);
  });

  it('every INSERT … SELECT lists as many columns as it selects, adds the type key/name, and links current_revision_id later', () => {
    for (const t of MOVING_TABLES) {
      const sql = insertSql(t);
      const m = /INSERT INTO "ats_documents"\."(\w+)" \(([^)]*)\)\s*SELECT ([\s\S]*?)\s+FROM/.exec(sql);
      expect(m?.[1]).toBe(t);
      const inserted = (m?.[2] ?? '').split(',').length;
      const selected = (m?.[3] ?? '').split(',').length;
      expect(inserted).toBe(selected);
      expect(sql).toMatch(/ON CONFLICT DO NOTHING$/);
      expect(inserted).toBe(COMMON_COLUMNS[t].length + (t === 'Document' ? 2 : t === 'DocumentRequirement' ? 1 : 0));
    }
    expect(insertSql('Document')).toContain('NULL::uuid');
    // A4-2 — the archive copy: the whole documents row as JSONB, its md5, the occurred_at column, resumable.
    for (const t of MOVING_TABLES) {
      const sql = archiveInsertSql(t);
      expect(sql).toContain('INSERT INTO "sign"."LegacyRenderRecord"');
      expect(sql).toContain(`FROM "documents"."${t}" s`);
      expect(sql).toContain('to_jsonb(s), md5(to_jsonb(s)::text)');
      expect(sql).toContain(t === 'DocumentEvent' ? 's."occurred_at"' : 's."created_at"');
      expect(sql).toMatch(/ON CONFLICT \("legacy_table", "id"\) DO NOTHING$/);
      expect(archiveCompareSql(t)).toContain(`a."legacy_table" = '${t}'`);
      expect(archiveCompareSql(t)).toContain('md5(a."row"::text) END AS stored_md5');
    }
    expect(insertSql('Document')).toContain('ty."key", ty."name"');
  });

  it('bucket settings: refuses naming the missing variable, never a value; key pairs are both or neither', () => {
    const env = { S3_RESUME_BUCKET: 'a', DOCUMENTS_BUCKET: 'd', SIGN_ARTIFACT_BUCKET: 's', SIGN_ARTIFACT_AWS_ACCESS_KEY_ID: 'AKIA-SECRET-ID', SIGN_ARTIFACT_AWS_SECRET_ACCESS_KEY: 'shh' };
    expect(loadBucketConfigs(env).sign).toMatchObject({ bucket: 's', credentials: { accessKeyId: 'AKIA-SECRET-ID' } });
    expect(() => loadBucketConfigs({ ...env, DOCUMENTS_BUCKET: '' })).toThrow(/DOCUMENTS_BUCKET is not set/);
    let msg = '';
    try {
      loadBucketConfigs({ ...env, SIGN_ARTIFACT_AWS_SECRET_ACCESS_KEY: undefined });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/must be set together/);
    expect(msg).not.toContain('AKIA-SECRET-ID');
  });
});

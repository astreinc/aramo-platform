// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED, A3-6 — the ONE cut-over
// copy job: the pure part (classification, plans, digests, the delete gate) and the orchestration
// over two ports (CutoverStore = the database, ObjectPort = the three buckets). The Postgres and S3
// adapters are cutover.pg.ts and cutover.s3.ts; the command line is cutover.ts.
//
// Classification (A3-1):
//   A `documents."Document"` is SIGN when
//     (a) an IdempotencyKey with key prefix `sign-template-render:` names it in its stored
//         response (`response_body.document_id`, the key Sign's template render wrote), or
//     (b) a `sign."EnvelopeDocument"` of an envelope with source_application = 'aramo-sign'
//         references it (document_ref, or document_revision_ref through the revision).
//   Every other Document is ATS. Child rows (revision, artifact, event, association, packet item)
//   take their Document's class. DocumentRequirement and DocumentPacket are ATS (they hold no
//   Sign data). IdempotencyKey: SIGN when its key has the prefix or its stored response names a
//   SIGN document, else ATS. OutboxEvent: SIGN when `event_payload.document_id` is a SIGN
//   document, else ATS.
//   A SIGN document that also carries ATS linkage (an association, a requirement it satisfies, a
//   packet item, or a reference from a non-'aramo-sign' envelope) is a CONFLICT: the copy refuses
//   until the Lead rules (never resolved silently).
//
// Documents Amendment A4 (Aramo-Documents-Service-Amendment-A4-Sign-Render-History-Moves-Into-Sign-
// v1_0-LOCKED, D-1 to D-4 = a): the SIGN group is no longer deleted without a copy. Every Sign-group
// row of every moving table (idempotency keys and outbox rows included, D-4) is written WHOLE into
// sign."LegacyRenderRecord" (row JSONB + md5, D-1), and the PDF of every Sign render that never became
// an envelope is copied into the Sign bucket under the tenant (D-2, signLegacyRenderKey) and referenced
// from its archive row. --verify proves both (sign_group_archived, sign_legacy_render_objects); --delete
// refuses without them and re-proves the archive under its locks before the append-only switch (A4-4).
// A4 v1.1 (A4-3a): EVERY Sign-group DocumentArtifact file is copied into the Sign bucket under the same
// key layout, an enveloped document's too (previews, attachments, every role), and referenced from its
// archive row; --delete removes no Sign-group object without its verified copy. The one exception is a
// file whose linked envelope Sign's retention already purged (purge_state EXECUTED): never re-introduced,
// counted as purged, and deleted without a copy (the A3 rule).
//
// Resume store: none of its own. The destination tables are the cursor: every row insert is
// INSERT … ON CONFLICT DO NOTHING, every conversion is an UPDATE guarded by the row's old state,
// every object copy is skipped when the destination already holds the same SHA-256. A second run
// recomputes what is still pending and does only that (a no-op when nothing is).

import { createHash, randomUUID } from 'node:crypto';

// The Sign bucket key layout and the legacy-key mapping are owned by sign-service (A3-3 exported
// them for this job). The module has no imports, so the ops tool can use it directly.
// eslint-disable-next-line @nx/enforce-module-boundaries -- single source of the Sign key layout (A3-3 export for A3-6)
import { legacySourceKeyToSignKey, signLegacyRenderKey, signSourceKey } from '../../apps/sign-service/src/app/custody/sign-artifact-storage.config.js';

export const TOOL = 'documents-a3-cutover';
export const DELETE_ENV = 'DOCUMENTS_A3_DELETE_AUTHORIZED';
export const SIGN_RENDER_PREFIX = 'sign-template-render:';
export const LEGACY_SOURCE_PREFIX = 'esign/source/';
export const SIGN_KEY_ROOT = 'tenants/';
export const RECORD_KIND = 'aramo.documents-a3-cutover.verify-record';
export const SOURCE_ARTIFACT_ROLES = ['RENDERED_UNSIGNED', 'SOURCE_UPLOAD'] as const;
export const OWNED_ONLY_CONSTRAINT = 'EnvelopeDocument_owned_only_check';
export const VALIDATE_CONSTRAINT_SQL = `ALTER TABLE "sign"."EnvelopeDocument" VALIDATE CONSTRAINT "${OWNED_ONLY_CONSTRAINT}"`;
/**
 * A4: the verify record version --delete accepts (A3 records carry no sign_group_archived proof;
 * A4 v1.0 records (2) no copy of an enveloped document's files, A4-3a).
 */
export const RECORD_VERSION = 3;
/** A4-2 / A4-3: the checks --delete requires, present and passed, in the verify record. */
export const SIGN_GROUP_ARCHIVED_CHECK = 'sign_group_archived';
export const SIGN_LEGACY_RENDER_OBJECTS_CHECK = 'sign_legacy_render_objects';

/** The moving tables, in copy (FK) order. */
export const MOVING_TABLES = [
  'Document',
  'DocumentRevision',
  'DocumentArtifact',
  'DocumentEvent',
  'DocumentAssociation',
  'DocumentRequirement',
  'DocumentPacket',
  'DocumentPacketItem',
  'IdempotencyKey',
  'OutboxEvent',
] as const;
export type MovingTable = (typeof MOVING_TABLES)[number];

/** Delete order in `documents` (children first; Document after its revisions). */
export const DELETE_ORDER: readonly MovingTable[] = [
  'DocumentPacketItem',
  'DocumentPacket',
  'DocumentRequirement',
  'DocumentAssociation',
  'DocumentEvent',
  'DocumentArtifact',
  'DocumentRevision',
  'Document',
  'IdempotencyKey',
  'OutboxEvent',
];

export type BucketRole = 'ats' | 'documents' | 'sign';

export class CutoverRefusal extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'CutoverRefusal';
  }
}

// ── Snapshot (read from the database; ids and keys only, never a document value) ──

export interface ArtifactRow {
  id: string;
  tenant_id: string;
  document_id: string;
  revision_id: string;
  artifact_role: string;
  storage_locator: string;
  byte_size: number;
  sha256: string;
  mime_type: string;
  created_at: string; // ISO
  created_by: string;
}

export interface EnvelopeDocumentRow {
  id: string;
  tenant_id: string;
  envelope_id: string;
  ordinal: number;
  source_application: string;
  source_mode: string;
  document_ref: string | null;
  document_revision_ref: string | null;
  source_object_key: string | null;
  source_sha256: string;
  byte_size: number | null;
  content_type: string | null;
  /** purge_state = 'EXECUTED': Sign removed the envelope's document bytes (Retention and Purge W4). */
  purged: boolean;
}

export interface TemplateAssetRow {
  id: string;
  owner: 'TENANT' | 'PLATFORM';
  key: string;
  sha256: string;
  byte_size: number | null;
  mime_type: string;
}

export interface SourceConversionRow {
  template_version_id: string;
  source_artifact_id: string;
  source_template_asset_id: string | null;
}

export interface SourceSnapshot {
  documents: { id: string; tenant_id: string }[];
  revisions: { id: string; document_id: string }[];
  artifacts: ArtifactRow[];
  events: { id: string; document_id: string }[];
  associations: { id: string; document_id: string }[];
  requirements: { id: string; satisfied_by_document_id: string | null }[];
  packets: { id: string }[];
  packetItems: { id: string; document_id: string }[];
  idempotencyKeys: { id: string; key: string; response_document_id: string | null }[];
  outboxEvents: { id: string; document_id: string | null }[];
  envelopeDocuments: EnvelopeDocumentRow[];
  templateAssets: TemplateAssetRow[];
  sourceConversions: SourceConversionRow[];
  /** aramo_sign routes: `${tenant_id}:${provider_envelope_ref}`. */
  routes: string[];
  /** TALENT association / requirement rows naming an erased talent (the S2 guard refuses their copy). */
  erasedTalentRefs: number;
  /** ACTIVE subscription."CapacityUsage" refs on legacy esign/source keys (reported, not changed). */
  capacityRefsOnLegacyKeys: number;
  /** A4: the rows already in sign."LegacyRenderRecord", as `${legacy_table}:${id}`. */
  archived: string[];
}

// ── Classification ──

export interface Conflict {
  document_id: string;
  reason: string;
}

export interface Classification {
  signDocuments: Set<string>;
  rows: Record<MovingTable, { ats: string[]; sign: string[] }>;
  conflicts: Conflict[];
}

const sorted = (xs: Iterable<string>): string[] => [...xs].sort();

function split(ids: { id: string; sign: boolean }[]): { ats: string[]; sign: string[] } {
  return { ats: sorted(ids.filter((r) => !r.sign).map((r) => r.id)), sign: sorted(ids.filter((r) => r.sign).map((r) => r.id)) };
}

export function classify(s: SourceSnapshot): Classification {
  const docIds = new Set(s.documents.map((d) => d.id));
  const revisionDoc = new Map(s.revisions.map((r) => [r.id, r.document_id]));
  const sign = new Set<string>();

  for (const k of s.idempotencyKeys) {
    if (k.key.startsWith(SIGN_RENDER_PREFIX) && k.response_document_id !== null && docIds.has(k.response_document_id)) {
      sign.add(k.response_document_id);
    }
  }
  const refDocs = (e: EnvelopeDocumentRow): string[] => {
    const out: string[] = [];
    if (e.document_ref !== null && docIds.has(e.document_ref)) out.push(e.document_ref);
    const viaRevision = e.document_revision_ref !== null ? revisionDoc.get(e.document_revision_ref) : undefined;
    if (viaRevision !== undefined && !out.includes(viaRevision)) out.push(viaRevision);
    return out;
  };
  for (const e of s.envelopeDocuments) {
    if (e.source_application === 'aramo-sign') for (const d of refDocs(e)) sign.add(d);
  }

  const conflicts: Conflict[] = [];
  for (const a of s.associations) if (sign.has(a.document_id)) conflicts.push({ document_id: a.document_id, reason: 'SIGN_DOCUMENT_HAS_ASSOCIATION' });
  for (const r of s.requirements) {
    if (r.satisfied_by_document_id !== null && sign.has(r.satisfied_by_document_id)) {
      conflicts.push({ document_id: r.satisfied_by_document_id, reason: 'SIGN_DOCUMENT_SATISFIES_REQUIREMENT' });
    }
  }
  for (const p of s.packetItems) if (sign.has(p.document_id)) conflicts.push({ document_id: p.document_id, reason: 'SIGN_DOCUMENT_IN_PACKET' });
  for (const e of s.envelopeDocuments) {
    if (e.source_application === 'aramo-sign') continue;
    for (const d of refDocs(e)) if (sign.has(d)) conflicts.push({ document_id: d, reason: `SIGN_DOCUMENT_REFERENCED_BY_${e.source_application}` });
  }

  const byDoc = (rows: { id: string; document_id: string }[]): { ats: string[]; sign: string[] } =>
    split(rows.map((r) => ({ id: r.id, sign: sign.has(r.document_id) })));

  return {
    signDocuments: sign,
    conflicts: dedupeConflicts(conflicts),
    rows: {
      Document: split(s.documents.map((d) => ({ id: d.id, sign: sign.has(d.id) }))),
      DocumentRevision: byDoc(s.revisions),
      DocumentArtifact: byDoc(s.artifacts),
      DocumentEvent: byDoc(s.events),
      DocumentAssociation: byDoc(s.associations),
      DocumentRequirement: split(s.requirements.map((r) => ({ id: r.id, sign: false }))),
      DocumentPacket: split(s.packets.map((p) => ({ id: p.id, sign: false }))),
      DocumentPacketItem: byDoc(s.packetItems),
      IdempotencyKey: split(
        s.idempotencyKeys.map((k) => ({
          id: k.id,
          sign: k.key.startsWith(SIGN_RENDER_PREFIX) || (k.response_document_id !== null && sign.has(k.response_document_id)),
        })),
      ),
      OutboxEvent: split(s.outboxEvents.map((o) => ({ id: o.id, sign: o.document_id !== null && sign.has(o.document_id) }))),
    },
  };
}

function dedupeConflicts(cs: Conflict[]): Conflict[] {
  const seen = new Set<string>();
  const out: Conflict[] = [];
  for (const c of cs) {
    const k = `${c.document_id}|${c.reason}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push(c);
    }
  }
  return out.sort((a, b) => (a.document_id + a.reason).localeCompare(b.document_id + b.reason));
}

// ── Object plans ──

export interface ObjectRef {
  bucket: BucketRole;
  key: string;
}

export type SignAction =
  | 'COPY_CONVERT' // CORE_REF: copy the revision's source artifact into the Sign bucket, then OWNED
  | 'CONVERT_PURGED_NO_COPY' // CORE_REF of a purged envelope: OWNED with the Sign key, bytes NOT re-introduced
  | 'COPY_REKEY' // legacy OWNED esign/source key: copy into the Sign bucket, then re-key
  | 'REKEY_PURGED_NO_COPY' // legacy OWNED key of a purged envelope: re-key, bytes NOT re-introduced
  | 'DONE' // OWNED with a tenants/ key: nothing to do
  | 'UNRESOLVED_NO_SOURCE' // CORE_REF whose revision has no RENDERED_UNSIGNED / SOURCE_UPLOAD artifact
  | 'UNRESOLVED_KEY_SHAPE'; // OWNED key that is neither tenants/ nor esign/source/<t>/<e>/<o>

export interface SignItem {
  envelope_document_id: string;
  tenant_id: string;
  envelope_id: string;
  source_application: string;
  action: SignAction;
  from: ObjectRef | null;
  to: ObjectRef | null;
  old_key: string | null;
  byte_size: number | null;
  content_type: string;
  expected_sha256: string;
}

/** The artifact the retired source pull served: RENDERED_UNSIGNED or SOURCE_UPLOAD of the revision, newest first. */
export function sourceArtifactFor(s: SourceSnapshot, e: EnvelopeDocumentRow): ArtifactRow | null {
  if (e.document_revision_ref === null) return null;
  const matches = s.artifacts
    .filter((a) => a.revision_id === e.document_revision_ref && a.tenant_id === e.tenant_id && (SOURCE_ARTIFACT_ROLES as readonly string[]).includes(a.artifact_role))
    .sort((a, b) => (a.created_at === b.created_at ? b.id.localeCompare(a.id) : b.created_at.localeCompare(a.created_at)));
  // Prefer the match whose recorded hash is the one Sign froze (source_sha256).
  return matches.find((a) => a.sha256 === e.source_sha256) ?? matches[0] ?? null;
}

export function signPlan(s: SourceSnapshot): SignItem[] {
  const out: SignItem[] = [];
  for (const e of [...s.envelopeDocuments].sort((a, b) => a.id.localeCompare(b.id))) {
    const base = {
      envelope_document_id: e.id,
      tenant_id: e.tenant_id,
      envelope_id: e.envelope_id,
      source_application: e.source_application,
      expected_sha256: e.source_sha256,
    };
    if (e.source_mode === 'CORE_REF') {
      const to: ObjectRef = { bucket: 'sign', key: signSourceKey(e.tenant_id, e.envelope_id, e.id) };
      const a = sourceArtifactFor(s, e);
      if (e.purged) {
        out.push({ ...base, action: 'CONVERT_PURGED_NO_COPY', from: null, to, old_key: null, byte_size: a?.byte_size ?? null, content_type: a?.mime_type ?? 'application/pdf' });
      } else if (a === null) {
        out.push({ ...base, action: 'UNRESOLVED_NO_SOURCE', from: null, to, old_key: null, byte_size: null, content_type: 'application/pdf' });
      } else {
        out.push({ ...base, action: 'COPY_CONVERT', from: { bucket: 'ats', key: a.storage_locator }, to, old_key: null, byte_size: a.byte_size, content_type: a.mime_type });
      }
      continue;
    }
    const key = e.source_object_key ?? '';
    const content_type = e.content_type ?? 'application/pdf';
    if (key.startsWith(SIGN_KEY_ROOT)) {
      out.push({ ...base, action: 'DONE', from: null, to: { bucket: 'sign', key }, old_key: null, byte_size: e.byte_size, content_type });
      continue;
    }
    let mapped: string | null = null;
    try {
      mapped = key.startsWith(LEGACY_SOURCE_PREFIX) ? legacySourceKeyToSignKey(key) : null;
    } catch {
      mapped = null;
    }
    if (mapped === null) {
      out.push({ ...base, action: 'UNRESOLVED_KEY_SHAPE', from: null, to: null, old_key: key, byte_size: e.byte_size, content_type });
    } else if (e.purged) {
      out.push({ ...base, action: 'REKEY_PURGED_NO_COPY', from: null, to: { bucket: 'sign', key: mapped }, old_key: key, byte_size: e.byte_size, content_type });
    } else {
      out.push({ ...base, action: 'COPY_REKEY', from: { bucket: 'ats', key }, to: { bucket: 'sign', key: mapped }, old_key: key, byte_size: e.byte_size, content_type });
    }
  }
  return out;
}

export interface TemplateItem {
  asset_id: string;
  owner: 'TENANT' | 'PLATFORM';
  from: ObjectRef;
  to: ObjectRef;
  byte_size: number | null;
  content_type: string;
  expected_sha256: string;
}

/** A3-2: every template asset object is copied, same key, from the ATS bucket into the documents bucket. */
export function templatePlan(s: SourceSnapshot): TemplateItem[] {
  return [...s.templateAssets]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((t) => ({
      asset_id: t.id,
      owner: t.owner,
      from: { bucket: 'ats' as const, key: t.key },
      to: { bucket: 'documents' as const, key: t.key },
      byte_size: t.byte_size,
      content_type: t.mime_type,
      expected_sha256: t.sha256,
    }));
}

export interface SourceConversionItem {
  template_version_id: string;
  source_artifact_id: string;
  status: 'PENDING' | 'DONE' | 'UNRESOLVED_NO_ARTIFACT';
  tenant_id: string | null;
  from: ObjectRef | null;
  to: ObjectRef | null;
  byte_size: number | null;
  content_type: string;
  expected_sha256: string | null;
  created_by: string | null;
}

export function sourceAssetKey(tenant_id: string, sha256: string): string {
  return `documents/${tenant_id}/template-assets/source-pdf/${sha256}.pdf`;
}

/** A3-2: TemplateVersion.source_artifact_id (legacy pointer into DocumentArtifact) becomes a SOURCE_PDF template asset. */
export function sourceConversionPlan(s: SourceSnapshot): SourceConversionItem[] {
  const byId = new Map(s.artifacts.map((a) => [a.id, a]));
  return [...s.sourceConversions]
    .sort((a, b) => a.template_version_id.localeCompare(b.template_version_id))
    .map((c) => {
      const a = byId.get(c.source_artifact_id);
      if (c.source_template_asset_id !== null) {
        return { template_version_id: c.template_version_id, source_artifact_id: c.source_artifact_id, status: 'DONE' as const, tenant_id: a?.tenant_id ?? null, from: null, to: null, byte_size: a?.byte_size ?? null, content_type: a?.mime_type ?? 'application/pdf', expected_sha256: a?.sha256 ?? null, created_by: a?.created_by ?? null };
      }
      if (a === undefined) {
        return { template_version_id: c.template_version_id, source_artifact_id: c.source_artifact_id, status: 'UNRESOLVED_NO_ARTIFACT' as const, tenant_id: null, from: null, to: null, byte_size: null, content_type: 'application/pdf', expected_sha256: null, created_by: null };
      }
      return {
        template_version_id: c.template_version_id,
        source_artifact_id: c.source_artifact_id,
        status: 'PENDING' as const,
        tenant_id: a.tenant_id,
        from: { bucket: 'ats' as const, key: a.storage_locator },
        to: { bucket: 'documents' as const, key: sourceAssetKey(a.tenant_id, a.sha256) },
        byte_size: a.byte_size,
        content_type: a.mime_type,
        expected_sha256: a.sha256,
        created_by: a.created_by,
      };
    });
}

export interface RouteItem {
  tenant_id: string;
  envelope_id: string;
  document_id: string;
  document_revision_id: string;
}

/**
 * A3-4 finding: an 'aramo-ats' envelope created before the per-request routing record (#961) has
 * no SignatureRequestRoute, and the A3-4 public webhook acknowledges and ignores its events. One
 * route per envelope (its lowest-ordinal referenced ATS document), only where none exists.
 */
export function routePlan(s: SourceSnapshot, c: Classification): RouteItem[] {
  const have = new Set(s.routes);
  const revisionDoc = new Map(s.revisions.map((r) => [r.id, r.document_id]));
  const atsDocs = new Set(c.rows.Document.ats);
  const best = new Map<string, { ordinal: number; item: RouteItem }>();
  for (const e of s.envelopeDocuments) {
    if (e.source_application !== 'aramo-ats' || e.document_revision_ref === null) continue;
    const document_id = e.document_ref ?? revisionDoc.get(e.document_revision_ref) ?? null;
    if (document_id === null || !atsDocs.has(document_id)) continue;
    if (have.has(`${e.tenant_id}:${e.envelope_id}`)) continue;
    const cur = best.get(e.envelope_id);
    if (cur === undefined || e.ordinal < cur.ordinal) {
      best.set(e.envelope_id, { ordinal: e.ordinal, item: { tenant_id: e.tenant_id, envelope_id: e.envelope_id, document_id, document_revision_id: e.document_revision_ref } });
    }
  }
  return [...best.values()].map((b) => b.item).sort((a, b) => a.envelope_id.localeCompare(b.envelope_id));
}

// ── A4: the Sign group's archive (sign."LegacyRenderRecord") and the copies of its files (A4-3, A4-3a) ──

export interface ArchiveItem {
  table: MovingTable;
  id: string;
  legacy_document_id: string | null;
  envelope_document_id: string | null;
  /** D-2 / A4-3a: the Sign-bucket copy of the artifact's file (DocumentArtifact rows only; null when purged). */
  sign_object_key: string | null;
  /**
   * A4-3a: a file whose envelope Sign purged AFTER the copy keeps the key its archive row was
   * written with (the row is append-only); verify accepts it as well as null.
   */
  purged_sign_object_key?: string;
}

/**
 * A4-1: the sign."EnvelopeDocument" that referenced each document (document_ref, or
 * document_revision_ref through the revision: the classifier's refDocs rule). A document referenced
 * by more than one gets the lowest EnvelopeDocument id (deterministic).
 */
export function envelopeDocumentByDocument(s: SourceSnapshot): Map<string, string> {
  const docIds = new Set(s.documents.map((d) => d.id));
  const revisionDoc = new Map(s.revisions.map((r) => [r.id, r.document_id]));
  const out = new Map<string, string>();
  for (const e of [...s.envelopeDocuments].sort((a, b) => a.id.localeCompare(b.id))) {
    const docs: string[] = [];
    if (e.document_ref !== null && docIds.has(e.document_ref)) docs.push(e.document_ref);
    const viaRevision = e.document_revision_ref !== null ? revisionDoc.get(e.document_revision_ref) : undefined;
    if (viaRevision !== undefined) docs.push(viaRevision);
    for (const d of docs) if (!out.has(d)) out.set(d, e.id);
  }
  return out;
}

/**
 * A4-3a: the documents whose linked EnvelopeDocument (envelopeDocumentByDocument, the archive row's
 * envelope_document_id) belongs to an envelope Sign's retention purged (purge_state EXECUTED): their
 * files are gone from Sign by design and are never re-introduced.
 */
export function purgedDocuments(s: SourceSnapshot): Set<string> {
  const purgedEd = new Set(s.envelopeDocuments.filter((e) => e.purged).map((e) => e.id));
  const out = new Set<string>();
  for (const [doc, ed] of envelopeDocumentByDocument(s)) if (purgedEd.has(ed)) out.add(doc);
  return out;
}

/** A4-2 (D-1, D-4): one archive row per Sign-group row of every moving table, in copy (FK) order. */
export function archivePlan(s: SourceSnapshot, c: Classification): ArchiveItem[] {
  const env = envelopeDocumentByDocument(s);
  const purged = purgedDocuments(s);
  const docOf = new Map<string, string | null>();
  const tenantOfDoc = new Map(s.documents.map((d) => [d.id, d.tenant_id]));
  const signDoc = (d: string | null): string | null => (d !== null && c.signDocuments.has(d) ? d : null);
  for (const d of s.documents) docOf.set(`Document:${d.id}`, d.id);
  for (const r of s.revisions) docOf.set(`DocumentRevision:${r.id}`, r.document_id);
  for (const a of s.artifacts) docOf.set(`DocumentArtifact:${a.id}`, a.document_id);
  for (const e of s.events) docOf.set(`DocumentEvent:${e.id}`, e.document_id);
  for (const a of s.associations) docOf.set(`DocumentAssociation:${a.id}`, a.document_id);
  for (const p of s.packetItems) docOf.set(`DocumentPacketItem:${p.id}`, p.document_id);
  for (const k of s.idempotencyKeys) docOf.set(`IdempotencyKey:${k.id}`, signDoc(k.response_document_id));
  for (const o of s.outboxEvents) docOf.set(`OutboxEvent:${o.id}`, signDoc(o.document_id));
  const artifacts = new Map(s.artifacts.map((a) => [a.id, a]));
  const out: ArchiveItem[] = [];
  for (const table of MOVING_TABLES) {
    for (const id of c.rows[table].sign) {
      const legacy_document_id = docOf.get(`${table}:${id}`) ?? null;
      const envelope_document_id = legacy_document_id !== null ? (env.get(legacy_document_id) ?? null) : null;
      let sign_object_key: string | null = null;
      let purged_sign_object_key: string | undefined;
      if (table === 'DocumentArtifact' && legacy_document_id !== null) {
        // A4-3a: every Sign-group file, enveloped or not; a purged envelope's file gets no copy.
        const a = artifacts.get(id);
        const tenant = a?.tenant_id ?? tenantOfDoc.get(legacy_document_id);
        if (tenant !== undefined) {
          const key = signLegacyRenderKey(tenant, legacy_document_id, id);
          if (purged.has(legacy_document_id)) purged_sign_object_key = key;
          else sign_object_key = key;
        }
      }
      out.push({ table, id, legacy_document_id, envelope_document_id, sign_object_key, ...(purged_sign_object_key !== undefined ? { purged_sign_object_key } : {}) });
    }
  }
  return out;
}

export interface LegacyRenderItem {
  artifact_id: string;
  /** A4-3a: the archive row's envelope link (null for a never-enveloped render, D-2). */
  envelope_document_id: string | null;
  tenant_id: string;
  document_id: string;
  from: ObjectRef;
  to: ObjectRef;
  byte_size: number;
  content_type: string;
  expected_sha256: string;
}

/**
 * A4-3 (D-2) + A4-3a (v1.1): every artifact of a Sign-group document is copied, same bytes, from the
 * ATS bucket into the Sign bucket at signLegacyRenderKey: a never-enveloped render's PDF, and every
 * file (any role) of a document that became an envelope. A file whose linked envelope Sign already
 * purged is not copied (legacyRenderPurged).
 */
export function legacyRenderPlan(s: SourceSnapshot, c: Classification): LegacyRenderItem[] {
  const env = envelopeDocumentByDocument(s);
  const purged = purgedDocuments(s);
  return s.artifacts
    .filter((a) => c.signDocuments.has(a.document_id) && !purged.has(a.document_id))
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((a) => ({
      artifact_id: a.id,
      envelope_document_id: env.get(a.document_id) ?? null,
      tenant_id: a.tenant_id,
      document_id: a.document_id,
      from: { bucket: 'ats' as const, key: a.storage_locator },
      to: { bucket: 'sign' as const, key: signLegacyRenderKey(a.tenant_id, a.document_id, a.id) },
      byte_size: a.byte_size,
      content_type: a.mime_type,
      expected_sha256: a.sha256,
    }));
}

/** A4-3a: the Sign-group artifacts of a purged envelope (no copy; recorded as purged), sorted. */
export function legacyRenderPurged(s: SourceSnapshot, c: Classification): ArtifactRow[] {
  const purged = purgedDocuments(s);
  return s.artifacts.filter((a) => c.signDocuments.has(a.document_id) && purged.has(a.document_id)).sort((a, b) => a.id.localeCompare(b.id));
}

/** The live state of one Sign-group row and its archive copy (CutoverStore.compareArchived). */
export interface ArchiveRowState {
  id: string;
  /** md5 of the live documents row's canonical text; null when the row is gone. */
  live_md5: string | null;
  /** The archive row's recorded row_md5; null when there is no archive row. */
  row_md5: string | null;
  /** md5 recomputed from the archive row's stored JSONB. */
  stored_md5: string | null;
  legacy_document_id: string | null;
  envelope_document_id: string | null;
  sign_object_key: string | null;
}

export interface ArchiveComparison {
  sign_group: number;
  archived: number;
  missing: string[];
  mismatched: string[];
}

/** Every planned row archived, its stored and live md5 equal to row_md5, its references as planned. */
export function compareArchive(plan: ArchiveItem[], states: ArchiveRowState[]): ArchiveComparison {
  const byId = new Map(states.map((x) => [x.id, x]));
  const missing: string[] = [];
  const mismatched: string[] = [];
  for (const p of plan) {
    const x = byId.get(p.id);
    if (x === undefined || x.row_md5 === null) {
      missing.push(p.id);
      continue;
    }
    if (
      x.live_md5 !== x.row_md5 ||
      x.stored_md5 !== x.row_md5 ||
      x.legacy_document_id !== p.legacy_document_id ||
      x.envelope_document_id !== p.envelope_document_id ||
      (x.sign_object_key !== p.sign_object_key && !(p.purged_sign_object_key !== undefined && x.sign_object_key === p.purged_sign_object_key))
    ) {
      mismatched.push(p.id);
    }
  }
  return { sign_group: plan.length, archived: plan.length - missing.length, missing: missing.sort(), mismatched: mismatched.sort() };
}

/** The archive half of the delete gate: (table, id, row_md5) of every Sign-group row, sorted. */
export function archiveDigest(entries: { table: MovingTable; id: string; row_md5: string | null }[]): string {
  return digest(entries.map((e) => `${e.table}:${e.id}:${e.row_md5 ?? ''}`).sort());
}

// ── Canonical digest (sx0 pattern) ──

export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(',')}}`;
}

export function digest(v: unknown): string {
  return createHash('sha256').update(canonicalJson(v)).digest('hex');
}

export function sha256Hex(b: Uint8Array): string {
  return createHash('sha256').update(b).digest('hex');
}

// ── Inventory ──

export interface Inventory {
  tables: Record<MovingTable, { ats: number; sign: number }>;
  sign_documents: number;
  conflicts: Conflict[];
  sign_envelope_documents: {
    core_ref_by_origin: Record<string, number>;
    legacy_owned: number;
    owned_tenants: number;
    by_action: Record<string, number>;
  };
  template_assets: { tenant: number; platform: number };
  source_artifact_conversions_pending: number;
  source_artifact_conversions_unresolved: number;
  routes_missing: number;
  erased_talent_refs: number;
  capacity_refs_on_legacy_keys: number;
  /**
   * A4-2: the Sign group's archive. rows = Sign-group rows per table (each gets one archive row,
   * D-4), already_archived / to_write = what --copy finds present / still writes; legacy_render_objects
   * / legacy_render_bytes = the Sign-group files copied into the Sign bucket (D-2, and A4-3a: an
   * enveloped document's files too).
   */
  sign_group_archive: {
    rows: Record<MovingTable, number>;
    rows_total: number;
    already_archived: number;
    to_write: number;
    legacy_render_objects: number;
    legacy_render_bytes: number;
    /** A4-3a: of legacy_render_objects, the files of documents that became an envelope. */
    legacy_render_objects_enveloped: number;
    /** A4-3a: Sign-group files of an envelope Sign already purged (no copy, never re-introduced). */
    legacy_render_purged_no_copy: number;
  };
  destination: Record<BucketRole, { objects: number; bytes: number; bytes_unknown: number }>;
  /** The stable source-side digest `--delete` re-derives (see deletePlanRows). */
  inventory_digest: string;
}

function countBy<T>(xs: T[], key: (x: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const x of xs) out[key(x)] = (out[key(x)] ?? 0) + 1;
  return out;
}

export function buildInventory(s: SourceSnapshot): Inventory {
  const c = classify(s);
  const sp = signPlan(s);
  const tp = templatePlan(s);
  const cp = sourceConversionPlan(s);
  const tables = Object.fromEntries(MOVING_TABLES.map((t) => [t, { ats: c.rows[t].ats.length, sign: c.rows[t].sign.length }])) as Inventory['tables'];
  const dest: Inventory['destination'] = {
    ats: { objects: 0, bytes: 0, bytes_unknown: 0 },
    documents: { objects: 0, bytes: 0, bytes_unknown: 0 },
    sign: { objects: 0, bytes: 0, bytes_unknown: 0 },
  };
  const add = (to: ObjectRef | null, size: number | null): void => {
    if (to === null) return;
    const d = dest[to.bucket];
    d.objects += 1;
    if (size === null) d.bytes_unknown += 1;
    else d.bytes += size;
  };
  for (const i of sp) if (i.action === 'COPY_CONVERT' || i.action === 'COPY_REKEY') add(i.to, i.byte_size);
  for (const i of tp) add(i.to, i.byte_size);
  for (const i of cp) if (i.status === 'PENDING') add(i.to, i.byte_size);
  const ap = archivePlan(s, c);
  const lp = legacyRenderPlan(s, c);
  for (const i of lp) add(i.to, i.byte_size);
  const archived = new Set(s.archived);
  const alreadyArchived = ap.filter((i) => archived.has(`${i.table}:${i.id}`)).length;
  return {
    tables,
    sign_documents: c.signDocuments.size,
    conflicts: c.conflicts,
    sign_envelope_documents: {
      core_ref_by_origin: countBy(
        s.envelopeDocuments.filter((e) => e.source_mode === 'CORE_REF'),
        (e) => e.source_application,
      ),
      legacy_owned: s.envelopeDocuments.filter((e) => e.source_mode === 'OWNED' && (e.source_object_key ?? '').startsWith(LEGACY_SOURCE_PREFIX)).length,
      owned_tenants: s.envelopeDocuments.filter((e) => e.source_mode === 'OWNED' && (e.source_object_key ?? '').startsWith(SIGN_KEY_ROOT)).length,
      by_action: countBy(sp, (i) => i.action),
    },
    template_assets: { tenant: s.templateAssets.filter((t) => t.owner === 'TENANT').length, platform: s.templateAssets.filter((t) => t.owner === 'PLATFORM').length },
    source_artifact_conversions_pending: cp.filter((i) => i.status === 'PENDING').length,
    source_artifact_conversions_unresolved: cp.filter((i) => i.status === 'UNRESOLVED_NO_ARTIFACT').length,
    routes_missing: routePlan(s, c).length,
    erased_talent_refs: s.erasedTalentRefs,
    capacity_refs_on_legacy_keys: s.capacityRefsOnLegacyKeys,
    sign_group_archive: {
      rows: Object.fromEntries(MOVING_TABLES.map((t) => [t, c.rows[t].sign.length])) as Record<MovingTable, number>,
      rows_total: ap.length,
      already_archived: alreadyArchived,
      to_write: ap.length - alreadyArchived,
      legacy_render_objects: lp.length,
      legacy_render_bytes: lp.reduce((n, i) => n + i.byte_size, 0),
      legacy_render_objects_enveloped: lp.filter((i) => i.envelope_document_id !== null).length,
      legacy_render_purged_no_copy: legacyRenderPurged(s, c).length,
    },
    destination: dest,
    inventory_digest: digest(sourceSideState(s)),
  };
}

/**
 * The source side `--delete` re-derives and compares with the verify record: the ids of every row
 * in the 10 moving `documents` tables, and the Sign state (zero CORE_REF, zero legacy keys). Nothing
 * the NEW services write is in it (they never write these `documents` tables or a CORE_REF / legacy
 * row), so it stays stable while the new images run between verify and delete.
 */
export function sourceSideState(s: SourceSnapshot): unknown {
  return {
    rows: deletePlanRows(s),
    sign_core_ref: s.envelopeDocuments.filter((e) => e.source_mode === 'CORE_REF').map((e) => e.id).sort(),
    sign_legacy_keys: s.envelopeDocuments.filter((e) => (e.source_object_key ?? '').startsWith(LEGACY_SOURCE_PREFIX)).map((e) => e.id).sort(),
  };
}

/**
 * Every row of the 10 moving tables is deleted from `documents`: ATS-group rows were copied into
 * ats_documents (A3-1), Sign-group rows into sign."LegacyRenderRecord" (A4-2). Both are proven by
 * --verify before the delete may run.
 */
export function deletePlanRows(s: SourceSnapshot): Record<MovingTable, string[]> {
  return {
    Document: sorted(s.documents.map((r) => r.id)),
    DocumentRevision: sorted(s.revisions.map((r) => r.id)),
    DocumentArtifact: sorted(s.artifacts.map((r) => r.id)),
    DocumentEvent: sorted(s.events.map((r) => r.id)),
    DocumentAssociation: sorted(s.associations.map((r) => r.id)),
    DocumentRequirement: sorted(s.requirements.map((r) => r.id)),
    DocumentPacket: sorted(s.packets.map((r) => r.id)),
    DocumentPacketItem: sorted(s.packetItems.map((r) => r.id)),
    IdempotencyKey: sorted(s.idempotencyKeys.map((r) => r.id)),
    OutboxEvent: sorted(s.outboxEvents.map((r) => r.id)),
  };
}

// ── Ports ──

export interface ObjectHead {
  /** Hex SHA-256 from the stored full-object checksum; null when S3 holds none. */
  sha256: string | null;
  /**
   * The copy job's provenance tag (object metadata `aramo-a3-source` = "<bucket>:<key>" it was
   * copied from); null on objects this job did not write. Lets verify / delete find the legacy
   * source of a copy without probing the ATS bucket (whose principal has no ListBucket, so a probe
   * of a missing key answers 403, not 404).
   */
  source: string | null;
}

/** Object metadata key (x-amz-meta-aramo-a3-source) carrying a copy's provenance. */
export const SOURCE_METADATA_KEY = 'aramo-a3-source';

export interface ObjectPort {
  head(bucket: BucketRole, key: string): Promise<ObjectHead | null>;
  /** null when the object does not exist. */
  get(bucket: BucketRole, key: string): Promise<Buffer | null>;
  /** `source` is written as the provenance metadata (see ObjectHead.source). */
  put(bucket: BucketRole, key: string, body: Buffer, contentType: string, sha256: string, source: string): Promise<void>;
  /** Plain DeleteObject (no version id): on a versioned bucket this writes a delete marker. */
  delete(bucket: BucketRole, key: string): Promise<void>;
}

export interface TableComparison {
  source_rows: number;
  target_rows: number;
  source_md5: string;
  target_md5: string;
}

export interface CutoverStore {
  snapshot(): Promise<SourceSnapshot>;
  /** One atomic unit (copy mode: its own transaction; dry run: inside the one outer transaction). */
  unit<T>(fn: () => Promise<T>): Promise<T>;
  /** Ids among `ids` already present in ats_documents.<table>. */
  copiedIds(table: MovingTable, ids: string[]): Promise<Set<string>>;
  /** INSERT … SELECT … ON CONFLICT DO NOTHING. Returns the rows inserted. */
  insertRows(table: MovingTable, ids: string[]): Promise<number>;
  /** Sets ats_documents.Document.current_revision_id from the source where it differs. */
  linkCurrentRevisions(documentIds: string[]): Promise<number>;
  /** TemplateAsset(SOURCE_PDF) + TemplateVersion.source_template_asset_id, atomically, only while still unconverted. */
  convertSourceArtifact(i: { template_version_id: string; source_artifact_id: string; asset_id: string; tenant_id: string; key: string; sha256: string; mime_type: string; created_by: string }): Promise<boolean>;
  /** CORE_REF -> OWNED, or legacy key -> Sign key; guarded by the row's old state. */
  convertEnvelopeDocument(i: { id: string; key: string; byte_size: number | null; content_type: string; old_key: string | null }): Promise<boolean>;
  insertRoute(i: RouteItem): Promise<boolean>;
  compareCopied(table: MovingTable, ids: string[]): Promise<TableComparison>;
  typeKeyMismatches(): Promise<number>;
  /** Runs VALIDATE CONSTRAINT on EnvelopeDocument_owned_only_check (returns false if Postgres refuses). */
  validateOwnedOnly(): Promise<{ ok: boolean; error: string | null }>;
  /** Keys among `keys` referenced by an ats_documents.DocumentArtifact (the ATS keeps those objects). */
  atsReferencedKeys(keys: string[]): Promise<Set<string>>;
  /**
   * A4-2: INSERT INTO sign."LegacyRenderRecord" … SELECT the whole `documents` row (JSONB) and its md5
   * … ON CONFLICT (legacy_table, id) DO NOTHING. Returns the rows inserted.
   */
  insertArchiveRows(table: MovingTable, items: ArchiveItem[]): Promise<number>;
  /** A4-2: each listed `documents` row next to its archive copy (one state per id). */
  compareArchived(table: MovingTable, ids: string[]): Promise<ArchiveRowState[]>;
  /**
   * The one delete transaction: lock the moving tables and the archive, re-read the snapshot and hand
   * it, with an archive reader on the same locked transaction, to `check` (which throws to refuse),
   * then delete exactly `rows` in DELETE_ORDER. Returns rows deleted per table.
   */
  lockedDelete(
    check: (s: SourceSnapshot, archived: (table: MovingTable, ids: string[]) => Promise<ArchiveRowState[]>) => Promise<void>,
    rows: Record<MovingTable, string[]>,
  ): Promise<Record<MovingTable, number>>;
}

// ── Copy / dry run ──

export interface CopyOptions {
  dryRun: boolean;
  pageSize: number;
}

export interface ObjectOutcome {
  key: string;
  outcome: 'copied' | 'skipped_same_sha' | 'sha_mismatch' | 'source_missing' | 'planned';
}

export interface CopySummary {
  mode: 'dry-run' | 'copy';
  refused: null;
  rows_inserted: Record<MovingTable, number>;
  rows_already_present: Record<MovingTable, number>;
  current_revision_links: number;
  template_assets: Record<string, number>;
  source_conversions: Record<string, number>;
  sign: Record<string, number>;
  routes_inserted: number;
  /** A4-2: Sign-group rows written into sign."LegacyRenderRecord" / found already there, per table. */
  archive_rows_inserted: Record<MovingTable, number>;
  archive_rows_already_present: Record<MovingTable, number>;
  /** A4-3 / A4-3a: every Sign-group file (purged envelopes' excepted) into the Sign bucket, by outcome. */
  legacy_renders: Record<string, number>;
  failures: { kind: string; id: string; outcome: string }[];
  object_plan?: { from: ObjectRef | null; to: ObjectRef | null; byte_size: number | null; expected_sha256: string | null; kind: string; id: string }[];
}

function chunks<T>(xs: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

function zeroTables(): Record<MovingTable, number> {
  return Object.fromEntries(MOVING_TABLES.map((t) => [t, 0])) as Record<MovingTable, number>;
}

function bump(r: Record<string, number>, k: string): void {
  r[k] = (r[k] ?? 0) + 1;
}

/** Copies one object unless the destination already holds the expected bytes. Never writes on a hash mismatch. */
export async function copyObject(objects: ObjectPort, from: ObjectRef, to: ObjectRef, contentType: string, expectedSha: string | null): Promise<ObjectOutcome['outcome']> {
  if (expectedSha !== null) {
    const h = await objects.head(to.bucket, to.key);
    if (h !== null && h.sha256 === expectedSha) return 'skipped_same_sha';
  }
  const body = await objects.get(from.bucket, from.key);
  if (body === null) return 'source_missing';
  const sha = sha256Hex(body);
  if (expectedSha !== null && sha !== expectedSha) return 'sha_mismatch';
  const h = await objects.head(to.bucket, to.key);
  if (h !== null && h.sha256 === sha) return 'skipped_same_sha';
  await objects.put(to.bucket, to.key, body, contentType, sha, `${from.bucket}:${from.key}`);
  return 'copied';
}

export async function runCopy(store: CutoverStore, objects: ObjectPort | null, opts: CopyOptions): Promise<CopySummary> {
  if (!opts.dryRun && objects === null) throw new CutoverRefusal('BAD_ARGUMENT', 'copy needs the three buckets');
  const s = await store.snapshot();
  const c = classify(s);
  if (c.conflicts.length > 0) {
    throw new CutoverRefusal('CLASSIFICATION_CONFLICT', `${c.conflicts.length} Sign document(s) carry ATS linkage; the Lead rules before any copy (see --inventory conflicts)`);
  }
  if (s.erasedTalentRefs > 0) {
    throw new CutoverRefusal('ERASED_TALENT_REFERENCE', `${s.erasedTalentRefs} association/requirement row(s) name an erased talent; the S2 guard refuses their copy (report to the Lead)`);
  }
  const summary: CopySummary = {
    mode: opts.dryRun ? 'dry-run' : 'copy',
    refused: null,
    rows_inserted: zeroTables(),
    rows_already_present: zeroTables(),
    current_revision_links: 0,
    template_assets: {},
    source_conversions: {},
    sign: {},
    routes_inserted: 0,
    archive_rows_inserted: zeroTables(),
    archive_rows_already_present: zeroTables(),
    legacy_renders: {},
    failures: [],
    ...(opts.dryRun ? { object_plan: [] } : {}),
  };

  // 1. ATS rows into ats_documents, FK order. Document first (current_revision_id NULL), revisions,
  //    then the current-revision links, then everything that hangs off them.
  for (const table of MOVING_TABLES) {
    const ids = c.rows[table].ats;
    const present = await store.copiedIds(table, ids);
    summary.rows_already_present[table] = present.size;
    const pending = ids.filter((id) => !present.has(id));
    for (const page of chunks(pending, opts.pageSize)) {
      summary.rows_inserted[table] += await store.unit(() => store.insertRows(table, page));
    }
    if (table === 'DocumentRevision') {
      for (const page of chunks(c.rows.Document.ats, opts.pageSize)) {
        summary.current_revision_links += await store.unit(() => store.linkCurrentRevisions(page));
      }
    }
  }

  // 1b. A4-2 — the Sign group, every row of every moving table, whole, into sign."LegacyRenderRecord"
  //     (FK order, resumable: the archive is the cursor, ON CONFLICT DO NOTHING).
  const archivePlanItems = archivePlan(s, c);
  const archivedBefore = new Set(s.archived);
  for (const table of MOVING_TABLES) {
    const items = archivePlanItems.filter((i) => i.table === table);
    const pending = items.filter((i) => !archivedBefore.has(`${table}:${i.id}`));
    summary.archive_rows_already_present[table] = items.length - pending.length;
    for (const page of chunks(pending, opts.pageSize)) {
      summary.archive_rows_inserted[table] += await store.unit(() => store.insertArchiveRows(table, page));
    }
  }

  // 1c. A4-3 (D-2) + A4-3a — every Sign-group file into the Sign bucket (a purged envelope's excepted).
  for (const r of legacyRenderPlan(s, c)) {
    if (opts.dryRun || objects === null) {
      summary.object_plan?.push({ kind: 'sign_legacy_render', id: r.artifact_id, from: r.from, to: r.to, byte_size: r.byte_size, expected_sha256: r.expected_sha256 });
      bump(summary.legacy_renders, 'planned');
      continue;
    }
    const o = await copyObject(objects, r.from, r.to, r.content_type, r.expected_sha256);
    bump(summary.legacy_renders, o);
    if (o === 'sha_mismatch' || o === 'source_missing') summary.failures.push({ kind: 'sign_legacy_render', id: r.artifact_id, outcome: o });
  }

  // 2. Template assets (same key, ATS bucket -> documents bucket) and the source_artifact_id conversions.
  for (const t of templatePlan(s)) {
    if (opts.dryRun || objects === null) {
      summary.object_plan?.push({ kind: 'template_asset', id: t.asset_id, from: t.from, to: t.to, byte_size: t.byte_size, expected_sha256: t.expected_sha256 });
      bump(summary.template_assets, 'planned');
      continue;
    }
    const o = await copyObject(objects, t.from, t.to, t.content_type, t.expected_sha256);
    bump(summary.template_assets, o);
    if (o === 'sha_mismatch' || o === 'source_missing') summary.failures.push({ kind: 'template_asset', id: t.asset_id, outcome: o });
  }
  for (const v of sourceConversionPlan(s)) {
    if (v.status !== 'PENDING' || v.from === null || v.to === null || v.tenant_id === null || v.expected_sha256 === null || v.created_by === null) {
      bump(summary.source_conversions, v.status);
      if (v.status === 'UNRESOLVED_NO_ARTIFACT') summary.failures.push({ kind: 'source_conversion', id: v.template_version_id, outcome: v.status });
      continue;
    }
    if (opts.dryRun || objects === null) {
      summary.object_plan?.push({ kind: 'source_conversion', id: v.template_version_id, from: v.from, to: v.to, byte_size: v.byte_size, expected_sha256: v.expected_sha256 });
    } else {
      const o = await copyObject(objects, v.from, v.to, v.content_type, v.expected_sha256);
      if (o === 'sha_mismatch' || o === 'source_missing') {
        bump(summary.source_conversions, o);
        summary.failures.push({ kind: 'source_conversion', id: v.template_version_id, outcome: o });
        continue;
      }
    }
    const asset_id = randomUUID();
    const tenant_id = v.tenant_id;
    const key = v.to.key;
    const sha256 = v.expected_sha256;
    const created_by = v.created_by;
    const done = await store.unit(() =>
      store.convertSourceArtifact({ template_version_id: v.template_version_id, source_artifact_id: v.source_artifact_id, asset_id, tenant_id, key, sha256, mime_type: v.content_type, created_by }),
    );
    bump(summary.source_conversions, done ? 'converted' : 'already_converted');
  }

  // 3. Sign: every envelope file into the Sign bucket, CORE_REF -> OWNED, legacy keys -> Sign keys.
  for (const i of signPlan(s)) {
    if (i.action === 'DONE') {
      bump(summary.sign, 'already_owned');
      continue;
    }
    if (i.action === 'UNRESOLVED_NO_SOURCE' || i.action === 'UNRESOLVED_KEY_SHAPE') {
      bump(summary.sign, i.action);
      summary.failures.push({ kind: 'sign', id: i.envelope_document_id, outcome: i.action });
      continue;
    }
    if (i.to === null) continue;
    if ((i.action === 'COPY_CONVERT' || i.action === 'COPY_REKEY') && i.from !== null) {
      if (opts.dryRun || objects === null) {
        summary.object_plan?.push({ kind: 'sign_source', id: i.envelope_document_id, from: i.from, to: i.to, byte_size: i.byte_size, expected_sha256: i.expected_sha256 });
      } else {
        const o = await copyObject(objects, i.from, i.to, i.content_type, i.expected_sha256);
        if (o === 'sha_mismatch' || o === 'source_missing') {
          // The row is NOT converted: verify fails until the Lead rules on it.
          bump(summary.sign, o);
          summary.failures.push({ kind: 'sign', id: i.envelope_document_id, outcome: o });
          continue;
        }
      }
    }
    const to = i.to;
    const converted = await store.unit(() =>
      store.convertEnvelopeDocument({ id: i.envelope_document_id, key: to.key, byte_size: i.byte_size, content_type: i.content_type, old_key: i.old_key }),
    );
    bump(summary.sign, converted ? i.action : 'already_converted');
  }

  // 4. The missing ATS routing records (A3-4 finding).
  for (const r of routePlan(s, c)) {
    if (await store.unit(() => store.insertRoute(r))) summary.routes_inserted += 1;
  }
  return summary;
}

// ── Verify ──

export interface VerifyCheck {
  name: string;
  ok: boolean;
  detail: unknown;
}

export interface DeleteObjectItem {
  key: string;
  /**
   * SIGN_LEGACY_RENDER (A4-3 / A4-3a): a Sign-group file, deleted only once its Sign-bucket copy hashes
   * to copy_sha256. SIGN_PURGED (A4-3a): a Sign-group file of an envelope Sign's retention already
   * purged: no copy by design (never re-introduced), deleted as A3 did.
   */
  reason: 'SIGN_LEGACY_RENDER' | 'SIGN_PURGED' | 'TEMPLATE_ASSET' | 'LEGACY_SIGN_SOURCE';
  /** Where the copy lives (checked again, by HEAD, right before the delete). */
  copy: ObjectRef | null;
  copy_sha256: string | null;
}

export interface VerifyRecordBody {
  kind: typeof RECORD_KIND;
  version: typeof RECORD_VERSION;
  run_id: string;
  verified_at: string;
  passed: boolean;
  inventory_digest: string;
  /** The source-side digest after the delete transaction (lets an interrupted --delete resume its object half). */
  post_delete_digest: string;
  /** A4-4: (table, id, row_md5) of every archived Sign-group row; --delete re-derives it under its locks. */
  archive_digest: string;
  checks: VerifyCheck[];
  delete_plan: { rows: Record<MovingTable, number>; objects: DeleteObjectItem[]; template_assets_left_in_ats_bucket: number };
}

export interface VerifyRecord {
  record_sha256: string;
  body: VerifyRecordBody;
}

export function makeRecord(body: VerifyRecordBody): VerifyRecord {
  return { record_sha256: digest(body), body };
}

export async function runVerify(store: CutoverStore, objects: ObjectPort, now: Date = new Date()): Promise<VerifyRecord> {
  const s = await store.snapshot();
  const c = classify(s);
  const checks: VerifyCheck[] = [];
  checks.push({ name: 'classification_conflicts', ok: c.conflicts.length === 0, detail: c.conflicts.length });

  // Rows: every ATS-class row is in ats_documents with identical columns (count + ordered md5).
  for (const t of MOVING_TABLES) {
    const cmp = await store.compareCopied(t, c.rows[t].ats);
    checks.push({
      name: `rows:${t}`,
      ok: cmp.source_rows === c.rows[t].ats.length && cmp.target_rows === cmp.source_rows && cmp.source_md5 === cmp.target_md5,
      detail: { ats_class: c.rows[t].ats.length, ...cmp },
    });
  }
  const mismatches = await store.typeKeyMismatches();
  checks.push({ name: 'document_type_keys', ok: mismatches === 0, detail: mismatches });

  // Sign: every envelope document OWNED with a tenants/ key; its object in the Sign bucket hashes to
  // source_sha256 (a purged envelope's bytes are expected to be absent and are never re-introduced).
  const coreRef = s.envelopeDocuments.filter((e) => e.source_mode === 'CORE_REF').length;
  const legacy = s.envelopeDocuments.filter((e) => (e.source_object_key ?? '').startsWith(LEGACY_SOURCE_PREFIX)).length;
  const notTenants = s.envelopeDocuments.filter((e) => e.source_mode === 'OWNED' && !(e.source_object_key ?? '').startsWith(SIGN_KEY_ROOT)).length;
  checks.push({ name: 'sign_core_ref_rows', ok: coreRef === 0, detail: coreRef });
  checks.push({ name: 'sign_legacy_keys', ok: legacy === 0, detail: legacy });
  checks.push({ name: 'sign_owned_tenants_keys', ok: notTenants === 0, detail: notTenants });
  const signBad: { id: string; outcome: string }[] = [];
  let signOk = 0;
  let purgedAbsent = 0;
  for (const e of s.envelopeDocuments) {
    const key = e.source_object_key;
    if (e.source_mode !== 'OWNED' || key === null || !key.startsWith(SIGN_KEY_ROOT)) continue;
    const body = await objects.get('sign', key);
    if (body === null) {
      if (e.purged) purgedAbsent += 1;
      else signBad.push({ id: e.id, outcome: 'missing' });
    } else if (sha256Hex(body) !== e.source_sha256) signBad.push({ id: e.id, outcome: 'sha_mismatch' });
    else signOk += 1;
  }
  checks.push({ name: 'sign_objects_sha256', ok: signBad.length === 0, detail: { ok: signOk, purged_absent: purgedAbsent, bad: signBad } });

  // Templates: every template asset in the documents bucket, hashing to its recorded sha256.
  const tplBad: { id: string; outcome: string }[] = [];
  for (const t of s.templateAssets) {
    const body = await objects.get('documents', t.key);
    if (body === null) tplBad.push({ id: t.id, outcome: 'missing' });
    else if (sha256Hex(body) !== t.sha256) tplBad.push({ id: t.id, outcome: 'sha_mismatch' });
  }
  checks.push({ name: 'template_assets_sha256', ok: tplBad.length === 0, detail: { checked: s.templateAssets.length, bad: tplBad } });
  const pendingConv = sourceConversionPlan(s).filter((v) => v.status !== 'DONE').length;
  checks.push({ name: 'source_artifact_conversions_pending', ok: pendingConv === 0, detail: pendingConv });

  const missingRoutes = routePlan(s, c).length;
  checks.push({ name: 'routes_missing', ok: missingRoutes === 0, detail: missingRoutes });

  // A4-2 — every Sign-group row archived whole in sign."LegacyRenderRecord": present, the live row's
  // md5 = the stored JSONB's md5 = row_md5, and its document / envelope / object references as planned.
  const ap = archivePlan(s, c);
  const archiveByTable = {} as Record<MovingTable, ArchiveComparison>;
  const archiveEntries: { table: MovingTable; id: string; row_md5: string | null }[] = [];
  for (const t of MOVING_TABLES) {
    const items = ap.filter((i) => i.table === t);
    const states = items.length === 0 ? [] : await store.compareArchived(t, items.map((i) => i.id));
    archiveByTable[t] = compareArchive(items, states);
    for (const x of states) archiveEntries.push({ table: t, id: x.id, row_md5: x.row_md5 });
  }
  checks.push({
    name: SIGN_GROUP_ARCHIVED_CHECK,
    ok: MOVING_TABLES.every((t) => archiveByTable[t].missing.length === 0 && archiveByTable[t].mismatched.length === 0),
    detail: archiveByTable,
  });

  // A4-3 (D-2) + A4-3a — every Sign-group file's copy in the Sign bucket, hashing to its recorded sha256
  // (a purged envelope's files are expected absent: counted, never checked or re-introduced).
  const lp = legacyRenderPlan(s, c);
  const lpPurged = legacyRenderPurged(s, c);
  const renderBad: { id: string; outcome: string }[] = [];
  for (const r of lp) {
    const body = await objects.get('sign', r.to.key);
    if (body === null) renderBad.push({ id: r.artifact_id, outcome: 'missing' });
    else if (sha256Hex(body) !== r.expected_sha256) renderBad.push({ id: r.artifact_id, outcome: 'sha_mismatch' });
  }
  checks.push({
    name: SIGN_LEGACY_RENDER_OBJECTS_CHECK,
    ok: renderBad.length === 0,
    detail: { checked: lp.length, enveloped: lp.filter((r) => r.envelope_document_id !== null).length, purged_no_copy: lpPurged.length, bad: renderBad },
  });

  // The delete plan's objects (ATS bucket): Sign-group files, template asset objects, and the legacy
  // esign/source objects whose copy is in the Sign bucket. ATS-class artifacts STAY (A3-1).
  const objectsToDelete: DeleteObjectItem[] = [];
  for (const r of lp) {
    // A4-3 / A4-3a / A4-4 — every Sign-group file: deleted only once its Sign-bucket copy is verified.
    objectsToDelete.push({ key: r.from.key, reason: 'SIGN_LEGACY_RENDER', copy: r.to, copy_sha256: r.expected_sha256 });
  }
  for (const a of lpPurged) {
    // A purged envelope's file: not in the Sign bucket by design (never re-introduced), no copy.
    objectsToDelete.push({ key: a.storage_locator, reason: 'SIGN_PURGED', copy: null, copy_sha256: null });
  }
  // Template assets: only those whose documents-bucket copy THIS job made from the same ATS-bucket
  // key (provenance metadata). An asset without that tag (a SOURCE_PDF asset this job created, or an
  // object placed by other means) is never deleted from the ATS bucket; it is counted.
  let templateAssetsLeft = 0;
  for (const t of s.templateAssets) {
    const h = await objects.head('documents', t.key);
    if (h !== null && h.source === `ats:${t.key}`) objectsToDelete.push({ key: t.key, reason: 'TEMPLATE_ASSET', copy: { bucket: 'documents', key: t.key }, copy_sha256: t.sha256 });
    else templateAssetsLeft += 1;
  }
  // Legacy esign/source objects: read from each Sign-bucket copy's provenance tag.
  for (const e of s.envelopeDocuments) {
    const key = e.source_object_key;
    if (e.source_mode !== 'OWNED' || key === null || !key.startsWith(SIGN_KEY_ROOT) || e.purged) continue;
    const from = (await objects.head('sign', key))?.source ?? null;
    if (from !== null && from.startsWith(`ats:${LEGACY_SOURCE_PREFIX}`)) {
      objectsToDelete.push({ key: from.slice('ats:'.length), reason: 'LEGACY_SIGN_SOURCE', copy: { bucket: 'sign', key }, copy_sha256: e.source_sha256 });
    }
  }
  const referenced = await store.atsReferencedKeys(objectsToDelete.map((o) => o.key));
  const seen = new Set<string>();
  const finalObjects = objectsToDelete
    .filter((o) => !referenced.has(o.key) && !seen.has(o.key) && (seen.add(o.key), true))
    .sort((a, b) => a.key.localeCompare(b.key));

  // Last: the in-Postgres proof of zero CORE_REF (A3-3), only once every other check passed.
  if (checks.every((k) => k.ok)) {
    const v = await store.validateOwnedOnly();
    checks.push({ name: 'validate_owned_only_constraint', ok: v.ok, detail: v.error ?? VALIDATE_CONSTRAINT_SQL });
  } else {
    checks.push({ name: 'validate_owned_only_constraint', ok: false, detail: 'not run: an earlier check failed' });
  }

  const rows = deletePlanRows(s);
  return makeRecord({
    kind: RECORD_KIND,
    version: RECORD_VERSION,
    run_id: randomUUID(),
    verified_at: now.toISOString(),
    passed: checks.every((k) => k.ok),
    inventory_digest: digest(sourceSideState(s)),
    post_delete_digest: postDeleteDigest(s),
    archive_digest: archiveDigest(archiveEntries),
    checks,
    delete_plan: { rows: Object.fromEntries(MOVING_TABLES.map((t) => [t, rows[t].length])) as Record<MovingTable, number>, objects: finalObjects, template_assets_left_in_ats_bucket: templateAssetsLeft },
  });
}

// ── Delete gate ──

/** The source-side digest once the delete transaction committed (the 10 tables empty, Sign unchanged). */
export function postDeleteDigest(s: SourceSnapshot): string {
  const empty: SourceSnapshot = { ...s, documents: [], revisions: [], artifacts: [], events: [], associations: [], requirements: [], packets: [], packetItems: [], idempotencyKeys: [], outboxEvents: [] };
  return digest(sourceSideState(empty));
}

export type DeletePhase = 'rows_and_objects' | 'objects_only';

/** A4-2 / A4-4: the checks a verify record must carry, passed, before --delete runs (besides `passed`). */
export function requiredDeleteChecks(): string[] {
  return [...MOVING_TABLES.map((t) => `rows:${t}`), SIGN_GROUP_ARCHIVED_CHECK, SIGN_LEGACY_RENDER_OBJECTS_CHECK];
}

/**
 * The --delete gate: a PASSED, untampered verify record of this version (3: A4 v1.1), carrying a passed
 * `sign_group_archived` and `sign_legacy_render_objects` and every `rows:<table>` check (A4-2 / A4-4:
 * every row about to be deleted has a verified copy, ATS-group in ats_documents, Sign-group in
 * sign."LegacyRenderRecord"); the live source-side digest equal to the verified one (or, on a re-run
 * after the row delete committed, to its recorded post-delete digest: only the object half is then
 * resumed); and env DOCUMENTS_A3_DELETE_AUTHORIZED = the record's run_id.
 */
export function assertDeleteAuthorized(input: { record: VerifyRecord | null; liveInventoryDigest: string; env: Record<string, string | undefined> }): { body: VerifyRecordBody; phase: DeletePhase } {
  const { record } = input;
  if (record === null) throw new CutoverRefusal('NO_VERIFY_RECORD', 'no --verify record was given; run --verify first');
  if (record.body?.kind !== RECORD_KIND || digest(record.body) !== record.record_sha256) {
    throw new CutoverRefusal('RECORD_INVALID', 'the verify record does not hash to its recorded record_sha256');
  }
  if (record.body.passed !== true) throw new CutoverRefusal('VERIFY_NOT_PASSED', 'the recorded --verify did not pass');
  if (record.body.version !== RECORD_VERSION) {
    throw new CutoverRefusal('RECORD_VERSION', `the verify record is version ${String(record.body.version)}; --delete needs a version ${RECORD_VERSION} record (Amendment A4): run --verify again`);
  }
  for (const name of requiredDeleteChecks()) {
    const k = (record.body.checks ?? []).find((x) => x.name === name);
    if (k === undefined || k.ok !== true) {
      const code = name === SIGN_GROUP_ARCHIVED_CHECK || name === SIGN_LEGACY_RENDER_OBJECTS_CHECK ? 'SIGN_GROUP_NOT_ARCHIVED' : 'VERIFY_NOT_PASSED';
      throw new CutoverRefusal(code, `the verify record has no passed ${name} check`);
    }
  }
  let phase: DeletePhase;
  if (record.body.inventory_digest === input.liveInventoryDigest) phase = 'rows_and_objects';
  else if (record.body.post_delete_digest === input.liveInventoryDigest) phase = 'objects_only';
  else throw new CutoverRefusal('STALE_INVENTORY', 'the live source-side inventory differs from the verified one; run --verify again');
  const auth = input.env[DELETE_ENV];
  if (auth === undefined || auth !== record.body.run_id) {
    throw new CutoverRefusal('NOT_AUTHORIZED', `${DELETE_ENV} must equal the verify record's run_id (PO authorization)`);
  }
  return { body: record.body, phase };
}

export interface DeleteSummary {
  run_id: string;
  phase: DeletePhase;
  rows_deleted: Record<MovingTable, number>;
  objects: { requested: number; deleted: number; already_absent: number; skipped: { key: string; reason: string }[] };
}

export async function runDelete(store: CutoverStore, objects: ObjectPort, record: VerifyRecord | null, env: Record<string, string | undefined>): Promise<DeleteSummary> {
  // Gate on the live state first (cheap refusal), then again under the table locks.
  const live = await store.snapshot();
  const { body, phase } = assertDeleteAuthorized({ record, liveInventoryDigest: digest(sourceSideState(live)), env });
  let deleted = zeroTables();
  if (phase === 'rows_and_objects') {
    const rows = deletePlanRows(live);
    for (const t of MOVING_TABLES) {
      if (rows[t].length !== body.delete_plan.rows[t]) throw new CutoverRefusal('STALE_INVENTORY', `documents.${t} has ${rows[t].length} row(s), the record ${body.delete_plan.rows[t]}`);
    }
    deleted = await store.lockedDelete(async (locked, archived) => {
      if (assertDeleteAuthorized({ record, liveInventoryDigest: digest(sourceSideState(locked)), env }).phase !== 'rows_and_objects') {
        throw new CutoverRefusal('STALE_INVENTORY', 'the source rows changed while the delete took its locks');
      }
      // A4-4 — under the locks, BEFORE the append-only rule is switched off: every Sign-group row
      // about to be deleted (DocumentEvent rows included) still has its verified archive copy.
      await assertArchiveHolds(locked, archived, body.archive_digest);
    }, rows);
  }

  // Objects, only after the row delete committed. Each is re-checked: never a key an ATS artifact
  // references, and its copy must still be present with the verified hash.
  const keys = body.delete_plan.objects.map((o) => o.key);
  const referenced = await store.atsReferencedKeys(keys);
  const skipped: { key: string; reason: string }[] = [];
  let done = 0;
  let absent = 0;
  for (const o of body.delete_plan.objects) {
    if (referenced.has(o.key)) {
      skipped.push({ key: o.key, reason: 'REFERENCED_BY_ATS_ARTIFACT' });
      continue;
    }
    if (o.copy !== null) {
      const h = await objects.head(o.copy.bucket, o.copy.key);
      let present = h !== null && !(o.copy_sha256 !== null && h.sha256 !== null && h.sha256 !== o.copy_sha256);
      if (present && o.reason === 'SIGN_LEGACY_RENDER' && (o.copy_sha256 === null || (h?.sha256 ?? null) === null)) {
        // A4-4 / A4-3a — a Sign-group file goes only once its Sign copy is verified by sha256: with no
        // stored checksum the copy is downloaded and hashed.
        const body = o.copy_sha256 === null ? null : await objects.get(o.copy.bucket, o.copy.key);
        present = body !== null && sha256Hex(body) === o.copy_sha256;
      }
      if (!present) {
        skipped.push({ key: o.key, reason: 'COPY_NOT_PRESENT' });
        continue;
      }
    } else if (o.reason === 'SIGN_LEGACY_RENDER') {
      skipped.push({ key: o.key, reason: 'COPY_NOT_PRESENT' });
      continue;
    }
    if ((await objects.head('ats', o.key)) === null) {
      absent += 1; // deleted by an earlier, interrupted run
      continue;
    }
    await objects.delete('ats', o.key);
    done += 1;
  }
  return { run_id: body.run_id, phase, rows_deleted: deleted, objects: { requested: keys.length, deleted: done, already_absent: absent, skipped } };
}

/**
 * A4-4 — the archive half of the delete gate, run inside the locked delete transaction: every
 * Sign-group row of the locked snapshot is archived with equal md5s and its planned references, and
 * the (table, id, row_md5) set equals the verified one (an erasure or a purge that removed an archive
 * row since --verify refuses the delete: run --verify again).
 */
export async function assertArchiveHolds(
  locked: SourceSnapshot,
  archived: (table: MovingTable, ids: string[]) => Promise<ArchiveRowState[]>,
  verifiedDigest: string,
): Promise<void> {
  const ap = archivePlan(locked, classify(locked));
  const entries: { table: MovingTable; id: string; row_md5: string | null }[] = [];
  for (const t of MOVING_TABLES) {
    const items = ap.filter((i) => i.table === t);
    if (items.length === 0) continue;
    const states = await archived(t, items.map((i) => i.id));
    const cmp = compareArchive(items, states);
    if (cmp.missing.length > 0 || cmp.mismatched.length > 0) {
      throw new CutoverRefusal('SIGN_GROUP_NOT_ARCHIVED', `${t}: ${cmp.missing.length} Sign-group row(s) without an archive copy, ${cmp.mismatched.length} with a different one`);
    }
    for (const x of states) entries.push({ table: t, id: x.id, row_md5: x.row_md5 });
  }
  if (archiveDigest(entries) !== verifiedDigest) {
    throw new CutoverRefusal('STALE_ARCHIVE', 'sign."LegacyRenderRecord" differs from the verified archive; run --verify again');
  }
}

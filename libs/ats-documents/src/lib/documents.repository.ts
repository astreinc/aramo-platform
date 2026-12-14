import { randomUUID } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import { PrismaService } from './prisma/prisma.service.js';
import { DocumentIdempotencyService } from './idempotency.service.js';
import {
  DocumentIdempotencyConflictError,
  DocumentIllegalTransitionError,
  DocumentNotFoundError,
} from './domain/errors.js';

// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-1 — moved from libs/documents
// to libs/ats-documents: every read and write below is on the ATS's own schema, ats_documents. The
// document-type catalog methods (createDocumentType / listDocumentTypes) stayed with documents-service
// (libs/documents DocumentTypeCatalogRepository).
//
// DOC-1a boundary 3 — transactional write semantics.
//
// PO rule (2026-09-21): a real state change writes the Document row + EXACTLY
// ONE DocumentEvent + EXACTLY ONE OutboxEvent in the SAME $transaction. A no-op
// transition (requested state == current state) appends NEITHER. OutboxEvent
// stays local to the documents schema — the publisher drain is deferred to the
// external-event-bus work in the LOCKED program (not wired here).

export interface DocumentAssociationInput {
  resource_type: string;
  resource_id: string;
  relationship: string;
}

export interface CreateDocumentInput {
  tenant_id: string;
  document_type_id: string;
  // Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-1 — the type is stored with
  // the document (no FK into documents): its key (the readiness check filters on it) and its name (the
  // Talent 360 documents card label). The caller knows them (RTR / offer constants) or resolved them
  // through documents-service's document-type contract (the generic route).
  document_type_key: string;
  document_type_name: string;
  title: string;
  execution_mode: string;
  source_kind: string;
  created_by: string;
  associations?: DocumentAssociationInput[];
  correlation_id?: string;
  request_id?: string;
}

export interface PrepareDocumentInput {
  tenant_id: string;
  document_id: string;
  actor_id: string;
  correlation_id?: string;
  request_id?: string;
}

export interface IdempotencyContext {
  key: string;
  request_hash: string;
}

@Injectable()
export class DocumentsRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly idempotency: DocumentIdempotencyService,
  ) {}

  async createDocument(input: CreateDocumentInput, idempotency?: IdempotencyContext) {
    if (idempotency !== undefined) {
      const pre = await this.idempotency.lookup(input.tenant_id, idempotency.key, idempotency.request_hash);
      if (pre.kind === 'replay') return this.reloadReplay(input.tenant_id, pre.response_body);
      if (pre.kind === 'conflict') throw new DocumentIdempotencyConflictError(idempotency.key);
    }
    const documentId = randomUUID();
    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.document.create({
          data: {
            id: documentId,
            tenant_id: input.tenant_id,
            document_type_id: input.document_type_id,
            document_type_key: input.document_type_key,
            document_type_name: input.document_type_name,
            title: input.title,
            status: 'DRAFT',
            execution_mode: input.execution_mode,
            source_kind: input.source_kind,
            created_by: input.created_by,
          },
        });
        for (const a of input.associations ?? []) {
          await tx.documentAssociation.create({
            data: {
              id: randomUUID(),
              tenant_id: input.tenant_id,
              document_id: documentId,
              resource_type: a.resource_type,
              resource_id: a.resource_id,
              relationship: a.relationship,
              created_by: input.created_by,
            },
          });
        }
        // Exactly one lifecycle event.
        await tx.documentEvent.create({
          data: {
            id: randomUUID(),
            tenant_id: input.tenant_id,
            document_id: documentId,
            event_type: 'DOCUMENT_CREATED',
            actor_type: 'USER',
            actor_id: input.created_by,
            correlation_id: input.correlation_id ?? null,
            request_id: input.request_id ?? null,
            payload: { document_type_id: input.document_type_id },
          },
        });
        // Exactly one outbox row (local; publisher deferred).
        await tx.outboxEvent.create({
          data: {
            id: randomUUID(),
            tenant_id: input.tenant_id,
            event_type: 'document.created.v1',
            event_payload: { document_id: documentId, document_type_id: input.document_type_id },
          },
        });
        // Consumed-key write inside the SAME transaction (rollback removes it).
        if (idempotency !== undefined) {
          await tx.idempotencyKey.create({
            data: {
              id: randomUUID(),
              tenant_id: input.tenant_id,
              key: idempotency.key,
              request_hash: idempotency.request_hash,
              response_status: 201,
              response_body: { document_id: documentId },
            },
          });
        }
        return tx.document.findFirstOrThrow({ where: { id: documentId } });
      });
    } catch (e) {
      // Concurrent create with the same key collided on the unique index —
      // re-check committed state and replay or conflict.
      if (idempotency !== undefined && DocumentIdempotencyService.isUniqueViolation(e)) {
        const post = await this.idempotency.lookup(input.tenant_id, idempotency.key, idempotency.request_hash);
        if (post.kind === 'replay') return this.reloadReplay(input.tenant_id, post.response_body);
        if (post.kind === 'conflict') throw new DocumentIdempotencyConflictError(idempotency.key);
      }
      throw e;
    }
  }

  // Pipeline & RTR Recon Remediation Directive v1.0 §2 R2 (DEF-8; RTR-1 §24 "Do not create duplicate
  // Documents or envelopes") — create a DRAFT document, OR return the live DRAFT that already exists
  // for the same tenant × type × associations. The lookup and the insert run in ONE transaction
  // serialized by a transaction-scoped advisory lock keyed on that identity, so two concurrent
  // requests produce exactly one document. No migration (no uniqueness index exists for this).
  async createDocumentReusingDraft(input: CreateDocumentInput): Promise<{ document: { id: string; status: string }; reused: boolean }> {
    const assoc = input.associations ?? [];
    const key = [
      'doc-draft',
      input.tenant_id,
      input.document_type_id,
      ...assoc.map((a) => `${a.resource_type}:${a.resource_id}:${a.relationship}`).sort(),
    ].join('|');
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
      const existing = await tx.document.findFirst({
        where: {
          tenant_id: input.tenant_id,
          document_type_id: input.document_type_id,
          status: 'DRAFT',
          AND: assoc.map((a) => ({
            associations: {
              some: { resource_type: a.resource_type, resource_id: a.resource_id, relationship: a.relationship },
            },
          })),
        },
        orderBy: { created_at: 'desc' },
      });
      if (existing !== null) return { document: existing, reused: true };
      const documentId = randomUUID();
      await tx.document.create({
        data: {
          id: documentId,
          tenant_id: input.tenant_id,
          document_type_id: input.document_type_id,
          document_type_key: input.document_type_key,
          document_type_name: input.document_type_name,
          title: input.title,
          status: 'DRAFT',
          execution_mode: input.execution_mode,
          source_kind: input.source_kind,
          created_by: input.created_by,
        },
      });
      for (const a of assoc) {
        await tx.documentAssociation.create({
          data: {
            id: randomUUID(),
            tenant_id: input.tenant_id,
            document_id: documentId,
            resource_type: a.resource_type,
            resource_id: a.resource_id,
            relationship: a.relationship,
            created_by: input.created_by,
          },
        });
      }
      await tx.documentEvent.create({
        data: {
          id: randomUUID(),
          tenant_id: input.tenant_id,
          document_id: documentId,
          event_type: 'DOCUMENT_CREATED',
          actor_type: 'USER',
          actor_id: input.created_by,
          correlation_id: input.correlation_id ?? null,
          request_id: input.request_id ?? null,
          payload: { document_type_id: input.document_type_id },
        },
      });
      await tx.outboxEvent.create({
        data: {
          id: randomUUID(),
          tenant_id: input.tenant_id,
          event_type: 'document.created.v1',
          event_payload: { document_id: documentId, document_type_id: input.document_type_id },
        },
      });
      return { document: await tx.document.findFirstOrThrow({ where: { id: documentId } }), reused: false };
    });
  }

  async getDocument(tenant_id: string, id: string) {
    const doc = await this.prisma.document.findFirst({ where: { tenant_id, id } });
    if (doc === null) throw new DocumentNotFoundError(id);
    return doc;
  }

  // Talent Lifecycle R1–R5 Impl Directive v1.2 §5.6 — the requisition a document is REGARDING
  // (null when it has none in this tenant). Generic + workflow-neutral; the RTR send / remind
  // paths use it for the pre-send CONTACT_SEND gate (their inputs carry no requisition id).
  async findRegardingRequisitionId(tenant_id: string, document_id: string): Promise<string | null> {
    const a = await this.prisma.documentAssociation.findFirst({
      where: { tenant_id, document_id, resource_type: 'REQUISITION', relationship: 'REGARDING' },
      select: { resource_id: true },
    });
    return a?.resource_id ?? null;
  }

  async listDocuments(tenant_id: string) {
    return this.prisma.document.findMany({ where: { tenant_id }, orderBy: { created_at: 'desc' } });
  }

  // RTR-TEMPLATE-1 (§12, INV-3) — the document's current (latest) revision.
  // Generic + workflow-neutral. Lets the RTR send path consume the EXACT frozen
  // revision produced at request time (same bytes/hash/template_version_id)
  // instead of re-rendering. Returns null when no revision exists yet.
  async getCurrentRevision(tenant_id: string, document_id: string) {
    return this.prisma.documentRevision.findFirst({
      where: { tenant_id, document_id },
      orderBy: { revision_number: 'desc' },
    });
  }

  async addAssociation(input: {
    tenant_id: string;
    document_id: string;
    resource_type: string;
    resource_id: string;
    relationship: string;
    created_by: string;
  }) {
    // Tenant-scoped existence check (a cross-tenant document is NOT FOUND).
    await this.getDocument(input.tenant_id, input.document_id);
    return this.prisma.documentAssociation.create({
      data: {
        id: randomUUID(),
        tenant_id: input.tenant_id,
        document_id: input.document_id,
        resource_type: input.resource_type,
        resource_id: input.resource_id,
        relationship: input.relationship,
        created_by: input.created_by,
      },
    });
  }

  async listEvents(tenant_id: string, document_id: string) {
    await this.getDocument(tenant_id, document_id);
    return this.prisma.documentEvent.findMany({
      where: { tenant_id, document_id },
      orderBy: { occurred_at: 'asc' },
    });
  }

  async listArtifacts(tenant_id: string, document_id: string, role?: string) {
    await this.getDocument(tenant_id, document_id);
    return this.prisma.documentArtifact.findMany({
      // OC-8 — optional artifact_role filter (EXECUTED vs EXECUTION_CERTIFICATE …).
      where: { tenant_id, document_id, ...(role !== undefined ? { artifact_role: role } : {}) },
      orderBy: { created_at: 'asc' },
    });
  }

  // Documents Amendment A3-5 (LOCKED) — the ATS privacy read API: how many of a tenant's document
  // artifacts are under legal hold (the count the platform-admin privacy inspector read directly before).
  async countArtifactsOnLegalHold(tenant_id: string): Promise<number> {
    return this.prisma.documentArtifact.count({ where: { tenant_id, legal_hold: true } });
  }

  // DOC-5 (R-5-11, PL-1) — the same-document executed predicate. Returns the
  // single canonical Document that, in ONE row, is this tenant's, of the given
  // DocumentType key, status=EXECUTED, and simultaneously satisfies EVERY given
  // association (each `some` scoped to the SAME document's associations relation
  // via a distinct AND clause). Opaque refs only — no ATS import. NOT satisfied
  // by separate documents, a single association alone, or a non-EXECUTED status.
  async findExecutedByTypeAndAssociations(input: {
    tenant_id: string;
    document_type_key: string;
    associations: readonly { resource_type: string; resource_id: string; relationship: string }[];
  }) {
    return this.prisma.document.findFirst({
      where: {
        tenant_id: input.tenant_id,
        status: 'EXECUTED',
        document_type_key: input.document_type_key,
        AND: input.associations.map((a) => ({
          associations: { some: { resource_type: a.resource_type, resource_id: a.resource_id, relationship: a.relationship } },
        })),
      },
    });
  }

  // RTR-TEMPLATE-1 (§14, §15) — the same-document predicate WITHOUT a status
  // filter: every Document of this type jointly satisfying all associations, most
  // recent first. Generic/workflow-neutral; the caller (apps/ats-service) applies the RTR
  // current-selection precedence (non-terminal → most-recent-executed → most-recent).
  async findDocumentsByTypeKeyAndAssociations(input: {
    tenant_id: string;
    document_type_key: string;
    associations: readonly { resource_type: string; resource_id: string; relationship: string }[];
  }) {
    return this.prisma.document.findMany({
      where: {
        tenant_id: input.tenant_id,
        document_type_key: input.document_type_key,
        AND: input.associations.map((a) => ({
          associations: { some: { resource_type: a.resource_type, resource_id: a.resource_id, relationship: a.relationship } },
        })),
      },
      orderBy: { created_at: 'desc' },
    });
  }

  // Requisition Talent Board (TB-4) — BATCHED: the SET of talent ids that have an EXECUTED
  // document of this type jointly associated to the EXACT requisition (REGARDING) AND to
  // themselves as SUBJECT — the same-document predicate, evaluated for a whole talent set in
  // ONE query (never a per-talent `findExecutedByTypeAndAssociations` loop — directive §19).
  // Read-only; tenant-scoped. Empty talent set → empty Set.
  async findExecutedSubjectTalentIds(input: {
    tenant_id: string;
    document_type_key: string;
    requisition_id: string;
    talent_ids: readonly string[];
  }): Promise<Set<string>> {
    const out = new Set<string>();
    if (input.talent_ids.length === 0) return out;
    const wanted = new Set(input.talent_ids);
    const docs = await this.prisma.document.findMany({
      where: {
        tenant_id: input.tenant_id,
        status: 'EXECUTED',
        document_type_key: input.document_type_key,
        AND: [
          { associations: { some: { resource_type: 'REQUISITION', resource_id: input.requisition_id, relationship: 'REGARDING' } } },
          { associations: { some: { resource_type: 'TALENT', resource_id: { in: Array.from(wanted) }, relationship: 'SUBJECT' } } },
        ],
      },
      select: {
        associations: {
          where: { resource_type: 'TALENT', relationship: 'SUBJECT' },
          select: { resource_id: true },
        },
      },
    });
    for (const d of docs) {
      for (const a of d.associations) {
        if (wanted.has(a.resource_id)) out.add(a.resource_id);
      }
    }
    return out;
  }

  // Requisition Talent Board (TB-chips) — BATCHED current-document STATUS per SUBJECT talent for
  // ONE requisition (the 3-state RTR board chip). Mirrors findExecutedSubjectTalentIds' batched
  // join, but returns the CURRENT document's write-authoritative status per talent, selected with
  // the SAME precedence the per-pair rtr-orchestrator.current() uses (selectCurrent): first
  // non-terminal (not EXECUTED/VOIDED), else first EXECUTED, else most-recent. Caller maps the
  // raw status to the chip's 3-state. ONE query; a talent with no document is simply absent from
  // the Map. Read-only, tenant-scoped. Empty talent set → empty Map.
  async findCurrentDocStatusBySubjectTalentIds(input: {
    tenant_id: string;
    document_type_key: string;
    requisition_id: string;
    talent_ids: readonly string[];
  }): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (input.talent_ids.length === 0) return out;
    const wanted = new Set(input.talent_ids);
    const docs = await this.prisma.document.findMany({
      where: {
        tenant_id: input.tenant_id,
        document_type_key: input.document_type_key,
        AND: [
          { associations: { some: { resource_type: 'REQUISITION', resource_id: input.requisition_id, relationship: 'REGARDING' } } },
          { associations: { some: { resource_type: 'TALENT', resource_id: { in: Array.from(wanted) }, relationship: 'SUBJECT' } } },
        ],
      },
      select: {
        status: true,
        associations: {
          where: { resource_type: 'TALENT', relationship: 'SUBJECT' },
          select: { resource_id: true },
        },
      },
      orderBy: { created_at: 'desc' }, // created_at desc → selectCurrentDocStatus precedence holds
    });
    // Group each talent's statuses (created_at desc preserved), then apply the current-selection
    // precedence. A document carries exactly one SUBJECT talent, but the join may surface several
    // documents for the same talent (re-issued RTRs) — the precedence picks the live one.
    const byTalent = new Map<string, string[]>();
    for (const d of docs) {
      for (const a of d.associations) {
        if (!wanted.has(a.resource_id)) continue;
        const list = byTalent.get(a.resource_id);
        if (list === undefined) byTalent.set(a.resource_id, [d.status]);
        else list.push(d.status);
      }
    }
    for (const [talentId, statuses] of byTalent) out.set(talentId, selectCurrentDocStatus(statuses));
    return out;
  }

  // Talent 360 — list a TALENT's documents (those where the Talent is the
  // SUBJECT) for the person-centric read projection. Returns the lean fields the
  // Overview documents card shows: identity, type key/name, status, executed_at
  // (the authoritative signed instant — status='EXECUTED' + executed_at IS the
  // signed outcome in the documents schema; no esign cross-schema join needed),
  // plus the REGARDING requisition association so a document can carry its
  // requisition context ("RTR · Freddie Mac"). Tenant-scoped, opaque refs only,
  // read-only, bounded. Empty result → []. The Talent surface DISPLAYS this;
  // Documents remains the authority (directive §13).
  async listForTalent(input: {
    tenant_id: string;
    talent_record_id: string;
    limit?: number;
  }): Promise<
    Array<{
      id: string;
      title: string;
      document_type_key: string;
      document_type_name: string;
      status: string;
      executed_at: string | null;
      created_at: string;
      regarding_requisition_id: string | null;
      esign_copy: EsignCopyStatus | null;
    }>
  > {
    const take = Math.min(input.limit ?? 100, 200);
    const docs = await this.prisma.document.findMany({
      where: {
        tenant_id: input.tenant_id,
        associations: {
          some: {
            resource_type: 'TALENT',
            resource_id: input.talent_record_id,
            relationship: 'SUBJECT',
          },
        },
      },
      select: {
        id: true,
        title: true,
        status: true,
        executed_at: true,
        created_at: true,
        document_type_key: true,
        document_type_name: true,
        associations: {
          where: { resource_type: 'REQUISITION', relationship: 'REGARDING' },
          select: { resource_id: true },
        },
      },
      orderBy: { created_at: 'desc' },
      take,
    });
    const copies = await this.esignCopyStatuses(input.tenant_id, docs.map((d) => d.id));
    return docs.map((d) => ({
      id: d.id,
      title: d.title,
      document_type_key: d.document_type_key,
      document_type_name: d.document_type_name,
      status: d.status,
      executed_at: d.executed_at === null ? null : d.executed_at.toISOString(),
      created_at: d.created_at.toISOString(),
      regarding_requisition_id: d.associations[0]?.resource_id ?? null,
      esign_copy: copies.get(d.id) ?? null,
    }));
  }

  // Retention and Purge directive (ebd41d99) W11 — whether Aramo Sign still holds its own
  // copy of a document signed through Aramo Sign. Read-only, derived from DocumentEvents:
  //   held             a native Aramo Sign execution was written back (DOCUMENT_EXECUTED
  //                    carrying certificate_sha256, no external provider) and no purge fact
  //   purge_scheduled  Sign queued its copy for purge (ESIGN_SOURCE_COPY_PURGE_STATE *_queued);
  //                    `at` = Sign's purge_due_at (the recorded time for facts without one)
  //   purged           Sign purged its copy (ESIGN_SOURCE_COPY_PURGED); `at` = when recorded
  // A dequeue returns the status to held. The ATS's own stored copy is never affected.
  async esignCopyStatuses(tenant_id: string, document_ids: readonly string[]): Promise<Map<string, EsignCopyStatus>> {
    const out = new Map<string, EsignCopyStatus>();
    if (document_ids.length === 0) return out;
    const events = await this.prisma.documentEvent.findMany({
      where: { tenant_id, document_id: { in: [...document_ids] }, event_type: { in: ['DOCUMENT_EXECUTED', 'ESIGN_SOURCE_COPY_PURGE_STATE', 'ESIGN_SOURCE_COPY_PURGED'] } },
      select: { document_id: true, event_type: true, payload: true, occurred_at: true },
      orderBy: [{ occurred_at: 'asc' }, { id: 'asc' }],
    });
    for (const e of events) {
      const p = (e.payload ?? {}) as Record<string, unknown>;
      const current = out.get(e.document_id);
      if (current?.status === 'purged') continue;
      if (e.event_type === 'ESIGN_SOURCE_COPY_PURGED') {
        out.set(e.document_id, { status: 'purged', at: e.occurred_at.toISOString() });
      } else if (e.event_type === 'ESIGN_SOURCE_COPY_PURGE_STATE') {
        const state = typeof p['purge_state'] === 'string' ? p['purge_state'] : '';
        const due = typeof p['purge_due_at'] === 'string' ? p['purge_due_at'] : null;
        if (state.endsWith('_queued')) out.set(e.document_id, { status: 'purge_scheduled', at: due ?? e.occurred_at.toISOString() });
        else if (state === 'documents_dequeued') out.set(e.document_id, { status: 'held', at: null });
      } else if (typeof p['certificate_sha256'] === 'string' && p['provider'] === undefined && current === undefined) {
        out.set(e.document_id, { status: 'held', at: null });
      }
    }
    return out;
  }

  // Talent 360 document preview — the CONTENT artifact of a document that is
  // SUBJECT-associated to the given resource (tenant-scoped; null when absent,
  // cross-tenant, or not that resource's). Metadata only — the caller reads the
  // bytes through the DocumentStoragePort. Preference: the executed copy, else the
  // prepared rendition, else the original upload (newest of the chosen role).
  // Returns the REGARDING requisition ids so the caller can apply visibility.
  async findContentArtifactForSubject(input: {
    tenant_id: string;
    document_id: string;
    resource_type: string;
    resource_id: string;
  }): Promise<{
    document_id: string;
    title: string;
    regarding_requisition_ids: string[];
    storage_locator: string;
    mime_type: string;
    byte_size: number;
  } | null> {
    const doc = await this.prisma.document.findFirst({
      where: {
        id: input.document_id,
        tenant_id: input.tenant_id,
        associations: {
          some: {
            resource_type: input.resource_type,
            resource_id: input.resource_id,
            relationship: 'SUBJECT',
          },
        },
      },
      select: {
        id: true,
        title: true,
        associations: {
          where: { resource_type: 'REQUISITION', relationship: 'REGARDING' },
          select: { resource_id: true },
        },
      },
    });
    if (doc === null) return null;
    const artifacts = await this.prisma.documentArtifact.findMany({
      where: {
        tenant_id: input.tenant_id,
        document_id: doc.id,
        artifact_role: { in: ['EXECUTED', 'RENDERED_UNSIGNED', 'SOURCE_UPLOAD'] },
      },
      select: { artifact_role: true, storage_locator: true, mime_type: true, byte_size: true },
      orderBy: { created_at: 'desc' },
    });
    const artifact =
      artifacts.find((a) => a.artifact_role === 'EXECUTED') ??
      artifacts.find((a) => a.artifact_role === 'RENDERED_UNSIGNED') ??
      artifacts.find((a) => a.artifact_role === 'SOURCE_UPLOAD') ??
      null;
    if (artifact === null) return null;
    return {
      document_id: doc.id,
      title: doc.title,
      regarding_requisition_ids: [...new Set(doc.associations.map((a) => a.resource_id))],
      storage_locator: artifact.storage_locator,
      mime_type: artifact.mime_type,
      byte_size: artifact.byte_size,
    };
  }

  // DOC-5 (R-5-11) — is a document of this type REQUIRED for a resource? Returns
  // the DocumentRequirement (or null). The readiness gate uses this to stay
  // CONDITIONAL: a submit is gated on RTR ONLY when such a requirement exists, so
  // submits with no RTR requirement are never denied. Opaque refs; no ATS import.
  async findRequirement(input: {
    tenant_id: string;
    document_type_id: string;
    resource_type: string;
    resource_id: string;
  }) {
    return this.prisma.documentRequirement.findFirst({
      where: {
        tenant_id: input.tenant_id,
        document_type_id: input.document_type_id,
        resource_type: input.resource_type,
        resource_id: input.resource_id,
      },
    });
  }

  // DOC-5 (R-5-11) — idempotently ensure a document requirement exists for a
  // resource (the readiness gate's CONDITIONAL trigger). Returns the existing or
  // newly-created UNSATISFIED requirement. Opaque refs; no ATS import.
  async ensureRequirement(input: {
    tenant_id: string;
    document_type_id: string;
    document_type_key: string;
    resource_type: string;
    resource_id: string;
    created_by: string;
  }) {
    const existing = await this.findRequirement(input);
    if (existing !== null) return existing;
    return this.prisma.documentRequirement.create({
      data: {
        id: randomUUID(),
        tenant_id: input.tenant_id,
        document_type_id: input.document_type_id,
        document_type_key: input.document_type_key,
        resource_type: input.resource_type,
        resource_id: input.resource_id,
        status: 'UNSATISFIED',
        created_by: input.created_by,
      },
    });
  }

  private async reloadReplay(tenant_id: string, responseBody: unknown) {
    const id = (responseBody as { document_id?: string } | null)?.document_id;
    if (id === undefined) {
      throw new Error('idempotency replay: stored response_body missing document_id');
    }
    return this.prisma.document.findFirstOrThrow({ where: { tenant_id, id } });
  }

  async prepareDocument(input: PrepareDocumentInput) {
    const existing = await this.prisma.document.findFirst({
      where: { tenant_id: input.tenant_id, id: input.document_id },
    });
    if (existing === null) {
      throw new DocumentNotFoundError(input.document_id);
    }
    // No-op rule: requested state == current state -> append NOTHING.
    if (existing.status === 'PREPARED') {
      return existing;
    }
    if (existing.status !== 'DRAFT') {
      throw new DocumentIllegalTransitionError(existing.status, 'PREPARED');
    }
    return this.prisma.$transaction(async (tx) => {
      await tx.document.update({
        where: { id: input.document_id },
        data: { status: 'PREPARED', prepared_at: new Date() },
      });
      await tx.documentEvent.create({
        data: {
          id: randomUUID(),
          tenant_id: input.tenant_id,
          document_id: input.document_id,
          event_type: 'DOCUMENT_PREPARED',
          actor_type: 'USER',
          actor_id: input.actor_id,
          correlation_id: input.correlation_id ?? null,
          request_id: input.request_id ?? null,
          payload: {},
        },
      });
      await tx.outboxEvent.create({
        data: {
          id: randomUUID(),
          tenant_id: input.tenant_id,
          event_type: 'document.prepared.v1',
          event_payload: { document_id: input.document_id },
        },
      });
      return tx.document.findFirstOrThrow({ where: { id: input.document_id } });
    });
  }

  // Pipeline & RTR Recon Remediation Directive v1.0 §2 R2 (DEF-12; RTR-TEMPLATE-1 §18 backend-derived
  // state) — record that the document's signing ENDED without execution: the signer declined
  // (DECLINED), the window passed (EXPIRED), or the sender withdrew it (VOIDED). Only a document
  // awaiting signature moves (PREPARED / EXECUTION_PENDING); EXECUTED is never overwritten and a
  // repeat of the same outcome is a no-op (idempotent redelivery). Returns whether it changed.
  async markSigningEnded(input: {
    tenant_id: string;
    document_id: string;
    status: 'DECLINED' | 'EXPIRED' | 'VOIDED';
    actor_id: string;
    correlation_id?: string;
    request_id?: string;
  }): Promise<{ changed: boolean; status: string }> {
    return this.prisma.$transaction(async (tx) => {
      const won = await tx.document.updateMany({
        where: {
          tenant_id: input.tenant_id,
          id: input.document_id,
          status: { in: SIGNING_AWAITED_STATUSES },
        },
        data: { status: input.status, ...(input.status === 'VOIDED' ? { voided_at: new Date() } : {}) },
      });
      if (won.count !== 1) {
        const current = await tx.document.findFirst({
          where: { tenant_id: input.tenant_id, id: input.document_id },
          select: { status: true },
        });
        if (current === null) throw new DocumentNotFoundError(input.document_id);
        return { changed: false, status: current.status };
      }
      await tx.documentEvent.create({
        data: {
          id: randomUUID(),
          tenant_id: input.tenant_id,
          document_id: input.document_id,
          event_type: `DOCUMENT_${input.status}`,
          actor_type: 'SYSTEM',
          actor_id: input.actor_id,
          correlation_id: input.correlation_id ?? null,
          request_id: input.request_id ?? null,
          payload: {},
        },
      });
      await tx.outboxEvent.create({
        data: {
          id: randomUUID(),
          tenant_id: input.tenant_id,
          event_type: `document.${input.status.toLowerCase()}.v1`,
          event_payload: { document_id: input.document_id },
        },
      });
      return { changed: true, status: input.status };
    });
  }

  // Aramo Sign Retention and Purge directive (ebd41d99) W11 — Aramo Sign reported a purge
  // fact for the envelope this Document was routed to (sign.envelope.purge.v1, or a 410
  // ENVELOPE_PURGED on the executed-artifact pull). Appends ONE DocumentEvent recording that
  // Sign's own copy is queued / dequeued / gone. The ATS's stored copy (its artifacts,
  // status and every other row) is never touched. Idempotent per (document, fact key): a
  // redelivered event records nothing new.
  async recordEsignCopyPurgeFact(input: {
    tenant_id: string;
    document_id: string;
    fact_key: string; // the Sign event_id, or a stable key for a 410 pull
    envelope_id: string;
    purge_state: string;
    reason: string | null;
    purge_due_at?: string | null;
    actor_id: string;
    correlation_id?: string;
    request_id?: string;
  }): Promise<{ recorded: boolean }> {
    const event_type = input.purge_state === 'executed' ? 'ESIGN_SOURCE_COPY_PURGED' : 'ESIGN_SOURCE_COPY_PURGE_STATE';
    return this.prisma.$transaction(async (tx) => {
      const doc = await tx.document.findFirst({ where: { tenant_id: input.tenant_id, id: input.document_id }, select: { id: true } });
      if (doc === null) throw new DocumentNotFoundError(input.document_id);
      const seen = await tx.documentEvent.findFirst({
        where: { tenant_id: input.tenant_id, document_id: input.document_id, event_type, payload: { path: ['fact_key'], equals: input.fact_key } },
        select: { id: true },
      });
      if (seen !== null) return { recorded: false };
      await tx.documentEvent.create({
        data: {
          id: randomUUID(),
          tenant_id: input.tenant_id,
          document_id: input.document_id,
          event_type,
          actor_type: 'SYSTEM',
          actor_id: input.actor_id,
          correlation_id: input.correlation_id ?? null,
          request_id: input.request_id ?? null,
          payload: { fact_key: input.fact_key, envelope_id: input.envelope_id, purge_state: input.purge_state, reason: input.reason, purge_due_at: input.purge_due_at ?? null },
        },
      });
      return { recorded: true };
    });
  }
}

// Retention and Purge directive W11 — Aramo Sign's own copy of a signed document.
export interface EsignCopyStatus {
  status: 'held' | 'purge_scheduled' | 'purged';
  at: string | null; // ISO: purge due date while scheduled, when purged once executed; null while held
}

// R2 (DEF-12) — the statuses in which a document is awaiting signature.
const SIGNING_AWAITED_STATUSES = ['PREPARED', 'EXECUTION_PENDING'];

// R2 (DEF-12) — a document whose signing ended without execution is never the "live" current one.
const ENDED_UNEXECUTED_STATUSES: ReadonlySet<string> = new Set(['VOIDED', 'DECLINED', 'EXPIRED']);

// The current-document status among a talent's documents (passed created_at desc), mirroring
// rtr-orchestrator.selectCurrent EXACTLY so a batched board chip matches the per-pair drawer read:
// first non-terminal (not EXECUTED/VOIDED) → first EXECUTED → most-recent. The caller only passes
// NON-EMPTY arrays (a talent is present only with ≥1 document); the final 'VOIDED' is an
// unreachable, type-satisfying floor (it maps to the mute NOT_SENT chip, never a false Confirmed).
function selectCurrentDocStatus(statuses: readonly string[]): string {
  const live = statuses.find((s) => s !== 'EXECUTED' && !ENDED_UNEXECUTED_STATUSES.has(s));
  const executed = statuses.find((s) => s === 'EXECUTED');
  return live ?? executed ?? statuses[0] ?? 'VOIDED';
}

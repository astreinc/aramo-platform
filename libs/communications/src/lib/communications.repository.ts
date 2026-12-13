import { Injectable } from '@nestjs/common';

import { PrismaService } from './prisma/prisma.service.js';
import type {
  CommunicationChannel,
  CommunicationDirection,
  CommunicationDispositionOutcome,
  CommunicationEvidenceAuthority,
  CommunicationInteractionStatus,
  CommunicationProviderIdentityStatus,
  CommunicationRelationType,
  CommunicationSubjectType,
} from './domain/communication-enums.js';

// COMM-V1 — tenant-first persistence for the five communications tables
// (COMM-B1). Every query LEADS with tenant_id; a cross-tenant id is NOT FOUND
// (tenant-safe), never an info leak. No secret or raw provider payload is
// written by any method (R-COMM-CONNECTION / R-COMM-RAW-PAYLOAD).

export interface InteractionRow {
  id: string;
  tenant_id: string;
  site_id: string | null;
  channel: CommunicationChannel;
  direction: CommunicationDirection;
  status: CommunicationInteractionStatus;
  integration_connection_id: string;
  provider_interaction_id: string | null;
  provider_call_id: string | null;
  provider_call_history_uuid: string | null;
  provider_call_element_id: string | null;
  initiated_by_id: string | null;
  from_address: string;
  to_address: string;
  idempotency_key: string | null;
  join_reference: string | null;
  subject: string | null;
  body: string | null;
  // D-EMAIL-TPL-1 (ET-8) — descriptive template provenance (nullable).
  template_key: string | null;
  template_id: string | null;
  started_at: Date | null;
  ringing_at: Date | null;
  connected_at: Date | null;
  ended_at: Date | null;
  duration_seconds: number | null;
  created_at: Date;
  updated_at: Date;
}

// COMM-C2A — a minimal interaction row for the voice-evidence projection: the
// interaction id + status + created_at, plus its disposition outcomes (newest
// first). Deliberately narrow — the projection only needs status + outcomes.
export interface VoiceEvidenceInteractionRow {
  id: string;
  status: CommunicationInteractionStatus;
  evidence_authority: CommunicationEvidenceAuthority;
  created_at: Date;
  dispositions: { disposition: CommunicationDispositionOutcome; dispositioned_at: Date }[];
}

export interface InteractionStatusPatch {
  status: CommunicationInteractionStatus;
  started_at?: Date;
  ringing_at?: Date;
  connected_at?: Date;
  ended_at?: Date;
  duration_seconds?: number;
  provider_call_id?: string;
  provider_call_history_uuid?: string;
  provider_call_element_id?: string;
}

// Recruiter-attested two-way voice dispositions — the directive-locked set that marks a voice
// interaction as a genuine two-way conversation. MUST mirror VoiceEvidenceReaderAdapter's
// QUALIFYING_TWO_WAY_DISPOSITIONS (apps/ats-service) so the batched board chip and the per-pair drawer
// read agree; the set is directive-locked, so it is stable across the two read sites.
const VOICE_TWO_WAY_DISPOSITIONS: ReadonlySet<string> = new Set([
  'connected',
  'interested',
  'callback_requested',
  'follow_up_required',
  // Talent Lifecycle R1–R5 Impl Directive v1.2 §7.4 (S4) — a recruiter response confirmation's
  // disposition (previously written as `connected`); keeps the two read sites' output unchanged.
  'response_confirmed',
]);

@Injectable()
export class CommunicationsRepository {
  constructor(private readonly prisma: PrismaService) {}

  // ---- CommunicationInteraction (system of record) ----

  async createInteraction(args: {
    tenant_id: string;
    site_id?: string | null;
    channel: CommunicationChannel;
    direction: CommunicationDirection;
    integration_connection_id: string;
    from_address: string;
    to_address: string;
    initiated_by_id?: string | null;
    // COMM-C2B — optional terminal status + idempotency key for outbound email;
    // meeting fields (provider id, join reference/URL, scheduled window).
    status?: CommunicationInteractionStatus;
    idempotency_key?: string | null;
    provider_interaction_id?: string | null;
    join_reference?: string | null;
    // COMM-C4 — final sent subject/body for an email-channel interaction.
    subject?: string | null;
    body?: string | null;
    // D-EMAIL-TPL-1 (ET-8) — descriptive template provenance (nullable). Stored
    // verbatim; never re-resolved. The caller maps the code-default sentinel → null.
    template_key?: string | null;
    template_id?: string | null;
    started_at?: Date | null;
    ended_at?: Date | null;
  }): Promise<InteractionRow> {
    return (await this.prisma.communicationInteraction.create({
      data: {
        tenant_id: args.tenant_id,
        site_id: args.site_id ?? null,
        channel: args.channel,
        direction: args.direction,
        status: args.status ?? 'created',
        integration_connection_id: args.integration_connection_id,
        from_address: args.from_address,
        to_address: args.to_address,
        initiated_by_id: args.initiated_by_id ?? null,
        idempotency_key: args.idempotency_key ?? null,
        provider_interaction_id: args.provider_interaction_id ?? null,
        join_reference: args.join_reference ?? null,
        subject: args.subject ?? null,
        body: args.body ?? null,
        template_key: args.template_key ?? null,
        template_id: args.template_id ?? null,
        started_at: args.started_at ?? null,
        ended_at: args.ended_at ?? null,
      },
    })) as InteractionRow;
  }

  // Recruiting-Journey §7/§16 — ATOMICALLY record a recruiter-attested Talent
  // response as a first-class communication interaction. ONE transaction writes the
  // interaction (direction=inbound, status=recorded, evidence_authority=
  // recruiter_attested, NO integration connection, NO provider ids), its canonical
  // associations (talent subject + requisition/pipeline regarding), AND its
  // disposition — so a response interaction is NEVER persisted without its
  // associations/disposition (watch-item #1). Idempotent on (tenant, idempotency_key):
  // a retried recorder returns the existing row (deduped) WITHOUT a second write;
  // genuinely separate responses carry distinct keys and both persist (watch-item #3).
  async recordAttestedResponse(args: {
    tenant_id: string;
    site_id?: string | null;
    talent_record_id: string;
    requisition_id: string;
    pipeline_id: string;
    channel: CommunicationChannel;
    occurred_at: Date;
    recorded_by_id: string;
    disposition: CommunicationDispositionOutcome;
    note?: string | null;
    idempotency_key: string;
    // Talent Lifecycle R1–R5 Impl Directive v1.2 §7.4 (S4) — the interaction this confirmation
    // confirms, when the recruiter identified one (null otherwise).
    source_interaction_id?: string | null;
  }): Promise<{ interaction_id: string; deduped: boolean; recorded_at: Date; dispositioned_by_id: string }> {
    const existing = await this.prisma.communicationInteraction.findFirst({
      where: { tenant_id: args.tenant_id, idempotency_key: args.idempotency_key },
      select: { id: true, created_at: true, initiated_by_id: true },
    });
    if (existing !== null) {
      return {
        interaction_id: existing.id,
        deduped: true,
        recorded_at: existing.created_at,
        dispositioned_by_id: existing.initiated_by_id ?? args.recorded_by_id,
      };
    }

    const interaction = await this.prisma.$transaction(async (tx) => {
      const created = await tx.communicationInteraction.create({
        data: {
          tenant_id: args.tenant_id,
          site_id: args.site_id ?? null,
          channel: args.channel,
          direction: 'inbound',
          status: 'recorded',
          evidence_authority: 'recruiter_attested',
          // No provider provenance — attested, off-platform (§16, I3).
          integration_connection_id: null,
          provider_interaction_id: null,
          // No captured transport addresses for an attested off-platform response.
          from_address: '',
          to_address: '',
          initiated_by_id: args.recorded_by_id,
          idempotency_key: args.idempotency_key,
          // occurred_at — WHEN the Talent responded (recruiter-supplied).
          connected_at: args.occurred_at,
          // v1.2 §7.4 (S4) — the confirmed source interaction (additive; null when none).
          source_interaction_id: args.source_interaction_id ?? null,
        },
      });
      await tx.communicationAssociation.createMany({
        data: [
          {
            tenant_id: args.tenant_id,
            interaction_id: created.id,
            subject_type: 'talent_record' satisfies CommunicationSubjectType,
            subject_id: args.talent_record_id,
            relation_type: 'subject' satisfies CommunicationRelationType,
          },
          {
            tenant_id: args.tenant_id,
            interaction_id: created.id,
            subject_type: 'requisition' satisfies CommunicationSubjectType,
            subject_id: args.requisition_id,
            relation_type: 'regarding' satisfies CommunicationRelationType,
          },
          {
            tenant_id: args.tenant_id,
            interaction_id: created.id,
            subject_type: 'pipeline' satisfies CommunicationSubjectType,
            subject_id: args.pipeline_id,
            relation_type: 'regarding' satisfies CommunicationRelationType,
          },
        ],
      });
      await tx.communicationDisposition.create({
        data: {
          tenant_id: args.tenant_id,
          interaction_id: created.id,
          // Talent Lifecycle R1–R5 Impl Directive v1.2 §7.4 (S4) — the caller's disposition is
          // HONOURED (it was previously ignored and always written as `connected`); a recruiter
          // response confirmation passes `response_confirmed`.
          disposition: args.disposition,
          notes: args.note ?? null,
          dispositioned_by_id: args.recorded_by_id,
        },
      });
      return created;
    });
    return {
      interaction_id: interaction.id,
      deduped: false,
      recorded_at: interaction.created_at,
      dispositioned_by_id: args.recorded_by_id,
    };
  }

  // Talent Lifecycle R1–R5 Impl Directive v1.2 §7.4 (S4) — the facts a recruiter response
  // confirmation needs about the interaction it names as its source: whether it exists in the
  // tenant, whether it is bound to THIS Talent (subject) and THIS requisition (regarding), and
  // its LATEST disposition (a non-substantive outcome refuses the confirmation). Null when the
  // interaction does not exist in the tenant.
  async findSourceInteractionFacts(args: {
    tenant_id: string;
    interaction_id: string;
    talent_record_id: string;
    requisition_id: string;
  }): Promise<{ talent_ok: boolean; requisition_ok: boolean; latest_disposition: string | null } | null> {
    const row = await this.prisma.communicationInteraction.findFirst({
      where: { tenant_id: args.tenant_id, id: args.interaction_id },
      select: {
        associations: {
          where: { tenant_id: args.tenant_id },
          select: { subject_type: true, subject_id: true, relation_type: true },
        },
        dispositions: {
          where: { tenant_id: args.tenant_id },
          orderBy: [{ dispositioned_at: 'desc' }, { id: 'desc' }],
          take: 1,
          select: { disposition: true },
        },
      },
    });
    if (row === null) return null;
    const has = (type: string, id: string, rel: string) =>
      row.associations.some((a) => a.subject_type === type && a.subject_id === id && a.relation_type === rel);
    return {
      talent_ok: has('talent_record', args.talent_record_id, 'subject'),
      requisition_ok: has('requisition', args.requisition_id, 'regarding'),
      latest_disposition: row.dispositions[0]?.disposition ?? null,
    };
  }

  // Recruiting-Journey §7 (watch-item #2) — the instant of the FIRST grounded
  // OUTBOUND contact for this Talent × Requisition (the contact evidence that could
  // ground `contacted`). The response `occurred_at` floor compares against THIS, not
  // any historical contact for the Talent in another context. Null when no outbound
  // contact is yet recorded for the pair. Tenant-scoped; associations intersect
  // (talent subject ∩ requisition regarding).
  async findFirstOutboundContactInstant(
    tenantId: string,
    talentId: string,
    requisitionId: string,
  ): Promise<Date | null> {
    const row = await this.prisma.communicationInteraction.findFirst({
      where: {
        tenant_id: tenantId,
        direction: 'outbound' satisfies CommunicationDirection,
        AND: [
          {
            associations: {
              some: {
                tenant_id: tenantId,
                subject_type: 'talent_record' satisfies CommunicationSubjectType,
                subject_id: talentId,
                relation_type: 'subject' satisfies CommunicationRelationType,
              },
            },
          },
          {
            associations: {
              some: {
                tenant_id: tenantId,
                subject_type: 'requisition' satisfies CommunicationSubjectType,
                subject_id: requisitionId,
                relation_type: 'regarding' satisfies CommunicationRelationType,
              },
            },
          },
        ],
      },
      select: { created_at: true },
      orderBy: { created_at: 'asc' },
    });
    return row === null ? null : row.created_at;
  }

  /** COMM-C2B — idempotency lookup for outbound email (tenant-scoped). */
  async findInteractionByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<InteractionRow | null> {
    return (await this.prisma.communicationInteraction.findFirst({
      where: { tenant_id: tenantId, idempotency_key: idempotencyKey },
    })) as InteractionRow | null;
  }

  /** Tenant-safe read — null when the id belongs to another tenant. */
  async findInteractionForTenant(tenantId: string, id: string): Promise<InteractionRow | null> {
    return (await this.prisma.communicationInteraction.findFirst({
      where: { tenant_id: tenantId, id },
    })) as InteractionRow | null;
  }

  /** Correlation lookup (R-COMM-ZOOM-IDENTITY) — always scoped by tenant + connection. */
  async findInteractionByProviderCallElement(
    tenantId: string,
    connectionId: string,
    providerCallElementId: string,
  ): Promise<InteractionRow | null> {
    return (await this.prisma.communicationInteraction.findFirst({
      where: {
        tenant_id: tenantId,
        integration_connection_id: connectionId,
        provider_call_element_id: providerCallElementId,
      },
    })) as InteractionRow | null;
  }

  // COMM-B6 — tenant+connection-scoped webhook correlation. Tries the provider
  // ids in the LOCKED priority order (call_element_id → call_history_uuid →
  // call_id) and returns the first match, or null (unmatched → the caller records
  // the event and performs NO interaction mutation; it NEVER creates a row).
  async findInteractionByProviderCorrelation(
    tenantId: string,
    connectionId: string,
    ids: {
      call_element_id?: string | null;
      call_history_uuid?: string | null;
      call_id?: string | null;
    },
  ): Promise<InteractionRow | null> {
    if (ids.call_element_id != null && ids.call_element_id.length > 0) {
      const byElement = await this.findInteractionByProviderCallElement(
        tenantId,
        connectionId,
        ids.call_element_id,
      );
      if (byElement !== null) return byElement;
    }
    if (ids.call_history_uuid != null && ids.call_history_uuid.length > 0) {
      const byHistory = (await this.prisma.communicationInteraction.findFirst({
        where: {
          tenant_id: tenantId,
          integration_connection_id: connectionId,
          provider_call_history_uuid: ids.call_history_uuid,
        },
      })) as InteractionRow | null;
      if (byHistory !== null) return byHistory;
    }
    if (ids.call_id != null && ids.call_id.length > 0) {
      const byCallId = (await this.prisma.communicationInteraction.findFirst({
        where: {
          tenant_id: tenantId,
          integration_connection_id: connectionId,
          provider_call_id: ids.call_id,
        },
      })) as InteractionRow | null;
      if (byCallId !== null) return byCallId;
    }
    return null;
  }

  // COMM-B6 — record the terminal disposition of an inbox event after processing
  // (processed | ignored | failed). Stamps processed_at, bumps attempt_count, and
  // optionally links the correlated interaction / an error code. No raw payload.
  async markProviderEventProcessed(
    id: string,
    patch: {
      status: 'processed' | 'ignored' | 'failed';
      interaction_id?: string | null;
      error_code?: string | null;
    },
  ): Promise<void> {
    await this.prisma.communicationProviderEvent.update({
      where: { id },
      data: {
        status: patch.status,
        processed_at: new Date(),
        attempt_count: { increment: 1 },
        ...(patch.interaction_id === undefined ? {} : { interaction_id: patch.interaction_id }),
        ...(patch.error_code === undefined ? {} : { error_code: patch.error_code }),
      },
    });
  }

  /** Tenant-scoped status write. Returns rows updated (0 -> tenant-safe miss). */
  async updateInteractionStatus(
    tenantId: string,
    id: string,
    patch: InteractionStatusPatch,
  ): Promise<number> {
    const data: Record<string, unknown> = { status: patch.status };
    if (patch.started_at !== undefined) data['started_at'] = patch.started_at;
    if (patch.ringing_at !== undefined) data['ringing_at'] = patch.ringing_at;
    if (patch.connected_at !== undefined) data['connected_at'] = patch.connected_at;
    if (patch.ended_at !== undefined) data['ended_at'] = patch.ended_at;
    if (patch.duration_seconds !== undefined) data['duration_seconds'] = patch.duration_seconds;
    if (patch.provider_call_id !== undefined) data['provider_call_id'] = patch.provider_call_id;
    if (patch.provider_call_history_uuid !== undefined)
      data['provider_call_history_uuid'] = patch.provider_call_history_uuid;
    if (patch.provider_call_element_id !== undefined)
      data['provider_call_element_id'] = patch.provider_call_element_id;
    const res = await this.prisma.communicationInteraction.updateMany({
      where: { tenant_id: tenantId, id },
      data: data as never,
    });
    return res.count;
  }

  // COMM-B8 — set ONLY the provided provider correlation field(s) + updated_at,
  // tenant-scoped. NEVER touches status / lifecycle timestamps / disposition /
  // associations (the convergent conflict decision is the service's; this is the
  // pure write of already-decided fills). Returns rows updated.
  async setProviderReference(
    tenantId: string,
    id: string,
    fields: {
      provider_call_element_id?: string;
      provider_call_history_uuid?: string;
      provider_call_id?: string;
    },
  ): Promise<number> {
    const data: Record<string, unknown> = { updated_at: new Date() };
    if (fields.provider_call_element_id !== undefined)
      data['provider_call_element_id'] = fields.provider_call_element_id;
    if (fields.provider_call_history_uuid !== undefined)
      data['provider_call_history_uuid'] = fields.provider_call_history_uuid;
    if (fields.provider_call_id !== undefined) data['provider_call_id'] = fields.provider_call_id;
    const res = await this.prisma.communicationInteraction.updateMany({
      where: { tenant_id: tenantId, id },
      data: data as never,
    });
    return res.count;
  }

  // Recruiting-Journey §8 — the pipeline episode an interaction is `regarding`
  // (null when the interaction carries no pipeline association). Lets the Zoom
  // two-way convergence resolve the milestone target from the correlated
  // interaction, so a provider-verified two-way call advances the SAME canonical
  // response-evidence seam as recruiter attestation (no special pipeline path).
  async findAssociatedPipelineId(tenantId: string, interactionId: string): Promise<string | null> {
    const row = await this.prisma.communicationAssociation.findFirst({
      where: {
        tenant_id: tenantId,
        interaction_id: interactionId,
        subject_type: 'pipeline' satisfies CommunicationSubjectType,
      },
      select: { subject_id: true },
    });
    return row === null ? null : row.subject_id;
  }

  // ---- CommunicationAssociation ----

  async addAssociation(args: {
    tenant_id: string;
    interaction_id: string;
    subject_type: CommunicationSubjectType;
    subject_id: string;
    relation_type: CommunicationRelationType;
  }): Promise<{ id: string }> {
    const row = await this.prisma.communicationAssociation.create({
      data: {
        tenant_id: args.tenant_id,
        interaction_id: args.interaction_id,
        subject_type: args.subject_type,
        subject_id: args.subject_id,
        relation_type: args.relation_type,
      },
      select: { id: true },
    });
    return row;
  }

  /** Timeline foundation — interactions linked to a subject, tenant-scoped. */
  async listInteractionIdsForSubject(
    tenantId: string,
    subjectType: CommunicationSubjectType,
    subjectId: string,
  ): Promise<string[]> {
    const rows = await this.prisma.communicationAssociation.findMany({
      where: { tenant_id: tenantId, subject_type: subjectType, subject_id: subjectId },
      select: { interaction_id: true },
      orderBy: { created_at: 'desc' },
    });
    return rows.map((r) => r.interaction_id);
  }

  // CI-B5Z — the DURABLE Talent identity(ies) for an interaction: the canonical
  // `subject` CommunicationAssociation(s) of subject_type=talent_record,
  // tenant-scoped. This is association TRUTH — never inference from phone/name/
  // time. The caller (CI consent enforcement) requires EXACTLY ONE: zero → park,
  // multiple → intervention/fail-closed. Returns distinct talent subject ids.
  async findTalentSubjectIdsForInteraction(
    tenantId: string,
    interactionId: string,
  ): Promise<string[]> {
    const rows = await this.prisma.communicationAssociation.findMany({
      where: {
        tenant_id: tenantId,
        interaction_id: interactionId,
        subject_type: 'talent_record' satisfies CommunicationSubjectType,
        relation_type: 'subject' satisfies CommunicationRelationType,
      },
      select: { subject_id: true },
    });
    return [...new Set(rows.map((r) => r.subject_id))];
  }

  // CRM-4 — latest REAL contact per talent from the Communications SoR: a voice
  // call that CONNECTED/COMPLETED or an email that was SENT (status ∈ {connected,
  // completed}; channel ∈ {voice, email}); attempts (created/ringing/missed/
  // rejected/failed) are NOT contact. occurred_at = connected_at ?? created_at.
  // Association TRUTH (subject_type=talent_record, relation=subject). Tenant-
  // scoped, batch over the id-set. Channel normalized to Call/Email.
  async findLatestContactForTalentIds(args: {
    tenant_id: string;
    talent_record_ids: readonly string[];
  }): Promise<Map<string, { occurred_at: string; channel: 'Call' | 'Email'; actor_id: string | null }>> {
    if (args.talent_record_ids.length === 0) return new Map();
    const rows = await this.prisma.communicationAssociation.findMany({
      where: {
        tenant_id: args.tenant_id,
        subject_type: 'talent_record' satisfies CommunicationSubjectType,
        relation_type: 'subject' satisfies CommunicationRelationType,
        subject_id: { in: [...args.talent_record_ids] },
        interaction: {
          status: { in: ['connected', 'completed'] },
          channel: { in: ['voice', 'email'] },
        },
      },
      select: {
        subject_id: true,
        interaction: {
          select: { channel: true, connected_at: true, created_at: true, initiated_by_id: true },
        },
      },
    });
    const out = new Map<
      string,
      { ms: number; occurred_at: string; channel: 'Call' | 'Email'; actor_id: string | null }
    >();
    for (const r of rows) {
      const i = r.interaction;
      const occ = i.connected_at ?? i.created_at;
      const ms = occ.getTime();
      const prev = out.get(r.subject_id);
      if (prev === undefined || ms > prev.ms) {
        out.set(r.subject_id, {
          ms,
          occurred_at: occ.toISOString(),
          channel: i.channel === 'voice' ? 'Call' : 'Email',
          actor_id: i.initiated_by_id ?? null,
        });
      }
    }
    const result = new Map<string, { occurred_at: string; channel: 'Call' | 'Email'; actor_id: string | null }>();
    for (const [id, v] of out) {
      result.set(id, { occurred_at: v.occurred_at, channel: v.channel, actor_id: v.actor_id });
    }
    return result;
  }

  // CRM-4 — talent ids with a REAL contact (connected/completed voice|email)
  // since a cutoff. Feeds the "Not contacted 90+ days" DENYLIST. occurred_at =
  // connected_at ?? created_at.
  async findContactedTalentIdsSince(args: {
    tenant_id: string;
    since: Date;
    limit: number;
  }): Promise<string[]> {
    const rows = await this.prisma.communicationAssociation.findMany({
      where: {
        tenant_id: args.tenant_id,
        subject_type: 'talent_record' satisfies CommunicationSubjectType,
        relation_type: 'subject' satisfies CommunicationRelationType,
        interaction: {
          status: { in: ['connected', 'completed'] },
          channel: { in: ['voice', 'email'] },
          OR: [
            { connected_at: { gte: args.since } },
            { AND: [{ connected_at: null }, { created_at: { gte: args.since } }] },
          ],
        },
      },
      select: { subject_id: true },
      distinct: ['subject_id'],
      take: args.limit,
    });
    return [...new Set(rows.map((r) => r.subject_id))];
  }

  // CI-B6P §16 — the DURABLE Requisition(s) an interaction is "regarding": the
  // canonical `regarding` CommunicationAssociation(s) of subject_type=requisition,
  // tenant-scoped. This is association TRUTH — never inference from the Talent's
  // latest pipeline, recruiter context, phone, most-recent Requisition, or time
  // proximity. The caller (CI scheduling) requires EXACTLY ONE: zero → park,
  // multiple → intervention/fail-closed. Returns distinct requisition subject ids.
  async findRequisitionIdsForInteraction(
    tenantId: string,
    interactionId: string,
  ): Promise<string[]> {
    const rows = await this.prisma.communicationAssociation.findMany({
      where: {
        tenant_id: tenantId,
        interaction_id: interactionId,
        subject_type: 'requisition' satisfies CommunicationSubjectType,
        relation_type: 'regarding' satisfies CommunicationRelationType,
      },
      select: { subject_id: true },
    });
    return [...new Set(rows.map((r) => r.subject_id))];
  }

  // Talent 360 — BATCHED `regarding` requisition ids per interaction (one query
  // over the id-set; tenant-scoped). Interactions with no requisition association
  // are absent from the map. Association TRUTH only — never inferred.
  async findRequisitionIdsForInteractions(
    tenantId: string,
    interactionIds: readonly string[],
  ): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    if (interactionIds.length === 0) return out;
    const rows = await this.prisma.communicationAssociation.findMany({
      where: {
        tenant_id: tenantId,
        interaction_id: { in: [...interactionIds] },
        subject_type: 'requisition' satisfies CommunicationSubjectType,
        relation_type: 'regarding' satisfies CommunicationRelationType,
      },
      select: { interaction_id: true, subject_id: true },
    });
    for (const r of rows) {
      const ids = out.get(r.interaction_id) ?? [];
      if (!ids.includes(r.subject_id)) ids.push(r.subject_id);
      out.set(r.interaction_id, ids);
    }
    return out;
  }

  // COMM-B7 — the Talent communication timeline read. Interactions linked to the
  // talent via a `subject` CommunicationAssociation (Communications associations
  // ONLY — no Requisition/Activity join), tenant-scoped, ordered (created_at DESC,
  // id DESC) for keyset stability. Fetches `limit + 1` so the caller can derive
  // the next cursor. An optional cursor pages strictly after (older than) the
  // (created_at, id) it carries.
  async listInteractionsForTalentKeyset(
    tenantId: string,
    talentId: string,
    limit: number,
    cursor?: { created_at: Date; interaction_id: string },
  ): Promise<InteractionRow[]> {
    const keyset =
      cursor === undefined
        ? {}
        : {
            OR: [
              { created_at: { lt: cursor.created_at } },
              { created_at: cursor.created_at, id: { lt: cursor.interaction_id } },
            ],
          };
    return (await this.prisma.communicationInteraction.findMany({
      where: {
        tenant_id: tenantId,
        associations: {
          some: {
            tenant_id: tenantId,
            subject_type: 'talent_record' satisfies CommunicationSubjectType,
            subject_id: talentId,
            relation_type: 'subject' satisfies CommunicationRelationType,
          },
        },
        ...keyset,
      },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    })) as InteractionRow[];
  }

  // COMM-C2A — the derived voice-evidence intersection read. Returns the voice
  // interactions associated to BOTH the Talent (subject) AND the Requisition
  // (regarding), newest-first, each with its disposition history (newest-first).
  // Reads Communications' OWN rows only (no cross-domain join). The composition
  // root derives the provider-neutral attempt/two-way/strength projection from
  // this; the repository stays vendor- and Lane-2-agnostic.
  // Accidental-Add Correction (VOID) — BATCHED requisition-specific engagement existence.
  // Returns the SET of talent record ids (from the input set) that have AT LEAST ONE
  // communication interaction of ANY channel intersecting (talent subject ∩ requisition
  // regarding) — i.e. a real recruiting interaction on this requisition. One query (never a
  // per-talent loop); read-only; tenant-scoped. Used by the VOID orchestrator to fail closed
  // (§7 — accidental removal must not erase a real interaction) and by the Board projection to
  // HIDE the action when engagement exists. Empty input → empty Set.
  async findTalentIdsWithRequisitionInteractions(input: {
    tenant_id: string;
    requisition_id: string;
    talent_record_ids: readonly string[];
  }): Promise<Set<string>> {
    const out = new Set<string>();
    if (input.talent_record_ids.length === 0) return out;
    const wanted = new Set(input.talent_record_ids);
    const rows = await this.prisma.communicationInteraction.findMany({
      where: {
        tenant_id: input.tenant_id,
        AND: [
          {
            associations: {
              some: {
                tenant_id: input.tenant_id,
                subject_type: 'talent_record' satisfies CommunicationSubjectType,
                subject_id: { in: Array.from(wanted) },
                relation_type: 'subject' satisfies CommunicationRelationType,
              },
            },
          },
          {
            associations: {
              some: {
                tenant_id: input.tenant_id,
                subject_type: 'requisition' satisfies CommunicationSubjectType,
                subject_id: input.requisition_id,
                relation_type: 'regarding' satisfies CommunicationRelationType,
              },
            },
          },
        ],
      },
      select: {
        associations: {
          where: { subject_type: 'talent_record' satisfies CommunicationSubjectType, relation_type: 'subject' satisfies CommunicationRelationType },
          select: { subject_id: true },
        },
      },
    });
    for (const r of rows) {
      for (const a of r.associations) {
        if (wanted.has(a.subject_id)) out.add(a.subject_id);
      }
    }
    return out;
  }

  async findVoiceEvidenceInteractions(
    tenantId: string,
    talentId: string,
    requisitionId: string,
  ): Promise<VoiceEvidenceInteractionRow[]> {
    const rows = await this.prisma.communicationInteraction.findMany({
      where: {
        tenant_id: tenantId,
        channel: 'voice' satisfies CommunicationChannel,
        AND: [
          {
            associations: {
              some: {
                tenant_id: tenantId,
                subject_type: 'talent_record' satisfies CommunicationSubjectType,
                subject_id: talentId,
                relation_type: 'subject' satisfies CommunicationRelationType,
              },
            },
          },
          {
            associations: {
              some: {
                tenant_id: tenantId,
                subject_type: 'requisition' satisfies CommunicationSubjectType,
                subject_id: requisitionId,
                relation_type: 'regarding' satisfies CommunicationRelationType,
              },
            },
          },
        ],
      },
      select: {
        id: true,
        status: true,
        evidence_authority: true,
        created_at: true,
        dispositions: {
          select: { disposition: true, dispositioned_at: true },
          orderBy: { dispositioned_at: 'desc' },
        },
      },
      orderBy: { created_at: 'desc' },
    });
    return rows as VoiceEvidenceInteractionRow[];
  }

  /**
   * COMM-C2B — provider-neutral channel evidence read. Returns interactions of a
   * given `channel` that intersect (talent subject ∩ requisition regarding). The
   * channel is a PARAMETER — no vendor/Microsoft-specific query logic. Used by the
   * engagement evidence reader for `email` (recorded-evidence check).
   */
  async findChannelEvidenceInteractions(
    tenantId: string,
    talentId: string,
    requisitionId: string,
    channel: CommunicationChannel,
  ): Promise<Array<{ id: string; status: CommunicationInteractionStatus; evidence_authority: CommunicationEvidenceAuthority }>> {
    return (await this.prisma.communicationInteraction.findMany({
      where: {
        tenant_id: tenantId,
        channel,
        AND: [
          {
            associations: {
              some: {
                tenant_id: tenantId,
                subject_type: 'talent_record' satisfies CommunicationSubjectType,
                subject_id: talentId,
                relation_type: 'subject' satisfies CommunicationRelationType,
              },
            },
          },
          {
            associations: {
              some: {
                tenant_id: tenantId,
                subject_type: 'requisition' satisfies CommunicationSubjectType,
                subject_id: requisitionId,
                relation_type: 'regarding' satisfies CommunicationRelationType,
              },
            },
          },
        ],
      },
      select: { id: true, status: true, evidence_authority: true },
      orderBy: { created_at: 'desc' },
    })) as Array<{ id: string; status: CommunicationInteractionStatus; evidence_authority: CommunicationEvidenceAuthority }>;
  }

  // Requisition Talent Board (TB-chips) — BATCHED "which of these talents have provider-verified
  // EMAIL evidence on this requisition" (the board's `Email ✓` chip). Mirrors
  // VoiceEvidenceReaderAdapter.readEmail's predicate EXACTLY (a provider-ACCEPTED send on record —
  // status `completed` AND evidence_authority `provider_verified`; an attested inbound reply is
  // NOT a provider send), evaluated for the whole talent set in ONE query (never a per-talent
  // loop). Returns the SUBJECT talent ids that qualify. Empty input → empty Set.
  async findTalentIdsWithProviderVerifiedEmail(input: {
    tenant_id: string;
    requisition_id: string;
    talent_record_ids: readonly string[];
  }): Promise<Set<string>> {
    const out = new Set<string>();
    if (input.talent_record_ids.length === 0) return out;
    const wanted = new Set(input.talent_record_ids);
    const rows = await this.prisma.communicationInteraction.findMany({
      where: {
        tenant_id: input.tenant_id,
        channel: 'email' satisfies CommunicationChannel,
        status: 'completed' satisfies CommunicationInteractionStatus,
        evidence_authority: 'provider_verified' satisfies CommunicationEvidenceAuthority,
        AND: [
          { associations: { some: { tenant_id: input.tenant_id, subject_type: 'talent_record' satisfies CommunicationSubjectType, subject_id: { in: Array.from(wanted) }, relation_type: 'subject' satisfies CommunicationRelationType } } },
          { associations: { some: { tenant_id: input.tenant_id, subject_type: 'requisition' satisfies CommunicationSubjectType, subject_id: input.requisition_id, relation_type: 'regarding' satisfies CommunicationRelationType } } },
        ],
      },
      select: {
        associations: {
          where: { subject_type: 'talent_record' satisfies CommunicationSubjectType, relation_type: 'subject' satisfies CommunicationRelationType },
          select: { subject_id: true },
        },
      },
    });
    for (const r of rows) for (const a of r.associations) if (wanted.has(a.subject_id)) out.add(a.subject_id);
    return out;
  }

  // Requisition Talent Board (TB-chips) — BATCHED "which of these talents have a two-way VOICE
  // conversation on this requisition" (the board's `Voice ✓` chip). Mirrors
  // VoiceEvidenceReaderAdapter.readVoice's two-way predicate EXACTLY: a provider-verified
  // connected/completed call OR a recruiter-attested qualifying disposition. The disposition arm
  // can't be a pure WHERE filter, so voice rows are read in ONE batched query and the shared
  // predicate is applied in memory. Returns the SUBJECT talent ids that qualify. Empty → empty Set.
  async findTalentIdsWithVoiceTwoWay(input: {
    tenant_id: string;
    requisition_id: string;
    talent_record_ids: readonly string[];
  }): Promise<Set<string>> {
    const out = new Set<string>();
    if (input.talent_record_ids.length === 0) return out;
    const wanted = new Set(input.talent_record_ids);
    const rows = await this.prisma.communicationInteraction.findMany({
      where: {
        tenant_id: input.tenant_id,
        channel: 'voice' satisfies CommunicationChannel,
        AND: [
          { associations: { some: { tenant_id: input.tenant_id, subject_type: 'talent_record' satisfies CommunicationSubjectType, subject_id: { in: Array.from(wanted) }, relation_type: 'subject' satisfies CommunicationRelationType } } },
          { associations: { some: { tenant_id: input.tenant_id, subject_type: 'requisition' satisfies CommunicationSubjectType, subject_id: input.requisition_id, relation_type: 'regarding' satisfies CommunicationRelationType } } },
        ],
      },
      select: {
        status: true,
        evidence_authority: true,
        dispositions: { select: { disposition: true } },
        associations: {
          where: { subject_type: 'talent_record' satisfies CommunicationSubjectType, relation_type: 'subject' satisfies CommunicationRelationType },
          select: { subject_id: true },
        },
      },
    });
    for (const r of rows) {
      const providerTwoWay =
        r.evidence_authority === 'provider_verified' && (r.status === 'connected' || r.status === 'completed');
      const recruiterTwoWay = r.dispositions.some((d) => VOICE_TWO_WAY_DISPOSITIONS.has(d.disposition));
      if (!providerTwoWay && !recruiterTwoWay) continue;
      for (const a of r.associations) if (wanted.has(a.subject_id)) out.add(a.subject_id);
    }
    return out;
  }

  // ---- CommunicationDisposition ----

  async recordDisposition(args: {
    tenant_id: string;
    interaction_id: string;
    disposition: CommunicationDispositionOutcome;
    notes?: string | null;
    dispositioned_by_id: string;
  }): Promise<{ id: string }> {
    return await this.prisma.communicationDisposition.create({
      data: {
        tenant_id: args.tenant_id,
        interaction_id: args.interaction_id,
        disposition: args.disposition,
        notes: args.notes ?? null,
        dispositioned_by_id: args.dispositioned_by_id,
      },
      select: { id: true },
    });
  }

  async listDispositions(
    tenantId: string,
    interactionId: string,
  ): Promise<
    Array<{
      id: string;
      disposition: CommunicationDispositionOutcome;
      notes: string | null;
      dispositioned_at: Date;
    }>
  > {
    return (await this.prisma.communicationDisposition.findMany({
      where: { tenant_id: tenantId, interaction_id: interactionId },
      select: { id: true, disposition: true, notes: true, dispositioned_at: true },
      // COMM-B7 — (dispositioned_at DESC, id DESC) for stable history ordering.
      orderBy: [{ dispositioned_at: 'desc' }, { id: 'desc' }],
    })) as Array<{
      id: string;
      disposition: CommunicationDispositionOutcome;
      notes: string | null;
      dispositioned_at: Date;
    }>;
  }

  // ---- CommunicationProviderEvent (idempotent inbox) ----

  /**
   * Idempotent-by-constraint record. Insert-or-noop against
   * UNIQUE(tenant_id, integration_connection_id, provider_event_key), then read
   * back. `reserved` is true only for the insert that won (R-COMM-WEBHOOK).
   */
  async recordProviderEvent(args: {
    tenant_id: string;
    integration_connection_id: string;
    provider_event_key: string;
    event_type: string;
    interaction_id?: string | null;
    payload_reference?: string | null;
  }): Promise<{ reserved: boolean; row: { id: string; status: string } }> {
    const res = await this.prisma.communicationProviderEvent.createMany({
      data: [
        {
          tenant_id: args.tenant_id,
          integration_connection_id: args.integration_connection_id,
          provider_event_key: args.provider_event_key,
          event_type: args.event_type,
          interaction_id: args.interaction_id ?? null,
          payload_reference: args.payload_reference ?? null,
        },
      ],
      skipDuplicates: true,
    });
    const row = (await this.prisma.communicationProviderEvent.findFirst({
      where: {
        tenant_id: args.tenant_id,
        integration_connection_id: args.integration_connection_id,
        provider_event_key: args.provider_event_key,
      },
      select: { id: true, status: true },
    })) as { id: string; status: string };
    return { reserved: res.count === 1, row };
  }

  async findProviderEventByKey(
    tenantId: string,
    connectionId: string,
    key: string,
  ): Promise<{ id: string; status: string } | null> {
    return (await this.prisma.communicationProviderEvent.findFirst({
      where: {
        tenant_id: tenantId,
        integration_connection_id: connectionId,
        provider_event_key: key,
      },
      select: { id: true, status: true },
    })) as { id: string; status: string } | null;
  }

  // ---- CommunicationProviderIdentity ----

  async mapProviderIdentity(args: {
    tenant_id: string;
    integration_connection_id: string;
    recruiter_id: string;
    provider_user_id: string;
    provider_extension_id?: string | null;
    display_phone_number?: string | null;
    extension?: string | null;
    voice_enabled?: boolean;
    status?: CommunicationProviderIdentityStatus;
  }): Promise<{ id: string }> {
    return await this.prisma.communicationProviderIdentity.create({
      data: {
        tenant_id: args.tenant_id,
        integration_connection_id: args.integration_connection_id,
        recruiter_id: args.recruiter_id,
        provider_user_id: args.provider_user_id,
        provider_extension_id: args.provider_extension_id ?? null,
        display_phone_number: args.display_phone_number ?? null,
        extension: args.extension ?? null,
        voice_enabled: args.voice_enabled ?? false,
        status: args.status ?? 'active',
      },
      select: { id: true },
    });
  }

  async findProviderIdentityForRecruiter(
    tenantId: string,
    connectionId: string,
    recruiterId: string,
  ): Promise<{ id: string; provider_user_id: string; status: CommunicationProviderIdentityStatus } | null> {
    return (await this.prisma.communicationProviderIdentity.findFirst({
      where: {
        tenant_id: tenantId,
        integration_connection_id: connectionId,
        recruiter_id: recruiterId,
      },
      select: { id: true, provider_user_id: true, status: true },
    })) as { id: string; provider_user_id: string; status: CommunicationProviderIdentityStatus } | null;
  }

  // ---- COMM-C2B delegated provider-identity binding (email/meeting) ----

  private static readonly BINDING_SELECT = {
    id: true,
    tenant_id: true,
    integration_connection_id: true,
    recruiter_id: true,
    provider_user_id: true,
    provider_tenant_id: true,
    status: true,
    email_enabled: true,
  } as const;

  /** Bind (or re-bind on reauthorization) a recruiter to a delegated identity (R6). */
  async upsertProviderIdentityBinding(args: {
    tenant_id: string;
    integration_connection_id: string;
    recruiter_id: string;
    provider_user_id: string;
    provider_tenant_id: string;
    email_enabled: boolean;
  }): Promise<ProviderIdentityBindingRow> {
    return (await this.prisma.communicationProviderIdentity.upsert({
      where: {
        integration_connection_id_recruiter_id: {
          integration_connection_id: args.integration_connection_id,
          recruiter_id: args.recruiter_id,
        },
      },
      create: {
        tenant_id: args.tenant_id,
        integration_connection_id: args.integration_connection_id,
        recruiter_id: args.recruiter_id,
        provider_user_id: args.provider_user_id,
        provider_tenant_id: args.provider_tenant_id,
        email_enabled: args.email_enabled,
        status: 'active',
      },
      update: {
        provider_user_id: args.provider_user_id,
        provider_tenant_id: args.provider_tenant_id,
        email_enabled: args.email_enabled,
      },
      select: CommunicationsRepository.BINDING_SELECT,
    })) as ProviderIdentityBindingRow;
  }

  /** Tenant-safe binding read for a recruiter on a connection. */
  async findProviderIdentityBindingForRecruiter(
    tenantId: string,
    connectionId: string,
    recruiterId: string,
  ): Promise<ProviderIdentityBindingRow | null> {
    return (await this.prisma.communicationProviderIdentity.findFirst({
      where: { tenant_id: tenantId, integration_connection_id: connectionId, recruiter_id: recruiterId },
      select: CommunicationsRepository.BINDING_SELECT,
    })) as ProviderIdentityBindingRow | null;
  }

  /** Tenant-safe status transition (R7). Returns null if no row for the tenant. */
  async setProviderIdentityStatus(
    tenantId: string,
    id: string,
    status: CommunicationProviderIdentityStatus,
  ): Promise<ProviderIdentityBindingRow | null> {
    const updated = await this.prisma.communicationProviderIdentity.updateMany({
      where: { id, tenant_id: tenantId },
      data: { status },
    });
    if (updated.count === 0) {
      return null;
    }
    return (await this.prisma.communicationProviderIdentity.findFirst({
      where: { id, tenant_id: tenantId },
      select: CommunicationsRepository.BINDING_SELECT,
    })) as ProviderIdentityBindingRow;
  }

  /** Per-status counts for a connection (admin mapping health). */
  async countProviderIdentitiesByStatus(
    tenantId: string,
    connectionId: string,
  ): Promise<Array<{ status: CommunicationProviderIdentityStatus; count: number }>> {
    const rows = await this.prisma.communicationProviderIdentity.groupBy({
      by: ['status'],
      where: { tenant_id: tenantId, integration_connection_id: connectionId },
      _count: { _all: true },
    });
    return rows.map((r) => ({ status: r.status, count: r._count._all }));
  }

  /**
   * Connection-agnostic provider-identity lookup for a recruiter (tenant-safe).
   * The connection is account-level; until a connection is bound (COMM-B3) the
   * `me/provider-identity` read resolves the recruiter mapping by (tenant,
   * recruiter) alone. Returns the most-recently-updated mapping, or null.
   */
  async findProviderIdentityByRecruiter(
    tenantId: string,
    recruiterId: string,
  ): Promise<ProviderIdentityView | null> {
    return (await this.prisma.communicationProviderIdentity.findFirst({
      where: { tenant_id: tenantId, recruiter_id: recruiterId },
      orderBy: { updated_at: 'desc' },
      select: {
        recruiter_id: true,
        provider_user_id: true,
        provider_extension_id: true,
        display_phone_number: true,
        extension: true,
        voice_enabled: true,
        sms_enabled: true,
        status: true,
      },
    })) as ProviderIdentityView | null;
  }

  /**
   * COMM-B3 — admin list of the provider-identity mappings on a connection
   * (tenant-safe). Used by GET /v1/communications/provider-identities.
   */
  async listProviderIdentitiesForConnection(
    tenantId: string,
    connectionId: string,
  ): Promise<ProviderIdentityView[]> {
    return (await this.prisma.communicationProviderIdentity.findMany({
      where: { tenant_id: tenantId, integration_connection_id: connectionId },
      orderBy: { updated_at: 'desc' },
      select: {
        recruiter_id: true,
        provider_user_id: true,
        provider_extension_id: true,
        display_phone_number: true,
        extension: true,
        voice_enabled: true,
        sms_enabled: true,
        status: true,
      },
    })) as ProviderIdentityView[];
  }

  /**
   * COMM-B3 — UPSERT a recruiter's provider-identity mapping on a connection
   * (intentional admin bind/rebind). Keyed on the @@unique(integration_connection_id,
   * recruiter_id); re-mapping a recruiter to a different provider user updates in
   * place. The @@unique(integration_connection_id, provider_user_id) still guards
   * against two recruiters claiming the same provider user (surfaces as a Prisma
   * P2002 the caller maps to COMMUNICATION_PROVIDER_USER_ALREADY_MAPPED).
   */
  async upsertProviderIdentity(args: {
    tenant_id: string;
    integration_connection_id: string;
    recruiter_id: string;
    provider_user_id: string;
    provider_extension_id?: string | null;
    display_phone_number?: string | null;
    extension?: string | null;
    voice_enabled?: boolean;
    sms_enabled?: boolean;
    status?: CommunicationProviderIdentityStatus;
  }): Promise<ProviderIdentityView> {
    const common = {
      provider_user_id: args.provider_user_id,
      provider_extension_id: args.provider_extension_id ?? null,
      display_phone_number: args.display_phone_number ?? null,
      extension: args.extension ?? null,
      voice_enabled: args.voice_enabled ?? false,
      sms_enabled: args.sms_enabled ?? false,
      status: args.status ?? 'active',
    };
    return (await this.prisma.communicationProviderIdentity.upsert({
      where: {
        integration_connection_id_recruiter_id: {
          integration_connection_id: args.integration_connection_id,
          recruiter_id: args.recruiter_id,
        },
      },
      create: {
        tenant_id: args.tenant_id,
        integration_connection_id: args.integration_connection_id,
        recruiter_id: args.recruiter_id,
        ...common,
      },
      update: common,
      select: {
        recruiter_id: true,
        provider_user_id: true,
        provider_extension_id: true,
        display_phone_number: true,
        extension: true,
        voice_enabled: true,
        sms_enabled: true,
        status: true,
      },
    })) as ProviderIdentityView;
  }
}

export interface ProviderIdentityView {
  recruiter_id: string;
  provider_user_id: string;
  provider_extension_id: string | null;
  display_phone_number: string | null;
  extension: string | null;
  voice_enabled: boolean;
  sms_enabled: boolean;
  status: CommunicationProviderIdentityStatus;
}

// COMM-C2B — the full recruiter↔provider identity binding (delegated Microsoft),
// including the email capability flag and the provider's own tenant id (R6).
export interface ProviderIdentityBindingRow {
  id: string;
  tenant_id: string;
  integration_connection_id: string;
  recruiter_id: string;
  provider_user_id: string;
  provider_tenant_id: string | null;
  status: CommunicationProviderIdentityStatus;
  email_enabled: boolean;
}

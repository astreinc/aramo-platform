import { randomUUID } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import { PrismaService } from './prisma/prisma.service.js';

// Aramo-Documents-Service-Directive-v1_0-LOCKED R-2 (Phase 4a) — documents-service's OWN template
// audit store (documents."TemplateAuditEvent", append-only). The template audit port's
// implementation (apps/documents-service) writes EVERY template audit event here, with the event
// name unchanged; the write is NON-swallowing (a failed insert throws, so the audited action fails
// exactly as it did when the identity ledger was the only store).
export interface TemplateAuditEventInput {
  readonly event_type: string;
  readonly actor_type: string;
  readonly actor_id: string | null;
  readonly tenant_id: string | null;
  readonly subject_id: string;
  readonly event_payload: Record<string, unknown>;
  readonly requestId?: string;
}

export interface TemplateAuditEventRow {
  readonly id: string;
  readonly tenant_id: string | null;
  readonly actor_id: string | null;
  readonly actor_type: string;
  readonly event_type: string;
  readonly subject_id: string;
  readonly event_payload: unknown;
  readonly request_id: string | null;
  readonly created_at: Date;
}

@Injectable()
export class TemplateAuditRepository {
  constructor(private readonly prisma: PrismaService) {}

  async writeEvent(input: TemplateAuditEventInput): Promise<{ id: string }> {
    const id = randomUUID();
    await this.prisma.templateAuditEvent.create({
      data: {
        id,
        tenant_id: input.tenant_id,
        actor_id: input.actor_id,
        actor_type: input.actor_type,
        event_type: input.event_type,
        subject_id: input.subject_id,
        event_payload: input.event_payload as never,
        request_id: input.requestId ?? null,
      },
    });
    return { id };
  }

  /** Newest first; for operators and tests. Tenant null = the global (Aramo default) events. */
  async listEvents(filter: { tenant_id: string | null; event_type?: string; limit?: number }): Promise<TemplateAuditEventRow[]> {
    return this.prisma.templateAuditEvent.findMany({
      where: { tenant_id: filter.tenant_id, ...(filter.event_type !== undefined ? { event_type: filter.event_type } : {}) },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take: filter.limit ?? 100,
    });
  }
}

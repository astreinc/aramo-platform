import { randomUUID } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import { PrismaService } from './prisma/prisma.service.js';
import { DocumentNotFoundError, DocumentPacketNotFoundError } from './domain/errors.js';

// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-1 — the packet methods of
// libs/documents TemplatesRepository, moved unchanged to the ATS's own schema (ats_documents). A missing
// packet raises DocumentPacketNotFoundError, which answers the same TEMPLATE_NOT_FOUND 404 as before.
//
// Packets — generic grouping; does NOT own document business state.
@Injectable()
export class DocumentPacketsRepository {
  constructor(private readonly prisma: PrismaService) {}

  async createPacket(input: {
    tenant_id: string;
    packet_type: string;
    title: string;
    created_by: string;
  }) {
    return this.prisma.documentPacket.create({
      data: {
        id: randomUUID(),
        tenant_id: input.tenant_id,
        packet_type: input.packet_type,
        title: input.title,
        status: 'OPEN',
        created_by: input.created_by,
      },
    });
  }

  async addPacketItem(input: {
    tenant_id: string;
    packet_id: string;
    document_id: string;
    sequence: number;
    required?: boolean;
  }) {
    // Tenant-scoped existence checks (cross-tenant packet/document => NOT FOUND).
    const packet = await this.prisma.documentPacket.findFirst({
      where: { tenant_id: input.tenant_id, id: input.packet_id },
    });
    if (packet === null) throw new DocumentPacketNotFoundError(input.packet_id);
    const doc = await this.prisma.document.findFirst({
      where: { tenant_id: input.tenant_id, id: input.document_id },
    });
    if (doc === null) throw new DocumentNotFoundError(input.document_id);
    return this.prisma.documentPacketItem.create({
      data: {
        id: randomUUID(),
        tenant_id: input.tenant_id,
        packet_id: input.packet_id,
        document_id: input.document_id,
        sequence: input.sequence,
        required: input.required ?? true,
      },
    });
  }

  async listPackets(tenant_id: string) {
    return this.prisma.documentPacket.findMany({
      where: { tenant_id },
      orderBy: { created_at: 'desc' },
      include: { items: { orderBy: { sequence: 'asc' } } },
    });
  }

  async getPacket(tenant_id: string, id: string) {
    const p = await this.prisma.documentPacket.findFirst({
      where: { tenant_id, id },
      include: { items: { orderBy: { sequence: 'asc' } } },
    });
    if (p === null) throw new DocumentPacketNotFoundError(id);
    return p;
  }
}

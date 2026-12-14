import { randomUUID } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import { PrismaService } from './prisma/prisma.service.js';

// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-1 — the document-type catalog
// methods of the old DocumentsRepository (createDocumentType / listDocumentTypes), unchanged. They stay
// with documents-service (the template catalog) while the ATS document repository moved to
// libs/ats-documents. Used by DocumentTypesController (/v1/document-types) and by the document-type
// read of the internal documents-service contract.
@Injectable()
export class DocumentTypeCatalogRepository {
  constructor(private readonly prisma: PrismaService) {}

  async createDocumentType(input: {
    tenant_id: string;
    key: string;
    name: string;
    description?: string;
    scope: string;
    execution_mode_default: string;
    retention_class: string;
  }) {
    return this.prisma.documentType.create({
      data: {
        id: randomUUID(),
        tenant_id: input.tenant_id,
        key: input.key,
        name: input.name,
        description: input.description ?? null,
        scope: input.scope,
        execution_mode_default: input.execution_mode_default,
        retention_class: input.retention_class,
        system_defined: false,
      },
    });
  }

  async listDocumentTypes(tenant_id: string) {
    // Tenant's own types plus SYSTEM types (tenant_id IS NULL).
    return this.prisma.documentType.findMany({
      where: { OR: [{ tenant_id }, { tenant_id: null }], active: true },
      orderBy: { key: 'asc' },
    });
  }

  // A3-1 — the id → key / name read of the internal document-type contract (the ATS stores the key and
  // name with its documents instead of an FK). By id only, active or not: the same set of ids the old
  // FK accepted. null when unknown.
  async findDocumentTypeRef(id: string): Promise<{ id: string; key: string; name: string } | null> {
    return this.prisma.documentType.findUnique({ where: { id }, select: { id: true, key: true, name: true } });
  }
}

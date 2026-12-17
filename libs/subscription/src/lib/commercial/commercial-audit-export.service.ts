import { createHash } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';
import {
  financeAmountAccess,
  withholdAuditPayloadAmounts,
  COMMERCIAL_AUDIT_MAX_LIMIT,
  type CommercialAuditEventRow,
  type CommercialAuditQuery,
  type CommercialActor,
  type CommercialCallContext,
  canonicalJson,
  COMMERCIAL_AUDIT_EXPORT_MAX_ROWS,
  COMMERCIAL_AUDIT_EXPORT_COLUMNS,
  CommercialAuditExportTooLargeError,
  CommercialAuditExportResult,
  csvField,
  AuditExportNames,
  CommercialAuditExportQuery,
  buildAuditCsv,
} from '@aramo/commerce-contracts';

import { PrismaService } from '../prisma/prisma.service.js';

import { CommercialPolicyRepository } from './commercial-policy.repository.js';
import { CommercialOperatorRepository } from './commercial-operator.repository.js';
import { CommercialAuditRepository } from './commercial-audit.repository.js';


@Injectable()
export class CommercialAuditExportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: CommercialAuditRepository,
    private readonly policies: CommercialPolicyRepository,
    private readonly operators: CommercialOperatorRepository,
  ) {}

  async export(actor: CommercialActor, query: CommercialAuditExportQuery, ctx: CommercialCallContext, now: Date = new Date()): Promise<CommercialAuditExportResult> {
    const rows: CommercialAuditEventRow[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.audit.list({ ...query, limit: COMMERCIAL_AUDIT_MAX_LIMIT, ...(cursor === undefined ? {} : { cursor }) });
      rows.push(...page.events);
      if (rows.length > COMMERCIAL_AUDIT_EXPORT_MAX_ROWS) throw new CommercialAuditExportTooLargeError(COMMERCIAL_AUDIT_EXPORT_MAX_ROWS);
      cursor = page.next_cursor ?? undefined;
    } while (cursor !== undefined);

    const actorIds = [...new Set(rows.map((r) => r.actor_id).filter((x): x is string => x !== null))];
    const tenantIds = [...new Set(rows.map((r) => r.tenant_id).filter((x): x is string => x !== null))];
    // D-7(b) — the actors' and tenants' names are org-service's (COMMERCIAL_ORG_DIRECTORY).
    const actors = new Map<string, string>();
    if (actorIds.length > 0) {
      for (const u of (await this.operators.orgDirectory().users(actorIds)).values()) actors.set(u.user_id, u.display_name?.trim() ? u.display_name.trim() : u.email);
    }
    const tenants = new Map<string, string>();
    if (tenantIds.length > 0) {
      for (const t of (await this.operators.orgDirectory().tenants(tenantIds)).values()) tenants.set(t.tenant_id, t.name);
    }
    const amount_access = financeAmountAccess(actor.scopes);
    const csv = buildAuditCsv(rows, { actors, tenants, amount_access });
    const csv_sha256 = createHash('sha256').update(csv, 'utf8').digest('hex');
    const export_id = uuidv7();
    const policy = await this.policies.getActivePolicy();
    const live = await this.operators.readOperator(this.prisma, ctx.platform_tenant_id, actor.user_id);
    const filters = Object.fromEntries(
      Object.entries({ ...query, from: query.from?.toISOString(), to: query.to?.toISOString() }).filter(([, v]) => v !== undefined && v !== false),
    );
    const event = await this.audit.append({
      actor: { id: actor.user_id, type: 'user', role_keys: live.role_keys },
      event_type: 'COMMERCIAL_AUDIT_EXPORTED',
      subject: `commercial_audit_export:${export_id}`,
      policy_version_id: policy.version_id,
      payload: { format: 'csv', row_count: rows.length, filters, csv_sha256, columns: [...COMMERCIAL_AUDIT_EXPORT_COLUMNS], amounts: amount_access ? 'INCLUDED' : 'WITHHELD' },
      correlation_id: ctx.correlation_id,
    });
    const stamp = now.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
    return { export_id, exported_at: event.created_at, row_count: rows.length, filename: `commercial-audit-${stamp}.csv`, csv, csv_sha256 };
  }
}

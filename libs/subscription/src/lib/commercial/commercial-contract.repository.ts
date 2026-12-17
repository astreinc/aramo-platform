import { Inject, Injectable, Optional } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';
import {
  COMMERCIAL_ORG_DIRECTORY,
  requireCommercialOrg,
  type CommercialOrgDirectory,
  type ContractAmendmentBlock,
  type ContractEndBlock,
  type ContractEvidenceDocument,
  type ContractRecordBlock,
  ContractAmendmentRow,
  ContractStatus,
  ContractPerson,
  ContractDocumentView,
  ContractSummaryView,
  ContractDetailView,
  CONTRACT_LIST_DEFAULT_LIMIT,
  CONTRACT_LIST_MAX_LIMIT,
} from '@aramo/commerce-contracts';

import { PrismaService } from '../prisma/prisma.service.js';

interface SummaryRaw {
  id: string;
  contract_ref: string;
  provenance: 'CHANGE_REQUEST' | 'MIGRATION';
  recorded_at: Date;
  terms: unknown;
  evidence_documents: unknown;
  evidence_ref: string | null;
  recorded_by: string;
  recorded_by_change_request_id: string;
  tenant_id: string;
  tenant_name: string;
  tenant_slug: string | null;
  product_key: string;
  subscription_id: string;
  source: string;
  sub_status: string;
  ended_at: Date | null;
  commitment_start: Date | null;
  commitment_end: Date | null;
  plan_key: string;
  plan_name: string;
  plan_version_id: string;
  version_number: number;
  version_status: string;
}

// The plan, version, commitment and state are read THROUGH the governed subscription row
// (N-3(c)); the tenant name and slug are org-service's (D-7(b) COMMERCIAL_ORG_DIRECTORY), filled in after the read.
// A contract whose tenant org-service does not know is left out (the former inner join; on a page the LIMIT now
// applies before that filter — typed divergence PU-DV-5).
const SUMMARY_SQL = `
  SELECT c.id::text AS id, c.contract_ref, c.provenance, c.recorded_at, c.terms, c.evidence_documents, c.evidence_ref,
         c.recorded_by::text AS recorded_by, c.recorded_by_change_request_id::text AS recorded_by_change_request_id,
         s.tenant_id::text AS tenant_id, NULL::text AS tenant_name, NULL::text AS tenant_slug, s.product_key,
         s.id::text AS subscription_id, s.source, s.status AS sub_status, s.ended_at, s.commitment_start, s.commitment_end,
         p.key AS plan_key, p.name AS plan_name, v.id::text AS plan_version_id, v.version_number, v.status AS version_status
    FROM subscription."Contract" c
    JOIN subscription."TenantSubscription" s ON s.id = c.tenant_subscription_id
    JOIN subscription."Plan" p ON p.id = s.plan_id
    JOIN subscription."PlanVersion" v ON v.id = s.plan_version_id`;

function summaryOf(r: SummaryRaw): ContractSummaryView {
  return {
    id: r.id,
    contract_ref: r.contract_ref,
    tenant: { id: r.tenant_id, name: r.tenant_name, slug: r.tenant_slug },
    product_key: r.product_key,
    status: r.ended_at === null ? 'ACTIVE' : 'ENDED',
    subscription: {
      id: r.subscription_id,
      source: r.source,
      status: r.sub_status,
      ended_at: r.ended_at,
      commitment_start: r.commitment_start,
      commitment_end: r.commitment_end,
      plan: { key: r.plan_key, name: r.plan_name },
      plan_version: { id: r.plan_version_id, version_number: r.version_number, status: r.version_status },
    },
    provenance: r.provenance,
    recorded_at: r.recorded_at,
  };
}

@Injectable()
export class ContractRepository {
  constructor(
    private readonly prisma: PrismaService,
    // D-7(b) — tenant and people names are org-service's (unbound ⇒ fail closed).
    @Optional() @Inject(COMMERCIAL_ORG_DIRECTORY) private readonly org?: CommercialOrgDirectory,
  ) {}

  /** D-7(b) — the rows whose tenant org-service knows, with its name and slug. */
  private async withTenants(rows: SummaryRaw[]): Promise<SummaryRaw[]> {
    if (rows.length === 0) return rows;
    const tenants = await requireCommercialOrg(this.org).tenants([...new Set(rows.map((r) => r.tenant_id))]);
    return rows.flatMap((r) => {
      const t = tenants.get(r.tenant_id);
      return t === undefined ? [] : [{ ...r, tenant_name: t.name, tenant_slug: t.slug }];
    });
  }

  /** Active contracts first, then the most recently recorded. Optional tenant filter. */
  async list(query: { tenant_id?: string; status?: ContractStatus; limit?: number } = {}): Promise<ContractSummaryView[]> {
    const limit = Math.min(Math.max(query.limit ?? CONTRACT_LIST_DEFAULT_LIMIT, 1), CONTRACT_LIST_MAX_LIMIT);
    const where: string[] = [];
    const params: unknown[] = [];
    if (query.tenant_id !== undefined) {
      params.push(query.tenant_id);
      where.push(`s.tenant_id = $${params.length}::uuid`);
    }
    if (query.status !== undefined) where.push(query.status === 'ACTIVE' ? 's.ended_at IS NULL' : 's.ended_at IS NOT NULL');
    params.push(limit);
    const sql = `${SUMMARY_SQL} ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY (s.ended_at IS NULL) DESC, c.recorded_at DESC, c.id DESC LIMIT $${params.length}`;
    const rows = await this.withTenants(await this.prisma.$queryRawUnsafe<SummaryRaw[]>(sql, ...params));
    return rows.map(summaryOf);
  }

  async get(id: string): Promise<ContractDetailView | null> {
    const rows = await this.withTenants(await this.prisma.$queryRawUnsafe<SummaryRaw[]>(`${SUMMARY_SQL} WHERE c.id = $1::uuid`, id));
    const r = rows[0];
    if (r === undefined) return null;
    const amendments = (await this.prisma.contractAmendment.findMany({ where: { contract_id: id }, orderBy: { sequence: 'asc' } })) as ContractAmendmentRow[];
    const people = await this.people([r.recorded_by, ...amendments.map((a) => a.recorded_by)]);
    const who = (uid: string): ContractPerson => people.get(uid) ?? { user_id: uid, display_name: null, email: null };
    const recorded_terms = r.terms as string[];
    const latestTerms = [...amendments].reverse().find((a) => a.terms !== null)?.terms as string[] | undefined;
    const docsOf = (v: unknown): ContractEvidenceDocument[] => (Array.isArray(v) ? (v as ContractEvidenceDocument[]) : []);
    const documents: ContractDocumentView[] = [
      ...docsOf(r.evidence_documents).map((d) => ({ ...d, recorded_by: who(r.recorded_by), recorded_at: r.recorded_at, amendment_sequence: null })),
      ...amendments.flatMap((a) => docsOf(a.evidence_documents).map((d) => ({ ...d, recorded_by: who(a.recorded_by), recorded_at: a.recorded_at, amendment_sequence: a.sequence }))),
    ];
    return {
      ...summaryOf(r),
      terms: latestTerms ?? recorded_terms,
      recorded_terms,
      evidence_ref: r.evidence_ref,
      recorded_by: who(r.recorded_by),
      recorded_by_change_request_id: r.recorded_by_change_request_id,
      documents,
      amendments: amendments.map((a) => ({
        sequence: a.sequence,
        kind: a.kind as 'AMENDMENT' | 'END',
        summary: a.summary,
        terms: (a.terms as string[] | null) ?? null,
        documents: docsOf(a.evidence_documents),
        evidence_ref: a.evidence_ref,
        change_request_id: a.change_request_id,
        recorded_by: who(a.recorded_by),
        recorded_at: a.recorded_at,
      })),
      invoicing: { enabled: false, reason: 'enterprise_invoicing_choice_pending' },
    };
  }

  private async people(ids: string[]): Promise<Map<string, ContractPerson>> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map();
    const users = await requireCommercialOrg(this.org).users(unique);
    return new Map([...users.values()].map((u) => [u.user_id, { user_id: u.user_id, display_name: u.display_name, email: u.email }]));
  }
}

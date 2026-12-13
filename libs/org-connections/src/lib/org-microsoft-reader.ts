import { Inject, Injectable } from '@nestjs/common';

import type {
  OrgMicrosoftConnectionStatusV1,
  OrgMicrosoftConnectionV1,
  OrgMicrosoftReaderV1,
  OrgSharePointSiteV1,
} from './microsoft-contract.js';
import { OrgIntegrationPrismaService } from './prisma/org-integration-prisma.service.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-4 — the in-process implementation
// of the versioned read port OrgMicrosoftReaderV1. READ-ONLY: one findUnique, nothing written.
// sign-service binds it over its SELECT-only grant on org_integration; org-service uses the same
// mapping for its status route, so both see the same v1 shape (frozen by the shape-pinning test).

/** The row shape the reader needs (a structural subset of the generated client's types). */
export interface OrgMicrosoftConnectionRow {
  status: string;
  ms_tenant_id: string | null;
  sign_enabled: boolean;
  ats_enabled: boolean;
  sites: Array<{
    site_id: string;
    site_url: string;
    display_name: string;
    granted_at: Date;
    revoked_at: Date | null;
  }>;
}

/** The query surface the reader uses — the generated client satisfies it; tests pass a fake. */
export interface OrgMicrosoftReadClient {
  microsoftConnection: {
    findUnique(args: {
      where: { tenant_id: string };
      select: Record<string, unknown>;
    }): Promise<OrgMicrosoftConnectionRow | null>;
  };
}

const STATUSES: readonly OrgMicrosoftConnectionStatusV1[] = ['PENDING', 'CONNECTED', 'REVOKED'];

export const ORG_MICROSOFT_CONNECTION_SELECT = {
  status: true,
  ms_tenant_id: true,
  sign_enabled: true,
  ats_enabled: true,
  sites: {
    select: { site_id: true, site_url: true, display_name: true, granted_at: true, revoked_at: true },
    orderBy: [{ granted_at: 'asc' }, { site_id: 'asc' }],
  },
} as const;

/** Maps a stored connection to the v1 contract shape (exactly its keys, nothing more). */
export function toOrgMicrosoftConnectionV1(row: OrgMicrosoftConnectionRow): OrgMicrosoftConnectionV1 {
  const status = (STATUSES as readonly string[]).includes(row.status)
    ? (row.status as OrgMicrosoftConnectionStatusV1)
    : 'REVOKED'; // an unknown stored value is never treated as usable (fail closed)
  const sites: OrgSharePointSiteV1[] = row.sites.map((s) => ({
    site_id: s.site_id,
    site_url: s.site_url,
    display_name: s.display_name,
    granted: s.revoked_at === null,
    granted_at: s.granted_at.toISOString(),
    revoked_at: s.revoked_at === null ? null : s.revoked_at.toISOString(),
  }));
  return {
    status,
    ms_tenant_id: row.ms_tenant_id,
    sign_enabled: row.sign_enabled,
    ats_enabled: row.ats_enabled,
    sites,
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class OrgMicrosoftReaderV1Impl implements OrgMicrosoftReaderV1 {
  constructor(@Inject(OrgIntegrationPrismaService) private readonly prisma: OrgMicrosoftReadClient) {}

  async connection(tenant_id: string): Promise<OrgMicrosoftConnectionV1 | null> {
    if (typeof tenant_id !== 'string' || !UUID.test(tenant_id)) return null;
    const row = await this.prisma.microsoftConnection.findUnique({
      where: { tenant_id },
      select: ORG_MICROSOFT_CONNECTION_SELECT,
    });
    return row === null ? null : toOrgMicrosoftConnectionV1(row);
  }
}

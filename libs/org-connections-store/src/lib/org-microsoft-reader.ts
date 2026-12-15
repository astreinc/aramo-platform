import type {
  OrgMicrosoftConnectionStatusV1,
  OrgMicrosoftConnectionV1,
  OrgSharePointSiteV1,
} from '@aramo/org-connections';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-4 — the mapping of a stored
// org_integration connection to the versioned OrgMicrosoftConnectionV1 shape (frozen by the
// shape-pinning test). org-service is its only user: its status route and — Amendment A2-2 (LOCKED) —
// the signed GET /internal/org/microsoft/connection route Sign reads. The in-process reader Sign bound
// (OrgMicrosoftReaderV1Impl, OrgMicrosoftReaderModule) was deleted by A2-2: no service other than
// org-service reads org_integration.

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

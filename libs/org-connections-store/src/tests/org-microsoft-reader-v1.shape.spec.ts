import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  ORG_MICROSOFT_READER_V1,
  type OrgMicrosoftConnectionV1,
  type OrgMicrosoftReaderV1,
  type OrgSharePointSiteV1,
} from '@aramo/org-connections';

import {
  OrgMicrosoftReaderV1Impl,
  toOrgMicrosoftConnectionV1,
  type OrgMicrosoftConnectionRow,
  type OrgMicrosoftReadClient,
} from '../index.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-4 / §3 "OrgMicrosoftReader.v1 shape
// test" — FREEZES v1. A failure here means v1 changed: never edit this file to make it pass; add a
// v2 port beside v1 instead.

const T = '01900000-0000-7000-8000-0000000000aa';

const ROW: OrgMicrosoftConnectionRow = {
  status: 'CONNECTED',
  ms_tenant_id: '72f988bf-86f1-41af-91ab-2d7cd011db47',
  sign_enabled: true,
  ats_enabled: false,
  sites: [
    { site_id: 'contoso.sharepoint.com,1,2', site_url: 'https://contoso.sharepoint.com/sites/legal', display_name: 'Legal', granted_at: new Date('2026-12-14T10:00:00Z'), revoked_at: null },
    { site_id: 'contoso.sharepoint.com,3,4', site_url: 'https://contoso.sharepoint.com/sites/hr', display_name: 'HR', granted_at: new Date('2026-12-14T11:00:00Z'), revoked_at: new Date('2026-12-14T12:00:00Z') },
  ],
};

function client(row: OrgMicrosoftConnectionRow | null): OrgMicrosoftReadClient & { calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    calls,
    microsoftConnection: {
      findUnique: vi.fn(async (args: unknown) => {
        calls.push(args);
        return row;
      }),
    },
  };
}

describe('OrgMicrosoftReader v1 — frozen shape', () => {
  it('the connection keys are exactly v1 (sorted)', () => {
    const v1 = toOrgMicrosoftConnectionV1(ROW);
    expect(Object.keys(v1).sort()).toEqual(['ats_enabled', 'ms_tenant_id', 'sign_enabled', 'sites', 'status']);
  });

  it('each site carries exactly the v1 keys and types', () => {
    const [granted, revoked] = toOrgMicrosoftConnectionV1(ROW).sites;
    for (const s of [granted, revoked]) {
      expect(Object.keys(s ?? {}).sort()).toEqual(['display_name', 'granted', 'granted_at', 'revoked_at', 'site_id', 'site_url']);
    }
    expect(granted).toEqual({
      site_id: 'contoso.sharepoint.com,1,2',
      site_url: 'https://contoso.sharepoint.com/sites/legal',
      display_name: 'Legal',
      granted: true,
      granted_at: '2026-12-14T10:00:00.000Z',
      revoked_at: null,
    });
    expect(revoked?.granted).toBe(false);
    expect(revoked?.revoked_at).toBe('2026-12-14T12:00:00.000Z');
  });

  it('value types are frozen', () => {
    const v1 = toOrgMicrosoftConnectionV1(ROW);
    expect(typeof v1.status).toBe('string');
    expect(typeof v1.ms_tenant_id).toBe('string');
    expect(typeof v1.sign_enabled).toBe('boolean');
    expect(typeof v1.ats_enabled).toBe('boolean');
    expect(Array.isArray(v1.sites)).toBe(true);
    expect(toOrgMicrosoftConnectionV1({ ...ROW, ms_tenant_id: null, sites: [] }).ms_tenant_id).toBeNull();
  });

  it('compile-time: the v1 types are exactly these', () => {
    expectTypeOf<OrgMicrosoftConnectionV1>().toEqualTypeOf<{
      status: 'PENDING' | 'CONNECTED' | 'REVOKED';
      ms_tenant_id: string | null;
      sign_enabled: boolean;
      ats_enabled: boolean;
      sites: OrgSharePointSiteV1[];
    }>();
    expectTypeOf<OrgSharePointSiteV1>().toEqualTypeOf<{
      site_id: string;
      site_url: string;
      display_name: string;
      granted: boolean;
      granted_at: string | null;
      revoked_at: string | null;
    }>();
    expectTypeOf<OrgMicrosoftReaderV1['connection']>().toEqualTypeOf<(tenant_id: string) => Promise<OrgMicrosoftConnectionV1 | null>>();
    expect(typeof ORG_MICROSOFT_READER_V1).toBe('symbol');
  });

  it('an unknown stored status is never reported as usable (fail closed)', () => {
    expect(toOrgMicrosoftConnectionV1({ ...ROW, status: 'WHATEVER' }).status).toBe('REVOKED');
  });
});

describe('OrgMicrosoftReaderV1Impl — read-only, tenant-keyed', () => {
  it('reads by tenant_id with one findUnique and maps to v1', async () => {
    const c = client(ROW);
    const reader = new OrgMicrosoftReaderV1Impl(c);
    const v1 = await reader.connection(T);
    expect(v1?.status).toBe('CONNECTED');
    expect(c.calls).toHaveLength(1);
    expect((c.calls[0] as { where: unknown }).where).toEqual({ tenant_id: T });
  });

  it('null when the tenant has no connection', async () => {
    expect(await new OrgMicrosoftReaderV1Impl(client(null)).connection(T)).toBeNull();
  });

  it('a non-UUID tenant id reads nothing', async () => {
    const c = client(ROW);
    expect(await new OrgMicrosoftReaderV1Impl(c).connection('not-a-uuid')).toBeNull();
    expect(c.calls).toHaveLength(0);
  });

  it('the client surface it needs has no write method', () => {
    const keys = Object.keys(client(ROW).microsoftConnection);
    expect(keys).toEqual(['findUnique']);
  });
});

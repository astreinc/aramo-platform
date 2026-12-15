import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  ORG_MICROSOFT_READER_V1,
  type OrgMicrosoftConnectionV1,
  type OrgMicrosoftReaderV1,
  type OrgSharePointSiteV1,
} from '@aramo/org-connections';

import * as store from '../index.js';
import { ORG_MICROSOFT_CONNECTION_SELECT, toOrgMicrosoftConnectionV1, type OrgMicrosoftConnectionRow } from '../index.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-4 / §3 "OrgMicrosoftReader.v1 shape
// test" — FREEZES v1. A failure here means v1 changed: never edit this file to make it pass; add a
// v2 port beside v1 instead.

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

// Phase 3 Amendment A2-2 (LOCKED) — the in-process reader is gone: Sign reads through org-service's
// signed route. This library keeps only the Prisma client and the v1 mapping org-service uses.
describe('the store keeps no in-process reader (Amendment A2-2)', () => {
  it('exports no reader implementation or module', () => {
    expect(Object.keys(store).sort()).toEqual(['ORG_MICROSOFT_CONNECTION_SELECT', 'OrgIntegrationPrismaService', 'toOrgMicrosoftConnectionV1']);
  });

  it('the v1 select reads exactly the stored fields the mapping needs (sites in grant order)', () => {
    expect(ORG_MICROSOFT_CONNECTION_SELECT).toEqual({
      status: true,
      ms_tenant_id: true,
      sign_enabled: true,
      ats_enabled: true,
      sites: {
        select: { site_id: true, site_url: true, display_name: true, granted_at: true, revoked_at: true },
        orderBy: [{ granted_at: 'asc' }, { site_id: 'asc' }],
      },
    });
  });
});

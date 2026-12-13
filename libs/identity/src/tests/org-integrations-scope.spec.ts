import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  ORG_INTEGRATIONS_HOLDERS,
  ORG_INTEGRATIONS_SCOPE_DESCRIPTION,
  ORG_INTEGRATIONS_SCOPE_KEY,
  SEED_IDS,
  orgMs1RoleScopeId,
  runIdentitySeed,
} from '../../prisma/seed.js';
import { filterScopesForConsumer } from '../lib/authorization/consumer-scope-policy.js';
import { SEED_SCOPE_KEYS } from '../lib/dto/scope.dto.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-1 — tenant:admin:integrations:
// seeded on 0x337, granted to exactly tenant_owner + tenant_admin with the migration-identical md5
// ids, carried by the org and sign sessions only, and the migration text equals the seed.

const MIGRATION = resolve(__dirname, '../../prisma/migrations/20261214120100_org_integrations_scope/migration.sql');

type Row = Record<string, unknown>;
async function seeded(): Promise<{ scopes: Row[]; roleScopes: Row[] }> {
  const rec = { scopes: [] as Row[], roleScopes: [] as Row[] };
  const model = (name: string): unknown =>
    new Proxy({}, {
      get: () => (args?: { create?: Row }) => {
        if (args?.create !== undefined) {
          if (name === 'scope') rec.scopes.push(args.create);
          if (name === 'roleScope') rec.roleScopes.push(args.create);
        }
        return Promise.resolve({});
      },
    });
  await runIdentitySeed(new Proxy({}, { get: (_t, p: string | symbol) => model(String(p)) }) as Parameters<typeof runIdentitySeed>[0], { includeDevFixtures: false });
  return rec;
}

describe('tenant:admin:integrations (Phase 3 R-1)', () => {
  const scopeId = SEED_IDS.scopes['tenant:admin:integrations'];

  it('is in the catalog on the fixed id 0x337', () => {
    expect(ORG_INTEGRATIONS_SCOPE_KEY).toBe('tenant:admin:integrations');
    expect(SEED_SCOPE_KEYS as readonly string[]).toContain(ORG_INTEGRATIONS_SCOPE_KEY);
    expect(scopeId).toBe('01900000-0000-7000-8000-000000000337');
  });

  it('the seed writes the scope once and grants it to exactly tenant_owner and tenant_admin (md5 org-ms-1 ids)', async () => {
    const { scopes, roleScopes } = await seeded();
    const sc = scopes.filter((s) => s['id'] === scopeId);
    expect(sc).toHaveLength(1);
    expect(sc[0]).toMatchObject({ key: ORG_INTEGRATIONS_SCOPE_KEY, description: ORG_INTEGRATIONS_SCOPE_DESCRIPTION });
    const grants = roleScopes.filter((r) => r['scope_id'] === scopeId);
    const roleIdToKey = new Map(Object.entries(SEED_IDS.roles).map(([k, v]) => [v, k]));
    expect(grants.map((g) => roleIdToKey.get(g['role_id'] as string)).sort()).toEqual([...ORG_INTEGRATIONS_HOLDERS].sort());
    for (const g of grants) {
      const h = createHash('md5').update(`org-ms-1:${g['role_id'] as string}:${scopeId}`).digest('hex');
      expect(g['id']).toBe(`${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`);
      expect(g['id']).toBe(orgMs1RoleScopeId(g['role_id'] as string, scopeId));
    }
  });

  it('the migration uses the seed key, id, description, the 2 holder role ids and the md5 id prefix', () => {
    const sql = readFileSync(MIGRATION, 'utf8');
    expect(sql).toContain(`c_scope uuid := ''${scopeId}''`);
    expect(sql).toContain(`c_key text := ''${ORG_INTEGRATIONS_SCOPE_KEY}''`);
    expect(sql).toContain(`c_desc text := ''${ORG_INTEGRATIONS_SCOPE_DESCRIPTION}''`);
    expect(sql).toContain(`(''${SEED_IDS.roles.tenant_owner}''::uuid, ''tenant_owner'')`);
    expect(sql).toContain(`(''${SEED_IDS.roles.tenant_admin}''::uuid, ''tenant_admin'')`);
    expect(sql).toContain("md5(''org-ms-1:'' || h.\"id\"::text");
    // The DO body names no other directive's ids (the pattern was copied, the values were not).
    expect(sql.slice(sql.indexOf("DO '"))).not.toMatch(/ccp/i);
  });

  it('the org and sign sessions carry it; the ATS and platform sessions never do', () => {
    const held = ['tenant:admin:integrations', 'sign:envelope:send', 'talent:read'];
    expect(filterScopesForConsumer({ consumer: 'org', scopes: held, tenantHasEsign: true })).toContain('tenant:admin:integrations');
    expect(filterScopesForConsumer({ consumer: 'sign', scopes: held, tenantHasEsign: true })).toContain('tenant:admin:integrations');
    expect(filterScopesForConsumer({ consumer: 'sign', scopes: held, tenantHasEsign: false })).toEqual([]);
    expect(filterScopesForConsumer({ consumer: 'platform', scopes: held, tenantHasEsign: true })).not.toContain('tenant:admin:integrations');
    expect(filterScopesForConsumer({ consumer: 'portal', scopes: held, tenantHasEsign: true })).toEqual([]);
  });
});

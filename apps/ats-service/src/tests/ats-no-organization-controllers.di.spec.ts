import 'reflect-metadata';
import { Test, type TestingModule } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AppModule } from '../app.module.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED M-2 — ats-service STOPS
// registering the organization administration. The 10 organization controllers (tenant users &
// invitations, invitation accept, teams & management lines, sites, domain verification + its
// delegate, Aramo address, organization profile, role catalog, organization audit) are served by
// org-service only. This spec compiles ats-service's REAL AppModule (DI only — no
// createNestApplication, no init, no $connect, same env stubs as app-module-di.spec.ts) and walks
// every module instance in the graph: none of the 10 controllers may be registered anywhere, and
// IdentityModule (their only host module) must not be in the graph at all. Positive control: the
// one S2S read ats-service now serves for org-service (AtsInternalSettingsController) IS present,
// so an empty walk cannot pass vacuously.
//
// D-7(b) S7 (R-8) — the identity lib is org-service's: this spec no longer imports it. The module check
// matches the graph's module classes by NAME (IdentityModule and its core, IdentityCoreModule), so the
// assertion is unchanged while ats-service's specs keep zero imports of the identity lib.

const ORGANIZATION_CONTROLLERS = [
  'TenantUserManagementController',
  'PublicInvitationController',
  'D4aController',
  'SitesController',
  'DomainVerificationController',
  'DomainVerificationDelegateController',
  'TenantSubdomainController',
  'TenantProfileController',
  'RoleCatalogController',
  'AuditController',
] as const;

type Graph = { container: { getModules(): Map<unknown, unknown> } };

interface ControllerEntry {
  module: string;
  controller: string;
  source: unknown;
}

function registeredControllers(graph: Graph): ControllerEntry[] {
  const out: ControllerEntry[] = [];
  for (const mod of graph.container.getModules().values()) {
    const m = mod as {
      metatype?: { name?: string };
      controllers: Map<unknown, { metatype?: { name?: string } }>;
    };
    for (const wrapper of m.controllers.values()) {
      out.push({ module: m.metatype?.name ?? '?', controller: wrapper.metatype?.name ?? '?', source: wrapper.metatype });
    }
  }
  return out;
}

describe('apps/ats-service AppModule — registers NONE of the 10 organization controllers (Phase 3 M-2)', () => {
  const ENV_KEYS = ['DATABASE_URL', 'AUTH_AUDIENCE', 'AUTH_PUBLIC_KEY'] as const;
  const savedEnv: Partial<Record<string, string | undefined>> = {};
  let moduleRef: TestingModule;
  let controllers: ControllerEntry[] = [];
  let graph: Graph;

  beforeAll(async () => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    process.env['DATABASE_URL'] = 'postgres://stub:stub@127.0.0.1:1/stub';
    process.env['AUTH_AUDIENCE'] = 'aramo-ats-no-org-controllers-di-spec';
    process.env['AUTH_PUBLIC_KEY'] = '-----BEGIN PUBLIC KEY-----\nMII\n-----END PUBLIC KEY-----';
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    graph = moduleRef as unknown as Graph;
    controllers = registeredControllers(graph);
  }, 60_000);

  afterAll(async () => {
    await moduleRef?.close();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('positive control — the graph registers controllers, including AtsInternalSettingsController', () => {
    expect(controllers.length).toBeGreaterThan(0);
    expect(controllers.map((c) => c.controller)).toContain('AtsInternalSettingsController');
  });

  it.each(ORGANIZATION_CONTROLLERS)('%s is NOT registered by any module in the ats-service graph', (name) => {
    const hits = controllers.filter((c) => c.controller === name).map((c) => `${c.module}.${c.controller}`);
    expect(hits).toEqual([]);
  });

  it('IdentityModule (the organization controllers\' host) is not in the ats-service graph', () => {
    const modules = [...graph.container.getModules().values()].map((m) => (m as { metatype?: { name?: string } }).metatype?.name ?? '?');
    // Positive control: the walk sees the app's own root module, so a by-name miss cannot pass vacuously.
    expect(modules).toContain('AppModule');
    expect(modules.filter((name) => name === 'IdentityModule' || name === 'IdentityCoreModule')).toEqual([]);
  });
});

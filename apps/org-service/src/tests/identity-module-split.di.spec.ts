import 'reflect-metadata';
import { Test, type TestingModule } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityModule,
  TENANT_COGNITO_PORT,
  StubTenantCognitoAdapter,
  AUDIT_FINANCIALS_GATE,
  StubAuditFinancialsGateAdapter,
  SEAT_LIMIT_PORT,
  TenantCognitoAdapter,
  TenantUserLifecycleService,
} from '@aramo/identity';

import { AppModule } from '../app/app.module.js';
import { AtsAuditFinancialsGateClient } from '../app/organization/ats-audit-financials-gate.client.js';
import { SignSeatLimitAdapter } from '../app/organization/sign-seat-limit.adapter.js';

import { withOrgCommerceFake } from './support/commerce-contract-fake.js';

// Aramo-Auth-IdentityModule-Split-Directive-v1_0-LOCKED §4 — the DI-resolution
// proof that the invite ports resolve the REAL adapters in the PRODUCTION graph,
// never a stub. Re-targeted by Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-
// v1_0-LOCKED (M-2, M-9): org-service is now the ONLY registrant of
// IdentityModule.forRoot, so this spec compiles org-service's real AppModule.
//
// WHY THIS SPEC EXISTS (unchanged intent): cognito-binding.di.spec.ts /
// financials-gate-binding.di.spec.ts boot `IdentityModule.forRoot(...)` IN
// ISOLATION. In the pre-split ats graph a STATIC importer of IdentityModule
// minted a SECOND (stub-bound) module instance (NestJS 11's
// ByReferenceModuleOpaqueKeyFactory) and the invite route resolved the stub in
// PROD while those isolated specs were green. This spec resolves THROUGH the
// route-serving surface (every TenantUserManagementController and every
// TenantUserLifecycleService instance in the graph, NOT a bare token lookup
// that could mask a second instance) and asserts:
//   - EXACTLY ONE IdentityModule instance exists in the org-service graph;
//   - every lifecycle-service instance holds the REAL adapters org-service
//     binds (TenantCognitoAdapter, AtsAuditFinancialsGateClient,
//     SignSeatLimitAdapter);
//   - no StubTenantCognitoAdapter / StubAuditFinancialsGateAdapter is bound
//     anywhere in the graph.
//
// DB-free + AWS-free + network-free: only compile() runs (constructs
// singletons; no onModuleInit, so no Postgres $connect; the real
// TenantCognitoAdapter builds its SDK client without any network call; the
// ATS gate client makes no request until a role change asks it).

interface PortHolder {
  cognito: unknown;
  auditFinancialsGate: unknown;
  seatLimit?: unknown;
}

type Graph = { container: { getModules(): Map<unknown, unknown> } };

// Walk the entire DI container and collect every instance of `token` across
// ALL module instances (a token can resolve to more than one object under the
// multi-instance condition — a bare moduleRef.get() would hide that).
function collectProviderInstances<T>(moduleRef: Graph, token: unknown): T[] {
  const found: T[] = [];
  for (const mod of moduleRef.container.getModules().values()) {
    const wrapper = (mod as { providers: Map<unknown, { instance?: unknown }> }).providers.get(token);
    if (wrapper?.instance !== undefined && wrapper.instance !== null) {
      found.push(wrapper.instance as T);
    }
  }
  return found;
}

function collectControllerInstancesByName(moduleRef: Graph, name: string): unknown[] {
  const found: unknown[] = [];
  for (const mod of moduleRef.container.getModules().values()) {
    const controllers = (
      mod as { controllers: Map<unknown, { instance?: unknown; metatype?: { name?: string } }> }
    ).controllers;
    for (const wrapper of controllers.values()) {
      if (wrapper.metatype?.name === name && wrapper.instance !== undefined && wrapper.instance !== null) {
        found.push(wrapper.instance);
      }
    }
  }
  return found;
}

function countModuleInstances(moduleRef: Graph, metatype: unknown): number {
  let n = 0;
  for (const mod of moduleRef.container.getModules().values()) {
    if ((mod as { metatype?: unknown }).metatype === metatype) n += 1;
  }
  return n;
}

describe('org-service AppModule — IdentityModule.forRoot binds the REAL invite adapters (single instance, no stub)', () => {
  const ENV_KEYS = ['DATABASE_URL', 'AUTH_AUDIENCE', 'AUTH_PUBLIC_KEY'] as const;
  const savedEnv: Partial<Record<string, string | undefined>> = {};
  let moduleRef: TestingModule;
  let graph: Graph;

  beforeAll(async () => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    process.env['DATABASE_URL'] = 'postgres://stub:stub@127.0.0.1:1/stub';
    process.env['AUTH_AUDIENCE'] = 'aramo-org-identity-module-split-di-spec';
    process.env['AUTH_PUBLIC_KEY'] = '-----BEGIN PUBLIC KEY-----\nMII\n-----END PUBLIC KEY-----';
    moduleRef = await withOrgCommerceFake(Test.createTestingModule({ imports: [AppModule] })).compile();
    graph = moduleRef as unknown as Graph;
    // The full AppModule compile is CPU-bound: under a parallel `nx run-many -t test` it can exceed 30 s,
    // so the hook carries the integration budget (120 s) — the same explicit-timeout rule as the
    // negative controls (300 s).
  }, 120_000);

  afterAll(async () => {
    await moduleRef?.close();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('exactly ONE IdentityModule instance exists in the org-service graph', () => {
    expect(countModuleInstances(graph, IdentityModule)).toBe(1);
  });

  it('every TenantUserLifecycleService in the graph holds the REAL cognito + financials + seat adapters (no stub)', () => {
    const services = collectProviderInstances<PortHolder>(graph, TenantUserLifecycleService);
    // Exactly one consumer — the single forRoot IdentityModule instance.
    expect(services).toHaveLength(1);
    for (const svc of services) {
      // Resolve THROUGH the consumer (its injected port), not a bare token get.
      expect(svc.cognito).toBeInstanceOf(TenantCognitoAdapter);
      expect(svc.cognito).not.toBeInstanceOf(StubTenantCognitoAdapter);
      expect(svc.auditFinancialsGate).toBeInstanceOf(AtsAuditFinancialsGateClient);
      expect(svc.auditFinancialsGate).not.toBeInstanceOf(StubAuditFinancialsGateAdapter);
      expect(svc.seatLimit).toBeInstanceOf(SignSeatLimitAdapter);
    }
  });

  it('the invite controller (TenantUserManagementController) delegates to a REAL-bound lifecycle service', () => {
    const controllers = collectControllerInstancesByName(graph, 'TenantUserManagementController');
    expect(controllers).toHaveLength(1);
    for (const ctrl of controllers) {
      const lifecycle = (ctrl as { lifecycle: PortHolder }).lifecycle;
      expect(lifecycle.cognito).toBeInstanceOf(TenantCognitoAdapter);
      expect(lifecycle.cognito).not.toBeInstanceOf(StubTenantCognitoAdapter);
      expect(lifecycle.auditFinancialsGate).toBeInstanceOf(AtsAuditFinancialsGateClient);
    }
  });

  it('no StubTenantCognitoAdapter / StubAuditFinancialsGateAdapter is bound anywhere in the graph', () => {
    const cognitoBindings = collectProviderInstances<unknown>(graph, TENANT_COGNITO_PORT);
    const financialsBindings = collectProviderInstances<unknown>(graph, AUDIT_FINANCIALS_GATE);
    const seatBindings = collectProviderInstances<unknown>(graph, SEAT_LIMIT_PORT);

    expect(cognitoBindings.length).toBeGreaterThan(0);
    expect(financialsBindings.length).toBeGreaterThan(0);
    for (const b of cognitoBindings) expect(b).not.toBeInstanceOf(StubTenantCognitoAdapter);
    for (const b of financialsBindings) expect(b).not.toBeInstanceOf(StubAuditFinancialsGateAdapter);
    for (const b of seatBindings) expect(b).toBeInstanceOf(SignSeatLimitAdapter);
  });
});

import 'reflect-metadata';
import { APP_FILTER, APP_INTERCEPTOR, Reflector } from '@nestjs/core';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Test, type TestingModule } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AramoExceptionFilter } from '@aramo/common';
import { ORG_TENANT_STATUS_READER, OrgTenantStatusHttpClient } from '@aramo/documents-runtime';
import { TenantWriteFreezeInterceptor } from '@aramo/identity-contracts';

import { AppModule } from '../app/app.module.js';

// Aramo-Documents-Service-Directive-v1_0-LOCKED R-1 / R-2 (Phase 4a) — documents-service registers
// EXACTLY the template controllers that moved from ats-service, each once, with their route counts
// unchanged. Compiles the REAL AppModule (DI only — no createNestApplication, no init, no $connect).
// The ats-service half (none of these is registered there) is
// apps/ats-service/src/tests/ats-no-template-controllers.di.spec.ts.

// controller → number of route handlers (the moved surface: 10 controllers, 90 routes; plus, Documents-
// Service Amendment A1-2, the approved-template contract: 1 controller, 2 private-network routes).
// Amendment A2-6 — the Sign fill routes (POST …/esign/templates/:id/preview and /render) are removed:
// DocumentsEsignTemplatesController keeps the list only (90 → 88 moved routes).
const EXPECTED: Record<string, number> = {
  // admin host — platform JWT (33)
  PlatformDocumentTemplatesController: 19,
  PlatformDocumentTypesController: 5,
  PlatformFixedFormsController: 9,
  // tenant host — capability `core` (35)
  DocumentTypesController: 2,
  DocumentTemplateLibraryController: 5,
  DocumentTemplatesController: 23,
  TenantFixedFormsController: 5,
  // private network — aramo-sign-s2s-v1 (20)
  DocumentsEsignTemplatesController: 1,
  DocumentsEsignTemplateGalleryController: 3,
  DocumentsEsignTemplateStudioController: 16,
  // Amendment A1-2 — private network, aramo-documents-s2s-v1 / aramo-sign-s2s-v1 (2)
  ApprovedTemplateController: 2,
  // Amendment A3-1 — the document-type read of the same contract (id → key / name), private network.
  DocumentTypeContractController: 1,
};

type Graph = { container: { getModules(): Map<unknown, unknown> } };

function registered(graph: Graph): Array<{ name: string; metatype: new (...a: never[]) => unknown }> {
  const out: Array<{ name: string; metatype: new (...a: never[]) => unknown }> = [];
  for (const mod of graph.container.getModules().values()) {
    const m = mod as { controllers: Map<unknown, { metatype?: new (...a: never[]) => unknown }> };
    for (const w of m.controllers.values()) if (w.metatype !== undefined) out.push({ name: w.metatype.name, metatype: w.metatype });
  }
  return out;
}

function routeCount(metatype: new (...a: never[]) => unknown): number {
  const proto = metatype.prototype as Record<string, unknown>;
  return Object.getOwnPropertyNames(proto).filter((k) => {
    const fn = proto[k];
    return k !== 'constructor' && typeof fn === 'function' && Reflect.getMetadata(PATH_METADATA, fn) !== undefined && Reflect.getMetadata(METHOD_METADATA, fn) !== undefined;
  }).length;
}

describe('apps/documents-service AppModule — the moved template controllers, exactly (Phase 4a)', () => {
  const ENV_KEYS = ['DATABASE_URL', 'AUTH_AUDIENCE', 'AUTH_PUBLIC_KEY'] as const;
  const savedEnv: Partial<Record<string, string | undefined>> = {};
  let moduleRef: TestingModule;
  let controllers: ReturnType<typeof registered> = [];

  beforeAll(async () => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    process.env['DATABASE_URL'] = 'postgres://stub:stub@127.0.0.1:1/stub';
    process.env['AUTH_AUDIENCE'] = 'aramo-documents-service-di-spec';
    process.env['AUTH_PUBLIC_KEY'] = '-----BEGIN PUBLIC KEY-----\nMII\n-----END PUBLIC KEY-----';
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    controllers = registered(moduleRef as unknown as Graph);
  }, 60_000);

  afterAll(async () => {
    await moduleRef?.close();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('registers exactly the 10 moved controllers and the A1-2 contract controller, each once', () => {
    expect(controllers.map((c) => c.name).sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it.each(Object.entries(EXPECTED))('%s keeps its %i routes', (name, n) => {
    const c = controllers.find((x) => x.name === name);
    expect(c).toBeDefined();
    expect(routeCount(c!.metatype)).toBe(n);
  });

  // Amendment A3-1 — + 1 document-type read on the same private contract (90 → 91).
  it('91 routes in total (33 platform + 35 tenant core + 20 Sign S2S + 3 approved-template contract)', () => {
    expect(controllers.reduce((sum, c) => sum + routeCount(c.metatype), 0)).toBe(91);
  });

  it('applies the same global request behaviour ats-service gave these routes', () => {
    const providers = (Reflect.getMetadata('providers', AppModule) ?? []) as Array<{
      provide?: unknown;
      useClass?: unknown;
      useFactory?: (...a: unknown[]) => unknown;
      inject?: unknown[];
    }>;
    expect(providers.some((p) => p.provide === APP_FILTER && p.useClass === AramoExceptionFilter)).toBe(true);
    // The tenant write-freeze is the FIRST (and only) global interceptor, as it is first in ats-service.
    // Documents Amendment A3 (LOCKED) A3-9 / D-8 — built over org-service's tenant-status contract
    // (ORG_TENANT_STATUS_READER), never the identity TenantRepository.
    const interceptors = providers.filter((p) => p.provide === APP_INTERCEPTOR);
    expect(interceptors).toHaveLength(1);
    expect(interceptors[0]?.inject).toEqual([ORG_TENANT_STATUS_READER, Reflector]);
    expect(interceptors[0]?.useFactory?.({ findLifecycleById: async () => null }, new Reflector())).toBeInstanceOf(TenantWriteFreezeInterceptor);
  });

  it('A3-9 — the tenant-status reader the write freeze and the Sign template paths use is the org-service client', () => {
    expect(moduleRef.get(ORG_TENANT_STATUS_READER)).toBeInstanceOf(OrgTenantStatusHttpClient);
  });
});

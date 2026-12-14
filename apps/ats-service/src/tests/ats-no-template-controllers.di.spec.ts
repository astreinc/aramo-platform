import 'reflect-metadata';
import { Test, type TestingModule } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AppModule } from '../app.module.js';

// Aramo-Documents-Service-Directive-v1_0-LOCKED R-2 / R-7 (Phase 4a) — ats-service STOPS registering
// the template routes: the 10 template controllers (platform templates, document types and fixed
// forms; tenant document types, template library, templates and fixed forms; the Aramo Sign
// template library, gallery and Studio) are served by documents-service only. This spec compiles
// ats-service's REAL AppModule (DI only — no createNestApplication, no init, no $connect, same env
// stubs as app-module-di.spec.ts) and walks every module instance in the graph: none of the 10 may
// be registered, and the @Global template capability module and the template routes' lib module
// must not be in the graph. Positive control: the ATS documents routes that stay (R-7 —
// /v1/documents, requirements, packets, the Sign webhook receiver) ARE present, so an empty walk
// cannot pass vacuously. Documents Amendment A3-3 — the revision source pull
// (DocumentsEsignController, GET /v1/documents/revisions/:id/source) is removed: Sign pulls no file
// from the ATS. Documents Amendment A3-4 — the private Sign events receiver (EsignEventsController,
// POST /v1/integrations/sign/events) is replaced by the public-webhook receiver
// (SignPublicWebhookController, POST /v1/integrations/sign/webhooks).

const TEMPLATE_CONTROLLERS = [
  'PlatformDocumentTemplatesController',
  'PlatformDocumentTypesController',
  'PlatformFixedFormsController',
  'DocumentTypesController',
  'DocumentTemplateLibraryController',
  'DocumentTemplatesController',
  'TenantFixedFormsController',
  'DocumentsEsignTemplatesController',
  'DocumentsEsignTemplateGalleryController',
  'DocumentsEsignTemplateStudioController',
] as const;

const STAYING = ['DocumentsController', 'DocumentRequirementsController', 'DocumentPacketsController', 'SignPublicWebhookController', 'RtrController', 'OfferDocumentController'] as const;

type Graph = { container: { getModules(): Map<unknown, unknown> } };

function graphOf(moduleRef: TestingModule): { modules: string[]; controllers: string[] } {
  const modules: string[] = [];
  const controllers: string[] = [];
  for (const mod of (moduleRef as unknown as Graph).container.getModules().values()) {
    const m = mod as { metatype?: { name?: string }; controllers: Map<unknown, { metatype?: { name?: string } }> };
    modules.push(m.metatype?.name ?? '?');
    for (const w of m.controllers.values()) controllers.push(w.metatype?.name ?? '?');
  }
  return { modules, controllers };
}

describe('apps/ats-service AppModule — registers NONE of the 10 template controllers (Phase 4a)', () => {
  const ENV_KEYS = ['DATABASE_URL', 'AUTH_AUDIENCE', 'AUTH_PUBLIC_KEY'] as const;
  const savedEnv: Partial<Record<string, string | undefined>> = {};
  let moduleRef: TestingModule;
  let g: { modules: string[]; controllers: string[] } = { modules: [], controllers: [] };

  beforeAll(async () => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    process.env['DATABASE_URL'] = 'postgres://stub:stub@127.0.0.1:1/stub';
    process.env['AUTH_AUDIENCE'] = 'aramo-ats-no-template-controllers-di-spec';
    process.env['AUTH_PUBLIC_KEY'] = '-----BEGIN PUBLIC KEY-----\nMII\n-----END PUBLIC KEY-----';
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    g = graphOf(moduleRef);
  }, 60_000);

  afterAll(async () => {
    await moduleRef?.close();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it.each(STAYING)('positive control — %s (stays with the ATS) IS registered', (name) => {
    expect(g.controllers).toContain(name);
  });

  it('A3-3: the revision source pull controller (DocumentsEsignController) is NOT registered', () => {
    expect(g.controllers.filter((c) => c === 'DocumentsEsignController')).toEqual([]);
  });

  it('A3-4: the private Sign events receiver (EsignEventsController) is NOT registered', () => {
    expect(g.controllers.filter((c) => c === 'EsignEventsController')).toEqual([]);
  });

  it.each(TEMPLATE_CONTROLLERS)('%s is NOT registered by any module in the ats-service graph', (name) => {
    expect(g.controllers.filter((c) => c === name)).toEqual([]);
  });

  it('the template modules (TemplateCapabilitiesModule, DocumentTemplatesModule, the platform / fixed-form / Sign template modules) are not in the graph', () => {
    for (const name of ['TemplateCapabilitiesModule', 'DocumentTemplatesModule', 'PlatformDocumentTemplatesModule', 'FixedFormsModule', 'DocumentsEsignTemplatesModule', 'DocumentsEsignTemplateStudioModule']) {
      expect(g.modules).not.toContain(name);
    }
  });
});

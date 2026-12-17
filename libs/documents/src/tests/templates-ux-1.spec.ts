import { AramoError } from '@aramo/common';
import { describe, expect, it, vi } from 'vitest';

import { DocumentTemplateLibraryController, DocumentTemplatesController, TemplatesRepository } from '../index.js';
import { signerRoleLabels } from '../lib/template-library.controller.js';
import { templateMasterView } from '../lib/template-master.js';

// TEMPLATES-UX-1 (Directive v1.0 LOCKED 9a3efd9b) — the server pieces of the Our templates /
// Template gallery redesign, with pure fakes (no DB):
//   R-4 (D-4) the library item's `draft` (own templates only; null for an Aramo default)
//   R-5 (D-3) `master.current_version_activated_at`
//   D-5       the library item's `signer_roles` (SIGNER roles of the current version, in order)
//   D-8       POST /v1/document-templates refuses a type that cannot be configured (422)

const AUTH = { tenant_id: 't-1', sub: 'u-1' } as never;
const TYPE = 'aaaaaaaa-0000-4000-8000-000000000001';
const NOW = new Date('2026-12-17T12:00:00.000Z');

function tpl(over: Record<string, unknown>) {
  return {
    id: 'x',
    tenant_id: null,
    owner_scope: 'PLATFORM',
    document_type_id: TYPE,
    name: 'NDA',
    description: null,
    template_kind: 'GENERATED',
    status: 'ACTIVE',
    client_id: null,
    current_version_id: null,
    products: ['ats', 'sign'],
    withdraw_effective_at: null,
    updated_at: NOW,
    created_at: NOW,
    ...over,
  };
}

const SIGNING = {
  signing: {
    roles: [
      { role_key: 'recruiter', label: 'Recruiter', kind: 'SIGNER', order: 2 },
      { role_key: 'talent', label: 'Talent', kind: 'SIGNER', order: 1 },
      { role_key: 'cc', label: 'Account manager', kind: 'CC', order: 3 },
    ],
    routing_mode: 'SEQUENTIAL',
  },
};

describe('D-5 signerRoleLabels', () => {
  it('SIGNER labels in order; CC roles left out', () => {
    expect(signerRoleLabels(SIGNING)).toEqual(['Talent', 'Recruiter']);
  });
  it('null when the version names no roles (or the schema is not an object)', () => {
    expect(signerRoleLabels({ signing: null })).toBeNull();
    expect(signerRoleLabels({})).toBeNull();
    expect(signerRoleLabels(null)).toBeNull();
    expect(signerRoleLabels({ signing: { roles: [{ label: '  ', kind: 'SIGNER' }] } })).toBeNull();
  });
});

describe('R-5 master.current_version_activated_at', () => {
  const master = { id: 'm-1', name: 'NDA', status: 'ACTIVE', current_version_id: 'mv-3', withdraw_notice_at: null, withdraw_effective_at: null };
  it('carries the master current version’s publication date', () => {
    const v = templateMasterView({
      master_template_id: 'm-1',
      master,
      master_current_version_number: 3,
      master_current_version_activated_at: new Date('2026-12-12T09:00:00.000Z'),
      based_on_version_number: 2,
      kept_version_id: null,
      now: NOW,
    });
    expect(v).toMatchObject({ current_version_number: 3, current_version_activated_at: '2026-12-12T09:00:00.000Z', newer_available: true });
  });
  it('null when unknown', () => {
    const v = templateMasterView({ master_template_id: 'm-1', master, master_current_version_number: 3, based_on_version_number: 3, kept_version_id: null, now: NOW });
    expect(v.current_version_activated_at).toBeNull();
  });
});

describe('R-4 / D-5 GET library', () => {
  const rows = [
    tpl({ id: 'def', current_version_id: 'pv-1' }),
    tpl({ id: 'own-active', tenant_id: 't-1', owner_scope: 'TENANT', current_version_id: 'tv-1' }),
    tpl({ id: 'own-draft', tenant_id: 't-1', owner_scope: 'TENANT' }),
  ];
  const listDraftSummaries = vi.fn(async () => [
    // Newest first (the repository orders by version_number desc): the first per template wins.
    { template_id: 'own-active', version_number: 3, created_by: 'u-2', created_at: new Date('2026-12-16T10:00:00.000Z') },
    { template_id: 'own-draft', version_number: 1, created_by: 'u-1', created_at: new Date('2026-12-15T10:00:00.000Z') },
  ]);
  const repo = {
    listTemplatesForTenantIncludingPlatform: vi.fn(async () => rows),
    listVersionSummariesOwnerAware: vi.fn(async () => [
      { id: 'pv-1', template_id: 'def', version_number: 2, status: 'ACTIVE', activated_at: NOW, created_at: NOW, field_schema: SIGNING },
      { id: 'tv-1', template_id: 'own-active', version_number: 2, status: 'ACTIVE', activated_at: NOW, created_at: NOW, field_schema: { signing: null } },
    ]),
    listSystemDocumentTypes: vi.fn(async () => [{ id: TYPE, key: 'NDA', name: 'NDA', products: ['ats', 'sign'], category: 'Legal', template_kind: 'GENERATED' }]),
    masterViewsForTenant: vi.fn(async () => new Map()),
    listDraftSummaries,
  } as unknown as TemplatesRepository;
  const entitlements = { getCapabilities: vi.fn(async () => new Set(['core', 'ats', 'sign'])) } as never;

  it('own templates carry their open draft (one read, own templates only); an Aramo default has none', async () => {
    const out = await new DocumentTemplateLibraryController(repo, undefined, undefined, undefined, entitlements).library(AUTH);
    expect(listDraftSummaries).toHaveBeenCalledWith('t-1', ['own-active', 'own-draft']);
    const by = new Map(out.items.map((i) => [i.id, i]));
    expect(by.get('def')?.draft).toBeNull();
    expect(by.get('own-active')?.draft).toEqual({ version_number: 3, created_by: 'u-2', created_at: '2026-12-16T10:00:00.000Z' });
    expect(by.get('own-draft')?.draft).toEqual({ version_number: 1, created_by: 'u-1', created_at: '2026-12-15T10:00:00.000Z' });
  });

  it('signer_roles from the current version; null when it names none or there is no current version', async () => {
    const out = await new DocumentTemplateLibraryController(repo, undefined, undefined, undefined, entitlements).library(AUTH);
    const by = new Map(out.items.map((i) => [i.id, i]));
    expect(by.get('def')?.signer_roles).toEqual(['Talent', 'Recruiter']);
    expect(by.get('own-active')?.signer_roles).toBeNull();
    expect(by.get('own-draft')?.signer_roles).toBeNull();
  });
});

describe('D-8 create refuses a type that cannot be configured', () => {
  function ctl(configurable: boolean) {
    const repo = { createTemplate: vi.fn(async () => ({ id: 'new', document_type_id: TYPE })) };
    const caps = { isConfigurable: vi.fn(async () => configurable) };
    return { repo, c: new DocumentTemplatesController(repo as never, caps as never) };
  }

  it('422 VALIDATION_ERROR, details.reason document_type_not_configurable; nothing is created', async () => {
    const { repo, c } = ctl(false);
    const err = await c.create(AUTH, { document_type_id: TYPE, name: 'Ours', template_kind: 'GENERATED' } as never, 'r').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AramoError);
    const a = err as AramoError;
    expect([a.code, a.statusCode]).toEqual(['VALIDATION_ERROR', 422]);
    expect(a.context.details).toEqual({ reason: 'document_type_not_configurable' });
    expect(repo.createTemplate).not.toHaveBeenCalled();
  });

  it('a configurable type is created as before', async () => {
    const { repo, c } = ctl(true);
    await c.create(AUTH, { document_type_id: TYPE, name: 'Ours', template_kind: 'GENERATED' } as never, 'r').catch(() => undefined);
    expect(repo.createTemplate).toHaveBeenCalled();
  });
});

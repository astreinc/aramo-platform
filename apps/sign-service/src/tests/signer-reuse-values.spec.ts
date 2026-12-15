import { describe, expect, it, vi } from 'vitest';
import type { DocumentSourceProviderPort, EsignRepository, EsignService, ReuseSourceRead, SavedMarksBinding, SessionContext } from '@aramo/sign';

import { EsignSignerController } from '../app/esign-http.controller.js';
import { SignerReuseValuesService } from '../app/signing/signer-reuse-values.service.js';

// SIGN-REUSE-VALUES-1 (LOCKED 683e3565) — who gets the offer to fill in from the last copy
// (L-2: a signed-in SELF / INBOX session only; same account and tenant are the repository's
// source filter), what the offer carries (the caller's own target fields only) and the "Use"
// route (re-validated under the session; SIGNER_VALUES_REUSED with keys only).

const ctx: SessionContext = { session_id: 's1', tenant_id: 'tenant-env', envelope_id: 'e-now', signer_id: 'sg-now' };
const USER = '11111111-1111-4111-8111-111111111111';
const SOURCE = '22222222-2222-4222-8222-222222222222';
const completed = new Date('2026-11-12T15:00:00.000Z');

const READ: ReuseSourceRead = {
  source_envelope_id: SOURCE,
  source_completed_at: completed,
  template_name: 'Incorporation Checklist',
  source_fields: [
    { field_key: 'addr', field_type: 'TEXT', value: '12 Main St' },
    { field_key: 'sig', field_type: 'SIGNATURE', value: 'data:image/png;base64,AA' },
    { field_key: 'plan', field_type: 'DROPDOWN', value: 'gold' },
  ],
  target_fields: [
    { field_id: 'f-addr', field_key: 'addr', field_type: 'TEXT', value: null },
    { field_id: 'f-sig', field_key: 'sig', field_type: 'SIGNATURE', value: null },
    { field_id: 'f-plan', field_key: 'plan', field_type: 'DROPDOWN', value: null, options: { choices: [{ value: 'silver', label: 'Silver' }] } },
  ],
};

function serviceWith(binding: SavedMarksBinding | null, read: ReuseSourceRead | null = READ) {
  const bindings = { bindingFor: vi.fn(async () => binding) };
  const sources = { sourceFor: vi.fn(async () => read) };
  const esign = { recordSignerValuesReused: vi.fn(async () => undefined) };
  return { svc: new SignerReuseValuesService(bindings as never, sources as never, esign as never), bindings, sources, esign };
}

describe('L-2 — who gets an offer', () => {
  it('a signed-in session (SELF / INBOX): the offer, looked up for that account', async () => {
    const { svc, sources } = serviceWith({ kind: 'signed_in', user_id: USER, tenant_id: 'tenant-own' });
    expect(await svc.offerFor(ctx)).toEqual({
      source_envelope_id: SOURCE,
      source_completed_at: completed.toISOString(),
      template_name: 'Incorporation Checklist',
      // The signature is never offered; the dropdown value is no longer a choice.
      values: [{ field_id: 'f-addr', field_key: 'addr', value: '12 Main St' }],
    });
    expect(sources.sourceFor).toHaveBeenCalledWith(ctx, USER, 'tenant-own');
  });

  it('an emailed link opened while signed in (email_match): null, and no source is read', async () => {
    const { svc, sources } = serviceWith({ kind: 'email_match', user_id: USER, tenant_id: 'tenant-own' });
    expect(await svc.offerFor(ctx)).toBeNull();
    expect(sources.sourceFor).not.toHaveBeenCalled();
  });

  it('a hosted session or a guest (no binding): null', async () => {
    const { svc, sources } = serviceWith(null);
    expect(await svc.offerFor(ctx)).toBeNull();
    expect(sources.sourceFor).not.toHaveBeenCalled();
  });

  it('no source envelope (other account, other tenant, other template, purged): null', async () => {
    const { svc } = serviceWith({ kind: 'signed_in', user_id: USER, tenant_id: 'tenant-own' }, null);
    expect(await svc.offerFor(ctx)).toBeNull();
  });

  it('a source with nothing that matches: null (no banner)', async () => {
    const { svc } = serviceWith({ kind: 'signed_in', user_id: USER, tenant_id: 'tenant-own' }, { ...READ, source_fields: [] });
    expect(await svc.offerFor(ctx)).toBeNull();
  });

  it('a lookup failure never fails the view', async () => {
    const svc = new SignerReuseValuesService({ bindingFor: vi.fn(async () => { throw new Error('db down'); }) } as never, {} as never, {} as never);
    expect(await svc.offerFor(ctx)).toBeNull();
  });
});

describe('L-3 — "Use"', () => {
  it('re-validates under the session, records keys only and returns the values', async () => {
    const { svc, esign } = serviceWith({ kind: 'signed_in', user_id: USER, tenant_id: 'tenant-own' });
    const offer = await svc.use(ctx, SOURCE, 'r', { user_agent: 'ua' });
    expect(offer.values).toEqual([{ field_id: 'f-addr', field_key: 'addr', value: '12 Main St' }]);
    expect(esign.recordSignerValuesReused).toHaveBeenCalledWith(ctx, { source_envelope_id: SOURCE, source_completed_at: completed.toISOString(), field_count: 1, field_keys: ['addr'] }, { user_agent: 'ua' });
    expect(JSON.stringify(esign.recordSignerValuesReused.mock.calls)).not.toContain('12 Main St');
  });

  it('a different source envelope than the one offered: 404 reuse_offer_unavailable, nothing recorded', async () => {
    const { svc, esign } = serviceWith({ kind: 'signed_in', user_id: USER, tenant_id: 'tenant-own' });
    await expect(svc.use(ctx, '33333333-3333-4333-8333-333333333333', 'r')).rejects.toMatchObject({ statusCode: 404, context: { details: { reason: 'reuse_offer_unavailable' } } });
    expect(esign.recordSignerValuesReused).not.toHaveBeenCalled();
  });

  it('an emailed link can never use it (no offer): 404, nothing recorded', async () => {
    const { svc, esign } = serviceWith({ kind: 'email_match', user_id: USER, tenant_id: 'tenant-own' });
    await expect(svc.use(ctx, SOURCE, 'r')).rejects.toMatchObject({ context: { details: { reason: 'reuse_offer_unavailable' } } });
    expect(esign.recordSignerValuesReused).not.toHaveBeenCalled();
  });
});

describe('the signer routes', () => {
  const view = { documents: [], fields: [] };
  const service = {
    resolveSession: vi.fn(async () => ctx),
    getSignerDocumentView: vi.fn(async () => view),
    assertSignerViewGates: vi.fn(async () => undefined),
  } as unknown as EsignService;
  const controller = (reuse?: SignerReuseValuesService) =>
    new EsignSignerController(service, {} as EsignRepository, {} as DocumentSourceProviderPort, undefined, undefined, undefined, undefined, undefined, undefined, undefined, reuse);
  const req = { ip: '10.0.0.1' } as never;

  it('POST document carries reuse_offer (a signed-in session)', async () => {
    const res = await controller(serviceWith({ kind: 'signed_in', user_id: USER, tenant_id: 'tenant-own' }).svc).document({ token: 't' }, 'r');
    expect(res).toMatchObject({ reuse_offer: { source_envelope_id: SOURCE, values: [{ field_id: 'f-addr' }] } });
  });

  it('POST document: reuse_offer null for an emailed link, or when the service is not bound', async () => {
    expect(await controller(serviceWith({ kind: 'email_match', user_id: USER, tenant_id: 'tenant-own' }).svc).document({ token: 't' }, 'r')).toMatchObject({ reuse_offer: null });
    expect(await controller(undefined).document({ token: 't' }, 'r')).toMatchObject({ reuse_offer: null });
  });

  it('POST reuse-values returns the source and the values, after the view gates', async () => {
    const { svc, esign } = serviceWith({ kind: 'signed_in', user_id: USER, tenant_id: 'tenant-own' });
    const res = await controller(svc).reuseValuesUse({ token: 't', source_envelope_id: SOURCE }, req, 'r', 'ua');
    expect(res).toEqual({ source_envelope_id: SOURCE, values: [{ field_id: 'f-addr', field_key: 'addr', value: '12 Main St' }] });
    expect(service.assertSignerViewGates).toHaveBeenCalledWith(ctx);
    expect(esign.recordSignerValuesReused).toHaveBeenCalledWith(ctx, expect.objectContaining({ field_keys: ['addr'] }), { ip_address: '10.0.0.1', user_agent: 'ua' });
  });

  it('POST reuse-values: source_envelope_id is required; unbound service reads as unavailable', async () => {
    await expect(controller(serviceWith(null).svc).reuseValuesUse({ token: 't' } as never, req, 'r')).rejects.toMatchObject({ statusCode: 400 });
    await expect(controller(undefined).reuseValuesUse({ token: 't', source_envelope_id: SOURCE }, req, 'r')).rejects.toMatchObject({ context: { details: { reason: 'reuse_offer_unavailable' } } });
  });
});

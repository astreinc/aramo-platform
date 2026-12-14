import { describe, expect, it, vi } from 'vitest';
import type { EsignRepository, EsignService } from '@aramo/sign';
import { type CreateEnvelopeRequest } from '@aramo/documents-contracts';

import { NativeAramoSignatureProvider } from '../app/native-aramo-signature.provider.js';

// Documents Amendment A3-3 — the reference-document create (CreateEnvelopeRequest carries
// document_ref / document_revision_ref only) is retired: Sign stores every document OWNED and
// pulls no file from the ATS. The create refuses before ANY write (no envelope, document,
// signer or field row). Field placement on created envelopes is covered by the Sign API create
// (uploads) and envelope-field-mapper specs.

function mkRepo() {
  return {
    createEnvelope: vi.fn(async () => ({ id: 'env-1' })),
    addDocument: vi.fn(async (i: { ordinal: number }) => ({ id: `doc-${i.ordinal}` })),
    addSigner: vi.fn(async (i: { signing_order: number }) => ({ id: `sg-${i.signing_order}` })),
    addField: vi.fn(async () => ({ id: 'f' })),
  };
}

const mkService = (): EsignService => ({}) as unknown as EsignService;

function baseReq(fields?: CreateEnvelopeRequest['fields']): CreateEnvelopeRequest {
  return {
    tenant_id: 't1',
    subject: 'Agreement',
    execution_mode: 'SINGLE_SIGNATURE',
    created_by: 'actor-1',
    documents: [{ document_ref: 'd', document_revision_ref: 'r', title: 'a.pdf', source_sha256: 'x', ordinal: 1 }],
    signers: [{ email: 'a@b.com', name: 'A', signing_order: 1 }],
    fields,
  };
}

describe('NativeAramoSignatureProvider.createEnvelope — A3-3 reference documents retired', () => {
  it('refuses a referenced document with reference_not_allowed and writes nothing', async () => {
    const repo = mkRepo();
    const provider = new NativeAramoSignatureProvider(repo as unknown as EsignRepository, mkService(), {} as never, undefined);
    await expect(
      provider.createEnvelope(baseReq([{ document_ordinal: 1, signer_signing_order: 1, field_type: 'SIGNATURE', page_number: 0, x: 72, y: 120, required: true }])),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400, context: { details: { reason: 'reference_not_allowed' } } });
    expect(repo.createEnvelope).not.toHaveBeenCalled();
    expect(repo.addDocument).not.toHaveBeenCalled();
    expect(repo.addSigner).not.toHaveBeenCalled();
    expect(repo.addField).not.toHaveBeenCalled();
  });
});

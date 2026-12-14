import { describe, expect, it } from 'vitest';
import { type DocumentStoragePort } from '@aramo/sign';

import { EnvelopeDocumentNotOwnedError, EnvelopeDocumentSourceResolver } from '../app/envelope-document-source.resolver.js';

// PX-V1 F1 (D-1) / Documents Amendment A3-3 — the source resolver reads OWNED sources from
// Sign's own bucket only. Sign pulls no file from the ATS: a CORE_REF row (missed by the A3-6
// copy job) is refused with a clear error and nothing else is read.

const OWNED_BYTES = new Uint8Array([9, 8, 7]);

function build() {
  let storageCalls = 0;
  let lastStorageKey: string | undefined;
  const storage: DocumentStoragePort = {
    putOwnedSource: async () => ({ source_object_key: 'k', byte_size: 0, source_sha256: 'x' }),
    getOwnedSource: async (key: string) => {
      storageCalls += 1;
      lastStorageKey = key;
      return OWNED_BYTES;
    },
  };
  const resolver = new EnvelopeDocumentSourceResolver(storage);
  return { resolver, counts: () => ({ storageCalls, lastStorageKey }) };
}

const KEY = 'tenants/00000000-0000-4000-8000-000000000001/envelopes/00000000-0000-4000-8000-000000000002/source/00000000-0000-4000-8000-000000000003';

describe('EnvelopeDocumentSourceResolver (A3-3: Sign owns every envelope file)', () => {
  it('OWNED reads from Sign storage', async () => {
    const { resolver, counts } = build();
    const bytes = await resolver.getSourcePdf({ tenant_id: 't1', source_mode: 'OWNED', source_object_key: KEY, document_ref: null, document_revision_ref: null });
    expect(bytes).toEqual(OWNED_BYTES);
    expect(counts()).toEqual({ storageCalls: 1, lastStorageKey: KEY });
  });

  it('a CORE_REF row fails closed with a clear error and reads nothing', async () => {
    const { resolver, counts } = build();
    const read = resolver.getSourcePdf({ tenant_id: 't1', source_mode: 'CORE_REF', document_ref: 'doc-1', document_revision_ref: 'rev-1', source_object_key: null });
    await expect(read).rejects.toBeInstanceOf(EnvelopeDocumentNotOwnedError);
    await expect(read).rejects.toThrow(/only OWNED sources/);
    expect(counts()).toEqual({ storageCalls: 0, lastStorageKey: undefined });
  });

  it('OWNED without an object key fails closed', async () => {
    const { resolver, counts } = build();
    await expect(resolver.getSourcePdf({ tenant_id: 't1', source_mode: 'OWNED', source_object_key: null })).rejects.toThrow(/source_object_key/);
    expect(counts()).toEqual({ storageCalls: 0, lastStorageKey: undefined });
  });
});

import type { AuthContextType } from '@aramo/auth';
import { PDFDocument, PDFName, PDFString } from 'pdf-lib';
import { describe, expect, it, vi } from 'vitest';

import { SignApiService } from '../app/integrations/sign-api.service.js';
import { SenderEnvelopeService } from '../app/sender/sender-envelope.service.js';

import { orgDirectoryFrom } from './helpers/org-directory-from.js';

// PDF-ATTACH-1 Amendment A1 (…-Fillable-Government-Forms-v1_0-LOCKED) T-A12 — an official
// fillable form (usage rights, attached files, document JavaScript: the IRS shape) is accepted
// at Sign send and the Sign API, and what was removed is recorded on DOCUMENT_ATTACHED (§5).
// Synthetic fixture; no third-party file is committed.

const AUTH = { sub: 'u1', tenant_id: 't1', scopes: [], consumer_type: 'sign' } as unknown as AuthContextType;
const N = PDFName.of;
const b64 = (b: Uint8Array): string => Buffer.from(b).toString('base64');

async function officialForm(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  doc.getForm().createTextField('f1_01').addToPage(page, { x: 50, y: 680, width: 220, height: 20 });
  const stream = doc.context.register(doc.context.flateStream('instructions', { Type: 'EmbeddedFile' }));
  const spec = doc.context.register(doc.context.obj({ Type: 'Filespec', F: PDFString.of('i.pdf'), EF: { F: stream } }));
  const js = doc.context.register(doc.context.obj({ S: 'JavaScript', JS: PDFString.of('app.alert(1)') }));
  doc.catalog.set(N('Names'), doc.context.obj({ EmbeddedFiles: { Names: [PDFString.of('i.pdf'), spec] }, JavaScript: { Names: [PDFString.of('init'), js] } }));
  const ur = doc.context.register(doc.context.obj({ Type: 'Sig', Filter: 'Adobe.PPKLite', ByteRange: [0, 10, 20, 30] }));
  doc.catalog.set(N('Perms'), doc.context.obj({ UR3: ur }));
  return doc.save({ useObjectStreams: false });
}

describe('A1 T-A12 — Sign send', () => {
  it('accepts the official fillable form without any option and records what was removed', async () => {
    const stored: Uint8Array[] = [];
    const storage = {
      putOwnedSource: vi.fn(async (a: { bytes: Uint8Array }) => {
        stored.push(a.bytes);
        return { source_object_key: 'k', byte_size: a.bytes.byteLength, source_sha256: 'a'.repeat(64) };
      }),
    };
    const repo = { addDraftDocument: vi.fn(async () => ({ id: 'd1', title: 'T', ordinal: 0, byte_size: 10, revision: 3, field_ids: [] })) };
    const ctx = { assertCanAuthor: vi.fn(async () => undefined), tenantKind: vi.fn(async () => 'BUSINESS') };
    const gate = { reserveUpload: vi.fn(async () => undefined), release: vi.fn(async () => undefined) };
    const svc = new SenderEnvelopeService(repo as never, {} as never, ctx as never, orgDirectoryFrom(undefined, { findUserById: vi.fn(async () => null) }) as never, storage as never, {} as never, gate as never);
    vi.spyOn(svc, 'assertMayChange').mockResolvedValue(undefined as never);
    await svc.upload(AUTH, 'e1', { filename: 'fw4.pdf', content_base64: b64(await officialForm()) }, 'r');
    const input = repo.addDraftDocument.mock.calls[0]?.[0] as unknown as { stripped?: string[]; attachments_removed?: number };
    expect(input.stripped).toEqual(expect.arrayContaining(['/AcroForm', '/JavaScript']));
    const text = Buffer.from(stored[0] ?? []).toString('latin1');
    expect(text).not.toMatch(/\/JavaScript[\s/<>[\]()]/);
    expect(text).not.toMatch(/\/EmbeddedFile[\s/<>[\]()]/);
  });
});

describe('A1 T-A12 — Sign API', () => {
  const auth = { sub: 'u1', consumer_type: 'sign', actor_kind: 'user', tenant_id: 't1', scopes: ['sign:envelope:create'], iat: 0, exp: 0 } as unknown as AuthContextType;
  const integ = { application_key: 'acme-hr', application_kind: 'THIRD_PARTY', installation_id: 'i1', mode: 'USER', external_actor: null, external_role: null, grant_kind: 'STANDARD', bound_envelope_id: null } as never;
  const storage = { putOwnedSource: vi.fn(async (a: { bytes: Uint8Array }) => ({ source_object_key: 'k', byte_size: a.bytes.byteLength, source_sha256: 'b'.repeat(64) })) };
  const gate = { reserveUpload: vi.fn(async () => undefined), release: vi.fn(async () => undefined) };

  it('create: the official fillable form is accepted', async () => {
    const repo = { createEnvelope: vi.fn(async () => ({ id: 'e9' })), addDocument: vi.fn(async () => ({ id: 'd9' })), addSigner: vi.fn(async () => ({ id: 's9' })), addField: vi.fn(async () => undefined) };
    const provider = { getEnvelope: vi.fn(async () => ({ envelope_id: 'e9', status: 'DRAFT', signers: [] })), sendEnvelope: vi.fn() };
    const svc = new SignApiService(repo as never, provider as never, {} as never, gate as never, storage as never);
    const body = { subject: 'W-4', documents: [{ content_base64: b64(await officialForm()) }], signers: [{ name: 'A', email: 'a@x.test' }] };
    await expect(svc.create(auth, integ, body as never, 'r')).resolves.toMatchObject({ envelope_id: 'e9' });
  });

  it('add a document: accepted, and the event input carries what was removed', async () => {
    const svc = new SignApiService({} as never, {} as never, {} as never, gate as never, storage as never);
    const addDraftDocument = vi.fn(async () => ({ id: 'd2' }));
    vi.spyOn(svc as never, 'changeable').mockResolvedValue({ status: 'DRAFT' } as never);
    vi.spyOn(svc as never, 'draftsRepo').mockReturnValue({ addDraftDocument } as never);
    await svc.addDocument(auth, integ, 'e1', { content_base64: b64(await officialForm()) }, 'r');
    const input = addDraftDocument.mock.calls[0]?.[0] as unknown as { stripped?: string[] };
    expect(input.stripped).toEqual(expect.arrayContaining(['/AcroForm', '/JavaScript']));
  });
});

import type { AuthContextType } from '@aramo/auth';
import { PDFDocument, PDFName, PDFString } from 'pdf-lib';
import { describe, expect, it, vi } from 'vitest';

import { SignApiService } from '../app/integrations/sign-api.service.js';
import { SenderEnvelopeService } from '../app/sender/sender-envelope.service.js';

import { orgDirectoryFrom } from './helpers/org-directory-from.js';

// PDF-ATTACH-1 Amendment A2 (…-Navigation-Open-Action-v1_0-LOCKED) ATT-14 / ATT-15 — a PDF that
// only opens at a page is accepted at Sign send and the Sign API, and "/OpenAction" is recorded
// on DOCUMENT_ATTACHED; any other open action keeps the refusal. Synthetic fixtures only.

const AUTH = { sub: 'u1', tenant_id: 't1', scopes: [], consumer_type: 'sign' } as unknown as AuthContextType;
const N = PDFName.of;
const b64 = (b: Uint8Array): string => Buffer.from(b).toString('base64');

async function opensAtPage(action: 'goto' | 'launch'): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  page.drawText('Employee withholding allowance certificate', { x: 72, y: 700, size: 12 });
  doc.catalog.set(N('OpenAction'), action === 'goto' ? doc.context.obj({ S: 'GoTo', D: [page.ref, 'Fit'] }) : doc.context.obj({ S: 'Launch', F: PDFString.of('calc.exe') }));
  return doc.save({ useObjectStreams: false });
}

function senderService(): { svc: SenderEnvelopeService; repo: { addDraftDocument: ReturnType<typeof vi.fn> }; stored: Uint8Array[] } {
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
  return { svc, repo, stored };
}

describe('A2 ATT-14 — Sign send', () => {
  it('a navigation-only open action is removed, the upload accepted and /OpenAction recorded (ATT-15)', async () => {
    const { svc, repo, stored } = senderService();
    await svc.upload(AUTH, 'e1', { filename: 'de4.pdf', content_base64: b64(await opensAtPage('goto')) }, 'r');
    const input = repo.addDraftDocument.mock.calls[0]?.[0] as unknown as { stripped?: string[] };
    expect(input.stripped).toEqual(['/OpenAction']);
    expect(Buffer.from(stored[0] ?? []).toString('latin1')).not.toContain('/OpenAction');
  });

  it('a Launch open action is still refused', async () => {
    const { svc, repo } = senderService();
    await expect(svc.upload(AUTH, 'e1', { filename: 'x.pdf', content_base64: b64(await opensAtPage('launch')) }, 'r')).rejects.toBeTruthy();
    expect(repo.addDraftDocument).not.toHaveBeenCalled();
  });
});

describe('A2 ATT-14 — Sign API', () => {
  const auth = { sub: 'u1', consumer_type: 'sign', actor_kind: 'user', tenant_id: 't1', scopes: ['sign:envelope:create'], iat: 0, exp: 0 } as unknown as AuthContextType;
  const integ = { application_key: 'acme-hr', application_kind: 'THIRD_PARTY', installation_id: 'i1', mode: 'USER', external_actor: null, external_role: null, grant_kind: 'STANDARD', bound_envelope_id: null } as never;
  const storage = { putOwnedSource: vi.fn(async (a: { bytes: Uint8Array }) => ({ source_object_key: 'k', byte_size: a.bytes.byteLength, source_sha256: 'b'.repeat(64) })) };
  const gate = { reserveUpload: vi.fn(async () => undefined), release: vi.fn(async () => undefined) };

  it('create: a PDF that only opens at a page is accepted', async () => {
    const repo = { createEnvelope: vi.fn(async () => ({ id: 'e9' })), addDocument: vi.fn(async () => ({ id: 'd9' })), addSigner: vi.fn(async () => ({ id: 's9' })), addField: vi.fn(async () => undefined) };
    const provider = { getEnvelope: vi.fn(async () => ({ envelope_id: 'e9', status: 'DRAFT', signers: [] })), sendEnvelope: vi.fn() };
    const svc = new SignApiService(repo as never, provider as never, {} as never, gate as never, storage as never);
    const body = { subject: 'DE 4', documents: [{ content_base64: b64(await opensAtPage('goto')) }], signers: [{ name: 'A', email: 'a@x.test' }] };
    await expect(svc.create(auth, integ, body as never, 'r')).resolves.toMatchObject({ envelope_id: 'e9' });
  });

  it('add a document: accepted, and the event input records /OpenAction', async () => {
    const svc = new SignApiService({} as never, {} as never, {} as never, gate as never, storage as never);
    const addDraftDocument = vi.fn(async () => ({ id: 'd2' }));
    vi.spyOn(svc as never, 'changeable').mockResolvedValue({ status: 'DRAFT' } as never);
    vi.spyOn(svc as never, 'draftsRepo').mockReturnValue({ addDraftDocument } as never);
    await svc.addDocument(auth, integ, 'e1', { content_base64: b64(await opensAtPage('goto')) }, 'r');
    const input = addDraftDocument.mock.calls[0]?.[0] as unknown as { stripped?: string[] };
    expect(input.stripped).toEqual(['/OpenAction']);
  });
});

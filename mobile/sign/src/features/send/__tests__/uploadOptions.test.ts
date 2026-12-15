// Org Phase 3 Amendment A2-5 (D-3 (a)) — text tags and fillable-PDF import are template authoring
// only: the Send flow's upload sends the file and nothing else (the server refuses either option
// flag, 400 upload_option_templates_only). A draft saved by an earlier version with the old flags
// on a pending upload still uploads without them. PDF-ATTACH-1 notices below.
import { createDraftStore } from '../../../state/draftStore';
import { createEncryptedStore } from '../../../state/encryptedStore';
import { memoryFiles, memoryKv, nodeAesGcm, type RecordedRequest } from '../../../testing/fakes';
import { createDocumentBytesStore } from '../documentBytes';
import { createSenderApi } from '../senderApi';
import { SendFlowController, removedAttachmentsNotice } from '../sendFlowController';
import { fakeSenderServer } from './fakeSenderServer';

const PDF = new Uint8Array(
  Buffer.from(
    '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n' +
      '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> endobj\ntrailer << /Root 1 0 R >>\nstartxref\n0\n%%EOF\n',
    'latin1',
  ),
);

function setup(serverOpts: Parameters<typeof fakeSenderServer>[0] = {}) {
  const store = createEncryptedStore({ kv: memoryKv(), cipher: nodeAesGcm, files: memoryFiles() });
  const server = fakeSenderServer(serverOpts);
  let online = true;
  let n = 0;
  const c = new SendFlowController({
    drafts: createDraftStore(store),
    bytes: createDocumentBytesStore(store),
    api: createSenderApi(server.workspace),
    fetchSource: async () => PDF,
    isOnline: () => online,
    newId: () => `id-${String(++n).padStart(8, '0')}`,
    sleep: async () => undefined,
    now: () => new Date('2026-11-23T10:00:00.000Z'),
  });
  return { c, server, setOnline: (v: boolean) => (online = v) };
}

const writes = (calls: readonly RecordedRequest[]) => calls.filter((r) => r.method !== 'GET');
describe('A2-5 — an upload sends the file only', () => {
  it('no option flag is ever sent', async () => {
    const t = setup();
    await t.c.open();
    // Offline, so both wait for upload (online, a PDF is uploaded as it is added; UAT DOC-06).
    t.setOnline(false);
    await t.c.addDocument({ title: 'Plain', filename: 'Plain.pdf', bytes: PDF });
    await t.c.addDocument({ title: 'Tagged', filename: 'Tagged.pdf', bytes: PDF });
    t.setOnline(true);
    expect(t.c.snapshot.draft!.payload.documents.map((d) => d.pendingUpload && Object.keys(d.pendingUpload))).toEqual([['idempotencyKey'], ['idempotencyKey']]);
    t.c.setStep('recipients');
    t.c.addRecipient({ name: 'Dana Lee', email: 'dana@example.com' });
    expect(await t.c.sync()).toBe(true);
    const uploads = writes(t.server.calls).filter((r) => r.url.endsWith('/documents'));
    expect(uploads).toHaveLength(2);
    for (const u of uploads) expect(Object.keys(u.body ?? {}).sort()).toEqual(['content_base64', 'filename', 'title']);
  });

  it('a pending upload saved by an earlier version with the old flags uploads without them', async () => {
    const t = setup();
    await t.c.open();
    t.setOnline(false);
    await t.c.addDocument({ title: 'Lease', filename: 'Lease.pdf', bytes: PDF });
    const d = t.c.snapshot.draft!;
    const legacy = {
      ...d,
      payload: {
        ...d.payload,
        uploadOptions: { importFields: true, applyTextTags: true },
        documents: d.payload.documents.map((x) => ({ ...x, pendingUpload: { ...x.pendingUpload!, importFields: true, applyTextTags: true } })),
      },
    } as typeof d;
    (t.c as unknown as { set: (s: { draft: typeof d }) => void }).set({ draft: legacy });
    t.setOnline(true);
    t.c.setStep('recipients');
    t.c.addRecipient({ name: 'Dana Lee', email: 'dana@example.com' });
    expect(await t.c.sync()).toBe(true);
    const uploads = writes(t.server.calls).filter((r) => r.url.endsWith('/documents'));
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.body).not.toHaveProperty('import_fields');
    expect(uploads[0]!.body).not.toHaveProperty('apply_text_tags');
  });
});

// PDF-ATTACH-1 ATT-8 — the server removed a PDF's attached files: the app says so in the shared words.
describe('attached files removed (PDF-ATTACH-1)', () => {
  it('a PDF added online whose attached files were removed shows the shared notice', async () => {
    const t = setup({ attachmentsRemoved: 1 });
    await t.c.open();
    await t.c.addDocument({ title: 'Incorporation', filename: 'Incorporation.pdf', bytes: PDF });
    t.c.setStep('recipients');
    t.c.addRecipient({ name: 'Dana Lee', email: 'dana@example.com' });
    expect(await t.c.sync()).toBe(true);
    expect(writes(t.server.calls).some((r) => r.url.endsWith('/documents'))).toBe(true);
    expect(t.c.snapshot.notice).toBe('Incorporation: We removed 1 attached file from this PDF. Attached files can’t be signed, so they aren’t sent.');
  });

  it('nothing removed, nothing said', async () => {
    const t = setup();
    await t.c.open();
    await t.c.addDocument({ title: 'Plain', filename: 'Plain.pdf', bytes: PDF });
    t.c.setStep('recipients');
    t.c.addRecipient({ name: 'Dana Lee', email: 'dana@example.com' });
    expect(await t.c.sync()).toBe(true);
    expect(t.c.snapshot.notice).toBeNull();
  });

  it('the notice lists each document, in the shared words', () => {
    expect(removedAttachmentsNotice([])).toBeNull();
    expect(removedAttachmentsNotice(undefined)).toBeNull();
    expect(removedAttachmentsNotice([{ title: 'A', count: 2 }, { title: 'B', count: 0 }])).toBe('A: We removed 2 attached files from this PDF. Attached files can’t be signed, so they aren’t sent.');
  });
});

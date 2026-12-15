import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type { AuthContextType } from '@aramo/auth';
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it, vi } from 'vitest';

import { SenderEnvelopeService, UPLOAD_OPTION_TEMPLATES_ONLY_MESSAGE } from '../app/sender/sender-envelope.service.js';

import { orgDirectoryFrom } from './helpers/org-directory-from.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Amendment-A2-Close-Out-v1_0-LOCKED A2-5 (D-3 (a)) — text tags
// and fillable-PDF field import are template authoring only (PO 2026-11-25). A Sign send upload
// carrying import_fields or apply_text_tags, with ANY value, is refused 400
// details.reason upload_option_templates_only before anything is read or stored; the import code is
// deleted.

const AUTH = { sub: 'u1', tenant_id: 't1', scopes: [], consumer_type: 'sign' } as unknown as AuthContextType;
const b64 = (b: Uint8Array): string => Buffer.from(b).toString('base64');

async function fillablePdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  doc.getForm().createTextField('Full name').addToPage(page, { x: 50, y: 680, width: 220, height: 20 });
  page.drawText('{{signature:1}}', { x: 50, y: 600, size: 12 });
  return doc.save({ useObjectStreams: false });
}

function harness() {
  const stored: Uint8Array[] = [];
  const storageGate = { reserveUpload: vi.fn(async () => undefined), release: vi.fn(async () => undefined) };
  const storage = {
    putOwnedSource: vi.fn(async (a: { bytes: Uint8Array }) => {
      stored.push(a.bytes);
      return { source_object_key: 'k', byte_size: a.bytes.byteLength, source_sha256: 'a'.repeat(64) };
    }),
  };
  const repo = {
    addDraftDocument: vi.fn(async () => ({ id: 'd1', title: 'T', ordinal: 0, byte_size: 10, revision: 3 })),
    getEnvelopeDetail: vi.fn(async () => ({ id: 'e1', status: 'DRAFT', documents: [], signers: [] })),
  };
  const ctx = { assertCanAuthor: vi.fn(async () => undefined), tenantKind: vi.fn(async () => 'BUSINESS') };
  const svc = new SenderEnvelopeService(repo as never, {} as never, ctx as never, orgDirectoryFrom(undefined, { findUserById: vi.fn(async () => null) }) as never, storage as never, {} as never, storageGate as never);
  vi.spyOn(svc, 'assertMayChange').mockResolvedValue(undefined as never);
  return { svc, repo, storage, storageGate, stored };
}

describe('A2-5 — a Sign send upload refuses the template-only options', () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['import_fields: true', { import_fields: true }],
    ['import_fields: false', { import_fields: false }],
    ['import_fields: null', { import_fields: null }],
    ['apply_text_tags: true', { apply_text_tags: true }],
    ['apply_text_tags: false', { apply_text_tags: false }],
    ['apply_text_tags: "yes"', { apply_text_tags: 'yes' }],
    ['both flags', { import_fields: true, apply_text_tags: true }],
  ];

  it.each(cases)('%s → 400 upload_option_templates_only, nothing stored', async (_label, flags) => {
    const h = harness();
    const body = { filename: 'a.pdf', content_base64: b64(await fillablePdf()), ...flags };
    await expect(h.svc.upload(AUTH, 'e1', body, 'r')).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      statusCode: 400,
      message: UPLOAD_OPTION_TEMPLATES_ONLY_MESSAGE,
      context: { details: { reason: 'upload_option_templates_only' } },
    });
    expect(h.storageGate.reserveUpload).not.toHaveBeenCalled();
    expect(h.storage.putOwnedSource).not.toHaveBeenCalled();
    expect(h.repo.addDraftDocument).not.toHaveBeenCalled();
  });

  it('the refusal names the flag and comes before the content check (a body with only the flag)', async () => {
    const h = harness();
    await expect(h.svc.upload(AUTH, 'e1', { apply_text_tags: true }, 'r')).rejects.toMatchObject({
      context: { details: { reason: 'upload_option_templates_only', field: 'apply_text_tags' } },
    });
  });

  it('the message is the ruled copy', () => {
    expect(UPLOAD_OPTION_TEMPLATES_ONLY_MESSAGE).toBe('Text tags and fillable-PDF fields are for document templates. Upload the PDF without them, or build a template.');
  });

  it('without the flags a fillable PDF uploads as before: no field is imported, no field_import member', async () => {
    const h = harness();
    const out = (await h.svc.upload(AUTH, 'e1', { filename: 'a.pdf', content_base64: b64(await fillablePdf()) }, 'r')) as Record<string, unknown>;
    expect(out['id']).toBe('d1');
    expect(out).not.toHaveProperty('field_import');
    expect(h.repo.addDraftDocument.mock.calls[0]?.[0]).not.toHaveProperty('fields');
    expect(h.stored).toHaveLength(1);
  });

  it('the Sign-send import code is deleted', () => {
    expect(existsSync(resolve(__dirname, '../app/sender/upload-field-import.ts'))).toBe(false);
    const svc = readFileSync(resolve(__dirname, '../app/sender/sender-envelope.service.ts'), 'utf8');
    expect(svc).not.toMatch(/importUploadFields|bindImportedFields|field_import/);
  });
});

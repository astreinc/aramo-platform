// Runs under vitest and mobile Jest (globals only).
import {
  CLOUD_PICKER_COPY,
  GOOGLE_PICKER_APP_RETURN_URL,
  MAX_PDF_BYTES,
  MAX_WORD_BYTES,
  googlePickerCodeOf,
  googlePickerMimeTypes,
  googlePickerResultOf,
  googlePickerResultUrl,
  pickedFilesOf,
  splitPickedFiles,
} from '../index';

// SIGN-FREE-PARITY-1 A4 (LOCKED 1029237b) — the Google picker rules shared by sign-service,
// sign-web and the app.

const pdf = (id: string, size: number | null = 1000) => ({ id, name: `${id}.pdf`, size, mime_type: 'application/pdf' });

describe('A4 — Google picker rules', () => {
  it('offers PDF, and Word only when the upload converts Word', () => {
    expect(googlePickerMimeTypes(false)).toEqual(['application/pdf']);
    expect(googlePickerMimeTypes(true)).toEqual([
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/msword',
    ]);
  });

  it("reads Google's picked docs (id, name, sizeBytes, mimeType) and drops junk", () => {
    expect(pickedFilesOf([{ id: 'a', name: 'A.pdf', sizeBytes: 12, mimeType: 'application/pdf' }, { name: 'no id' }, null, { id: 'b', sizeBytes: '34' }])).toEqual([
      { id: 'a', name: 'A.pdf', size: 12, mime_type: 'application/pdf' },
      { id: 'b', name: 'Document', size: 34, mime_type: null },
    ]);
    expect(pickedFilesOf('x')).toEqual([]);
  });

  it('G-D4: a file over its limit becomes a failure row with the picker reason; the rest import, up to 10', () => {
    const over = { id: 'big', name: 'Big.pdf', size: MAX_PDF_BYTES + 1, mime_type: 'application/pdf' };
    const word = { id: 'w', name: 'Offer.docx', size: MAX_WORD_BYTES + 1, mime_type: null };
    const many = Array.from({ length: 11 }, (_, n) => pdf(`f${n}`));
    const r = splitPickedFiles([over, word, ...many]);
    expect(r.picks.map((p) => p.id)).toEqual(many.slice(0, 10).map((f) => f.id));
    expect(r.refused).toEqual([
      { name: 'Big.pdf', reason: CLOUD_PICKER_COPY.over_pdf_limit },
      { name: 'Offer.docx', reason: CLOUD_PICKER_COPY.over_word_limit },
      { name: 'f10.pdf', reason: CLOUD_PICKER_COPY.cap },
    ]);
  });

  it('the hosted page hands back files, a cancel or a failure; never anything else', () => {
    const files = [pdf('a'), { id: 'b', name: 'Q&A "x".pdf', size: null, mime_type: null }];
    const url = googlePickerResultUrl({ status: 'picked', files });
    expect(url.startsWith(`${GOOGLE_PICKER_APP_RETURN_URL}?status=picked&files=`)).toBe(true);
    expect(googlePickerResultOf(url)).toEqual({ status: 'picked', files });
    expect(googlePickerResultOf(googlePickerResultUrl({ status: 'cancelled' }))).toEqual({ status: 'cancelled' });
    expect(googlePickerResultOf(googlePickerResultUrl({ status: 'failed', reason: 'cloud_picker_link_expired' }))).toEqual({ status: 'failed', reason: 'cloud_picker_link_expired' });
    expect(googlePickerResultOf('https://evil.example/?status=picked&files=[]')).toEqual({ status: 'failed', reason: null });
    expect(googlePickerResultOf(`${GOOGLE_PICKER_APP_RETURN_URL}?status=picked&files=%7Bbad`)).toEqual({ status: 'failed', reason: null });
  });

  it('reads the one-time code from the address fragment only, and only in its expected shape', () => {
    const code = 'A'.repeat(43);
    expect(googlePickerCodeOf(`#code=${code}`)).toBe(code);
    expect(googlePickerCodeOf(`code=${code}`)).toBe(code);
    expect(googlePickerCodeOf('#code=short')).toBeNull();
    expect(googlePickerCodeOf('#code=bad%20chars___________________')).toBeNull();
    expect(googlePickerCodeOf('')).toBeNull();
  });
});

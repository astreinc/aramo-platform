import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from './App.js';

// TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 7b, ruling L-5 — a later signer sees the values of
// recipients who have SIGNED (completed_by_others) read-only on the page; they are never this
// signer's fields, so the field list, progress and Next are unchanged.

// pdfjs cannot load under jsdom: the page mock draws the signer's fields and the completed ones.
vi.mock('./pdf-view.js', () => ({
  PdfDocument: ({
    fields,
    completed,
    display,
  }: {
    fields: { field_id: string }[];
    completed?: { field_id: string }[];
    display: (f: unknown) => { value: string } | null;
  }) => (
    <div data-testid="sg-pages">
      {fields.map((f) => (
        <span key={f.field_id} data-testid={`onpage-${f.field_id}`} />
      ))}
      {(completed ?? []).map((f) => (
        <span key={f.field_id} data-testid={`completed-${f.field_id}`}>
          {display(f)?.value ?? ''}
        </span>
      ))}
    </div>
  ),
}));

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const base = { document_id: 'doc-1', page_number: 0, x: 1, y: 1, width: 100, height: 20 };
const mine = { ...base, field_id: 'f-sig', field_type: 'SIGNATURE', required: true, label: null, condition: null };
const others = [
  { ...base, field_id: 'o-date', field_type: 'DATE', value: '2026-12-01', label: 'Start date', font_size: null, options: null },
  { ...base, field_id: 'o-box', field_type: 'CHECKBOX', value: 'true', label: 'Agree', font_size: null, options: null },
];

beforeEach(() => {
  window.history.pushState({}, '', '/s/tok-123');
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:doc', revokeObjectURL: () => undefined }));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const path = url.replace('/v1/sign/signing/', '');
      if (path === 'exchange') return json({ session_id: 's1', envelope_id: 'env-1', signer_id: 'sig-1' });
      if (path === 'disclosure-text') return json({ disclosure_version: 'v1', text: 'Consent text.', text_sha256: 'h'.repeat(64) });
      if (path === 'disclosure') return json({ accepted: true });
      if (path === 'document')
        return json({ documents: [{ document_id: 'doc-1', title: 'Offer', ordinal: 1 }], fields: [mine], completed_by_others: others, date_format: 'MM/DD/YYYY' });
      if (path === 'source') return json({ source_base64: btoa('%PDF-1.4'), content_type: 'application/pdf' });
      if (path === 'qes/status') return json({ qes: null });
      return json({}, 404);
    }) as unknown as typeof fetch,
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('completed_by_others on the signer page', () => {
  it('draws the other recipients’ values on the page, never in this signer’s fields or progress', async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review document' }));
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Agree & continue' }));
    await screen.findByTestId('sg-workspace');
    // The date prints as the executed PDF prints it (the envelope's format); the box as its mark.
    expect(screen.getByTestId('completed-o-date')).toHaveTextContent('12/01/2026');
    expect(screen.getByTestId('completed-o-box')).toHaveTextContent('✓');
    expect(screen.getByTestId('onpage-f-sig')).toBeInTheDocument();
    expect(screen.queryByTestId('onpage-o-date')).toBeNull();
    const panel = screen.getByRole('complementary', { name: 'Your fields' });
    expect(panel.querySelector('[aria-live="polite"]')?.textContent).toBe('0 of 1 required fields filled');
    expect(panel).not.toHaveTextContent('Start date');
  });
});

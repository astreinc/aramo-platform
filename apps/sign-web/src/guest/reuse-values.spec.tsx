import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REUSE_OFFER_COPY } from '@aramo/sign-client';

import { App } from './App.js';

// SIGN-REUSE-VALUES-1 (LOCKED 683e3565) — the web signing page and the server's reuse_offer: the
// banner "Fill in from your last … (date)? Use / Start blank". Use records the choice (POST
// reuse-values) and fills each value through the per-field fill; the values stay editable and are
// marked until changed. Start blank only dismisses. No offer (an emailed link, …): no banner.

vi.mock('./pdf-view.js', () => ({
  PdfDocument: ({ fields, onField, label }: { fields: { field_id: string }[]; onField: (f: unknown) => void; label: (f: unknown) => string }) => (
    <div data-testid="sg-pages">
      {fields.map((f) => (
        <button key={f.field_id} type="button" data-testid={`onpage-${f.field_id}`} onClick={() => onField(f)}>
          {label(f)}
        </button>
      ))}
    </div>
  ),
}));

const base = { document_id: 'doc-1', page_number: 0, x: 1, y: 1, width: 100, height: 20, condition: null, label: null };
type Field = Record<string, unknown> & { field_id: string };
const SOURCE = '22222222-2222-4222-8222-222222222222';
const OFFER = {
  source_envelope_id: SOURCE,
  source_completed_at: '2026-11-12T15:00:00.000Z',
  template_name: 'Incorporation Checklist',
  values: [
    { field_id: 'f-addr', field_key: 'addr', value: '12 Main St' },
    { field_id: 'f-co', field_key: 'co', value: 'Northwind' },
  ],
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function transport(fields: Field[], reuse_offer: unknown, reuseStatus = 200) {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const path = url.replace('/v1/sign/signing/', '');
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ path, body });
    if (path === 'exchange') return json({ session_id: 's1', envelope_id: 'env-1', signer_id: 'sig-1' });
    if (path === 'disclosure-text') return json({ disclosure_version: 'v1', text: 'Consent text.', text_sha256: 'h'.repeat(64) });
    if (path === 'disclosure') return json({ accepted: true });
    if (path === 'document') return json({ documents: [{ document_id: 'doc-1', title: 'Incorporation Checklist', ordinal: 1 }], fields, date_format: 'MM/DD/YYYY', profile_prefill: null, reuse_offer });
    if (path === 'source') return json({ source_base64: btoa('%PDF-1.4'), content_type: 'application/pdf' });
    if (path === 'reuse-values') {
      return reuseStatus === 200
        ? json({ source_envelope_id: SOURCE, values: OFFER.values })
        : json({ error: { code: 'NOT_FOUND', message: 'x', details: { reason: 'reuse_offer_unavailable' } } }, reuseStatus);
    }
    if (path.startsWith('fields/')) return json({ filled: true });
    if (path === 'qes/status') return json({ qes: null });
    return json({}, 404);
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
  return calls;
}

const fills = (calls: { path: string; body: Record<string, unknown> }[]) =>
  calls.filter((c) => c.path.startsWith('fields/')).map((c) => ({ id: decodeURIComponent(c.path.split('/')[1] ?? ''), value: c.body['value'] }));

beforeEach(() => {
  window.history.pushState({}, '', '/s/tok-123');
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:doc', revokeObjectURL: () => undefined }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function toWorkspace() {
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Review document' }));
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'Agree & continue' }));
  await screen.findByTestId('sg-workspace');
}

const addr: Field = { ...base, field_id: 'f-addr', field_type: 'TEXT', field_key: 'addr', required: true };
const co: Field = { ...base, field_id: 'f-co', field_type: 'COMPANY', field_key: 'co', required: false };

describe('fill in from your last copy (web)', () => {
  it('shows the banner with the form name and date; nothing is sent before the signer chooses', async () => {
    const calls = transport([addr, co], OFFER);
    await toWorkspace();
    expect(screen.getByTestId('sg-reuse-offer')).toHaveTextContent('Fill in from your last Incorporation Checklist (12 Nov 2026)?');
    expect(screen.getByTestId('sg-reuse-use')).toHaveTextContent(REUSE_OFFER_COPY.use);
    expect(screen.getByTestId('sg-reuse-blank')).toHaveTextContent(REUSE_OFFER_COPY.start_blank);
    expect(fills(calls)).toEqual([]);
    expect(calls.some((c) => c.path === 'reuse-values')).toBe(false);
  });

  it('Use: records the choice, fills each value through the per-field fill, marks them; the banner goes', async () => {
    const calls = transport([addr, co], OFFER);
    await toWorkspace();
    fireEvent.click(screen.getByTestId('sg-reuse-use'));
    await screen.findByText(REUSE_OFFER_COPY.filled(2));
    expect(calls.find((c) => c.path === 'reuse-values')?.body).toEqual({ token: 'tok-123', source_envelope_id: SOURCE });
    expect(fills(calls)).toEqual([
      { id: 'f-addr', value: '12 Main St' },
      { id: 'f-co', value: 'Northwind' },
    ]);
    expect(screen.getByTestId('sg-reused-f-addr')).toHaveTextContent(REUSE_OFFER_COPY.marked);
    expect(screen.getByTestId('sg-reused-f-co')).toHaveTextContent(REUSE_OFFER_COPY.marked);
    expect(screen.queryByTestId('sg-reuse-offer')).toBeNull();
  });

  it('Start blank: the banner goes and nothing is sent', async () => {
    const calls = transport([addr, co], OFFER);
    await toWorkspace();
    fireEvent.click(screen.getByTestId('sg-reuse-blank'));
    await waitFor(() => expect(screen.queryByTestId('sg-reuse-offer')).toBeNull());
    expect(fills(calls)).toEqual([]);
    expect(calls.some((c) => c.path === 'reuse-values')).toBe(false);
  });

  it('a field already filled on this page is never overwritten', async () => {
    const calls = transport([{ ...addr, filled: true, value: 'typed earlier' }, co], OFFER);
    await toWorkspace();
    fireEvent.click(screen.getByTestId('sg-reuse-use'));
    await screen.findByText(REUSE_OFFER_COPY.filled(1));
    expect(fills(calls)).toEqual([{ id: 'f-co', value: 'Northwind' }]);
    expect(screen.queryByTestId('sg-reused-f-addr')).toBeNull();
  });

  it('the offer no longer stands (404 reuse_offer_unavailable): a notice, nothing filled', async () => {
    const calls = transport([addr, co], OFFER, 404);
    await toWorkspace();
    fireEvent.click(screen.getByTestId('sg-reuse-use'));
    await screen.findByText(REUSE_OFFER_COPY.unavailable);
    expect(fills(calls)).toEqual([]);
  });

  it('no offer (an emailed link, a hosted session, a guest, nothing qualifies): no banner', async () => {
    transport([addr, co], null);
    await toWorkspace();
    expect(screen.queryByTestId('sg-reuse-offer')).toBeNull();
  });
});

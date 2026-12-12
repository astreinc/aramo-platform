import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { configureAuthConsumer } from '@aramo/fe-foundation';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../App';
import type { SenderContext } from '../api';

// DRAFT-LAZY-1 (LOCKED) — "New envelope" creates no draft on open: the first document added
// creates it (as the app does). Cancel before that leaves nothing behind.

const SESSION = { sub: 'u1', consumer_type: 'sign', tenant_id: 't1', scopes: ['sign:envelope:read', 'sign:envelope:create', 'sign:envelope:send'], iat: 0, exp: 9_999_999_999 };
const CTX: SenderContext = {
  user: { id: 'u1', email: 'pat@example.com', display_name: 'Pat Lee' },
  tenant: { id: 't1', name: 'Acme', kind: 'BUSINESS' },
  workspace: 'sign',
  permissions: { read: true, create: true, send: true },
  can_send: true,
  organization_url: null,
  app_home_url: null,
};
const ID = '01900000-0000-7000-8000-0000000d1a2f';
const ENV = {
  id: ID,
  mode: 'standard',
  subject: 'Lease',
  status: 'DRAFT',
  created_at: '2026-11-29T00:00:00Z',
  sent_at: null,
  completed_at: null,
  declined_at: null,
  voided_at: null,
  expires_at: null,
  signing_window_days: 7,
  sender: { id: 'u1', name: 'Pat Lee' },
  editable: true,
  message: null,
  documents: [{ id: 'd1', title: 'Lease', ordinal: 0, content_type: 'application/pdf', byte_size: 10, source_sha256: 'x', field_count: 0 }],
  recipients: [],
  fields: [],
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
type Call = { method: string; url: string; body: unknown };

function stub(calls: Call[], over: { subject?: string } = {}) {
  const env = { ...ENV, ...over };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ method, url, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
      if (url.includes('/auth/sign/session')) return json(SESSION);
      if (url.endsWith('/v1/sign/sender/context')) return json(CTX);
      if (url.endsWith('/v1/sign/sender/envelopes') && method === 'POST') return json({ id: ID, status: 'DRAFT', subject: 'Untitled envelope' }, 201);
      if (url.endsWith(`/envelopes/${ID}/documents`) && method === 'POST') return json({ id: 'd1', title: 'Lease', attachments_removed: 0 }, 201);
      if (url.endsWith(`/envelopes/${ID}/recipients`)) return json(env);
      if (url.endsWith(`/envelopes/${ID}`) && method === 'PATCH') return json({ ...env, ...(typeof init?.body === 'string' ? JSON.parse(init.body) : {}) });
      if (url.endsWith(`/envelopes/${ID}`)) return json(env);
      return json({ items: [], counts: {} });
    }),
  );
}

function show(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  );
}

const creates = (calls: Call[]) => calls.filter((c) => c.method === 'POST' && c.url.endsWith('/v1/sign/sender/envelopes'));
const pdf = (name: string) => new File(['%PDF-1.7\n%test'], name, { type: 'application/pdf' });

describe('DRAFT-LAZY-1 — the draft is created by the first document', () => {
  beforeEach(() => configureAuthConsumer('sign'));
  afterEach(() => vi.unstubAllGlobals());

  it('opening New envelope creates nothing; Continue waits for a document; Cancel leaves nothing behind', async () => {
    const calls: Call[] = [];
    stub(calls);
    show('/sign/envelopes/new');
    expect(await screen.findByTestId('new-envelope-page')).toHaveTextContent('New envelope');
    expect(screen.getByRole('button', { name: /Continue/ })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('new-envelope-page')).toBeNull());
    expect(creates(calls)).toHaveLength(0);
  });

  it('the first upload creates the draft once, uploads into it and continues in its wizard', async () => {
    const calls: Call[] = [];
    stub(calls);
    show('/sign/envelopes/new');
    await screen.findByTestId('new-envelope-page');
    fireEvent.change(screen.getByTestId('document-file-input'), { target: { files: [pdf('Lease.pdf'), pdf('Annex.pdf')] } });
    await waitFor(() => expect(screen.queryByTestId('new-envelope-page')).toBeNull());
    expect(creates(calls)).toHaveLength(1);
    expect(creates(calls)[0]!.body).toEqual({});
    expect(calls.filter((c) => c.method === 'POST' && c.url.endsWith(`/envelopes/${ID}/documents`))).toHaveLength(2);
    expect(await screen.findByTestId('doc-d1')).toBeInTheDocument();
  });

  // UAT 2026-12-12 — web drafts kept "Untitled envelope"; the app names them after the document.
  it('the new draft takes the first document\'s name (WEB-SUBJECT-1), as in the app', async () => {
    const calls: Call[] = [];
    stub(calls, { subject: 'Untitled envelope' });
    show('/sign/envelopes/new');
    await screen.findByTestId('new-envelope-page');
    fireEvent.change(screen.getByTestId('document-file-input'), { target: { files: [pdf('Lease.pdf')] } });
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH' && c.url.endsWith(`/envelopes/${ID}`))).toBe(true));
    expect(calls.find((c) => c.method === 'PATCH' && c.url.endsWith(`/envelopes/${ID}`))?.body).toEqual({ subject: 'Lease' });
  });

  it('a refused file (not a PDF) creates nothing', async () => {
    const calls: Call[] = [];
    stub(calls);
    show('/sign/envelopes/new');
    await screen.findByTestId('new-envelope-page');
    fireEvent.change(screen.getByTestId('document-file-input'), { target: { files: [new File(['hello'], 'notes.txt', { type: 'text/plain' })] } });
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(creates(calls)).toHaveLength(0);
  });

  it('Send to: the contact becomes the first signer of the draft the first document creates', async () => {
    const calls: Call[] = [];
    stub(calls);
    show('/sign/envelopes/new?to=ashwin%40x.test&name=Ashwin');
    await screen.findByTestId('new-envelope-page');
    expect(creates(calls)).toHaveLength(0);
    fireEvent.change(screen.getByTestId('document-file-input'), { target: { files: [pdf('Lease.pdf')] } });
    await waitFor(() => expect(calls.some((c) => c.url.endsWith(`/envelopes/${ID}/recipients`))).toBe(true));
    const rec = calls.find((c) => c.url.endsWith(`/envelopes/${ID}/recipients`))!;
    expect(JSON.stringify(rec.body)).toContain('ashwin@x.test');
  });
});

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { configureAuthConsumer } from '@aramo/fe-foundation';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../App';
import type { SenderContext } from '../api';

// WEB-SUBJECT-1 (LOCKED, UAT) — the email subject follows the first document until the sender
// edits it (web ≡ app): replacing "Normal pdf" with "text tags" renames an untouched subject; a
// subject the sender wrote is kept.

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
const doc = (id: string, title: string) => ({ id, title, ordinal: 0, content_type: 'application/pdf', byte_size: 10, source_sha256: 'x', field_count: 0 });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A tiny stateful server: the envelope's subject and documents change as the real one does. */
function serve(initialSubject: string) {
  const env = {
    id: ID,
    mode: 'standard',
    subject: initialSubject,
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
    documents: [doc('d1', 'Normal pdf')],
    recipients: [],
    fields: [],
  };
  const renames: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      if (url.includes('/auth/sign/session')) return json(SESSION);
      if (url.endsWith('/v1/sign/sender/context')) return json(CTX);
      if (url.endsWith(`/envelopes/${ID}/documents/d1`) && method === 'DELETE') {
        env.documents = [];
        return json(env);
      }
      if (url.endsWith(`/envelopes/${ID}/documents`) && method === 'POST') {
        env.documents = [...env.documents, doc('d2', String(body['title'] ?? 'text tags'))];
        return json({ id: 'd2', title: body['title'], attachments_removed: 0 }, 201);
      }
      if (url.endsWith(`/envelopes/${ID}`) && method === 'PATCH') {
        env.subject = String(body['subject']);
        renames.push(env.subject);
        return json(env);
      }
      if (url.endsWith(`/envelopes/${ID}`)) return json(env);
      return json({ items: [], counts: {} });
    }),
  );
  return { env, renames };
}

const pdf = (name: string) => new File(['%PDF-1.7\n%test'], name, { type: 'application/pdf' });

function show() {
  render(
    <MemoryRouter initialEntries={[`/sign/envelopes/${ID}/edit?step=1`]}>
      <App />
    </MemoryRouter>,
  );
}

async function replaceDocument() {
  // The whole App boots (lazy routes): give the first query the same 5 s other App-level specs use.
  fireEvent.click(await screen.findByRole('button', { name: 'Remove Normal pdf' }, { timeout: 5000 }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove Normal pdf' })).toBeNull());
  fireEvent.change(screen.getByTestId('document-file-input'), { target: { files: [pdf('text tags.pdf')] } });
}

describe('WEB-SUBJECT-1 — the subject follows the first document', () => {
  beforeEach(() => configureAuthConsumer('sign'));
  afterEach(() => vi.unstubAllGlobals());

  it('UAT: replacing "Normal pdf" with "text tags" renames an untouched subject', async () => {
    const s = serve('Normal pdf');
    show();
    await replaceDocument();
    await waitFor(() => expect(s.env.subject).toBe('text tags'));
    // Removing the only document went back to the placeholder first.
    expect(s.renames).toEqual(['Untitled envelope', 'text tags']);
  });

  it('a subject the sender wrote is kept', async () => {
    const s = serve('Q4 lease for Acme');
    show();
    await replaceDocument();
    await waitFor(() => expect(s.env.documents.map((d) => d.title)).toEqual(['text tags']));
    expect(s.renames).toEqual([]);
    expect(s.env.subject).toBe('Q4 lease for Acme');
  });
});

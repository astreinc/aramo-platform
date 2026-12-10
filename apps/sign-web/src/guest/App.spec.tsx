import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App, reportHrefForToken, safeBranding } from './App.js';
import { fieldBox } from './field-geometry.js';

// The page renderer (pdfjs) cannot load under jsdom; this stand-in renders each
// field as an on-page button so the signing flow is still exercised end to end.
vi.mock('./pdf-view.js', () => ({
  PdfDocument: ({ fields, onField, actionLabel, label }: { fields: { field_id: string }[]; onField: (f: unknown) => void; actionLabel: (f: unknown) => string; label: (f: unknown) => string }) => (
    <div data-testid="sg-pages">
      {fields.map((f) => (
        <button key={f.field_id} type="button" data-testid="sg-onpage-field" onClick={() => onField(f)}>
          On page · {label(f)} ({actionLabel(f).length})
        </button>
      ))}
    </div>
  ),
}));

// The external signer app (signer handoff §5–§7; RTR signing storyboard) against
// a mocked signer transport: the full journey, decline, and each token state.
const VIEW = {
  documents: [{ document_id: 'doc-1', title: 'Right to Represent — Business Analyst', ordinal: 1 }],
  fields: [
    { field_id: 'f-init', document_id: 'doc-1', field_type: 'INITIALS', page_number: 1, x: 1, y: 1, width: 10, height: 10, required: true },
    { field_id: 'f-sig', document_id: 'doc-1', field_type: 'SIGNATURE', page_number: 2, x: 1, y: 1, width: 10, height: 10, required: true },
    { field_id: 'f-date', document_id: 'doc-1', field_type: 'SIGN_DATE', page_number: 2, x: 1, y: 2, width: 10, height: 10, required: true },
  ],
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function transport(over: Partial<Record<string, () => Response>> = {}) {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const path = url.replace('/v1/sign/signing/', '');
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ path, body });
    const key = path.startsWith('fields/') ? 'fill' : path;
    const o = over[key];
    if (o) return o();
    if (path === 'exchange') return json({ session_id: 's1', envelope_id: 'env-1', signer_id: 'sig-1' });
    if (path === 'disclosure-text') return json({ disclosure_version: 'v1', text: 'By continuing you consent to sign this document electronically.', text_sha256: 'h'.repeat(64) });
    if (path === 'disclosure') return json({ accepted: true });
    if (path === 'document') return json(VIEW);
    if (path === 'source') return json({ source_base64: btoa('%PDF-1.4'), content_type: 'application/pdf' });
    if (key === 'fill') return json({ filled: true });
    if (path === 'complete') return json({ envelope_status: 'COMPLETED' });
    if (path === 'decline') return json({ declined: true });
    return json({}, 404);
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
  return calls;
}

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
  const agree = screen.getByRole('button', { name: 'Agree & continue' });
  expect(agree).toBeDisabled();
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(agree);
  await screen.findByTestId('sg-workspace');
}

describe('signer app', () => {
  it('lets a filled signature be changed until Finish signing', async () => {
    const calls = transport();
    await toWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    fireEvent.change(await screen.findByLabelText('Your initials'), { target: { value: 'RS' } });
    fireEvent.click(screen.getByRole('button', { name: 'Adopt & initial' }));
    await screen.findAllByText('1 of 3 required fields filled');
    fireEvent.click(screen.getByRole('button', { name: 'Next field' }));
    fireEvent.change(await screen.findByLabelText('Your full name'), { target: { value: 'Ravi Shankar' } });
    fireEvent.click(screen.getByRole('button', { name: 'Adopt & sign' }));
    await screen.findAllByText('2 of 3 required fields filled');
    // Change the filled signature: the adopt dialog reopens with the current name.
    fireEvent.click(screen.getByRole('button', { name: /^Change Signature/ }));
    const name = await screen.findByLabelText('Your full name');
    expect(name).toHaveValue('Ravi Shankar');
    fireEvent.change(name, { target: { value: 'Ravi S. Shankar' } });
    fireEvent.click(screen.getByRole('button', { name: 'Adopt & sign' }));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/fill') && JSON.stringify(c.body).includes('Ravi S. Shankar'))).toBe(true));
    await screen.findAllByText('2 of 3 required fields filled');
  });

  it('walks landing → disclosure → workspace → adopt → review → signed, with progress and no link into any Aramo app', async () => {
    const calls = transport();
    await toWorkspace();
    expect(screen.getAllByText('0 of 3 required fields filled').length).toBeGreaterThan(0);
    // Start → the first required field (initials) → adopt dialog (Type).
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    const dialog = await screen.findByRole('dialog', { name: 'Adopt your initials' });
    fireEvent.change(screen.getByLabelText('Your initials'), { target: { value: 'RS' } });
    fireEvent.click(screen.getByRole('button', { name: 'Adopt & initial' }));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    await screen.findAllByText('1 of 3 required fields filled');
    // Next field → signature → adopt; then date applies with one tap.
    fireEvent.click(screen.getByRole('button', { name: 'Next field' }));
    fireEvent.change(await screen.findByLabelText('Your full name'), { target: { value: 'Ravi Shankar' } });
    fireEvent.click(screen.getByRole('button', { name: 'Adopt & sign' }));
    await screen.findAllByText('2 of 3 required fields filled');
    fireEvent.click(screen.getByRole('button', { name: 'Next field' }));
    await screen.findAllByText('3 of 3 required fields filled');
    fireEvent.click(screen.getByRole('button', { name: 'Review & finish' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Finish signing' }));
    expect(await screen.findByText(/You've signed Right to Represent/)).toBeInTheDocument();
    expect(screen.getByText(/Everyone has signed/)).toBeInTheDocument();
    expect(document.querySelectorAll('a')).toHaveLength(0);
    // The transport saw the disclosure acceptance and three fills with methods.
    expect(calls.some((c) => c.path === 'disclosure')).toBe(true);
    // A-7 — acceptance echoes the server-held version and hash, never a client constant.
    const accepted = calls.find((c) => c.path === 'disclosure')!.body;
    expect(accepted['disclosure_version']).toBe('v1');
    expect(accepted['disclosure_text_hash']).toBe('h'.repeat(64));
    const fills = calls.filter((c) => c.path.startsWith('fields/'));
    expect(fills.map((c) => c.path)).toEqual(['fields/f-init/fill', 'fields/f-sig/fill', 'fields/f-date/fill']);
    expect(fills[1]?.body['signature_method']).toBe('TYPED');
    // Client Rule Consolidation C0-2 — the date fill and the completion carry the signer's
    // IANA time zone (the server stamps the stored SIGN_DATE in it).
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(fills[2]?.body['time_zone']).toBe(tz);
    expect(calls.find((c) => c.path === 'complete')?.body['time_zone']).toBe(tz);
  });

  it('C0-2 — the date field says it is filled in at signing', async () => {
    transport();
    await toWorkspace();
    expect(screen.getAllByText(/filled in at signing/).length).toBeGreaterThan(0);
  });

  it('others still signing: the completion says so', async () => {
    transport({ complete: () => json({ envelope_status: 'IN_PROGRESS' }) });
    await toWorkspace();
    for (let i = 0; i < 3; i++) {
      const next = screen.queryByRole('button', { name: 'Start' }) ?? screen.getByRole('button', { name: 'Next field' });
      fireEvent.click(next);
      const d = screen.queryByRole('dialog');
      if (d) {
        const input = d.querySelector('input');
        if (input) fireEvent.change(input, { target: { value: 'Ravi Shankar' } });
        fireEvent.click(screen.getByRole('button', { name: /Adopt &/ }));
      }
      await screen.findAllByText(`${i + 1} of 3 required fields filled`);
    }
    fireEvent.click(screen.getByRole('button', { name: 'Review & finish' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Finish signing' }));
    expect(await screen.findByText(/Others still need to sign/)).toBeInTheDocument();
  });

  it('decline requires a reason and a confirmation, then shows the declined screen', async () => {
    const calls = transport();
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Decline to sign' }));
    const confirm = screen.getByRole('button', { name: 'Decline' });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Reason for declining'), { target: { value: 'Wrong rate' } });
    fireEvent.click(confirm);
    expect(await screen.findByText('You declined to sign')).toBeInTheDocument();
    expect(calls.find((c) => c.path === 'decline')?.body).toMatchObject({ token: 'tok-123', reason: 'Wrong rate' });
  });

  // FINISH-LATER-1 (LOCKED) — Finish later on the landing card, the consent step and the signing
  // header; it changes nothing on the envelope (no complete, decline or delegate call).
  const STATUS_CHANGING = ['complete', 'decline', 'delegate'];
  it('Finish later from the landing card shows the saved screen and calls nothing that changes status', async () => {
    const calls = transport();
    render(<App />);
    fireEvent.click(await screen.findByTestId('sg-landing-finish-later'));
    expect(await screen.findByRole('heading', { name: 'Your progress is saved' })).toBeInTheDocument();
    expect(screen.getByText(/open the signing link in your email again/)).toBeInTheDocument();
    expect(calls.some((c) => STATUS_CHANGING.includes(c.path))).toBe(false);
  });

  it('Finish later is on the consent step', async () => {
    const calls = transport();
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review document' }));
    fireEvent.click(screen.getByTestId('sg-disclosure-finish-later'));
    expect(await screen.findByRole('heading', { name: 'Your progress is saved' })).toBeInTheDocument();
    expect(calls.some((c) => c.path === 'disclosure' || STATUS_CHANGING.includes(c.path))).toBe(false);
  });

  it('Finish later in the signing header keeps what was filled (each field is already saved)', async () => {
    const calls = transport();
    await toWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    fireEvent.change(await screen.findByLabelText('Your initials'), { target: { value: 'RS' } });
    fireEvent.click(screen.getByRole('button', { name: 'Adopt & initial' }));
    await screen.findAllByText('1 of 3 required fields filled');
    const before = calls.length;
    fireEvent.click(screen.getByTestId('sg-finish-later'));
    expect(await screen.findByRole('heading', { name: 'Your progress is saved' })).toBeInTheDocument();
    expect(calls.filter((c) => c.path.startsWith('fields/')).map((c) => c.path)).toEqual(['fields/f-init/fill']);
    expect(calls.slice(before).some((c) => STATUS_CHANGING.includes(c.path))).toBe(false);
  });

  it.each([
    ['SIGNING_SESSION_INVALID', 401, "This signing link isn't valid"],
    ['SIGNING_SESSION_EXPIRED', 401, 'This link is no longer active'],
    ['ENVELOPE_ALREADY_EXECUTED', 409, 'This document is no longer available to sign'],
    ['SIGNER_NOT_YET_ELIGIBLE', 409, "It's not your turn to sign yet"],
  ])('token state %s → its own screen with no navigation', async (code, status, heading) => {
    transport({ exchange: () => json({ error: { code } }, status) });
    render(<App />);
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    expect(document.querySelectorAll('a')).toHaveLength(0);
  });

  // SIGN-CORRECT-1 A2 — the sender is correcting: a paused screen that says so, with Try again.
  it('paused while the sender corrects: its own screen with the shared message and Try again', async () => {
    transport({ exchange: () => json({ error: { code: 'ENVELOPE_ILLEGAL_TRANSITION', details: { reason: 'correction_in_progress', retry_after: '2026-12-10T15:15:00Z' } } }, 423) });
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'This document is being updated' })).toBeInTheDocument();
    expect(screen.getByText('The sender is updating this document. Please try again in a few minutes.')).toBeInTheDocument();
    expect(screen.getByTestId('paused-retry')).toBeInTheDocument();
  });

  // Feature-Parity §1.9 — the per-recipient access code.
  it('access code: asked before anything is shown; a wrong code says so; the right code opens the document', async () => {
    let verified = false;
    const calls = transport({
      exchange: () => (verified ? json({ session_id: 's1', envelope_id: 'env-1', signer_id: 'sig-1' }) : json({ error: { code: 'SIGNER_ACCESS_CODE_REQUIRED', details: { reason: 'access_code_required' } } }, 403)),
      'access-code': () => {
        const last = calls[calls.length - 1]!;
        if (last.body['access_code'] !== 'Blue-42') return json({ error: { code: 'SIGNER_ACCESS_CODE_REQUIRED', details: { reason: 'access_code_incorrect', attempts_remaining: 4 } } }, 403);
        verified = true;
        return json({ verified: true });
      },
    });
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Enter the access code' })).toBeInTheDocument();
    expect(calls.some((c) => c.path === 'disclosure-text' || c.path === 'document')).toBe(false);
    fireEvent.change(screen.getByLabelText('Access code'), { target: { value: 'wrong' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("That code isn't right");
    // UAT SEC-04 — the attempts left are shown.
    expect(screen.getByRole('alert')).toHaveTextContent('4 attempts left before this document is locked.');
    fireEvent.change(screen.getByLabelText('Access code'), { target: { value: 'Blue-42' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByRole('button', { name: 'Review document' })).toBeInTheDocument();
    expect(calls.filter((c) => c.path === 'access-code').map((c) => c.body['access_code'])).toEqual(['wrong', 'Blue-42']);
  });

  it('access code locked → its own screen with no navigation', async () => {
    transport({ exchange: () => json({ error: { code: 'SIGNER_ACCESS_CODE_LOCKED' } }, 423) });
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Too many incorrect access codes' })).toBeInTheDocument();
    expect(document.querySelectorAll('a')).toHaveLength(0);
  });

  // Feature-Parity §1.9 — a recipient the sender asked to verify sees the identity check first,
  // opens the vendor's page in a new tab, and continues to the document once it has passed.
  it('identity check required → verify in a new tab → Continue opens the document', async () => {
    let verified = false;
    const open = vi.fn();
    vi.stubGlobal('open', open);
    const calls = transport({
      document: () => (verified ? json(VIEW) : json({ error: { code: 'SIGNER_IDENTITY_VERIFICATION_REQUIRED', details: { reason: 'identity_verification_required' } } }, 403)),
      'identity-verification/start': () => json({ method: 'ID_VERIFICATION', state: 'PENDING', attempts_remaining: 2, last_failure: null, verification_url: 'https://verify.example/vs_1' }),
      'identity-verification/status': () => {
        verified = true;
        return json({ method: 'ID_VERIFICATION', state: 'VERIFIED', attempts_remaining: 2, last_failure: null });
      },
    });
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review document' }));
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Agree & continue' }));
    expect(await screen.findByRole('heading', { name: 'Verify your identity to open this document' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Verify my identity' }));
    await waitFor(() => expect(open).toHaveBeenCalledWith('https://verify.example/vs_1', '_blank', 'noopener'));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByTestId('sg-workspace');
    expect(calls.filter((c) => c.path.startsWith('identity-verification/')).every((c) => c.body['token'] === 'tok-123')).toBe(true);
  });

  it('identity verification locked → its own end screen', async () => {
    transport({ document: () => json({ error: { code: 'SIGNER_IDENTITY_VERIFICATION_LOCKED', details: { reason: 'name_mismatch' } } }, 423) });
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review document' }));
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Agree & continue' }));
    expect(await screen.findByRole('heading', { name: "We couldn't verify your identity" })).toBeInTheDocument();
  });

  it('opened without a token → Invalid link, no network call, never a sign-in page', () => {
    window.history.pushState({}, '', '/s/');
    const calls = transport();
    render(<App />);
    expect(screen.getByRole('heading', { name: "This signing link isn't valid" })).toBeInTheDocument();
    expect(calls).toHaveLength(0);
    expect(screen.queryByText(/sign in/i)).toBeNull();
  });

  it('network failure on open → "We couldn\'t reach Aramo Sign" with Try again', async () => {
    let first = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        if (first) {
          first = false;
          throw new TypeError('offline');
        }
        return json({ session_id: 's1', envelope_id: 'env-1', signer_id: 'sig-1' });
      }) as unknown as typeof fetch,
    );
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await act(async () => undefined);
    expect(await screen.findByRole('button', { name: 'Review document' })).toBeInTheDocument();
  });

  it('a failed field save keeps the other entries and says so', async () => {
    transport({ fill: () => json({ error: { code: 'INTERNAL_ERROR' } }, 500) });
    await toWorkspace();
    fireEvent.click(screen.getByRole('button', { name: /Add date/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent("That didn't save");
  });
});

// M-A6 §2 — Name and Checkbox fields on the signer page.
const BOXES_VIEW = {
  documents: [{ document_id: 'doc-1', title: 'Consent form', ordinal: 1 }],
  fields: [
    { field_id: 'f-name', document_id: 'doc-1', field_type: 'SIGNER_NAME', page_number: 0, x: 1, y: 1, width: 200, height: 22, required: true, filled: true, value: 'Ravi Shankar', name_mode: 'SIGNER_PROFILE', server_filled: true },
    { field_id: 'f-agree', document_id: 'doc-1', field_type: 'CHECKBOX', page_number: 0, x: 1, y: 30, width: 14, height: 14, required: true, filled: false, value: null, label: 'I agree to the terms' },
    { field_id: 'f-yes', document_id: 'doc-1', field_type: 'CHECKBOX', page_number: 0, x: 1, y: 60, width: 14, height: 14, required: true, filled: false, value: null, label: 'Yes', group_key: 'answer', group_rule: 'SELECT_ONE' },
    { field_id: 'f-no', document_id: 'doc-1', field_type: 'CHECKBOX', page_number: 0, x: 1, y: 90, width: 14, height: 14, required: true, filled: false, value: null, label: 'No', group_key: 'answer', group_rule: 'SELECT_ONE' },
  ],
};

describe('signer app — Name and Checkbox fields (M-A6 §2)', () => {
  const fillsOf = (calls: { path: string; body: Record<string, unknown> }[]) =>
    calls.filter((c) => c.path.startsWith('fields/')).map((c) => [c.path.replace('fields/', '').replace('/fill', ''), c.body['value']]);

  it('checks and unchecks a box (true then false), shows its label and the server-filled name read-only', async () => {
    const calls = transport({ document: () => json(BOXES_VIEW) });
    await toWorkspace();
    expect(screen.getByTestId('sg-server-name')).toHaveTextContent('Ravi Shankar');
    expect(screen.getByText('I agree to the terms')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Check: I agree to the terms, page 1' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Uncheck: I agree to the terms, page 1' }));
    await screen.findByRole('button', { name: 'Check: I agree to the terms, page 1' });
    expect(fillsOf(calls)).toEqual([['f-agree', 'true'], ['f-agree', 'false']]);
    // The server-filled name is never sent by the page.
    expect(calls.some((c) => c.path === 'fields/f-name/fill')).toBe(false);
  });

  it('SELECT_ONE: checking one box unchecks the other; Finish waits for the rules', async () => {
    const calls = transport({ document: () => json(BOXES_VIEW) });
    await toWorkspace();
    expect(screen.queryByRole('button', { name: 'Review & finish' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Check: Yes, page 1' }));
    await screen.findByRole('button', { name: 'Uncheck: Yes, page 1' });
    fireEvent.click(screen.getByRole('button', { name: 'Check: No, page 1' }));
    await screen.findByRole('button', { name: 'Uncheck: No, page 1' });
    expect(screen.getByRole('button', { name: 'Check: Yes, page 1' })).toBeInTheDocument();
    expect(fillsOf(calls)).toEqual([['f-yes', 'true'], ['f-yes', 'false'], ['f-no', 'true']]);
    // The required box is still unchecked: no Finish yet.
    expect(screen.queryByRole('button', { name: 'Review & finish' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Check: I agree to the terms, page 1' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Review & finish' }));
    expect(screen.queryByTestId('sg-problem')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Finish signing' }));
    expect(await screen.findByText(/You've signed Consent form/)).toBeInTheDocument();
    expect(calls.some((c) => c.path === 'fields/f-name/fill')).toBe(false);
  });

  it('UAT SIG-03: Start / Next field brings a box into view without checking it', async () => {
    const calls = transport({ document: () => json(BOXES_VIEW) });
    await toWorkspace();
    expect(screen.getByText('0 of 2 required fields filled', { selector: '.sg-bar .sg-small' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    // Nothing is filled by Start: the counter and the box stay as they were.
    expect(fillsOf(calls)).toEqual([]);
    expect(screen.getByRole('button', { name: 'Check: I agree to the terms, page 1' })).toBeInTheDocument();
    expect(screen.getByText('0 of 2 required fields filled', { selector: '.sg-bar .sg-small' })).toBeInTheDocument();
    // The signer checks it themselves: one 'true', and the counter moves once.
    fireEvent.click(screen.getByRole('button', { name: 'Check: I agree to the terms, page 1' }));
    await screen.findByRole('button', { name: 'Uncheck: I agree to the terms, page 1' });
    expect(fillsOf(calls)).toEqual([['f-agree', 'true']]);
    expect(screen.getByText('1 of 2 required fields filled', { selector: '.sg-bar .sg-small' })).toBeInTheDocument();
  });

  it('a server completion refusal shows its reason', async () => {
    transport({
      document: () => json({ ...BOXES_VIEW, fields: BOXES_VIEW.fields.filter((f) => f.field_id === 'f-name') }),
      complete: () => json({ error: { code: 'SIGNATURE_FIELD_INCOMPLETE', details: { reason: 'checkbox_group_select_one' } } }, 409),
    });
    await toWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Review & finish' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Finish signing' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose exactly one option');
  });
});

describe('PX-2 field geometry', () => {
  it('maps a PDF bottom-left box to top-left page percentages', () => {
    const box = fieldBox({ field_type: 'SIGNATURE', x: 72, y: 144, width: 220, height: 48 }, { width: 612, height: 792 });
    expect(box.left).toBe(`${(72 / 612) * 100}%`);
    expect(box.top).toBe(`${((792 - 144 - 48) / 792) * 100}%`);
    expect(box.width).toBe(`${(220 / 612) * 100}%`);
  });
  it('uses the type default size when width/height are absent', () => {
    expect(fieldBox({ field_type: 'SIGN_DATE', x: 0, y: 0, width: null, height: null }, { width: 612, height: 792 }).height).toBe(`${(22 / 792) * 100}%`);
  });
});

// Amendment M-A7 §5.2 (R-11) — the guest page's Report action reaches the same
// "Report this email" page, with the token in the URL fragment only.
describe('M-A7 §5.2 — Report action on the guest signing page', () => {
  const TOKEN = 'A1b2C3d4E5f6G7h8I9j0_-xyz';

  it('the landing card and the Help panel link to /report#token=… (never a query string or a path)', async () => {
    window.history.pushState({}, '', `/s/${TOKEN}`);
    transport();
    render(<App />);
    await screen.findByTestId('sg-landing');
    const links = screen.getAllByTestId('sg-report');
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute('href', `/report#token=${TOKEN}`);
    expect(links[0]).toHaveAttribute('rel', 'noreferrer');
    fireEvent.click(screen.getByRole('button', { name: 'Help' }));
    const all = screen.getAllByTestId('sg-report');
    expect(all).toHaveLength(2);
    for (const a of all) expect(a.getAttribute('href')).not.toMatch(/\?|\/report\//);
  });

  it('no usable token → no Report action', () => {
    expect(reportHrefForToken('')).toBeNull();
    expect(reportHrefForToken('short')).toBeNull();
    expect(reportHrefForToken('bad/token/with/slashes')).toBeNull();
    expect(reportHrefForToken(TOKEN)).toBe(`/report#token=${TOKEN}`);
  });
});

// Aramo-Sign-Feature-Parity-Program-Directive-v1_0-LOCKED §1.10 — the sending organization's
// branding on the signer page (dark by default: the server answers null).
describe('signer page branding', () => {
  const LOGO = '/v1/sign/signing/brand-logo/019000a0-0000-4000-8000-0000000000aa';

  it('default look when the server answers null (feature dark)', async () => {
    transport({ branding: () => json({ branding: null }) });
    render(<App />);
    await screen.findByRole('button', { name: 'Review document' });
    expect(screen.queryByTestId('sg-brand-logo')).toBeNull();
    expect(document.documentElement.style.getPropertyValue('--sg-accent')).toBe('');
  });

  it('shows the logo and applies the brand colours when the server returns branding', async () => {
    const calls = transport({ branding: () => json({ branding: { display_name: 'Acme Staffing', primary_color: '#0A7F3F', accent_color: '#FFB000', logo_url: LOGO } }) });
    render(<App />);
    expect(await screen.findByTestId('sg-brand-logo')).toHaveAttribute('src', LOGO);
    expect(screen.getByTestId('sg-brand-logo')).toHaveAttribute('alt', 'Acme Staffing');
    await waitFor(() => expect(document.documentElement.style.getPropertyValue('--sg-accent')).toBe('#0A7F3F'));
    expect(document.documentElement.style.getPropertyValue('--sg-accent-hover')).toBe('#FFB000');
    expect(calls.find((c) => c.path === 'branding')?.body).toEqual({ token: 'tok-123' });
    cleanup();
    expect(document.documentElement.style.getPropertyValue('--sg-accent')).toBe('');
  });

  it('a branding failure keeps the default look and the page works', async () => {
    transport({ branding: () => json({ error: { code: 'INTERNAL' } }, 500) });
    render(<App />);
    await screen.findByRole('button', { name: 'Review document' });
    expect(screen.queryByTestId('sg-brand-logo')).toBeNull();
  });

  it('safeBranding drops malformed colours and any logo address that is not the same-origin logo route', () => {
    expect(safeBranding(null)).toBeNull();
    expect(
      safeBranding({ display_name: '  ', primary_color: 'red;background:url(x)', accent_color: '#12345', logo_url: 'https://evil.example/x.png' }),
    ).toEqual({ display_name: null, primary_color: null, accent_color: null, logo_url: null });
    expect(safeBranding({ display_name: 'Acme', primary_color: '#0A7F3F', accent_color: null, logo_url: LOGO })).toEqual({
      display_name: 'Acme',
      primary_color: '#0A7F3F',
      accent_color: null,
      logo_url: LOGO,
    });
  });
});

// Aramo-Sign-Mobile-Amendment-M-A15 §6 — the saved signature on the signing page,
// decided by the server (saved_marks in the view); the page stays session-free.
describe('signer app — saved signature (M-A15)', () => {
  const SAVED_SIG = { kind: 'DRAWN', typed_name: null, image_data_url: 'data:image/png;base64,SAVED' };
  const withSaved = (saved_marks: unknown) => ({ document: () => json({ ...VIEW, saved_marks }) });

  it('"Use my saved signature" fills the field with the saved mark', async () => {
    const calls = transport(withSaved({ signature: SAVED_SIG, initials: { kind: 'TYPED', typed_name: 'Ravi Shankar', image_data_url: 'data:image/png;base64,INI' }, can_save: false }));
    await toWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    // Saved TYPED initials send the initials derived from the stored name.
    fireEvent.click(await screen.findByTestId('sg-use-saved'));
    await waitFor(() => expect(calls.find((c) => c.path === 'fields/f-init/fill')?.body).toMatchObject({ value: 'RS', signature_method: 'TYPED' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Next field' }));
    expect(await screen.findByAltText('Your saved signature')).toHaveAttribute('src', SAVED_SIG.image_data_url);
    fireEvent.click(screen.getByTestId('sg-use-saved'));
    await waitFor(() => expect(calls.find((c) => c.path === 'fields/f-sig/fill')?.body).toMatchObject({ value: SAVED_SIG.image_data_url, signature_method: 'DRAWN' }));
    // An emailed link (can_save false) never offers or makes a save.
    expect(calls.some((c) => c.path === 'saved-mark')).toBe(false);
  });

  it('an emailed link shows no "Save as my default"; a signed-in session saves (initials stored letter by letter)', async () => {
    transport(withSaved({ signature: SAVED_SIG, initials: null, can_save: false }));
    await toWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await screen.findByRole('dialog', { name: 'Adopt your initials' });
    expect(screen.queryByTestId('sg-save-default')).toBeNull();
    cleanup();

    const calls = transport({ ...withSaved({ signature: null, initials: null, can_save: true }), 'saved-mark': () => json({ kind: 'TYPED', typed_name: 'R S', image_data_url: 'data:image/png;base64,X' }) });
    await toWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    // Nothing saved yet: "Save as my default" starts checked, as in the app.
    expect(await screen.findByTestId('sg-save-default')).toBeChecked();
    fireEvent.change(screen.getByLabelText('Your initials'), { target: { value: 'RS' } });
    fireEvent.click(screen.getByRole('button', { name: 'Adopt & initial' }));
    await waitFor(() => expect(calls.find((c) => c.path === 'saved-mark')?.body).toMatchObject({ token: 'tok-123', slot: 'initials', kind: 'TYPED', typed_name: 'R S', font_key: 'system-script' }));
    expect(calls.find((c) => c.path === 'fields/f-init/fill')?.body).toMatchObject({ value: 'RS' });
  });

  it('a failed save never blocks signing', async () => {
    const calls = transport({ ...withSaved({ signature: null, initials: null, can_save: true }), 'saved-mark': () => json({ error: { code: 'INTERNAL_ERROR' } }, 500) });
    await toWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    fireEvent.change(await screen.findByLabelText('Your initials'), { target: { value: 'RS' } });
    fireEvent.click(screen.getByRole('button', { name: 'Adopt & initial' }));
    expect(await screen.findByText('Your initials weren’t saved as your default. Signing isn’t affected.')).toBeInTheDocument();
    expect(calls.some((c) => c.path === 'fields/f-init/fill')).toBe(true);
    await screen.findAllByText('1 of 3 required fields filled');
  });
});

// Aramo-Sign-Mobile-Amendment-M-A16 §2 / §3 — "Save to my Aramo inbox" on the signed
// screen, for emailed-link sessions only; the token goes to sessionStorage, never a URL.
describe('signer app — Save to my Aramo inbox (M-A16)', () => {
  async function signAll() {
    await toWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    fireEvent.change(await screen.findByLabelText('Your initials'), { target: { value: 'RS' } });
    fireEvent.click(screen.getByRole('button', { name: 'Adopt & initial' }));
    await screen.findAllByText('1 of 3 required fields filled');
    fireEvent.click(screen.getByRole('button', { name: 'Next field' }));
    fireEvent.change(await screen.findByLabelText('Your full name'), { target: { value: 'Ravi Shankar' } });
    fireEvent.click(screen.getByRole('button', { name: 'Adopt & sign' }));
    await screen.findAllByText('2 of 3 required fields filled');
    fireEvent.click(screen.getByRole('button', { name: 'Next field' }));
    await screen.findAllByText('3 of 3 required fields filled');
    fireEvent.click(screen.getByRole('button', { name: 'Review & finish' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Finish signing' }));
    await screen.findByText(/You've signed/);
  }

  it('an emailed link offers it; selecting it keeps the token in sessionStorage and opens the workspace', async () => {
    transport({ document: () => json({ ...VIEW, inbox_save_available: true }) });
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, pathname: '/s/tok-123', assign });
    await signAll();
    fireEvent.click(screen.getByRole('button', { name: 'Save to my Aramo inbox' }));
    expect(window.sessionStorage.getItem('aramo-sign-inbox-claim')).toBe('tok-123');
    expect(assign).toHaveBeenCalledWith('/');
    window.sessionStorage.removeItem('aramo-sign-inbox-claim');
  });

  it('not offered for an inbox, Sign now or hosted session', async () => {
    transport({ document: () => json({ ...VIEW, inbox_save_available: false }) });
    await signAll();
    expect(screen.queryByTestId('sg-save-to-inbox')).toBeNull();
  });
});

// UAT SND-11 (Web Self-Signing A2, amendment A3) — the caller's own "Sign a document": the server's
// exchange says self_signing, and the page drops the outside-signer wording, Decline and Report.
// The e-sign consent stays (as in the app).
describe('SND-11 — self-signing wording on the signing page', () => {
  const self = () => json({ session_id: 's1', envelope_id: 'env-1', signer_id: 'sig-1', self_signing: true });

  it('shows "Sign your document" with no Decline and no Report', async () => {
    // A token long enough for a Report link, so its absence is the flag's doing.
    window.history.pushState({}, '', '/s/A1b2C3d4E5f6G7h8I9j0_-xyz');
    transport({ exchange: self });
    render(<App />);
    await screen.findByTestId('sg-landing-self');
    expect(screen.getByRole('heading', { name: 'Sign your document' })).toBeInTheDocument();
    expect(screen.queryByText(/asked to review and sign/)).toBeNull();
    expect(screen.queryByText(/no account needed/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Decline to sign' })).toBeNull();
    // FINISH-LATER-1 D-3 — never on self-signing.
    expect(screen.queryByRole('button', { name: 'Finish later' })).toBeNull();
    expect(screen.queryByTestId('sg-report')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Help' }));
    expect(screen.getByText(/You’re signing your own document|You're signing your own document/)).toBeInTheDocument();
    expect(screen.queryByTestId('sg-report')).toBeNull();
  });

  it('keeps the e-sign consent, and the signing header has no Decline', async () => {
    transport({ exchange: self });
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review document' }));
    expect(screen.getByText('I agree to use electronic records and signatures.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Agree & continue' }));
    await screen.findByTestId('sg-workspace');
    expect(screen.queryByRole('button', { name: 'Decline to sign' })).toBeNull();
    expect(screen.queryByTestId('sg-finish-later')).toBeNull();
    expect(screen.queryByTestId('sg-report')).toBeNull();
  });

  it('an emailed link (no flag) keeps the outside-signer page, Decline and Report', async () => {
    window.history.pushState({}, '', '/s/A1b2C3d4E5f6G7h8I9j0_-xyz');
    transport();
    render(<App />);
    await screen.findByTestId('sg-landing');
    expect(screen.getByRole('button', { name: 'Decline to sign' })).toBeInTheDocument();
    expect(screen.getByTestId('sg-report')).toBeInTheDocument();
  });
});

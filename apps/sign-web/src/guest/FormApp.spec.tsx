import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FormApp, formTokenFromPath } from './FormApp.js';

vi.mock('./pdf-view.js', () => ({ PdfDocument: () => null }));

// Aramo-Sign-Forms-1-Directive-v1_0-LOCKED R-8 — the public form page (/f/:token): the link token only
// (no session, no cookies), the email proven by a code BEFORE any envelope (F-D3), then /s/<token>.
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

type Call = { url: string; init: RequestInit | undefined; body: Record<string, unknown> };
function stubFetch(answer: (url: string) => Response) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {} });
      return answer(url);
    }) as unknown as typeof fetch,
  );
  return calls;
}

const OPEN = { form_name: 'Volunteer waiver', account_name: 'Acme Org', state: 'open', robot_check: false };

beforeEach(() => {
  window.history.pushState({}, '', '/f/link-token-1');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function fillDetails(): Promise<void> {
  fireEvent.change(await screen.findByTestId('sg-form-name'), { target: { value: 'Pat Doe' } });
  fireEvent.change(screen.getByTestId('sg-form-email'), { target: { value: 'pat@example.com' } });
}

describe('FormApp — /f/:token', () => {
  it('reads the token from the path only', () => {
    expect(formTokenFromPath('/f/abc_DEF-1')).toBe('abc_DEF-1');
    expect(formTokenFromPath('/f/')).toBe('');
    expect(formTokenFromPath('/s/abc')).toBe('');
  });

  it('name + email → code → opens the signing page with the returned token; every call omits cookies', async () => {
    const calls = stubFetch((url) => {
      if (url.endsWith('/start')) return json({ sent: true, expires_at: '2026-12-16T10:10:00Z', resend_after_seconds: 60 });
      if (url.endsWith('/verify')) return json({ token: 'signing-token-9', expires_at: '2026-12-16T10:40:00Z', signer_id: 's-1' });
      return json(OPEN);
    });
    const open = vi.fn();
    render(<FormApp siteKey={null} open={open} />);
    expect(await screen.findByRole('heading', { name: 'Volunteer waiver' })).toBeInTheDocument();
    expect(screen.getByText('Acme Org')).toBeInTheDocument();
    const send = screen.getByRole('button', { name: 'Send me a code' });
    expect(send).toBeDisabled();
    await fillDetails();
    fireEvent.click(send);
    const codeBox = await screen.findByTestId('sg-form-code');
    expect(screen.getByText(/We sent a code to pat@example.com/)).toBeInTheDocument();
    fireEvent.change(codeBox, { target: { value: '12a3456' } });
    expect((codeBox as HTMLInputElement).value).toBe('123456');
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(open).toHaveBeenCalledWith('/s/signing-token-9'));

    expect(calls.map((c) => c.url)).toEqual(['/v1/sign/forms/public/link-token-1', '/v1/sign/forms/public/link-token-1/start', '/v1/sign/forms/public/link-token-1/verify']);
    expect(calls.every((c) => c.init?.credentials === 'omit')).toBe(true);
    expect(calls[1]?.body).toEqual({ name: 'Pat Doe', email: 'pat@example.com', robot_token: null });
    expect(calls[2]?.body).toEqual({ name: 'Pat Doe', email: 'pat@example.com', code: '123456' });
  });

  it.each([
    ['paused', 'This form is not taking responses right now'],
    ['expired', 'This form has closed'],
    ['limit_reached', 'This form has closed'],
  ] as const)('a %s form shows its closed page and no fields', async (state, title) => {
    stubFetch(() => json({ ...OPEN, state }));
    render(<FormApp siteKey={null} open={vi.fn()} />);
    expect(await screen.findByText(title)).toBeInTheDocument();
    expect(screen.queryByTestId('sg-form-email')).toBeNull();
  });

  it('an unknown link is not valid — never a sign-in page', async () => {
    stubFetch(() => json({ error: { code: 'NOT_FOUND', message: 'x', details: { reason: 'form_not_found' } } }, 404));
    render(<FormApp siteKey={null} open={vi.fn()} />);
    expect(await screen.findByText("This link isn't valid")).toBeInTheDocument();
  });

  it('a wrong code keeps the person on the code step with a plain message', async () => {
    stubFetch((url) => {
      if (url.endsWith('/start')) return json({ sent: true, expires_at: 'x', resend_after_seconds: 60 });
      if (url.endsWith('/verify')) return json({ error: { code: 'VALIDATION_ERROR', message: 'That code is not right', details: { reason: 'otp_mismatch', attempts_left: 4 } } }, 400);
      return json(OPEN);
    });
    const open = vi.fn();
    render(<FormApp siteKey={null} open={open} />);
    await fillDetails();
    fireEvent.click(screen.getByRole('button', { name: 'Send me a code' }));
    fireEvent.change(await screen.findByTestId('sg-form-code'), { target: { value: '000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('That code is not right.');
    expect(open).not.toHaveBeenCalled();
  });

  it("shows the server's explanation for a refused start (already responded)", async () => {
    stubFetch((url) =>
      url.endsWith('/start') ? json({ error: { code: 'INVALID_REQUEST', message: 'You already responded to this form recently.', details: { reason: 'form_duplicate_response' } } }, 409) : json(OPEN),
    );
    render(<FormApp siteKey={null} open={vi.fn()} />);
    await fillDetails();
    fireEvent.click(screen.getByRole('button', { name: 'Send me a code' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('You already responded to this form recently.');
  });

  it('a form paused while the page was open ends the visit on the closed page', async () => {
    stubFetch((url) => (url.endsWith('/start') ? json({ error: { code: 'INVALID_REQUEST', message: 'x', details: { reason: 'form_paused' } } }, 409) : json(OPEN)));
    render(<FormApp siteKey={null} open={vi.fn()} />);
    await fillDetails();
    fireEvent.click(screen.getByRole('button', { name: 'Send me a code' }));
    expect(await screen.findByText('This form is not taking responses right now')).toBeInTheDocument();
  });

  it('with a robot check and a site key: the code button waits for the check', async () => {
    stubFetch(() => json({ ...OPEN, robot_check: true }));
    render(<FormApp siteKey="site-key-1" open={vi.fn()} />);
    await fillDetails();
    expect(await screen.findByTestId('turnstile')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send me a code' })).toBeDisabled();
    document.getElementById('sg-turnstile')?.remove();
  });
});

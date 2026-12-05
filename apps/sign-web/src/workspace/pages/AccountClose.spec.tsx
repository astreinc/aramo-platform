import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { configureAuthConsumer } from '@aramo/fe-foundation';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../App';
import type { AccountStatus, SenderContext } from '../api';

import { AccountClosedPage } from './AccountClose';

// Aramo Sign Personal (Free) — leaving the account. ONE-EXIT-1 (LOCKED): Settings offers
// Delete account only (it also closes the account), as the app does; a closed account
// (operator-closed, or closed before ONE-EXIT-1) opens on "Your account is closed".

vi.mock('@aramo/document-templates-web/pdf', async (importOriginal) => ({ ...(await importOriginal<object>()), loadPdf: vi.fn() }));

const SESSION = { sub: 'u1', consumer_type: 'sign', tenant_id: 't1', scopes: ['sign:envelope:read'], iat: 0, exp: 9_999_999_999 };

const PERSONAL: SenderContext = {
  user: { id: 'u1', email: 'pat@gmail.com', display_name: 'Pat Lee' },
  tenant: { id: 't1', name: 'Pat Lee', kind: 'PERSONAL' },
  workspace: 'personal',
  permissions: { read: true, create: true, send: true },
  can_send: true,
  personal_sending_enabled: true,
  organization_url: null,
  app_home_url: null,
};
const BUSINESS: SenderContext = { ...PERSONAL, tenant: { id: 't1', name: 'Northwind', kind: 'BUSINESS' }, workspace: 'sign' };

const OPEN: AccountStatus = { closable: true, closed: false, closed_at: null };
const CLOSED: AccountStatus = { closable: false, closed: true, closed_at: '2026-10-22T10:00:00.000Z' };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function stub(ctx: SenderContext, account: AccountStatus) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/auth/sign/session')) return json(SESSION);
    if (url.endsWith('/v1/sign/sender/context')) return json(ctx);
    if (url.endsWith('/v1/sign/account/status')) return json(account);
    if (url.endsWith('/v1/sign/legal/status')) return json({ pending: [] });
    if (url.endsWith('/v1/sign/sender/summary')) return json({ counts: {}, awaiting_signatures: 0, months: [], expiring_soon: [] });
    return json({ items: [], counts: {} });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const renderAt = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  );


describe('Leaving a Personal account (ONE-EXIT-1)', () => {
  beforeEach(() => configureAuthConsumer('sign'));
  afterEach(() => vi.unstubAllGlobals());

  // ONE-EXIT-1 (LOCKED) OE-1 / L-2 — Delete is the one way to leave, as in the app.
  it('Personal Settings offers Delete account (which also closes it) and no Close account', async () => {
    const fetchMock = stub(PERSONAL, OPEN);
    renderAt('/personal/settings/personal');
    const del = await screen.findByTestId('settings-privacy-requests');
    expect(within(del).getByTestId('delete-also-closes')).toHaveTextContent(
      'Deleting your account also closes it: sending stops and you’re signed out on all devices.',
    );
    expect(within(del).getByRole('button', { name: 'Delete my account' })).toBeInTheDocument();
    expect(screen.queryByTestId('settings-close-account')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Close my account' })).toBeNull();
    expect(screen.queryByLabelText('Type CLOSE to confirm')).toBeNull();
    expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/v1/sign/account/close'))).toBe(false);
  });

  it('Business Settings has no Close account either', async () => {
    stub(BUSINESS, OPEN);
    renderAt('/sign/settings/personal');
    await screen.findByTestId('settings-account');
    expect(screen.queryByTestId('settings-close-account')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Close my account' })).toBeNull();
  });

  it('a closed Personal account opens on "Your account is closed"', async () => {
    stub(PERSONAL, CLOSED);
    renderAt('/personal');
    const notice = await screen.findByTestId('state-account-closed');
    expect(notice).toHaveTextContent('Your account is closed');
    expect(notice).toHaveTextContent('retention program');
    expect(notice).not.toHaveTextContent(/within \d+ days|backup/i);
    expect(within(notice).getByRole('link', { name: 'privacy@aramo.ai' })).toHaveAttribute('href', 'mailto:privacy@aramo.ai');
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
  });

  it('/account-closed is a public page (no session needed)', async () => {
    const fetchMock = vi.fn(async () => json({}, 401));
    vi.stubGlobal('fetch', fetchMock);
    renderAt('/account-closed');
    expect(await screen.findByTestId('state-account-closed')).toHaveTextContent('can no longer send documents');
    expect(screen.getByRole('link', { name: 'Back to sign in' })).toHaveAttribute('href', '/login');
    render(<AccountClosedPage />);
  });
});

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ApiError } from '@aramo/fe-foundation';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-2, R-11 — the consent page and Connected
// apps (words from @aramo/sign-client; the server decides).

const describeFn = vi.fn();
const decideFn = vi.fn();
const listFn = vi.fn();
const disconnectFn = vi.fn();
const navigateTo = vi.fn();
const toast = vi.fn();

vi.mock('../integrations-api', () => ({
  oauthApi: { describe: (q: string) => describeFn(q), decide: (p: unknown, d: string) => decideFn(p, d) },
  connectedAppsApi: { list: () => listFn(), disconnect: (id: string) => disconnectFn(id) },
}));
vi.mock('../cloud-storage-api', () => ({ navigateTo: (u: string) => navigateTo(u) }));
vi.mock('@aramo/fe-foundation', async (orig) => ({ ...(await orig<object>()), useToast: () => ({ show: toast }) }));

import { ConnectedAppsSection } from './ConnectedApps';
import { OAuthConsentPage } from './OAuthConsent';

afterEach(() => vi.clearAllMocks());

const QUERY = '?response_type=code&client_id=sgc_x&redirect_uri=https%3A%2F%2Fapp.example%2Fcb&scope=sign%3Aenvelope%3Aread&state=s1&code_challenge=abc&code_challenge_method=S256&resource=https%3A%2F%2Fsign.aramo.ai%2Fmcp';

describe('consent page', () => {
  it('shows the app, the organization, the permissions in plain words and that it never signs; Allow follows the server', async () => {
    describeFn.mockResolvedValue({ application: { name: 'Example CRM', publisher: 'Example Inc', description: null, kind: 'THIRD_PARTY' }, organization: { name: 'Astre' }, scopes: ['sign:envelope:read', 'sign:envelope:send'] });
    decideFn.mockResolvedValue({ redirect_to: 'https://app.example/cb?code=sgz_1&state=s1' });
    render(
      <MemoryRouter initialEntries={[`/sign/oauth/authorize${QUERY}`]}>
        <OAuthConsentPage />
      </MemoryRouter>,
    );
    expect(await screen.findByText('Allow Example CRM to use Aramo Sign?')).toBeTruthy();
    expect(describeFn.mock.calls[0]?.[0]).toContain('client_id=sgc_x');
    // MCP Phase 2 (R-3) — the resource reaches the server.
    expect(describeFn.mock.calls[0]?.[0]).toContain('resource=https%3A%2F%2Fsign.aramo.ai%2Fmcp');
    expect(screen.getByTestId('oauth-consent-publisher').textContent).toBe('From Example Inc');
    expect(screen.getByText('See your agreements and their status')).toBeTruthy();
    expect(screen.getByText('Send, remind and void agreements')).toBeTruthy();
    expect(screen.getByText(/never sign for you/)).toBeTruthy();
    fireEvent.click(screen.getByTestId('oauth-consent-allow'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('https://app.example/cb?code=sgz_1&state=s1'));
    expect(decideFn.mock.calls[0]?.[1]).toBe('allow');
  });
  it('a refusal is explained in plain words', async () => {
    describeFn.mockRejectedValue(new ApiError(403, 'INSUFFICIENT_PERMISSIONS', 'x', { reason: 'installation_required' } as never));
    render(
      <MemoryRouter initialEntries={[`/sign/oauth/authorize${QUERY}`]}>
        <OAuthConsentPage />
      </MemoryRouter>,
    );
    expect((await screen.findByTestId('oauth-consent-refusal')).textContent).toBe('Ask your organization’s Aramo Sign admin to add this app first.');
  });
});

describe('Connected apps', () => {
  it('lists allowed apps with what they can do, and disconnects after confirming', async () => {
    listFn.mockResolvedValueOnce([{ id: 'g1', application: { name: 'Example CRM', publisher: null }, scopes: ['sign:envelope:read'], created_at: '2026-12-01T10:00:00Z', last_used_at: null }]).mockResolvedValueOnce([]);
    disconnectFn.mockResolvedValue({ disconnected: true });
    render(<ConnectedAppsSection />);
    expect(await screen.findByText('Example CRM')).toBeTruthy();
    expect(screen.getByText('See your agreements and their status')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect Example CRM' }));
    fireEvent.click(screen.getByTestId('connected-app-disconnect-confirm'));
    await waitFor(() => expect(disconnectFn).toHaveBeenCalledWith('g1'));
    expect(toast).toHaveBeenCalledWith('Example CRM is disconnected.');
    expect(await screen.findByText('You haven’t connected any apps.')).toBeTruthy();
  });
});

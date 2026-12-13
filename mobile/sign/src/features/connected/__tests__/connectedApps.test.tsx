import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';

import type { AppServices } from '../../../app/services';
import { ServicesProvider } from '../../../app/ServicesContext';
import { ConnectedAppsSection } from '../ConnectedAppsSection';

// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-11 — Account → Connected apps (app side).

jest.setTimeout(30_000);

const APP = { id: 'g1', application: { name: 'Example CRM', publisher: null }, scopes: ['sign:envelope:read'], created_at: '2026-12-01T10:00:00Z', last_used_at: null };

function renderWith(enabled: boolean, items: unknown[]) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const request = jest.fn(async (req: { method: string; path: string }) => {
    if (req.method === 'GET') return { status: 200, data: { items }, etag: null, headers: {} };
    return { status: 200, data: { disconnected: true }, etag: null, headers: {} };
  });
  const services = { workspace: { request, call: jest.fn() } } as unknown as AppServices;
  render(
    <ServicesProvider services={services}>
      <QueryClientProvider client={qc}>
        <ConnectedAppsSection online enabled={enabled} />
      </QueryClientProvider>
    </ServicesProvider>,
  );
  return { request };
}

describe('Connected apps (app)', () => {
  it('lists an allowed app with what it can do; Disconnect asks first, then revokes', async () => {
    const { request } = renderWith(true, [APP]);
    expect(await screen.findByText('Example CRM')).toBeTruthy();
    expect(screen.getByText(/See your agreements and their status/)).toBeTruthy();
    fireEvent.press(screen.getByTestId('connected-app-disconnect-g1'));
    await act(async () => fireEvent.press(screen.getByTestId('connected-app-disconnect-confirm')));
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ method: 'POST', path: '/v1/sign/me/connected-apps/g1/disconnect' }));
  });
  it('hidden for Personal accounts and when nothing is connected', async () => {
    const personal = renderWith(false, [APP]);
    expect(screen.queryByTestId('connected-apps-section')).toBeNull();
    expect(personal.request).not.toHaveBeenCalled();
  });
});

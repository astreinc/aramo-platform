import { configureAuthConsumer } from '@aramo/fe-foundation';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-6 / R-9 / §3 web — Settings →
// Integrations renders the SAME organization Microsoft 365 panel as Org Home for a Business
// workspace (the old "Conceptual" card is gone), and a Personal account sees nothing new.

let ctx: Record<string, unknown> = {};
vi.mock('../workspace', () => ({
  useWorkspace: () => ({ base: ctx['workspace'] === 'personal' ? '/personal' : '/sign', ctx, toast: vi.fn() }),
}));

import { SettingsPage } from './Settings';

const BUSINESS = { workspace: 'business', org_admin: false, permissions: { members: false }, features: {}, organization_url: null, app_home_url: null, cloud_storage: [] };
const PERSONAL = { ...BUSINESS, workspace: 'personal' };

function Where() {
  const l = useLocation();
  return <span data-testid="where">{l.pathname}</span>;
}

function stubStatus(body: unknown): string[] {
  const urls: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    urls.push(url);
    return new Response(JSON.stringify(url === '/v1/org/microsoft' ? body : {}), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  return urls;
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/personal/settings/personal" element={<Where />} />
        <Route path="/:ws/settings/:section" element={<SettingsPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => configureAuthConsumer('sign'));
afterEach(() => {
  vi.restoreAllMocks();
  ctx = {};
});

describe('Sign Settings → Integrations — Microsoft 365 (shared panel)', () => {
  it('Business: renders the shared MicrosoftConnectionPanel (read-only for a non-manager) and drops the old card', async () => {
    ctx = BUSINESS;
    const urls = stubStatus({ available: true, can_manage: false, connection: null });
    renderAt('/sign/settings/integrations');
    expect(await screen.findByTestId('integration-microsoft')).toBeInTheDocument();
    expect(await screen.findByTestId('microsoft-read-only')).toHaveTextContent('Ask your organization’s admin');
    expect(urls).toContain('/v1/org/microsoft');
    const cardNames = screen.getAllByTestId('integration-card').map((c) => c.querySelector('strong')?.textContent);
    expect(cardNames).not.toContain('Microsoft 365');
  });

  it('Business: the switch off shows "Not available yet" from the server', async () => {
    ctx = BUSINESS;
    stubStatus({ available: false, can_manage: true, connection: null });
    renderAt('/sign/settings/integrations');
    expect(await screen.findByTestId('microsoft-not-available')).toHaveTextContent('Not available yet');
  });

  it('Personal: nothing new — Integrations is not reachable and the panel never loads', async () => {
    ctx = PERSONAL;
    const urls = stubStatus({ available: true, can_manage: true, connection: null });
    renderAt('/personal/settings/integrations');
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/personal/settings/personal'));
    expect(screen.queryByTestId('microsoft-panel')).toBeNull();
    expect(urls).not.toContain('/v1/org/microsoft');
  });
});

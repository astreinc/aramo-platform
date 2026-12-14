import type { OrgMicrosoftConnectionV1, OrgMicrosoftStatusResponseV1, OrgSharePointSiteV1 } from '@aramo/org-connections';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { stubFetch } from '../tests/fetch-stub';

import { MicrosoftConnectionPanel } from './MicrosoftConnectionPanel';
import { MICROSOFT_WORDS as W } from './microsoft-words';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-6 / §3 web — the ONE Microsoft 365
// panel over the real API client (fetch stubbed): not available, read-only, connect, the Sign
// toggle, add / remove a SharePoint site (incl. manual_removal), disconnect, and the return from
// Microsoft.

const SITE_OK: OrgSharePointSiteV1 = {
  site_id: 'site-1',
  site_url: 'https://contoso.sharepoint.com/sites/contracts',
  display_name: 'Contracts',
  granted: true,
  granted_at: '2026-12-14T10:00:00Z',
  revoked_at: null,
};
const SITE_WAITING: OrgSharePointSiteV1 = { ...SITE_OK, site_id: 'site-2', display_name: 'HR', site_url: 'https://contoso.sharepoint.com/sites/hr', granted: false, granted_at: null };

function connection(over: Partial<OrgMicrosoftConnectionV1> = {}): OrgMicrosoftConnectionV1 {
  return { status: 'CONNECTED', ms_tenant_id: 'ms-tenant-1', sign_enabled: false, ats_enabled: false, sites: [SITE_OK, SITE_WAITING], ...over };
}

function statusOf(over: Partial<OrgMicrosoftStatusResponseV1> = {}): OrgMicrosoftStatusResponseV1 {
  return { available: true, can_manage: true, connection: connection(), ...over };
}

function Where() {
  const l = useLocation();
  return <span data-testid="where">{`${l.pathname}${l.search}`}</span>;
}

function renderPanel(go = vi.fn(), path = '/org/microsoft') {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route
          path="*"
          element={
            <>
              <MicrosoftConnectionPanel go={go} />
              <Where />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
  return go;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('MicrosoftConnectionPanel', () => {
  it('available:false ⇒ "Not available yet" and no actions', async () => {
    stubFetch(({ url }) => (url === '/v1/org/microsoft' ? { body: statusOf({ available: false, connection: null }) } : undefined));
    renderPanel();
    expect(await screen.findByTestId('microsoft-not-available')).toHaveTextContent(W.not_available_title);
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('can_manage:false ⇒ read-only status + "Ask your organization’s admin", no controls', async () => {
    stubFetch(({ url }) => (url === '/v1/org/microsoft' ? { body: statusOf({ can_manage: false }) } : undefined));
    renderPanel();
    expect(await screen.findByTestId('microsoft-read-only')).toHaveTextContent('Ask your organization’s admin');
    expect(screen.getByTestId('microsoft-status')).toHaveTextContent(W.status.CONNECTED);
    expect(screen.queryByTestId('microsoft-disconnect')).toBeNull();
    expect(screen.queryByTestId('microsoft-site-add')).toBeNull();
    expect(screen.queryByTestId('microsoft-site-remove-site-1')).toBeNull();
    expect(screen.getByTestId('microsoft-product-sign')).toBeDisabled();
    // Grant states still show.
    expect(screen.getByTestId('microsoft-site-state-site-1')).toHaveTextContent(W.site_state.granted);
  });

  it('can_manage:false and not connected ⇒ no Connect button', async () => {
    stubFetch(({ url }) => (url === '/v1/org/microsoft' ? { body: statusOf({ can_manage: false, connection: null }) } : undefined));
    renderPanel();
    expect(await screen.findByTestId('microsoft-status')).toHaveTextContent(W.status.NONE);
    expect(screen.queryByTestId('microsoft-connect')).toBeNull();
    expect(screen.getByTestId('microsoft-read-only')).toBeInTheDocument();
  });

  it('Connect POSTs /connect and opens the returned consent_url', async () => {
    const calls = stubFetch(({ method, url }) => {
      if (method === 'GET' && url === '/v1/org/microsoft') return { body: statusOf({ connection: null }) };
      if (method === 'POST' && url === '/v1/org/microsoft/connect') return { body: { consent_url: 'https://login.microsoftonline.com/consent?x=1' } };
      return undefined;
    });
    const go = renderPanel();
    expect(await screen.findByTestId('microsoft-status')).toHaveTextContent(W.status.NONE);
    // Products and SharePoint sites wait for a connection.
    expect(screen.queryByTestId('microsoft-products')).toBeNull();
    expect(screen.queryByTestId('microsoft-sites')).toBeNull();
    fireEvent.click(screen.getByTestId('microsoft-connect'));
    await waitFor(() => expect(go).toHaveBeenCalledWith('https://login.microsoftonline.com/consent?x=1'));
    expect(calls.some((c) => c.method === 'POST' && c.url === '/v1/org/microsoft/connect')).toBe(true);
  });

  it('PENDING offers Connect again', async () => {
    stubFetch(({ url }) => (url === '/v1/org/microsoft' ? { body: statusOf({ connection: connection({ status: 'PENDING', ms_tenant_id: null, sites: [] }) }) } : undefined));
    renderPanel();
    expect(await screen.findByTestId('microsoft-connect')).toHaveTextContent(W.connect_again);
    expect(screen.getByTestId('microsoft-status')).toHaveTextContent(W.status.PENDING);
  });

  it('the Sign toggle PATCHes /products and re-reads status; ATS is "Coming later" and disabled', async () => {
    let signEnabled = false;
    const calls = stubFetch(({ method, url, body }) => {
      if (method === 'GET' && url === '/v1/org/microsoft') return { body: statusOf({ connection: connection({ sign_enabled: signEnabled }) }) };
      if (method === 'PATCH' && url === '/v1/org/microsoft/products') {
        signEnabled = (body as { sign_enabled: boolean }).sign_enabled;
        return { body: statusOf({ connection: connection({ sign_enabled: signEnabled }) }) };
      }
      return undefined;
    });
    renderPanel();
    const sign = await screen.findByTestId('microsoft-product-sign');
    expect(sign).toHaveAttribute('aria-checked', 'false');
    const ats = screen.getByTestId('microsoft-product-ats');
    expect(ats).toBeDisabled();
    expect(within(screen.getByTestId('microsoft-products')).getByText(W.coming_later)).toBeInTheDocument();
    fireEvent.click(sign);
    await waitFor(() => expect(screen.getByTestId('microsoft-product-sign')).toHaveAttribute('aria-checked', 'true'));
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ sign_enabled: true });
    expect(calls.filter((c) => c.method === 'GET' && c.url === '/v1/org/microsoft')).toHaveLength(2);
  });

  it('shows each SharePoint site’s grant state', async () => {
    stubFetch(({ url }) =>
      url === '/v1/org/microsoft' ? { body: statusOf({ connection: connection({ sites: [SITE_OK, SITE_WAITING, { ...SITE_OK, site_id: 'site-3', display_name: 'Old', granted: false, revoked_at: '2026-12-14T11:00:00Z' }] }) }) } : undefined,
    );
    renderPanel();
    expect(await screen.findByTestId('microsoft-site-state-site-1')).toHaveTextContent(W.site_state.granted);
    expect(screen.getByTestId('microsoft-site-state-site-2')).toHaveTextContent(W.site_state.waiting);
    expect(screen.getByTestId('microsoft-site-state-site-3')).toHaveTextContent(W.site_state.removed);
    expect(screen.queryByTestId('microsoft-site-remove-site-3')).toBeNull();
    expect(screen.getByRole('heading', { name: W.sites_title })).toBeInTheDocument();
  });

  it('Add SharePoint site POSTs the URL and opens the returned sign_in_url', async () => {
    const calls = stubFetch(({ method, url }) => {
      if (method === 'GET' && url === '/v1/org/microsoft') return { body: statusOf({ connection: connection({ sites: [] }) }) };
      if (method === 'POST' && url === '/v1/org/microsoft/sites') {
        return { body: { sign_in_url: 'https://login.microsoftonline.com/authorize?site=1', site: { site_id: 'site-9', site_url: 'https://contoso.sharepoint.com/sites/legal', display_name: 'Legal' } } };
      }
      return undefined;
    });
    const go = renderPanel();
    expect(await screen.findByTestId('microsoft-sites-empty')).toHaveTextContent(W.sites_empty);
    expect(screen.getByTestId('microsoft-site-add')).toBeDisabled();
    fireEvent.change(screen.getByTestId('microsoft-site-url'), { target: { value: '  https://contoso.sharepoint.com/sites/legal ' } });
    fireEvent.click(screen.getByTestId('microsoft-site-add'));
    await waitFor(() => expect(go).toHaveBeenCalledWith('https://login.microsoftonline.com/authorize?site=1'));
    expect(calls.find((c) => c.method === 'POST' && c.url === '/v1/org/microsoft/sites')?.body).toEqual({ site_url: 'https://contoso.sharepoint.com/sites/legal' });
  });

  it('a refused site add shows the reason in words', async () => {
    stubFetch(({ method, url }) => {
      if (method === 'GET' && url === '/v1/org/microsoft') return { body: statusOf({ connection: connection({ sites: [] }) }) };
      if (method === 'POST' && url === '/v1/org/microsoft/sites') return { status: 409, body: { error: { code: 'CONFLICT', message: 'x', details: { reason: 'site_not_found' } } } };
      return undefined;
    });
    const go = renderPanel();
    fireEvent.change(await screen.findByTestId('microsoft-site-url'), { target: { value: 'https://contoso.sharepoint.com/sites/nope' } });
    fireEvent.click(screen.getByTestId('microsoft-site-add'));
    expect(await screen.findByTestId('microsoft-error')).toHaveTextContent(W.reasons['site_not_found'] as string);
    expect(go).not.toHaveBeenCalled();
  });

  it('Remove confirms, DELETEs, offers the Microsoft sign-in and shows manual_removal if skipped', async () => {
    const calls = stubFetch(({ method, url }) => {
      if (method === 'GET' && url === '/v1/org/microsoft') return { body: statusOf() };
      if (method === 'DELETE' && url === '/v1/org/microsoft/sites/site-1') {
        return { body: { revoked: true, sign_in_url: 'https://login.microsoftonline.com/authorize?remove=1', manual_removal: 'In SharePoint admin, remove the Aramo app permission from Contracts.' } };
      }
      return undefined;
    });
    const go = renderPanel();
    fireEvent.click(await screen.findByTestId('microsoft-site-remove-site-1'));
    const dialog = await screen.findByTestId('microsoft-confirm');
    expect(dialog).toHaveTextContent(W.remove_site_confirm_title('Contracts'));
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    fireEvent.click(screen.getByTestId('microsoft-confirm-yes'));
    const removed = await screen.findByTestId('microsoft-site-removed');
    expect(removed).toHaveTextContent(W.site_removed_title('Contracts'));
    expect(within(removed).getByTestId('microsoft-manual-removal')).toHaveTextContent('In SharePoint admin, remove the Aramo app permission from Contracts.');
    expect(go).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('microsoft-site-remove-sign-in'));
    expect(go).toHaveBeenCalledWith('https://login.microsoftonline.com/authorize?remove=1');
  });

  it('Remove → Cancel does nothing', async () => {
    const calls = stubFetch(({ url }) => (url === '/v1/org/microsoft' ? { body: statusOf() } : undefined));
    renderPanel();
    fireEvent.click(await screen.findByTestId('microsoft-site-remove-site-1'));
    fireEvent.click(await screen.findByRole('button', { name: W.cancel }));
    await waitFor(() => expect(screen.queryByTestId('microsoft-confirm')).toBeNull());
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it('Disconnect confirms, POSTs /disconnect and shows the manual_removal text', async () => {
    let revoked = false;
    const calls = stubFetch(({ method, url }) => {
      if (method === 'GET' && url === '/v1/org/microsoft') return { body: statusOf({ connection: revoked ? connection({ status: 'REVOKED' }) : connection() }) };
      if (method === 'POST' && url === '/v1/org/microsoft/disconnect') {
        revoked = true;
        return { body: { status: 'REVOKED', manual_removal: 'In Microsoft Entra admin center, Enterprise applications, delete Aramo.' } };
      }
      return undefined;
    });
    renderPanel();
    fireEvent.click(await screen.findByTestId('microsoft-disconnect'));
    expect(await screen.findByTestId('microsoft-confirm')).toHaveTextContent(W.disconnect_confirm_title);
    fireEvent.click(screen.getByTestId('microsoft-confirm-yes'));
    const done = await screen.findByTestId('microsoft-disconnected');
    expect(within(done).getByTestId('microsoft-manual-removal')).toHaveTextContent('In Microsoft Entra admin center, Enterprise applications, delete Aramo.');
    await waitFor(() => expect(screen.getByTestId('microsoft-status')).toHaveTextContent(W.status.REVOKED));
    expect(calls.filter((c) => c.method === 'POST' && c.url === '/v1/org/microsoft/disconnect')).toHaveLength(1);
    // After REVOKED the admin may connect again; products and SharePoint sites hide.
    expect(screen.getByTestId('microsoft-connect')).toHaveTextContent(W.connect);
    expect(screen.queryByTestId('microsoft-products')).toBeNull();
  });

  it('returning from Microsoft: shows the one-time notice, strips the parameters, reads status from GET', async () => {
    const calls = stubFetch(({ url }) => (url === '/v1/org/microsoft' ? { body: statusOf() } : undefined));
    renderPanel(vi.fn(), '/org/microsoft?microsoft=connected&tab=1');
    expect(await screen.findByTestId('microsoft-notice')).toHaveTextContent(W.returned.connected);
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/org/microsoft?tab=1'));
    expect(calls.filter((c) => c.url === '/v1/org/microsoft')).toHaveLength(1);
  });

  it('returning with an error shows the reason’s words', async () => {
    stubFetch(({ url }) => (url === '/v1/org/microsoft' ? { body: statusOf({ connection: null }) } : undefined));
    renderPanel(vi.fn(), '/sign/settings/integrations?microsoft=error&reason=tenant_mismatch');
    expect(await screen.findByTestId('microsoft-notice')).toHaveTextContent(W.reasons['tenant_mismatch'] as string);
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/^\/sign\/settings\/integrations$/));
  });

  it('a failed status read offers Try again', async () => {
    let fail = true;
    stubFetch(({ url }) => (url === '/v1/org/microsoft' ? (fail ? { status: 500, body: { error: { code: 'X', message: 'boom' } } } : { body: statusOf() }) : undefined));
    renderPanel();
    expect(await screen.findByTestId('microsoft-load-error')).toHaveTextContent(W.load_failed);
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: W.retry }));
    expect(await screen.findByTestId('microsoft-status')).toHaveTextContent(W.status.CONNECTED);
  });
});

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CloudApi, CloudProviderRow } from '../cloud-storage-api';

// SIGN-FREE-PARITY-1 S6 (FP-R7) — Settings → Connected storage and "Save to …" on a completed
// envelope (the wizard's cloud picker: CloudPicker.spec.tsx, A3). Shown only while the server
// offers a provider (sender context cloud_storage).

const toast = vi.fn();
let ctx: Record<string, unknown> = { cloud_storage: ['google_drive', 'box'] };
vi.mock('../workspace', () => ({ useWorkspace: () => ({ base: '/personal', ctx, toast }) }));

import { CloudExportButton, CloudStorageSection } from './CloudStorage';

const GOOGLE: CloudProviderRow = { provider: 'google_drive', label: 'Google Drive', connected: false, account_label: null, connected_at: null, folder_choice: false };
const BOX: CloudProviderRow = { provider: 'box', label: 'Box', connected: true, account_label: 'me@example.com', connected_at: '2026-11-20T10:00:00Z', folder_choice: true };

function fakeApi(over: Partial<CloudApi> = {}): CloudApi & Record<string, ReturnType<typeof vi.fn>> {
  return {
    list: vi.fn(async () => [GOOGLE, BOX]),
    connect: vi.fn(async () => ({ authorize_url: 'https://accounts.example/authorize?x=1' })),
    disconnect: vi.fn(async () => undefined),
    items: vi.fn(async () => ({ items: [{ id: 'f1', name: 'HR', kind: 'folder', mime_type: null, size: null, modified_at: null }, { id: 'p1', name: 'Offer.pdf', kind: 'file', mime_type: 'application/pdf', size: 2048, modified_at: null }], next_cursor: null })),
    importFile: vi.fn(async () => ({ id: 'doc', revision: 3 })),
    exportExecuted: vi.fn(async () => ({ provider: 'box', folder: { id: '7', name: 'Aramo Sign' }, saved: [{ name: 'Offer (signed).pdf', web_url: null, replaced: false }] })),
    copies: vi.fn(async () => ({ providers: [] })),
    ...over,
  } as never;
}

function Where() {
  const l = useLocation();
  return <span data-testid="where">{`${l.pathname}${l.search}`}</span>;
}

function at(path: string, el: JSX.Element) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route
          path="*"
          element={
            <>
              {el}
              <Where />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  vi.clearAllMocks();
  ctx = { cloud_storage: ['google_drive', 'box'] };
});

describe('Settings → Connected storage', () => {
  it('lists the offered providers; Connect goes to the provider with this page as the return', async () => {
    const api = fakeApi();
    const go = vi.fn();
    at('/personal/settings/storage', <CloudStorageSection api={api} go={go} />);
    expect(await screen.findByTestId('cloud-row-box')).toHaveTextContent('me@example.com');
    expect(screen.getByTestId('cloud-row-google_drive')).toHaveTextContent('Not connected');
    fireEvent.click(screen.getByTestId('cloud-connect-google_drive'));
    await waitFor(() => expect(go).toHaveBeenCalledWith('https://accounts.example/authorize?x=1'));
    expect(api.connect).toHaveBeenCalledWith('google_drive', '/personal/settings/storage');
  });

  it('Disconnect asks first, then disconnects and reloads', async () => {
    const api = fakeApi();
    at('/personal/settings/storage', <CloudStorageSection api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect Box' }));
    expect(api.disconnect).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('cloud-disconnect-confirm'));
    await waitFor(() => expect(api.disconnect).toHaveBeenCalledWith('box'));
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
  });

  it('shows the connect result once and removes it from the address', async () => {
    at('/personal/settings/storage?cloud_storage=connected&provider=box', <CloudStorageSection api={fakeApi()} />);
    expect(await screen.findByTestId('cloud-connect-notice')).toHaveTextContent('Box is connected.');
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/^\/personal\/settings\/storage$/));
  });
});

describe('Envelope detail → Save to …', () => {
  it('saves to the "Aramo Sign" folder by default and says where', async () => {
    const api = fakeApi();
    at('/personal/envelopes/e1', <CloudExportButton envelopeId="e1" api={api} />);
    fireEvent.click(screen.getByTestId('save-to-cloud'));
    fireEvent.click(await screen.findByTestId('cloud-open-box'));
    fireEvent.click(await screen.findByTestId('cloud-save-default'));
    await waitFor(() => expect(api.exportExecuted).toHaveBeenCalledWith('e1', 'box', undefined));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Saved to Box in “Aramo Sign”.'));
  });

  it('a provider with folder choice can save into a chosen folder', async () => {
    const api = fakeApi();
    at('/personal/envelopes/e1', <CloudExportButton envelopeId="e1" api={api} />);
    fireEvent.click(screen.getByTestId('save-to-cloud'));
    fireEvent.click(await screen.findByTestId('cloud-open-box'));
    fireEvent.click(await screen.findByTestId('cloud-choose-folder'));
    fireEvent.click(await screen.findByTestId('cloud-item-f1'));
    fireEvent.click(await screen.findByTestId('cloud-save-here'));
    await waitFor(() => expect(api.exportExecuted).toHaveBeenCalledWith('e1', 'box', 'f1'));
  });

  it('is hidden while no provider is offered', () => {
    ctx = {};
    at('/personal/envelopes/e1', <CloudExportButton envelopeId="e1" api={fakeApi()} />);
    expect(screen.queryByTestId('save-to-cloud')).toBeNull();
  });
});

// SIGN-FREE-PARITY-1 A6 — save back and one copy per agreement.
describe('A6 — saved copies on the agreement page', () => {
  const SAVED = { provider: 'box' as const, label: 'Box', saved: { saved_at: '2026-12-12T12:00:00Z', web_url: 'https://app.box.com/file/9', files: 1, saved_by: 'AUTO' as const }, auto_save: null, reason: null };

  it('shows "Saved to Box · Open" and the save button reads "Update in Box"; saving again says Updated', async () => {
    const api = fakeApi({
      copies: vi.fn(async () => ({ providers: [SAVED] })) as never,
      exportExecuted: vi.fn(async () => ({ provider: 'box', folder: { id: '7', name: 'Aramo Sign' }, saved: [{ name: 'Offer (signed).pdf', web_url: null, replaced: true }] })) as never,
    });
    at('/personal/envelopes/e1', <CloudExportButton envelopeId="e1" api={api} />);
    const line = await screen.findByTestId('cloud-copy-box');
    expect(line).toHaveTextContent('Saved to Box · Open');
    expect(screen.getByRole('link', { name: 'Open' })).toHaveAttribute('href', 'https://app.box.com/file/9');
    fireEvent.click(screen.getByTestId('save-to-cloud'));
    fireEvent.click(await screen.findByTestId('cloud-open-box'));
    expect(await screen.findByTestId('cloud-save-default')).toHaveTextContent('Update in Box');
    fireEvent.click(screen.getByTestId('cloud-save-default'));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Updated in Box in “Aramo Sign”.'));
    await waitFor(() => expect(api.copies).toHaveBeenCalledTimes(2));
  });

  it('a pending or failed auto-save shows its line', async () => {
    const api = fakeApi({
      copies: vi.fn(async () => ({
        providers: [
          { provider: 'google_drive', label: 'Google Drive', saved: null, auto_save: 'failed', reason: 'cloud_reconnect_required' },
          { provider: 'box', label: 'Box', saved: null, auto_save: 'pending', reason: null },
        ],
      })) as never,
    });
    at('/personal/envelopes/e1', <CloudExportButton envelopeId="e1" api={api} />);
    expect(await screen.findByTestId('cloud-copy-google_drive')).toHaveTextContent('Couldn’t save to Google Drive. Connect it again, then use Save to…');
    expect(screen.getByTestId('cloud-copy-box')).toHaveTextContent('Saving to Box…');
  });
});

describe('A6 R-3 — Settings → the save-back switch', () => {
  it('shows the stored value (default on) and saves a change', async () => {
    const settingsApi = { settings: vi.fn(async () => ({ date_format: 'MM/DD/YYYY', default_field_size: 'M' })), updateSettings: vi.fn(async () => ({ date_format: 'MM/DD/YYYY', default_field_size: 'M', cloud_save_back: false })) };
    at('/personal/settings/storage', <CloudStorageSection api={fakeApi()} settingsApi={settingsApi} />);
    const row = await screen.findByTestId('cloud-save-back');
    expect(row).toHaveTextContent('Save signed copies back to the cloud storage the document came from');
    const box = row.querySelector('input') as HTMLInputElement;
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    await waitFor(() => expect(settingsApi.updateSettings).toHaveBeenCalledWith({ cloud_save_back: false }));
    expect(box.checked).toBe(false);
  });
});

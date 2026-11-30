// WEB-DELETED-1 Amendment A1 (LOCKED) — UAT FP7-10 / FP7-08 in the app: the Folders sheet shows the
// result of make / rename IN the open sheet (the toast renders behind the sheet's Modal), with the
// shared wording, and the name field shows the same length help as the web.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { FOLDER_COPY } from '@aramo/sign-client';

import type { AppServices } from '../../../app/services';
import { ServicesProvider } from '../../../app/ServicesContext';
import { ManageFoldersSheet } from '../FolderSheets';

jest.setTimeout(30_000);
const WAIT = { timeout: 10_000 } as const;

const F1 = { id: 'f0000000-0000-4000-8000-000000000001', name: 'Leases', created_at: '', updated_at: '', sender_items: 0, recipient_items: 0 };

function renderSheet(call: jest.Mock) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const services = { workspace: { call } } as unknown as AppServices;
  return render(
    <ServicesProvider services={services}>
      <QueryClientProvider client={qc}>
        <ManageFoldersSheet visible onClose={jest.fn()} />
      </QueryClientProvider>
    </ServicesProvider>,
  );
}

describe('Folders sheet (WEB-DELETED-1 A1)', () => {
  it('shows "Folder made" and "Folder renamed" inside the open sheet', async () => {
    const call = jest.fn(async (path: string, method: string) => {
      if (path === '/v1/sign/folders' && method === 'get') return { items: [F1] };
      if (path === '/v1/sign/folders' && method === 'post') return { ...F1, id: 'f2', name: 'Offers' };
      if (path === '/v1/sign/folders/{id}' && method === 'patch') return { ...F1, name: 'Leases 2026' };
      throw new Error(`unexpected ${method} ${path}`);
    });
    renderSheet(call);
    await screen.findByTestId(`folder-row-${F1.id}`, undefined, WAIT);
    fireEvent.changeText(screen.getByTestId('folder-new-name'), 'Offers');
    await act(async () => {
      fireEvent.press(screen.getByTestId('folder-new'));
    });
    expect(await screen.findByTestId('manage-folders-status', undefined, WAIT)).toHaveTextContent(FOLDER_COPY.made);
    fireEvent.press(screen.getByTestId(`folder-rename-${F1.id}`));
    fireEvent.changeText(screen.getByTestId('folder-rename-input'), 'Leases 2026');
    await act(async () => {
      fireEvent.press(screen.getByTestId('folder-rename-save'));
    });
    expect(await screen.findByTestId('manage-folders-status', undefined, WAIT)).toHaveTextContent(FOLDER_COPY.renamed);
  });

  it('the name field shows the same length help as the web', async () => {
    const call = jest.fn(async () => ({ items: [] }));
    renderSheet(call);
    expect(await screen.findByTestId('folder-new-name-help', undefined, WAIT)).toHaveTextContent('Up to 60 characters.');
  });
});

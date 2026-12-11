import { ApiError } from '@aramo/fe-foundation';
import { MAX_PDF_BYTES, type CloudPick } from '@aramo/sign-client';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CloudApi, CloudItem, CloudProviderRow } from '../cloud-storage-api';

// SIGN-FREE-PARITY-1 A3 §4 / §7 — the wizard's cloud picker: provider buttons with no provider
// step, Recent / folders / Shared, multi-select across folders, double-click to add one file,
// the size limits and the 10-file cap, Reconnect, and imports one call each in order.

let ctx: Record<string, unknown> = { cloud_storage: ['google_drive', 'box'] };
vi.mock('../workspace', () => ({ useWorkspace: () => ({ base: '/personal', ctx, toast: vi.fn() }) }));

import { CloudImportRows, CloudSourceButtons, useCloudImports } from './CloudPicker';

const GOOGLE: CloudProviderRow = { provider: 'google_drive', label: 'Google Drive', connected: true, account_label: 'priya@northwind.example', connected_at: '2026-12-01T00:00:00Z', folder_choice: false };
const BOX: CloudProviderRow = { provider: 'box', label: 'Box', connected: false, account_label: null, connected_at: null, folder_choice: true };

const file = (id: string, name: string, size = 2048): CloudItem => ({ id, name, kind: 'file', mime_type: null, size, modified_at: '2026-12-01T10:00:00Z' });
const folder = (id: string, name: string): CloudItem => ({ id, name, kind: 'folder', mime_type: null, size: null, modified_at: null });

const LISTINGS: Record<string, CloudItem[]> = {
  recent: [file('r1', 'Offer.pdf'), file('r2', 'NDA.docx'), file('big', 'Scan.pdf', MAX_PDF_BYTES + 1)],
  root: [folder('f1', 'Contracts'), file('p0', 'Root.pdf')],
  f1: [file('c1', 'MSA.pdf'), file('c2', 'SOW.pdf')],
};

function fakeApi(over: Partial<CloudApi> = {}): CloudApi & Record<string, ReturnType<typeof vi.fn>> {
  return {
    list: vi.fn(async () => [GOOGLE, BOX]),
    connect: vi.fn(async () => ({ authorize_url: 'https://accounts.example/authorize' })),
    disconnect: vi.fn(async () => undefined),
    items: vi.fn(async (_p: string, q: { folder_id?: string | null; view?: string | null }) => ({
      items: q.view === 'recent' ? LISTINGS['recent'] : q.folder_id ? (LISTINGS[q.folder_id] ?? []) : LISTINGS['root'],
      next_cursor: null,
    })),
    importFile: vi.fn(async (_e: string, _p: string, id: string) => ({ id: `doc-${id}`, revision: 1 })),
    exportExecuted: vi.fn(),
    ...over,
  } as never;
}

function mount(el: JSX.Element) {
  return render(<MemoryRouter initialEntries={['/personal/envelopes/new']}>{el}</MemoryRouter>);
}

afterEach(() => {
  vi.clearAllMocks();
  window.sessionStorage.clear();
  ctx = { cloud_storage: ['google_drive', 'box'] };
});

describe('Add documents → provider buttons', () => {
  it('nothing renders while no provider is offered', () => {
    ctx = { cloud_storage: [] };
    mount(<CloudSourceButtons onAdd={vi.fn()} api={fakeApi()} />);
    expect(screen.queryByTestId('cloud-source-google_drive')).toBeNull();
  });

  it('a connected provider opens the picker directly on Recent (no provider step)', async () => {
    const api = fakeApi();
    mount(<CloudSourceButtons onAdd={vi.fn()} api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add from Google Drive' }));
    expect(await screen.findByTestId('cloud-picker')).toBeInTheDocument();
    expect(screen.getByText('Connected as priya@northwind.example')).toBeInTheDocument();
    await waitFor(() => expect(api.items).toHaveBeenCalledWith('google_drive', expect.objectContaining({ view: 'recent', folder_id: null, q: null })));
    expect(await screen.findByTestId('cloud-row-r1')).toBeInTheDocument();
  });

  it('a provider not connected says Connect and starts the connect back to this page', async () => {
    const api = fakeApi();
    const go = vi.fn();
    mount(<CloudSourceButtons onAdd={vi.fn()} api={api} go={go} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Connect Box' }));
    await waitFor(() => expect(api.connect).toHaveBeenCalledWith('box', '/personal/envelopes/new'));
    expect(go).toHaveBeenCalledWith('https://accounts.example/authorize');
  });
});

describe('the picker', () => {
  async function openDrive(api = fakeApi(), onAdd = vi.fn(), firstRow = 'r1') {
    mount(<CloudSourceButtons onAdd={onAdd} api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add from Google Drive' }));
    await screen.findByTestId(`cloud-row-${firstRow}`);
    return { api, onAdd };
  }

  it('double-click on a file adds that file at once', async () => {
    const { onAdd } = await openDrive();
    fireEvent.doubleClick(screen.getByTestId('cloud-row-r1'));
    expect(onAdd).toHaveBeenCalledWith('google_drive', [{ id: 'r1', name: 'Offer.pdf', size: 2048 }]);
  });

  it('ticks files across folders and adds them together', async () => {
    const { api, onAdd } = await openDrive();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Offer.pdf' }));
    fireEvent.click(screen.getByRole('button', { name: /^My Drive/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Open folder Contracts' }));
    await waitFor(() => expect(api.items).toHaveBeenLastCalledWith('google_drive', expect.objectContaining({ folder_id: 'f1', view: null })));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select MSA.pdf' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select SOW.pdf' }));
    expect(screen.getByTestId('cloud-picker-selection')).toHaveTextContent('3 selected');
    fireEvent.click(screen.getByTestId('cloud-picker-add'));
    expect(onAdd).toHaveBeenCalledWith('google_drive', [
      { id: 'r1', name: 'Offer.pdf', size: 2048 },
      { id: 'c1', name: 'MSA.pdf', size: 2048 },
      { id: 'c2', name: 'SOW.pdf', size: 2048 },
    ]);
  });

  it('a file over its limit cannot be ticked and says why; Word is marked converted', async () => {
    await openDrive();
    const big = screen.getByTestId('cloud-row-big');
    expect(within(big).getByRole('checkbox')).toBeDisabled();
    expect(big).toHaveTextContent('Over 25 MB');
    expect(screen.getByTestId('cloud-row-r2')).toHaveTextContent('Converted to PDF');
  });

  it('the 11th file is refused with the cap notice', async () => {
    const many = Array.from({ length: 11 }, (_, i) => file(`m${i}`, `m${i}.pdf`));
    await openDrive(fakeApi({ items: vi.fn(async () => ({ items: many, next_cursor: null })) } as never), vi.fn(), 'm0');
    for (const f of many.slice(0, 10)) fireEvent.click(screen.getByTestId(`cloud-row-${f.id}`).querySelector('input[type="checkbox"]') as Element);
    fireEvent.click(screen.getByTestId('cloud-row-m10').querySelector('button[data-cpick-row]') as Element);
    expect(screen.getByRole('status')).toHaveTextContent('Up to 10 files at a time');
    expect(screen.getByTestId('cloud-picker-selection')).toHaveTextContent('10 selected');
  });

  it('Enter adds the ticked files', async () => {
    const { onAdd } = await openDrive();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Offer.pdf' }));
    fireEvent.keyDown(screen.getByTestId('cloud-picker'), { key: 'Enter' });
    expect(onAdd).toHaveBeenCalledWith('google_drive', [{ id: 'r1', name: 'Offer.pdf', size: 2048 }]);
  });

  it('a revoked grant shows Reconnect, which starts the connect', async () => {
    const api = fakeApi({ items: vi.fn(async () => Promise.reject(new ApiError(409, 'x', 'INVALID_REQUEST', { reason: 'cloud_reconnect_required' }))) } as never);
    mount(<CloudSourceButtons onAdd={vi.fn()} api={api} go={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add from Google Drive' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Google Drive needs to be connected again');
    fireEvent.click(screen.getByTestId('cloud-picker-reconnect'));
    await waitFor(() => expect(api.connect).toHaveBeenCalledWith('google_drive', '/personal/envelopes/new'));
  });

  it('search as you type lists matches across the drive', async () => {
    const { api } = await openDrive();
    fireEvent.change(screen.getByTestId('cloud-picker-search'), { target: { value: 'nda' } });
    await waitFor(() => expect(api.items).toHaveBeenLastCalledWith('google_drive', expect.objectContaining({ q: 'nda', folder_id: null, view: null })));
  });

  it('a provider without Recent (Box) has no Recent and opens on its top folder', async () => {
    ctx = { cloud_storage: ['box'] };
    const api = fakeApi({ list: vi.fn(async () => [{ ...BOX, connected: true, account_label: 'me@box.example' }]) } as never);
    mount(<CloudSourceButtons onAdd={vi.fn()} api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add from Box' }));
    await waitFor(() => expect(api.items).toHaveBeenCalledWith('box', expect.objectContaining({ view: null, folder_id: null })));
    expect(screen.queryByRole('button', { name: /Recent/ })).toBeNull();
  });
});

describe('imports (A3 §4.8)', () => {
  function Harness({ api, picks, onImported }: { api: CloudApi; picks: CloudPick[]; onImported: (u: unknown, n: string) => void }) {
    const c = useCloudImports({ envelopeId: 'e1', onImported, api });
    return (
      <>
        <button onClick={() => void c.run('google_drive', picks)}>go</button>
        <CloudImportRows rows={c.rows} onDismiss={c.dismiss} />
        <span data-testid="meta">{c.originOf('doc-a') ?? ''}</span>
      </>
    );
  }

  it('one call per file in order; a failure stays with Remove and the others still import', async () => {
    const api = fakeApi({
      importFile: vi.fn(async (_e: string, _p: string, id: string) => (id === 'b' ? Promise.reject(new ApiError(413, 'x', 'VALIDATION_ERROR', { reason: 'cloud_file_too_large' })) : { id: `doc-${id}`, revision: 1 })),
    } as never);
    const onImported = vi.fn();
    const picks = [
      { id: 'a', name: 'A.docx', size: 90112 },
      { id: 'b', name: 'B.pdf', size: 10 },
      { id: 'c', name: 'C.pdf', size: 10 },
    ];
    render(<Harness api={api} picks={picks} onImported={onImported} />);
    await act(async () => {
      fireEvent.click(screen.getByText('go'));
    });
    await waitFor(() => expect(api.importFile).toHaveBeenCalledTimes(3));
    expect(api.importFile.mock.calls.map((c) => c[2])).toEqual(['a', 'b', 'c']);
    expect(onImported.mock.calls.map((c) => c[1])).toEqual(['A.docx', 'C.pdf']);
    expect(await screen.findByTestId('cloud-import-failed')).toHaveTextContent('B.pdf');
    expect(screen.getByTestId('meta')).toHaveTextContent('From Google Drive · 88 KB · Converted from Word');
    fireEvent.click(screen.getByRole('button', { name: 'Remove B.pdf' }));
    expect(screen.queryByTestId('cloud-import-failed')).toBeNull();
  });
});

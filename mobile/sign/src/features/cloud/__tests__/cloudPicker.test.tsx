// SIGN-FREE-PARITY-1 A3 §5 / §7 (App) — the cloud picker in New envelope → Documents: tiles
// only for the providers the server offers; tile → file → Add imports one file; several files
// import one call each, in the order chosen; a refused file keeps its row and the others still
// import; the 10-file cap; the rows' accessibility labels; Reconnect; Connect; nothing renders
// when nothing is offered.
import { CLOUD_PICKER_COPY, type CloudPickerItem } from '@aramo/sign-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { useSyncExternalStore } from 'react';

import type { AppServices } from '../../../app/services';
import { ServicesProvider } from '../../../app/ServicesContext';
import { createWorkspaceClient } from '../../../api/workspaceClient';
import { DocumentsStep } from '../../../screens/send/DocumentsStep';
import { createDraftStore } from '../../../state/draftStore';
import { createEncryptedStore } from '../../../state/encryptedStore';
import { memoryFiles, memoryKv, nodeAesGcm, recordingFetch, type RecordedRequest } from '../../../testing/fakes';
import { createDocumentBytesStore } from '../../send/documentBytes';
import { fakeSenderServer } from '../../send/__tests__/fakeSenderServer';
import { createSenderApi } from '../../send/senderApi';
import { CLOUD_NEEDS_CONNECTION, SendFlowController } from '../../send/sendFlowController';
import { cloudRowLabel, forgetCloudPlaces, listCloudItems, spokenAge } from '../cloudPickerModel';
import type { OpenAuthSession } from '../cloudStorage';

jest.setTimeout(30_000);
jest.mock('react-native-pdf', () => 'Pdf');
jest.mock('../../send/photos', () => ({ pickPhotosToPdf: jest.fn() }));
jest.mock('../../send/sources', () => ({ scanToPdf: jest.fn(), pickPdf: jest.fn() }));

const PDF = new Uint8Array(Buffer.from('%PDF-1.4\n%%EOF\n', 'latin1'));
const MB = 1024 * 1024;
const NOW = Date.parse('2026-12-11T12:00:00Z');
const file = (id: string, name: string, size = 120_000, modified = '2026-12-08T09:00:00Z'): CloudPickerItem => ({
  id,
  name,
  kind: 'file',
  mime_type: 'application/pdf',
  size,
  modified_at: modified,
});
const folder = (id: string, name: string): CloudPickerItem => ({ id, name, kind: 'folder', mime_type: null, size: null, modified_at: '2026-12-01T09:00:00Z' });

const GDRIVE = { provider: 'google_drive', label: 'Google Drive', connected: true, account_label: 'priya@northwind.example', connected_at: '2026-12-01T10:00:00Z', folder_choice: false };
const BOX = { provider: 'box', label: 'Box', connected: true, account_label: 'priya@northwind.example', connected_at: '2026-12-01T10:00:00Z', folder_choice: true };

interface Listing {
  readonly offered: string[];
  readonly connected?: boolean;
  readonly word?: boolean;
  /** Items by "view:recent" / "view:shared" / "root" / "folder:<id>" / "q:<text>". */
  readonly items: Record<string, CloudPickerItem[]>;
  readonly itemsStatus?: { readonly status: number; readonly reason: string };
}

function cloudServer(l: Listing) {
  let connected = l.connected ?? true;
  let itemsStatus = l.itemsStatus ?? null;
  const responder = (r: RecordedRequest) => {
    const url = new URL(r.url);
    const path = url.pathname;
    if (path === '/v1/sign/sender/context') return { status: 200, body: { cloud_storage: l.offered, word_conversion_enabled: l.word === true } };
    if (path === '/v1/sign/sender/cloud-storage') {
      return { status: 200, body: { providers: [{ ...GDRIVE, connected, account_label: connected ? GDRIVE.account_label : null }, BOX] } };
    }
    if (path.endsWith('/connect')) {
      connected = true;
      itemsStatus = null;
      return { status: 201, body: { authorize_url: 'https://accounts.google.com/o/oauth2/v2/auth?x=1' } };
    }
    if (path.endsWith('/items')) {
      if (itemsStatus) return { status: itemsStatus.status, body: { error: { code: 'CONFLICT', message: 'x', details: { reason: itemsStatus.reason } } } };
      const p = url.searchParams;
      const key = p.get('q') ? `q:${p.get('q')}` : p.get('folder_id') ? `folder:${p.get('folder_id')}` : p.get('view') ? `view:${p.get('view')}` : 'root';
      return { status: 200, body: { items: l.items[key] ?? [], next_cursor: null } };
    }
    return { status: 404, body: {} };
  };
  const net = recordingFetch(responder);
  const workspace = createWorkspaceClient({
    baseUrl: 'https://sign.aramo.ai',
    fetch: net.fetch,
    session: { getAccessToken: async () => 'access-1', refreshAccessToken: async () => null, sessionExpired: () => undefined },
  });
  return { net, workspace };
}

function controllerWith(opts: Parameters<typeof fakeSenderServer>[0] = {}) {
  const store = createEncryptedStore({ kv: memoryKv(), cipher: nodeAesGcm, files: memoryFiles() });
  const server = fakeSenderServer(opts);
  let n = 0;
  const c = new SendFlowController({
    drafts: createDraftStore(store),
    bytes: createDocumentBytesStore(store),
    api: createSenderApi(server.workspace),
    fetchSource: async () => PDF,
    isOnline: () => true,
    newId: () => `id-${String(++n).padStart(8, '0')}`,
    sleep: async () => undefined,
  });
  return { c, server };
}

function Harness({ c, onPicked, openAuth }: { readonly c: SendFlowController; readonly onPicked: () => void; readonly openAuth: OpenAuthSession }) {
  const state = useSyncExternalStore(c.subscribe, () => c.snapshot);
  return <DocumentsStep controller={c} state={state} limit={null} templatesEnabled={false} onPicked={onPicked} openAuth={openAuth} />;
}

let qc: QueryClient;
afterEach(() => qc?.clear());
beforeEach(() => forgetCloudPlaces());

async function setup(listing: Listing, serverOpts: Parameters<typeof fakeSenderServer>[0] = {}) {
  const cloud = cloudServer(listing);
  const { c, server } = controllerWith(serverOpts);
  await c.open();
  const onPicked = jest.fn();
  const openAuth = jest.fn<ReturnType<OpenAuthSession>, Parameters<OpenAuthSession>>(async () => ({
    type: 'success',
    url: 'aramosign://cloud-storage?cloud_storage=connected&provider=google_drive',
  }));
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  render(
    <ServicesProvider services={{ workspace: cloud.workspace } as unknown as AppServices}>
      <QueryClientProvider client={qc}>
        <Harness c={c} onPicked={onPicked} openAuth={openAuth} />
      </QueryClientProvider>
    </ServicesProvider>,
  );
  return { c, server, cloud, onPicked, openAuth };
}

const importCalls = (server: ReturnType<typeof fakeSenderServer>) =>
  server.calls.filter((r) => r.url.endsWith('/documents/cloud-import')).map((r) => r.body?.['file_id']);

describe('A3 §5.1 — the tiles', () => {
  it('shows a tile only for the providers the server offers', async () => {
    await setup({ offered: ['google_drive'], items: {} });
    expect(await screen.findByTestId('add-source-cloud-google_drive')).toBeTruthy();
    expect(screen.getByLabelText('Google Drive')).toBeTruthy();
    expect(screen.queryByTestId('add-source-cloud-box')).toBeNull();
    // The device sources are still there.
    expect(screen.getByLabelText('Files')).toBeTruthy();
  });

  it('nothing renders when nothing is offered', async () => {
    const { cloud } = await setup({ offered: [], items: {} });
    await act(async () => undefined);
    expect(screen.getByLabelText('Files')).toBeTruthy();
    expect(screen.queryByTestId('add-source-cloud-google_drive')).toBeNull();
    expect(screen.queryByTestId('add-source-cloud-box')).toBeNull();
    // Not even the connections list is read.
    expect(cloud.net.calls.some((r) => r.url.endsWith('/cloud-storage'))).toBe(false);
  });

  it('a provider not connected reads Connect: it connects, then opens the picker', async () => {
    const { openAuth } = await setup({ offered: ['google_drive'], connected: false, items: { 'view:recent': [file('f1', 'Contract.pdf')] } });
    const tile = await screen.findByLabelText('Connect Google Drive');
    expect(screen.getByText(CLOUD_PICKER_COPY.connect)).toBeTruthy();
    await act(async () => fireEvent.press(tile));
    expect(openAuth).toHaveBeenCalledWith('https://accounts.google.com/o/oauth2/v2/auth?x=1', 'aramosign://cloud-storage');
    expect(await screen.findByTestId('cloud-picker')).toBeTruthy();
    expect(await screen.findByText('Contract.pdf')).toBeTruthy();
  });
});

describe('A3 §5.2–§5.4 — picking and adding', () => {
  it('tile → file → Add imports one file (3 taps), and the document reads "From Google Drive · size"', async () => {
    const { c, server, cloud, onPicked } = await setup(
      { offered: ['google_drive'], items: { 'view:recent': [file('f1', 'Contract.pdf', 1.2 * MB)] } },
      { cloudFiles: { f1: 'Contract.pdf' } },
    );
    await act(async () => fireEvent.press(await screen.findByTestId('add-source-cloud-google_drive')));
    // Opens on Recent the first time, with who is connected.
    expect(await screen.findByText(CLOUD_PICKER_COPY.connected_as('priya@northwind.example'))).toBeTruthy();
    expect(screen.getByTestId('cloud-tab-recent').props.accessibilityState).toMatchObject({ selected: true });
    expect(cloud.net.calls.find((r) => r.url.includes('/items'))!.url).toContain('view=recent');
    await act(async () => fireEvent.press(await screen.findByTestId('cloud-item-f1')));
    expect(screen.getByText(CLOUD_PICKER_COPY.selected(1))).toBeTruthy();
    await act(async () => fireEvent.press(screen.getByTestId('cloud-add')));
    await waitFor(() => expect(onPicked).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('cloud-picker')).toBeNull();
    expect(importCalls(server)).toEqual(['f1']);
    expect(server.calls.find((r) => r.url.endsWith('/cloud-import'))!.body).toEqual({ provider: 'google_drive', file_id: 'f1' });
    const docs = c.snapshot.draft!.payload.documents;
    expect(docs.map((d) => [d.title, d.pendingUpload, d.serverId !== null])).toEqual([['Contract', null, true]]);
    expect(screen.getByText(/From Google Drive · 1\.2 MB/)).toBeTruthy();
  });

  it('several files across folders and views import one call each, in the order ticked', async () => {
    const { server, onPicked } = await setup(
      {
        offered: ['google_drive'],
        items: {
          'view:recent': [file('a', 'A.pdf'), file('b', 'B.pdf')],
          root: [folder('fold', 'Contracts'), file('r1', 'Root.pdf')],
          'folder:fold': [file('c', 'C.pdf')],
        },
      },
      { cloudFiles: { a: 'A.pdf', b: 'B.pdf', c: 'C.pdf' } },
    );
    await act(async () => fireEvent.press(await screen.findByTestId('add-source-cloud-google_drive')));
    await act(async () => fireEvent.press(await screen.findByTestId('cloud-item-b')));
    await act(async () => fireEvent.press(screen.getByTestId('cloud-tab-root')));
    await act(async () => fireEvent.press(await screen.findByTestId('cloud-item-fold')));
    // The folder path: My Drive › Contracts; tapping My Drive goes back.
    expect(screen.getByTestId('cloud-crumb-0')).toBeTruthy();
    expect(screen.getAllByText(CLOUD_PICKER_COPY.root('google_drive'))).toHaveLength(2);
    expect(screen.getByText('Contracts')).toBeTruthy();
    await act(async () => fireEvent.press(await screen.findByTestId('cloud-item-c')));
    await act(async () => fireEvent.press(screen.getByTestId('cloud-tab-recent')));
    await act(async () => fireEvent.press(await screen.findByTestId('cloud-item-a')));
    // The selection survived the moves.
    expect(screen.getByText(CLOUD_PICKER_COPY.selected(3))).toBeTruthy();
    expect(screen.getByText(CLOUD_PICKER_COPY.add_short(3))).toBeTruthy();
    await act(async () => fireEvent.press(screen.getByTestId('cloud-add')));
    await waitFor(() => expect(onPicked).toHaveBeenCalledTimes(1));
    expect(importCalls(server)).toEqual(['b', 'c', 'a']);
  });

  it('a refused file keeps its row with the server’s words and Remove; the others are added', async () => {
    const { c, server, onPicked } = await setup(
      { offered: ['google_drive'], items: { 'view:recent': [file('a', 'A.pdf'), file('b', 'B.pdf'), file('c', 'C.pdf')] } },
      { cloudFiles: { a: 'A.pdf', c: 'C.pdf' }, refuseCloudFiles: { b: { status: 404, reason: 'cloud_file_not_found' } } },
    );
    await act(async () => fireEvent.press(await screen.findByTestId('add-source-cloud-google_drive')));
    for (const id of ['a', 'b', 'c']) await act(async () => fireEvent.press(await screen.findByTestId(`cloud-item-${id}`)));
    await act(async () => fireEvent.press(screen.getByTestId('cloud-add')));
    await waitFor(() => expect(importCalls(server)).toEqual(['a', 'b', 'c']));
    await waitFor(() => expect(c.snapshot.draft!.payload.documents.map((d) => d.title)).toEqual(['A', 'C']));
    expect(await screen.findByText('That file is no longer there. Choose another file.')).toBeTruthy();
    expect(onPicked).not.toHaveBeenCalled();
    await act(async () => fireEvent.press(screen.getByTestId('cloud-row-remove-b')));
    expect(screen.queryByTestId('cloud-row-b')).toBeNull();
  });

  it('the 11th file cannot be ticked and the picker says so', async () => {
    const many = Array.from({ length: 11 }, (_, i) => file(`f${i}`, `File ${i}.pdf`));
    await setup({ offered: ['google_drive'], items: { 'view:recent': many } });
    await act(async () => fireEvent.press(await screen.findByTestId('add-source-cloud-google_drive')));
    await screen.findByTestId('cloud-item-f0');
    for (let i = 0; i < 11; i += 1) await act(async () => fireEvent.press(screen.getByTestId(`cloud-item-f${i}`)));
    expect(screen.getByText(CLOUD_PICKER_COPY.selected(10))).toBeTruthy();
    expect(screen.getByText(CLOUD_PICKER_COPY.cap)).toBeTruthy();
    expect(screen.queryByTestId('cloud-checked-f10')).toBeNull();
  });

  it('a file over its limit is greyed with the reason and cannot be ticked; Word shows Converted to PDF', async () => {
    const { cloud } = await setup({
      offered: ['google_drive'],
      word: true,
      items: { 'view:recent': [file('big', 'Big.pdf', 26 * MB), file('w', 'Offer.docx', 2 * MB)] },
    });
    await act(async () => fireEvent.press(await screen.findByTestId('add-source-cloud-google_drive')));
    const big = await screen.findByTestId('cloud-item-big');
    expect(big.props.accessibilityState).toMatchObject({ disabled: true, checked: false });
    expect(screen.getByText(CLOUD_PICKER_COPY.over_pdf_limit)).toBeTruthy();
    await act(async () => fireEvent.press(big));
    expect(screen.getByText(CLOUD_PICKER_COPY.hint_touch)).toBeTruthy();
    expect(screen.getByText(CLOUD_PICKER_COPY.converted)).toBeTruthy();
    // Word is listed only because the app uploads Word (the server converts it).
    expect(cloud.net.calls.find((r) => r.url.includes('/items'))!.url).toContain('include_word=1');
  });

  it('a revoked connection shows the Reconnect banner; Reconnect connects and lists again', async () => {
    const { openAuth } = await setup({
      offered: ['google_drive'],
      items: { 'view:recent': [file('f1', 'Contract.pdf')] },
      itemsStatus: { status: 409, reason: 'cloud_reconnect_required' },
    });
    await act(async () => fireEvent.press(await screen.findByTestId('add-source-cloud-google_drive')));
    expect(await screen.findByText(CLOUD_PICKER_COPY.reconnect_banner('google_drive'))).toBeTruthy();
    await act(async () => fireEvent.press(screen.getByTestId('cloud-reconnect-button')));
    expect(openAuth).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Contract.pdf')).toBeTruthy();
    expect(screen.queryByTestId('cloud-reconnect')).toBeNull();
  });

  it('opens where the user left it this app session', async () => {
    await setup({ offered: ['google_drive'], items: { 'view:recent': [], root: [file('r1', 'Root.pdf')] } });
    await act(async () => fireEvent.press(await screen.findByTestId('add-source-cloud-google_drive')));
    await act(async () => fireEvent.press(await screen.findByTestId('cloud-tab-root')));
    await act(async () => fireEvent.press(screen.getByTestId('cloud-picker-cancel')));
    expect(screen.queryByTestId('cloud-picker')).toBeNull();
    await act(async () => fireEvent.press(screen.getByTestId('add-documents')));
    await act(async () => fireEvent.press(await screen.findByTestId('add-source-cloud-google_drive')));
    expect((await screen.findByTestId('cloud-tab-root')).props.accessibilityState).toMatchObject({ selected: true });
    expect(await screen.findByText('Root.pdf')).toBeTruthy();
  });

  it('search runs after a pause and lists the matches', async () => {
    await setup({ offered: ['google_drive'], items: { 'view:recent': [], 'q:lease': [file('l1', 'Lease 2026.pdf')] } });
    await act(async () => fireEvent.press(await screen.findByTestId('add-source-cloud-google_drive')));
    fireEvent.changeText(await screen.findByTestId('cloud-search'), 'lease');
    expect(await screen.findByText('Lease 2026.pdf', {}, { timeout: 3000 })).toBeTruthy();
    expect(screen.getByText(CLOUD_PICKER_COPY.search_results)).toBeTruthy();
  });
});

describe('A3 §5.5 — accessibility', () => {
  it('a row says name, size, when it was modified and whether it is selected', () => {
    expect(cloudRowLabel(file('a', 'Contract.pdf', 1.2 * MB, '2026-12-08T09:00:00Z'), false, NOW)).toBe('Contract.pdf, 1.2 MB, modified 3 days ago, not selected');
    expect(cloudRowLabel(file('a', 'Contract.pdf', 1.2 * MB, '2026-12-08T09:00:00Z'), true, NOW)).toBe('Contract.pdf, 1.2 MB, modified 3 days ago, selected');
  });

  it('a disabled row says why; a Word row says it is converted; a folder says it opens', () => {
    expect(cloudRowLabel(file('b', 'Scan.pdf', 26 * MB, '2026-12-10T09:00:00Z'), false, NOW)).toBe('Scan.pdf, 26.0 MB, modified yesterday, can’t be added: Over 25 MB');
    expect(cloudRowLabel(file('w', 'Offer.docx', 88 * 1024, '2026-12-11T08:00:00Z'), false, NOW)).toBe('Offer.docx, 88 KB, modified today, Converted to PDF, not selected');
    expect(cloudRowLabel(folder('f', 'Contracts'), false, NOW)).toBe(CLOUD_PICKER_COPY.open_folder('Contracts'));
  });

  it('spoken ages', () => {
    expect(spokenAge(null, NOW)).toBe('');
    expect(spokenAge('2026-10-01T00:00:00Z', NOW)).toBe('2 months ago');
    expect(spokenAge('2024-11-01T00:00:00Z', NOW)).toBe('2 years ago');
  });

  it('rows are checkboxes with at least a 44 pt target', async () => {
    await setup({ offered: ['google_drive'], items: { 'view:recent': [file('f1', 'Contract.pdf', 1.2 * MB)] } });
    await act(async () => fireEvent.press(await screen.findByTestId('add-source-cloud-google_drive')));
    const row = await screen.findByTestId('cloud-item-f1');
    expect(row.props.accessibilityRole).toBe('checkbox');
    expect(row.props.accessibilityLabel).toMatch(/^Contract\.pdf, 1\.2 MB, modified .*, not selected$/);
    const flat = Object.assign({}, ...[row.props.style].flat(3).filter(Boolean));
    expect(flat.minHeight).toBeGreaterThanOrEqual(44);
  });
});

describe('the listing transport', () => {
  it('view at a tab’s top, folder_id inside a folder, q for a search; include_word only when asked', async () => {
    const { net, workspace } = cloudServer({ offered: ['google_drive'], items: {} });
    await listCloudItems(workspace, 'google_drive', { place: { tab: 'recent', path: [] }, q: '', includeWord: false });
    await listCloudItems(workspace, 'google_drive', { place: { tab: 'root', path: [] }, q: '', includeWord: true });
    await listCloudItems(workspace, 'google_drive', { place: { tab: 'shared', path: [{ id: 'x', name: 'X' }] }, q: '', includeWord: false, cursor: 'c2' });
    await listCloudItems(workspace, 'google_drive', { place: { tab: 'recent', path: [] }, q: ' lease ', includeWord: false });
    const qs = net.calls.map((r) => new URL(r.url).search);
    expect(qs).toEqual(['?view=recent', '?include_word=1', '?folder_id=x&cursor=c2', '?q=lease']);
  });
});

describe('SendFlowController.addCloudDocument', () => {
  it('creates the envelope first, imports with If-Match, and shows the attached-files notice', async () => {
    const { c, server } = controllerWith({ cloudFiles: { f1: 'Lease.pdf' }, attachmentsRemoved: 1 });
    await c.open();
    const out = await c.addCloudDocument({ provider: 'google_drive', fileId: 'f1', filename: 'Lease.pdf' });
    expect(out.ok).toBe(true);
    const paths = server.calls.map((r) => `${r.method} ${new URL(r.url).pathname.replace(/^\/v1\/sign\/sender\/envelopes/, '')}`);
    expect(paths[0]).toBe('POST ');
    const imp = server.calls.find((r) => r.url.endsWith('/cloud-import'))!;
    expect(imp.headers['If-Match']).toMatch(/^"[0-9a-f-]+\.\d+"$/);
    expect(imp.headers['Idempotency-Key']).toBeTruthy();
    expect(c.snapshot.notice).toMatch(/^Lease: /);
    expect(c.snapshot.draft!.payload.documents).toHaveLength(1);
  });

  it('offline: nothing is called and the row says to connect', async () => {
    const store = createEncryptedStore({ kv: memoryKv(), cipher: nodeAesGcm, files: memoryFiles() });
    const server = fakeSenderServer();
    const c = new SendFlowController({
      drafts: createDraftStore(store),
      bytes: createDocumentBytesStore(store),
      api: createSenderApi(server.workspace),
      fetchSource: async () => PDF,
      isOnline: () => false,
      newId: () => 'id-1',
    });
    await c.open();
    expect(await c.addCloudDocument({ provider: 'google_drive', fileId: 'f1', filename: 'Lease.pdf' })).toEqual({ ok: false, message: CLOUD_NEEDS_CONNECTION });
    expect(server.calls).toHaveLength(0);
  });
});

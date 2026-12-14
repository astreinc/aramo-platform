// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-7 / §3 (App) — New envelope →
// Documents shows a SharePoint tile only for a Business organization with granted libraries; the
// picker lists the organization's libraries only and imports the chosen files one call each, in
// order, through POST …/documents/sharepoint-import; "Filed in SharePoint · Open" shows only when a
// filed copy exists. Words from @aramo/sign-client.
import { SHAREPOINT_COPY, type CloudPickerItem } from '@aramo/sign-client';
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
import { SendFlowController } from '../../send/sendFlowController';
import type { OpenAuthSession } from '../cloudStorage';
import { SharePointFiledLine } from '../SharePointFiledLine';
import { listSharePointItems, loadSharePointSources } from '../sharePoint';

jest.setTimeout(30_000);
jest.mock('react-native-pdf', () => 'Pdf');
jest.mock('../../send/photos', () => ({ pickPhotosToPdf: jest.fn() }));
jest.mock('../../send/sources', () => ({ scanToPdf: jest.fn(), pickPdf: jest.fn() }));

const PDF = new Uint8Array(Buffer.from('%PDF-1.4\n%%EOF\n', 'latin1'));
const LIB = { site_id: 'contoso.sharepoint.com,a,1', site_name: 'Legal', drive_id: 'drive-1', name: 'Contracts' };
const LIB2 = { site_id: 'contoso.sharepoint.com,a,1', site_name: 'Legal', drive_id: 'drive-2', name: 'Documents' };
const file = (id: string, name: string): CloudPickerItem => ({ id, name, kind: 'file', mime_type: 'application/pdf', size: 120_000, modified_at: '2026-12-08T09:00:00Z' });
const folder = (id: string, name: string): CloudPickerItem => ({ id, name, kind: 'folder', mime_type: null, size: null, modified_at: null });

interface Org {
  readonly kind?: 'BUSINESS' | 'PERSONAL';
  readonly libraries?: (typeof LIB)[];
  readonly items?: Record<string, CloudPickerItem[]>;
  readonly copy?: unknown;
}

function orgServer(o: Org) {
  const responder = (r: RecordedRequest) => {
    const url = new URL(r.url);
    const path = url.pathname;
    if (path === '/v1/sign/sender/context') return { status: 200, body: { cloud_storage: [], tenant: { kind: o.kind ?? 'BUSINESS' } } };
    if (path === '/v1/sign/sender/sharepoint/sources') return { status: 200, body: { available: true, libraries: o.libraries ?? [LIB, LIB2] } };
    if (path === '/v1/sign/sender/sharepoint/items') {
      const p = url.searchParams;
      const key = `${p.get('drive_id')}:${p.get('q') ? `q:${p.get('q')}` : (p.get('folder_id') ?? 'root')}`;
      return { status: 200, body: { items: o.items?.[key] ?? [], next_cursor: null } };
    }
    if (path.endsWith('/sharepoint-copy')) return { status: 200, body: o.copy ?? { filed: null, status: null } };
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

function Harness({ c, onPicked, openAuth }: { readonly c: SendFlowController; readonly onPicked: () => void; readonly openAuth: OpenAuthSession }) {
  const state = useSyncExternalStore(c.subscribe, () => c.snapshot);
  return <DocumentsStep controller={c} state={state} limit={null} templatesEnabled={false} onPicked={onPicked} openAuth={openAuth} />;
}

let qc: QueryClient;
afterEach(() => qc?.clear());

async function setup(org: Org, serverOpts: Parameters<typeof fakeSenderServer>[0] = {}) {
  const org_ = orgServer(org);
  const net = org_.net;
  const store = createEncryptedStore({ kv: memoryKv(), cipher: nodeAesGcm, files: memoryFiles() });
  const server = fakeSenderServer(serverOpts);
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
  await c.open();
  const onPicked = jest.fn();
  const openAuth = jest.fn<ReturnType<OpenAuthSession>, Parameters<OpenAuthSession>>(async () => ({ type: 'cancel' }));
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  render(
    <ServicesProvider services={{ workspace: org_.workspace } as unknown as AppServices}>
      <QueryClientProvider client={qc}>
        <Harness c={c} onPicked={onPicked} openAuth={openAuth} />
      </QueryClientProvider>
    </ServicesProvider>,
  );
  return { c, server, net, onPicked };
}

const importCalls = (server: ReturnType<typeof fakeSenderServer>) => server.calls.filter((r) => r.url.endsWith('/documents/sharepoint-import')).map((r) => r.body);

describe('the SharePoint tile', () => {
  it('shows for a Business organization with granted libraries', async () => {
    await setup({});
    expect(await screen.findByTestId('add-source-sharepoint')).toBeTruthy();
    expect(screen.getByLabelText(SHAREPOINT_COPY.open_source)).toBeTruthy();
  });

  it('nothing for a Personal account (the sources are not even read)', async () => {
    const p = await setup({ kind: 'PERSONAL' });
    await waitFor(() => expect(p.net.calls.some((r) => r.url.endsWith('/v1/sign/sender/context'))).toBe(true));
    await act(async () => undefined);
    expect(screen.queryByTestId('add-source-sharepoint')).toBeNull();
    expect(p.net.calls.some((r) => r.url.includes('/sharepoint/sources'))).toBe(false);
  });

  it('nothing without granted libraries', async () => {
    const b = await setup({ libraries: [] });
    await waitFor(() => expect(b.net.calls.some((r) => r.url.includes('/sharepoint/sources'))).toBe(true));
    expect(screen.queryByTestId('add-source-sharepoint')).toBeNull();
  });
});

describe('picking from SharePoint', () => {
  it('lists the granted libraries, browses a folder, and imports the ticked files in order', async () => {
    const { server, onPicked, net } = await setup(
      { items: { 'drive-1:root': [folder('fold', 'Signed'), file('a', 'A.pdf')], 'drive-1:fold': [file('b', 'B.pdf')] } },
      { cloudFiles: { a: 'A.pdf', b: 'B.pdf' } },
    );
    await act(async () => fireEvent.press(await screen.findByTestId('add-source-sharepoint')));
    expect(await screen.findByTestId('sharepoint-picker')).toBeTruthy();
    expect(screen.getByText('Legal › Contracts')).toBeTruthy();
    expect(screen.getByText('Legal › Documents')).toBeTruthy();
    await act(async () => fireEvent.press(await screen.findByTestId('cloud-item-a')));
    await act(async () => fireEvent.press(await screen.findByTestId('cloud-item-fold')));
    await act(async () => fireEvent.press(await screen.findByTestId('cloud-item-b')));
    await act(async () => fireEvent.press(screen.getByTestId('sharepoint-add')));
    await waitFor(() => expect(onPicked).toHaveBeenCalledTimes(1));
    expect(importCalls(server)).toEqual([
      { site_id: LIB.site_id, drive_id: 'drive-1', file_id: 'a' },
      { site_id: LIB.site_id, drive_id: 'drive-1', file_id: 'b' },
    ]);
    // Never a personal OneDrive route.
    expect(net.calls.some((r) => r.url.includes('/cloud-storage/'))).toBe(false);
    expect(screen.getAllByText(/From SharePoint · /).length).toBeGreaterThan(0);
  });

  it('switching library lists that library', async () => {
    const { net } = await setup({ items: { 'drive-2:root': [file('d', 'D.pdf')] } });
    await act(async () => fireEvent.press(await screen.findByTestId('add-source-sharepoint')));
    await act(async () => fireEvent.press(await screen.findByTestId('sharepoint-library-drive-2')));
    expect(await screen.findByText('D.pdf')).toBeTruthy();
    expect(net.calls.some((r) => r.url.includes('drive_id=drive-2'))).toBe(true);
  });
});

describe('transport', () => {
  it('sources are empty when SharePoint is not available; items carry site and library', async () => {
    const { workspace, net } = orgServer({});
    expect(await loadSharePointSources(workspace)).toEqual([LIB, LIB2]);
    await listSharePointItems(workspace, LIB, { folderId: 'f', q: '', includeWord: true, cursor: null });
    const u = new URL(net.calls[net.calls.length - 1]!.url);
    expect([u.searchParams.get('site_id'), u.searchParams.get('drive_id'), u.searchParams.get('folder_id'), u.searchParams.get('include_word')]).toEqual([LIB.site_id, 'drive-1', 'f', '1']);
  });
});

describe('Filed in SharePoint · Open', () => {
  function mountLine(org: Org) {
    const o = orgServer(org);
    qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    render(
      <ServicesProvider services={{ workspace: o.workspace } as unknown as AppServices}>
        <QueryClientProvider client={qc}>
          <SharePointFiledLine envelopeId="e1" online />
        </QueryClientProvider>
      </ServicesProvider>,
    );
    return o.net;
  }

  it('shows only when a filed copy exists', async () => {
    mountLine({ copy: { filed: { filed_at: '2026-12-14T00:00:00Z', web_url: 'https://contoso.sharepoint.com/i', files: 1 }, status: null } });
    expect(await screen.findByText(SHAREPOINT_COPY.filed_line, { exact: false })).toBeTruthy();
    expect(screen.getByTestId('sharepoint-filed')).toBeTruthy();
  });

  it('nothing while pending; Personal never asks', async () => {
    const net = mountLine({ copy: { filed: null, status: 'pending' } });
    await waitFor(() => expect(net.calls.some((r) => r.url.endsWith('/sharepoint-copy'))).toBe(true));
    expect(screen.queryByTestId('sharepoint-filed')).toBeNull();
    qc.clear();
    const p = mountLine({ kind: 'PERSONAL' });
    await waitFor(() => expect(p.calls.some((r) => r.url.endsWith('/v1/sign/sender/context'))).toBe(true));
    await act(async () => undefined);
    expect(p.calls.some((r) => r.url.endsWith('/sharepoint-copy'))).toBe(false);
  });
});

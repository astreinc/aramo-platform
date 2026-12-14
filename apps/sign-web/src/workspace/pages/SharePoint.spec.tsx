import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SharePointApi, SharePointFiling } from '../sharepoint-api';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-7 / §3 (web) — Sign Settings →
// SharePoint filing (granted sites only, Sign admin), "Filed in SharePoint · Open" only when a copy
// was filed, and the SharePoint source in the envelope wizard (granted libraries only; imports one
// call each, in order). Shared words from @aramo/sign-client.

let ctx: Record<string, unknown> = { workspace: 'sign', cloud_storage: [] };
const toast = vi.fn();
vi.mock('../workspace', () => ({ useWorkspace: () => ({ base: '/sign', ctx, toast }) }));

import { SharePointFiledLine, SharePointFilingSection, SharePointSourceButton, useSharePointFilingOffered, useSharePointImports } from './SharePoint';

const SITE = { site_id: 'contoso.sharepoint.com,a,1', site_url: 'https://contoso.sharepoint.com/sites/legal', display_name: 'Legal' };
const LIB = { site_id: SITE.site_id, site_name: 'Legal', drive_id: 'drive-1', name: 'Contracts' };
const LIB2 = { site_id: SITE.site_id, site_name: 'Legal', drive_id: 'drive-2', name: 'Documents' };

function filing(over: Partial<SharePointFiling> = {}): SharePointFiling {
  return { available: true, can_manage: true, connected: true, sites: [SITE], filing: null, ...over };
}

function fakeApi(over: Partial<SharePointApi> = {}): SharePointApi & Record<string, ReturnType<typeof vi.fn>> {
  return {
    filing: vi.fn(async () => filing()),
    putFiling: vi.fn(async (b: { site_id: string; drive_id: string; folder_path: string }) =>
      filing({ filing: { enabled: true, site_id: b.site_id, site_name: 'Legal', drive_id: b.drive_id, drive_name: 'Contracts', folder_path: b.folder_path, configured_at: '2026-12-14T00:00:00Z', site_granted: true } }),
    ),
    disableFiling: vi.fn(async () => filing()),
    libraries: vi.fn(async () => [LIB, LIB2]),
    sources: vi.fn(async () => ({ available: true, libraries: [LIB, LIB2] })),
    items: vi.fn(async (_l: unknown, q: { folder_id?: string | null }) => ({
      items: q.folder_id === 'f1' ? [{ id: 'c1', name: 'MSA.pdf', kind: 'file', mime_type: null, size: 10, modified_at: null }] : [{ id: 'f1', name: 'Signed', kind: 'folder', mime_type: null, size: null, modified_at: null }, { id: 'p1', name: 'NDA.pdf', kind: 'file', mime_type: null, size: 10, modified_at: null }],
      next_cursor: null,
    })),
    importFile: vi.fn(async (_e: string, _l: unknown, id: string) => ({ id: `doc-${id}`, revision: 1 })),
    copy: vi.fn(async () => ({ filed: null, status: null })),
    ...over,
  } as never;
}

const mount = (el: JSX.Element) => render(<MemoryRouter>{el}</MemoryRouter>);

afterEach(() => {
  vi.clearAllMocks();
  ctx = { workspace: 'sign', cloud_storage: [] };
});

describe('Settings → SharePoint filing', () => {
  it('a Sign admin chooses a granted site → library → folder; the shared words say what happens', async () => {
    const api = fakeApi();
    mount(<SharePointFilingSection api={api} />);
    expect(await screen.findByText('SharePoint filing')).toBeInTheDocument();
    expect(screen.getByTestId('sharepoint-filing-state')).toHaveTextContent('SharePoint filing is off.');
    await waitFor(() => expect(api.libraries).toHaveBeenCalledWith(SITE.site_id));
    fireEvent.change(await screen.findByTestId('sharepoint-library'), { target: { value: 'drive-1' } });
    fireEvent.change(screen.getByTestId('sharepoint-folder'), { target: { value: 'Signed' } });
    fireEvent.click(screen.getByTestId('sharepoint-save'));
    await waitFor(() => expect(api.putFiling).toHaveBeenCalledWith({ site_id: SITE.site_id, drive_id: 'drive-1', folder_path: 'Signed' }));
    expect(await screen.findByTestId('sharepoint-filing-state')).toHaveTextContent('Filing in Legal › Contracts › Signed');
    expect(toast).toHaveBeenCalledWith('SharePoint filing is saved. Agreements completed from now on are filed there.');
    // Only the granted sites the server listed are offered.
    expect(screen.getByTestId('sharepoint-site').querySelectorAll('option')).toHaveLength(1);
  });

  it('turns filing off', async () => {
    const api = fakeApi({ filing: vi.fn(async () => filing({ filing: { enabled: true, site_id: SITE.site_id, site_name: 'Legal', drive_id: 'drive-1', drive_name: 'Contracts', folder_path: '', configured_at: '2026-12-14T00:00:00Z', site_granted: true } })) } as never);
    mount(<SharePointFilingSection api={api} />);
    fireEvent.click(await screen.findByTestId('sharepoint-turn-off'));
    await waitFor(() => expect(api.disableFiling).toHaveBeenCalled());
    expect(await screen.findByText('SharePoint filing is off.')).toBeInTheDocument();
  });

  it('not connected: asks for the organization’s admin; a non-admin reads only', async () => {
    mount(<SharePointFilingSection api={fakeApi({ filing: vi.fn(async () => filing({ connected: false, sites: [] })) } as never)} />);
    expect(await screen.findByTestId('sharepoint-not-connected')).toHaveTextContent('Ask your organization’s admin');
    mount(<SharePointFilingSection api={fakeApi({ filing: vi.fn(async () => filing({ can_manage: false })) } as never)} />);
    expect(await screen.findByTestId('sharepoint-read-only')).toBeInTheDocument();
  });

  it('the section is offered only when the server says available (never for Personal)', async () => {
    const api = fakeApi({ filing: vi.fn(async () => filing({ available: false })) } as never);
    const { result } = renderHook(() => useSharePointFilingOffered(true, api));
    await waitFor(() => expect(result.current).toBe(false));
    const personal = renderHook(() => useSharePointFilingOffered(false, fakeApi()));
    expect(personal.result.current).toBe(false);
  });
});

describe('Filed in SharePoint · Open', () => {
  it('shows only when a filed copy exists, with the link', async () => {
    const api = fakeApi({ copy: vi.fn(async () => ({ filed: { filed_at: '2026-12-14T00:00:00Z', web_url: 'https://contoso.sharepoint.com/i', files: 1 }, status: null })) } as never);
    mount(<SharePointFiledLine envelopeId="e1" api={api} />);
    expect(await screen.findByTestId('sharepoint-filed')).toHaveTextContent('Filed in SharePoint · Open');
    expect(screen.getByRole('link', { name: 'Open' })).toHaveAttribute('href', 'https://contoso.sharepoint.com/i');
  });

  it('nothing while pending or not filed; Personal never asks', async () => {
    const api = fakeApi({ copy: vi.fn(async () => ({ filed: null, status: 'pending' })) } as never);
    mount(<SharePointFiledLine envelopeId="e1" api={api} />);
    await waitFor(() => expect(api.copy).toHaveBeenCalled());
    expect(screen.queryByTestId('sharepoint-filed')).toBeNull();
    ctx = { workspace: 'personal' };
    const p = fakeApi();
    mount(<SharePointFiledLine envelopeId="e1" api={p} />);
    expect(p.copy).not.toHaveBeenCalled();
  });
});

describe('wizard SharePoint source', () => {
  it('hidden without granted libraries, and for Personal', async () => {
    const none = fakeApi({ sources: vi.fn(async () => ({ available: true, libraries: [] })) } as never);
    mount(<SharePointSourceButton onAdd={vi.fn()} api={none} />);
    await waitFor(() => expect(none.sources).toHaveBeenCalled());
    expect(screen.queryByTestId('cloud-source-sharepoint')).toBeNull();
    ctx = { workspace: 'personal' };
    const p = fakeApi();
    mount(<SharePointSourceButton onAdd={vi.fn()} api={p} />);
    expect(p.sources).not.toHaveBeenCalled();
  });

  it('opens the granted libraries, browses a folder, ticks files and adds them', async () => {
    const api = fakeApi();
    const onAdd = vi.fn();
    mount(<SharePointSourceButton onAdd={onAdd} api={api} withLabel />);
    expect(await screen.findByText('Or add from')).toBeInTheDocument();
    fireEvent.click(await screen.findByTestId('cloud-source-sharepoint'));
    expect(await screen.findByTestId('sharepoint-picker')).toBeInTheDocument();
    expect(screen.getByTestId('sharepoint-library-drive-1')).toHaveTextContent('Legal › Contracts');
    expect(screen.getByTestId('sharepoint-library-drive-2')).toHaveTextContent('Legal › Documents');
    fireEvent.click(await screen.findByRole('button', { name: 'Select NDA.pdf' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open folder Signed' }));
    await waitFor(() => expect(api.items).toHaveBeenCalledWith(LIB, expect.objectContaining({ folder_id: 'f1' })));
    fireEvent.click(await screen.findByRole('button', { name: 'Select MSA.pdf' }));
    fireEvent.click(screen.getByTestId('sharepoint-picker-add'));
    expect(onAdd).toHaveBeenCalledWith(LIB, [
      { id: 'p1', name: 'NDA.pdf', size: 10 },
      { id: 'c1', name: 'MSA.pdf', size: 10 },
    ]);
  });

  it('imports one call each, in order; a failure leaves a row with Remove and the others still import', async () => {
    const api = fakeApi({
      importFile: vi.fn(async (_e: string, _l: unknown, id: string) => {
        if (id === 'bad') throw new Error('nope');
        return { id: `doc-${id}`, revision: 1 };
      }),
    } as never);
    const onImported = vi.fn();
    const { result } = renderHook(() => useSharePointImports({ envelopeId: 'e1', onImported, api }));
    await act(async () => {
      await result.current.run(LIB, [
        { id: 'a', name: 'A.pdf', size: 1 },
        { id: 'bad', name: 'B.pdf', size: 1 },
        { id: 'c', name: 'C.pdf', size: 1 },
      ]);
    });
    expect(api.importFile.mock.calls.map((c) => c[2])).toEqual(['a', 'bad', 'c']);
    expect(api.importFile).toHaveBeenCalledWith('e1', LIB, 'a');
    expect(onImported).toHaveBeenCalledTimes(2);
    expect(result.current.rows).toEqual([expect.objectContaining({ name: 'B.pdf', status: 'failed' })]);
  });
});

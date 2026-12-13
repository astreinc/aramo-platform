import { describe, expect, it } from 'vitest';

import { ME_DRIVE, OneDriveClient, driveBaseUrl, listSiteLibraries, sharePointLibraryClient, type CloudListOptions } from '../index.js';

import { PDF, fakeFetch, jsonRes } from './fake-fetch.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED S-5 / R-7 — the Graph client takes a
// drive base: the user's own OneDrive (`/me/drive`, unchanged) or one SharePoint library
// (`/drives/{id}`, app-only, no `/me`).

const G = 'https://graph.microsoft.com/v1.0';
const LIST: CloudListOptions = { folder_id: null, query: null, cursor: null, folders_only: false, extensions: ['pdf'] };

/** Every request one client makes for the same work, so the two bases can be compared URL by URL. */
async function exercise(c: OneDriveClient) {
  await c.list(LIST);
  await c.list({ ...LIST, folder_id: 'f 1' });
  await c.list({ ...LIST, query: 'nda' });
  await c.metadata('i1');
  await c.download('i1', 1000);
  await c.ensureFolder('Aramo Sign');
  await c.upload({ id: 'fid', name: 'Aramo Sign' }, 'A.pdf', PDF);
  await c.replace('i1', PDF);
}

function replies() {
  return [
    jsonRes({ value: [] }),
    jsonRes({ value: [] }),
    jsonRes({ value: [] }),
    jsonRes({ id: 'i1', name: 'a.pdf', file: {} }),
    new Response(PDF.slice(), { status: 200 }),
    jsonRes({ id: 'have', name: 'Aramo Sign', folder: {} }),
    jsonRes({ uploadUrl: 'https://upload.example/s' }),
    jsonRes({ id: 'n', name: 'A.pdf' }, 201),
    jsonRes({ id: 'i1', name: 'A.pdf' }),
  ];
}

describe('OneDriveClient drive base (S-5)', () => {
  it('per-user OneDrive (default base) requests are exactly the /me/drive ones', async () => {
    const f = fakeFetch(replies());
    await exercise(new OneDriveClient('t', f));
    const graph = f.calls.map((c) => c.url).filter((u) => u.startsWith(G));
    expect(graph).toHaveLength(8);
    for (const u of graph) expect(u.startsWith(`${G}/me/drive/`)).toBe(true);
    expect(graph[0]).toBe(`${G}/me/drive/root/children?$select=id,name,size,file,folder,lastModifiedDateTime&$top=100&$orderby=name`);
    expect(graph[5]).toBe(`${G}/me/drive/root:/Aramo%20Sign?$select=id,name,folder`);
  });

  it('a drive base uses /drives/{id} for the same 8 requests, and nothing else changes', async () => {
    const me = fakeFetch(replies());
    const lib = fakeFetch(replies());
    await exercise(new OneDriveClient('t', me, ME_DRIVE));
    await exercise(sharePointLibraryClient('t', lib, 'b!drive/1'));
    const a = me.calls.map((c) => c.url);
    const b = lib.calls.map((c) => c.url);
    expect(b).toHaveLength(a.length);
    const prefix = `${G}/drives/b!drive%2F1/`;
    a.forEach((u, i) => {
      expect(b[i]).toBe(u.startsWith(`${G}/me/drive/`) ? `${prefix}${u.slice(`${G}/me/drive/`.length)}` : u);
      expect(lib.calls[i]?.method).toBe(me.calls[i]?.method);
    });
  });

  it('account() is skipped app-only (no /me call), and still asks /me per user', async () => {
    const none = fakeFetch([]);
    expect(await sharePointLibraryClient('t', none, 'd1').account()).toEqual({ label: null });
    expect(none.calls).toHaveLength(0);
    const f = fakeFetch([jsonRes({ mail: 'a@example.com' })]);
    expect(await new OneDriveClient('t', f).account()).toEqual({ label: 'a@example.com' });
    expect(f.calls[0]?.url).toBe(`${G}/me?$select=displayName,mail,userPrincipalName`);
  });

  it('driveBaseUrl names both bases', () => {
    expect(driveBaseUrl(ME_DRIVE)).toBe(`${G}/me/drive`);
    expect(driveBaseUrl({ kind: 'drive', drive_id: 'x' })).toBe(`${G}/drives/x`);
  });

  it('ensureFolderPath walks and creates each segment under the previous one', async () => {
    const f = fakeFetch([
      jsonRes({ id: 'sig', name: 'Signed', folder: {} }),
      new Response('', { status: 404 }),
      jsonRes({ id: 'y', name: '2026', folder: {} }, 201),
      jsonRes({ id: 'm', name: '12', folder: {} }),
    ]);
    const out = await sharePointLibraryClient('t', f, 'd1').ensureFolderPath(['Signed', '2026', '12']);
    expect(out).toEqual({ id: 'm', name: '12' });
    expect(f.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET ${G}/drives/d1/root:/Signed?$select=id,name,folder`,
      `GET ${G}/drives/d1/items/sig:/2026?$select=id,name,folder`,
      `POST ${G}/drives/d1/items/sig/children`,
      `GET ${G}/drives/d1/items/y:/12?$select=id,name,folder`,
    ]);
  });

  it('ensureFolderPath refuses an empty path', async () => {
    await expect(sharePointLibraryClient('t', fakeFetch([]), 'd1').ensureFolderPath([])).rejects.toThrow('empty folder path');
  });
});

describe('listSiteLibraries (R-7)', () => {
  it('lists the document libraries of one site by name, bearer token, nothing else', async () => {
    const f = fakeFetch([
      jsonRes({
        value: [
          { id: 'd2', name: 'Shared Documents', driveType: 'documentLibrary', webUrl: 'https://c.sharepoint.com/sites/x/Shared' },
          { id: 'd1', name: 'Contracts', driveType: 'documentLibrary' },
          { id: 'p', name: 'OneDrive', driveType: 'business' },
        ],
      }),
    ]);
    const libs = await listSiteLibraries('tok', f, 'c.sharepoint.com,1,2');
    expect(libs).toEqual([
      { drive_id: 'd1', name: 'Contracts', web_url: null },
      { drive_id: 'd2', name: 'Shared Documents', web_url: 'https://c.sharepoint.com/sites/x/Shared' },
    ]);
    expect(f.calls[0]?.url).toBe(`${G}/sites/c.sharepoint.com%2C1%2C2/drives?$select=id,name,driveType,webUrl`);
    expect(f.calls[0]?.headers['authorization']).toBe('Bearer tok');
  });
});

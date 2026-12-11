import { CLOUD_PICKER_COPY, pickedFilesOf, type PickedCloudFile } from '@aramo/sign-client';

// SIGN-FREE-PARITY-1 A4 (LOCKED 1029237b) G-3 — Google's own file picker for Google Drive.
// Aramo asks Google only for drive.file: it reaches the files the user picks here and the files
// it creates. The script comes from https://apis.google.com and the picker frame from
// https://docs.google.com (both allowed by the sign.aramo.ai page security policy, nginx). Used
// by the signed-in wizard and by the page that hosts the picker for the Aramo Sign app.

/** What the server's picker-session answer carries (A4 G-2). */
export interface GooglePickerSettings {
  readonly access_token: string;
  readonly api_key: string;
  readonly app_id: string;
  readonly mime_types: readonly string[];
  readonly max_files: number;
}

export const GOOGLE_API_SCRIPT = 'https://apis.google.com/js/api.js';

// The small part of Google's picker API used here (no type package needed).
interface PickerView {
  setMimeTypes(m: string): PickerView;
  setIncludeFolders(b: boolean): PickerView;
  setSelectFolderEnabled(b: boolean): PickerView;
  setOwnedByMe(b: boolean): PickerView;
  setStarred(b: boolean): PickerView;
  setParent(id: string): PickerView;
  setLabel?(label: string): PickerView;
}
interface PickerBuilder {
  setAppId(id: string): PickerBuilder;
  setOAuthToken(t: string): PickerBuilder;
  setDeveloperKey(k: string): PickerBuilder;
  setOrigin(o: string): PickerBuilder;
  setTitle(t: string): PickerBuilder;
  setMaxItems(n: number): PickerBuilder;
  enableFeature(f: unknown): PickerBuilder;
  addView(v: PickerView): PickerBuilder;
  setCallback(cb: (data: Record<string, unknown>) => void): PickerBuilder;
  build(): { setVisible(v: boolean): void; dispose(): void };
}
export interface GooglePickerNamespace {
  DocsView: new (viewId?: unknown) => PickerView;
  PickerBuilder: new () => PickerBuilder;
  ViewId: { DOCS: unknown };
  Feature: { MULTISELECT_ENABLED: unknown; SUPPORT_DRIVES?: unknown };
  Action: { PICKED: string; CANCEL: string };
  Response: { ACTION: string; DOCUMENTS: string };
}

type GoogleWindow = Window & {
  gapi?: { load(name: string, opts: { callback: () => void; onerror?: () => void }): void };
  google?: { picker?: GooglePickerNamespace };
};

let loading: Promise<GooglePickerNamespace> | null = null;

/** Load Google's picker once per page. */
export function loadGooglePicker(win: GoogleWindow = window as GoogleWindow): Promise<GooglePickerNamespace> {
  if (win.google?.picker) return Promise.resolve(win.google.picker);
  if (loading !== null) return loading;
  loading = new Promise<GooglePickerNamespace>((resolve, reject) => {
    const fail = () => {
      loading = null;
      reject(new Error('Google Drive couldn’t open. Try again.'));
    };
    const ready = () => {
      if (!win.gapi) return fail();
      win.gapi.load('picker', {
        callback: () => (win.google?.picker ? resolve(win.google.picker) : fail()),
        onerror: fail,
      });
    };
    if (win.gapi) return ready();
    const s = win.document.createElement('script');
    s.src = GOOGLE_API_SCRIPT;
    s.async = true;
    s.onload = ready;
    s.onerror = fail;
    win.document.head.appendChild(s);
  });
  return loading;
}

/**
 * Open Google's picker. Resolves with the picked files (at most `max_files`), or null when the
 * user closed it. Views: all files (most recent first), My Drive folders, Shared with me, Starred.
 */
export async function pickFromGoogleDrive(settings: GooglePickerSettings, load: () => Promise<GooglePickerNamespace> = loadGooglePicker): Promise<PickedCloudFile[] | null> {
  const g = await load();
  const mimes = settings.mime_types.join(',');
  const all = new g.DocsView(g.ViewId.DOCS).setMimeTypes(mimes);
  const folders = new g.DocsView(g.ViewId.DOCS).setMimeTypes(mimes).setIncludeFolders(true).setSelectFolderEnabled(false).setParent('root');
  const shared = new g.DocsView(g.ViewId.DOCS).setMimeTypes(mimes).setOwnedByMe(false);
  const starred = new g.DocsView(g.ViewId.DOCS).setMimeTypes(mimes).setStarred(true);
  return new Promise((resolve) => {
    let picker: { setVisible(v: boolean): void; dispose(): void } | null = null;
    const builder = new g.PickerBuilder()
      .setAppId(settings.app_id)
      .setOAuthToken(settings.access_token)
      .setDeveloperKey(settings.api_key)
      .setOrigin(window.location.origin)
      .setTitle(CLOUD_PICKER_COPY.title('google_drive'))
      .addView(all)
      .addView(folders)
      .addView(shared)
      .addView(starred)
      .enableFeature(g.Feature.MULTISELECT_ENABLED)
      .setMaxItems(settings.max_files)
      .setCallback((data) => {
        const action = data[g.Response.ACTION];
        if (action === g.Action.PICKED) {
          picker?.dispose();
          resolve(pickedFilesOf(data[g.Response.DOCUMENTS]).slice(0, settings.max_files));
        } else if (action === g.Action.CANCEL) {
          picker?.dispose();
          resolve(null);
        }
      });
    picker = builder.build();
    picker.setVisible(true);
  });
}

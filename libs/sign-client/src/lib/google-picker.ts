// SIGN-FREE-PARITY-1 Amendment A4 (LOCKED 1029237b) — Google Drive through Google's own picker
// (drive.file: Aramo reaches only the files the user picks). ONE place for sign-service,
// apps/sign-web and mobile/sign: the file types offered, the cap, what happens to a picked file
// over its limit, the page the app opens and how that page hands the picked files back.

import { CLOUD_PICKER_COPY, CLOUD_PICKER_MAX_FILES, cloudItemState, type CloudPick } from './cloud-picker.js';

/** The sign-web page that hosts Google's picker for the Aramo Sign app (A4 G-4). */
export const GOOGLE_PICKER_PAGE_PATH = '/cloud/google-picker';

/** Where the hosted page sends the picked files (the app's URL scheme; under the connect return). */
export const GOOGLE_PICKER_APP_RETURN_URL = 'aramosign://cloud-storage/picked';

export const PDF_MIME = 'application/pdf';
export const WORD_MIMES = ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/msword'] as const;

/** The file types Google's picker offers: PDF, and Word when the upload converts Word. */
export function googlePickerMimeTypes(includeWord: boolean): string[] {
  return includeWord ? [PDF_MIME, ...WORD_MIMES] : [PDF_MIME];
}

/** One file Google's picker returned (its `docs[]`: id, name, sizeBytes, mimeType). */
export interface PickedCloudFile {
  readonly id: string;
  readonly name: string;
  readonly size: number | null;
  readonly mime_type: string | null;
}

/** Read Google's picker `docs` into PickedCloudFile rows (unknown shapes are dropped). */
export function pickedFilesOf(docs: unknown): PickedCloudFile[] {
  if (!Array.isArray(docs)) return [];
  const out: PickedCloudFile[] = [];
  for (const d of docs) {
    if (d === null || typeof d !== 'object') continue;
    const r = d as Record<string, unknown>;
    if (typeof r['id'] !== 'string' || r['id'].length === 0 || r['id'].length > 512) continue;
    const name = typeof r['name'] === 'string' && r['name'].length > 0 ? r['name'] : 'Document';
    const raw = r['sizeBytes'] ?? r['size'];
    const size = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : null;
    const mime = r['mimeType'] ?? r['mime_type'];
    out.push({ id: r['id'], name, size, mime_type: typeof mime === 'string' ? mime : null });
  }
  return out;
}

export interface PickedSplit {
  /** Files to import, in the order picked (at most CLOUD_PICKER_MAX_FILES). */
  readonly picks: CloudPick[];
  /** Files that can't be added, with the reason shown on their failure row. */
  readonly refused: { readonly name: string; readonly reason: string }[];
}

/**
 * A4 G-3 / G-D4 — Google's picker can't grey out a file over its limit, so the same rule as
 * the picker rows (A3 §3.1) runs on the picked files: over the limit → a failure row with the
 * same reason ("Over 25 MB" / "Over 20 MB"); the others import. More than the cap: the rest
 * are refused with the cap message.
 */
export function splitPickedFiles(files: readonly PickedCloudFile[]): PickedSplit {
  const picks: CloudPick[] = [];
  const refused: { name: string; reason: string }[] = [];
  for (const f of files) {
    const state = cloudItemState({ id: f.id, name: f.name, kind: 'file', mime_type: f.mime_type, size: f.size, modified_at: null });
    if (!state.selectable) refused.push({ name: f.name, reason: state.reason ?? CLOUD_PICKER_COPY.cap });
    else if (picks.length >= CLOUD_PICKER_MAX_FILES) refused.push({ name: f.name, reason: CLOUD_PICKER_COPY.cap });
    else picks.push({ id: f.id, name: f.name, size: f.size });
  }
  return { picks, refused };
}

/** What the hosted page hands back to the app. */
export type GooglePickerResult =
  | { readonly status: 'picked'; readonly files: PickedCloudFile[] }
  | { readonly status: 'cancelled' }
  | { readonly status: 'failed'; readonly reason: string | null };

/** The app return address for a result (files as JSON in one query value; no token, ever). */
export function googlePickerResultUrl(result: GooglePickerResult): string {
  if (result.status === 'cancelled') return `${GOOGLE_PICKER_APP_RETURN_URL}?status=cancelled`;
  if (result.status === 'failed') return `${GOOGLE_PICKER_APP_RETURN_URL}?status=failed${result.reason ? `&reason=${encodeURIComponent(result.reason)}` : ''}`;
  const files = result.files.slice(0, CLOUD_PICKER_MAX_FILES * 2).map((f) => ({ id: f.id, name: f.name, size: f.size, mime_type: f.mime_type }));
  return `${GOOGLE_PICKER_APP_RETURN_URL}?status=picked&files=${encodeURIComponent(JSON.stringify(files))}`;
}

function param(url: string, name: string): string | null {
  const q = url.includes('?') ? url.slice(url.indexOf('?') + 1) : '';
  for (const part of q.split('&')) {
    const eq = part.indexOf('=');
    if ((eq < 0 ? part : part.slice(0, eq)) !== name) continue;
    try {
      return decodeURIComponent(eq < 0 ? '' : part.slice(eq + 1));
    } catch {
      return null;
    }
  }
  return null;
}

/** Read a result back in the app. Anything not from the picker return address is a failure. */
export function googlePickerResultOf(url: string): GooglePickerResult {
  if (!url.startsWith(GOOGLE_PICKER_APP_RETURN_URL)) return { status: 'failed', reason: null };
  const status = param(url, 'status');
  if (status === 'cancelled') return { status: 'cancelled' };
  if (status !== 'picked') return { status: 'failed', reason: param(url, 'reason') };
  let raw: unknown;
  try {
    raw = JSON.parse(param(url, 'files') ?? '[]');
  } catch {
    return { status: 'failed', reason: null };
  }
  return { status: 'picked', files: pickedFilesOf(raw) };
}

/** The one-time code the app's picker link carries, in the address fragment (never sent to a server log). */
export function googlePickerCodeOf(hash: string): string | null {
  const h = hash.startsWith('#') ? hash.slice(1) : hash;
  for (const part of h.split('&')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq) === 'code') {
      const v = part.slice(eq + 1);
      return /^[A-Za-z0-9_-]{20,128}$/.test(v) ? v : null;
    }
  }
  return null;
}

export const GOOGLE_PICKER_COPY = {
  page_title: 'Choose files from Google Drive',
  opening: 'Opening Google Drive…',
  link_expired: 'This link has expired. Go back to Aramo Sign and try again.',
  unavailable: 'Google Drive couldn’t open. Go back to Aramo Sign and try again.',
  returning: 'Returning to Aramo Sign…',
  // The names of the picker's tabs, in order (without them Google shows "Google Drive" on three).
  tabs: { recent: 'Recent', my_drive: 'My Drive', shared: 'Shared with me', starred: 'Starred' },
} as const;

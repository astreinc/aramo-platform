// SIGN-FREE-PARITY-1 A3 §3 — the cloud picker's rules, in ONE place for apps/sign-web and
// mobile/sign (and the server's `view` check): which files can be picked and why not, the
// "Converted to PDF" mark, the default order and column sorting, the selection and its cap,
// the views each provider lists, and the picker's copy. No copy of these rules in either UI.

import { CLOUD_PROVIDER_LABELS, type CloudProviderId } from './cloud-storage.js';
import { MAX_PDF_BYTES, MAX_WORD_BYTES } from './file-rules.js';
import { SHAREPOINT_LABEL } from './sharepoint.js';

/** A3 C-4 — the most files one "Add" imports (the same as the signer cap). */
export const CLOUD_PICKER_MAX_FILES = 10;

/** A3 §6 — the listings besides a folder (`view` on GET …/cloud-storage/:provider/items). */
export const CLOUD_VIEWS = ['recent', 'shared'] as const;
export type CloudView = (typeof CLOUD_VIEWS)[number];

/**
 * The views each provider's listing supports today. A provider not listed for a view is
 * refused by the server for that view, and the picker does not show it. A4 (LOCKED 1029237b)
 * G-6: Google Drive has none: it is reached only through Google's own picker (drive.file), and
 * its Recent / Shared listings needed the restricted drive.readonly scope.
 */
export const CLOUD_PROVIDER_VIEWS: Readonly<Record<CloudProviderId, readonly CloudView[]>> = {
  google_drive: [],
  onedrive: [],
  dropbox: [],
  box: [],
};

export function isCloudView(v: unknown): v is CloudView {
  return typeof v === 'string' && (CLOUD_VIEWS as readonly string[]).includes(v);
}

export function cloudProviderHasView(provider: CloudProviderId, view: CloudView): boolean {
  return CLOUD_PROVIDER_VIEWS[provider].includes(view);
}

/** Where the picker opens the first time: Recent where the provider has it, else the top folder. */
export function cloudPickerFirstView(provider: CloudProviderId): CloudView | 'folder' {
  return cloudProviderHasView(provider, 'recent') ? 'recent' : 'folder';
}

/** The provider's top folder, as the provider names it. */
export const CLOUD_ROOT_LABELS: Readonly<Record<CloudProviderId, string>> = {
  google_drive: 'My Drive',
  onedrive: 'Files',
  dropbox: 'All files',
  box: 'All files',
};

/** One row of a listing (the server's CloudItem). */
export interface CloudPickerItem {
  readonly id: string;
  readonly name: string;
  readonly kind: 'folder' | 'file';
  readonly mime_type: string | null;
  readonly size: number | null;
  readonly modified_at: string | null;
}

const WORD_NAME = /\.(docx|doc)$/i;

/** A Word file the upload converts to PDF (by name, as the server's import decides it). */
export function isCloudWordFile(item: Pick<CloudPickerItem, 'kind' | 'name'>): boolean {
  return item.kind === 'file' && WORD_NAME.test(item.name);
}

export interface CloudItemState {
  /** The file can be ticked and added. False for a folder. */
  readonly selectable: boolean;
  /** Why a file cannot be added (shown on the row), or null. */
  readonly reason: string | null;
  /** A Word file: shows "Converted to PDF". */
  readonly converted: boolean;
}

/** A3 §3.1–3.2 — whether a row can be added, and its marks (the server checks again). */
export function cloudItemState(item: CloudPickerItem): CloudItemState {
  if (item.kind === 'folder') return { selectable: false, reason: null, converted: false };
  const word = isCloudWordFile(item);
  const limit = word ? MAX_WORD_BYTES : MAX_PDF_BYTES;
  if (item.size !== null && item.size > limit) return { selectable: false, reason: word ? CLOUD_PICKER_COPY.over_word_limit : CLOUD_PICKER_COPY.over_pdf_limit, converted: word };
  return { selectable: true, reason: null, converted: word };
}

export type CloudSortKey = 'name' | 'modified' | 'size';
export interface CloudSort {
  readonly key: CloudSortKey;
  readonly dir: 'asc' | 'desc';
}

/** The direction a column starts in when first clicked (names A→Z, dates and sizes largest first). */
export function nextCloudSort(current: CloudSort | null, key: CloudSortKey): CloudSort {
  if (current !== null && current.key === key) return { key, dir: current.dir === 'asc' ? 'desc' : 'asc' };
  return { key, dir: key === 'name' ? 'asc' : 'desc' };
}

const byName = (a: CloudPickerItem, b: CloudPickerItem) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
const time = (i: CloudPickerItem) => (i.modified_at === null ? Number.NEGATIVE_INFINITY : Date.parse(i.modified_at) || Number.NEGATIVE_INFINITY);

/**
 * A3 §3.3–3.4 — the order rows are shown in. Without a column sort: Recent newest first; any
 * other listing folders first, then by name. With a column sort: folders still first, then the
 * column (over the rows loaded so far; the server does not sort).
 */
export function sortCloudItems(items: readonly CloudPickerItem[], sort: CloudSort | null, view: CloudView | 'folder' | 'search'): CloudPickerItem[] {
  const out = [...items];
  if (sort === null && view === 'recent') return out.sort((a, b) => time(b) - time(a));
  const folderFirst = (a: CloudPickerItem, b: CloudPickerItem) => (a.kind === b.kind ? 0 : a.kind === 'folder' ? -1 : 1);
  if (sort === null) return out.sort((a, b) => folderFirst(a, b) || byName(a, b));
  const sign = sort.dir === 'asc' ? 1 : -1;
  const col = (a: CloudPickerItem, b: CloudPickerItem): number =>
    sort.key === 'name' ? byName(a, b) : sort.key === 'size' ? (a.size ?? -1) - (b.size ?? -1) : time(a) - time(b);
  return out.sort((a, b) => folderFirst(a, b) || sign * col(a, b) || byName(a, b));
}

/** A ticked file, kept while the user moves between folders, views and searches. */
export interface CloudPick {
  readonly id: string;
  readonly name: string;
  readonly size: number | null;
}

export type CloudSelectionResult = { readonly selected: CloudPick[]; readonly capped: boolean };

/** A3 §3.5 — tick or untick a file. Ticking past the cap changes nothing and reports `capped`. */
export function toggleCloudPick(selected: readonly CloudPick[], item: CloudPickerItem): CloudSelectionResult {
  if (selected.some((p) => p.id === item.id)) return { selected: selected.filter((p) => p.id !== item.id), capped: false };
  if (!cloudItemState(item).selectable) return { selected: [...selected], capped: false };
  if (selected.length >= CLOUD_PICKER_MAX_FILES) return { selected: [...selected], capped: true };
  return { selected: [...selected, { id: item.id, name: item.name, size: item.size }], capped: false };
}

/** The header box: tick every selectable shown file (up to the cap), or untick them all when all are ticked. */
export function toggleAllCloudPicks(selected: readonly CloudPick[], shown: readonly CloudPickerItem[]): CloudSelectionResult {
  const selectable = shown.filter((i) => cloudItemState(i).selectable);
  const ids = new Set(selected.map((p) => p.id));
  if (selectable.length > 0 && selectable.every((i) => ids.has(i.id))) {
    const drop = new Set(selectable.map((i) => i.id));
    return { selected: selected.filter((p) => !drop.has(p.id)), capped: false };
  }
  const out = [...selected];
  let capped = false;
  for (const i of selectable) {
    if (ids.has(i.id)) continue;
    if (out.length >= CLOUD_PICKER_MAX_FILES) {
      capped = true;
      break;
    }
    out.push({ id: i.id, name: i.name, size: i.size });
  }
  return { selected: out, capped };
}

/** "1.2 MB", "88 KB" (the size shown on a row and on an added document). */
export function cloudSizeLabel(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

// A3 §5.5 — the spoken row label (web and app screen readers).

/** "3 days ago", "yesterday", "today" — how long ago, as spoken. Empty when unknown. */
export function spokenAge(iso: string | null, now: number = Date.now()): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const days = Math.floor(Math.max(0, now - t) / 86_400_000);
  if (days === 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 30) return `${days} days ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return months === 1 ? '1 month ago' : `${months} months ago`;
  const years = Math.floor(days / 365);
  return years <= 1 ? '1 year ago' : `${years} years ago`;
}

/**
 * A row's label: "Contract.pdf, 1.2 MB, modified 3 days ago, not selected". A file that cannot
 * be added says why; a Word file says it is converted; a folder says it opens.
 */
export function cloudRowLabel(item: CloudPickerItem, selected: boolean, now: number = Date.now()): string {
  if (item.kind === 'folder') return CLOUD_PICKER_COPY.open_folder(item.name);
  const state = cloudItemState(item);
  const age = spokenAge(item.modified_at, now);
  return [
    item.name,
    cloudSizeLabel(item.size),
    age ? `modified ${age}` : null,
    state.converted ? CLOUD_PICKER_COPY.converted : null,
    state.reason ? `can’t be added: ${state.reason}` : selected ? 'selected' : 'not selected',
  ]
    .filter((x): x is string => x !== null)
    .join(', ');
}

export const CLOUD_PICKER_COPY = {
  or_add_from: 'Or add from',
  title: (provider: CloudProviderId) => `Add documents from ${CLOUD_PROVIDER_LABELS[provider]}`,
  connected_as: (account: string) => `Connected as ${account}`,
  recent: 'Recent',
  shared: 'Shared with me',
  root: (provider: CloudProviderId) => CLOUD_ROOT_LABELS[provider],
  other_storage: 'Other storage',
  search: (provider: CloudProviderId) => `Search ${CLOUD_PROVIDER_LABELS[provider]}`,
  search_results: 'Search results',
  clear_search: 'Clear search',
  name: 'Name',
  modified: 'Modified',
  size: 'Size',
  select_all: 'Select all files shown',
  empty: 'No PDF or Word files here.',
  no_match: (q: string) => `No PDF or Word files match “${q}”.`,
  load_more: 'Load more',
  converted: 'Converted to PDF',
  over_pdf_limit: 'Over 25 MB',
  over_word_limit: 'Over 20 MB',
  hint: `Double-click a file to add it, or tick up to ${CLOUD_PICKER_MAX_FILES}. PDF up to 25 MB, Word up to 20 MB.`,
  hint_touch: `Tap files to choose up to ${CLOUD_PICKER_MAX_FILES}. PDF up to 25 MB, Word up to 20 MB.`,
  selected: (n: number) => `${n} selected`,
  more: (n: number) => `+${n} more`,
  clear: 'Clear',
  cap: `Up to ${CLOUD_PICKER_MAX_FILES} files at a time. Add these, then add more.`,
  add: (n: number) => (n > 1 ? `Add ${n} documents` : 'Add document'),
  add_short: (n: number) => (n > 1 ? `Add ${n}` : 'Add'),
  cancel: 'Cancel',
  reconnect_banner: (provider: CloudProviderId) => `${CLOUD_PROVIDER_LABELS[provider]} needs to be connected again before you can add files.`,
  reconnect: 'Reconnect',
  connect: 'Connect',
  adding: (provider: CloudProviderId) => `Adding from ${CLOUD_PROVIDER_LABELS[provider]}…`,
  added_meta: (provider: CloudProviderId, size: number | null, word: boolean) =>
    `From ${CLOUD_PROVIDER_LABELS[provider]} · ${cloudSizeLabel(size)}${word ? ' · Converted from Word' : ''}`,
  remove: 'Remove',
  select_label: (name: string, selected: boolean) => `${selected ? 'Unselect' : 'Select'} ${name}`,
  open_folder: (name: string) => `Open folder ${name}`,
  unselect: (name: string) => `Unselect ${name}`,
  folder_path: 'Folder path',
  offline: 'Connect to the internet to add a file from cloud storage.',
} as const;

/** Org Microsoft SharePoint Phase 3 R-7 — "From SharePoint · 1.2 MB" for a document added from a SharePoint library. */
export function sharePointAddedMeta(size: number | null, word: boolean): string {
  return `From ${SHAREPOINT_LABEL} · ${cloudSizeLabel(size)}${word ? ' · Converted from Word' : ''}`;
}

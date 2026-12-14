// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-7 / R-8 — SharePoint in Sign: the
// words, the folder rule and the agreement-page line, in ONE place for the server (sign-service),
// apps/sign-web and mobile/sign. SharePoint is an ORGANIZATION source (the libraries the
// organization's Microsoft admin granted), not a fifth per-user cloud provider (S-6): it is never
// in CLOUD_PROVIDERS. Whether it is offered is decided by the server only (plan key, connection).
//
// Labels avoid "Sites" on its own (S-12: in Org Home "Sites" means offices): "SharePoint site".

/** R-8 — Sign's plan key for SharePoint (the same string as @aramo/org-connections SIGN_CLOUD_SHAREPOINT_FEATURE). */
export const SHAREPOINT_FEATURE_KEY = 'sign.cloud_sharepoint';

/** The source's name on screen. */
export const SHAREPOINT_LABEL = 'SharePoint';

/** One document library of a granted SharePoint site (picker source, filing choice). */
export interface SharePointLibraryView {
  readonly site_id: string;
  readonly site_name: string;
  readonly drive_id: string;
  readonly name: string;
}

/** GET …/envelopes/:id/sharepoint-copy — what the agreement page shows. */
export interface SharePointCopyView {
  readonly filed: { readonly filed_at: string; readonly web_url: string | null; readonly files: number } | null;
  readonly status: 'pending' | 'failed' | 'skipped' | null;
}

const FOLDER_SEGMENT_MAX = 120;
const FOLDER_PATH_MAX = 400;
const FOLDER_DEPTH_MAX = 10;
// Characters SharePoint does not allow in a folder name, plus control characters.
// eslint-disable-next-line no-control-regex
const BAD_SEGMENT = /["*:<>?\\|#%\u0000-\u001f]/;

/**
 * The folder inside the library, as typed ("Contracts/Signed"), normalised to segments joined by
 * "/" with no empty, "." or ".." segment and no character SharePoint refuses. '' = the top of the
 * library. Null when it cannot be used.
 */
export function normalizeSharePointFolderPath(raw: unknown): string | null {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') return null;
  const segments = raw
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (segments.length > FOLDER_DEPTH_MAX) return null;
  for (const s of segments) {
    if (s === '.' || s === '..' || s.length > FOLDER_SEGMENT_MAX || BAD_SEGMENT.test(s) || s.endsWith('.')) return null;
  }
  const out = segments.join('/');
  return out.length > FOLDER_PATH_MAX ? null : out;
}

/**
 * R-7 — where a completed agreement is filed: the chosen folder, then <year>/<month> of the
 * completion (UTC, month as two digits). Always at least two segments.
 */
export function sharePointFilingSegments(folder_path: string, completed_at: Date | string): string[] {
  const d = typeof completed_at === 'string' ? new Date(completed_at) : completed_at;
  const year = String(d.getUTCFullYear());
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const base = (normalizeSharePointFolderPath(folder_path) ?? '').split('/').filter((s) => s.length > 0);
  return [...base, year, month];
}

export const SHAREPOINT_COPY = {
  // Agreement page (R-7 "Show it").
  filed_line: 'Filed in SharePoint',
  open: 'Open',
  // Picker source (R-7 "Picking documents").
  source_button: 'SharePoint',
  picker_title: 'Add documents from SharePoint',
  picker_hint: 'Your organization’s SharePoint libraries.',
  choose_library: 'Choose a library',
  no_libraries: 'No SharePoint libraries are available. Ask your organization’s admin to add a SharePoint site.',
  libraries: 'Libraries',
  search: 'Search this library',
  adding: 'Adding from SharePoint…',
  open_source: 'Add from SharePoint',
  // Sign Settings → SharePoint filing (Sign admin, Business only).
  settings_title: 'SharePoint filing',
  settings_intro: 'File a signed copy of every completed agreement of your organization in one SharePoint library, in a folder for each year and month.',
  site_label: 'SharePoint site',
  library_label: 'Document library',
  folder_label: 'Folder (optional)',
  folder_hint: 'For example Contracts/Signed. Leave empty to file at the top of the library.',
  save: 'Save',
  turn_off: 'Turn off',
  filing_on: (site: string, library: string) => `Filing in ${site} › ${library}`,
  filing_off: 'SharePoint filing is off.',
  saved: 'SharePoint filing is saved. Agreements completed from now on are filed there.',
  turned_off: 'SharePoint filing is turned off.',
  not_available: 'SharePoint filing isn’t available yet.',
  not_connected: 'Microsoft 365 isn’t connected for Sign. Ask your organization’s admin to connect it and add a SharePoint site.',
  no_sites: 'No SharePoint site is added yet. Ask your organization’s admin to add one.',
  read_only: 'Only a Sign admin can change SharePoint filing.',
} as const;

/** Refusal copy keyed by details.reason (merged into REFUSAL_COPY). */
export const SHAREPOINT_REFUSAL_COPY = {
  sharepoint_not_connected: 'Microsoft 365 isn’t connected for Sign. Ask your organization’s admin.',
  sharepoint_site_not_granted: 'That SharePoint site isn’t available to Aramo. Choose another site.',
  sharepoint_library_not_found: 'That document library is no longer there. Choose another library.',
  sharepoint_folder_invalid: 'That folder name can’t be used in SharePoint. Use letters, numbers and spaces.',
  sharepoint_business_only: 'SharePoint is available for organizations only.',
  sharepoint_unavailable: 'SharePoint didn’t answer. Try again in a moment.',
} as const;

/** R-7 — the agreement page line: only when a filed copy exists. */
export function sharePointFiledLine(v: SharePointCopyView | null | undefined): { readonly text: string; readonly open: string; readonly url: string | null } | null {
  if (v === null || v === undefined || v.filed === null) return null;
  return { text: SHAREPOINT_COPY.filed_line, open: SHAREPOINT_COPY.open, url: v.filed.web_url };
}

/** The picker's label for one library: "Site › Library". */
export function sharePointLibraryLabel(l: Pick<SharePointLibraryView, 'site_name' | 'name'>): string {
  return `${l.site_name} › ${l.name}`;
}

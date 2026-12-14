import { bearer, call, json } from './http.js';
import { OneDriveClient } from './onedrive.client.js';
import type { FetchLike } from './types.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-7 — SharePoint document libraries
// read with the organization's app-only Graph token (Sites.Selected: only the sites the
// organization's Microsoft admin granted answer at all). A library is a Graph drive; its files and
// folders go through the generalised OneDriveClient on `/drives/{id}`. This lib holds no token and
// keeps no state; sign-service asks org-service for the token per use.

const GRAPH = 'https://graph.microsoft.com/v1.0';

export interface SharePointLibrary {
  readonly drive_id: string;
  readonly name: string;
  readonly web_url: string | null;
}

interface GraphDrive {
  id?: unknown;
  name?: unknown;
  driveType?: unknown;
  webUrl?: unknown;
}

/** The document libraries of one granted site (drives of type documentLibrary), by name. */
export async function listSiteLibraries(token: string, fetchFn: FetchLike, site_id: string): Promise<SharePointLibrary[]> {
  const b = await json<{ value?: GraphDrive[] }>(
    await call(fetchFn, `${GRAPH}/sites/${encodeURIComponent(site_id)}/drives?$select=id,name,driveType,webUrl`, { headers: bearer(token) }),
  );
  return (b.value ?? [])
    .filter((d) => typeof d.id === 'string' && typeof d.name === 'string' && (d.driveType === undefined || d.driveType === 'documentLibrary'))
    .map((d) => ({ drive_id: d.id as string, name: d.name as string, web_url: typeof d.webUrl === 'string' ? d.webUrl : null }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The files client of one SharePoint library, app-only. */
export function sharePointLibraryClient(token: string, fetchFn: FetchLike, drive_id: string): OneDriveClient {
  return new OneDriveClient(token, fetchFn, { kind: 'drive', drive_id });
}

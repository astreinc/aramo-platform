// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED — every HTTP call to Microsoft goes
// through this injectable fetch, so tests replace it and nothing ever reaches Microsoft from a test.

export interface OrgMicrosoftHttpResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type OrgMicrosoftFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<OrgMicrosoftHttpResponse>;

export const ORG_MICROSOFT_FETCH = Symbol('ORG_MICROSOFT_FETCH');

export const defaultOrgMicrosoftFetch: OrgMicrosoftFetch = (url, init) => fetch(url, init);

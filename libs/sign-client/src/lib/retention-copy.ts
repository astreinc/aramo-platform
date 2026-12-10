// P0-HONESTY-1 (LOCKED) H-4 — Document retention says whose documents it governs: "your documents"
// on a Personal account (the person owns their own tenant), "your organization's documents" on
// Business. ONE string pair (web; the app has no retention settings). UAT PR #1203 2026-12-11.
export const RETENTION_INTRO_COPY: Readonly<Record<'personal' | 'business', string>> = {
  personal:
    'Choose how long your completed, declined and voided envelopes keep your documents. Purged envelopes wait 14 days in a purge queue, then your documents are deleted permanently.',
  business:
    'Choose how long completed, declined and voided envelopes keep your organization’s documents. Purged envelopes wait 14 days in a purge queue, then their documents are deleted permanently.',
};

export function retentionIntroCopy(workspace: string | null | undefined): string {
  return workspace === 'personal' ? RETENTION_INTRO_COPY.personal : RETENTION_INTRO_COPY.business;
}

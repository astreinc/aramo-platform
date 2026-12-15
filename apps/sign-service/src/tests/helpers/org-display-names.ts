import type { OrgUserDisplayNameReader } from '@aramo/template-fill';

// Documents Amendment A3 (LOCKED) A3-9 / D-8 — TEST-ONLY stand-in for org-service's user display-name
// operation (ORG_USER_DISPLAY_NAME_READER), which SenderContextService and SenderTemplateStudioService
// read the Personal workspace label's name through. ONE shared helper for every sender-context spec
// (the behaviour is uniform): it answers from the spec's own user fake — the same store org-service's
// OrgDirectoryService answers the operation from (findUserById(..).display_name) — so each spec keeps
// the label it asserted before.
export function orgDisplayNamesFrom(identity: unknown): OrgUserDisplayNameReader & { displayName: OrgUserDisplayNameReader['displayName'] } {
  const users = identity as { findUserById?: (id: string) => Promise<{ display_name?: string | null } | null> };
  return {
    async displayName(user_id: string): Promise<string | null> {
      if (typeof users?.findUserById !== 'function') return null;
      return (await users.findUserById(user_id))?.display_name ?? null;
    },
  };
}


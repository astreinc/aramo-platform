import type { OrgIdentityDirectory } from '@aramo/org-connections';

// Aramo-Sign-Mobile-Amendment-M-A13-Field-Test-Remediation-v1_0-LOCKED R-3 — the sender
// label a recipient sees ("From …"). A BUSINESS tenant shows its organization name (branding
// display_name, else the workspace name), as before. A PERSONAL tenant shows the sender's own
// display name: its stored name carries a uniqueness suffix ("<name> (Personal xxxxxxxx)")
// that never appears on a user-visible surface. Display only — nothing stored is renamed.
//
// The plain display name is used (not personalWorkspaceLabel's "<name> — Personal"): the
// recipient is told who sent the document, not the sender's account type.
//
// D-7(b) R-3 — the tenant and the sender come from org-service's read contracts (tenants/by-id,
// users/by-id in the envelope's tenant). A failed read shows no label, as before.

export type SenderLabelSources = Pick<OrgIdentityDirectory, 'tenant' | 'user'>;

export async function recipientSenderLabel(org: SenderLabelSources, tenant_id: string, created_by: string | null): Promise<string | null> {
  const tenant = await org.tenant({ tenant_id }).catch(() => null);
  if (tenant === null) return null;
  if (tenant.kind === 'PERSONAL') {
    if (created_by === null) return null;
    const user = await org.user({ tenant_id, user_id: created_by }).catch(() => null);
    const name = (user?.display_name ?? '').trim();
    return name.length > 0 ? name : null;
  }
  const display = (tenant.display_name ?? '').trim();
  return display.length > 0 ? display : tenant.name;
}

import { describe, expect, it, vi } from 'vitest';
import type { OrgPlatformConsole } from '@aramo/org-connections';
import { CommercialOrgDirectoryMethodUnavailableError } from '@aramo/commerce-contracts';

import { commercialOrgDirectoryOf, platformRolesOf } from '../app/platform/org-platform-commands.module.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 — platform-admin's CCP paths read the platform
// roles from org-service's live operator roster (the create-time role-change target check and the roster's
// last-owner flag); every identity write is org-service's command and is refused here (fail closed).

const T = '01900000-0000-7000-8000-000000000100';
const A = '01900000-0000-7000-8000-0000000fb001';
const B = '01900000-0000-7000-8000-0000000fb002';

function consoleWith(operators: Array<{ user_id: string; role_keys: string[]; scope_keys: string[] }>) {
  const read = vi.fn(async (q: { tenant_id: string; user_ids: readonly string[] | null }) => ({ operators: operators.filter((o) => q.user_ids === null || q.user_ids.includes(o.user_id)) }));
  return { console: { operators: read } as unknown as OrgPlatformConsole, read };
}

describe('D-7(b) R-6 — platform-admin platform-role binding', () => {
  const roster = [
    { user_id: A, role_keys: ['platform_owner', 'super_admin'], scope_keys: [] },
    { user_id: B, role_keys: ['commercial_ops'], scope_keys: [] },
  ];

  it('the directory carries the platform-role port', () => {
    expect(commercialOrgDirectoryOf(consoleWith(roster).console).platformRoles).toBeDefined();
  });

  it('subject: a roster member with its role keys (no membership id over HTTP); absent ⇒ not a member', async () => {
    const { console, read } = consoleWith(roster);
    const roles = platformRolesOf(console);
    expect(await roles.subject({ platform_tenant_id: T, user_id: A, lock: true })).toEqual({ is_platform_member: true, membership_id: null, role_keys: ['platform_owner', 'super_admin'] });
    expect(read).toHaveBeenCalledWith({ tenant_id: T, user_ids: [A] });
    expect(await roles.subject({ platform_tenant_id: T, user_id: '01900000-0000-7000-8000-0000000fb0ff', lock: false })).toEqual({ is_platform_member: false, membership_id: null, role_keys: [] });
  });

  it('owners: the roster members holding platform_owner', async () => {
    expect(await platformRolesOf(consoleWith(roster).console).owners(T)).toEqual([A]);
  });

  it('writes and the bootstrap reads are refused (org-service commands only)', async () => {
    const roles = platformRolesOf(consoleWith(roster).console);
    await expect(roles.grant(undefined, { platform_tenant_id: T, membership_id: 'm', user_id: A, role_key: 'x', id: 'i' })).rejects.toBeInstanceOf(CommercialOrgDirectoryMethodUnavailableError);
    await expect(roles.revoke(undefined, { platform_tenant_id: T, membership_id: 'm', user_id: A, role_key: 'x' })).rejects.toBeInstanceOf(CommercialOrgDirectoryMethodUnavailableError);
    await expect(roles.bootstrapTargets(undefined, { email: 'e', platform_tenant_id: T, role_key: 'super_admin' })).rejects.toBeInstanceOf(CommercialOrgDirectoryMethodUnavailableError);
    await expect(roles.membershipId(undefined, { platform_tenant_id: T, user_id: A })).rejects.toBeInstanceOf(CommercialOrgDirectoryMethodUnavailableError);
  });
});

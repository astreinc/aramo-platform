import { describe, expect, it, vi } from 'vitest';

import { CommercialOrgDirectoryUnboundError, requirePlatformRoles, type CommercialPlatformRoles } from '../lib/commercial/commercial-org-directory.port.js';
import { RoleChangeApplyError, grantPlatformRole, revokePlatformRole } from '../lib/commercial/commercial-role-change.js';
import { runPlatformOwnerBootstrap } from '../lib/commercial/commercial-platform-owner-bootstrap.js';
import type { PrismaService } from '../lib/prisma/prisma.service.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 — libs/subscription keeps the role-change rules;
// the identity side is the platform-role port, given the caller's transaction (PO ruling H2: one transaction).

const T = '01900000-0000-7000-8000-000000000100';
const U = '01900000-0000-7000-8000-0000000fc001';
const M = '01900000-0000-7000-8000-0000000fc002';

function port(over: Partial<CommercialPlatformRoles> = {}): CommercialPlatformRoles {
  return {
    subject: vi.fn(async () => ({ is_platform_member: true, membership_id: M, role_keys: ['super_admin'] })),
    owners: vi.fn(async () => []),
    grant: vi.fn(async (_tx, q) => ({ ok: true as const, membership_role_id: q.id })),
    revoke: vi.fn(async () => ({ ok: true as const, membership_role_id: 'mr' })),
    bootstrapTargets: vi.fn(async () => []),
    membershipId: vi.fn(async () => M),
    ...over,
  };
}
const tx = { commercialOperatorAttestation: { findFirst: vi.fn(async () => null) } } as never;

describe('D-7(b) R-6 — the platform-role port', () => {
  it('unbound ⇒ CommercialOrgDirectoryUnboundError (fail closed)', () => {
    expect(() => requirePlatformRoles(undefined)).toThrow(CommercialOrgDirectoryUnboundError);
    expect(() => requirePlatformRoles({ tenants: vi.fn(), users: vi.fn(), operators: vi.fn() })).toThrow(CommercialOrgDirectoryUnboundError);
  });

  it('grant: the write runs on the CALLER transaction with the locked subject membership', async () => {
    const p = port();
    await grantPlatformRole(p, tx, T, { user_id: U, role_key: 'platform_owner', id: 'id-1' });
    expect(p.subject).toHaveBeenCalledWith({ platform_tenant_id: T, user_id: U, lock: true }, tx);
    expect(p.grant).toHaveBeenCalledWith(tx, { platform_tenant_id: T, membership_id: M, user_id: U, role_key: 'platform_owner', id: 'id-1' });
  });

  it('grant refusals: not a member, already held, not in the catalog', async () => {
    await expect(grantPlatformRole(port({ subject: async () => ({ is_platform_member: false, membership_id: null, role_keys: [] }) }), tx, T, { user_id: U, role_key: 'x' })).rejects.toMatchObject({ reason: 'SUBJECT_NOT_PLATFORM_MEMBER' });
    await expect(grantPlatformRole(port(), tx, T, { user_id: U, role_key: 'super_admin' })).rejects.toMatchObject({ reason: 'ROLE_ALREADY_HELD' });
    await expect(grantPlatformRole(port({ grant: async () => ({ ok: false, reason: 'ROLE_NOT_IN_CATALOG' }) }), tx, T, { user_id: U, role_key: 'nope' })).rejects.toMatchObject({ reason: 'ROLE_NOT_IN_CATALOG', detail: { role_key: 'nope' } });
  });

  it('revoke: ROLE_NOT_HELD from the port is a RoleChangeApplyError', async () => {
    const err = await revokePlatformRole(port({ revoke: async () => ({ ok: false, reason: 'ROLE_NOT_HELD' }) }), tx, T, { user_id: U, role_key: 'super_admin' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RoleChangeApplyError);
    expect(err).toMatchObject({ reason: 'ROLE_NOT_HELD', detail: { user_id: U, role_key: 'super_admin' } });
  });

  it('bootstrap: the arguments are checked first; then an unbound port fails closed before any database access', async () => {
    const prisma = {} as PrismaService;
    await expect(runPlatformOwnerBootstrap(prisma, undefined, { po_authorization_ref: 'x', human_ref_hash: 'bad', executed_by: 'e', correlation_id: 'c' })).rejects.toMatchObject({ refusal: 'INVALID_ARGUMENT' });
    await expect(runPlatformOwnerBootstrap(prisma, undefined, { po_authorization_ref: 'PO-1', human_ref_hash: 'a'.repeat(64), executed_by: 'e', correlation_id: 'c' })).rejects.toBeInstanceOf(CommercialOrgDirectoryUnboundError);
  });
});

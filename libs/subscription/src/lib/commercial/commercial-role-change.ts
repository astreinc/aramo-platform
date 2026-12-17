import { createHash } from 'node:crypto';

import { v7 as uuidv7 } from 'uuid';
import {
  type CommercialPlatformRoleWrite,
  type CommercialPlatformRoles,
  RoleChangeApplyError,
  PlatformSubjectFacts,
} from '@aramo/commerce-contracts';

import type { PrismaService } from '../prisma/prisma.service.js';

// CCP-A9 (PBD §5.1 row A9; Inc-1 Closure Amendment A1 A1-3; T2-F1-H3 Amendment A1 A1-2,
// A1-4) — the rules of a platform role change. D-7(b) R-6: the identity access itself is
// org-service's — the platform-role port (CommercialPlatformRoles, COMMERCIAL_ORG_DIRECTORY.platformRoles)
// that org-service binds in-process (libs/identity); this file keeps only the rules (no identity SQL, no
// @aramo/identity import). Callers:
//   - the one-time D7 bootstrap command (commercial-platform-owner-bootstrap.ts), run inside org-service on its
//     own login (aramo_org_rw reaches `subscription` and `identity`: ONE transaction, PO ruling H2), and
//   - the reads of the governed role change's create-time checks (readPlatformSubject, effectivePlatformOwners).
// The governed ROLE_GRANT / ROLE_REVOKE apply no longer writes identity rows from here: COMMERCE-OWNER-1
// (LOCKED bddec0fe) D-3 + RQ-1 (S4d) — commerce commits the change request, then org-service applies the role
// (commercial-platform-role-sync.port.ts; roles/replace governed platform mode).
// Every role write bumps the subject's AuthorizationVersion in the same transaction (the
// HF-AUTH-1 rule every identity role write follows). The last-effective-platform_owner
// trigger (identity migration 20261025180000) is the DB authority for removals.

type Tx = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];
type Client = PrismaService | Tx;

/**
 * The subject's live platform membership and roles (org-service's, through the platform-role port; `lock` holds the
 * membership row in the owner's in-process binding) and the subject's D9 attestation (subscription's).
 */
export async function readPlatformSubject(roles: CommercialPlatformRoles, client: Client, platform_tenant_id: string, user_id: string, lock = false): Promise<PlatformSubjectFacts> {
  const s = await roles.subject({ platform_tenant_id, user_id, lock }, client);
  const att = await client.commercialOperatorAttestation.findFirst({ where: { user_id, revoked_at: null }, select: { id: true } });
  return { user_id, is_platform_member: s.is_platform_member, membership_id: s.membership_id, role_keys: [...s.role_keys].sort(), attestation_id: att?.id ?? null };
}

/** Effective platform_owner holders (A1-4 definition): active User, active sentinel membership, platform_owner. */
export async function effectivePlatformOwners(roles: CommercialPlatformRoles, client: Client, platform_tenant_id: string): Promise<string[]> {
  return roles.owners(platform_tenant_id, client);
}

function written(out: CommercialPlatformRoleWrite, input: { user_id: string; role_key: string }): { membership_role_id: string } {
  if (out.ok) return { membership_role_id: out.membership_role_id };
  throw new RoleChangeApplyError(out.reason, out.reason === 'ROLE_NOT_IN_CATALOG' ? { role_key: input.role_key } : { user_id: input.user_id, role_key: input.role_key });
}

/**
 * Grants `role_key` on the subject's sentinel membership. Throws RoleChangeApplyError when
 * the subject is not a platform member or already holds the role. With `id`, the row id is
 * that value and an existing row is left untouched (`update: {}` semantics).
 */
export async function grantPlatformRole(roles: CommercialPlatformRoles, tx: Tx, platform_tenant_id: string, input: { user_id: string; role_key: string; id?: string }): Promise<{ membership_role_id: string }> {
  const subject = await readPlatformSubject(roles, tx, platform_tenant_id, input.user_id, true);
  if (!subject.is_platform_member || subject.membership_id === null) throw new RoleChangeApplyError('SUBJECT_NOT_PLATFORM_MEMBER', { user_id: input.user_id });
  if (subject.role_keys.includes(input.role_key)) throw new RoleChangeApplyError('ROLE_ALREADY_HELD', { user_id: input.user_id, role_key: input.role_key });
  return written(await roles.grant(tx, { platform_tenant_id, membership_id: subject.membership_id, user_id: input.user_id, role_key: input.role_key, id: input.id ?? uuidv7() }), input);
}

/** Removes `role_key` from the subject's sentinel membership; the DB last-owner trigger is the authority. */
export async function revokePlatformRole(roles: CommercialPlatformRoles, tx: Tx, platform_tenant_id: string, input: { user_id: string; role_key: string }): Promise<{ membership_role_id: string }> {
  const subject = await readPlatformSubject(roles, tx, platform_tenant_id, input.user_id, true);
  if (!subject.is_platform_member || subject.membership_id === null) throw new RoleChangeApplyError('SUBJECT_NOT_PLATFORM_MEMBER', { user_id: input.user_id });
  return written(await roles.revoke(tx, { platform_tenant_id, membership_id: subject.membership_id, user_id: input.user_id, role_key: input.role_key }), input);
}

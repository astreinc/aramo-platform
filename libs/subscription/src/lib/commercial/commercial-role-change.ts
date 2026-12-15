import { createHash } from 'node:crypto';

import { v7 as uuidv7 } from 'uuid';

import type { PrismaService } from '../prisma/prisma.service.js';

import type { CommercialPlatformRoleWrite, CommercialPlatformRoles } from './commercial-org-directory.port.js';

// CCP-A9 (PBD §5.1 row A9; Inc-1 Closure Amendment A1 A1-3; T2-F1-H3 Amendment A1 A1-2,
// A1-4) — the identity-side writes of a platform role change, run inside the CALLER's
// subscription transaction. D-7(b) R-6: the identity access itself is org-service's — the
// platform-role port (CommercialPlatformRoles, COMMERCIAL_ORG_DIRECTORY.platformRoles) that
// org-service binds in-process (libs/identity) and that receives this transaction client; this
// file keeps only the rules (no identity SQL, no @aramo/identity import). Two callers only:
//   - the governed ROLE_GRANT / ROLE_REVOKE apply (CommercialChangeRequestService.applyRoleChange), and
//   - the single D7 bootstrap command (commercial-platform-owner-bootstrap.ts).
// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 + PO ruling H2 (2026-12-15): both callers
// execute ONLY inside org-service — its commands POST /internal/org/commercial/role-change/apply and
// /internal/org/commercial/platform-owner-bootstrap, on org-service's own login (aramo_org_rw reaches
// `subscription` and `identity`), so the whole change stays ONE transaction in the identity owner.
// platform-admin and the bootstrap CLI reach them only through those signed commands
// (COMMERCIAL_ROLE_CHANGE_COMMAND; @aramo/org-connections OrgPlatformCommandsHttpClient).
// Every role write bumps the subject's AuthorizationVersion in the same transaction (the
// HF-AUTH-1 rule every identity role write follows). The last-effective-platform_owner
// trigger (identity migration 20261025180000) is the DB authority for removals.

type Tx = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];
type Client = PrismaService | Tx;

export const PLATFORM_OWNER_ROLE_KEY = 'platform_owner';

/** The DB marker raised by identity.ccp_a9_assert_platform_keeps_owner(). */
export const PLATFORM_LAST_OWNER_DB_MARKER = 'platform_last_owner';

export type RoleChangeApplyReason = 'SUBJECT_NOT_PLATFORM_MEMBER' | 'ROLE_NOT_IN_CATALOG' | 'ROLE_ALREADY_HELD' | 'ROLE_NOT_HELD' | 'PLATFORM_LAST_OWNER' | 'ATTESTATION_CONFLICT';

export class RoleChangeApplyError extends Error {
  constructor(
    readonly reason: RoleChangeApplyReason,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(`role change not applied (${reason})`);
    this.name = 'RoleChangeApplyError';
  }
}

function errorText(err: unknown): string {
  const parts: string[] = [];
  if (err instanceof Error) parts.push(err.message);
  const e = err as { meta?: unknown; cause?: { message?: unknown } } | null;
  try {
    parts.push(JSON.stringify(e?.meta ?? {}));
  } catch {
    /* non-serialisable meta */
  }
  if (typeof e?.cause?.message === 'string') parts.push(e.cause.message);
  return parts.join(' | ');
}

/** True when `err` is the DB last-effective-platform_owner refusal. */
export function isPlatformLastOwnerViolation(err: unknown): boolean {
  if (err === null || typeof err !== 'object' || err instanceof RoleChangeApplyError) return false;
  return errorText(err).includes(PLATFORM_LAST_OWNER_DB_MARKER);
}

export interface PlatformSubjectFacts {
  user_id: string;
  /** An active User with an active membership in the platform sentinel tenant. */
  is_platform_member: boolean;
  membership_id: string | null;
  role_keys: string[];
  /** The active D9 attestation id, or null. */
  attestation_id: string | null;
}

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

/** A deterministic membership-role id (the bootstrap's "stable, deterministic id", A1-2(4)). */
export function deterministicMembershipRoleId(seed: string): string {
  const h = createHash('sha256').update(seed, 'utf8').digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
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

import { createHash } from 'node:crypto';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of commercial-role-change.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

export const PLATFORM_OWNER_ROLE_KEY = 'platform_owner';

/** The DB marker raised by identity.ccp_a9_assert_platform_keeps_owner(). */
export const PLATFORM_LAST_OWNER_DB_MARKER = 'platform_last_owner';

// COMMERCE-OWNER-1 S4d: ROLE_CHANGE_REFUSED — org-service refused the governed platform role change for a reason
// none of the others names (the reason it gave is in the detail).
export type RoleChangeApplyReason = 'SUBJECT_NOT_PLATFORM_MEMBER' | 'ROLE_NOT_IN_CATALOG' | 'ROLE_ALREADY_HELD' | 'ROLE_NOT_HELD' | 'PLATFORM_LAST_OWNER' | 'ATTESTATION_CONFLICT' | 'ROLE_CHANGE_REFUSED';

export class RoleChangeApplyError extends Error {
  constructor(
    readonly reason: RoleChangeApplyReason,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(`role change not applied (${reason})`);
    this.name = 'RoleChangeApplyError';
  }
}

export function errorText(err: unknown): string {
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

/** A deterministic membership-role id (the bootstrap's "stable, deterministic id", A1-2(4)). */
export function deterministicMembershipRoleId(seed: string): string {
  const h = createHash('sha256').update(seed, 'utf8').digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

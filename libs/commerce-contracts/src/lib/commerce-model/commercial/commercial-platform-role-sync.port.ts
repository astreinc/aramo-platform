import { RoleChangeApplyError, type RoleChangeApplyReason } from './commercial-role-change.contract.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) D-3 + ruling RQ-1 (PO 2026-12-16), S4d — the identity side of a governed CCP
// ROLE_GRANT / ROLE_REVOKE. The change request is commerce's (subscription schema); the platform roles are
// org-service's (identity schema). PO ruling H2's single transaction across both is replaced by:
//   1. precheck   `replace({ dry_run: true })` — org-service runs the role change with its own rules and the
//                 last-effective-platform_owner trigger, then rolls it back; a refusal refuses the apply (the
//                 request stays APPROVED, as before);
//   2. commit     the change request APPLIED + its CommercialRoleSync row PENDING (one subscription transaction);
//   3. sync       `replace({ dry_run: false })`, idempotent on change_request_id → DONE; a transient failure stays
//                 PENDING for the retry worker (backoff); a permanent refusal → REFUSED + the ROLE_SYNC_REFUSED
//                 operational alert, never reverted automatically.
// commerce-service binds this port to org-service's roles/replace (governed platform mode, signed as `commerce`);
// the gated DB specs bind it in-process (in-process-role-change.testing.ts). Unbound: the apply is refused (fail
// closed).
//
// The binding's contract: a PERMANENT refusal is thrown as RoleChangeApplyError (commercial-role-change.ts) with
// its typed reason; ANY other throw is transient (retried).

export const COMMERCIAL_PLATFORM_ROLE_SYNC = 'COMMERCIAL_PLATFORM_ROLE_SYNC';

export interface CommercialPlatformRoleSyncInput {
  platform_tenant_id: string;
  /** The subject of the governed change. */
  user_id: string;
  /** The platform role keys the change adds (a grant: one) … */
  add: string[];
  /** … and removes (a revoke: one). Applied against the subject's LIVE roles. */
  remove: string[];
  /** The idempotency key. */
  change_request_id: string;
  /** The approver whose approval completed the chain, or null for the retry worker (a system actor). */
  actor_user_id: string | null;
  request_id: string;
  /** The precheck: nothing is kept. */
  dry_run: boolean;
}

export interface CommercialPlatformRoleSyncResult {
  /** False when there was nothing to do (the subject already held the target roles). */
  changed: boolean;
  before_role_keys: string[];
  role_keys: string[];
}

export interface CommercialPlatformRoleSync {
  replace(input: CommercialPlatformRoleSyncInput): Promise<CommercialPlatformRoleSyncResult>;
}

/** The role-sync states (subscription."CommercialRoleSync".role_sync_state, CHECK). */
export const COMMERCIAL_ROLE_SYNC_STATES = ['PENDING', 'DONE', 'REFUSED'] as const;
export type CommercialRoleSyncState = (typeof COMMERCIAL_ROLE_SYNC_STATES)[number];

/** The retry backoff: 60 s after the first attempt, doubling, capped at 1 hour. */
export const COMMERCIAL_ROLE_SYNC_BACKOFF_BASE_MS = 60_000;
export const COMMERCIAL_ROLE_SYNC_BACKOFF_MAX_MS = 3_600_000;

export function commercialRoleSyncBackoffMs(attempts: number): number {
  const n = Math.max(0, Math.min(attempts, 16));
  return Math.min(COMMERCIAL_ROLE_SYNC_BACKOFF_BASE_MS * 2 ** Math.max(0, n - 1), COMMERCIAL_ROLE_SYNC_BACKOFF_MAX_MS);
}

// ── the binding over org-service's roles/replace (governed platform mode) ───────────────────────────────────────

/** The roles/replace command, structurally (@aramo/org-connections OrgIdentityCommands.replaceRoles, V1). */
export interface CommercialOrgRolesReplace {
  replaceRoles(req: {
    tenant_id: string;
    user_id: string;
    role_keys: string[];
    actor: { actor_type: 'user' | 'system'; actor_id: string | null };
    request_id: string;
    change_request_id?: string;
    expected_role_keys?: string[];
    dry_run?: boolean;
  }): Promise<{ changed: boolean; before_role_keys: string[]; role_keys: string[] }>;
}

/**
 * org-service's typed refusal, read from the shapes it reaches commerce in: the AramoError commerce-service's client
 * re-raises (statusCode + context.details — commerceOrgCommandRefused), the default OrgCommandRefusedError
 * (refusal.status + refusal.details), and the AramoError org-service's handler throws in-process (the gated spec).
 * A 503 OrgCommandUnavailableError (statusCode 503) reads as status 503: transient.
 */
function orgRefusalOf(e: unknown): { status: number; reason: string | null; code: string | null } | null {
  if (e === null || typeof e !== 'object') return null;
  const err = e as { status?: unknown; statusCode?: unknown; code?: unknown; details?: unknown; context?: unknown; refusal?: unknown };
  const obj = (v: unknown): Record<string, unknown> | null => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null);
  const refusal = obj(err.refusal);
  const status = typeof err.statusCode === 'number' ? err.statusCode : typeof err.status === 'number' ? err.status : typeof refusal?.['status'] === 'number' ? (refusal['status'] as number) : null;
  if (status === null) return null;
  const details = obj(obj(err.context)?.['details']) ?? obj(err.details) ?? obj(refusal?.['details']) ?? {};
  const code = typeof err.code === 'string' ? err.code : typeof refusal?.['code'] === 'string' ? (refusal['code'] as string) : null;
  return { status, reason: typeof details['reason'] === 'string' ? details['reason'] : null, code };
}

/**
 * COMMERCE-OWNER-1 S4d — COMMERCIAL_PLATFORM_ROLE_SYNC over org-service's roles/replace, governed platform mode
 * (commerce-service binds it to its signed OrgIdentityCommandsHttpClient, caller `commerce`; the org-service gated
 * spec binds it to the handler in-process). The governed change travels as the difference expected_role_keys →
 * role_keys (a grant: [] → [key], a revoke: [key] → []), applied by org-service against the live roles; the
 * change_request_id is the idempotency key. org-service's refusals (4xx) are PERMANENT — thrown as
 * RoleChangeApplyError with the typed reason; anything else (503 ORG_SERVICE_UNAVAILABLE, a timeout) is rethrown
 * unchanged: transient, retried.
 */
export function commercialPlatformRoleSyncOverOrg(org: CommercialOrgRolesReplace): CommercialPlatformRoleSync {
  const refused = (reason: RoleChangeApplyReason, detail: Record<string, unknown>): RoleChangeApplyError => new RoleChangeApplyError(reason, detail);
  return {
    replace: async (input) => {
      try {
        const r = await org.replaceRoles({
          tenant_id: input.platform_tenant_id,
          user_id: input.user_id,
          role_keys: [...input.add],
          expected_role_keys: [...input.remove],
          change_request_id: input.change_request_id,
          dry_run: input.dry_run,
          actor: input.actor_user_id === null ? { actor_type: 'system', actor_id: null } : { actor_type: 'user', actor_id: input.actor_user_id },
          request_id: input.request_id,
        });
        return { changed: r.changed, before_role_keys: [...r.before_role_keys], role_keys: [...r.role_keys] };
      } catch (e) {
        const o = orgRefusalOf(e);
        if (o === null || o.status < 400 || o.status >= 500) throw e;
        const detail = { org_status: o.status, org_code: o.code, org_reason: o.reason };
        if (o.status === 404) throw refused('SUBJECT_NOT_PLATFORM_MEMBER', detail);
        if (o.reason === 'role_not_in_catalog') throw refused('ROLE_NOT_IN_CATALOG', detail);
        if (o.reason === 'platform_last_owner') throw refused('PLATFORM_LAST_OWNER', detail);
        if (o.status === 401 || o.status === 408 || o.status === 429) throw e;
        throw refused('ROLE_CHANGE_REFUSED', detail);
      }
    },
  };
}


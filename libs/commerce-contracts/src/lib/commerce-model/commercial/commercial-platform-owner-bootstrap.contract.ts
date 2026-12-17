// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of commercial-platform-owner-bootstrap.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

// CCP-A9 — the D7 platform-owner bootstrap command (T2-F1-H3 Amendment A1 A1-2; Inc-1
// Closure Amendment A1 A1-3(b)). It is the ONLY non-governed path that grants a platform
// role, and it is one-shot:
//
//   (1) Outside the protected seed files: nothing here is imported by seed.ts,
//       seed-platform-owner.ts or seed-astre.ts, and deploy/seed-prod.sh never invokes it.
//   (2) One target, one role: the target is resolved as the single user satisfying the
//       T2-F1-H3 :28 relationship (email purush@aramo.ai, membership in the Aramo Platform
//       sentinel tenant, holding super_admin). It grants exactly platform_owner on that
//       existing membership. It takes NO user, email, tenant or role argument; it creates no
//       user, membership, tenant, credential or Cognito object.
//   (3) One-time: it refuses once any active platform_owner exists who is not the target,
//       and once a bootstrap grant event exists. Target already platform_owner → success, no
//       write.
//   (4) Idempotent: a re-run writes nothing. The membership-role row has a deterministic id
//       and `ON CONFLICT DO NOTHING` (`update: {}` semantics, :31).
//   (5) Audited: exactly one CommercialAuditEvent, is_exception = true, kind BOOTSTRAP
//       (granted_source MIGRATION), with the target user id, the role, the executing host
//       context and the PO authorization reference. DB backstops: one BOOTSTRAP attestation
//       ever, one bootstrap event ever (subscription migration 20261025180100).
//   (6) It also writes the operator's D9 attestation (method BOOTSTRAP, self), closing
//       TD-A3-3 for the first operator.
//   (7) Production execution is a production write: separately PO-authorized (A1-2(7)).

/** T2-F1-H3 :28 — the bound operator. Fixed: never an argument (A1-2(2)). */
export const BOOTSTRAP_TARGET_EMAIL = 'purush@aramo.ai';

/** The Aramo Platform sentinel tenant (libs/auth PLATFORM_TENANT_SENTINEL_ID; pinned by the A9 spec). */
export const BOOTSTRAP_PLATFORM_TENANT_ID = '01900000-0000-7000-8000-000000000100';

export const PLATFORM_OWNER_BOOTSTRAP_EVENT = 'COMMERCIAL_PLATFORM_OWNER_BOOTSTRAPPED';

export type PlatformOwnerBootstrapRefusal =
  | 'TARGET_NOT_FOUND'
  | 'TARGET_AMBIGUOUS'
  | 'TARGET_INACTIVE'
  | 'ALREADY_BOOTSTRAPPED'
  | 'OTHER_PLATFORM_OWNER_EXISTS'
  | 'HUMAN_REF_IN_USE'
  | 'INVALID_ARGUMENT';

export class PlatformOwnerBootstrapRefusedError extends Error {
  constructor(
    readonly refusal: PlatformOwnerBootstrapRefusal,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(`platform-owner bootstrap refused (${refusal})`);
    this.name = 'PlatformOwnerBootstrapRefusedError';
  }
}

export interface PlatformOwnerBootstrapInput {
  /** The PO authorization reference for this execution (recorded, never interpreted). */
  po_authorization_ref: string;
  /** D9: SHA-256 hex of the operator's attested human reference (no PII). */
  human_ref_hash: string;
  /** The executing principal or host context (recorded). */
  executed_by: string;
  correlation_id: string;
  now?: Date;
}

export type PlatformOwnerBootstrapResult =
  | { outcome: 'GRANTED'; user_id: string; membership_role_id: string; attestation_id: string; audit_event_id: string }
  | { outcome: 'NOOP_ALREADY_GRANTED'; user_id: string };

export const SHA256_HEX = /^[0-9a-f]{64}$/;

/** The argument checks (the CLI runs them before it calls org-service; the command runs them again). */
export function assertBootstrapArguments(input: { po_authorization_ref: unknown; human_ref_hash: unknown }): void {
  if (typeof input.po_authorization_ref !== 'string' || input.po_authorization_ref.trim().length < 3 || input.po_authorization_ref.length > 500) {
    throw new PlatformOwnerBootstrapRefusedError('INVALID_ARGUMENT', { argument: 'po_authorization_ref' });
  }
  if (typeof input.human_ref_hash !== 'string' || !SHA256_HEX.test(input.human_ref_hash)) {
    throw new PlatformOwnerBootstrapRefusedError('INVALID_ARGUMENT', { argument: 'human_ref_hash' });
  }
}

// ---- CLI argument contract (A1-2(2): no redirecting argument) ----------------------------

/** The only flags the command accepts. Anything else — a user, email, tenant or role — is refused. */
export const BOOTSTRAP_CLI_FLAGS = ['--po-authorization-ref', '--human-ref-hash'] as const;

export function parseBootstrapArgs(argv: readonly string[]): { po_authorization_ref: string; human_ref_hash: string } {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (!(BOOTSTRAP_CLI_FLAGS as readonly string[]).includes(flag)) {
      throw new PlatformOwnerBootstrapRefusedError('INVALID_ARGUMENT', { unknown_argument: flag, accepted: [...BOOTSTRAP_CLI_FLAGS] });
    }
    if (values.has(flag)) throw new PlatformOwnerBootstrapRefusedError('INVALID_ARGUMENT', { duplicate_argument: flag });
    let value: string | undefined;
    if (eq !== -1) value = arg.slice(eq + 1);
    else {
      value = argv[i + 1];
      i += 1;
    }
    if (value === undefined || value.length === 0) throw new PlatformOwnerBootstrapRefusedError('INVALID_ARGUMENT', { missing_value: flag });
    values.set(flag, value);
  }
  const po = values.get('--po-authorization-ref');
  const human = values.get('--human-ref-hash');
  if (po === undefined) throw new PlatformOwnerBootstrapRefusedError('INVALID_ARGUMENT', { missing_argument: '--po-authorization-ref' });
  if (human === undefined) throw new PlatformOwnerBootstrapRefusedError('INVALID_ARGUMENT', { missing_argument: '--human-ref-hash' });
  return { po_authorization_ref: po, human_ref_hash: human };
}

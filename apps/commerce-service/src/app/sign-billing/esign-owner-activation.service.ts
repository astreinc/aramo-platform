import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  ORG_IDENTITY_COMMANDS,
  ORG_IDENTITY_DIRECTORY,
  OrgCommandRefusedError,
  type OrgIdentityCommands,
  type OrgIdentityDirectory,
} from '@aramo/org-connections';
import { AramoError } from '@aramo/common';

// Aramo Sign launch — governed subscribing-owner activation (Final Implementation
// Authorization: provisioning integrity + commercial authority).
//
// Sender privilege never comes from account creation alone. When a paid
// subscription opens, the user who started that checkout (recorded server-side
// in the CheckoutIntent, never asserted by a browser) must be the organization
// owner. ROLES-1 PR-2 (Directive v1.0 LOCKED §3.4; Conforming Amendment 9): the
// subscribing owner is the tenant's `tenant_owner` — no product-level owner role
// (sign_owner) is granted any more. A subscriber who already holds tenant_owner is
// ALREADY; one holding the organization authority (tenant_owner or tenant_admin)
// but not tenant_owner receives it — only while they are STILL an active member of
// that tenant. Anyone else is left as is and the outcome is reported, never
// silently widened. Idempotent. (Checkout itself needs sign:billing:manage, which
// only tenant_owner holds, so the grant branch is a heal path, not a promotion
// route.)

export const SUBSCRIBING_OWNER_ROLE = 'tenant_owner';
const ORGANIZATION_AUTHORITY_ROLES = new Set(['tenant_owner', 'tenant_admin']);

export type OwnerActivationOutcome = 'GRANTED' | 'ALREADY' | 'NOT_MEMBER' | 'NOT_ORG_AUTHORITY' | 'FAILED';

@Injectable()
export class EsignOwnerActivationService {
  private readonly log = new Logger(EsignOwnerActivationService.name);

  constructor(
    // D-7(b) R-3 — the membership, the user and the role keys come from org-service's read contracts.
    // R-4 — the role write is org-service's roles/replace command (caller commerce since COMMERCE-OWNER-1 S4a, was sign: may add tenant_owner to a
    // holder of tenant_owner/tenant_admin, system owner authority; org bumps the authorization version and
    // records the audit rows).
    @Inject(ORG_IDENTITY_DIRECTORY) private readonly org: OrgIdentityDirectory,
    @Inject(ORG_IDENTITY_COMMANDS) private readonly commands: OrgIdentityCommands,
  ) {}

  async activate(tenant_id: string, user_id: string, request_id: string): Promise<OwnerActivationOutcome> {
    try {
      const membership = await this.org.membership({ tenant_id, user_id }, request_id);
      if (membership === null || membership.is_active === false) return 'NOT_MEMBER';
      const user = await this.org.user({ tenant_id, user_id }, request_id);
      if (user === null || user.is_active === false) return 'NOT_MEMBER';
      const keys = membership.role_keys;
      if (keys.includes(SUBSCRIBING_OWNER_ROLE)) return 'ALREADY';
      if (!keys.some((k) => ORGANIZATION_AUTHORITY_ROLES.has(k))) return 'NOT_ORG_AUTHORITY';
      const role_keys = [...keys, SUBSCRIBING_OWNER_ROLE];
      // org-service runs the Sign-partition assignability gate (tenant must hold `sign`) and bumps the
      // principal's authz_version. ROLES-1 PR-1/PR-2 (§4.2) — the grant of tenant_owner is a system act
      // (the provider-verified subscription): actor system, the caller policy's 'system' owner authority.
      const r = await this.commands.replaceRoles({ tenant_id, user_id, role_keys, actor: { actor_type: 'system', actor_id: null }, request_id });
      if (!r.changed) return 'ALREADY';
      this.log.log(`granted ${SUBSCRIBING_OWNER_ROLE} to the subscribing owner (tenant ${tenant_id})`);
      return 'GRANTED';
    } catch (err) {
      // A refusal on a state that moved between the read and the command (the membership went, the roles changed).
      const reason = refusalReason(err);
      if (reason === 'membership_not_found') return 'NOT_MEMBER';
      if (reason === 'role_change_precondition_failed') return 'NOT_ORG_AUTHORITY';
      this.log.error(`subscribing-owner activation failed (tenant ${tenant_id}): ${(err as Error).message}`);
      return 'FAILED';
    }
  }
}

function refusalReason(err: unknown): unknown {
  if (err instanceof OrgCommandRefusedError) return err.refusal.details['reason'];
  if (err instanceof AramoError) return (err.context.details as Record<string, unknown> | undefined)?.['reason'];
  return undefined;
}

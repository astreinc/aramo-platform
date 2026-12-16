import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';
import { EFFECTIVE_AUTHORIZATION_RESOLVER, PLATFORM_TENANT_SENTINEL_ID, type EffectiveAuthorizationResolver } from '@aramo/auth';
import { AramoError } from '@aramo/common';
import { ESIGN_SCOPE } from '@aramo/identity-contracts';
import {
  ORG_BILLING_REGION_LOCK_CALLER_POLICY_V1,
  ORG_ROLES_REPLACE_ANY_KEY,
  ORG_ROLES_REPLACE_CALLER_POLICY_V1,
  ORG_ROLES_REPLACE_PLATFORM_ROLE_POLICY_V1,
  type OrgBillingRegionLockRequestV1,
  type OrgBillingRegionLockResultV1,
  type OrgIdentityCommandHandler,
  type OrgRolesReplaceRequestV1,
  type OrgRolesReplaceResultV1,
  type OrgS2sProductCaller,
  type OrgSignCustomRoleAssignedV1,
  type OrgSignCustomRoleCreateRequestV1,
  type OrgSignCustomRoleDeletedV1,
  type OrgSignCustomRoleDeleteRequestV1,
  type OrgSignCustomRoleMemberRequestV1,
  type OrgSignCustomRoleMembersV1,
  type OrgSignCustomRoleResultV1,
  type OrgSignCustomRolesV1,
  type OrgSignCustomRoleUnassignedV1,
  type OrgSignCustomRoleUpdateRequestV1,
  type OrgSignCustomRoleV1,
} from '@aramo/org-connections';

import { IdentityAuditRepository } from '../audit/identity-audit.repository.js';
import { AuthorizationVersionService } from '../authorization-version.service.js';
import { IdentityRepository } from '../identity.repository.js';
import { IdentityService } from '../identity.service.js';
import { inProcessCommercialPlatformRoles, type PlatformRolesSqlClient } from '../org-platform-console/commercial-platform-roles.js';
import { OrganizationRegionService } from '../organization-region.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SignCustomRoleService, type SignCustomRoleActor, type SignCustomRoleView } from '../sign-custom-role/sign-custom-role.service.js';
import { holdsSignSendAccess, seatGuardOf, type SeatLimitPort } from '../tenant-user/seat-limit.port.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 — the owner's command handler.
// org-service's /internal/org/ command controllers call exactly this (signed aramo-org-s2s-v2, caller
// lists, the verified caller passed in); nothing else in production calls it — every other service goes
// through OrgIdentityCommandsHttpClient (consumer specs bind the @aramo/common contract fake).
//
// roles/replace   validates the membership (active, of the requested tenant, active user), applies the
//                 verified caller's change policy (ORG_ROLES_REPLACE_CALLER_POLICY_V1), then the
//                 unchanged IdentityService.replaceMembershipRoles (assignability gate, union check,
//                 last-owner backstop, AuthorizationVersion bump in its transaction) and records
//                 identity.tenant_user.role_assigned / role_removed per non-empty delta (the Settings S3b
//                 audit seam; best-effort after the commit, as there).
//                 COMMERCE-OWNER-1 (LOCKED bddec0fe) D-3 + RQ-1 (S4d): a body with change_request_id is the
//                 GOVERNED PLATFORM MODE (replaceGovernedPlatformRoles below) — the identity side of a governed
//                 CCP ROLE_GRANT / ROLE_REVOKE (PO ruling H2's single transaction is now split: commerce commits
//                 the change request, then calls this).
// sign custom     the unchanged SignCustomRoleService (tenant-scoped, anti-escalation, audit +
//   roles         AuthorizationVersion bump of the holders in each write's transaction), with the actor's
//                 Sign scopes resolved HERE (the R-1 resolver at the actor's current version, consumer
//                 sign) — never taken from the caller — and the actor required to hold sign:member:manage.
// billing-region  the unchanged OrganizationRegionService hold (idempotent: an existing hold is kept, never
//   lock          moved), limited to the regions the verified caller's policy lists
//                 (ORG_BILLING_REGION_LOCK_CALLER_POLICY_V1); identity.tenant.billing_region_locked when the
//                 hold is created (best-effort after the write, as the role audit). No authorization change.

const SIGN_MEMBER_MANAGE = ESIGN_SCOPE.MEMBER_MANAGE;

function notAllowed(requestId: string, reason: string, extra: Record<string, unknown> = {}): AramoError {
  return new AramoError('INSUFFICIENT_PERMISSIONS', 'This organization change is not allowed', 403, { requestId, details: { reason, ...extra } });
}

function toWire(r: SignCustomRoleView): OrgSignCustomRoleV1 {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    scope_keys: [...r.scope_keys],
    member_count: r.member_count,
    created_at: r.created_at.toISOString(),
    updated_at: r.updated_at.toISOString(),
  };
}

const sorted = (keys: readonly string[]): string[] => [...new Set(keys)].sort();

/** The DB last-effective-platform_owner refusal (identity.ccp_a9_assert_platform_keeps_owner, migration 20261025180000). */
function isPlatformLastOwner(err: unknown): boolean {
  const e = err as { message?: unknown; meta?: unknown; cause?: { message?: unknown } } | null;
  let blob = typeof e?.message === 'string' ? e.message : '';
  try {
    blob += JSON.stringify(e?.meta ?? {});
  } catch {
    /* non-serialisable meta */
  }
  if (typeof e?.cause?.message === 'string') blob += e.cause.message;
  return blob.includes('platform_last_owner');
}

@Injectable()
export class OrgIdentityCommandsService implements OrgIdentityCommandHandler {
  private readonly log = new Logger('OrgIdentityCommands');

  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityRepository,
    private readonly identityService: IdentityService,
    private readonly audit: IdentityAuditRepository,
    private readonly customRoles: SignCustomRoleService,
    private readonly versions: AuthorizationVersionService,
    private readonly regions: OrganizationRegionService,
    @Optional() @Inject(EFFECTIVE_AUTHORIZATION_RESOLVER) private readonly resolver?: EffectiveAuthorizationResolver,
  ) {}

  // ── roles/replace ──

  /**
   * `seatLimit` — the Sign seat limit org-service binds (the route passes it): applied only when the caller's
   * policy carries `seat_guard` and the change newly gives Sign send access (D-7(b) S3b, the operator invite).
   */
  async replaceRoles(caller: OrgS2sProductCaller, req: OrgRolesReplaceRequestV1, seatLimit?: SeatLimitPort): Promise<OrgRolesReplaceResultV1> {
    if (req.change_request_id !== undefined) return this.replaceGovernedPlatformRoles(caller, req);
    const requestId = req.request_id;
    const policy = ORG_ROLES_REPLACE_CALLER_POLICY_V1[caller];
    if (policy === undefined) throw notAllowed(requestId, 'role_change_not_allowed');
    const membership = await this.identity.findMembership({ user_id: req.user_id, tenant_id: req.tenant_id });
    const user = await this.prisma.user.findUnique({ where: { id: req.user_id }, select: { tenant_id: true, is_active: true } });
    const activeRequired = policy.allows_inactive_member !== true;
    if (membership === null || (activeRequired && !membership.is_active) || user === null || (activeRequired && !user.is_active) || user.tenant_id !== req.tenant_id) {
      throw new AramoError('NOT_FOUND', 'The user has no active membership in this tenant', 404, { requestId, details: { reason: 'membership_not_found' } });
    }
    const before = sorted(await this.identity.findRoleKeysForMembership(membership.id));
    const after = sorted(req.role_keys);
    const added = after.filter((k) => !before.includes(k));
    const removed = before.filter((k) => !after.includes(k));
    const base = { tenant_id: req.tenant_id, user_id: req.user_id, membership_id: membership.id, before_role_keys: before, role_keys: before };
    if (added.length === 0 && removed.length === 0) return { ...base, changed: false };
    const allows = (list: readonly string[], k: string): boolean => list.includes(ORG_ROLES_REPLACE_ANY_KEY) || list.includes(k);
    const outside = [...added.filter((k) => !allows(policy.may_add, k)), ...removed.filter((k) => !allows(policy.may_remove, k))];
    if (outside.length > 0) throw notAllowed(requestId, 'role_change_not_allowed', { role_keys: outside });
    if (policy.requires_any_held.length > 0 && !before.some((k) => policy.requires_any_held.includes(k))) {
      throw notAllowed(requestId, 'role_change_precondition_failed');
    }
    const role_ids = await this.identityService.resolveRoleIdsByKeys(after);
    const takesSeat = policy.seat_guard === true && holdsSignSendAccess(after) && !holdsSignSendAccess(before);
    const seat_guard = takesSeat ? seatGuardOf(seatLimit, req.tenant_id) : undefined;
    await this.identityService.replaceMembershipRoles({
      ...(seat_guard === undefined ? {} : { seat_guard }),
      membership_id: membership.id,
      tenant_id: req.tenant_id,
      role_keys: after,
      role_ids,
      request_id: requestId,
      owner_role_authority: policy.owner_role_authority,
    });
    const payload = { membership_id: membership.id, before_role_keys: before, after_role_keys: after, request_id: requestId, source: caller };
    if (added.length > 0) await this.auditBestEffort(req, 'identity.tenant_user.role_assigned', { ...payload, added_role_keys: added });
    if (removed.length > 0) await this.auditBestEffort(req, 'identity.tenant_user.role_removed', { ...payload, removed_role_keys: removed });
    return { ...base, role_keys: after, changed: true };
  }

  /**
   * COMMERCE-OWNER-1 (LOCKED bddec0fe) D-3 + RQ-1 (S4d) — the governed platform mode. The caller's platform policy
   * (ORG_ROLES_REPLACE_PLATFORM_ROLE_POLICY_V1), the platform sentinel tenant only. In ONE identity transaction: the
   * member's active platform membership (locked), the DIFFERENCE expected_role_keys → role_keys applied against the
   * LIVE roles (each insert / delete with its AuthorizationVersion bump — the platform-role SQL the governed apply ran
   * in-process before, libs/identity commercial-platform-roles.ts, unchanged), the last-effective-platform_owner
   * trigger as the DB authority. Nothing left to do (a replay of an applied change_request_id) answers
   * changed: false. dry_run runs the same transaction and rolls it back (the precheck). The audit rows carry the
   * change_request_id (best-effort after the commit, as the tenant mode).
   */
  private async replaceGovernedPlatformRoles(caller: OrgS2sProductCaller, req: OrgRolesReplaceRequestV1): Promise<OrgRolesReplaceResultV1> {
    const requestId = req.request_id;
    const policy = ORG_ROLES_REPLACE_PLATFORM_ROLE_POLICY_V1[caller];
    if (policy === undefined || req.tenant_id !== PLATFORM_TENANT_SENTINEL_ID) throw notAllowed(requestId, 'role_change_not_allowed');
    const expected = sorted(req.expected_role_keys ?? []);
    const target = sorted(req.role_keys);
    const add = target.filter((k) => !expected.includes(k));
    const remove = expected.filter((k) => !target.includes(k));
    const outside = [...add.filter((k) => !policy.may_add.includes(k)), ...remove.filter((k) => !policy.may_remove.includes(k))];
    if (outside.length > 0) throw notAllowed(requestId, 'role_change_not_allowed', { role_keys: outside });
    const roles = inProcessCommercialPlatformRoles();
    const dryRun = req.dry_run === true;
    const ROLLBACK = Symbol('dry-run rollback');
    let out: OrgRolesReplaceResultV1 | undefined;
    try {
      await this.prisma.$transaction(async (tx) => {
        const c = tx as unknown as PlatformRolesSqlClient;
        const subject = await roles.subject({ platform_tenant_id: req.tenant_id, user_id: req.user_id, lock: true }, c);
        if (!subject.is_platform_member || subject.membership_id === null) {
          throw new AramoError('NOT_FOUND', 'The user has no active platform membership', 404, { requestId, details: { reason: 'membership_not_found' } });
        }
        const before = sorted(subject.role_keys);
        const after = sorted([...before.filter((k) => !remove.includes(k)), ...add]);
        const toAdd = after.filter((k) => !before.includes(k));
        const toRemove = before.filter((k) => !after.includes(k));
        for (const role_key of toRemove) {
          const w = await roles.revoke(c, { platform_tenant_id: req.tenant_id, membership_id: subject.membership_id, user_id: req.user_id, role_key });
          if (!w.ok) throw this.platformRoleRefusal(w.reason, role_key, requestId);
        }
        for (const role_key of toAdd) {
          const w = await roles.grant(c, { platform_tenant_id: req.tenant_id, membership_id: subject.membership_id, user_id: req.user_id, role_key, id: uuidv7() });
          if (!w.ok) throw this.platformRoleRefusal(w.reason, role_key, requestId);
        }
        const changed = toAdd.length > 0 || toRemove.length > 0;
        out = { tenant_id: req.tenant_id, user_id: req.user_id, membership_id: subject.membership_id, before_role_keys: before, role_keys: after, changed, ...(dryRun ? { dry_run: true } : {}) };
        if (dryRun) throw ROLLBACK;
      });
    } catch (err) {
      if (err !== ROLLBACK) {
        if (err instanceof AramoError) throw err;
        if (isPlatformLastOwner(err)) {
          throw new AramoError('TENANT_LAST_OWNER', 'The platform must keep at least one active platform owner', 409, { requestId, details: { reason: 'platform_last_owner' } });
        }
        throw err;
      }
    }
    const result = out as OrgRolesReplaceResultV1;
    if (!dryRun && result.changed) {
      const added = result.role_keys.filter((k) => !result.before_role_keys.includes(k));
      const removed = result.before_role_keys.filter((k) => !result.role_keys.includes(k));
      const payload = { membership_id: result.membership_id, before_role_keys: result.before_role_keys, after_role_keys: result.role_keys, request_id: requestId, source: caller, change_request_id: req.change_request_id };
      if (added.length > 0) await this.auditBestEffort(req, 'identity.tenant_user.role_assigned', { ...payload, added_role_keys: added });
      if (removed.length > 0) await this.auditBestEffort(req, 'identity.tenant_user.role_removed', { ...payload, removed_role_keys: removed });
    }
    return result;
  }

  private platformRoleRefusal(reason: 'ROLE_NOT_IN_CATALOG' | 'ROLE_NOT_HELD', role_key: string, requestId: string): AramoError {
    // ROLE_NOT_HELD cannot follow the live read under the membership lock; it is refused rather than ignored.
    return reason === 'ROLE_NOT_IN_CATALOG'
      ? new AramoError('VALIDATION_ERROR', 'The role is not in the role catalog', 400, { requestId, details: { reason: 'role_not_in_catalog', role_key } })
      : new AramoError('VALIDATION_ERROR', 'The member does not hold the role', 400, { requestId, details: { reason: 'role_not_held', role_key } });
  }

  private async auditBestEffort(req: OrgRolesReplaceRequestV1, event_type: 'identity.tenant_user.role_assigned' | 'identity.tenant_user.role_removed', event_payload: Record<string, unknown>): Promise<void> {
    try {
      await this.audit.writeEvent({
        tenant_id: req.tenant_id,
        actor_type: req.actor.actor_type,
        actor_id: req.actor.actor_id,
        event_type,
        subject_id: req.user_id,
        event_payload,
        requestId: req.request_id,
      });
    } catch (err) {
      // The role change committed (with its authorization-version bump); the audit row is best-effort,
      // exactly as the Settings S3b role-assign seam.
      this.log.warn(`role change audit write failed (tenant ${req.tenant_id}): ${(err as Error).message}`);
    }
  }

  // ── tenants/billing-region/lock ──

  async lockBillingRegion(caller: OrgS2sProductCaller, req: OrgBillingRegionLockRequestV1): Promise<OrgBillingRegionLockResultV1> {
    const requestId = req.request_id;
    const policy = ORG_BILLING_REGION_LOCK_CALLER_POLICY_V1[caller];
    if (policy === undefined || !policy.regions.includes(req.region)) throw notAllowed(requestId, 'billing_region_lock_not_allowed', { region: req.region });
    const tenant = await this.prisma.tenant.findUnique({ where: { id: req.tenant_id }, select: { id: true } });
    if (tenant === null) throw new AramoError('NOT_FOUND', 'No tenant is on record', 404, { requestId, details: { reason: 'tenant_not_found' } });
    const before = await this.regions.regionOf(req.tenant_id);
    if (before !== null) return { tenant_id: req.tenant_id, region: before, changed: false };
    await this.regions.lock(req.tenant_id, req.region);
    // A concurrent lock may have won (createMany skipDuplicates): the hold on record is the answer.
    const after = (await this.regions.regionOf(req.tenant_id)) ?? req.region;
    const changed = after === req.region;
    if (changed) {
      try {
        await this.audit.writeEvent({
          tenant_id: req.tenant_id,
          actor_type: 'system',
          actor_id: null,
          event_type: 'identity.tenant.billing_region_locked',
          subject_id: req.tenant_id,
          event_payload: { region: after, source: caller, request_id: requestId },
          requestId,
        });
      } catch (err) {
        this.log.warn(`billing region lock audit write failed (tenant ${req.tenant_id}): ${(err as Error).message}`);
      }
    }
    return { tenant_id: req.tenant_id, region: after, changed };
  }

  // ── Sign custom roles ──

  async signCustomRoles(q: { tenant_id: string }): Promise<OrgSignCustomRolesV1> {
    return { tenant_id: q.tenant_id, roles: (await this.customRoles.list(q.tenant_id)).map(toWire) };
  }

  async signCustomRoleMembers(q: { tenant_id: string }): Promise<OrgSignCustomRoleMembersV1> {
    const members = await this.customRoles.listMembers(q.tenant_id);
    return { tenant_id: q.tenant_id, members: members.map((m) => ({ ...m, role_keys: [...m.role_keys], custom_role_ids: [...m.custom_role_ids] })) };
  }

  async createSignCustomRole(req: OrgSignCustomRoleCreateRequestV1): Promise<OrgSignCustomRoleResultV1> {
    const actor = await this.actor(req);
    return { tenant_id: req.tenant_id, role: toWire(await this.customRoles.create(actor, { name: req.name, description: req.description, scope_keys: req.scope_keys })) };
  }

  async updateSignCustomRole(req: OrgSignCustomRoleUpdateRequestV1): Promise<OrgSignCustomRoleResultV1> {
    const actor = await this.actor(req);
    const input: { name?: unknown; description?: unknown; scope_keys?: unknown } = {};
    if ('name' in req) input.name = req.name;
    if ('description' in req) input.description = req.description;
    if ('scope_keys' in req) input.scope_keys = req.scope_keys;
    return { tenant_id: req.tenant_id, role: toWire(await this.customRoles.update(actor, req.custom_role_id, input)) };
  }

  async deleteSignCustomRole(req: OrgSignCustomRoleDeleteRequestV1): Promise<OrgSignCustomRoleDeletedV1> {
    await this.customRoles.remove(await this.actor(req), req.custom_role_id);
    return { tenant_id: req.tenant_id, deleted: true };
  }

  async assignSignCustomRole(req: OrgSignCustomRoleMemberRequestV1): Promise<OrgSignCustomRoleAssignedV1> {
    const r = await this.customRoles.assign(await this.actor(req), req.custom_role_id, req.user_id);
    return { tenant_id: req.tenant_id, assigned: r.assigned };
  }

  async unassignSignCustomRole(req: OrgSignCustomRoleMemberRequestV1): Promise<OrgSignCustomRoleUnassignedV1> {
    const r = await this.customRoles.unassign(await this.actor(req), req.custom_role_id, req.user_id);
    return { tenant_id: req.tenant_id, unassigned: r.unassigned };
  }

  /**
   * The acting person with their effective Sign scopes, resolved by org-service (consumer sign, the
   * actor's current authorization version) — the same scopes the caller's JwtAuthGuard held for a
   * current token. The actor must hold sign:member:manage (the custom-role screens' scope).
   */
  private async actor(req: { tenant_id: string; actor_user_id: string; request_id: string }): Promise<SignCustomRoleActor> {
    const unavailable = () =>
      new AramoError('ORG_SERVICE_UNAVAILABLE', 'The organization change could not be made. Try again in a moment.', 503, { requestId: req.request_id, details: { reason: 'actor_unresolvable' } });
    if (this.resolver === undefined) throw unavailable();
    let version: number;
    try {
      version = await this.versions.getCurrentVersion({ tenant_id: req.tenant_id, principal_id: req.actor_user_id });
    } catch {
      throw unavailable();
    }
    const r = await this.resolver.resolve({ tenant_id: req.tenant_id, principal_id: req.actor_user_id, consumer_type: 'sign', actor_kind: 'user', token_authz_version: version });
    if (r.status !== 'ok') throw unavailable();
    if (!r.scopes.includes(SIGN_MEMBER_MANAGE)) throw notAllowed(req.request_id, 'actor_lacks_member_manage');
    return { tenant_id: req.tenant_id, user_id: req.actor_user_id, scopes: [...r.scopes], request_id: req.request_id };
  }
}

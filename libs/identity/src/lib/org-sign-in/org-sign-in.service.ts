import { Injectable, Logger } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import { isTenantStatus, normalizeEmail, requiredCapabilityForConsumer, SYSTEM_SERVICE_ACCOUNT_ID, TENANT_ACTIVATING_OWNER_ROLE_KEYS } from '@aramo/identity-contracts';
import {
  ORG_TENANT_STATUS_TRANSITION_CALLER_POLICY_V1,
  type OrgActivateAcceptedRequestV1,
  type OrgActivateAcceptedResultV1,
  type OrgS2sProductCaller,
  type OrgSignInHostV1,
  type OrgSignInIdpDecisionV1,
  type OrgSignInIdpPolicyRequestV1,
  type OrgSignInLinkAttachPolicyRequestV1,
  type OrgSignInLinkAttachPolicyV1,
  type OrgSignInMintV1,
  type OrgSignInTenantsV1,
  type OrgSignInUserV1,
  type OrgTenantStatusTransitionRequestV1,
  type OrgTenantStatusTransitionResultV1,
} from '@aramo/org-connections';

import { AuthorizationVersionService } from '../authorization-version.service.js';
import { IdentityProviderPolicyService } from '../identity-provider-policy.service.js';
import { IdentityRepository } from '../identity.repository.js';
import { IdentityService } from '../identity.service.js';
import { RoleService } from '../role.service.js';
import { TenantEntitlementReader } from '../tenant-entitlement-reader.service.js';
import { TenantRepository } from '../tenant.repository.js';
import { TenantService } from '../tenant.service.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-2 — the owner's answers to auth-service's
// sign-in contracts (org-service's /internal/org/sign-in/*, invitations/activate-accepted and
// tenants/status/transition controllers; caller `auth`). Each answer is EXACTLY what auth-service's
// principal directory and host context read and wrote in-process before R-2, from the same services:
//
//   userById / userByEmail   IdentityRepository.findUserById / IdentityService.findUserByEmail → { user_id, email, is_active }
//   tenantsOfUser            TenantService.getTenantsByUser (the session-mint read)
//   mint                     the consumer's product capability (TenantEntitlementReader, LIVE, fail closed),
//                            then RoleService (membership site; tenant-wide or site scopes; a `sign` consumer's
//                            custom Sign role scopes) and AuthorizationVersionService.getCurrentVersion
//   hostBySlug               TenantService.findActiveBySlug → { tenant_id, identity_provider }
//   idpPolicy                IdentityProviderPolicyService.decide with auth-service's link facts
//   linkAttachPolicy         IdentityProviderPolicyService.linkAttachFacts — the organization half of the former
//                            IdentityLinkService.attachIdentity (D-7(b) S4b part 2); read-only
//   activateAccepted         IdentityService.activateAcceptedMembershipsOnSession
//   transitionTenantStatus   the caller's policy, then the owner check HERE, then TenantService.transitionTenantStatus
//
// org-service never reads auth-service's sign-in link tables; everything is keyed by the Aramo user_id.

function refused(requestId: string, reason: string, extra: Record<string, unknown> = {}): AramoError {
  return new AramoError('INSUFFICIENT_PERMISSIONS', 'This sign-in change is not allowed', 403, { requestId, details: { reason, ...extra } });
}

@Injectable()
export class OrgSignInService {
  private readonly log = new Logger('OrgSignIn');

  constructor(
    private readonly identityRepo: IdentityRepository,
    private readonly identity: IdentityService,
    private readonly tenantRepo: TenantRepository,
    private readonly tenants: TenantService,
    private readonly roles: RoleService,
    private readonly versions: AuthorizationVersionService,
    private readonly entitlements: TenantEntitlementReader,
    private readonly idpPolicy: IdentityProviderPolicyService,
  ) {}

  async userById(user_id: string): Promise<OrgSignInUserV1 | null> {
    const u = await this.identityRepo.findUserById(user_id);
    return u === null ? null : { user_id: u.id, email: u.email, is_active: u.is_active };
  }

  async userByEmail(email: string): Promise<OrgSignInUserV1 | null> {
    const u = await this.identity.findUserByEmail(normalizeEmail(email));
    return u === null ? null : { user_id: u.id, email: u.email, is_active: u.is_active };
  }

  async tenantsOfUser(user_id: string): Promise<OrgSignInTenantsV1> {
    const rows = await this.tenants.getTenantsByUser({ user_id });
    return { user_id, tenants: rows.map((t) => ({ tenant_id: t.id, kind: t.kind, status: t.status })) };
  }

  /** Null when the user holds no membership in the tenant (the controller answers 404). */
  async mint(q: { tenant_id: string; user_id: string; consumer: string }): Promise<OrgSignInMintV1 | null> {
    const membership = await this.identityRepo.findMembership({ user_id: q.user_id, tenant_id: q.tenant_id });
    if (membership === null) return null;
    const base = { tenant_id: q.tenant_id, user_id: q.user_id };
    // IC-2 PR-6 (rule 3) — the product capability BEFORE any scope resolution, from the LIVE entitlement
    // store; an unreadable store is not_entitled (fail closed), exactly as the minter decided before R-2.
    const requirement = requiredCapabilityForConsumer(q.consumer);
    if (requirement.kind === 'unsupported') return { status: 'not_supported', ...base };
    if (requirement.kind === 'capability') {
      let capabilities: ReadonlySet<string>;
      try {
        capabilities = await this.entitlements.getCapabilities(q.tenant_id);
      } catch (err) {
        this.log.warn(`entitlement read failed (fail closed): ${(err as Error).message}`);
        return { status: 'not_entitled', ...base };
      }
      if (!capabilities.has(requirement.capability)) return { status: 'not_entitled', ...base };
    }
    // Invariant 6 — site_id null → tenant-wide scopes; otherwise site-scoped. Sign Feature-Parity §1.21 — a
    // `sign` consumer adds its custom Sign role scopes (same site rule).
    const site_id = await this.roles.findActiveMembershipSite({ user_id: q.user_id, tenant_id: q.tenant_id });
    const scopes =
      site_id === null
        ? await this.roles.getScopesByUserAndTenant({ user_id: q.user_id, tenant_id: q.tenant_id })
        : await this.roles.getScopesByUserTenantAndSite({ user_id: q.user_id, tenant_id: q.tenant_id, site_id });
    const all =
      q.consumer === 'sign'
        ? [...new Set([...scopes, ...(await this.roles.getSignCustomRoleScopes({ user_id: q.user_id, tenant_id: q.tenant_id, ...(site_id !== null ? { site_id } : {}) }))])]
        : scopes;
    // HF-AUTH-1 — the authorization revision the compact token is stamped with.
    const authz_version = await this.versions.getCurrentVersion({ tenant_id: q.tenant_id, principal_id: q.user_id });
    return { status: 'ok', ...base, site_id, scopes: all, authz_version };
  }

  async hostBySlug(slug: string): Promise<OrgSignInHostV1 | null> {
    const t = await this.tenants.findActiveBySlug(slug);
    return t === null ? null : { tenant_id: t.id, identity_provider: t.identity_provider ?? null };
  }

  async idpDecision(req: OrgSignInIdpPolicyRequestV1, requestId: string): Promise<OrgSignInIdpDecisionV1> {
    // The tenant check (R-2): a named tenant must be one the user is an active member of.
    if (req.tenant_id !== null && !(await this.idpPolicy.isActiveMember(req.user_id, req.tenant_id))) {
      throw refused(requestId, 'tenant_not_member');
    }
    return this.idpPolicy.decide({
      user_id: req.user_id,
      tenant_id: req.tenant_id,
      idp: req.idp,
      linking: req.linking,
      recorded_idps: req.recorded_idps,
      has_unrecorded_link: req.has_unrecorded_link,
    });
  }

  async linkAttachPolicy(req: OrgSignInLinkAttachPolicyRequestV1): Promise<OrgSignInLinkAttachPolicyV1> {
    return { user_id: req.user_id, ...(await this.idpPolicy.linkAttachFacts(req.user_id, req.idp)) };
  }

  async activateAccepted(req: OrgActivateAcceptedRequestV1): Promise<OrgActivateAcceptedResultV1> {
    const r = await this.identity.activateAcceptedMembershipsOnSession({ user_id: req.user_id });
    return { user_id: req.user_id, activated: r.activated };
  }

  async transitionTenantStatus(caller: OrgS2sProductCaller, req: OrgTenantStatusTransitionRequestV1, requestId: string): Promise<OrgTenantStatusTransitionResultV1> {
    const policy = caller === 'auth' || caller === 'platform' ? ORG_TENANT_STATUS_TRANSITION_CALLER_POLICY_V1[caller] : undefined;
    if (policy === undefined) throw refused(requestId, 'caller_has_no_status_policy', { caller });
    if (!policy.to.includes(req.to) || !isTenantStatus(req.to) || !policy.sources.includes(req.source)) throw refused(requestId, 'transition_not_allowed', { to: req.to, source: req.source });
    const tenant = await this.tenantRepo.findById(req.tenant_id);
    if (tenant === null) throw new AramoError('NOT_FOUND', 'No organization is on record for this tenant', 404, { requestId, details: { reason: 'tenant_not_found' } });
    // Nothing to do when the tenant is not in a state the policy changes (idempotent, as before R-2).
    if (!policy.from.includes(tenant.status)) return { tenant_id: req.tenant_id, status: tenant.status, changed: false };
    // The owner check is org-service's own (IC-4 PR-9 J-9, ROLES-1 PR-2 §3.4): an active membership of THIS
    // tenant holding the activating owner role.
    const membership = await this.identityRepo.findMembership({ user_id: req.user_id, tenant_id: req.tenant_id });
    if (membership === null || membership.is_active !== true) throw refused(requestId, 'membership_not_active');
    const keys = await this.identityRepo.findRoleKeysForMembership(membership.id);
    if (!keys.some((k) => policy.requires_any_held.includes(k) && TENANT_ACTIVATING_OWNER_ROLE_KEYS.includes(k))) throw refused(requestId, 'owner_role_required');
    const r = await this.tenants.transitionTenantStatus({
      tenant_id: req.tenant_id,
      to: req.to,
      actor_id: SYSTEM_SERVICE_ACCOUNT_ID,
      actor_type: policy.actor_type,
      source: req.source,
      request_id: req.request_id,
      related: { membershipId: membership.id, userId: req.user_id },
    });
    return { tenant_id: req.tenant_id, status: req.to, changed: r.changed };
  }
}

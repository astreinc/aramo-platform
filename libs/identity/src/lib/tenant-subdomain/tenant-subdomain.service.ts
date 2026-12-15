import { Injectable } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import { SUBDOMAIN_COPY, subdomainHost, suggestSubdomainFromEmail, type SubdomainReason } from '@aramo/tenant-address';
import { checkTenantSubdomain } from '@aramo/identity-contracts';

import { IdentityAuditService } from '../audit/identity-audit.service.js';
import { DomainClaimService } from '../domain-claim/domain-claim.service.js';
import { IdentityRepository } from '../identity.repository.js';
import { TenantRepository } from '../tenant.repository.js';

// SUBDOMAIN-1 (LOCKED) S-2 — the server rule for an organization's Aramo address
// (`<subdomain>.aramo.ai`). One service for every writer: the organization owner
// (Sign Settings / Org Home), a platform operator (console), and signup (through
// TenantService.provisionTenant, which calls assertSubdomainAvailable).
//
// Available = the shared format rule (@aramo/tenant-address, with the server-only
// reserved name) AND no tenant holds it (any status: a CLOSED tenant keeps its
// address) AND it is not the registrable name of a domain ANOTHER organization
// holds (PROVISIONAL unexpired or AUTHORITATIVE). Set-once: a subdomain is never
// changed here (renames are out of scope, G-2).

export interface SubdomainAvailability {
  readonly subdomain: string;
  readonly available: boolean;
  readonly reason: SubdomainReason | null;
}

export interface SubdomainStatus {
  readonly subdomain: string | null;
  readonly host: string | null;
  readonly suggestion: string | null;
  /** BUSINESS and still without an address. */
  readonly can_set: boolean;
}

export type SubdomainSource = 'owner' | 'platform' | 'signup';

const FORMAT_REASONS: ReadonlySet<SubdomainReason> = new Set(['too_short', 'too_long', 'invalid_characters', 'punycode', 'reserved']);

/** The typed refusal for a reason: 400 for the format rule, 409 for availability. */
export function subdomainError(reason: SubdomainReason, requestId: string): AramoError {
  if (FORMAT_REASONS.has(reason)) {
    return new AramoError('VALIDATION_ERROR', SUBDOMAIN_COPY[reason], 400, {
      requestId,
      details: { reason: reason === 'reserved' ? 'reserved_slug' : 'invalid_slug', subdomain_reason: reason, field: 'subdomain' },
    });
  }
  return new AramoError('TENANT_SUBDOMAIN_UNAVAILABLE', SUBDOMAIN_COPY[reason], 409, {
    requestId,
    details: { reason, field: 'subdomain' },
  });
}

/**
 * Availability of `raw` for `tenantId` (null = an organization not created yet).
 * Shared by the service and TenantService.provisionTenant.
 */
export async function subdomainAvailability(
  deps: { tenants: TenantRepository; claims: DomainClaimService },
  raw: string,
  tenantId: string | null,
  now: Date = new Date(),
): Promise<SubdomainAvailability> {
  const format = checkTenantSubdomain(raw);
  if (!format.ok) return { subdomain: format.subdomain, available: false, reason: format.reason };
  const subdomain = format.subdomain;
  if (await deps.tenants.isSlugInUse(subdomain)) return { subdomain, available: false, reason: 'subdomain_taken' };
  const holders = (await deps.claims.tenantsHoldingLabel(subdomain, now)).filter((id) => id !== tenantId);
  if (holders.length > 0) return { subdomain, available: false, reason: 'subdomain_held_by_domain' };
  return { subdomain, available: true, reason: null };
}

@Injectable()
export class TenantSubdomainService {
  constructor(
    private readonly tenants: TenantRepository,
    private readonly claims: DomainClaimService,
    private readonly identityRepo: IdentityRepository,
    private readonly audit: IdentityAuditService,
  ) {}

  availability(raw: string, tenantId: string | null, now: Date = new Date()): Promise<SubdomainAvailability> {
    return subdomainAvailability({ tenants: this.tenants, claims: this.claims }, raw, tenantId, now);
  }

  /**
   * The suggestion for an email (`shop@manjal.co.in` → `manjal`), only when it is
   * available to `tenantId`; never derived from the organization name.
   */
  async suggestionFor(email: string | null, tenantId: string | null, now: Date = new Date()): Promise<string | null> {
    if (email === null) return null;
    const proposed = suggestSubdomainFromEmail(email);
    if (proposed === null) return null;
    return (await this.availability(proposed, tenantId, now)).available ? proposed : null;
  }

  /** The tenant's address, a suggestion from its domain when it has none, and whether it can be set. */
  async status(tenantId: string, requestId: string): Promise<SubdomainStatus> {
    const t = await this.tenants.findSubdomainState(tenantId);
    if (t === null) throw new AramoError('NOT_FOUND', 'Tenant not found', 404, { requestId });
    const subdomain = t.slug;
    const business = t.kind === 'BUSINESS';
    const suggestion =
      subdomain === null && business && t.allowed_domain !== null ? await this.suggestionFor(`x@${t.allowed_domain}`, tenantId) : null;
    return { subdomain, host: subdomain === null ? null : subdomainHost(subdomain), suggestion, can_set: business && subdomain === null };
  }

  /** Live membership check: the caller holds tenant_owner in THIS tenant (never read from the token). */
  async isOwner(userId: string, tenantId: string): Promise<boolean> {
    const membership = await this.identityRepo.findMembership({ user_id: userId, tenant_id: tenantId });
    if (membership === null || !membership.is_active) return false;
    return (await this.identityRepo.findRoleKeysForMembership(membership.id)).includes('tenant_owner');
  }

  /**
   * Set the address once. Refusals: the format rule (400), Personal account,
   * already set, taken or held through another organization's domain (409).
   * Audited as identity.tenant.subdomain.set.
   */
  async setOnce(args: {
    tenant_id: string;
    subdomain: string;
    actor_id: string;
    actor_type: 'user' | 'system';
    source: SubdomainSource;
    request_id: string;
  }): Promise<SubdomainStatus> {
    const t = await this.tenants.findSubdomainState(args.tenant_id);
    if (t === null) throw new AramoError('NOT_FOUND', 'Tenant not found', 404, { requestId: args.request_id });
    if (t.kind !== 'BUSINESS') throw subdomainError('subdomain_not_applicable', args.request_id);
    if (t.slug !== null) throw subdomainError('subdomain_already_set', args.request_id);
    const check = await this.availability(args.subdomain, args.tenant_id);
    if (!check.available && check.reason !== null) throw subdomainError(check.reason, args.request_id);
    const outcome = await this.tenants.setSlugIfUnset(args.tenant_id, check.subdomain);
    if (outcome === 'already_set') throw subdomainError('subdomain_already_set', args.request_id);
    if (outcome === 'taken') throw subdomainError('subdomain_taken', args.request_id);
    await this.audit.writeEvent({
      event_type: 'identity.tenant.subdomain.set',
      actor_type: args.actor_type,
      actor_id: args.actor_id,
      tenant_id: args.tenant_id,
      subject_id: args.tenant_id,
      payload: { subdomain: check.subdomain, source: args.source },
    });
    return { subdomain: check.subdomain, host: subdomainHost(check.subdomain), suggestion: null, can_set: false };
  }
}

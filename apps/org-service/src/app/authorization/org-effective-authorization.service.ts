import { Injectable } from '@nestjs/common';
import type { ActorKind, ConsumerType } from '@aramo/auth';
import { AuthorizationVersionService, IdentityEffectiveAuthorizationResolver } from '@aramo/identity';
import type { OrgEffectiveAuthorizationRequestV1, OrgEffectiveAuthorizationResponseV1 } from '@aramo/org-connections';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-1 (D-1 (a), D-4) — the authorization
// endpoint runs exactly the resolver org-service runs in-process: the version check, the RBAC union
// (with the Sign custom roles for consumer `sign`), the consumer scope policy and, for consumer `sign`,
// the live entitlement read. The resolver keeps its versioned scope cache (Redis when REDIS_URL is set).
//
// `token_authz_version: null` (typed divergence D7B-S1-DV-1, caller `sign` only — the controller checks
// the caller): no token is held, so the request is resolved at the principal's CURRENT version (what
// sign-service's delegated-grant refresh did in-process before). An unreadable version store fails closed.
@Injectable()
export class OrgEffectiveAuthorizationService {
  constructor(
    private readonly resolver: IdentityEffectiveAuthorizationResolver,
    private readonly versions: AuthorizationVersionService,
  ) {}

  async resolve(req: OrgEffectiveAuthorizationRequestV1): Promise<OrgEffectiveAuthorizationResponseV1> {
    let version = req.token_authz_version;
    if (version === null) {
      try {
        version = await this.versions.getCurrentVersion({ tenant_id: req.tenant_id, principal_id: req.principal_id });
      } catch {
        return { status: 'unresolvable' };
      }
    }
    const r = await this.resolver.resolve({
      tenant_id: req.tenant_id,
      principal_id: req.principal_id,
      consumer_type: req.consumer_type as ConsumerType,
      actor_kind: req.actor_kind as ActorKind,
      ...(req.site_id !== undefined ? { site_id: req.site_id } : {}),
      token_authz_version: version,
    });
    if (r.status !== 'ok') return { status: r.status };
    // COMMERCE-OWNER-1 R-4 — consumer `sign`: the plan capabilities the resolver read ride along.
    return r.capabilities !== undefined && req.consumer_type === 'sign'
      ? { status: 'ok', scopes: [...r.scopes], capabilities: [...r.capabilities] }
      : { status: 'ok', scopes: [...r.scopes] };
  }
}

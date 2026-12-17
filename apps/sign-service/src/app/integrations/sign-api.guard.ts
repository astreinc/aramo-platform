import { applyDecorators, CanActivate, ExecutionContext, Inject, Injectable, UseGuards } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import type { AuthContextType } from '@aramo/auth';
import { RequireScopes, RolesGuard } from '@aramo/authorization';
import { SignIntegrationRepository, SignUserGrantRepository } from '@aramo/sign';
// COMMERCE-OWNER-1 (LOCKED bddec0fe) F-7 — the tenant's `sign` capability comes from commerce-service's
// GET /internal/commerce/tenants/capabilities (caller sign, 1 s, never cached, fail closed: an unreadable
// answer is 503 COMMERCE_SERVICE_UNAVAILABLE and refuses the call). It replaces the D-7(b) org-service
// tenants/capabilities read (PO ruling 2026-12-15), retired with this slice.
import { COMMERCE_PLAN_ACCESS, type CommercePlanAccess } from '@aramo/commerce-contracts';
import type { Request, Response } from 'express';

import { SIGN_API_AUDIENCE, digest } from './credentials.js';
import { SIGN_API_FEATURE, SignPublicApiGate } from './public-api.gate.js';
import { SIGN_API_LIMIT_PER_MINUTE, SignApiRateLimiter } from './rate-limit.js';

// Sign Unified Product S-4 — the guard of the Sign API (/v1/sign/api/*). It
// accepts ONLY an integration access token issued by the Sign token endpoint
// (never a session cookie, never an Aramo user JWT) and re-checks, on every call:
// the token (digest match, audience, not expired, not revoked), its credential,
// installation and application (all still ACTIVE), and that the tenant still
// holds `sign`. It then sets the request principal for RolesGuard / the
// services: tenant and subject from the token record — never from the request.

export interface SignIntegrationContext {
  application_key: string;
  application_kind: string;
  installation_id: string;
  mode: 'USER' | 'APPLICATION';
  external_actor: string | null;
  external_role: string | null;
  // Addendum S6 — an EVENT_ARTIFACT grant is bound to ONE envelope's executed artifacts.
  grant_kind: 'STANDARD' | 'EVENT_ARTIFACT';
  bound_envelope_id: string | null;
  // Public API Phase 1 (R-6) — recorded on the audit events the call produces.
  application_id: string;
}

export type SignApiRequest = Request & { authContext?: AuthContextType; signIntegration?: SignIntegrationContext; requestId?: string };

function unauthorized(requestId: string, reason: string): AramoError {
  return new AramoError('AUTH_REQUIRED', 'A valid Aramo Sign access token is required', 401, { requestId, details: { reason } });
}

@Injectable()
export class SignApiGuard implements CanActivate {
  constructor(
    private readonly repo: SignIntegrationRepository,
    @Inject(COMMERCE_PLAN_ACCESS) private readonly plans: CommercePlanAccess,
    private readonly gate: SignPublicApiGate,
    private readonly grants: SignUserGrantRepository,
    private readonly limiter: SignApiRateLimiter,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<SignApiRequest>();
    const http = context.switchToHttp();
    const res = typeof http.getResponse === 'function' ? http.getResponse<Response>() : undefined;
    const resolved = await this.resolve(req.header('authorization'), req.requestId ?? 'unknown', { audience: SIGN_API_AUDIENCE, feature: SIGN_API_FEATURE, res });
    req.authContext = resolved.authContext;
    req.signIntegration = resolved.integration;
    return true;
  }

  // The ONE token rule (Public API Phase 1; MCP Phase 2 R-3): an opaque Sign token for ONE
  // audience, its credential / installation / application ACTIVE, the tenant holding `sign`,
  // a third-party application switched on and in the plan for `feature`, and the limits.
  // /v1/sign/api uses the API audience; /mcp the MCP audience (the same rule, never both).
  async resolve(
    authorization: string | undefined,
    requestId: string,
    opts: { audience: string; feature: string; res?: Response | undefined; perGrantLimit?: number },
  ): Promise<{ authContext: AuthContextType; integration: SignIntegrationContext; grant_id: string | null }> {
    const m = /^Bearer\s+(sgt_[A-Za-z0-9_-]{20,})$/.exec(authorization ?? '');
    if (m === null || m[1] === undefined) throw unauthorized(requestId, 'missing_or_malformed_token');
    const row = await this.repo.findTokenByHash(digest(m[1]));
    const now = new Date();
    if (row === null) throw unauthorized(requestId, 'unknown_token');
    if (row.audience !== opts.audience) throw unauthorized(requestId, 'wrong_audience');
    if (row.revoked_at !== null) throw unauthorized(requestId, 'token_revoked');
    if (row.expires_at <= now) throw unauthorized(requestId, 'token_expired');
    if (row.credential.status !== 'ACTIVE' || (row.credential.expires_at !== null && row.credential.expires_at <= now)) {
      throw unauthorized(requestId, 'credential_revoked');
    }
    const inst = row.installation;
    if (inst.status !== 'ACTIVE' || inst.tenant_id !== row.tenant_id) throw unauthorized(requestId, 'installation_revoked');
    if (inst.application.status !== 'ACTIVE') throw unauthorized(requestId, 'application_disabled');
    const caps = await this.plans.getCapabilities(row.tenant_id);
    if (!caps.has('sign')) {
      throw new AramoError('TENANT_CAPABILITY_NOT_ENTITLED', 'Aramo Sign is not part of this organization’s plan', 403, { requestId, details: { capability: 'sign' } });
    }
    // Public API Phase 1 (R-7, R-9) — a third-party application needs the switch and the plan
    // on every call, so a plan change or switching off takes effect at once.
    await this.gate.assertThirdParty(inst.application.kind, row.tenant_id, opts.feature, requestId);
    // Public API Phase 1 (R-5) — per-installation limit; MCP Phase 2 (R-12) — and per user grant.
    await this.limiter.consume(`inst:${inst.id}`, SIGN_API_LIMIT_PER_MINUTE, requestId, opts.res);
    if (opts.perGrantLimit !== undefined && row.grant_id !== null) await this.limiter.consume(`grant:${row.grant_id}`, opts.perGrantLimit, requestId, opts.res);
    if (row.grant_id !== null) void this.grants.touchGrant(row.grant_id).catch(() => undefined);
    return {
      grant_id: row.grant_id ?? null,
      authContext: {
        sub: row.subject_id,
        consumer_type: 'sign',
        actor_kind: row.mode === 'USER' ? 'user' : 'service_account',
        tenant_id: row.tenant_id,
        scopes: [...row.scopes],
        iat: Math.floor(row.created_at.getTime() / 1000),
        exp: Math.floor(row.expires_at.getTime() / 1000),
      },
      integration: {
        application_key: inst.application.key,
        application_kind: inst.application.kind,
        installation_id: inst.id,
        mode: row.mode as 'USER' | 'APPLICATION',
        external_actor: row.external_actor,
        external_role: row.external_role,
        grant_kind: row.grant_kind === 'EVENT_ARTIFACT' ? 'EVENT_ARTIFACT' : 'STANDARD',
        bound_envelope_id: row.envelope_id,
        application_id: inst.application.id,
      },
    };
  }
}

// The composed boundary every Sign API route mounts.
export function SignApiBoundary(scope: string): MethodDecorator & ClassDecorator {
  return applyDecorators(UseGuards(SignApiGuard, RolesGuard), RequireScopes(scope));
}

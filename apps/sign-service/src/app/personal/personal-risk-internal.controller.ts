import { Body, type CanActivate, Controller, type ExecutionContext, Get, Header, HttpCode, HttpStatus, Inject, Injectable, Logger, Post, Query, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AramoError, RequestId } from '@aramo/common';
import {
  SIGN_PERSONAL_RISK_REVIEW_LIMIT_MAX,
  SIGN_S2S_BODY_DIGEST_PARAM,
  SIGN_S2S_SIGNATURE_HEADER,
  SIGN_S2S_TIMESTAMP_HEADER,
  SIGN_UUID_RE,
  signPersonalRiskActionRequestProblem,
  signPersonalRiskClosedTenantsRequestProblem,
  signPersonalRiskPhoneHeldRequestProblem,
  signPersonalRiskRestrictRequestProblem,
  signPersonalRiskSeedRequestProblem,
  signS2sBodyDigest,
  signS2sKey,
  signS2sRefusalStatus,
  signS2sRouteCallers,
  verifySignServiceRequest,
  type SignPersonalRiskActionRequestV1,
  type SignPersonalRiskClosedTenantsRequestV1,
  type SignPersonalRiskClosedTenantsV1,
  type SignPersonalRiskPhoneHeldRequestV1,
  type SignPersonalRiskPhoneHeldV1,
  type SignPersonalRiskRestrictRequestV1,
  type SignPersonalRiskReviewStatesV1,
  type SignPersonalRiskSeedRequestV1,
  type SignPersonalRiskSeedV1,
  type SignPersonalRiskStateV1,
} from '@aramo/identity-contracts';
import { PersonalRiskService, PERSONAL_RISK_AUDIT, type PersonalRiskAudit, type PersonalRiskAuditEvent } from '@aramo/sign';
import { OrgAuditEventHttpClient, type OrgAuditEventWriter } from '@aramo/template-fill';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED §2 / R-5 (S4b) — the Personal risk state is
// Sign's (sign."TenantRiskState", PersonalRiskService in @aramo/sign). These private routes are how the two
// other services reach it (scheme aramo-sign-s2s-v1 with the caller in the signed query; @aramo/identity-
// contracts personal-risk.contract.ts). nginx proxies no /internal/ path to sign-service. The literal paths
// equal the SIGN_PERSONAL_RISK_*_PATH constants (contract parity needs literals):
//
//   GET  /internal/sign/personal-risk/state           platform   the account's risk state (404 none)
//   GET  /internal/sign/personal-risk/review-states   platform   the operator review queue's states
//   POST /internal/sign/personal-risk/clear-review    platform   review → clear (audited)
//   POST /internal/sign/personal-risk/restrict        platform   → restricted (audited)
//   POST /internal/sign/personal-risk/reinstate       platform   restricted / review → clear (audited)
//   POST /internal/sign/personal-risk/close           platform   → closed (audited)
//   POST /internal/sign/personal-risk/closed-tenants  org, platform  which of the tenants are closed
//   POST /internal/sign/personal-risk/phone-held      org        is the number another account's
//   POST /internal/sign/personal-risk/seed            org        a provisioned Personal tenant's fresh state
//
// The operator's checks (platform consumer, platform:tenant:lifecycle:manage) stay in platform-admin, which
// authenticates the operator; Sign authenticates platform-admin. The transition rules are PersonalRiskService's.

/** The org-service audit-events writer sign-service records the Personal risk events with (caller sign). */
export const ORG_AUDIT_WRITER_FOR_SIGN = 'ORG_AUDIT_WRITER_FOR_SIGN';

function firstHeader(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/**
 * sign-service's verifier for these routes: the declared caller (signed `caller` query parameter) must be on
 * the route's list (403 before the signature), the key is that caller's (SIGN_S2S_KEY_PLATFORM /
 * SIGN_S2S_KEY_ORG; unset ⇒ 503), and method, path, normalized query and timestamp (±300 s) are verified in
 * constant time (401).
 */
@Injectable()
export class SignS2sRequestGuard implements CanActivate {
  private readonly logger = new Logger(SignS2sRequestGuard.name);

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request & { requestId?: string }>();
    const requestId = req.requestId ?? 'unknown';
    const raw = req.originalUrl ?? req.url;
    const q = raw.indexOf('?');
    const path = q === -1 ? raw : raw.slice(0, q);
    const verdict = verifySignServiceRequest({
      method: req.method,
      path,
      rawQuery: q === -1 ? '' : raw.slice(q + 1),
      timestampHeader: firstHeader(req.headers[SIGN_S2S_TIMESTAMP_HEADER]),
      signatureHeader: firstHeader(req.headers[SIGN_S2S_SIGNATURE_HEADER]),
      allowedCallers: signS2sRouteCallers(path),
      keyFor: (caller) => signS2sKey(caller),
      nowSec: Math.floor(Date.now() / 1000),
    });
    if (verdict.ok) return true;
    this.logger.warn(`refused sign service request ${req.method} ${path}: ${verdict.reason}`);
    const status = signS2sRefusalStatus(verdict.reason);
    if (status === 503) {
      throw new AramoError('ESIGN_SERVICE_AUTH_UNAVAILABLE', 'sign service request authentication is not configured', 503, { requestId, details: { reason: 'not_configured' } });
    }
    if (status === 403) {
      throw new AramoError('INSUFFICIENT_PERMISSIONS', 'this service may not call this sign route', 403, { requestId, details: { reason: 'caller_not_allowed' } });
    }
    throw new AramoError('AUTH_REQUIRED', 'sign service request signature required', 401, { requestId });
  }
}

function invalid(field: string, requestId: string): AramoError {
  return new AramoError('VALIDATION_ERROR', `${field} is missing or not valid`, 400, { requestId, details: { reason: `invalid_${field}`, field } });
}

/** The signed body: digest present, the body matches it, then the exact-key shape check. */
function signedBody<T>(body: unknown, digest: string | undefined, problem: (v: unknown) => string | null, requestId: string): T {
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
    throw new AramoError('VALIDATION_ERROR', `${SIGN_S2S_BODY_DIGEST_PARAM} is required`, 400, { requestId, details: { reason: 'missing_body_digest', field: SIGN_S2S_BODY_DIGEST_PARAM } });
  }
  if (signS2sBodyDigest(body ?? {}) !== digest) throw new AramoError('AUTH_REQUIRED', 'request body does not match its signed digest', 401, { requestId });
  const p = problem(body);
  if (p !== null) throw invalid(p, requestId);
  return body as T;
}

function noRiskState(tenant_id: string, requestId: string): AramoError {
  return new AramoError('NOT_FOUND', 'This tenant is not a personal account', 404, { requestId, details: { tenant_id, reason: 'no_personal_risk_state' } });
}

/** A PersonalRiskService refusal (illegal transition / no state) keeps its code, status and details; the request id is this one. */
function withRequestId(err: unknown, requestId: string): unknown {
  if (err instanceof AramoError) {
    return new AramoError(err.code, err.message, err.statusCode, { requestId, details: err.context.details ?? {} });
  }
  return err;
}

@Controller('internal/sign/personal-risk')
@UseGuards(SignS2sRequestGuard)
export class SignPersonalRiskInternalController {
  constructor(private readonly risk: PersonalRiskService) {}

  @Get('state')
  @Header('Cache-Control', 'no-store')
  async state(@Query('tenant_id') tenantId: string | undefined, @RequestId() requestId: string): Promise<SignPersonalRiskStateV1> {
    if (typeof tenantId !== 'string' || !SIGN_UUID_RE.test(tenantId)) throw invalid('tenant_id', requestId);
    const v = await this.risk.riskStateOf(tenantId);
    if (v === null) throw noRiskState(tenantId, requestId);
    return this.risk.toWire(v);
  }

  @Get('review-states')
  @Header('Cache-Control', 'no-store')
  async reviewStates(@Query('limit') limit: string | undefined, @RequestId() requestId: string): Promise<SignPersonalRiskReviewStatesV1> {
    const n = limit === undefined ? 200 : Number(limit);
    if (!Number.isInteger(n) || n < 1 || n > SIGN_PERSONAL_RISK_REVIEW_LIMIT_MAX || (limit !== undefined && !/^\d+$/.test(limit))) throw invalid('limit', requestId);
    const items = await this.risk.reviewStates(n);
    return { items: items.map((v) => this.risk.toWire(v)), phone_verification_available: this.risk.phoneVerificationAvailable() };
  }

  @Post('clear-review')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async clearReview(@Body() body: unknown, @Query(SIGN_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<SignPersonalRiskStateV1> {
    const r = signedBody<SignPersonalRiskActionRequestV1>(body, digest, signPersonalRiskActionRequestProblem, requestId);
    return this.act(r.tenant_id, requestId, () => this.risk.clearReview(r.tenant_id, r.actor_id, r.reason));
  }

  @Post('restrict')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async restrict(@Body() body: unknown, @Query(SIGN_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<SignPersonalRiskStateV1> {
    const r = signedBody<SignPersonalRiskRestrictRequestV1>(body, digest, signPersonalRiskRestrictRequestProblem, requestId);
    const until = r.until === null ? null : new Date(r.until);
    if (until !== null && until.getTime() <= Date.now()) {
      throw new AramoError('VALIDATION_ERROR', 'The restriction end must be in the future', 400, { requestId, details: { reason: 'until_in_past' } });
    }
    return this.act(r.tenant_id, requestId, async () => {
      const cur = await this.risk.riskStateOf(r.tenant_id);
      if (cur === null) throw noRiskState(r.tenant_id, requestId);
      if (cur.state === 'closed') {
        throw new AramoError('VALIDATION_ERROR', 'This personal account is closed', 400, { requestId, details: { reason: 'illegal_risk_transition', from: 'closed', action: 'restrict' } });
      }
      return this.risk.restrict(r.tenant_id, r.reason, until, r.actor_id);
    });
  }

  @Post('reinstate')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async reinstate(@Body() body: unknown, @Query(SIGN_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<SignPersonalRiskStateV1> {
    const r = signedBody<SignPersonalRiskActionRequestV1>(body, digest, signPersonalRiskActionRequestProblem, requestId);
    return this.act(r.tenant_id, requestId, () => this.risk.reinstate(r.tenant_id, r.actor_id, r.reason));
  }

  @Post('close')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async close(@Body() body: unknown, @Query(SIGN_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<SignPersonalRiskStateV1> {
    const r = signedBody<SignPersonalRiskActionRequestV1>(body, digest, signPersonalRiskActionRequestProblem, requestId);
    return this.act(r.tenant_id, requestId, () => this.risk.close(r.tenant_id, r.actor_id, r.reason));
  }

  @Post('closed-tenants')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async closedTenants(@Body() body: unknown, @Query(SIGN_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<SignPersonalRiskClosedTenantsV1> {
    const r = signedBody<SignPersonalRiskClosedTenantsRequestV1>(body, digest, signPersonalRiskClosedTenantsRequestProblem, requestId);
    return { tenant_ids: await this.risk.closedTenantIds(r.tenant_ids) };
  }

  @Post('phone-held')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async phoneHeld(@Body() body: unknown, @Query(SIGN_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<SignPersonalRiskPhoneHeldV1> {
    const r = signedBody<SignPersonalRiskPhoneHeldRequestV1>(body, digest, signPersonalRiskPhoneHeldRequestProblem, requestId);
    return { held: await this.risk.phoneHeldByTenant(r.phone_e164, r.except_tenant_id) };
  }

  @Post('seed')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async seed(@Body() body: unknown, @Query(SIGN_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<SignPersonalRiskSeedV1> {
    const r = signedBody<SignPersonalRiskSeedRequestV1>(body, digest, signPersonalRiskSeedRequestProblem, requestId);
    await this.risk.seed({
      tenant_id: r.tenant_id,
      state: r.state,
      step_up_required: r.step_up_required,
      phone_e164: r.phone_e164,
      phone_verified_at: r.phone_verified_at === null ? null : new Date(r.phone_verified_at),
      reason: r.reason,
      now: new Date(r.now),
    });
    return { tenant_id: r.tenant_id };
  }

  private async act(tenant_id: string, requestId: string, run: () => Promise<Parameters<PersonalRiskService['toWire']>[0]>): Promise<SignPersonalRiskStateV1> {
    try {
      const v = await run();
      if (v.tenant_id !== tenant_id) throw new Error('personal risk: answer for another tenant');
      return this.risk.toWire(v);
    } catch (err) {
      throw withRequestId(err, requestId);
    }
  }
}

/**
 * PERSONAL_RISK_AUDIT — the Personal risk events go to org-service's organization audit ledger through its
 * audit-events command (R-4, signed aramo-org-s2s-v2 as `sign`, allowlist version 3). A refused or failed
 * write throws, so the risk change that asked for it rolls back.
 */
@Injectable()
export class OrgPersonalRiskAudit implements PersonalRiskAudit {
  constructor(@Inject(ORG_AUDIT_WRITER_FOR_SIGN) private readonly org: OrgAuditEventWriter) {}

  record(e: PersonalRiskAuditEvent): Promise<void> {
    return this.org.write(
      {
        tenant_id: e.tenant_id,
        actor_type: e.actor_id === null ? 'system' : 'user',
        actor_id: e.actor_id,
        event_type: e.event_type,
        subject_id: e.subject_id,
        event_payload: e.payload,
      },
      'personal.risk',
    );
  }
}

/** The providers sign-service registers: the org audit writer (caller sign) and the risk audit port. */
export const personalRiskAuditProviders = [
  { provide: ORG_AUDIT_WRITER_FOR_SIGN, useFactory: (): OrgAuditEventWriter => new OrgAuditEventHttpClient('sign') },
  { provide: PERSONAL_RISK_AUDIT, useClass: OrgPersonalRiskAudit },
];

import { Body, Controller, Get, Header, HttpCode, HttpStatus, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AramoError, RequestId } from '@aramo/common';
import { OrgPrivacyService, type OrgPrivacyCaller } from '@aramo/identity';
import {
  ORG_S2S_BODY_DIGEST_PARAM,
  orgPrivacyAssignRequestProblem,
  orgPrivacyAttemptsRequestProblem,
  orgPrivacyCreateRequestProblem,
  orgPrivacyDependenciesRequestProblem,
  orgPrivacyEventRequestProblem,
  orgPrivacyFindRequestProblem,
  orgPrivacyListRequestProblem,
  orgPrivacyProofConsumeRequestProblem,
  orgPrivacyProofCountRequestProblem,
  orgPrivacyProofIssueRequestProblem,
  orgPrivacyRefRequestProblem,
  orgPrivacyRetireAccountRequestProblem,
  orgPrivacySubjectRequestProblem,
  orgPrivacyTransitionRequestProblem,
  orgS2sBodyDigest,
  type OrgPrivacyAccountRetiredV1,
  type OrgPrivacyAssignRequestV1,
  type OrgPrivacyAttemptsRequestV1,
  type OrgPrivacyAvailabilityV1,
  type OrgPrivacyContactV1,
  type OrgPrivacyCreateRequestV1,
  type OrgPrivacyDependenciesRequestV1,
  type OrgPrivacyDependenciesV1,
  type OrgPrivacyEventRecordedV1,
  type OrgPrivacyEventRequestV1,
  type OrgPrivacyEventsV1,
  type OrgPrivacyExecutionAttemptsV1,
  type OrgPrivacyFindRequestV1,
  type OrgPrivacyFoundV1,
  type OrgPrivacyListRequestV1,
  type OrgPrivacyProofConsumedV1,
  type OrgPrivacyProofConsumeRequestV1,
  type OrgPrivacyProofCountRequestV1,
  type OrgPrivacyProofCountV1,
  type OrgPrivacyProofIssuedV1,
  type OrgPrivacyProofIssueRequestV1,
  type OrgPrivacyRequestListV1,
  type OrgPrivacyRequestRefV1,
  type OrgPrivacyRequestV1,
  type OrgPrivacyRetireAccountRequestV1,
  type OrgPrivacySubjectFoundV1,
  type OrgPrivacySubjectRequestV1,
  type OrgPrivacyTenantClosedV1,
  type OrgPrivacyTransitionRequestV1,
} from '@aramo/org-connections';

import { OrgS2sRequestGuard, verifiedOrgS2sCaller } from '../microsoft/org-service-request.guard.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED D-8 + PO ruling H1 — the privacy-request
// contracts (@aramo/org-connections privacy-requests-contract). Private network only, never proxied by
// nginx; aramo-org-s2s-v2 (OrgS2sRequestGuard: the route's caller list from ORG_S2S_ROUTE_CALLERS — sign
// and/or platform — method, exact path, query and timestamp signed); every POST body bound by the signed
// body_sha256. The work and the per-caller policy are OrgPrivacyService's (libs/identity), with the
// VERIFIED caller passed in. Literal paths equal the ORG_PRIVACY_*_PATH constants (contract parity).
// A missing digest or a malformed body is 400 VALIDATION_ERROR; a body that does not match its digest
// 401; a change the caller's policy does not allow 403; nothing on record 404; a status conflict 409;
// the email key or auth-service unavailable 503.

function invalid(field: string, requestId: string): AramoError {
  return new AramoError('VALIDATION_ERROR', `${field} is missing or not valid`, 400, { requestId, details: { reason: `invalid_${field}`, field } });
}

function signedBody<T>(body: unknown, digest: string | undefined, problem: (v: unknown) => string | null, requestId: string): T {
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
    throw new AramoError('VALIDATION_ERROR', `${ORG_S2S_BODY_DIGEST_PARAM} is required`, 400, { requestId, details: { reason: 'missing_body_digest', field: ORG_S2S_BODY_DIGEST_PARAM } });
  }
  if (orgS2sBodyDigest(body ?? {}) !== digest) throw new AramoError('AUTH_REQUIRED', 'request body does not match its signed digest', 401, { requestId });
  const p = problem(body);
  if (p !== null) throw invalid(p, requestId);
  return body as T;
}

/** The verified caller, narrowed to the privacy callers (the route lists already admit only these). */
function privacyCaller(req: Request, requestId: string): OrgPrivacyCaller {
  const c = verifiedOrgS2sCaller(req);
  if (c !== 'sign' && c !== 'platform') throw new AramoError('INSUFFICIENT_PERMISSIONS', 'caller not allowed', 403, { requestId, details: { reason: 'caller_not_allowed' } });
  return c;
}

type Digest = string | undefined;

@Controller('internal/org/privacy-requests')
@UseGuards(OrgS2sRequestGuard)
export class OrgPrivacyRequestsController {
  constructor(private readonly privacy: OrgPrivacyService) {}

  @Post('create')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async create(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) d: Digest, @Req() req: Request, @RequestId() rid: string): Promise<OrgPrivacyRequestV1> {
    return this.privacy.create(privacyCaller(req, rid), signedBody<OrgPrivacyCreateRequestV1>(body, d, orgPrivacyCreateRequestProblem, rid));
  }

  @Post('transition')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async transition(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) d: Digest, @Req() req: Request, @RequestId() rid: string): Promise<OrgPrivacyRequestV1> {
    return this.privacy.transition(privacyCaller(req, rid), signedBody<OrgPrivacyTransitionRequestV1>(body, d, orgPrivacyTransitionRequestProblem, rid));
  }

  @Post('event')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async event(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) d: Digest, @Req() req: Request, @RequestId() rid: string): Promise<OrgPrivacyEventRecordedV1> {
    return this.privacy.recordEvent(privacyCaller(req, rid), signedBody<OrgPrivacyEventRequestV1>(body, d, orgPrivacyEventRequestProblem, rid));
  }

  @Post('assign')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async assign(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) d: Digest, @Req() req: Request, @RequestId() rid: string): Promise<OrgPrivacyRequestV1> {
    return this.privacy.assign(privacyCaller(req, rid), signedBody<OrgPrivacyAssignRequestV1>(body, d, orgPrivacyAssignRequestProblem, rid));
  }

  @Post('find')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async find(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) d: Digest, @Req() req: Request, @RequestId() rid: string): Promise<OrgPrivacyFoundV1> {
    return this.privacy.find(privacyCaller(req, rid), signedBody<OrgPrivacyFindRequestV1>(body, d, orgPrivacyFindRequestProblem, rid));
  }

  @Post('list')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async list(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) d: Digest, @Req() req: Request, @RequestId() rid: string): Promise<OrgPrivacyRequestListV1> {
    return this.privacy.list(privacyCaller(req, rid), signedBody<OrgPrivacyListRequestV1>(body, d, orgPrivacyListRequestProblem, rid));
  }

  @Post('events')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async events(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) d: Digest, @RequestId() rid: string): Promise<OrgPrivacyEventsV1> {
    return this.privacy.events(signedBody<OrgPrivacyRequestRefV1>(body, d, orgPrivacyRefRequestProblem, rid));
  }

  @Post('execution-attempts')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async attempts(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) d: Digest, @RequestId() rid: string): Promise<OrgPrivacyExecutionAttemptsV1> {
    return this.privacy.executionAttempts(signedBody<OrgPrivacyAttemptsRequestV1>(body, d, orgPrivacyAttemptsRequestProblem, rid));
  }

  @Post('contact')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async contact(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) d: Digest, @RequestId() rid: string): Promise<OrgPrivacyContactV1> {
    return this.privacy.contact(signedBody<OrgPrivacyRequestRefV1>(body, d, orgPrivacyRefRequestProblem, rid));
  }

  @Get('availability')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  availability(): OrgPrivacyAvailabilityV1 {
    return this.privacy.availability();
  }

  @Post('email-proofs/count')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async proofCount(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) d: Digest, @RequestId() rid: string): Promise<OrgPrivacyProofCountV1> {
    return this.privacy.proofCount(signedBody<OrgPrivacyProofCountRequestV1>(body, d, orgPrivacyProofCountRequestProblem, rid));
  }

  @Post('email-proofs/issue')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async issueProof(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) d: Digest, @RequestId() rid: string): Promise<OrgPrivacyProofIssuedV1> {
    return this.privacy.issueProof(signedBody<OrgPrivacyProofIssueRequestV1>(body, d, orgPrivacyProofIssueRequestProblem, rid));
  }

  @Post('email-proofs/consume')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async consumeProof(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) d: Digest, @RequestId() rid: string): Promise<OrgPrivacyProofConsumedV1> {
    return this.privacy.consumeProof(signedBody<OrgPrivacyProofConsumeRequestV1>(body, d, orgPrivacyProofConsumeRequestProblem, rid));
  }

  @Post('subject')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async subject(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) d: Digest, @RequestId() rid: string): Promise<OrgPrivacySubjectFoundV1> {
    return this.privacy.subject(signedBody<OrgPrivacySubjectRequestV1>(body, d, orgPrivacySubjectRequestProblem, rid));
  }

  @Post('dependencies')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async dependencies(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) d: Digest, @RequestId() rid: string): Promise<OrgPrivacyDependenciesV1> {
    return this.privacy.dependencies(signedBody<OrgPrivacyDependenciesRequestV1>(body, d, orgPrivacyDependenciesRequestProblem, rid));
  }

  @Post('close-tenant')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async closeTenant(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) d: Digest, @RequestId() rid: string): Promise<OrgPrivacyTenantClosedV1> {
    return this.privacy.closeTenant(signedBody<OrgPrivacyRequestRefV1>(body, d, orgPrivacyRefRequestProblem, rid));
  }

  @Post('retire-account')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async retireAccount(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) d: Digest, @RequestId() rid: string): Promise<OrgPrivacyAccountRetiredV1> {
    return this.privacy.retireAccount(signedBody<OrgPrivacyRetireAccountRequestV1>(body, d, orgPrivacyRetireAccountRequestProblem, rid));
  }
}

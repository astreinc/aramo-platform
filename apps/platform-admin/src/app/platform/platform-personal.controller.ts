import { Body, Controller, Get, HttpCode, HttpStatus, Inject, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ABUSE_REPORT_OUTCOMES, AbuseReportService, type AbuseReportOutcome, type AbuseReportView } from '@aramo/sign';
import { AramoError, RequestId } from '@aramo/common';
import { AuthContext, JwtAuthGuard, type AuthContextType } from '@aramo/auth';
import { RequireScopes, RolesGuard } from '@aramo/authorization';
import { ORG_PLATFORM_CONSOLE, type OrgPlatformConsole, type OrgPlatformPersonalReviewEvidenceItemV1 } from '@aramo/org-connections';
import {
  classifyEmailDomain,
  extractEmailDomain,
  normalizeEmail,
  type SignPersonalRisk,
  type SignPersonalRiskReviewStatesV1,
  type SignPersonalRiskStateV1,
} from '@aramo/identity-contracts';

import { DecideAbuseReportRequestDto, IssuePersonalInviteRequestDto, PersonalRiskActionRequestDto } from './dto/personal.request.dto.js';
import { SIGN_PERSONAL_RISK } from './sign-personal-risk.module.js';

// Aramo-Sign-Personal-Free-Launch-Directive-v1_1 (LOCKED) §6.5 / §10 — the
// operator's Personal surface: the review queue (accounts held for review and
// accounts restricted, with every stored signal), the four audited actions
// (clear review = approve, restrict, reinstate, close — a person decides, each
// with a reason) and pilot invite issue (the code is shown ONCE; only its hash is
// stored). Lifecycle power (platform:tenant:lifecycle:manage), platform consumer
// only (the DDR §13.1 tripwire). Clearing review NEVER sets phone assurance.
// While SMS is unavailable it lifts an outstanding phone step instead (PO
// 2026-10-21 "Review replaces phone"; step_up_cleared_by 'review'); each queue
// item says whether clearing it would (review_clears_phone_step).
//
// D-7(b) (LOCKED) R-5 (S4b) — the risk state is Sign's (the Sign-owned TenantRiskState table): the queue's states, the
// four actions and the state check go to sign-service's /internal/sign/personal-risk/* routes (caller
// platform), which run PersonalRiskService and record the audit events; Sign decides
// review_clears_phone_step and phone_verification_available (its SMS configuration). The operator's checks
// (platform consumer, lifecycle scope) stay here.
//
// D-7(b) (LOCKED) R-3 — the organization side is an org contract read (ORG_PLATFORM_CONSOLE, signed as
// `platform`): each queued tenant's name, status and latest signup evidence (merged here with Sign's states, in
// Sign's order), the abuse-queue senders, and the pilot invite issue (org-service checks the pilot cap and stores
// only the code's hash).

/** One review-queue item: Sign's risk state merged with the organization's signup evidence. */
export interface PersonalReviewItem {
  tenant_id: string;
  tenant_name: string | null;
  tenant_status: string | null;
  owner_email: string | null;
  state: SignPersonalRiskReviewStatesV1['items'][number]['state'];
  reason: string | null;
  step_up_required: boolean;
  review_pending: boolean;
  step_up_cleared_by: string | null;
  review_clears_phone_step: boolean;
  geo: OrgPlatformPersonalReviewEvidenceItemV1['geo'];
  risk_points: number | null;
  decision: string | null;
  signals: OrgPlatformPersonalReviewEvidenceItemV1['signals'];
  phone_verified_at: Date | null;
  restricted_until: Date | null;
  decided_by: string | null;
  created_at: Date;
  updated_at: Date;
}

@Controller('platform')
@UseGuards(JwtAuthGuard, RolesGuard)
export class PlatformPersonalController {
  constructor(
    @Inject(SIGN_PERSONAL_RISK) private readonly risk: SignPersonalRisk,
    // D-7(b) — the organization side (signup evidence, senders, pilot invites).
    @Inject(ORG_PLATFORM_CONSOLE) private readonly console: OrgPlatformConsole,
    // §6.4 — abuse reports live in the sign schema; the operator reads them and
    // records outcomes (FALSE_REPORT lowers that reporter's future weight).
    private readonly reports: AbuseReportService,
  ) {}

  @Get('personal-review')
  @RequireScopes('platform:tenant:lifecycle:manage')
  async reviewQueue(
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
  ): Promise<{ items: PersonalReviewItem[]; phone_verification_available: boolean }> {
    assertPlatform(auth, requestId);
    const { items: states, phone_verification_available } = await this.risk.reviewStates(200, requestId);
    if (states.length === 0) return { items: [], phone_verification_available };
    const evidence = new Map(
      (await this.console.personalReviewEvidence(states.map((s) => s.tenant_id), requestId)).map((e) => [e.tenant_id, e]),
    );
    const date = (v: string | null): Date | null => (v === null ? null : new Date(v));
    const items = states.map((s): PersonalReviewItem => {
      const e = evidence.get(s.tenant_id);
      return {
        tenant_id: s.tenant_id,
        tenant_name: e?.tenant_name ?? null,
        tenant_status: e?.tenant_status ?? null,
        owner_email: e?.owner_email ?? null,
        state: s.state,
        reason: s.reason,
        step_up_required: s.step_up_required,
        review_pending: s.review_pending,
        step_up_cleared_by: s.step_up_cleared_by,
        review_clears_phone_step: s.review_clears_phone_step,
        geo: e?.geo ?? null,
        risk_points: e?.risk_points ?? null,
        decision: e?.decision ?? null,
        signals: e?.signals ?? [],
        phone_verified_at: date(s.phone_verified_at),
        restricted_until: date(s.restricted_until),
        decided_by: s.decided_by,
        created_at: new Date(s.created_at),
        updated_at: new Date(s.updated_at),
      };
    });
    return { items, phone_verification_available };
  }

  @Post('personal-invites')
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('platform:tenant:lifecycle:manage')
  async issueInvite(@Body() body: IssuePersonalInviteRequestDto, @AuthContext() auth: AuthContextType, @RequestId() requestId: string): Promise<{ code: string; email: string; expires_at: string }> {
    assertPlatform(auth, requestId);
    const email = normalizeEmail(body.email);
    if (classifyEmailDomain(extractEmailDomain(email)) !== 'personal') {
      throw new AramoError('VALIDATION_ERROR', 'A personal invite needs a personal email address', 400, { requestId, details: { reason: 'personal_email_required' } });
    }
    // D-7(b) — org-service checks the pilot cap (400 personal_pilot_full, re-raised) and issues the code.
    const invite = await this.console.issuePersonalInvite({ email, issued_by: auth.sub, request_id: requestId });
    return { code: invite.code, email: invite.email, expires_at: invite.expires_at };
  }

  @Post('tenants/:tenant_id/personal/clear-review')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('platform:tenant:lifecycle:manage')
  async clearReview(@Param('tenant_id', new ParseUUIDPipe()) tenant_id: string, @Body() body: PersonalRiskActionRequestDto, @AuthContext() auth: AuthContextType, @RequestId() requestId: string) {
    assertPlatform(auth, requestId);
    await this.mustExist(tenant_id, requestId);
    return view(await this.risk.clearReview({ tenant_id, actor_id: auth.sub, reason: body.reason ?? null }, requestId));
  }

  @Post('tenants/:tenant_id/personal/restrict')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('platform:tenant:lifecycle:manage')
  async restrict(@Param('tenant_id', new ParseUUIDPipe()) tenant_id: string, @Body() body: PersonalRiskActionRequestDto, @AuthContext() auth: AuthContextType, @RequestId() requestId: string) {
    assertPlatform(auth, requestId);
    const cur = await this.mustExist(tenant_id, requestId);
    if (cur.state === 'closed') {
      throw new AramoError('VALIDATION_ERROR', 'This personal account is closed', 400, { requestId, details: { reason: 'illegal_risk_transition', from: 'closed', action: 'restrict' } });
    }
    const until = body.until === undefined ? null : new Date(body.until);
    if (until !== null && until.getTime() <= Date.now()) {
      throw new AramoError('VALIDATION_ERROR', 'The restriction end must be in the future', 400, { requestId, details: { reason: 'until_in_past' } });
    }
    return view(await this.risk.restrict({ tenant_id, actor_id: auth.sub, reason: body.reason, until: until === null ? null : until.toISOString() }, requestId));
  }

  @Post('tenants/:tenant_id/personal/reinstate')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('platform:tenant:lifecycle:manage')
  async reinstate(@Param('tenant_id', new ParseUUIDPipe()) tenant_id: string, @Body() body: PersonalRiskActionRequestDto, @AuthContext() auth: AuthContextType, @RequestId() requestId: string) {
    assertPlatform(auth, requestId);
    await this.mustExist(tenant_id, requestId);
    return view(await this.risk.reinstate({ tenant_id, actor_id: auth.sub, reason: body.reason ?? null }, requestId));
  }

  @Post('tenants/:tenant_id/personal/close')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('platform:tenant:lifecycle:manage')
  async close(@Param('tenant_id', new ParseUUIDPipe()) tenant_id: string, @Body() body: PersonalRiskActionRequestDto, @AuthContext() auth: AuthContextType, @RequestId() requestId: string) {
    assertPlatform(auth, requestId);
    await this.mustExist(tenant_id, requestId);
    return view(await this.risk.close({ tenant_id, actor_id: auth.sub, reason: body.reason ?? null }, requestId));
  }

  @Get('tenants/:tenant_id/personal/reports')
  @RequireScopes('platform:tenant:lifecycle:manage')
  async reportsFor(@Param('tenant_id', new ParseUUIDPipe()) tenant_id: string, @AuthContext() auth: AuthContextType, @RequestId() requestId: string): Promise<{ items: ReturnType<typeof reportView>[] }> {
    assertPlatform(auth, requestId);
    await this.mustExist(tenant_id, requestId);
    return { items: (await this.reports.listForTenant(tenant_id)).map(reportView) };
  }

  // Aramo-Sign-Mobile-Amendment-M-A7 §5.2 (R-11) — the operators' abuse-report
  // queue across every sender. Reports on a Business sender's emails land here
  // (they never pause the tenant); Personal reports appear too. Decide with
  // POST /platform/personal-reports/:report_id/decide (any report id).
  @Get('sign-abuse-reports')
  @RequireScopes('platform:tenant:lifecycle:manage')
  async abuseQueue(@Query('outcome') outcome: string | undefined, @AuthContext() auth: AuthContextType, @RequestId() requestId: string) {
    assertPlatform(auth, requestId);
    if (outcome !== undefined && !(ABUSE_REPORT_OUTCOMES as readonly string[]).includes(outcome)) {
      throw new AramoError('VALIDATION_ERROR', `outcome must be one of ${ABUSE_REPORT_OUTCOMES.join(', ')}`, 400, { requestId, details: { field: 'outcome' } });
    }
    const rows = await this.reports.listQueue({ ...(outcome !== undefined ? { outcome: outcome as AbuseReportOutcome } : {}), limit: 200 });
    // M-A7 §5.2 — names the sender of each queued report (Business or Personal); D-7(b): one batched org read.
    const senders = new Map<string, { kind: string; name: string } | null>(
      (await this.console.tenantsByIds([...new Set(rows.map((r) => r.tenant_id))], requestId)).map((t) => [
        t.tenant_id,
        { kind: t.kind, name: t.name },
      ]),
    );
    return {
      items: rows.map((r) => {
        const sender = senders.get(r.tenant_id) ?? null;
        return { ...reportView(r), tenant_id: r.tenant_id, sender_kind: sender?.kind ?? null, sender_name: sender?.name ?? null };
      }),
    };
  }

  @Post('personal-reports/:report_id/decide')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('platform:tenant:lifecycle:manage')
  async decideReport(@Param('report_id', new ParseUUIDPipe()) report_id: string, @Body() body: DecideAbuseReportRequestDto, @AuthContext() auth: AuthContextType, @RequestId() requestId: string) {
    assertPlatform(auth, requestId);
    const decided = await this.reports.decide({ report_id, outcome: body.outcome, actor: auth.sub, reason: body.reason });
    if (decided === null) throw new AramoError('NOT_FOUND', 'Report not found', 404, { requestId, details: { report_id } });
    return reportView(decided);
  }

  private async mustExist(tenant_id: string, requestId: string): Promise<SignPersonalRiskStateV1> {
    const cur = await this.risk.state(tenant_id, requestId);
    if (cur === null) {
      throw new AramoError('NOT_FOUND', 'This tenant is not a personal account', 404, { requestId, details: { tenant_id, reason: 'no_personal_risk_state' } });
    }
    return cur;
  }
}

function assertPlatform(auth: AuthContextType, requestId: string): void {
  if (auth.consumer_type !== 'platform') {
    throw new AramoError('INSUFFICIENT_PERMISSIONS', 'Platform routes require consumer_type=platform', 403, {
      requestId,
      details: { reason: 'tier_mismatch', consumer_type: auth.consumer_type },
    });
  }
}

/** The operator view of a risk state (phone_e164 is never returned). */
function view(v: SignPersonalRiskStateV1) {
  return {
    tenant_id: v.tenant_id,
    state: v.state,
    step_up_required: v.step_up_required,
    phone_verified_at: v.phone_verified_at,
    restricted_until: v.restricted_until,
    reason: v.reason,
    decided_by: v.decided_by,
    step_up_cleared_by: v.step_up_cleared_by,
    updated_at: v.updated_at,
  };
}

/** The operator view of an abuse report (the reporter's address is never stored or returned). */
function reportView(r: AbuseReportView) {
  return {
    id: r.id,
    envelope_id: r.envelope_id,
    reason: r.reason,
    note: r.note,
    reporter_domain: r.reporter_domain,
    weight: r.weight,
    triggered_restriction: r.triggered_restriction,
    outcome: r.outcome,
    outcome_reason: r.outcome_reason,
    decided_at: r.decided_at?.toISOString() ?? null,
    created_at: r.created_at.toISOString(),
  };
}

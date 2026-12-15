import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  assembleIdentityDependencyReport,
  dependencyEvidence,
  isRetiredEmailTombstone,
  type IdentityDependencyReport,
  IDENTITY_RETIREMENT_PORT,
  PRIVACY_EXECUTION_MAX_ATTEMPTS,
  privacyDeletionExecutionEnabled,
  type IdentityRetirementOutcome,
  type IdentityRetirementPort,
} from '@aramo/identity-contracts';
import {
  ORG_PRIVACY_REQUESTS,
  ORG_PRIVACY_SIGN_DATA_DELETED,
  type OrgPrivacyActorV1,
  type OrgPrivacyRequests,
  type OrgPrivacyRequestV1,
  type OrgPrivacySubjectV1,
} from '@aramo/org-connections';
import {
  decideLegacyRenderErasure,
  DOCUMENT_STORAGE_PORT,
  EsignSenderRepository,
  legacyRenderErasureRefused,
  type LegacyRenderErasureAdmission,
  SignContactRepository,
  SignLegacyRenderArchiveRepository,
  SignNotificationRepository,
  SignPrivacyRepository,
  SignSavedSignatureRepository,
  SignUserProfileRepository,
  type DocumentStoragePort,
  PersonalRiskService,
} from '@aramo/sign';

import { AramoSignStorageGate } from '../billing/aramo-sign-storage.gate.js';

// Aramo-Sign-Mobile-Amendment-M-A7 §3.2 — executes an Aramo Sign DELETION request
// that is in EXECUTING, exactly per the §3.2 table:
//
//                 Personal account (owner)            Business member
//   Sessions      revoke every Sign device session    revoke that user's Sign sessions
//                 + Sign refresh token of the user    + Sign refresh tokens
//   Convenience   saved signatures/initials, contacts, push devices (+ jobs), feed,
//                 preferences — the member's OWN data only
//   Documents     drafts / never-sent documents       organization-owned: untouched
//                 deleted incl. stored objects;       (referred to the organization)
//                 completed agreements + evidence
//                 follow the retention rules
//   Account       risk state closed + tenant          Sign access kept (organization-
//                 lifecycle → CLOSED (sign-in ends)   administered, M-A8 §2.3); the
//                                                     Business tenant is never touched
//   Shared        user + membership deactivated and   never retired
//   identity      the IdP user retired ONLY when no
//                 other membership / product remains
//
// Properties: the subject is re-read and must still belong to the request's tenant
// (tenant isolation); a tenant under legal hold is never executed (the request goes
// back to the queue with a LEGAL_HOLD event); every step is idempotent, so a retry
// after a partial failure completes it; completion evidence is counts only.
// The whole service refuses to run while SIGN_PRIVACY_DELETION_EXECUTION_ENABLED is
// not 1 (staged execution — production enablement needs a separate authorization).
//
// Aramo-Sign-Mobile-Amendment-M-A8 §3 replaces the Personal identity rules above:
//   - the identity-owned IdentityDependencyInspector (libs/identity) is computed at
//     execution time; (f) legal hold (tenant or any DocumentArtifact) → back to queue;
//   - no dependency ((a)–(e) clear) → FULL RETIREMENT (§3.3): sessions revoked, Sign
//     data deleted (incl. the recipient-inbox bindings), tenant OFFBOARDING → CLOSED,
//     membership + user deactivated, identity retired BY COGNITO SUB through the
//     identity-owned port (no global sign-out), then User.email tombstoned and the
//     ExternalIdentity rows removed. Signer rows and certificates are never rewritten;
//   - dependencies → RETAIN (§3.4): Sign-specific data only, the Personal Sign tenant
//     closed when (a) is clear, every other access preserved, no identity retirement,
//     and an IDENTITY_RETIREMENT_REFERRED event with the dependency codes.
// A retry after a failure at any step completes: every step is idempotent, a failed
// identity retirement throws (the request stays EXECUTING), and a user already
// tombstoned skips the identity steps.
//
// PRIV-ADMIN-1:
//   OD-3  the Business-member path no longer removes Sign roles (access removal is the
//         organization's route, M-A8 §2.3); it still revokes the member's Sign sessions
//         and removes the member's own convenience data.
//   OD-4  a failure is recorded (EXECUTION_FAILED) and moves the request to the back of
//         the worker queue; the 5th failure since the request entered EXECUTING returns
//         it to DATA_INVENTORY with EXECUTION_GAVE_UP (the worker applies the back-off).
//   OD-13 stored_objects_deleted counts only objects actually deleted; session counts
//         that could not be read stay null (never 0).
//
// D-7(b) D-8 + PO ruling H1 — the request record, the subject and the identity side of the retirement
// are org-service's (ORG_PRIVACY_REQUESTS, caller sign). Sign deletes its OWN data first and records
// SIGN_DATA_DELETED; org-service then closes the Personal tenant (close-tenant) and retires the account
// (retire-account `deactivate`; Sign retires the Cognito user through IDENTITY_RETIREMENT_PORT — the pool
// key and its IAM grant are Sign's; retire-account `complete`: the email tombstone, then auth-service
// removes the sign-in links). The dependency report is assembled by the ONE rule
// (assembleIdentityDependencyReport) from org-service's part (a)–(d) + tenant hold, Sign's Cognito pool
// lookup (e) and Sign's own preserved counts (g). Failure semantics unchanged: any failed step throws,
// EXECUTION_FAILED is recorded, the request stays EXECUTING and the worker's retry resumes (every step
// idempotent; an account already tombstoned skips the Cognito step and re-runs `complete`, which removes
// any sign-in link left by an interrupted attempt).

export const PRIVACY_DELETION_REASON = 'privacy_deletion';
const SYSTEM: OrgPrivacyActorV1 = { actor_type: 'SYSTEM', actor_id: null };
const rid = (id: string): string => `sign-privacy-exec:${id}`;

/** §3.2 "Retained" — every category kept, with its documented justification. */
export const SIGN_RETAINED_CATEGORIES: ReadonlyArray<{ key: string; label: string; why: string }> = [
  {
    key: 'signing_evidence',
    label: 'Sent and completed agreements, their signing evidence and certificates',
    why: 'Kept under the documented retention rules so the agreements and their signatures can be proven (legal obligation and legal claims). Envelopes already sent stay open for their signers until completed, declined or expired.',
  },
  { key: 'legal_acceptances', label: 'Your acceptance of the terms and notices', why: 'Kept to show what was agreed and when (legal compliance and dispute resolution), as described in the Privacy Notice.' },
  { key: 'security_logs', label: 'Security and access logs', why: 'Kept for security and fraud prevention, as described in the Privacy Notice.' },
  { key: 'abuse_reports', label: 'Abuse reports and their outcomes', why: 'Kept to protect recipients from abusive senders.' },
  { key: 'legal_hold', label: 'Anything under a legal hold', why: 'Kept until the hold is released; nothing is deleted while it stands.' },
  {
    key: 'account_record',
    label: 'A minimal account record (user id, sign-in email, closure date)',
    why: 'Kept with the records above so they stay attributable and so this request can be shown as completed.',
  },
  { key: 'privacy_request', label: 'This request and its history', why: 'Kept to show how the request was handled.' },
];

export const SIGN_BUSINESS_RETAINED_CATEGORY = {
  key: 'organization_documents',
  label: 'Documents your organization sent, or that you received in your role',
  why: 'They are under your organization’s authority and retention. Aramo referred your request to the organization and remains responsible for it.',
};

export type SignExecutionResult =
  | { status: 'completed'; request: OrgPrivacyRequestV1 }
  | { status: 'held'; request: OrgPrivacyRequestV1 }
  | { status: 'skipped'; reason: string };

@Injectable()
export class SignPrivacyExecutionService {
  private readonly log = new Logger('SignPrivacyExecution');

  constructor(
    @Inject(ORG_PRIVACY_REQUESTS) private readonly org: OrgPrivacyRequests,
    private readonly risk: PersonalRiskService,
    private readonly sign: SignPrivacyRepository,
    private readonly drafts: EsignSenderRepository,
    private readonly notifications: SignNotificationRepository,
    private readonly signatures: SignSavedSignatureRepository,
    private readonly contacts: SignContactRepository,
    @Inject(IDENTITY_RETIREMENT_PORT) private readonly idp: IdentityRetirementPort,
    @Optional() @Inject(DOCUMENT_STORAGE_PORT) private readonly storage?: DocumentStoragePort,
    @Optional() private readonly storageGate?: AramoSignStorageGate,
    // M-A12 W1-E — the user's Sign profile data (deletion scope).
    @Optional() private readonly userData?: SignUserProfileRepository,
    // Documents Amendment A4-1 — the tenant's never-sent pre-A2 render records (deletion scope).
    @Optional() private readonly legacyRenders?: SignLegacyRenderArchiveRepository,
  ) {}

  enabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return privacyDeletionExecutionEnabled(env);
  }

  async execute(request_id: string, now: Date = new Date()): Promise<SignExecutionResult> {
    if (!this.enabled()) return { status: 'skipped', reason: 'execution_disabled' };
    const req = (await this.org.find({ request_id: rid(request_id), id: request_id })).request;
    if (req === null) return { status: 'skipped', reason: 'not_found' };
    if (req.product !== 'SIGN' || req.request_type !== 'DELETION') return { status: 'skipped', reason: 'not_a_sign_deletion' };
    if (req.status !== 'EXECUTING') return { status: 'skipped', reason: `status_${req.status.toLowerCase()}` };
    if (req.subject_user_id === null || req.subject_tenant_id === null) {
      return { status: 'held', request: await this.backToQueue(req, 'NO_ACCOUNT_SUBJECT', { reason: 'no_account_subject' }) };
    }
    // Tenant isolation: the subject must still be a user of the request's tenant.
    const ctx = (await this.org.subject({ request_id: rid(req.id), user_id: req.subject_user_id, tenant_id: req.subject_tenant_id })).subject;
    if (ctx === null) return { status: 'held', request: await this.backToQueue(req, 'SUBJECT_MISMATCH', { reason: 'subject_not_in_tenant' }) };
    if (ctx.legal_hold) return { status: 'held', request: await this.backToQueue(req, 'LEGAL_HOLD', { reason: 'tenant_legal_hold' }) };
    try {
      const personalOwner = ctx.tenant_kind === 'PERSONAL' && ctx.role_keys.includes('tenant_owner');
      let evidence: Record<string, unknown>;
      let outcome_code: string;
      let outcome_text: string;
      if (personalOwner) {
        // M-A8 §3.2 — computed now, never cached.
        // F-P4-1 — the Sign scope never reads an ATS schema (aramo_sign has no grant on them).
        const report = await this.inspect(ctx, req.id);
        if (report.legal_hold) {
          return {
            status: 'held',
            request: await this.backToQueue(req, 'LEGAL_HOLD', { reason: report.f_legal_hold.tenant ? 'tenant_legal_hold' : 'document_legal_hold', document_artifacts: report.f_legal_hold.document_artifacts }),
          };
        }
        const alreadyRetired = !ctx.user_active && isRetiredEmailTombstone(ctx.user_id, ctx.email);
        if (alreadyRetired || report.retire_identity) {
          evidence = await this.executePersonalRetirement(req.id, ctx, report, alreadyRetired, now);
          outcome_code = 'personal_account_deleted';
          outcome_text = personalOutcomeText();
        } else {
          evidence = await this.executePersonalRetain(req.id, ctx, report, now);
          await this.org.recordEvent({ request_id: rid(req.id), id: req.id, event_type: 'IDENTITY_RETIREMENT_REFERRED', actor: SYSTEM, payload: { dependency_codes: report.dependencies } });
          outcome_code = 'personal_sign_data_deleted_identity_referred';
          outcome_text = personalRetainOutcomeText(evidence);
        }
      } else {
        evidence = await this.executeMember(ctx);
        outcome_code = 'member_sign_data_removed';
        outcome_text = memberOutcomeText();
      }
      const done = await this.org.transition({
        request_id: rid(req.id),
        id: req.id,
        to: 'COMPLETED',
        actor: SYSTEM,
        from: ['EXECUTING'],
        patch: { completion_evidence: evidence, outcome_code, outcome_text },
        payload: { counts: evidence },
      });
      this.log.log(`privacy request ${req.reference} completed (${personalOwner ? 'personal' : 'member'})`);
      return { status: 'completed', request: done };
    } catch (err) {
      // Stays EXECUTING; the worker retries with back-off (every step is idempotent).
      const error = (err as Error).name;
      await this.org.recordEvent({ request_id: rid(req.id), id: req.id, event_type: 'EXECUTION_FAILED', actor: SYSTEM, payload: { error }, touch: true }).catch(() => undefined);
      this.log.warn(`privacy request ${req.reference} execution failed: ${error}`);
      await this.giveUpWhenCapped(req, error, now).catch(() => undefined);
      throw err;
    }
  }

  /** OD-4 — after the capped number of failures the request returns to the operator queue. */
  private async giveUpWhenCapped(req: OrgPrivacyRequestV1, error: string, _now: Date): Promise<void> {
    const attempts = (await this.org.executionAttempts({ request_id: rid(req.id), ids: [req.id] })).items.find((i) => i.id === req.id)?.attempts ?? 0;
    if (attempts < PRIVACY_EXECUTION_MAX_ATTEMPTS) return;
    await this.org.recordEvent({ request_id: rid(req.id), id: req.id, event_type: 'EXECUTION_GAVE_UP', actor: SYSTEM, payload: { attempts, last_error: error } });
    await this.org.transition({ request_id: rid(req.id), id: req.id, to: 'DATA_INVENTORY', actor: SYSTEM, from: ['EXECUTING'], payload: { returned_because: 'EXECUTION_GAVE_UP' } });
    this.log.warn(`privacy request ${req.reference} returned to the queue after ${attempts} failed attempts`);
  }

  // M-A8 §3.3 / §3.4 — the Sign-specific part, common to both Personal paths: sessions,
  // convenience data, recipient-inbox bindings, drafts / never-sent documents with their
  // stored objects. Completed agreements and their evidence are kept (retention rules).
  /**
   * M-A8 §3.2 — computed now, never cached, through the ONE rule: org-service's part ((a) (b) (c) (d) +
   * the tenant hold; (c) and the Cognito subject come from auth-service through it), the Cognito pool (e)
   * through Sign's retirement port, and Sign's own preserved counts (g). F-P4-1: the Sign scope never
   * makes the ATS document check (document_artifacts 0).
   */
  private async inspect(ctx: OrgPrivacySubjectV1, request_id: string): Promise<IdentityDependencyReport> {
    const org = await this.org.dependencies({ request_id: rid(request_id), user_id: ctx.user_id, tenant_id: ctx.tenant_id });
    const email = ctx.email.trim().toLowerCase();
    const pool = await this.idp.lookup({ cognito_sub: org.cognito_sub, email });
    const g_preserved = await this.sign.preservedCounts({ tenant_id: ctx.tenant_id, user_id: ctx.user_id, email });
    return assembleIdentityDependencyReport({
      a_other_products: org.a_other_products,
      b_other_memberships: org.b_other_memberships,
      c_shared_identity_users: org.c_shared_identity_users,
      d_platform_roles: org.d_platform_roles,
      tenant_legal_hold: org.tenant_legal_hold,
      cognito_sub: org.cognito_sub,
      pool,
      document_artifacts: 0,
      g_preserved,
    });
  }

  private async deletePersonalSignData(request_id: string, ctx: OrgPrivacySubjectV1): Promise<Record<string, unknown>> {
    const owner = { tenant_id: ctx.tenant_id, user_id: ctx.user_id };
    const sessions = await this.sign.revokeSignSessions({ ...owner, reason: PRIVACY_DELETION_REASON });
    const convenience = await this.purgeConvenience(owner);
    const recipient_bindings_deleted = await this.sign.removeRecipientBindings(owner);
    // Every draft of the Personal tenant: the owner is its only sender.
    let drafts_deleted = 0;
    let draft_documents_deleted = 0;
    let stored_objects_deleted = 0;
    let stored_objects_not_deleted = 0;
    for (const envelope_id of await this.sign.draftEnvelopeIds(owner)) {
      const removed = await this.drafts.deleteDraft({ tenant_id: ctx.tenant_id, envelope_id, actor_ref: ctx.user_id });
      drafts_deleted += 1;
      draft_documents_deleted += removed.document_count;
      for (const key of removed.source_object_keys) {
        // OD-13 (C-3) — counted only when the storage port actually deleted it.
        if (this.storage?.deleteOwnedSource !== undefined) {
          await this.storage.deleteOwnedSource(key);
          stored_objects_deleted += 1;
        } else {
          stored_objects_not_deleted += 1;
        }
        await this.storageGate?.release(ctx.tenant_id, key).catch(() => undefined);
      }
    }
    const legacy = await this.deleteLegacyRenders(request_id, ctx);
    // OD-13 (C-4) — `sessions` keeps null for a store that could not be read.
    return { ...sessions, ...convenience, recipient_bindings_deleted, drafts_deleted, draft_documents_deleted, stored_objects_deleted, stored_objects_not_deleted, ...legacy };
  }

  // Documents Amendment A4-1 / A4-3 — the Personal tenant's pre-A2 Sign renders that never became
  // an envelope are never-sent documents: their Sign-bucket PDFs (D-2) are deleted first, then their
  // archive rows (sign."LegacyRenderRecord"). Rows of renders that became an envelope follow that
  // envelope's retention (the purge removes them with its metadata). Idempotent; counts only (OD-13:
  // an object is counted only when the storage port deleted it).
  // D-7(b) (PO ruling 2026-12-15) — the authorization is Sign's, from org-service's answer: before any of
  // it, the request and its subject are re-read (privacy-requests find + subject) and the ONE rule
  // (decideLegacyRenderErasure) must admit it — an EXECUTING Aramo Sign DELETION request whose subject tenant
  // is this PERSONAL tenant. A refusal or an org-service failure throws (fail closed: nothing is deleted, the
  // request stays EXECUTING, the worker retries). The repository then takes the tenant's account-deletion
  // lock in the DELETE's own transaction, the only thing the archive's guard admits that DELETE on.
  private async deleteLegacyRenders(request_id: string, ctx: OrgPrivacySubjectV1): Promise<Record<string, number>> {
    if (this.legacyRenders === undefined) return {};
    const admission = await this.admitLegacyRenderErasure(request_id, ctx);
    const tenant_id = admission.tenant_id;
    let legacy_render_objects_deleted = 0;
    let legacy_render_objects_not_deleted = 0;
    for (const key of await this.legacyRenders.unenvelopedObjectKeys(tenant_id)) {
      if (this.storage?.deleteLegacyRender !== undefined) {
        await this.storage.deleteLegacyRender(key);
        legacy_render_objects_deleted += 1;
      } else {
        legacy_render_objects_not_deleted += 1;
      }
    }
    // An object that could not be deleted keeps its row (and so its key) for the retry.
    if (legacy_render_objects_not_deleted > 0) {
      throw Object.assign(new Error('legacy render objects not deleted'), { name: 'LegacyRenderStorageUnavailable' });
    }
    const legacy_render_records_deleted = await this.legacyRenders.eraseUnenveloped(admission);
    return { legacy_render_records_deleted, legacy_render_objects_deleted };
  }

  /** D-7(b) — org-service's fresh answer, decided by the ONE rule; anything but an admission throws. */
  private async admitLegacyRenderErasure(request_id: string, ctx: OrgPrivacySubjectV1): Promise<LegacyRenderErasureAdmission> {
    const request = (await this.org.find({ request_id: rid(request_id), id: request_id })).request;
    const subject = request === null || request.subject_user_id === null
      ? null
      : (await this.org.subject({ request_id: rid(request_id), user_id: request.subject_user_id, tenant_id: ctx.tenant_id })).subject;
    const decision = decideLegacyRenderErasure({ tenant_id: ctx.tenant_id, request, subject });
    if (!decision.admitted) throw legacyRenderErasureRefused(decision.reason);
    return decision.admission;
  }

  /** Risk state closed (sending ends) and the tenant lifecycle CLOSED by org-service (sign-in ends). */
  private async closePersonalAccount(request_id: string, ctx: OrgPrivacySubjectV1, now: Date): Promise<{ risk_closed: boolean; tenant_closed: boolean }> {
    const risk_closed = await this.closeRiskOnly(ctx, now);
    const { tenant_closed } = await this.org.closeTenant({ request_id: rid(request_id), id: request_id });
    return { risk_closed, tenant_closed };
  }

  /** H1 — Sign reports its own data of the subject deleted (close-tenant / retire-account require it). */
  private async reportSignDataDeleted(request_id: string): Promise<void> {
    await this.org.recordEvent({ request_id: rid(request_id), id: request_id, event_type: ORG_PRIVACY_SIGN_DATA_DELETED, actor: SYSTEM, payload: { step: 'sign_data_deleted' } });
  }

  // M-A8 §3.3 — no dependency: full retirement (H1: Sign's data first, then org-service's identity side).
  private async executePersonalRetirement(request_id: string, ctx: OrgPrivacySubjectV1, report: IdentityDependencyReport, alreadyRetired: boolean, now: Date): Promise<Record<string, unknown>> {
    const data = await this.deletePersonalSignData(request_id, ctx);
    await this.reportSignDataDeleted(request_id);
    const closed = await this.closePersonalAccount(request_id, ctx, now);
    const deactivated = await this.org.retireAccount({ request_id: rid(request_id), id: request_id, step: 'deactivate' });
    if (deactivated.step !== 'deactivate') throw Object.assign(new Error('retire-account answered the wrong step'), { name: 'OrgPrivacyMalformed' });
    let idp: IdentityRetirementOutcome | 'no_cognito_subject' | 'already_retired';
    if (alreadyRetired) {
      idp = 'already_retired';
    } else if (report.cognito_sub === null) {
      idp = 'no_cognito_subject';
    } else {
      idp = await this.idp.retire({ cognito_sub: report.cognito_sub });
      // Only a confirmed deletion (or a pool user already gone) may drop the links that name the
      // subject; anything else stays EXECUTING and is retried.
      if (idp !== 'deleted' && idp !== 'not_found') throw Object.assign(new Error('identity retirement incomplete'), { name: 'IdentityRetirementIncomplete' });
    }
    // Re-run on every attempt (also for an account already tombstoned): the email tombstone and the
    // sign-in link removal are idempotent, so an interrupted earlier attempt is completed here.
    const done = await this.org.retireAccount({ request_id: rid(request_id), id: request_id, step: 'complete', idp_retirement: idp });
    if (done.step !== 'complete') throw Object.assign(new Error('retire-account answered the wrong step'), { name: 'OrgPrivacyMalformed' });
    return {
      path: 'personal',
      ...data,
      ...closed,
      identity_retained: false,
      memberships_deactivated: deactivated.memberships_deactivated,
      users_deactivated: deactivated.users_deactivated,
      idp_retirement: idp,
      email_tombstoned: done.email_tombstoned,
      external_identities_removed: done.external_identities_removed,
      external_identity_idps_removed: done.external_identity_idps_removed,
      pending_links_removed: done.pending_links_removed,
      dependencies: dependencyEvidence(report),
      retained: SIGN_RETAINED_CATEGORIES.map((c) => c.key),
    };
  }

  // M-A8 §3.4 — dependencies exist: Sign-specific data only; the Personal Sign tenant is
  // closed only when (a) is clear; every other access is preserved; no identity retirement.
  private async executePersonalRetain(request_id: string, ctx: OrgPrivacySubjectV1, report: IdentityDependencyReport, now: Date): Promise<Record<string, unknown>> {
    const data = await this.deletePersonalSignData(request_id, ctx);
    await this.reportSignDataDeleted(request_id);
    const closed = report.may_close_tenant ? await this.closePersonalAccount(request_id, ctx, now) : { risk_closed: await this.closeRiskOnly(ctx, now), tenant_closed: false };
    return {
      path: 'personal',
      ...data,
      ...closed,
      identity_retained: true,
      identity_retained_because: report.dependencies,
      memberships_deactivated: 0,
      users_deactivated: 0,
      idp_retirement: 'retained',
      dependencies: dependencyEvidence(report),
      retained: SIGN_RETAINED_CATEGORIES.map((c) => c.key),
    };
  }

  /** Sending ends (Sign-specific) without closing a tenant that carries another product. */
  private async closeRiskOnly(ctx: OrgPrivacySubjectV1, now: Date): Promise<boolean> {
    const riskState = await this.risk.riskStateOf(ctx.tenant_id);
    if (riskState === null || riskState.state === 'closed') return false;
    await this.risk.close(ctx.tenant_id, ctx.user_id, PRIVACY_DELETION_REASON, now, { closed_by: 'privacy_deletion' });
    return true;
  }

  // §3.2 Business member column, as amended by PRIV-ADMIN-1 OD-3 (M-A8 §0.4 / §2.2 /
  // §2.3): the member's sessions and own convenience data only. Sign roles are never
  // removed here — access removal is the organization's route (DELETE
  // /v1/tenant/users/:user_id/products/sign).
  private async executeMember(ctx: OrgPrivacySubjectV1): Promise<Record<string, unknown>> {
    const owner = { tenant_id: ctx.tenant_id, user_id: ctx.user_id };
    const sessions = await this.sign.revokeSignSessions({ ...owner, reason: PRIVACY_DELETION_REASON });
    const convenience = await this.purgeConvenience(owner);
    return {
      path: 'business_member',
      ...sessions,
      ...convenience,
      sign_access: 'organization_administered',
      tenant_closed: false,
      identity_retained: true,
      retained: [...SIGN_RETAINED_CATEGORIES.map((c) => c.key), SIGN_BUSINESS_RETAINED_CATEGORY.key],
    };
  }

  private async purgeConvenience(owner: { tenant_id: string; user_id: string }): Promise<Record<string, number>> {
    const push = await this.notifications.purgeOwner(owner, PRIVACY_DELETION_REASON);
    const saved_signatures_deleted = await this.signatures.removeAllForUser(owner.tenant_id, owner.user_id);
    const contacts_deleted = await this.contacts.removeAllForUser(owner.tenant_id, owner.user_id);
    // Aramo Sign Mobile M-A12 W1-E — the Sign profile, settings, app-issue metadata and
    // template favorites (counts only).
    const own = await this.userData?.removeAllForUser(owner.tenant_id, owner.user_id);
    const userData: Record<string, number> = own === undefined
      ? {}
      : { sign_profiles_deleted: own.profiles, sign_settings_deleted: own.settings, app_issue_reports_deleted: own.app_issue_reports, template_favorites_deleted: own.template_favorites, folders_deleted: own.folders, sms_consents_deleted: own.sms_consents, sms_codes_deleted: own.sms_codes };
    return { ...push, saved_signatures_deleted, contacts_deleted, ...userData };
  }

  private async backToQueue(req: OrgPrivacyRequestV1, event: string, payload: Record<string, unknown>): Promise<OrgPrivacyRequestV1> {
    await this.org.recordEvent({ request_id: rid(req.id), id: req.id, event_type: event, actor: SYSTEM, payload });
    return this.org.transition({ request_id: rid(req.id), id: req.id, to: 'DATA_INVENTORY', actor: SYSTEM, from: ['EXECUTING'], payload: { returned_because: event } });
  }
}

function personalOutcomeText(): string {
  return 'Your Aramo Sign personal account is closed and its data deleted: sessions signed out, saved signatures, contacts, notifications, inbox items and drafts removed. Your Aramo sign-in has been retired. Your Google or Microsoft account itself is not affected. Records we must keep are listed with this request.';
}

function personalRetainOutcomeText(e: Record<string, unknown>): string {
  const tenant = e['tenant_closed'] === true ? 'Your Aramo Sign personal account is closed and its Sign data deleted' : 'Your Aramo Sign data is deleted';
  return `${tenant}: sessions signed out, saved signatures, contacts, notifications, inbox items and drafts removed. Your sign-in identity is kept because it is still used by another Aramo account, product or linked sign-in; our privacy team reviews it. Records we must keep are listed with this request.`;
}

// PRIV-ADMIN-1 OD-3 — the member's Sign access is no longer removed by this path, so the
// outcome no longer says it is; access stays with the organization.
function memberOutcomeText(): string {
  return 'Your Aramo Sign sessions were signed out and your own Sign data (saved signatures, contacts, notifications) deleted. Your access to Aramo Sign is managed by your organization. Documents your organization sent or that you received in your role stay under your organization’s authority; we referred your request to it.';
}

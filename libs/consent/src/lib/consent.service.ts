import { randomUUID } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { AramoError, hashCanonicalizedBody } from '@aramo/common';
import type { AuthContextType } from '@aramo/auth';

import { ConsentRepository, SCOPE_DEPENDENCY_CHAIN } from './consent.repository.js';
import {
  CONSENT_TEXT_CURRENT_VERSION,
  CONSENT_TEXT_RECRUITER_CAPTURE_VERSION,
  CONSENT_TEXT_RECRUITER_CREATE_DEFAULT_VERSION,
  hashPortalConsentText,
  hashRecruiterCaptureConsentText,
  hashRecruiterCreateDefaultConsentText,
  renderPortalConsentText,
  renderRecruiterCaptureConsentText,
  renderRecruiterCreateDefaultConsentText,
} from './consent-texts.js';
import { NOTICE_TEXT_CURRENT_VERSION } from './notice-texts.js';
import type { ConsentCheckRequestDto } from './dto/consent-check-request.dto.js';
import type { ConsentDecisionDto } from './dto/consent-decision.dto.js';
import type { ConsentGrantRequestDto } from './dto/consent-grant-request.dto.js';
import type { ConsentGrantResponseDto } from './dto/consent-grant-response.dto.js';
import type { ConsentRevokeRequestDto } from './dto/consent-revoke-request.dto.js';
import type { ConsentRevokeResponseDto } from './dto/consent-revoke-response.dto.js';
import type { TalentConsentStateResponseDto } from './dto/talent-consent-state-response.dto.js';
import type { ConsentHistoryResponseDto } from './dto/consent-history-response.dto.js';
import type { ConsentDecisionLogEventType } from './dto/consent-decision-log-entry.dto.js';
import type { ConsentDecisionLogResponseDto } from './dto/consent-decision-log-response.dto.js';
import type { ConsentScopeValue } from './dto/consent-grant-request.dto.js';
import { CONSENT_SCOPES, PROFILE_CONSENT_SCOPES } from './dto/consent-grant-request.dto.js';
import type { PortalConsentTextResponseDto } from './dto/portal-consent-text.dto.js';
import {
  CONSENT_CAPTURE_SCOPES,
  type ConsentCaptureMethodValue,
  type ConsentCaptureScopeValue,
} from './dto/consent-capture-request.dto.js';
import type {
  ConsentCaptureResponseDto,
  ConsentCaptureScopeResult,
} from './dto/consent-capture-response.dto.js';
import type { ConsentCaptureTextsResponseDto } from './dto/consent-capture-texts-response.dto.js';
import {
  CursorDecodeError,
  decodeCursor,
  type HistoryCursorPayload,
} from './util/history-cursor.js';

// Portal P2 P2a (Directive ruling 4) — the default consent term. Engine constant,
// NOT tenant config; NO cron. A grant records expires_at = occurred_at + this;
// the state read derives expiry. Renewal = a fresh grant (append-only).
export const CONSENT_DEFAULT_TERM_MONTHS = 12;

// CONSENT-RECRUITER-CREATE-DEFAULT-1 §3.1/§3.2 — the at-create default grant set
// (dependency order: prerequisites first, matching SCOPE_DEPENDENCY_CHAIN) and the
// contact channels it permits. SMS / portal / other are NOT granted (§3.2).
export const RECRUITER_CREATE_DEFAULT_SCOPES = [
  'profile_storage',
  'matching',
  'contacting',
] as const;
export const RECRUITER_CREATE_DEFAULT_CHANNELS = ['email', 'phone'] as const;
// Deterministic per-Talent idempotency namespace (fanned out per scope).
export const RECRUITER_CREATE_DEFAULT_IDEMPOTENCY_PREFIX = 'recruiter-create-default';

export type RecruiterCreateDefaultResult =
  | { status: 'recorded'; results: ConsentCaptureScopeResult[] }
  | { status: 'skipped'; reason: 'not_recruiter' | 'consent_ledger_not_empty' };

// Service trusts the controller boundary's class-validator pass.
// Tenant id and (when applicable) actor id come from the JWT, not the body.
@Injectable()
export class ConsentService {
  constructor(private readonly consentRepo: ConsentRepository) {}

  async grant(
    request: ConsentGrantRequestDto,
    idempotencyKey: string,
    authContext: AuthContextType,
    requestId: string,
  ): Promise<ConsentGrantResponseDto> {
    return this.consentRepo.recordConsentEvent({
      action: 'granted',
      tenant_id: authContext.tenant_id,
      talent_record_id: request.talent_record_id,
      scope: request.scope,
      captured_method: request.captured_method,
      captured_by_actor_id: this.deriveActorId(authContext),
      consent_version: request.consent_version,
      consent_text_snapshot: request.consent_text_snapshot,
      consent_document_id: request.consent_document_id,
      occurred_at: request.occurred_at,
      expires_at: request.expires_at,
      metadata: request.metadata,
      idempotencyKey,
      requestHash: hashCanonicalizedBody(request),
      requestId,
    });
  }

  // ===========================================================================
  // PO RULING "Consent Capture" — the recruiter-driven profile-consent CAPTURE
  // seam (ats-web Add-Talent post-create step + Talent-360 Contactability
  // "Record consent" action). Distinct from the single-scope /consent/grant
  // (which trusts a caller-supplied version/text): this renders + hashes the
  // versioned consent text SERVER-SIDE (no FE-owned legal text) and records ONLY
  // the affirmatively-selected scopes through the ONE authoritative writer
  // (recordConsentEvent), in dependency order, idempotently. No second writer,
  // no direct ledger write, no auto-grant, no backfill.
  // ===========================================================================

  async captureProfileConsent(input: {
    talent_record_id: string;
    captured_method: ConsentCaptureMethodValue;
    scopes: ConsentCaptureScopeValue[];
    authContext: AuthContextType;
    idempotencyKey: string;
    requestId: string;
    now?: Date;
  }): Promise<ConsentCaptureResponseDto> {
    const now = input.now ?? new Date();
    const selected = new Set<ConsentCaptureScopeValue>(input.scopes);

    // Dependency-closure: every selected scope's prerequisites must be selected
    // in the SAME request. We record only what the recruiter affirmatively
    // attested (never auto-add a prerequisite), so an incomplete set is rejected
    // — the UI presents the dependent set together so this never trips in normal
    // use; the server check is defense-in-depth.
    for (const scope of selected) {
      for (const dep of SCOPE_DEPENDENCY_CHAIN[scope]) {
        if (!selected.has(dep as ConsentCaptureScopeValue)) {
          throw new AramoError(
            'INVALID_SCOPE_COMBINATION',
            `scope '${scope}' requires '${dep}' to be attested in the same capture`,
            422,
            {
              requestId: input.requestId,
              details: { scope, missing_dependency: dep },
            },
          );
        }
      }
    }

    const version =
      input.captured_method === 'recruiter_capture'
        ? CONSENT_TEXT_RECRUITER_CAPTURE_VERSION
        : CONSENT_TEXT_CURRENT_VERSION;
    const channel =
      input.captured_method === 'recruiter_capture' ? 'recruiter_capture' : 'ats_self';
    // Read-derived term: expires_at = now + CONSENT_DEFAULT_TERM_MONTHS — the SAME
    // engine constant the portal path applies to these same profile scopes (and
    // the contacting staleness window). Scope-authoritative, not symmetry-driven.
    const expiresAt = new Date(now);
    expiresAt.setMonth(expiresAt.getMonth() + CONSENT_DEFAULT_TERM_MONTHS);
    const actorId = this.deriveActorId(input.authContext);

    // Write in the canonical dependency order (prerequisites first).
    const orderedScopes = CONSENT_CAPTURE_SCOPES.filter((s) => selected.has(s));
    const results: ConsentCaptureScopeResult[] = [];
    for (const scope of orderedScopes) {
      const rendered = this.renderCaptureText(
        input.captured_method,
        scope,
        input.authContext.tenant_id,
      );
      const event = await this.consentRepo.recordConsentEvent({
        action: 'granted',
        tenant_id: input.authContext.tenant_id,
        talent_record_id: input.talent_record_id,
        scope,
        captured_method: input.captured_method,
        captured_by_actor_id: actorId,
        consent_version: version,
        consent_text_snapshot: rendered.text,
        occurred_at: now.toISOString(),
        expires_at: expiresAt.toISOString(),
        // Per-scope derived key: the one request Idempotency-Key fans out so each
        // scope's event is independently idempotent; a resubmit under the same
        // header is a replay, not a 409.
        idempotencyKey: `${input.idempotencyKey}:${scope}`,
        requestHash: hashCanonicalizedBody({
          consent_capture: {
            talent_record_id: input.talent_record_id,
            scope,
            captured_method: input.captured_method,
            consent_version: version,
          },
        }),
        requestId: input.requestId,
        consent_evidence: {
          consent_text_hash: rendered.hash,
          consent_text_version: version,
          notice_version: NOTICE_TEXT_CURRENT_VERSION,
          channel,
        },
      });
      results.push({
        scope,
        event_id: event.event_id,
        consent_version: event.consent_version,
        consent_text_hash: rendered.hash,
        occurred_at: event.occurred_at,
        expires_at: event.expires_at,
        recorded_at: event.recorded_at,
      });
    }

    return {
      talent_record_id: input.talent_record_id,
      captured_method: input.captured_method,
      consent_version: version,
      results,
    };
  }

  // ===========================================================================
  // CONSENT-RECRUITER-CREATE-DEFAULT-1 (Amendment v1.0 LOCKED) — the at-create
  // contact-consent DEFAULT for a recruiter-created Talent. The amendment §7
  // CARVES OUT the "no auto-grant" rule above for THIS method only; the capture
  // endpoint (captureProfileConsent) is unchanged and still records only attested
  // scopes. Server-only: reached from the talent-record create paths through an
  // apps/ats-service-bound port, never from an HTTP request body.
  //
  //   §3.1 scopes profile_storage → matching → contacting (dependency order)
  //   §3.2 contacting carries metadata.permitted_channels ['email','phone']
  //   §3.3 captured_method 'recruiter_create_default'
  //   §3.4 text version recruiter-create-default-v1 (frozen, hashed)
  //   §3.5 actor = the creating recruiter (authContext.sub); audit actor_type
  //        derives to 'recruiter' in recordConsentEvent
  //   §3.6 standard 12-month term (CONSENT_DEFAULT_TERM_MONTHS)
  //   §3.7 through the ONE authoritative writer (recordConsentEvent)
  //   §4   never widens an existing denial: if the Talent already has ANY consent
  //        ledger event (any scope/method), nothing is written
  //
  // Recruiter consumers only (a non-recruiter caller is a no-op). Idempotent per
  // Talent: the key is deterministic on talent_record_id, fanned out per scope.
  // Errors PROPAGATE — the talent-record caller owns the §5 fail-soft.
  // ===========================================================================

  async recordRecruiterCreateDefault(input: {
    talent_record_id: string;
    authContext: AuthContextType;
    requestId: string;
    now?: Date;
  }): Promise<RecruiterCreateDefaultResult> {
    if (input.authContext.consumer_type !== 'recruiter') {
      return { status: 'skipped', reason: 'not_recruiter' };
    }
    const tenant_id = input.authContext.tenant_id;

    // §4 precedence guard — an existing ledger (a revocation, a prior grant, or a
    // replay of this default) is never overridden or re-granted. A brand-new
    // Talent has an empty ledger, so the default proceeds. Existing read only.
    const prior = await this.consentRepo.resolveHistory({
      tenant_id,
      talent_record_id: input.talent_record_id,
      limit: 1,
      requestId: input.requestId,
    });
    if (prior.events.length > 0) {
      return { status: 'skipped', reason: 'consent_ledger_not_empty' };
    }

    const now = input.now ?? new Date();
    const expiresAt = new Date(now);
    expiresAt.setMonth(expiresAt.getMonth() + CONSENT_DEFAULT_TERM_MONTHS);
    const actorId = input.authContext.sub;
    const version = CONSENT_TEXT_RECRUITER_CREATE_DEFAULT_VERSION;
    const textCtx = { recruiter_actor_id: actorId };
    const text = renderRecruiterCreateDefaultConsentText(version, textCtx);
    const hash = hashRecruiterCreateDefaultConsentText(version, textCtx).hash;

    const results: ConsentCaptureScopeResult[] = [];
    for (const scope of RECRUITER_CREATE_DEFAULT_SCOPES) {
      const metadata =
        scope === 'contacting'
          ? { permitted_channels: [...RECRUITER_CREATE_DEFAULT_CHANNELS] }
          : undefined;
      const event = await this.consentRepo.recordConsentEvent({
        action: 'granted',
        tenant_id,
        talent_record_id: input.talent_record_id,
        scope,
        captured_method: 'recruiter_create_default',
        captured_by_actor_id: actorId,
        consent_version: version,
        consent_text_snapshot: text,
        occurred_at: now.toISOString(),
        expires_at: expiresAt.toISOString(),
        ...(metadata !== undefined ? { metadata } : {}),
        idempotencyKey: `${RECRUITER_CREATE_DEFAULT_IDEMPOTENCY_PREFIX}:${input.talent_record_id}:${scope}`,
        // Stable across replays (server timestamps excluded) so a re-run under
        // the same deterministic key is a replay, never a 409.
        requestHash: hashCanonicalizedBody({
          recruiter_create_default: {
            talent_record_id: input.talent_record_id,
            scope,
            consent_version: version,
          },
        }),
        requestId: input.requestId,
        consent_evidence: {
          consent_text_hash: hash,
          consent_text_version: version,
          // No platform notice is presented to the Talent at a recruiter create,
          // so none is recorded (the evidence field is nullable by contract).
          notice_version: null,
          channel: 'recruiter_create_default',
        },
      });
      results.push({
        scope,
        event_id: event.event_id,
        consent_version: event.consent_version,
        consent_text_hash: hash,
        occurred_at: event.occurred_at,
        expires_at: event.expires_at,
        recorded_at: event.recorded_at,
      });
    }
    return { status: 'recorded', results };
  }

  /**
   * Render the EXACT versioned consent text the recruiter must see before
   * recording, per scope — the same render the capture write-path hashes, so the
   * displayed bytes ARE the D7 hash preimage (mirrors getPortalConsentTexts).
   */
  getCaptureTexts(
    capturedMethod: ConsentCaptureMethodValue,
    recipientTenantId: string,
  ): ConsentCaptureTextsResponseDto {
    const version =
      capturedMethod === 'recruiter_capture'
        ? CONSENT_TEXT_RECRUITER_CAPTURE_VERSION
        : CONSENT_TEXT_CURRENT_VERSION;
    return {
      version,
      captured_method: capturedMethod,
      texts: CONSENT_CAPTURE_SCOPES.map((scope) => ({
        scope,
        text: this.renderCaptureText(capturedMethod, scope, recipientTenantId).text,
      })),
    };
  }

  // Single source for both the write-path hash and the display render, so the
  // shown text and the hashed preimage are guaranteed identical.
  private renderCaptureText(
    capturedMethod: ConsentCaptureMethodValue,
    scope: ConsentCaptureScopeValue,
    recipientTenantId: string,
  ): { text: string; hash: string } {
    if (capturedMethod === 'recruiter_capture') {
      return {
        text: renderRecruiterCaptureConsentText(
          CONSENT_TEXT_RECRUITER_CAPTURE_VERSION,
          { scope },
        ),
        hash: hashRecruiterCaptureConsentText(CONSENT_TEXT_RECRUITER_CAPTURE_VERSION, {
          scope,
        }).hash,
      };
    }
    const ctx = { recipient_tenant_id: recipientTenantId, scope };
    return {
      text: renderPortalConsentText(CONSENT_TEXT_CURRENT_VERSION, ctx),
      hash: hashPortalConsentText(CONSENT_TEXT_CURRENT_VERSION, ctx).hash,
    };
  }

  async revoke(
    request: ConsentRevokeRequestDto,
    idempotencyKey: string,
    authContext: AuthContextType,
    requestId: string,
  ): Promise<ConsentRevokeResponseDto> {
    return this.consentRepo.recordConsentEvent({
      action: 'revoked',
      tenant_id: authContext.tenant_id,
      talent_record_id: request.talent_record_id,
      scope: request.scope,
      captured_method: request.captured_method,
      captured_by_actor_id: this.deriveActorId(authContext),
      consent_version: request.consent_version,
      // No expires_at, no consent_text_snapshot — grant-only fields.
      consent_document_id: request.consent_document_id,
      occurred_at: request.occurred_at,
      metadata: request.metadata,
      idempotencyKey,
      requestHash: hashCanonicalizedBody(request),
      requestId,
    });
  }

  /**
   * Runtime consent check (PR-4). Idempotency-Key is OPTIONAL per Phase 1
   * §6: when present + same body matches a prior call, the original
   * ConsentDecision is returned from the idempotency table without
   * re-running the resolver or emitting a new decision-log entry. Same
   * key + different body returns 409 IDEMPOTENCY_KEY_CONFLICT. When
   * absent, every call runs the resolver and writes a fresh decision-log
   * entry (Decision H).
   */
  async check(
    request: ConsentCheckRequestDto,
    idempotencyKey: string | undefined,
    authContext: AuthContextType,
    requestId: string,
  ): Promise<ConsentDecisionDto> {
    return this.consentRepo.resolveConsentState({
      tenant_id: authContext.tenant_id,
      talent_record_id: request.talent_record_id,
      operation: request.operation,
      channel: request.channel,
      idempotencyKey,
      requestHash: hashCanonicalizedBody(request),
      requestId,
    });
  }

  /**
   * CI-B5Z — narrow INTERNAL enforcement check for a trusted background/service
   * caller (no HTTP user identity). Invokes the SAME canonical decision logic
   * (`resolveConsentState`) as the HTTP `check()` path — it does NOT duplicate
   * consent logic, mint a user session, or mutate consent. Tenant- + talent-
   * bound, fail-closed (the caller treats any non-'allowed' as denied). Not
   * exposed as an HTTP route. Used by the CI transcript-acquisition enforcement
   * adapter to independently gate `recording` and `transcription`.
   */
  async checkOperationForService(input: {
    tenant_id: string;
    talent_record_id: string;
    // CI-B6 adds `ai_processing` (independent CI operation, directive §4.2). The
    // scope map (OPERATION_SCOPE_MAP) already maps all three to their own scopes.
    operation: 'recording' | 'transcription' | 'ai_processing';
  }): Promise<ConsentDecisionDto> {
    return this.consentRepo.resolveConsentState({
      tenant_id: input.tenant_id,
      talent_record_id: input.talent_record_id,
      operation: input.operation,
      idempotencyKey: undefined,
      requestHash: hashCanonicalizedBody(input),
      requestId: randomUUID(),
    });
  }

  /**
   * Informational state read (PR-5). Returns the current consent state
   * per scope for the requested talent within the JWT's tenant context.
   * No idempotency, no operation/channel parameters, no decision log
   * write (Decision H — informational endpoints don't log).
   */
  async getState(
    talent_record_id: string,
    authContext: AuthContextType,
    requestId: string,
  ): Promise<TalentConsentStateResponseDto> {
    return this.consentRepo.resolveAllScopes({
      tenant_id: authContext.tenant_id,
      talent_record_id,
      requestId,
    });
  }

  /**
   * Informational history read (PR-6). Returns a keyset-paginated page
   * of consent ledger events for the requested talent within the JWT's
   * tenant context. No idempotency, no decision log write (Decision H).
   *
   * The controller is responsible for:
   *   - validating talent_record_id format
   *   - clamping/validating limit per directive §5
   *   - decoding the cursor and mapping decode errors to HTTP 400
   *     VALIDATION_ERROR (cursor errors must not propagate as 500)
   *
   * The service trusts those guarantees and forwards to the resolver.
   */
  async getHistory(
    talent_record_id: string,
    scope: ConsentScopeValue | undefined,
    limit: number,
    cursor: HistoryCursorPayload | undefined,
    authContext: AuthContextType,
    requestId: string,
  ): Promise<ConsentHistoryResponseDto> {
    return this.consentRepo.resolveHistory({
      tenant_id: authContext.tenant_id,
      talent_record_id,
      scope,
      limit,
      cursor,
      requestId,
    });
  }

  /**
   * Informational decision-log read (PR-7). Returns a keyset-paginated
   * page of audit-event entries for the requested talent within the JWT's
   * tenant context. No idempotency, no decision-log write (Decision H —
   * sharpest in PR-7 because the endpoint reads the very table the
   * convention prohibits writing to).
   *
   * The controller is responsible for:
   *   - validating talent_record_id format
   *   - validating event_type against the closed set per PR-7 §7
   *   - clamping/validating limit per PR-6 §5
   *   - decoding the cursor and mapping decode errors to HTTP 400
   *     VALIDATION_ERROR (cursor errors must not propagate as 500)
   *
   * The service trusts those guarantees and forwards to the resolver.
   */
  async getDecisionLog(
    talent_record_id: string,
    event_type: ConsentDecisionLogEventType | undefined,
    limit: number,
    cursor: HistoryCursorPayload | undefined,
    authContext: AuthContextType,
    requestId: string,
  ): Promise<ConsentDecisionLogResponseDto> {
    return this.consentRepo.resolveDecisionLog({
      tenant_id: authContext.tenant_id,
      talent_record_id,
      event_type,
      limit,
      cursor,
      requestId,
    });
  }

  private deriveActorId(authContext: AuthContextType): string | null {
    return authContext.consumer_type === 'recruiter' ? authContext.sub : null;
  }

  // ===========================================================================
  // Portal P2 P2a (Directive rulings 2/4/5/6) — the PORTAL-ACTOR parallel
  // entry. These are ADD-not-rename: the tenant-actor grant/revoke above are
  // untouched (byte-identical guards). The portal record id comes from the
  // OPEN-4 chain (the controller's resolveMemberOr404), never a request body —
  // no "who" oracle. The actor is the portal principal (authContext.sub =
  // PortalUser.id, captured_method 'portal_self_service'). Every grant AND revoke
  // records the D7 consent-evidence object (channel 'portal') on the audit stream.
  // ===========================================================================

  async grantAsPortal(input: {
    talent_record_id: string; // resolved from the OPEN-4 chain
    scope: ConsentScopeValue;
    authContext: AuthContextType; // record-tenant scoped, portal principal
    idempotencyKey: string;
    requestId: string;
    consentTextVersion?: string;
    now?: Date;
  }): Promise<ConsentGrantResponseDto> {
    const now = input.now ?? new Date();
    const evidence = hashPortalConsentText(
      input.consentTextVersion ?? CONSENT_TEXT_CURRENT_VERSION,
      { recipient_tenant_id: input.authContext.tenant_id, scope: input.scope },
    );
    // Read-derived term: record expires_at = now + CONSENT_DEFAULT_TERM_MONTHS.
    const expiresAt = new Date(now);
    expiresAt.setMonth(expiresAt.getMonth() + CONSENT_DEFAULT_TERM_MONTHS);
    return this.consentRepo.recordConsentEvent({
      action: 'granted',
      tenant_id: input.authContext.tenant_id,
      talent_record_id: input.talent_record_id,
      scope: input.scope,
      captured_method: 'portal_self_service',
      captured_by_actor_id: input.authContext.sub,
      consent_version: evidence.version,
      occurred_at: now.toISOString(),
      expires_at: expiresAt.toISOString(),
      idempotencyKey: input.idempotencyKey,
      // Idempotency: stable across replays of the same (record, scope, action) —
      // server-generated timestamps are deliberately excluded so a re-submit
      // under the same key is a replay, not a 409 conflict.
      requestHash: hashCanonicalizedBody({
        portal_consent_grant: {
          talent_record_id: input.talent_record_id,
          scope: input.scope,
        },
      }),
      requestId: input.requestId,
      consent_evidence: {
        consent_text_hash: evidence.hash,
        consent_text_version: evidence.version,
        // P4a closes the P2a forward contract: the platform-notice version in
        // force at the moment of grant (the notice the person is deemed to have
        // received when they act in the portal).
        notice_version: NOTICE_TEXT_CURRENT_VERSION,
        channel: 'portal',
      },
    });
  }

  async revokeAsPortal(input: {
    talent_record_id: string;
    scope: ConsentScopeValue;
    authContext: AuthContextType;
    idempotencyKey: string;
    requestId: string;
    consentTextVersion?: string;
    now?: Date;
  }): Promise<ConsentRevokeResponseDto> {
    const now = input.now ?? new Date();
    const evidence = hashPortalConsentText(
      input.consentTextVersion ?? CONSENT_TEXT_CURRENT_VERSION,
      { recipient_tenant_id: input.authContext.tenant_id, scope: input.scope },
    );
    // Revocation is immediate + idempotent (revoking a non-active grant is a
    // no-op success — the append-only ledger records the revoke; state stays
    // inactive). No expires_at (grant-only).
    return this.consentRepo.recordConsentEvent({
      action: 'revoked',
      tenant_id: input.authContext.tenant_id,
      talent_record_id: input.talent_record_id,
      scope: input.scope,
      captured_method: 'portal_self_service',
      captured_by_actor_id: input.authContext.sub,
      consent_version: evidence.version,
      occurred_at: now.toISOString(),
      idempotencyKey: input.idempotencyKey,
      requestHash: hashCanonicalizedBody({
        portal_consent_revoke: {
          talent_record_id: input.talent_record_id,
          scope: input.scope,
        },
      }),
      requestId: input.requestId,
      consent_evidence: {
        consent_text_hash: evidence.hash,
        consent_text_version: evidence.version,
        // P4a closes the P2a forward contract (see grantAsPortal).
        notice_version: NOTICE_TEXT_CURRENT_VERSION,
        channel: 'portal',
      },
    });
  }

  /**
   * Portal P2 P2b (§PR-2) — render the EXACT versioned consent text the portal
   * user must see before granting (the D7 hash preimage). Rendering here shares
   * `renderPortalConsentText` with the grant path's hashing, so the displayed
   * bytes ARE the preimage. Returns the portal PROFILE consent scopes at the
   * current version (deterministic; the UI picks the scope the user is
   * granting). The recipient is named by tenant_id (the canonical legal clause)
   * — the friendlier tenant name is UI chrome the controller supplies
   * separately. CI-B1: iterates PROFILE_CONSENT_SCOPES (not all CONSENT_SCOPES)
   * — the conversation-operation scopes (recording/transcription/ai_processing)
   * are governed by their own versioned disclosure (operation-notice-texts.ts),
   * not this generic profile template, so this endpoint's response is unchanged
   * by the CI-B1 scope additions.
   */
  getPortalConsentTexts(recipientTenantId: string): PortalConsentTextResponseDto {
    return {
      version: CONSENT_TEXT_CURRENT_VERSION,
      texts: PROFILE_CONSENT_SCOPES.map((scope) => ({
        scope,
        text: renderPortalConsentText(CONSENT_TEXT_CURRENT_VERSION, {
          recipient_tenant_id: recipientTenantId,
          scope,
        }),
      })),
    };
  }

  /**
   * Portal P2 P2b (§PR-2) — the append-only consent history for the portal
   * management UI. Delegates to getHistory (PR-6) whose ConsentHistoryEvent is
   * already closed at 5 SELECTION-class fields (event_id, scope, action,
   * created_at, expires_at — NO actor/recruiter/trust field), so it is safe for
   * the talent-facing surface as-is. This method owns the raw query-param
   * parsing (limit/scope/cursor) so cursor internals stay inside @aramo/consent
   * and the portal controller passes strings verbatim; validation errors map to
   * 400 (never a 500). Mirrors the recruiter history route's clamps (limit
   * default 50 / max 200) deliberately — the portal read must not diverge.
   */
  async getPortalHistory(input: {
    talent_record_id: string;
    scopeRaw?: string;
    limitRaw?: string;
    cursorRaw?: string;
    authContext: AuthContextType; // record-tenant scoped by the controller
    requestId: string;
  }): Promise<ConsentHistoryResponseDto> {
    const scope = this.parsePortalScopeFilter(input.scopeRaw, input.requestId);
    const limit = this.parsePortalLimit(input.limitRaw, input.requestId);
    const cursor = this.parsePortalCursor(input.cursorRaw, input.requestId);
    return this.getHistory(
      input.talent_record_id,
      scope,
      limit,
      cursor,
      input.authContext,
      input.requestId,
    );
  }

  private parsePortalLimit(limitRaw: string | undefined, requestId: string): number {
    if (limitRaw === undefined || limitRaw === '') return 50;
    if (!/^-?\d+$/.test(limitRaw)) {
      throw new AramoError('VALIDATION_ERROR', 'limit must be a positive integer', 400, {
        requestId,
        details: { invalid_field: 'limit' },
      });
    }
    const parsed = Number.parseInt(limitRaw, 10);
    if (parsed < 1) {
      throw new AramoError('VALIDATION_ERROR', 'limit must be at least 1', 400, {
        requestId,
        details: { invalid_field: 'limit' },
      });
    }
    return parsed > 200 ? 200 : parsed;
  }

  private parsePortalScopeFilter(
    scopeRaw: string | undefined,
    requestId: string,
  ): ConsentScopeValue | undefined {
    if (scopeRaw === undefined || scopeRaw === '') return undefined;
    if (!(CONSENT_SCOPES as readonly string[]).includes(scopeRaw)) {
      throw new AramoError(
        'VALIDATION_ERROR',
        `scope must be one of ${CONSENT_SCOPES.join(', ')}`,
        400,
        { requestId, details: { invalid_field: 'scope' } },
      );
    }
    return scopeRaw as ConsentScopeValue;
  }

  private parsePortalCursor(
    cursorRaw: string | undefined,
    requestId: string,
  ): HistoryCursorPayload | undefined {
    if (cursorRaw === undefined || cursorRaw === '') return undefined;
    try {
      return decodeCursor(cursorRaw);
    } catch (err) {
      if (err instanceof CursorDecodeError) {
        throw new AramoError('VALIDATION_ERROR', err.message, 400, {
          requestId,
          details: { invalid_field: 'cursor' },
        });
      }
      throw err;
    }
  }
}

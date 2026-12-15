import { randomUUID } from 'node:crypto';

import { Inject, Injectable, Logger } from '@nestjs/common';
import { normalizeIdp } from '@aramo/identity-contracts';
import { consumerAllowedForTenantKind, requiredCapabilityForConsumer } from '@aramo/identity-contracts';
import { ORG_SIGN_IN_DIRECTORY, type OrgSignInDirectory, type OrgSignInUserV1 } from '@aramo/org-connections';
import {
  allowUnboundHost,
  evaluateHostBinding,
  readHostBindingMode,
  type PrincipalDirectory,
  type ResolveScopesInput,
  type ResolveScopesResult,
  type ResolveSessionInput,
  type ResolveSessionResult,
} from '@aramo/auth-core';

import { SIGN_IN_LINK_STORE, type SignInLinkStore } from './sign-in-link-store.adapter.js';

// M-A8 §2.4 — the Sign permission namespace (ESIGN_SCOPE keys all start with it).
const SIGN_SCOPE_PREFIX = 'sign:';

const requestIdOf = (): string => `auth-sign-in-${randomUUID()}`;

// Auth-Decoupling PR-4 (ADR-0021 §2) — the Aramo-side adapter implementing auth's
// PrincipalDirectory. It performs the FULL identity→session resolution the
// SessionOrchestrator used to do inline (R-P4-1): reconcile-by-sub, reconcile-by-
// verified-email + sub-link, membership activation, tenant selection, status
// gating, site stamping, scope resolution; the orchestrators never see users or
// tenants (the §3.4 proof).
//
// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-2 — every organization fact (the user,
// its tenants, the product entitlement, the scopes, the current authorization version, the provider policy)
// and every organization change (membership activation, the owner's first-session tenant activation, the
// linked audit event) goes through org-service's sign-in contracts (ORG_SIGN_IN_DIRECTORY, signed
// aramo-org-s2s-v2 as `auth`, fail closed). The sign-in LINK data is auth-service's own (SIGN_IN_LINK_STORE);
// org-service never reads it and is told only the facts its provider rule needs. Same order, same outcomes.
//
// §2.4 INVARIANTS reproduced EXACTLY (behaviour preservation, R-P4-3):
//  (1) activation runs AFTER reconcile/link, BEFORE tenant resolution — a just-
//      accepted membership must flip ACTIVE before getTenantsByUser, or it
//      resolves no_active_tenant (silent lockout). Load-bearing ordering.
//  (2) activation is BEST-EFFORT (try/catch, warn) — must not fail sign-in.
//  (3) linkExternalIdentity is reached ONLY on a resolve-by-sub MISS; its
//      repository is a no-op that refuses to re-point an already-linked sub
//      (account-takeover guard) — never "simplified".
//  (4) NO open JIT — a verified email with no existing identity is denied and
//      creates nothing.
//  (5) status gate applies to TENANT consumers only; `platform` is exempt
//      (sentinel tenant has no lifecycle). PROVISIONED/ACTIVE/OFFBOARDING mint.
//  (6) site_id === null → tenant-wide scopes; otherwise → site-scoped scopes.
//
// IC-2 PR-4 (Auth-Decoupling PR-4 Amendment A1): the result union is
// resolved | denied — a defensive multi-tenant read (unreachable against the
// IC-1 PR-3 database) is `denied tenant_resolution_ambiguous`, never a chooser;
// and the HOST BINDING check (F-5) runs AFTER tenant selection and BEFORE the
// status gate, comparing selectedTenant.tenant_id (F-2 — equal to User.tenant_id by the
// PR-3 composite FK) with the host context sealed at login. Under
// AUTH_HOST_TENANT_BINDING=log (default) a failure is logged and the outcome is
// unchanged; under enforce it is denied and no session is minted.
@Injectable()
export class IdentityPrincipalDirectoryAdapter implements PrincipalDirectory {
  private readonly logger = new Logger(IdentityPrincipalDirectoryAdapter.name);

  constructor(
    @Inject(ORG_SIGN_IN_DIRECTORY) private readonly org: OrgSignInDirectory,
    @Inject(SIGN_IN_LINK_STORE) private readonly links: SignInLinkStore,
  ) {}

  // IC-2 PR-6 (IC-0 §F.2 rule 3) — a consumer credential is minted or
  // re-minted ONLY when the tenant holds the consumer's product capability:
  // recruiter/ingestion → `ats`, esign → `sign`, platform → exempt (sentinel),
  // portal/unknown → unsupported on this path. Re-proven at EVERY mint and
  // refresh from the LIVE entitlement store (never from the token) — D-7(b) R-2:
  // org-service's mint read applies it first and answers scopes only when
  // entitled (an unreadable store is not_entitled: fail closed).
  //
  // A PERSONAL tenant never holds the organization (`org`) credential
  // (consumerAllowedForTenantKind), refused here before anything is read.
  private async mintContext(
    consumer: string | undefined,
    tenant_id: string,
    tenant_kind: string,
    user_id: string,
  ): Promise<
    | { ok: true; scopes: string[]; site_id: string | null; authz_version: number }
    | { ok: false; reason: 'consumer_not_entitled' | 'consumer_not_supported' }
  > {
    if (!consumerAllowedForTenantKind(consumer, tenant_kind)) return { ok: false, reason: 'consumer_not_entitled' };
    // No consumer (or the passwordless portal) holds no product capability on this path: refused before any read.
    if (requiredCapabilityForConsumer(consumer).kind === 'unsupported' || consumer === undefined) return { ok: false, reason: 'consumer_not_supported' };
    const m = await this.org.mint({ tenant_id, user_id, consumer });
    if (m === null) throw new Error('sign-in mint: no membership of the principal in the selected tenant');
    if (m.status !== 'ok') return { ok: false, reason: m.status === 'not_supported' ? 'consumer_not_supported' : 'consumer_not_entitled' };
    return { ok: true, scopes: m.scopes, site_id: m.site_id, authz_version: m.authz_version };
  }

  /** AUTH-SIGNIN-1 R1/R2 — org-service's one provider rule, told auth-service's link facts. */
  private async idpDecision(args: { user_id: string; tenant_id: string | null; idp: string | null; linking: boolean }) {
    const [recorded_idps, has_unrecorded_link] = await Promise.all([this.links.recordedIdps(args.user_id), this.links.hasUnrecordedLink(args.user_id)]);
    return this.org.idpPolicy({ ...args, recorded_idps, has_unrecorded_link, request_id: requestIdOf() });
  }

  // W2 C1 re-established proof (PO-approved 2026-11-03): a returning sign-in whose token carries a
  // verified email equal to the account email records the link's provider when the link has none
  // (pre-R2 legacy). Single resolved provider only; best-effort, never refuses a sign-in.
  private async recordReturningLinkIdp(input: ResolveSessionInput, user: OrgSignInUserV1): Promise<void> {
    try {
      const idp = normalizeIdp(input.idp ?? null);
      // Apple Go-Live R-1 — any single resolved provider (google | microsoft | apple).
      if (idp === null || idp === 'ambiguous') return;
      if (typeof user.email !== 'string' || typeof input.verified_email !== 'string') return;
      if (input.verified_email.trim().toLowerCase() !== user.email.trim().toLowerCase()) return;
      const recorded = await this.links.recordReturningLinkIdp({ user_id: user.user_id, provider: input.provider, provider_subject: input.provider_subject, idp });
      if (recorded) this.logger.log(JSON.stringify({ event: 'auth.idp_recorded', stage: 'session', idp }));
    } catch (err) {
      this.logger.warn(`returning-link provider record failed (non-blocking): ${(err as Error).message}`);
    }
  }

  async resolveSession(input: ResolveSessionInput): Promise<ResolveSessionResult> {
    // Reconcile by federated sub (auth-service's own link); on miss, reconcile-by-verified-email.
    // D-7(b) R-2: the link names a user_id; the user is org-service's (no cross-schema FK — a link whose
    // user org-service no longer has is refused, never re-linked by email).
    const linkedUserId = await this.links.userIdBySubject({ provider: input.provider, provider_subject: input.provider_subject });
    let user: OrgSignInUserV1 | null = linkedUserId === null ? null : await this.org.userById(linkedUserId);
    if (linkedUserId !== null && user === null) {
      return { kind: 'denied', reason: 'user_not_provisioned' };
    }
    // AUTH-SIGNIN-1 — set once the provider policy has run for this sign-in.
    let idpChecked = false;
    if (user === null) {
      // Reconcile by the IdP-VERIFIED email — normalized-exact (lowercase + trim)
      // — to an EXISTING identity, then LINK the federated sub. NO open JIT
      // (invariant 4): a non-matching email denies and creates nothing.
      const normalizedEmail = input.verified_email.trim().toLowerCase();
      const existing = await this.org.userByEmail(normalizedEmail);
      if (existing === null) {
        return { kind: 'denied', reason: 'user_not_provisioned' };
      }
      // AUTH-SIGNIN-1 R1/R2 — the provider policy runs BEFORE the link is
      // written: no second provider merged into this user on email equality,
      // and an enforced-pin tenant (Sign signup cohort) accepts only its pinned
      // provider; its owner's first federation sets the pin exactly once.
      // (The policy reads the user's single membership tenant itself, so the
      // load-bearing link → activate → tenants order below is unchanged.)
      const decision = await this.idpDecision({ user_id: existing.user_id, tenant_id: null, idp: input.idp ?? null, linking: true });
      if (!decision.ok) {
        this.logger.warn(JSON.stringify({ event: 'auth.idp_policy', stage: 'link', outcome: decision.reason, idp: input.idp ?? null }));
        return { kind: 'denied', reason: decision.reason };
      }
      const pinnedNow = decision.pinned_now;
      idpChecked = true;
      // Account-takeover guard (invariant 3): reached ONLY on a by-sub MISS, so
      // the (provider, sub) row is absent and only the upsert create branch runs
      // — the link is created, never moved.
      const link = await this.links.link({
        user_id: existing.user_id,
        provider: input.provider,
        provider_subject: input.provider_subject,
        email_snapshot: input.verified_email,
      });
      const linkIdp = normalizeIdp(input.idp ?? null);
      // Apple Go-Live R-1 — `apple` links are recorded like Google / Microsoft.
      if (linkIdp !== null && linkIdp !== 'ambiguous') await this.links.recordLinkIdp(link.id, linkIdp);
      // Canonical linked audit — INSIDE the adapter (§2.3): internal to resolution,
      // best-effort (a failure is logged, never fails the sign-in). D-7(b) R-2: recorded by org-service
      // (audit-events, allowlist version 2, global event).
      await this.recordLinkedAudit(existing.user_id, {
          provider: input.provider,
          provider_subject: input.provider_subject,
          reason: 'reconcile_by_verified_email',
          // AUTH-SIGNIN-1 — which federated provider, and whether this sign-in
          // established the tenant's provider pin (Sign signup cohort).
          idp: input.idp ?? null,
          ...(pinnedNow ? { idp_pinned: true } : {}),
      });
      user = existing;
    }

    // IC-2 PR-5 (N-6 wired) — the GLOBAL User.is_active flag is an eligibility
    // gate at mint: a deactivated identity never mints, whatever its
    // membership rows say. Checked before activation/selection so nothing is
    // written for it.
    if (user.is_active === false) {
      return { kind: 'denied', reason: 'user_inactive' };
    }

    // Invariant 1+2: the SINGLE membership-activation seam. AFTER reconcile/link,
    // BEFORE tenant resolution; best-effort (an activation write must not break an
    // otherwise-valid sign-in).
    try {
      await this.org.activateAccepted({ user_id: user.user_id, request_id: requestIdOf() });
    } catch (err) {
      this.logger.warn(
        `accepted-membership activation failed (non-blocking): ${(err as Error).message}`,
      );
    }

    const tenants = (await this.org.tenantsOfUser(user.user_id)).tenants;
    if (tenants.length === 0) {
      return { kind: 'denied', reason: 'no_active_tenant' };
    }
    if (tenants.length > 1) {
      // IC-1 made this unreachable at the database (UNIQUE membership per User);
      // kept as a FAIL-CLOSED guard (Amendment A1 §2 item 1). No tenant named.
      return { kind: 'denied', reason: 'tenant_resolution_ambiguous' };
    }
    const selectedTenant = tenants[0]!;

    // AUTH-SIGNIN-1 R1 — every later sign-in into an enforced-pin tenant must
    // come from its pinned provider (a returning user resolves by sub, so the
    // link-time check above did not run).
    if (!idpChecked) {
      const decision = await this.idpDecision({ user_id: user.user_id, tenant_id: selectedTenant.tenant_id, idp: input.idp ?? null, linking: false });
      if (!decision.ok) {
        this.logger.warn(JSON.stringify({ event: 'auth.idp_policy', stage: 'session', outcome: decision.reason, idp: input.idp ?? null }));
        return { kind: 'denied', reason: decision.reason };
      }
      await this.recordReturningLinkIdp(input, user);
    }

    // IC-2 PR-4 (F-5) — host binding: AFTER tenant selection, BEFORE the status
    // gate, so a mismatched host never learns another tenant's lifecycle state.
    // AUTH-SIGNIN-1 Amendment M-A1 §3.7 — a native client is not a browser: no
    // host was sealed and none is simulated, so browser host binding does not
    // apply. Its explicit native context (audience, PKCE, nonce, redirect
    // binding, code single-use) was enforced by the native exchange before this
    // call; every rule below still runs.
    const binding =
      input.client === 'native'
        ? ({ ok: true, bound: false } as const)
        : evaluateHostBinding({
            host_class: input.host_class,
            context_id: input.context_id,
            consumer: input.consumer,
            resolved_context_id: selectedTenant.tenant_id,
            allow_unbound: allowUnboundHost(),
          });
    if (!binding.ok) {
      const mode = readHostBindingMode();
      // Structured diagnostic (F-6 log mode). Deliberately carries NO tenant or
      // user identifiers — nothing here can disclose a foreign tenant.
      this.logger.warn(
        JSON.stringify({
          event: 'auth.host_binding',
          stage: 'principal_resolution',
          mode,
          outcome: binding.reason,
          consumer: input.consumer,
          host_class: input.host_class ?? null,
          legacy_pkce: input.host_class === undefined,
        }),
      );
      if (mode === 'enforce') {
        return { kind: 'denied', reason: binding.reason };
      }
    }

    // Invariant 5: tenant-status mint gate — TENANT consumers only. The platform
    // consumer's sentinel tenant has no lifecycle and is exempt. SUSPENDED/CLOSED
    // deny; PROVISIONED/ACTIVE/OFFBOARDING mint (PROVISIONED MUST mint or owner
    // first-login deadlocks).
    if (input.consumer !== 'platform') {
      if (selectedTenant.status === 'SUSPENDED') {
        return { kind: 'denied', reason: 'tenant_suspended' };
      }
      if (selectedTenant.status === 'CLOSED') {
        return { kind: 'denied', reason: 'tenant_closed' };
      }
    }

    // IC-2 PR-6 (rule 3) — product capability gate AFTER the status gate, BEFORE
    // any scope resolution: no session for a product the tenant is not entitled to.
    // Then the site-stamped scopes and HF-AUTH-1's current authorization revision to
    // stamp into the compact token (one org-service mint read, in that order).
    const minted = await this.mintContext(input.consumer, selectedTenant.tenant_id, selectedTenant.kind, user.user_id);
    if (!minted.ok) {
      return { kind: 'denied', reason: minted.reason };
    }
    const { scopes, site_id, authz_version } = minted;

    // IC-4 PR-9 / IC-0 J-9 (Platform-Console Inc-2 PR-1 Amendment Inc-2-PR-1-A1)
    // — OWNER FIRST-SESSION ACTIVATION. A Pattern-A owner (Cognito-invited at
    // provisioning) has no Invitation row, so the acceptance-time hook never
    // fires and the tenant would sit PROVISIONED forever. Here, AFTER every
    // gate has passed (host binding, status, entitlement, scopes) and ONLY for
    // a tenant consumer whose tenant is still PROVISIONED and whose membership
    // holds the activating owner role (tenant_owner only — ROLES-1 PR-2 §3.4), the tenant is
    // transitioned PROVISIONED → ACTIVE by the system actor. Best-effort and
    // idempotent (transitionTenantStatus no-ops on an already-ACTIVE tenant):
    // an activation failure NEVER fails an otherwise-valid sign-in — the mint
    // gate already allows PROVISIONED. Nothing here widens scopes or changes
    // the minted session.
    if (input.consumer !== 'platform' && selectedTenant.status === 'PROVISIONED') {
      await this.activateOnOwnerFirstSession({ user_id: user.user_id, tenant_id: selectedTenant.tenant_id });
    }

    return {
      kind: 'resolved',
      principal_id: user.user_id,
      context_id: selectedTenant.tenant_id,
      scopes,
      authz_version,
      ...(site_id !== null ? { claims: { site_id } } : {}),
    };
  }

  // D-7(b) R-2 — org-service checks the owner role itself (tenants/status/transition, caller policy v1: auth may
  // only take a PROVISIONED tenant ACTIVE on owner_first_session, system actor); a member without the
  // activating owner role is refused there and nothing changes, exactly as before.
  private async activateOnOwnerFirstSession(args: { user_id: string; tenant_id: string }): Promise<void> {
    try {
      await this.org.transitionTenantStatus({ tenant_id: args.tenant_id, user_id: args.user_id, to: 'ACTIVE', source: 'owner_first_session', request_id: requestIdOf() });
    } catch (err) {
      this.logger.warn(
        `owner first-session activation failed or not allowed (non-blocking; tenant stays PROVISIONED, mint-gate allows it): ${(err as Error).message}`,
      );
    }
  }

  private async recordLinkedAudit(user_id: string, payload: Record<string, unknown>): Promise<void> {
    try {
      await this.org.recordAudit({ tenant_id: null, actor_type: 'user', actor_id: user_id, event_type: 'identity.external_identity.linked', subject_id: user_id, event_payload: payload });
    } catch (err) {
      this.logger.warn(`linked audit failed (non-blocking): ${(err as Error).message}`);
    }
  }

  async resolveScopes(input: ResolveScopesInput): Promise<ResolveScopesResult> {
    // IC-2 PR-5 (Auth-Decoupling PR-4 Amendment A2) — ELIGIBILITY is re-proven
    // at every refresh, at the authoritative identity boundary, BEFORE anything
    // is re-minted:
    //  (1) the User exists and is globally active (N-6 wired);
    //  (2) the principal holds an ACTIVE membership in an ACTIVE tenant and that
    //      tenant IS the stored context — one User, one tenant (IC-1): the
    //      stored token can never re-mint a tenant the principal does not own;
    //  (3) the tenant status gate (SUSPENDED/CLOSED deny; `platform` exempt),
    //      the same gate resolveSession applies.
    const user = await this.org.userById(input.principal_id);
    if (user === null || user.is_active === false) {
      return { kind: 'denied', reason: 'user_inactive' };
    }
    const tenants = (await this.org.tenantsOfUser(input.principal_id)).tenants;
    const stored = tenants.find((t) => t.tenant_id === input.context_id);
    if (stored === undefined) {
      return { kind: 'denied', reason: 'membership_inactive' };
    }
    if (input.consumer !== 'platform') {
      if (stored.status === 'SUSPENDED') {
        return { kind: 'denied', reason: 'tenant_suspended' };
      }
      if (stored.status === 'CLOSED') {
        return { kind: 'denied', reason: 'tenant_closed' };
      }
    }

    // IC-2 PR-6 (rule 3) — the consumer's product capability is re-proven at
    // every refresh; a refresh cannot resurrect a revoked product capability.
    // Then the scopes and the current authorization revision (one org-service mint read).
    const minted = await this.mintContext(input.consumer, input.context_id, stored.kind, input.principal_id);
    if (!minted.ok) {
      return { kind: 'denied', reason: minted.reason };
    }
    const { scopes, site_id, authz_version } = minted;
    // Aramo-Sign-Mobile-Amendment-M-A8 §2.4 — defence in depth: a `sign` session
    // (browser `sign` and native `sign_native` refresh both re-mint as consumer
    // `sign`) is re-minted only while the principal still holds Sign authority in
    // this tenant — a Sign product role (sign_admin / sign_sender / sign_viewer) or
    // an organization role carrying the Sign permissions (tenant_owner /
    // tenant_admin, ADR-0035 R1), i.e. at least one `sign:` scope, read live. After
    // an administrator removed Sign access the refresh is refused; both refresh
    // paths revoke the presented token on `denied`.
    if (input.consumer === 'sign' && !scopes.some((s) => s.startsWith(SIGN_SCOPE_PREFIX))) {
      return { kind: 'denied', reason: 'sign_access_removed' };
    }
    return {
      kind: 'resolved',
      scopes,
      authz_version,
      ...(site_id !== null ? { claims: { site_id } } : {}),
    };
  }
}

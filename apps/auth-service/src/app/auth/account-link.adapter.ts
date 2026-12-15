import { randomUUID } from 'node:crypto';

import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  LINK_OTP_MAX_ATTEMPTS,
  LINK_OTP_MAX_SENDS_PER_DAY,
  LINK_OTP_TTL_MS,
  PENDING_LINK_RETENTION_MS,
  SignInLinkRepository,
  checkLinkOtp,
  generateLinkOtp,
  hashLinkOtp,
  mayResendLinkOtp,
  type AttachPolicy,
  type ConsumedPendingIdentity,
} from '@aramo/auth-storage';
import { normalizeIdp, type FederatedIdp } from '@aramo/identity-contracts';
import { ORG_SIGN_IN_DIRECTORY, orgSignInEmailProblem, type OrgSignInDirectory } from '@aramo/org-connections';
import type {
  AccountLinkAttachResult,
  AccountLinkDirectory,
  AccountLinkIdentity,
  AccountLinkMethod,
  AccountLinkProof,
  AccountLinkRemoveResult,
  AccountLinkVerifyResult,
} from '@aramo/auth-core';

// Apple Go-Live Amendment A1 (LOCKED) — Proven Account Linking, auth-service's AccountLinkDirectory.
//
// L-1: email equality alone never adds a provider to a user. A second (or third) provider identity is
// attached only after the user proves the account in the same flow: (a) existing_provider, (b) email_code,
// (c) signed_in. L-2: a denied sign-in with a valid token and a known provider writes a PendingIdentityLink
// (only the hash of a random handle, 10-minute expiry, single use). L-5: ONE attach policy serves the three
// paths; it refuses user_inactive / identity_already_linked / idp_already_linked / idp_not_permitted_for_tenant
// and, on success, writes ExternalIdentity + ExternalIdentityIdp and the audit event
// identity.external_identity.linked (reason user_proven_link, proof). L-8: expired rows are deleted on writes.
//
// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-2 / R-5 (S4b part 2) — this replaces
// @aramo/identity's IdentityLinkService (which read User, Tenant and TenantIdentityProviderPolicy in the SAME
// transaction as the link writes). Split by owner, behaviour kept:
//   - the link data (auth_storage) is written here, through @aramo/auth-storage's SignInLinkRepository;
//   - the organization facts (user active and not deactivated, the account email, whether the tenant permits
//     the provider) come from org-service: POST /internal/org/sign-in/link-attach-policy (caller auth);
//     the conflict case's matched user and the email-code target from GET sign-in/users/by-email; the account
//     email of a removal from GET sign-in/users/by-id;
//   - the audit events go to org-service's ledger (POST /internal/org/audit-events, caller auth, allowlist v2).
// Typed divergence S4B2-DV-1 (atomicity): the organization facts are read just BEFORE auth-service's link
// transaction instead of inside it. Everything auth-service owns is still re-checked inside its transaction
// under the per-user advisory lock (identity taken, provider already held) and the refusal order is unchanged.
// A user deactivated, or a tenant pin set, in the milliseconds between the two is not seen by that attach;
// the next sign-in of a deactivated user is refused anyway (user_inactive at session resolution).

function resolvedIdp(raw: string | null): FederatedIdp | null {
  const idp = normalizeIdp(raw);
  return idp === null || idp === 'ambiguous' ? null : idp;
}

const requestIdOf = (): string => `auth-account-link-${randomUUID()}`;

@Injectable()
export class AccountLinkAdapter implements AccountLinkDirectory {
  private readonly logger = new Logger(AccountLinkAdapter.name);

  constructor(
    private readonly links: SignInLinkRepository,
    @Inject(ORG_SIGN_IN_DIRECTORY) private readonly org: OrgSignInDirectory,
  ) {}

  async createPendingLink(input: AccountLinkIdentity & { reason: string }): Promise<{ handle: string; idp: string } | null> {
    const idp = resolvedIdp(input.idp);
    if (idp === null) return null;
    if (input.reason !== 'user_not_provisioned' && input.reason !== 'idp_identity_conflict') return null;
    let matched_user_id: string | null = null;
    if (input.reason === 'idp_identity_conflict') {
      const matched = await this.org.userByEmail(input.verified_email.trim().toLowerCase());
      if (matched === null) return null;
      matched_user_id = matched.user_id;
    }
    const { handle } = await this.links.createPendingLink({
      provider: input.provider,
      provider_subject: input.provider_subject,
      idp,
      email_snapshot: input.verified_email,
      reason: input.reason,
      matched_user_id,
    });
    return { handle, idp };
  }

  async attachPendingLink(input: { handle: string; principal_id: string }): Promise<AccountLinkAttachResult> {
    const row = await this.links.consumePending(input.handle, new Date());
    const pending = row === null ? null : this.pendingOf(row);
    if (pending === null) return { ok: false, reason: 'link_expired' };
    return this.attach({ ...pending, user_id: input.principal_id, proof: 'existing_provider' });
  }

  async attachIdentity(input: AccountLinkIdentity & { principal_id: string; proof: AccountLinkProof }): Promise<AccountLinkAttachResult> {
    const idp = resolvedIdp(input.idp);
    if (idp === null) return { ok: false, reason: 'idp_not_permitted_for_tenant' };
    return this.attach({
      provider: input.provider,
      provider_subject: input.provider_subject,
      idp,
      email_snapshot: input.verified_email,
      user_id: input.principal_id,
      proof: input.proof,
    });
  }

  /**
   * Proof (b), start. The code to send and where, or null when nothing is sent (unknown / used / expired handle,
   * no active account for the email, a resend inside 60 s, or a daily budget spent). The caller answers the same
   * 202 either way. In the conflict case the code goes to the matched account and `email` is ignored.
   */
  async startEmailProof(input: { handle: string; email: string | null }): Promise<{ to: string; code: string; idp: string } | null> {
    const now = new Date();
    const row = await this.links.findPendingByHandle(input.handle);
    if (row === null || row.consumed_at !== null || row.expires_at.getTime() <= now.getTime()) return null;
    const idp = resolvedIdp(row.idp);
    if (idp === null) return null;
    let target_id: string | null = row.matched_user_id;
    if (target_id === null) {
      if (typeof input.email !== 'string' || input.email.trim().length === 0) return null;
      // An address org-service's sign-in read refuses (not an email) cannot belong to any account.
      if (orgSignInEmailProblem(input.email.trim().toLowerCase())) return null;
      const byEmail = await this.org.userByEmail(input.email.trim().toLowerCase());
      target_id = byEmail?.user_id ?? null;
    }
    if (target_id === null) return null;
    const facts = await this.org.linkAttachPolicy({ user_id: target_id, idp, request_id: requestIdOf() });
    if (!facts.active || facts.account_email === null) return null;
    if (!mayResendLinkOtp({ last_sent_at: row.code_last_sent_at, sends: row.code_send_count, now })) return null;
    const perAccount = await this.links.codeSendsToAccountSince(target_id, new Date(now.getTime() - PENDING_LINK_RETENTION_MS));
    if (perAccount >= LINK_OTP_MAX_SENDS_PER_DAY) return null;
    const code = generateLinkOtp();
    const code_expires_at = new Date(Math.min(now.getTime() + LINK_OTP_TTL_MS, row.expires_at.getTime()));
    const written = await this.links.recordPendingCode({ id: row.id, read_send_count: row.code_send_count, code_hash: hashLinkOtp(row.id, code), code_expires_at, target_user_id: target_id, now });
    if (!written) return null;
    return { to: facts.account_email, code, idp };
  }

  /** Proof (b), verify. On success the pending identity is attached (proof email_code). */
  async verifyEmailProof(input: { handle: string; code: unknown }): Promise<AccountLinkVerifyResult> {
    const now = new Date();
    const row = await this.links.findPendingByHandle(input.handle);
    if (row === null || row.consumed_at !== null || row.expires_at.getTime() <= now.getTime()) return { ok: false, reason: 'link_expired' };
    const check = checkLinkOtp({ hash: row.code_hash, expires_at: row.code_expires_at, attempts: row.code_attempts }, row.id, input.code, now);
    if (check === 'exhausted') return { ok: false, reason: 'code_attempts_exceeded' };
    if (check === 'expired') return { ok: false, reason: 'code_expired' };
    if (check === 'mismatch' || check === 'none') {
      const attempts = await this.links.incrementPendingAttempts(row.id);
      const attempts_remaining = Math.max(0, LINK_OTP_MAX_ATTEMPTS - attempts);
      return attempts_remaining === 0 ? { ok: false, reason: 'code_attempts_exceeded' } : { ok: false, reason: 'code_invalid', attempts_remaining };
    }
    const target = row.code_target_user_id;
    const consumed = await this.links.consumePending(input.handle, now);
    const pending = consumed === null ? null : this.pendingOf(consumed);
    if (pending === null || target === null) return { ok: false, reason: 'link_expired' };
    return this.attach({ ...pending, user_id: target, proof: 'email_code' });
  }

  /** L-4 — the user's sign-in methods (links with a recorded provider), oldest first. */
  async listSignInMethods(principal_id: string): Promise<AccountLinkMethod[]> {
    const rows = await this.links.listSignInMethods(principal_id);
    const out: AccountLinkMethod[] = [];
    for (const r of rows) {
      const idp = resolvedIdp(r.idp);
      if (idp === null) continue;
      out.push({ idp, email_snapshot: r.email_snapshot, linked_at: r.linked_at.toISOString() });
    }
    return out;
  }

  /**
   * L-4 / L-5 — remove a sign-in method. The last remaining method (counting a legacy link without a recorded
   * provider) is never removed. Writes identity.external_identity.unlinked; the security email is the caller's.
   */
  async removeSignInMethod(input: { principal_id: string; idp: string }): Promise<AccountLinkRemoveResult> {
    const idp = resolvedIdp(input.idp);
    if (idp === null) return { ok: false, reason: 'sign_in_method_not_found' };
    const user = await this.org.userById(input.principal_id);
    if (user === null) return { ok: false, reason: 'sign_in_method_not_found' };
    const r = await this.links.removeSignInMethod(user.user_id, idp);
    if (!r.ok) return r;
    for (const l of r.removed) {
      await this.audit('identity.external_identity.unlinked', user.user_id, { provider: l.provider, provider_subject: l.provider_subject, idp, reason: 'user_removed_sign_in_method' });
    }
    return { ok: true, idp, account_email: user.email };
  }

  // ── the one attach policy (L-5) ──

  private async attach(input: { provider: string; provider_subject: string; idp: FederatedIdp; email_snapshot: string | null; user_id: string; proof: AccountLinkProof }): Promise<AccountLinkAttachResult> {
    const facts = await this.org.linkAttachPolicy({ user_id: input.user_id, idp: input.idp, request_id: requestIdOf() });
    const policy: AttachPolicy = !facts.active ? 'user_inactive' : facts.idp_permitted ? 'allowed' : 'idp_not_permitted_for_tenant';
    const outcome = await this.links.attach({ user_id: input.user_id, provider: input.provider, provider_subject: input.provider_subject, idp: input.idp, email_snapshot: input.email_snapshot, policy });
    if (!outcome.ok) {
      this.logger.warn(JSON.stringify({ event: 'identity.link_attach', outcome: outcome.reason, idp: input.idp, proof: input.proof }));
      return { ok: false, reason: outcome.reason };
    }
    await this.audit('identity.external_identity.linked', input.user_id, {
      provider: input.provider,
      provider_subject: input.provider_subject,
      reason: 'user_proven_link',
      proof: input.proof,
      idp: input.idp,
    });
    // An active user always has an email on record (facts.active implies the user was found).
    return { ok: true, idp: input.idp, account_email: facts.account_email ?? '' };
  }

  private pendingOf(row: ConsumedPendingIdentity): { provider: string; provider_subject: string; idp: FederatedIdp; email_snapshot: string | null } | null {
    const idp = resolvedIdp(row.idp);
    return idp === null ? null : { provider: row.provider, provider_subject: row.provider_subject, idp, email_snapshot: row.email_snapshot };
  }

  /** Best effort, never throws (as IdentityAuditService.writeGlobalEvent before): a global event (no tenant). */
  private async audit(event_type: string, user_id: string, payload: Record<string, unknown>): Promise<void> {
    try {
      await this.org.recordAudit({ tenant_id: null, actor_type: 'user', actor_id: user_id, event_type, subject_id: user_id, event_payload: payload });
    } catch (err) {
      this.logger.warn(`${event_type} audit failed (non-blocking): ${(err as Error).message}`);
    }
  }
}

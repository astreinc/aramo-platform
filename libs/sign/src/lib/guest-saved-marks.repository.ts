import { Inject, Injectable } from '@nestjs/common';

import type { SessionContext } from './esign.service.js';
import { PrismaService } from './prisma/prisma.service.js';
import { recipientKindOf } from './domain/recipients.js';
import { SIGN_ORG_FACTS_PORT, type SignOrgFactsPort } from './ports/sign-org-facts.port.js';
import { SIGN_VERIFIED_EMAIL_PORT, type SignVerifiedEmailPort } from './ports/sign-verified-email.port.js';

// Aramo-Sign-Mobile-Amendment-M-A15-Guest-Saved-Signature-v1_0 §3 — whose saved
// signature a signing session may use. The guest page stays session-free: the server
// decides from the signing session alone.
//
//   §3.1 SELF sessions          → the session's authenticated_user_id (no email match).
//        INBOX sessions         → (typed divergence D-1 from §3.1) the session row never
//                                 records its user (CHECK SigningSession_authenticated_user_check:
//                                 authenticated_user_id only for SELF). An inbox session is
//                                 issued only to a signed-in user whose verified email equals
//                                 the recipient's (inbox binding principle), so that user is
//                                 resolved by the §3.2 verified-email match and treated as
//                                 signed in (may save; the opt-out does not apply).
//   §3.2 LINK / legacy (NULL)   → the ONE active Aramo user whose email (lower(btrim))
//                                 equals the signer's AND is verified by (a) a federated
//                                 link whose email_snapshot equals it, or (b) a Personal
//                                 signup with email_verified_at whose owner is that user.
//                                 Read only; a deliberate, narrow exception to the inbox
//                                 binding principle ("never an email match alone").
//   §3.3 never                  → HOSTED sessions; recipients other than SIGNER / WITNESS.
//
// The marks are read under the user's OWN tenant (User.tenant_id; IC-1 one tenant per user).
//
// D-7(b) R-6 / S5 — no identity SQL here. §3.1: the SELF session's user is read through SignOrgFactsPort
// (org-service users/by-id, under the session's tenant: a SELF session is minted only for the sender's
// bound recipient in the sender's own tenant, and IC-1 — UserTenantMembership(user_id, tenant_id) →
// User(id, tenant_id), one membership per user — makes that tenant the user's own). §3.2: the verified-email
// match is SignVerifiedEmailPort (interim in-process binding; merge dependency on the auth-service link
// read and the D-5 signup move).

export type SavedMarksBinding =
  | { kind: 'signed_in'; user_id: string; tenant_id: string }
  | { kind: 'email_match'; user_id: string; tenant_id: string };

const OFFERED_KINDS = new Set(['SIGNER', 'WITNESS']);

@Injectable()
export class GuestSavedMarksRepository {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(SIGN_ORG_FACTS_PORT) private readonly org: SignOrgFactsPort,
    @Inject(SIGN_VERIFIED_EMAIL_PORT) private readonly verified: SignVerifiedEmailPort,
  ) {}

  /**
   * M-A16 §3 — "Save to my Aramo inbox" applies to an emailed-link session only (LINK,
   * or NULL for a legacy session); INBOX / SELF / HOSTED sessions are never claimable.
   */
  async inboxSaveAvailable(ctx: SessionContext): Promise<boolean> {
    const session = await this.prisma.signingSession.findFirst({
      where: { id: ctx.session_id, tenant_id: ctx.tenant_id, envelope_id: ctx.envelope_id, signer_id: ctx.signer_id },
      select: { origin: true },
    });
    return session !== null && (session.origin === null || session.origin === 'LINK');
  }

  /**
   * Field-test batch 1 SIG-11 D-5 — the recipient email the sender typed for this signer (the
   * Email field's pre-fill on a signed-in session), or null.
   */
  async recipientEmail(ctx: SessionContext): Promise<string | null> {
    const signer = await this.prisma.signer.findFirst({
      where: { id: ctx.signer_id, tenant_id: ctx.tenant_id, envelope_id: ctx.envelope_id },
      select: { email: true },
    });
    return signer?.email ?? null;
  }

  /** §3 — the user whose saved marks this signing session may use, or null. */
  async bindingFor(ctx: SessionContext): Promise<SavedMarksBinding | null> {
    const session = await this.prisma.signingSession.findFirst({
      where: { id: ctx.session_id, tenant_id: ctx.tenant_id, envelope_id: ctx.envelope_id, signer_id: ctx.signer_id },
      select: { origin: true, authenticated_user_id: true },
    });
    if (session === null) return null;
    const signer = await this.prisma.signer.findFirst({
      where: { id: ctx.signer_id, tenant_id: ctx.tenant_id, envelope_id: ctx.envelope_id },
      select: { email: true, recipient_kind: true },
    });
    if (signer === null || !OFFERED_KINDS.has(recipientKindOf(signer))) return null;
    // §3.3 — never on an in-person (hosted) session: the host holds the device.
    if (session.origin === 'HOSTED') return null;
    if (session.origin === 'SELF') {
      if (session.authenticated_user_id === null) return null;
      const active = await this.org.activeUserEmail({ tenant_id: ctx.tenant_id, user_id: session.authenticated_user_id });
      return active === null ? null : { kind: 'signed_in', user_id: session.authenticated_user_id, tenant_id: ctx.tenant_id };
    }
    // §3.2 — an emailed link (LINK) or a legacy session (NULL); D-1 — an INBOX session.
    if (session.origin !== null && session.origin !== 'LINK' && session.origin !== 'INBOX') return null;
    if (signer.email === null) return null;
    const match = await this.verified.verifiedUserByEmail(signer.email);
    if (match === null) return null;
    return session.origin === 'INBOX' ? { kind: 'signed_in', ...match } : { kind: 'email_match', ...match };
  }
}

import { Inject, Injectable } from '@nestjs/common';
import { isPurgeExecuted, type ReuseSourceField, type ReuseTargetField } from '@aramo/sign-client';

import type { SessionContext } from './esign.service.js';
import { PrismaService } from './prisma/prisma.service.js';
import { SIGN_ORG_FACTS_PORT, type SignOrgFactsPort } from './ports/sign-org-facts.port.js';
import { SIGN_VERIFIED_EMAIL_PORT, type SignVerifiedEmailPort } from './ports/sign-verified-email.port.js';

// SIGN-REUSE-VALUES-1 (LOCKED 683e3565) §3 — where a signed-in signer's earlier values come from.
//
//   The source is ONE envelope: the most recent COMPLETED envelope (completed_at, then id) made
//   from the same template (template_ref equal; any version) in the SAME tenant as the current
//   envelope, not purged (isPurgeExecuted, the one purge rule), other than the current envelope,
//   on which this account was a recipient who SIGNED (SIGNER or WITNESS) — bound to the account
//   (Assign to me: bound_user_id; an unrevoked inbox binding; a SELF session authenticated as the
//   account) or the recipient email equal to the account's VERIFIED email (the M-A15 §3.2 rule).
//   Read only. The caller (sign-service) decides who may ask (signed-in sessions only, L-2) and
//   applies the one matching rule (@aramo/sign-client reusableValues) to what this returns.
//
// D-7(b) R-6 / S5 — no identity SQL here: the account's email is org-service users/by-id under the account's
// OWN tenant (the saved-marks binding's tenant_id, IC-1), through SignOrgFactsPort; its verification is
// SignVerifiedEmailPort (interim binding; merge dependency recorded in the S5 report).

/** The recipient kinds whose own fields may be the source (never a copy or in-person row). */
export const REUSE_SOURCE_RECIPIENT_KINDS: readonly string[] = ['SIGNER', 'WITNESS'];

export interface ReuseSourceRead {
  readonly source_envelope_id: string;
  readonly source_completed_at: Date;
  /** The current envelope's first document title (the form's name as the signer sees it). */
  readonly template_name: string | null;
  /** The source signer's own fields (values only where filled). */
  readonly source_fields: ReuseSourceField[];
  /** The caller's own fields on the current envelope (with their current values). */
  readonly target_fields: ReuseTargetField[];
}

/** "This account was the signer" on a source envelope (the Signer row filter). */
export function reuseSignerMatch(user_id: string, verifiedEmail: string | null) {
  return {
    status: 'SIGNED',
    recipient_kind: { in: [...REUSE_SOURCE_RECIPIENT_KINDS] },
    OR: [
      { bound_user_id: user_id },
      { recipient_bindings: { some: { user_id, revoked_at: null } } },
      { sessions: { some: { origin: 'SELF', authenticated_user_id: user_id } } },
      ...(verifiedEmail !== null ? [{ email: { equals: verifiedEmail, mode: 'insensitive' as const } }] : []),
    ],
  };
}

/** The source envelope filter: same tenant, same template, completed, not purged, not this one. */
export function reuseSourceWhere(ctx: Pick<SessionContext, 'tenant_id' | 'envelope_id'>, template_ref: string, user_id: string, verifiedEmail: string | null) {
  return {
    tenant_id: ctx.tenant_id,
    template_ref,
    status: 'COMPLETED',
    id: { not: ctx.envelope_id },
    completed_at: { not: null },
    OR: [{ purge_state: null }, { purge_state: { not: 'EXECUTED' } }],
    signers: { some: reuseSignerMatch(user_id, verifiedEmail) },
  };
}

const conditionOrNull = (c: unknown): unknown => (c === undefined ? null : c);

@Injectable()
export class SignerReuseValuesRepository {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(SIGN_ORG_FACTS_PORT) private readonly org: SignOrgFactsPort,
    @Inject(SIGN_VERIFIED_EMAIL_PORT) private readonly verified: SignVerifiedEmailPort,
  ) {}

  /**
   * The account's verified email (lower-cased), or null when it is not verified or the user is inactive.
   * `user_tenant_id` is the account's own tenant (IC-1; the saved-marks binding carries it).
   */
  async verifiedEmailOf(user_id: string, user_tenant_id: string): Promise<string | null> {
    const email = await this.org.activeUserEmail({ tenant_id: user_tenant_id, user_id });
    if (email === null || email.trim().length === 0) return null;
    const match = await this.verified.verifiedUserByEmail(email);
    return match !== null && match.user_id === user_id ? email.trim().toLowerCase() : null;
  }

  /** §3 — the source and target fields for this session and account, or null (nothing to offer). */
  async sourceFor(ctx: SessionContext, user_id: string, user_tenant_id: string): Promise<ReuseSourceRead | null> {
    const current = await this.prisma.signatureEnvelope.findFirst({
      where: { id: ctx.envelope_id, tenant_id: ctx.tenant_id },
      select: { template_ref: true, documents: { select: { title: true }, orderBy: { ordinal: 'asc' }, take: 1 } },
    });
    if (current === null || current.template_ref === null) return null;
    const verifiedEmail = await this.verifiedEmailOf(user_id, user_tenant_id);
    const match = reuseSignerMatch(user_id, verifiedEmail);
    const source = await this.prisma.signatureEnvelope.findFirst({
      where: reuseSourceWhere(ctx, current.template_ref, user_id, verifiedEmail),
      orderBy: [{ completed_at: 'desc' }, { id: 'desc' }],
      select: { id: true, completed_at: true, purge_state: true, signers: { where: match, select: { id: true } } },
    });
    if (source === null || source.completed_at === null || isPurgeExecuted(source.purge_state) || source.signers.length === 0) return null;
    const sourceRows = await this.prisma.signatureField.findMany({
      where: { tenant_id: ctx.tenant_id, signer_id: { in: source.signers.map((s) => s.id) }, envelope_document: { envelope_id: source.id } },
      select: { field_key: true, field_type: true, value: true, filled_at: true, sender_filled: true, read_only: true },
    });
    const targetRows = await this.prisma.signatureField.findMany({
      where: { tenant_id: ctx.tenant_id, signer_id: ctx.signer_id, envelope_document: { envelope_id: ctx.envelope_id } },
      orderBy: [{ page_number: 'asc' }, { y: 'asc' }, { x: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        field_key: true,
        field_type: true,
        name_mode: true,
        sender_filled: true,
        read_only: true,
        validation: true,
        options: true,
        condition: true,
        value: true,
        filled_at: true,
      },
    });
    return {
      source_envelope_id: source.id,
      source_completed_at: source.completed_at,
      template_name: current.documents[0]?.title ?? null,
      source_fields: sourceRows.map((f) => ({
        field_key: f.field_key,
        field_type: f.field_type,
        value: f.filled_at === null ? null : f.value,
        sender_filled: f.sender_filled,
        read_only: f.read_only,
      })),
      target_fields: targetRows.map((f) => ({
        field_id: f.id,
        field_key: f.field_key,
        field_type: f.field_type,
        name_mode: f.name_mode,
        sender_filled: f.sender_filled,
        read_only: f.read_only,
        validation: f.validation,
        options: (f.options ?? null) as Readonly<Record<string, unknown>> | null,
        condition: conditionOrNull(f.condition),
        value: f.filled_at === null ? null : f.value,
      })),
    };
  }
}

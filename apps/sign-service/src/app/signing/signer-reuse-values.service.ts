import { Injectable, Logger } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import { reusableValues, type ReuseOffer } from '@aramo/sign-client';
import {
  EsignService,
  GuestSavedMarksRepository,
  SignerReuseValuesRepository,
  signerValuesReusedPayload,
  type SessionContext,
} from '@aramo/sign';

// SIGN-REUSE-VALUES-1 (LOCKED 683e3565) — the server decides the offer to fill in from the
// signer's last copy; sign-web and the app only render it.
//
//   - Who (L-2): only a signed-in session (SELF or INBOX: the M-A15 binding `signed_in`, the
//     SIG-11 rule of SignerProfilePrefillService). An emailed link, a hosted session or a guest
//     gets `reuse_offer: null`. Every plan, Free included (P-3).
//   - Where from (§3): ONE source envelope (SignerReuseValuesRepository.sourceFor): this
//     account's latest completed envelope from the same template, same tenant, not purged.
//   - Which fields (L-1): the one shared rule (@aramo/sign-client reusableValues), over the
//     source signer's own fields and the caller's own fields only. Raw values are returned for
//     the caller's own target fields, nothing else.
//   - "Use" (P-1, L-3): POST /v1/sign/signing/reuse-values re-computes the offer under the
//     session, records SIGNER_VALUES_REUSED (keys only) and returns the values; the client then
//     fills each one through the normal per-field fill. Nothing is stored before that.
//   - The view never fails on a lookup error: it reads as nothing offered.

export function reuseOfferUnavailable(requestId: string): AramoError {
  return new AramoError('NOT_FOUND', 'Your last copy can’t be used here', 404, {
    requestId,
    details: { reason: 'reuse_offer_unavailable' },
  });
}

@Injectable()
export class SignerReuseValuesService {
  private readonly logger = new Logger('SignerReuseValuesService');

  constructor(
    private readonly bindings: GuestSavedMarksRepository,
    private readonly sources: SignerReuseValuesRepository,
    private readonly esign: EsignService,
  ) {}

  /** The offer for this session, or null. Throws only on a lookup error (callers decide). */
  async computeOffer(ctx: SessionContext): Promise<ReuseOffer | null> {
    const b = await this.bindings.bindingFor(ctx);
    if (b === null || b.kind !== 'signed_in') return null;
    const read = await this.sources.sourceFor(ctx, b.user_id, b.tenant_id);
    if (read === null) return null;
    const values = reusableValues(read.source_fields, read.target_fields);
    if (values.length === 0) return null;
    return {
      source_envelope_id: read.source_envelope_id,
      source_completed_at: read.source_completed_at.toISOString(),
      template_name: read.template_name,
      values,
    };
  }

  /** The view's `reuse_offer`. Call only after the signer-view gates passed. */
  async offerFor(ctx: SessionContext): Promise<ReuseOffer | null> {
    try {
      return await this.computeOffer(ctx);
    } catch (e) {
      this.logger.warn(`reuse offer lookup failed: ${(e as Error).name}`);
      return null;
    }
  }

  /**
   * "Use": the offer must still stand for this session and name the same source envelope
   * (404 reuse_offer_unavailable otherwise); records the choice and returns the values to fill.
   */
  async use(ctx: SessionContext, source_envelope_id: string, requestId: string, meta: { ip_address?: string; user_agent?: string } = {}): Promise<ReuseOffer> {
    const offer = await this.computeOffer(ctx);
    if (offer === null || offer.source_envelope_id !== source_envelope_id) throw reuseOfferUnavailable(requestId);
    await this.esign.recordSignerValuesReused(ctx, signerValuesReusedPayload({ source_envelope_id: offer.source_envelope_id, source_completed_at: offer.source_completed_at, values: offer.values }), meta);
    return offer;
  }
}

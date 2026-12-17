import { Inject, Injectable, Optional } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import { FEATURE_AVAILABILITY, isFeatureAvailable, type FeatureAvailability } from '@aramo/commerce-contracts';

// DOC-TEMPLATE-LIB-1 T-5 (Implementation Directive v1.0 LOCKED §7.4) — Sign plan
// capabilities that are entitled in the catalog but gated by LAUNCH AVAILABILITY
// (libs/subscription feature-availability, Commercial Plans Amendment A1 review). A
// capability that is NOT_AVAILABLE is never served: its routes refuse with
// ESIGN_FEATURE_NOT_AVAILABLE (403) and the sender context reports it unavailable so the
// console shows the unavailable treatment. Moving `sign.templates` to AVAILABLE is a PO
// commercial decision at activation — never made here.
//
// The registry is injectable (SIGN_FEATURE_REGISTRY) only so tests can exercise both
// states; production always reads FEATURE_AVAILABILITY.

export const SIGN_FEATURE_REGISTRY = 'SIGN_FEATURE_REGISTRY';
export const SIGN_TEMPLATES_FEATURE = 'sign.templates';
// Aramo-Sign-Unified-Product-Amendment-M-A5 §3.7 — hosted (in-person) signing.
export const SIGN_IN_PERSON_SIGNING_FEATURE = 'sign.in_person_signing';
// Aramo-Sign-Feature-Parity-Program-Directive-v1_0-LOCKED §1.10 — per-organization branding.
export const SIGN_BRANDING_FEATURE = 'sign.branding';
// Aramo Sign Feature-Parity §1.21 — organization-defined Sign roles (dark).
export const SIGN_CUSTOM_ROLES_FEATURE = 'sign.custom_roles';
// Aramo-Sign-Feature-Parity-Program-Directive-v1_0-LOCKED §1.17 / §1.9 — dark until the PO flips them.
export const SIGN_WITNESS_SIGNING_FEATURE = 'sign.witness_signing';
export const SIGN_DELEGATE_SIGNING_FEATURE = 'sign.delegate_signing';
// SIGN-CORRECT-1 (LOCKED 6cb97ccd) — correct a sent envelope's recipients (paid plans, P-3).
export const SIGN_CORRECT_ENVELOPE_FEATURE = 'sign.correct_envelope';
export const SIGN_ACCESS_CODE_FEATURE = 'sign.access_code';
// Feature-Parity §1.7 / §1.8 / §1.9 (Amendment A1) — dark until the PO authorizes each flip.
export const SIGN_SMS_DELIVERY_FEATURE = 'sign.sms_delivery';
export const SIGN_WHATSAPP_DELIVERY_FEATURE = 'sign.whatsapp_delivery';
export const SIGN_SMS_OTP_FEATURE = 'sign.sms_otp';
// SIGN-FREE-PARITY-1 S3 — the email one-time code for signers (every plan).
export const SIGN_EMAIL_OTP_FEATURE = 'sign.email_otp';
// Aramo-Sign-Feature-Parity-Program-Directive-v1_0-LOCKED §1.9 + A1 — recipient identity
// verification (government ID; KBA). Dark until the PO flips them (A1.2).
export const SIGN_ID_VERIFICATION_FEATURE = 'sign.id_verification';
export const SIGN_KBA_FEATURE = 'sign.kba';
// Feature-Parity §1.16 / §1.19 (Amendment A1) — QES through a QTSP; India e-stamp.
export const SIGN_QES_FEATURE = 'sign.qes';
export const SIGN_INDIA_ESTAMP_FEATURE = 'sign.india_estamp';
// Aramo-Sign-Feature-Parity-Program-Directive v1.0 (LOCKED) §1.13 — basic reports (plans B+).
export const SIGN_REPORTS_FEATURE = 'sign.reports';
// Aramo-Sign-Forms-1-Directive-v1_0-LOCKED — Forms (a template published as a public link). Business
// and paid Personal (a plan that includes templates); dark until the PO authorizes the switch (F-D7).
export const SIGN_FORMS_FEATURE = 'sign.forms';
// SIGN-FREE-PARITY-1 S6 — cloud storage, one launch key per provider (dark). The key names
// live once in @aramo/sign-client (CLOUD_PROVIDER_FEATURE_KEYS); see cloud-storage/.
export { CLOUD_PROVIDER_FEATURE_KEYS as SIGN_CLOUD_STORAGE_FEATURES } from '@aramo/sign-client';

@Injectable()
export class SignFeatureGate {
  private readonly registry: Readonly<Record<string, FeatureAvailability>>;

  constructor(@Optional() @Inject(SIGN_FEATURE_REGISTRY) registry?: Readonly<Record<string, FeatureAvailability>>) {
    this.registry = registry ?? FEATURE_AVAILABILITY;
  }

  isAvailable(feature_key: string): boolean {
    return isFeatureAvailable(feature_key, this.registry);
  }

  assertAvailable(feature_key: string, requestId: string): void {
    if (!this.isAvailable(feature_key)) {
      throw new AramoError('ESIGN_FEATURE_NOT_AVAILABLE', 'This feature is not available in Aramo Sign yet', 403, {
        requestId,
        details: { feature_key },
      });
    }
  }
}

import { Inject, Injectable, Optional } from '@nestjs/common';
import { COMMERCE_TEMPLATE_PLANS, type CommerceTemplatePlans } from '@aramo/commerce-contracts';

// Type-only: the custom-roles gate imports SenderContextService (no runtime cycle).
import type { SignPlanFeatureReader } from '../custom-roles/sign-custom-roles.gate.js';
import { SIGN_CORRECT_ENVELOPE_FEATURE, SignFeatureGate } from '../sign-feature.gate.js';

// SIGN-CORRECT-1 (LOCKED 6cb97ccd) P-3 — correcting a sent envelope is on every paid plan and
// Personal Standard, never on Free. The plan version's explicit entitlement
// (`sign.correct_envelope`, set in the CCP console) wins; a version that does not name the key
// falls back to the plan's sales model through the same entitlement the templates use (Free →
// off; an active paid subscription → on). The launch switch (feature-availability.ts) is
// checked first. Anything unreadable fails closed.

const PLAN_FEATURE_READER_TOKEN = 'SIGN_PLAN_FEATURE_READER';

@Injectable()
export class SignCorrectPlanGate {
  constructor(
    @Optional() private readonly features?: SignFeatureGate,
    @Optional() @Inject(COMMERCE_TEMPLATE_PLANS) private readonly entitlement?: CommerceTemplatePlans,
    @Optional() @Inject(PLAN_FEATURE_READER_TOKEN) private readonly plans?: SignPlanFeatureReader,
  ) {}

  async entitled(tenant_id: string): Promise<boolean> {
    if (!(this.features ?? new SignFeatureGate()).isAvailable(SIGN_CORRECT_ENVELOPE_FEATURE)) return false;
    try {
      const setting = this.plans?.planFeatureSetting === undefined ? null : await this.plans.planFeatureSetting(tenant_id, SIGN_CORRECT_ENVELOPE_FEATURE);
      if (setting !== null) return setting;
      if (this.entitlement === undefined) return false;
      return (await this.entitlement.of(tenant_id)).kind === 'INCLUDED';
    } catch {
      return false;
    }
  }
}

import { Inject, Injectable, Optional } from '@nestjs/common';
import { AramoError } from '@aramo/common';

import { SIGN_PLAN_FEATURE_READER, type SignPlanFeatureReader } from '../custom-roles/sign-custom-roles.gate.js';
import { SignFeatureGate } from '../sign-feature.gate.js';

// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-7 and R-9 — what a THIRD-PARTY
// application needs before Sign serves it:
//   1. the activation switch  SIGN_PUBLIC_API_ENABLED=1 (D-13: a PO action in production);
//   2. launch availability    the feature key is AVAILABLE (libs/subscription);
//   3. plan entitlement       the organization's Sign plan includes the key (CCP console,
//                             one place). Read live; an unreadable store fails closed.
// FIRST-PARTY applications (Aramo's own, e.g. the ATS installation) are exempt, so a plan
// change never breaks them.

export const SIGN_API_FEATURE = 'sign.api';
export const SIGN_WEBHOOKS_FEATURE = 'sign.webhooks';
// Aramo-Sign-MCP-Phase-2-Directive-v1_0-LOCKED R-12 — AI assistants over MCP.
export const SIGN_MCP_FEATURE = 'sign.mcp';

export const publicApiEnabled = (): boolean => process.env['SIGN_PUBLIC_API_ENABLED'] === '1';

@Injectable()
export class SignPublicApiGate {
  constructor(
    private readonly features: SignFeatureGate,
    @Optional() @Inject(SIGN_PLAN_FEATURE_READER) private readonly plans?: SignPlanFeatureReader,
  ) {}

  /** Throws unless a third-party application may use `feature_key` in this organization. */
  async assertThirdParty(application_kind: string, tenant_id: string, feature_key: string, requestId: string): Promise<void> {
    if (application_kind === 'FIRST_PARTY') return;
    if (!publicApiEnabled()) {
      throw new AramoError('INSUFFICIENT_PERMISSIONS', 'Aramo Sign is not open to other applications yet', 403, { requestId, details: { reason: 'public_api_not_enabled' } });
    }
    this.features.assertAvailable(feature_key, requestId);
    let included = false;
    try {
      included = this.plans !== undefined && (await this.plans.planFeatureEnabled(tenant_id, feature_key));
    } catch {
      included = false;
    }
    if (!included) {
      throw new AramoError('INSUFFICIENT_PERMISSIONS', 'This is not part of your organization’s Aramo Sign plan', 403, { requestId, details: { reason: 'plan_feature_not_included', feature_key } });
    }
  }
}

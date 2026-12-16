import { ESIGN_ROLE_PERMISSIONS, ESIGN_SCOPE } from '@aramo/identity-contracts';
import { describe, expect, it } from 'vitest';

import { canManageBilling } from '../app/sign-billing/esign-billing.controller.js';

// Sign Unified Product S-1 / ROLES-1 PR-2 (§3.4) — billing administration is sign:billing:manage only.
// COMMERCE-OWNER-1 S4a: moved from sign-service's permission-contract spec with the billing controller.
describe('billing administration — sign:billing:manage only', () => {
  it('only sign:billing:manage authorizes; organization settings authority alone is refused', () => {
    expect(canManageBilling([ESIGN_SCOPE.BILLING_MANAGE])).toBe(true);
    expect(canManageBilling(['tenant:admin:settings'])).toBe(false);
    expect(canManageBilling(ESIGN_ROLE_PERMISSIONS.sign_admin)).toBe(false);
    expect(canManageBilling([])).toBe(false);
  });
});

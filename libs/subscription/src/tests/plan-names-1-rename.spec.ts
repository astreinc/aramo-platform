import { describe, expect, it } from 'vitest';

import { CATALOG_RENAME_SCOPE, PLAN_NAME_MAX, planNameRefusal } from '../lib/commercial/commercial-catalog.service.js';

// PLAN-NAMES-1 A2-1 — the plan-name rules the Owner rename applies (422 before anything is read).
describe('PLAN-NAMES-1 A2 — plan name rules', () => {
  it('accepts the four new Sign names', () => {
    for (const n of ['Personal Free', 'Personal Standard', 'Business Standard', 'Business Professional']) expect(planNameRefusal(n, 'sign'), n).toBeNull();
  });

  it('refuses an empty, too-long or product-repeating name', () => {
    expect(planNameRefusal('   ', 'sign')).toBe('name_empty');
    expect(planNameRefusal('x'.repeat(PLAN_NAME_MAX + 1), 'sign')).toBe('name_too_long');
    expect(planNameRefusal(`  ${'x'.repeat(PLAN_NAME_MAX)}  `, 'sign')).toBeNull();
    expect(planNameRefusal('Sign Standard', 'sign')).toBe('name_contains_product');
    expect(planNameRefusal('Business sign plan', 'sign')).toBe('name_contains_product');
    // Whole word only: "Design" or "Signature" are not the product name.
    expect(planNameRefusal('Design Team', 'sign')).toBeNull();
  });

  it('is an Owner action (the Owner-only catalog scope)', () => {
    expect(CATALOG_RENAME_SCOPE).toBe('platform:catalog:publish');
  });
});

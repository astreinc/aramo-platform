import { describe, expect, it } from 'vitest';

import {
  FEDERATED_IDPS,
  PERSONAL_IDPS,
  idpAllowedForTenantKind,
  normalizeIdp,
} from '../lib/identity-provider-policy.service.js';

// Apple Go-Live (LOCKED) R-1 / R-4 and Amendment A1 (LOCKED) L-4 — pure units.

describe('Apple Go-Live R-1 — provider normalization', () => {
  it('apple is a federated provider; SignInWithApple aliases to apple', () => {
    expect(FEDERATED_IDPS).toEqual(['google', 'microsoft', 'apple']);
    expect(normalizeIdp('apple')).toBe('apple');
    expect(normalizeIdp(' Apple ')).toBe('apple');
    expect(normalizeIdp('SignInWithApple')).toBe('apple');
    expect(normalizeIdp('signinwithapple')).toBe('apple');
    expect(normalizeIdp('google')).toBe('google');
    expect(normalizeIdp('facebook')).toBeNull();
    expect(normalizeIdp('ambiguous')).toBe('ambiguous');
  });
});

describe('Apple Go-Live R-4 — Personal provider set', () => {
  it('PERSONAL allows google and apple, refuses microsoft; BUSINESS allows all three', () => {
    expect(PERSONAL_IDPS).toEqual(['google', 'apple']);
    expect(idpAllowedForTenantKind('PERSONAL', 'google')).toBe(true);
    expect(idpAllowedForTenantKind('PERSONAL', 'apple')).toBe(true);
    expect(idpAllowedForTenantKind('PERSONAL', 'microsoft')).toBe(false);
    for (const idp of FEDERATED_IDPS) {
      expect(idpAllowedForTenantKind('BUSINESS', idp)).toBe(true);
      expect(idpAllowedForTenantKind(null, idp)).toBe(true);
    }
  });
});

// A1 L-4 (b) — the link email code and handle moved with the sign-in link tables to auth-storage (D-7(b) S4b
// part 2): libs/auth-storage/src/tests/link-otp.spec.ts.

import { describe, expect, it } from 'vitest';

import {
  IDENTITY_DEPENDENCY_CODES,
  assembleIdentityDependencyReport,
  dependencyEvidence,
  isRetiredEmailTombstone,
  retiredEmailTombstone,
  type IdentityDependencyParts,
} from '../lib/privacy/identity-dependency-report.js';

// Aramo-Sign-Mobile-Amendment-M-A8 §3.2 — the ONE dependency rule, pure (D-7(b) S6 moved it here; the
// in-process IdentityDependencyInspector it once ran inside is deleted, org-service answers the parts).

const USER = '01900000-0000-7000-8000-0000000000a1';

function parts(over: Partial<IdentityDependencyParts> = {}): IdentityDependencyParts {
  return {
    a_other_products: [],
    b_other_memberships: 0,
    c_shared_identity_users: 0,
    d_platform_roles: [],
    tenant_legal_hold: false,
    cognito_sub: 'sub-1',
    pool: { status: 'ok', subject_found: true, linked_providers: 0, other_users_same_email: 0 },
    document_artifacts: 0,
    g_preserved: { agreements_awaiting_user: 0, agreements_sent_open: 0, completed_agreements: 0, signed_signer_records: 0 },
    ...over,
  };
}

describe('M-A8 §3.2 — assembleIdentityDependencyReport', () => {
  it('no dependency and no hold: retire the identity and close the tenant', () => {
    const r = assembleIdentityDependencyReport(parts());
    expect(r.dependencies).toEqual([]);
    expect(r.legal_hold).toBe(false);
    expect(r.retire_identity).toBe(true);
    expect(r.may_close_tenant).toBe(true);
    expect(r.e_cognito.status).toBe('clear');
  });

  it.each([
    ['another product', { a_other_products: ['ats'] }, IDENTITY_DEPENDENCY_CODES.a],
    ['another membership', { b_other_memberships: 1 }, IDENTITY_DEPENDENCY_CODES.b],
    ['a shared sign-in identity', { c_shared_identity_users: 1 }, IDENTITY_DEPENDENCY_CODES.c],
    ['a platform role', { d_platform_roles: ['platform_owner'] }, IDENTITY_DEPENDENCY_CODES.d],
    ['a linked pool provider', { pool: { status: 'ok', subject_found: true, linked_providers: 1, other_users_same_email: 0 } }, IDENTITY_DEPENDENCY_CODES.e],
  ] as const)('%s → its code; the identity is retained', (_name, over, code) => {
    const r = assembleIdentityDependencyReport(parts(over as Partial<IdentityDependencyParts>));
    expect(r.dependencies).toEqual([code]);
    expect(r.retire_identity).toBe(false);
  });

  it('a pool that cannot be read is not clear (fail closed)', () => {
    const r = assembleIdentityDependencyReport(parts({ pool: { status: 'failed' } }));
    expect(r.e_cognito.status).toBe('unverified');
    expect(r.dependencies).toEqual([IDENTITY_DEPENDENCY_CODES.e]);
  });

  it('(f) a tenant legal hold or a document artifact hold holds the request without being a dependency', () => {
    for (const over of [{ tenant_legal_hold: true }, { document_artifacts: 2 }]) {
      const r = assembleIdentityDependencyReport(parts(over));
      expect(r.legal_hold).toBe(true);
      expect(r.dependencies).toEqual([]);
      expect(r.retire_identity).toBe(false);
    }
  });

  it('evidence is codes and counts only — never the subject or the Cognito subject', () => {
    const e = dependencyEvidence(assembleIdentityDependencyReport(parts({ d_platform_roles: ['platform_owner'] })));
    expect(JSON.stringify(e)).not.toContain('sub-1');
    expect(e['platform_roles']).toBe(1);
    expect(e['dependency_codes']).toEqual([IDENTITY_DEPENDENCY_CODES.d]);
  });
});

describe('M-A8 §3.3 — the retired-email tombstone', () => {
  it('is a per-user address that is recognized only for that user', () => {
    expect(retiredEmailTombstone(USER)).toBe(`retired+${USER}@invalid.aramo`);
    expect(isRetiredEmailTombstone(USER, retiredEmailTombstone(USER))).toBe(true);
    expect(isRetiredEmailTombstone(USER, 'someone@example.com')).toBe(false);
  });
});

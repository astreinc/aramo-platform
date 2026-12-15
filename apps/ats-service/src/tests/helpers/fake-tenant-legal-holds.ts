// D-7(b) (LOCKED) + PO ruling 2026-12-15 — an in-memory org-service tenant legal-hold read for the erasure
// engine's specs (the engine never reads the identity schema; the real contract is the signed
// GET /internal/org/tenants/legal-holds, caller ats, proven in org-service's and org-connections' specs).
// `held` and `fail` steer the answer; `reads` counts the calls. Structurally a TenantLegalHoldReader (not
// imported: only the operator CLI may import the erasure engine — s2-erasure-authorization-confinement).
export interface FakeTenantLegalHolds {
  tenantsUnderLegalHold(requestId?: string): Promise<string[]>;
  held: string[];
  fail: string | null;
  reads: number;
}

export function fakeTenantLegalHolds(held: string[] = []): FakeTenantLegalHolds {
  const fake: FakeTenantLegalHolds = {
    held: [...held],
    fail: null,
    reads: 0,
    async tenantsUnderLegalHold() {
      fake.reads += 1;
      if (fake.fail !== null) throw new Error(fake.fail);
      return [...fake.held];
    },
  };
  return fake;
}

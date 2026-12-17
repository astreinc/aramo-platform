import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';
import { ORG_IDENTITY_DIRECTORY, type OrgIdentityDirectory, type OrgTenantV1 } from '@aramo/org-connections';
import { CommercialConversionLedger, type CommercialAuditRepository } from '@aramo/subscription';
import { COMMERCIAL_ORG_DIRECTORY, CommercialOrgDirectoryMethodUnavailableError, CommercialOrgDirectoryUnboundError, type CommercialOrgDirectory } from '@aramo/commerce-contracts';

import { SignOrgDirectoryModule, signCommercialOrgDirectory } from '../app/org-directory/sign-org-directory.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 — sign-service binds libs/subscription's
// COMMERCIAL_ORG_DIRECTORY to org-service's tenants/by-id read (signed as `sign`). The reachable path is the
// provider-confirmed conversion completion of the Stripe webhook / store confirmation:
// SubscriptionLifecycleService → CommercialConversionLedger.completeConfirmedInTx → pinnedGovernedVersion → the
// tenant kind. Unbound, that path threw CommercialOrgDirectoryUnboundError.

const T = '01900000-0000-7000-8000-00000000c0a1';
const CR = '01900000-0000-7000-8000-00000000c0a2';
const SS = '01900000-0000-7000-8000-00000000c0a3';
const PV = '01900000-0000-7000-8000-00000000c0a4';
const PLAN = '01900000-0000-7000-8000-00000000c0a5';
const POLICY = '01900000-0000-7000-8000-00000000c0a6';
const CMD = '01900000-0000-7000-8000-00000000c0a7';

const tenant = (over: Partial<OrgTenantV1> = {}): OrgTenantV1 => ({
  tenant_id: T, kind: 'BUSINESS', status: 'ACTIVE', is_active: true, name: 'acme', display_name: 'Acme', legal_name: null, organization_name: 'Acme', slug: 'acme',
  legal_hold: false, owner_user_id: null, created_at: '2026-12-01T00:00:00.000Z',
  profile: { address_line1: null, address_line2: null, city: null, state_province: null, postal_code: null, country_code: null, primary_contact_email: null }, ...over,
});

function orgReturning(t: OrgTenantV1 | null | Error): Pick<OrgIdentityDirectory, 'tenant'> & { tenant: ReturnType<typeof vi.fn> } {
  return { tenant: vi.fn(async () => { if (t instanceof Error) throw t; return t; }) };
}

const SENTINEL = new Error('past the tenant-kind check');

/** The transaction of a provider-confirmed TO_GOVERNED conversion whose re-checks reach the tenant kind. */
function confirmationTx(plan_tenant_kind: string | null) {
  return {
    billingProviderCommand: { findMany: vi.fn(async () => [{ change_request_id: CR }]), count: vi.fn(async () => 0) },
    $executeRawUnsafe: vi.fn(async () => 1),
    commercialChangeRequest: {
      findUniqueOrThrow: vi.fn(async () => ({
        id: CR, action_type: 'CONVERSION', state: 'APPLYING', tenant_id: T, product_key: 'sign', policy_version_id: POLICY, apply_attempts: 1, requested_by: null,
        payload: { direction: 'TO_GOVERNED', subscription_id: SS, plan_key: 'sign-business-governed', plan_version_id: PV },
      })),
      update: vi.fn(async () => ({})),
    },
    tenantSubscription: {
      findUnique: vi.fn(async () => ({ id: SS, tenant_id: T, product_key: 'sign', ended_at: new Date('2026-12-14T00:00:00Z'), plan_version_id: PV })),
      findFirst: vi.fn(async () => null),
    },
    plan: { findUnique: vi.fn(async () => ({ id: PLAN, key: 'sign-business-governed', product_key: 'sign', status: 'ACTIVE', sales_model: 'OPERATOR', tenant_kind: plan_tenant_kind })) },
    // The step after the tenant-kind check (T8 usage) — a sentinel proves the kind check passed.
    planVersion: { findUnique: vi.fn(async () => ({ id: PV, plan_id: PLAN, status: 'PUBLISHED' })), findUniqueOrThrow: vi.fn(async () => { throw SENTINEL; }) },
  };
}

const audit = (): CommercialAuditRepository => ({ append: vi.fn(async () => undefined) }) as unknown as CommercialAuditRepository;
const complete = (ledger: CommercialConversionLedger, tx: unknown) =>
  ledger.completeConfirmedInTx(tx as Parameters<CommercialConversionLedger['completeConfirmedInTx']>[0], { command_ids: [CMD], at: new Date('2026-12-15T00:00:00Z'), correlation_id: 'billing:stripe:evt_1' });

describe('D-7(b) R-6 — sign-service COMMERCIAL_ORG_DIRECTORY', () => {
  it('SignOrgDirectoryModule binds COMMERCIAL_ORG_DIRECTORY over ORG_IDENTITY_DIRECTORY (global, no in-process identity read)', async () => {
    const org = orgReturning(tenant());
    const m = await Test.createTestingModule({ imports: [SignOrgDirectoryModule] }).overrideProvider(ORG_IDENTITY_DIRECTORY).useValue(org).compile();
    const dir = m.get<CommercialOrgDirectory>(COMMERCIAL_ORG_DIRECTORY);
    expect((await dir.tenants([T])).get(T)).toEqual({ tenant_id: T, name: 'acme', slug: 'acme', kind: 'BUSINESS', status: 'ACTIVE' });
    expect(org.tenant).toHaveBeenCalledWith({ tenant_id: T });
  });

  it('tenants: an unknown tenant is absent; duplicates are read once', async () => {
    const org = orgReturning(null);
    const out = await signCommercialOrgDirectory(org).tenants([T, T]);
    expect(out.size).toBe(0);
    expect(org.tenant).toHaveBeenCalledTimes(1);
  });

  it('users and operators are not served in sign-service (fail closed)', async () => {
    const dir = signCommercialOrgDirectory(orgReturning(tenant()));
    await expect(dir.users([T])).rejects.toBeInstanceOf(CommercialOrgDirectoryMethodUnavailableError);
    await expect(dir.operators({ platform_tenant_id: T, user_ids: null, lock: false })).rejects.toBeInstanceOf(CommercialOrgDirectoryMethodUnavailableError);
  });

  describe('the webhook conversion completion (completeConfirmedInTx)', () => {
    it('unbound: throws CommercialOrgDirectoryUnboundError (the gap this binding closes)', async () => {
      await expect(complete(new CommercialConversionLedger(audit()), confirmationTx('BUSINESS'))).rejects.toBeInstanceOf(CommercialOrgDirectoryUnboundError);
    });

    it('bound, matching kind: the tenant-kind check passes through org-service and the completion proceeds', async () => {
      const org = orgReturning(tenant({ kind: 'BUSINESS' }));
      await expect(complete(new CommercialConversionLedger(audit(), signCommercialOrgDirectory(org)), confirmationTx('BUSINESS'))).rejects.toBe(SENTINEL);
      expect(org.tenant).toHaveBeenCalledWith({ tenant_id: T });
    });

    it('bound, other kind: PLAN_TENANT_KIND_MISMATCH → APPLY_FAILED in the same transaction (retryable)', async () => {
      const tx = confirmationTx('PERSONAL');
      const out = await complete(new CommercialConversionLedger(audit(), signCommercialOrgDirectory(orgReturning(tenant({ kind: 'BUSINESS' })))), tx);
      expect(out).toEqual([{ change_request_id: CR, outcome: 'APPLY_FAILED' }]);
      expect(tx.commercialChangeRequest.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: CR }, data: expect.objectContaining({ state: 'APPLY_FAILED' }) }));
    });

    it('bound, tenant unknown to org-service: TENANT_NOT_FOUND → APPLY_FAILED', async () => {
      const out = await complete(new CommercialConversionLedger(audit(), signCommercialOrgDirectory(orgReturning(null))), confirmationTx('BUSINESS'));
      expect(out).toEqual([{ change_request_id: CR, outcome: 'APPLY_FAILED' }]);
    });

    it('bound, org-service unavailable: the error propagates (the transaction rolls back; the provider retries)', async () => {
      const down = new Error('ORG_SERVICE_UNAVAILABLE');
      await expect(complete(new CommercialConversionLedger(audit(), signCommercialOrgDirectory(orgReturning(down))), confirmationTx('BUSINESS'))).rejects.toBe(down);
    });
  });
});

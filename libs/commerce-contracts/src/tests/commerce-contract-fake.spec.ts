import { COMMERCE_FAKE_TOKENS, InMemoryCommerceService, InMemoryOrgService } from '@aramo/common';
import { describe, expect, it } from 'vitest';

import {
  COMMERCE_ACCOUNTS,
  COMMERCE_ALLOWANCES,
  COMMERCE_BILLING_REGIONS,
  COMMERCE_CAPACITY,
  COMMERCE_FREE_PERSONAL,
  COMMERCE_LEGAL_ACCEPTANCES,
  COMMERCE_LEGAL_NOTICES,
  COMMERCE_PLAN_ACCESS,
  COMMERCE_SEAT_LIMITS,
  COMMERCE_TEMPLATE_PLANS,
  COMMERCE_USAGE,
  type CommerceAccounts,
  type CommerceAllowances,
  type CommerceBillingRegions,
  type CommerceCapacity,
  type CommerceFreePersonal,
  type CommerceLegalAcceptances,
  type CommerceLegalNotices,
  type CommercePlanAccess,
  type CommerceSeatLimits,
  type CommerceTemplatePlans,
  type CommerceUsage,
} from '../index.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-14 (S7) — the shared commerce contract fake (@aramo/common, structural: libs/common
// takes no commerce edge) pinned against the REAL ports: every facade is assigned to its port type (drift fails the
// typecheck), every DI key is the token @aramo/commerce-contracts exports, and the rules a consumer relies on hold.

const T = '01900000-0000-7000-8000-0000000c0001';

describe('the shared commerce contract fake (R-14)', () => {
  it('every facade satisfies its real port type (compile-time pin)', () => {
    const f = new InMemoryCommerceService();
    const ports: {
      planAccess: CommercePlanAccess;
      accounts: CommerceAccounts;
      templatePlans: CommerceTemplatePlans;
      freePersonal: CommerceFreePersonal;
      allowances: CommerceAllowances;
      capacity: CommerceCapacity;
      seatLimits: CommerceSeatLimits;
      legalAcceptances: CommerceLegalAcceptances;
      legalNotices: CommerceLegalNotices;
      billingRegions: CommerceBillingRegions;
      usage: CommerceUsage;
    } = {
      planAccess: f.planAccess as unknown as CommercePlanAccess,
      accounts: f.accounts,
      templatePlans: f.templatePlans,
      freePersonal: f.freePersonal,
      allowances: f.allowances,
      capacity: f.capacity,
      seatLimits: f.seatLimits,
      legalAcceptances: f.legalAcceptances,
      legalNotices: f.legalNotices,
      billingRegions: f.billingRegions,
      usage: f.usage,
    };
    expect(Object.keys(ports)).toHaveLength(11);
  });

  it('binds the exact DI keys @aramo/commerce-contracts exports', () => {
    expect(COMMERCE_FAKE_TOKENS).toEqual({
      planAccess: COMMERCE_PLAN_ACCESS,
      accounts: COMMERCE_ACCOUNTS,
      templatePlans: COMMERCE_TEMPLATE_PLANS,
      freePersonal: COMMERCE_FREE_PERSONAL,
      allowances: COMMERCE_ALLOWANCES,
      capacity: COMMERCE_CAPACITY,
      seatLimits: COMMERCE_SEAT_LIMITS,
      legalAcceptances: COMMERCE_LEGAL_ACCEPTANCES,
      legalNotices: COMMERCE_LEGAL_NOTICES,
      billingRegions: COMMERCE_BILLING_REGIONS,
      usage: COMMERCE_USAGE,
    });
    const f = new InMemoryCommerceService();
    expect(f.bindings().map((b) => b.provide)).toEqual(Object.values(COMMERCE_FAKE_TOKENS));
    expect(f.bindings(['allowances'])).toEqual([{ provide: COMMERCE_ALLOWANCES, useValue: f.allowances }]);
  });

  it('AC-3 — a revoke stops the capability on the next read (shared with the org fake when built over one)', async () => {
    const org = new InMemoryOrgService();
    const f = new InMemoryCommerceService(org);
    f.grantCapability(T, 'core', 'sign');
    expect([...(await f.planAccess.getCapabilities(T))].sort()).toEqual(['core', 'sign']);
    expect(org.tenants.get(T)?.capabilities.has('sign')).toBe(true);
    f.revokeCapability(T, 'sign');
    expect([...(await f.planAccess.getCapabilities(T))]).toEqual(['core']);
    const own = new InMemoryCommerceService().grantCapability(T, 'ats');
    expect(await own.planAccess.listTenantIdsWithCapability('ats')).toEqual([T]);
    own.revokeCapability(T, 'ats');
    expect(await own.planAccess.listTenantIdsWithCapability('ats')).toEqual([]);
  });

  it('allowances: unsubscribed, reserve idempotent on the send key, limit, consume / release, stale resolution', async () => {
    const f = new InMemoryCommerceService();
    const k = { tenant_id: T, product_key: 'sign' as const, allowance_key: 'sign.envelopes' };
    expect(await f.allowances.getStatus(T, 'sign', 'sign.envelopes')).toEqual({ subscribed: false, allowance_key: 'sign.envelopes', state: 'NONE' });
    expect(await f.allowances.reserve({ ...k, send_key: 'a' })).toMatchObject({ ok: false, reason: 'NOT_SUBSCRIBED' });
    f.subscribe(T, 'sign', { allowances: { 'sign.envelopes': 2 } });
    expect(await f.allowances.reserve({ ...k, send_key: 'a' })).toMatchObject({ ok: true, already: false, status: { used: 1, remaining: 1 } });
    expect(await f.allowances.reserve({ ...k, send_key: 'a' })).toMatchObject({ ok: true, already: true });
    expect(await f.allowances.reserve({ ...k, send_key: 'b' })).toMatchObject({ ok: true, status: { used: 2, threshold: 'EXHAUSTED' } });
    expect(await f.allowances.reserve({ ...k, send_key: 'c' })).toMatchObject({ ok: false, reason: 'LIMIT_REACHED' });
    expect(await f.allowances.consume({ ...k, send_key: 'a', usage_event_type: 'sign.envelope.sent' })).toBe('CONSUMED');
    expect(await f.allowances.consume({ ...k, send_key: 'a', usage_event_type: 'sign.envelope.sent' })).toBe('ALREADY');
    expect(await f.allowances.consume({ ...k, send_key: 'z', usage_event_type: 'sign.envelope.sent' })).toBe('MISSING');
    expect(await f.allowances.release({ ...k, send_key: 'b' })).toBe(true);
    expect(await f.allowances.release({ ...k, send_key: 'b' })).toBe(false);
    await f.allowances.reserve({ ...k, send_key: 'd' });
    expect(await f.allowances.resolveStale({ ...k, usage_event_type: 'x', outcome: async () => 'NOT_ACCEPTED' })).toEqual({ consumed: 0, released: 1, unknown: 0 });
    f.subscribe(T, 'sign', { status: 'PAST_DUE' });
    expect(await f.allowances.getStatus(T, 'sign', 'sign.envelopes')).toMatchObject({ subscribed: false, state: 'PAST_DUE' });
  });

  it('capacity, seat limit, template plan, free Personal, account view', async () => {
    const f = new InMemoryCommerceService();
    expect(await f.capacity.reserve({ tenant_id: T, product_key: 'sign', capacity_key: 'sign.storage_bytes', ref: 'r1', quantity: 5 })).toMatchObject({ ok: false, reason: 'NOT_SUBSCRIBED' });
    expect(await f.templatePlans.of(T)).toEqual({ kind: 'NOT_SUBSCRIBED' });
    f.subscribe(T, 'sign', { capacities: { 'sign.storage_bytes': 8 }, seat_limit: 5 });
    expect(await f.capacity.reserve({ tenant_id: T, product_key: 'sign', capacity_key: 'sign.storage_bytes', ref: 'r1', quantity: 5 })).toMatchObject({ ok: true, status: { used: 5 } });
    expect(await f.capacity.reserve({ tenant_id: T, product_key: 'sign', capacity_key: 'sign.storage_bytes', ref: 'r2', quantity: 5 })).toMatchObject({ ok: false, reason: 'CAPACITY_EXCEEDED' });
    expect(await f.capacity.release({ tenant_id: T, product_key: 'sign', capacity_key: 'sign.storage_bytes', ref: 'r1' })).toBe(true);
    expect(await f.seatLimits.seatLimit(T, 'sign')).toBe(5);
    expect(await f.templatePlans.of(T)).toMatchObject({ kind: 'INCLUDED' });
    expect((await f.accounts.account(T, 'sign', 'sign.envelopes')).subscription).toMatchObject({ status: 'ACTIVE', sending: true });
    const P = '01900000-0000-7000-8000-0000000c0002';
    const ensure = { tenant_id: P, product_key: 'sign' as const, tenant_kind: 'PERSONAL', tenant_status: 'ACTIVE', mode: 'open' as const };
    expect(await f.freePersonal.ensure({ ...ensure, mode: 'off' })).toEqual({ ok: false, reason: 'personal_mode_off' });
    expect(await f.freePersonal.ensure(ensure)).toMatchObject({ ok: true, opened: true, source: 'FREE' });
    expect(await f.freePersonal.ensure(ensure)).toMatchObject({ ok: true, opened: false });
    expect(await f.templatePlans.of(P)).toMatchObject({ kind: 'NONE', reason: 'free_plan' });
  });

  it('usage: ingest idempotent on (source, event id); the summary counts metering events at or before as_of', async () => {
    const f = new InMemoryCommerceService();
    const e = { event_id: 'e1', kind: 'metering' as const, tenant_id: T, event_type: 'pipeline.state_transition', quantity: 1, occurred_at: new Date('2026-12-01T00:00:00Z'), idempotency_key: null, source_ref: null };
    expect((await f.usage.ingest([e])).results).toEqual([{ event_id: 'e1', outcome: 'recorded', reason: null }]);
    expect((await f.usage.ingest([e])).results).toEqual([{ event_id: 'e1', outcome: 'duplicate', reason: null }]);
    expect((await f.usage.summary(T, new Date('2026-12-02T00:00:00Z'))).retained_count).toBe(1);
    expect((await f.usage.summary(T, new Date('2026-11-30T00:00:00Z'))).retained_count).toBe(0);
  });

  it('unavailable: every call refuses 503 COMMERCE_SERVICE_UNAVAILABLE (fail closed)', async () => {
    const f = new InMemoryCommerceService();
    f.unavailable = true;
    await expect(f.allowances.getStatus(T, 'sign', 'sign.envelopes')).rejects.toMatchObject({ statusCode: 503, code: 'COMMERCE_SERVICE_UNAVAILABLE' });
    await expect(f.planAccess.getCapabilities(T)).rejects.toMatchObject({ statusCode: 503 });
    expect(f.calls.map((c) => `${c.port}.${c.method}`)).toEqual(['allowances.getStatus', 'planAccess.getCapabilities']);
  });
});

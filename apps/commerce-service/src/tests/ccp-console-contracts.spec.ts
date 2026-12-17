import 'reflect-metadata';
import { PATH_METADATA } from '@nestjs/common/constants';
import { describe, expect, it, vi } from 'vitest';
import {
  COMMERCE_CCP_FAMILIES,
  COMMERCE_CCP_FAMILY_KEYS,
  CommerceTransport,
  commerceCcpFamilyClient,
  commerceCcpOps,
  commerceS2sBodyDigest,
  encodeCommerceCcpCall,
  type CommerceCcpFamily,
  CCP_WIRE_ERRORS,
  CommercialChangeRequestError,
} from '@aramo/commerce-contracts';
import { BillingCommandService, BillingFinanceReportService, BillingProductsService, BillingRevenueReportService, BillingStatusReadService, BillingWebhookInboxService, CommercialAlertService, CommercialApplyService, CommercialAuditExportService, CommercialAuditRepository, CommercialBillingAdjustmentService, CommercialBillingRegionReadService, CommercialCatalogService, CommercialChangeRequestService, CommercialConversionService, CommercialOperatorRepository, CommercialOperatorRosterService, CommercialPolicyGovernanceService, CommercialRefundReportService, CommercialSubscriptionReadService, ContractPaymentReadService, ContractRepository, RefundablePaymentsService, StoreBillingService, SupportExtensionService, UsageRollupService } from '@aramo/subscription';

import { CCP_SERVER_OPS, CcpDispatcher } from '../app/ccp/ccp-dispatcher.js';
import { CcpInternalController } from '../app/ccp/ccp-internal.controller.js';

// COMMERCE-OWNER-1 (LOCKED) S4c / R-7, PO ruling RQ-2 — commerce-service's side of the platform console contracts: the
// op table covers exactly the shared allow-list, each op names a real method of the library service, the 19 routes
// are the 19 families, and a call is digest-bound, allow-listed and argument-checked before the method runs.

type Ctor = abstract new (...a: never[]) => object;
/** The library class behind each family port (the order of CcpDispatcher's constructor). */
const CLASSES: ReadonlyArray<readonly [CommerceCcpFamily, string, Ctor]> = [
  ['apply', 'apply', CommercialApplyService],
  ['audit', 'audit', CommercialAuditRepository],
  ['billing-adjustments', 'adjustments', CommercialBillingAdjustmentService],
  ['billing-regions', 'regions', CommercialBillingRegionReadService],
  ['billing-status', 'status', BillingStatusReadService],
  ['billing-status', 'store', StoreBillingService],
  ['billing-status', 'billingProducts', BillingProductsService],
  ['billing-status', 'refundable', RefundablePaymentsService],
  ['billing', 'commands', BillingCommandService],
  ['billing', 'inbox', BillingWebhookInboxService],
  ['catalog', 'catalog', CommercialCatalogService],
  ['catalog', 'billingProducts', BillingProductsService],
  ['change-requests', 'service', CommercialChangeRequestService],
  ['contract-payments', 'payments', ContractPaymentReadService],
  ['contracts', 'contracts', ContractRepository],
  ['conversions', 'conversions', CommercialConversionService],
  ['finance', 'reports', BillingFinanceReportService],
  ['governance', 'policies', CommercialPolicyGovernanceService],
  ['governance', 'roster', CommercialOperatorRosterService],
  ['governance', 'operators', CommercialOperatorRepository],
  ['governance', 'exporter', CommercialAuditExportService],
  ['observability', 'alerts', CommercialAlertService],
  ['refund-report', 'refunds', CommercialRefundReportService],
  ['revenue', 'revenue', BillingRevenueReportService],
  ['subscriptions', 'reads', CommercialSubscriptionReadService],
  ['support-extension', 'service', SupportExtensionService],
  ['usage', 'usage', UsageRollupService],
];

/** A fake of every library method the families name (vi.fn each), keyed by class. */
function fakes(): Map<Ctor, Record<string, ReturnType<typeof vi.fn>>> {
  const out = new Map<Ctor, Record<string, ReturnType<typeof vi.fn>>>();
  for (const [family, port, cls] of CLASSES) {
    const methods = (COMMERCE_CCP_FAMILIES[family] as Readonly<Record<string, readonly string[]>>)[port] ?? [];
    const o = out.get(cls) ?? {};
    for (const m of methods) o[m] = vi.fn(async () => ({ ok: true }));
    out.set(cls, o);
  }
  return out;
}

function dispatcher(f = fakes()): CcpDispatcher {
  const order: Ctor[] = [];
  for (const [, , cls] of CLASSES) if (!order.includes(cls)) order.push(cls);
  return new (CcpDispatcher as unknown as new (...a: unknown[]) => CcpDispatcher)(...order.map((c) => f.get(c)));
}

const ACTOR = { user_id: '6f0c1c55-6a54-4a43-9d0a-0d5d8f0e0a11', actor_kind: 'human', scopes: ['platform:approval:read'] };
const CTX = { platform_tenant_id: '00000000-0000-4000-8000-000000000001', correlation_id: 'req-1' };
const wire = (op: string, args: unknown[]): unknown => JSON.parse(JSON.stringify(encodeCommerceCcpCall(op, args)));
const call = (d: CcpDispatcher, family: CommerceCcpFamily, op: string, args: unknown[]) => {
  const body = wire(op, args);
  return d.call(family, commerceS2sBodyDigest(body), body, 'req-1');
};

describe('the op table', () => {
  it('covers exactly the shared allow-list of every family (19 families, 57 ops)', () => {
    expect(Object.keys(CCP_SERVER_OPS).sort()).toEqual([...COMMERCE_CCP_FAMILY_KEYS].sort());
    let n = 0;
    for (const f of COMMERCE_CCP_FAMILY_KEYS) {
      expect([...CCP_SERVER_OPS[f]].sort(), f).toEqual(commerceCcpOps(f).sort());
      n += CCP_SERVER_OPS[f].length;
    }
    expect(n).toBe(57);
  });

  it('every op names a real method of its libs/subscription service (26 services, every family port bound)', () => {
    expect(new Set(CLASSES.map(([, , c]) => c)).size).toBe(26);
    for (const f of COMMERCE_CCP_FAMILY_KEYS) {
      for (const port of Object.keys(COMMERCE_CCP_FAMILIES[f])) {
        const bound = CLASSES.find(([ff, p]) => ff === f && p === port);
        expect(bound, `${f}.${port}`).toBeDefined();
        for (const m of (COMMERCE_CCP_FAMILIES[f] as Readonly<Record<string, readonly string[]>>)[port] ?? []) {
          expect(typeof (bound![2].prototype as Record<string, unknown>)[m], `${f} ${port}.${m}`).toBe('function');
        }
      }
    }
  });

  it('the controller serves one POST route per family under internal/commerce/ccp', () => {
    expect(Reflect.getMetadata(PATH_METADATA, CcpInternalController)).toBe('internal/commerce/ccp');
    const routes = Object.getOwnPropertyNames(CcpInternalController.prototype)
      .filter((k) => k !== 'constructor')
      .map((k) => Reflect.getMetadata(PATH_METADATA, (CcpInternalController.prototype as unknown as Record<string, object>)[k]!) as string);
    expect(routes.sort()).toEqual([...COMMERCE_CCP_FAMILY_KEYS].sort());
  });
});

describe('a console call', () => {
  it('runs the library method with exactly the decoded arguments and answers the encoded result', async () => {
    const f = fakes();
    const svc = f.get(CommercialChangeRequestService)!;
    svc['get']!.mockResolvedValue({ id: 'cr-1', created_at: new Date('2026-12-16T00:00:00.000Z'), amount_minor: 5n });
    const out = await call(dispatcher(f), 'change-requests', 'service.get', [ACTOR, 'cr-1', CTX]);
    expect(svc['get']).toHaveBeenCalledWith(ACTOR, 'cr-1', CTX);
    expect(out).toEqual({ result: { id: 'cr-1', created_at: { $date: '2026-12-16T00:00:00.000Z' }, amount_minor: { $bigint: '5' } } });
  });

  it('a void method answers { void: true }', async () => {
    const f = fakes();
    f.get(BillingProductsService)!['retry']!.mockResolvedValue(undefined);
    await expect(call(dispatcher(f), 'catalog', 'billingProducts.retry', ['job-1'])).resolves.toEqual({ void: true });
  });

  it('a body that does not match its signed digest is 401', async () => {
    const body = wire('service.get', [ACTOR, 'cr-1', CTX]);
    await expect(dispatcher().call('change-requests', 'f'.repeat(64), body, 'r')).rejects.toMatchObject({ statusCode: 401, code: 'AUTH_REQUIRED' });
  });

  it('an op outside the family list is 400 op_not_allowed (even a real op of another family)', async () => {
    const d = dispatcher();
    for (const [family, op] of [['audit', 'service.get'], ['billing-status', 'billingProducts.retry'], ['usage', 'usage.constructor'], ['apply', 'apply.toString']] as const) {
      await expect(call(d, family, op, [])).rejects.toMatchObject({ statusCode: 400, context: { details: { reason: 'op_not_allowed' } } });
    }
  });

  it('a wrong argument is 400 invalid_argument (actor, context, id, Date, product key), and the method never runs', async () => {
    const f = fakes();
    const d = dispatcher(f);
    const cases: Array<[CommerceCcpFamily, string, unknown[]]> = [
      ['change-requests', 'service.submit', [{ ...ACTOR, extra: 1 }, 'cr-1', CTX]],
      ['change-requests', 'service.submit', [ACTOR, 'cr-1', { ...CTX, platform_tenant_id: 'not-a-uuid' }]],
      ['change-requests', 'service.submit', [ACTOR, '', CTX]],
      ['observability', 'alerts.billingMetrics', ['2026-12-16']],
      ['usage', 'usage.reconcile', ['nope']],
      ['audit', 'audit.list', [[1, 2]]],
    ];
    for (const [family, op, args] of cases) {
      await expect(call(d, family, op, args), `${family} ${op}`).rejects.toMatchObject({ statusCode: 400, context: { details: { reason: 'invalid_argument' } } });
    }
    expect(f.get(CommercialChangeRequestService)!['submit']).not.toHaveBeenCalled();
  });

  it("holds an op to the console's arity: change-requests create never takes the in-process support_extension_decided option", async () => {
    const f = fakes();
    await expect(call(dispatcher(f), 'change-requests', 'service.create', [ACTOR, { action_type: 'X' }, CTX, { support_extension_decided: true }])).rejects.toMatchObject({
      statusCode: 400,
      context: { details: { reason: 'too_many_arguments' } },
    });
    expect(f.get(CommercialChangeRequestService)!['create']).not.toHaveBeenCalled();
  });

  it('a registered refusal answers 200 { error }; anything else propagates (500 here, fail closed on the console)', async () => {
    const f = fakes();
    f.get(CommercialChangeRequestService)!['withdraw']!.mockRejectedValue(new CommercialChangeRequestError('NOT_FOUND', 'no such request', { id: 'cr-9' }));
    const out = (await call(dispatcher(f), 'change-requests', 'service.withdraw', [ACTOR, 'cr-9', CTX])) as { error: { name: string; props: Record<string, unknown> } };
    expect(out.error.name).toBe('CommercialChangeRequestError');
    expect(out.error.props).toEqual({ code: 'NOT_FOUND', details: { id: 'cr-9' } });
    f.get(CommercialChangeRequestService)!['reject']!.mockRejectedValue(new TypeError('boom'));
    await expect(call(dispatcher(f), 'change-requests', 'service.reject', [ACTOR, 'cr-9', { reason: 'no' }, CTX])).rejects.toBeInstanceOf(TypeError);
  });
});

describe('end to end: the platform client over the dispatcher', () => {
  it('a refusal reaches the console as the same class, and a Date argument arrives as a Date', async () => {
    const f = fakes();
    const d = dispatcher(f);
    f.get(CommercialAlertService)!['billingMetrics']!.mockImplementation(async (at: unknown) => ({ at, open: 3n }));
    f.get(CommercialChangeRequestService)!['approve']!.mockRejectedValue(new CommercialChangeRequestError('LAST_OWNER', 'last owner', {}));
    const transport = (family: CommerceCcpFamily) =>
      commerceCcpFamilyClient(
        new CommerceTransport({
          caller: 'platform',
          env: { COMMERCE_S2S_KEY_PLATFORM: 'k'.repeat(32) } as NodeJS.ProcessEnv,
          fetchFn: async (url, init) => {
            const body = JSON.parse(init.body ?? 'null') as unknown;
            const digest = new URL(url).searchParams.get('body_sha256');
            const answer = await d.call(family, digest, body, 'r');
            return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(answer)) as unknown };
          },
        }),
        family,
        CCP_WIRE_ERRORS,
      );
    const at = new Date('2026-12-16T12:00:00.000Z');
    await expect(transport('observability')['alerts']!['billingMetrics']!(at)).resolves.toEqual({ at, open: 3n });
    expect(f.get(CommercialAlertService)!['billingMetrics']!.mock.calls[0]![0]).toBeInstanceOf(Date);
    const refused = await transport('change-requests')['service']!['approve']!(ACTOR, 'cr-1', { step_index: 0 }, CTX).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(CommercialChangeRequestError);
    expect((refused as CommercialChangeRequestError).code).toBe('LAST_OWNER');
  });
});

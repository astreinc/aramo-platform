import { describe, expect, it } from 'vitest';
import { AramoError } from '@aramo/common';

import {
  COMMERCE_CCP_FAMILIES,
  COMMERCE_CCP_FAMILY_KEYS,
  COMMERCE_CCP_PATHS,
  COMMERCE_CCP_TIMEOUT_MS,
  commerceCcpFamilyClient,
  commerceCcpOps,
  commerceCcpPath,
  decodeCommerceCcpCall,
  decodeCommerceCcpError,
  encodeCommerceCcpCall,
  encodeCommerceCcpError,
  type CommerceCcpErrorRegistry,
} from '../lib/console/ccp-contract.js';
import { commerceS2sRouteCallers } from '../lib/s2s/commerce-s2s-routes.js';
import { CommerceTransport, decodeCommerceWire, encodeCommerceWire } from '../lib/subscription/subscription-contract.js';

// COMMERCE-OWNER-1 (LOCKED) S4c / RQ-2 — the platform console contracts: 19 family routes (platform only), 57 ops (S6 added governance.operators), the
// positional-argument envelope, the bigint / bytes wire tags, and typed refusals rebuilt as instances of their class.

class RefusedError extends Error {
  constructor(
    readonly code: 'NOT_FOUND' | 'CONFLICT',
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'RefusedError';
  }
}
class OtherError extends Error {
  constructor() {
    super('other');
    this.name = 'OtherError';
  }
}
const REGISTRY: CommerceCcpErrorRegistry = new Map<string, abstract new (...a: never[]) => Error>([
  ['RefusedError', RefusedError],
  ['AramoError', AramoError],
]);

describe('the console families (RQ-2)', () => {
  it('19 routes, one per CCP controller family, each callable by platform alone', () => {
    expect(COMMERCE_CCP_FAMILY_KEYS).toHaveLength(19);
    expect(COMMERCE_CCP_PATHS).toHaveLength(19);
    for (const f of COMMERCE_CCP_FAMILY_KEYS) {
      expect(commerceCcpPath(f)).toBe(`/internal/commerce/ccp/${f}`);
      expect(commerceS2sRouteCallers(commerceCcpPath(f))).toEqual(['platform']);
    }
  });

  it('57 ops in all (the methods the 19 controllers call), each `<port>.<method>` and unique within its family', () => {
    const all = COMMERCE_CCP_FAMILY_KEYS.flatMap((f) => commerceCcpOps(f));
    expect(all).toHaveLength(57);
    for (const f of COMMERCE_CCP_FAMILY_KEYS) {
      const ops = commerceCcpOps(f);
      expect(new Set(ops).size).toBe(ops.length);
      for (const op of ops) expect(op).toMatch(/^[a-zA-Z]+\.[a-zA-Z]+$/);
    }
    expect(commerceCcpOps('billing')).toEqual(['commands.list', 'inbox.list']);
    expect(COMMERCE_CCP_FAMILIES['change-requests'].service).toContain('approve');
  });

  it('console commands wait up to 30 s', () => {
    expect(COMMERCE_CCP_TIMEOUT_MS).toBe(30_000);
  });
});

describe('the wire', () => {
  it('carries bigints and bytes tagged, and refuses a malformed tag', () => {
    const v = { amount_minor: 12345678901234567890n, bytes: Buffer.from([0, 1, 2, 250]), at: new Date('2026-12-16T00:00:00.000Z') };
    const wire = JSON.parse(JSON.stringify(encodeCommerceWire(v))) as unknown;
    expect(wire).toEqual({ amount_minor: { $bigint: '12345678901234567890' }, bytes: { $bytes: 'AAEC+g==' }, at: { $date: '2026-12-16T00:00:00.000Z' } });
    const back = decodeCommerceWire(wire) as typeof v;
    expect(back.amount_minor).toBe(12345678901234567890n);
    expect(Buffer.isBuffer(back.bytes) && back.bytes.equals(v.bytes)).toBe(true);
    expect(back.at).toEqual(v.at);
    expect(() => decodeCommerceWire({ $bigint: '1.5' })).toThrow();
    expect(() => decodeCommerceWire({ $bytes: 'not base64!' })).toThrow();
  });

  it('keeps a positional undefined (a middle optional argument keeps its default) and drops trailing ones', () => {
    const body = encodeCommerceCcpCall('status.tenantBillingStatus', ['t-1', undefined, { now: new Date(0) }, undefined]);
    expect(body.args).toHaveLength(3);
    const wire = JSON.parse(JSON.stringify(body)) as unknown;
    const call = decodeCommerceCcpCall(wire);
    expect(call?.op).toBe('status.tenantBillingStatus');
    expect(call?.args[0]).toBe('t-1');
    expect(call?.args[1]).toBeUndefined();
    expect(call?.args).toHaveLength(3);
    expect((call?.args[2] as { now: Date }).now).toEqual(new Date(0));
  });

  it('a body that is not a call is null (bad op, extra keys, no args)', () => {
    expect(decodeCommerceCcpCall({ op: 'a.b', args: [], x: 1 })).toBeNull();
    expect(decodeCommerceCcpCall({ op: 'a', args: [] })).toBeNull();
    expect(decodeCommerceCcpCall({ op: 'a.b' })).toBeNull();
    expect(decodeCommerceCcpCall([])).toBeNull();
  });
});

describe('typed refusals', () => {
  it('a registered refusal is rebuilt as an instance of its own class with its fields', () => {
    const e = new RefusedError('CONFLICT', 'already taken', { at: new Date(5), n: 1n });
    const wire = encodeCommerceCcpError(e, REGISTRY);
    expect(wire?.name).toBe('RefusedError');
    const answer = decodeCommerceWire(JSON.parse(JSON.stringify(encodeCommerceWire({ error: wire })))) as { error: unknown };
    const back = decodeCommerceCcpError(answer.error, REGISTRY);
    expect(back).toBeInstanceOf(RefusedError);
    expect(back).toBeInstanceOf(Error);
    const r = back as RefusedError;
    expect([r.code, r.message, r.name]).toEqual(['CONFLICT', 'already taken', 'RefusedError']);
    expect(r.details).toEqual({ at: new Date(5), n: 1n });
  });

  it('an AramoError crosses with its code, status and context', () => {
    const e = new AramoError('ORG_SERVICE_UNAVAILABLE', 'org down', 503, { requestId: 'r-1', details: { reason: 'timeout' } });
    const back = decodeCommerceCcpError(JSON.parse(JSON.stringify(encodeCommerceCcpError(e, REGISTRY))), REGISTRY) as AramoError;
    expect(back).toBeInstanceOf(AramoError);
    expect([back.code, back.statusCode, back.context.details]).toEqual(['ORG_SERVICE_UNAVAILABLE', 503, { reason: 'timeout' }]);
  });

  it('an unregistered error, a subclass, or a non-error is not encoded; an unknown name is not decoded', () => {
    class Sub extends RefusedError {}
    expect(encodeCommerceCcpError(new OtherError(), REGISTRY)).toBeNull();
    expect(encodeCommerceCcpError(new Sub('NOT_FOUND', 'x'), REGISTRY)).toBeNull();
    expect(encodeCommerceCcpError('nope', REGISTRY)).toBeNull();
    expect(decodeCommerceCcpError({ name: 'OtherError', message: 'm', props: {} }, REGISTRY)).toBeNull();
    expect(decodeCommerceCcpError({ name: 'RefusedError', message: 'm' }, REGISTRY)).toBeNull();
  });
});

describe('the family client', () => {
  type Sent = { url: string; body: unknown };
  const env = { COMMERCE_S2S_KEY_PLATFORM: 'k'.repeat(32), COMMERCE_SERVICE_URL: 'http://commerce-service:3007' } as NodeJS.ProcessEnv;
  const client = (answer: (sent: Sent) => { status: number; body: unknown }, sent: Sent[] = []) =>
    commerceCcpFamilyClient(
      new CommerceTransport({
        caller: 'platform',
        env,
        fetchFn: async (url, init) => {
          const s = { url, body: JSON.parse(init.body ?? 'null') as unknown };
          sent.push(s);
          const a = answer(s);
          return { ok: a.status >= 200 && a.status < 300, status: a.status, json: async () => a.body };
        },
      }),
      'billing-status',
      REGISTRY,
    );

  it('posts { op, args } to the family route and returns the decoded result', async () => {
    const sent: Sent[] = [];
    const c = client(() => ({ status: 200, body: { result: { at: { $date: '2026-01-01T00:00:00.000Z' }, total: { $bigint: '7' } } } }), sent);
    const out = await c['status']!['tenantBillingStatus']!('t-1', 'sign');
    expect(out).toEqual({ at: new Date('2026-01-01T00:00:00.000Z'), total: 7n });
    expect(sent[0]?.url.startsWith('http://commerce-service:3007/internal/commerce/ccp/billing-status?body_sha256=')).toBe(true);
    expect(sent[0]?.body).toEqual({ op: 'status.tenantBillingStatus', args: ['t-1', 'sign'] });
  });

  it('a void answer is undefined', async () => {
    const c = client(() => ({ status: 200, body: { void: true } }));
    await expect(c['store']!['priceReconciliation']!('sign')).resolves.toBeUndefined();
  });

  it('a typed refusal is thrown as its own class', async () => {
    const c = client(() => ({ status: 200, body: { error: { name: 'RefusedError', message: 'gone', props: { code: 'NOT_FOUND', details: {} } } } }));
    await expect(c['refundable']!['list']!('t-1', 'sign')).rejects.toBeInstanceOf(RefusedError);
  });

  it('fails closed (503 COMMERCE_SERVICE_UNAVAILABLE) on an unknown refusal, a non-2xx answer or a malformed answer', async () => {
    for (const a of [
      { status: 200, body: { error: { name: 'OtherError', message: 'x', props: {} } } },
      { status: 500, body: { error: 'boom' } },
      { status: 400, body: { code: 'VALIDATION_ERROR' } },
      { status: 200, body: { something: 1 } },
    ]) {
      const c = client(() => a);
      await expect(c['status']!['portalConfigurationStatus']!()).rejects.toMatchObject({ code: 'COMMERCE_SERVICE_UNAVAILABLE', statusCode: 503 });
    }
  });

  it('only the family allow-list is callable', () => {
    const c = client(() => ({ status: 200, body: { void: true } }));
    expect(Object.keys(c).sort()).toEqual(['billingProducts', 'refundable', 'status', 'store']);
    expect(Object.keys(c['status']!).sort()).toEqual(['portalConfigurationStatus', 'tenantBillingStatus']);
  });
});

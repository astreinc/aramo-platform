import { decodeCommerceWire, encodeCommerceWire, type CommerceTransport } from '../subscription/subscription-contract.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-7 / S4c, PO ruling RQ-2 (2026-12-16) — the platform console contracts: ONE signed
// route per CCP controller family (19 routes, caller `platform` only, aramo-commerce-s2s-v1). platform-admin keeps its
// controllers, JWT, roles and scopes; each handler calls a port with the identical signature of the libs/subscription
// service it used in-process, and the port's call travels as
//
//   POST /internal/commerce/ccp/<family>?body_sha256=…   { op: "<port>.<method>", args: [ …positional… ] }
//
//   200 { result: <wire> } | { void: true }               the method's answer (void: it returned nothing)
//   200 { error: { name, message, props } }               a typed CCP refusal the console maps (its error class is
//                                                         rebuilt on the caller with its own fields, so the
//                                                         controllers' `instanceof` mappings are unchanged)
//   400 VALIDATION_ERROR                                  an op outside the family's list, or an argument that fails
//                                                         the op's typed check
//   anything else                                         the caller fails closed (503 COMMERCE_SERVICE_UNAVAILABLE)
//
// Wire: encodeCommerceWire / decodeCommerceWire (Dates, bigints and bytes tagged). A positional `undefined` is carried
// as { $undefined: true } so an optional middle argument keeps its default; trailing undefined arguments are dropped.
// The caller waits up to COMMERCE_CCP_TIMEOUT_MS (console commands may call a billing provider) and never retries.

export const COMMERCE_CCP_PATH_PREFIX = '/internal/commerce/ccp';
/** Console commands call billing providers (refunds, conversions, catalog sync previews): a longer wait than reads. */
export const COMMERCE_CCP_TIMEOUT_MS = 30_000;
/** The Apple review screenshot (up to 8 MB, base64 in the JSON body) rides the catalog family. */
export const COMMERCE_CCP_CATALOG_MAX_BODY = '12mb';

/**
 * Each family's ports and the methods each port may call (the allow-list both sides hold). The op id is
 * `<port>.<method>`; the port names are platform-admin's controller fields.
 */
export const COMMERCE_CCP_FAMILIES = {
  apply: { apply: ['apply'] },
  audit: { audit: ['list'] },
  'billing-adjustments': { adjustments: ['apply', 'resolveRefund', 'view'] },
  'billing-regions': { regions: ['listDetailed'] },
  'billing-status': {
    status: ['portalConfigurationStatus', 'tenantBillingStatus'],
    store: ['priceReconciliation'],
    billingProducts: ['mismatchReport'],
    refundable: ['list'],
  },
  billing: { commands: ['list'], inbox: ['list'] },
  catalog: {
    catalog: ['createDraft', 'readCatalog', 'readVersion', 'renamePlan', 'updateDraft'],
    billingProducts: ['carryForward', 'preview', 'retry', 'status', 'uploadReviewScreenshot'],
  },
  'change-requests': { service: ['approve', 'create', 'get', 'list', 'reject', 'submit', 'withdraw'] },
  'contract-payments': { payments: ['contractPayments'] },
  contracts: { contracts: ['get', 'list'] },
  conversions: { conversions: ['apply', 'view'] },
  finance: { reports: ['outstandingPayments', 'reconciliationReport', 'renewals'] },
  governance: {
    policies: ['createDraft', 'list', 'updateDraft'],
    roster: ['read'],
    exporter: ['export'],
    // S6 (R-13) — the commercial invitation's D9 operator facts (platform-admin no longer reads the store).
    operators: ['isHumanRefActive', 'readOperatorNow', 'recordAttestation'],
  },
  observability: { alerts: ['approvalMetrics', 'billingMetrics', 'list'] },
  'refund-report': { refunds: ['list'] },
  revenue: { revenue: ['revenue'] },
  subscriptions: { reads: ['listWorkbench', 'tenantOverview'] },
  'support-extension': { service: ['overview', 'request'] },
  usage: { usage: ['listPeriods', 'reconcile'] },
} as const satisfies Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;

export type CommerceCcpFamily = keyof typeof COMMERCE_CCP_FAMILIES;
export const COMMERCE_CCP_FAMILY_KEYS = Object.keys(COMMERCE_CCP_FAMILIES) as CommerceCcpFamily[];

/** The route of a family. */
export function commerceCcpPath(family: CommerceCcpFamily): string {
  return `${COMMERCE_CCP_PATH_PREFIX}/${family}`;
}

/** Every console route (19). */
export const COMMERCE_CCP_PATHS: readonly string[] = COMMERCE_CCP_FAMILY_KEYS.map(commerceCcpPath);

/** The op ids a family allows (`<port>.<method>`). */
export function commerceCcpOps(family: CommerceCcpFamily): string[] {
  const ports = COMMERCE_CCP_FAMILIES[family] as Readonly<Record<string, readonly string[]>>;
  return Object.entries(ports).flatMap(([port, methods]) => methods.map((m) => `${port}.${m}`));
}

// ── the argument and answer envelopes ─────────────────────────────────────────────────────────────

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const UNDEFINED = '$undefined';
const OP = /^[a-zA-Z]{1,40}\.[a-zA-Z]{1,40}$/;

/** The request body of one call (encoded; the digest is taken over exactly this). */
export function encodeCommerceCcpCall(op: string, args: readonly unknown[]): { op: string; args: unknown[] } {
  let n = args.length;
  while (n > 0 && args[n - 1] === undefined) n -= 1;
  return { op, args: args.slice(0, n).map((a) => (a === undefined ? { [UNDEFINED]: true } : encodeCommerceWire(a))) };
}

/** The server's reading of a call body (null: not a call). A malformed tag throws. */
export function decodeCommerceCcpCall(body: unknown): { op: string; args: unknown[] } | null {
  if (!isObj(body) || typeof body['op'] !== 'string' || !OP.test(body['op']) || !Array.isArray(body['args'])) return null;
  if (Object.keys(body).some((k) => k !== 'op' && k !== 'args')) return null;
  const args = (body['args'] as unknown[]).map((a) =>
    isObj(a) && Object.keys(a).length === 1 && a[UNDEFINED] === true ? undefined : decodeCommerceWire(a),
  );
  return { op: body['op'], args };
}

/** The error classes the console maps, by name (each side holds the same list: libs/subscription CCP_WIRE_ERRORS). */
export type CommerceCcpErrorClass = abstract new (...args: never[]) => Error;
export type CommerceCcpErrorRegistry = ReadonlyMap<string, CommerceCcpErrorClass>;

export interface CommerceCcpWireError {
  name: string;
  message: string;
  props: Obj;
}

/**
 * A typed refusal as it crosses (null: not a registered class — the server answers 500 and the caller fails closed).
 * The props are raw: the server encodes its whole answer once (encodeCommerceWire).
 */
export function encodeCommerceCcpError(e: unknown, registry: CommerceCcpErrorRegistry): CommerceCcpWireError | null {
  if (!(e instanceof Error)) return null;
  const cls = registry.get(e.name);
  if (cls === undefined || Object.getPrototypeOf(e) !== cls.prototype) return null;
  const props: Obj = {};
  for (const [k, v] of Object.entries(e)) if (k !== 'name' && k !== 'message' && k !== 'stack') props[k] = v;
  return { name: e.name, message: e.message, props };
}

/**
 * Rebuilds the refusal as an instance of its own class (its constructor is not re-run: the fields are the server's).
 * `wire` is the ALREADY-DECODED answer field (the transport decodes the whole answer once).
 */
export function decodeCommerceCcpError(wire: unknown, registry: CommerceCcpErrorRegistry): Error | null {
  if (!isObj(wire) || typeof wire['name'] !== 'string' || typeof wire['message'] !== 'string' || !isObj(wire['props'])) return null;
  const cls = registry.get(wire['name']);
  if (cls === undefined) return null;
  const props = wire['props'];
  const e = Object.create(cls.prototype) as Error;
  Object.defineProperty(e, 'message', { value: wire['message'], enumerable: false, writable: true, configurable: true });
  Object.defineProperty(e, 'stack', { value: `${wire['name']}: ${wire['message']}\n    (raised by commerce-service)`, enumerable: false, writable: true, configurable: true });
  Object.assign(e, props, { name: wire['name'] });
  return e;
}

// ── the caller ────────────────────────────────────────────────────────────────────────────────────

/**
 * One family's client: an object with one method per allowed op, grouped by port (`client.<port>.<method>(…args)`).
 * The platform console types each port as `Pick<LibraryService, methods>`; the identical signatures are pinned by the
 * platform-admin port spec.
 */
export function commerceCcpFamilyClient(
  transport: CommerceTransport,
  family: CommerceCcpFamily,
  registry: CommerceCcpErrorRegistry,
): Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>> {
  const path = commerceCcpPath(family);
  const ports = COMMERCE_CCP_FAMILIES[family] as Readonly<Record<string, readonly string[]>>;
  const out: Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>> = {};
  for (const [port, methods] of Object.entries(ports)) {
    const p: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
    for (const method of methods) {
      const op = `${port}.${method}`;
      p[method] = async (...args: unknown[]) => {
        const answer = await transport.command(path, encodeCommerceCcpCall(op, args), (x) => 'result' in x || x['void'] === true || isObj(x['error']));
        if ('result' in answer) return answer['result'];
        if (answer['void'] === true) return undefined;
        const e = decodeCommerceCcpError(answer['error'], registry);
        if (e === null) throw transport.fail('ccp_unknown_error');
        throw e;
      };
    }
    out[port] = p;
  }
  return out;
}

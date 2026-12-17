import { Injectable } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import {
  BILLABLE_PRODUCT_KEYS,
  COMMERCE_CCP_FAMILIES,
  COMMERCE_UUID_RE,
  commerceS2sBodyDigest,
  decodeCommerceCcpCall,
  encodeCommerceCcpError,
  encodeCommerceWire,
  type CommerceCcpFamily,
  CCP_WIRE_ERRORS,
} from '@aramo/commerce-contracts';
import { BillingCommandService, BillingFinanceReportService, BillingProductsService, BillingRevenueReportService, BillingStatusReadService, BillingWebhookInboxService, CommercialAlertService, CommercialApplyService, CommercialAuditExportService, CommercialAuditRepository, CommercialBillingAdjustmentService, CommercialBillingRegionReadService, CommercialCatalogService, CommercialChangeRequestService, CommercialConversionService, CommercialOperatorRepository, CommercialOperatorRosterService, CommercialPolicyGovernanceService, CommercialRefundReportService, CommercialSubscriptionReadService, ContractPaymentReadService, ContractRepository, RefundablePaymentsService, StoreBillingService, SupportExtensionService, UsageRollupService } from '@aramo/subscription';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) S4c / R-7, PO ruling RQ-2 — the server side of the platform console contracts.
// One call = one op of one family: the body digest is checked (body_sha256 over the encoded body), the op must be on
// the family's allow-list (@aramo/commerce-contracts COMMERCE_CCP_FAMILIES; this table must cover it exactly — the
// contract spec pins the parity), every argument passes its op's typed check, then the libs/subscription method runs
// with exactly those arguments. A refusal of a registered class (CCP_WIRE_ERRORS) is answered 200 { error }; anything
// else propagates (500 here, fail closed on the console).
//
// The checks are the wire's: the kind of each positional argument (the operator's actor and call context, ids, plain
// objects, Dates, product keys, the review screenshot's bytes). platform-admin validated every field of the operator's
// request with its DTOs before calling; each service keeps its own input checks (its typed refusals cross unchanged).
// An op whose library method has an internal-only parameter is held to the console's arity (change-requests create
// takes 3 arguments: `support_extension_decided` is SupportExtensionService's, in-process, never the wire's).

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date) && !(v instanceof Uint8Array);
const str = (max: number) => (v: unknown): boolean => typeof v === 'string' && v.length > 0 && v.length <= max;
const exactKeys = (o: Obj, keys: readonly string[]): boolean => Object.keys(o).every((k) => keys.includes(k));

type Check = (v: unknown) => boolean;
const opt = (c: Check): Check => (v) => v === undefined || c(v);

/** The operator: platform-admin's actorOf(auth) — user id, token actor kind, server-resolved scopes. */
const ACTOR: Check = (v) =>
  isObj(v) &&
  exactKeys(v, ['user_id', 'actor_kind', 'scopes']) &&
  str(128)(v['user_id']) &&
  str(64)(v['actor_kind']) &&
  Array.isArray(v['scopes']) &&
  v['scopes'].length <= 512 &&
  v['scopes'].every((s) => str(128)(s));
/** The call context: the platform tenant and the console request's correlation id. */
const CTX: Check = (v) =>
  isObj(v) && exactKeys(v, ['platform_tenant_id', 'correlation_id']) && typeof v['platform_tenant_id'] === 'string' && COMMERCE_UUID_RE.test(v['platform_tenant_id']) && str(256)(v['correlation_id']);
const ID: Check = str(128);
const OBJ: Check = isObj;
const DATE: Check = (v) => v instanceof Date && !Number.isNaN(v.getTime());
const PRODUCT: Check = (v) => typeof v === 'string' && (BILLABLE_PRODUCT_KEYS as readonly string[]).includes(v);
/** A product key the service itself refuses typed (ProductContextError): any string, or absent. */
const PRODUCT_RAW: Check = (v) => v === undefined || v === null || str(64)(v);
/** A D9 attestation recorded by an invitation: the new user, the human reference, PLATFORM_OWNER, the inviter, when. */
const ATTESTATION: Check = (v) =>
  isObj(v) &&
  exactKeys(v, ['user_id', 'human_ref_hash', 'method', 'attested_by', 'attested_at', 'correlation_id']) &&
  str(128)(v['user_id']) &&
  typeof v['human_ref_hash'] === 'string' &&
  /^[0-9a-f]{64}$/.test(v['human_ref_hash']) &&
  v['method'] === 'PLATFORM_OWNER' &&
  str(128)(v['attested_by']) &&
  DATE(v['attested_at']) &&
  str(256)(v['correlation_id']);
const ARRAY: Check = (v) => Array.isArray(v) && v.length <= 64;
const SCREENSHOT: Check = (v) =>
  isObj(v) &&
  exactKeys(v, ['plan_id', 'file_name', 'content_type', 'bytes', 'created_by']) &&
  ID(v['plan_id']) &&
  str(256)(v['file_name']) &&
  str(128)(v['content_type']) &&
  str(128)(v['created_by']) &&
  Buffer.isBuffer(v['bytes']);

/** Each op's positional argument checks (its arity is the list's length). */
const OPS: Readonly<Record<CommerceCcpFamily, Readonly<Record<string, readonly Check[]>>>> = {
  apply: { 'apply.apply': [ACTOR, ID, CTX] },
  audit: { 'audit.list': [OBJ] },
  'billing-adjustments': {
    'adjustments.apply': [ACTOR, ID, CTX],
    'adjustments.resolveRefund': [ACTOR, ID, CTX],
    'adjustments.view': [ID],
  },
  'billing-regions': { 'regions.listDetailed': [] },
  'billing-status': {
    'status.portalConfigurationStatus': [opt(OBJ)],
    'status.tenantBillingStatus': [ID, PRODUCT_RAW, opt(OBJ)],
    'store.priceReconciliation': [PRODUCT],
    'billingProducts.mismatchReport': [],
    'refundable.list': [ID, PRODUCT_RAW, opt(OBJ)],
  },
  billing: { 'commands.list': [OBJ], 'inbox.list': [OBJ] },
  catalog: {
    'catalog.createDraft': [ACTOR, ID, OBJ, CTX],
    'catalog.readCatalog': [opt(DATE)],
    'catalog.readVersion': [ID, opt(DATE)],
    'catalog.renamePlan': [ACTOR, ID, OBJ, CTX],
    'catalog.updateDraft': [ACTOR, ID, OBJ, CTX],
    'billingProducts.carryForward': [ID],
    'billingProducts.preview': [ID, ARRAY],
    'billingProducts.retry': [ID],
    'billingProducts.status': [ID],
    'billingProducts.uploadReviewScreenshot': [SCREENSHOT],
  },
  'change-requests': {
    'service.approve': [ACTOR, ID, OBJ, CTX],
    'service.create': [ACTOR, OBJ, CTX],
    'service.get': [ACTOR, ID, CTX],
    'service.list': [ACTOR, OBJ, CTX],
    'service.reject': [ACTOR, ID, OBJ, CTX],
    'service.submit': [ACTOR, ID, CTX],
    'service.withdraw': [ACTOR, ID, CTX],
  },
  'contract-payments': { 'payments.contractPayments': [ID, opt(DATE)] },
  contracts: { 'contracts.get': [ID], 'contracts.list': [opt(OBJ)] },
  conversions: { 'conversions.apply': [ACTOR, ID, CTX], 'conversions.view': [ID] },
  finance: {
    'reports.outstandingPayments': [opt(OBJ)],
    'reports.reconciliationReport': [opt(OBJ)],
    'reports.renewals': [opt(OBJ)],
  },
  governance: {
    'policies.createDraft': [ACTOR, OBJ, CTX],
    'policies.list': [ACTOR, CTX],
    'policies.updateDraft': [ACTOR, ID, OBJ, CTX],
    'roster.read': [ID],
    'exporter.export': [ACTOR, OBJ, CTX, opt(DATE)],
    // S6 (R-13) — platform-admin's commercial invitation (D9): the inviter's live facts, the human reference, the attestation.
    'operators.isHumanRefActive': [str(64)],
    'operators.readOperatorNow': [ID, ID],
    'operators.recordAttestation': [ATTESTATION],
  },
  observability: {
    'alerts.approvalMetrics': [DATE],
    'alerts.billingMetrics': [DATE],
    'alerts.list': [str(64), OBJ],
  },
  'refund-report': { 'refunds.list': [OBJ] },
  revenue: { 'revenue.revenue': [opt(OBJ)] },
  subscriptions: { 'reads.listWorkbench': [opt(OBJ)], 'reads.tenantOverview': [ID, opt(OBJ)] },
  'support-extension': { 'service.overview': [ID, opt(str(64))], 'service.request': [ACTOR, OBJ, CTX] },
  usage: { 'usage.listPeriods': [OBJ, opt(DATE)], 'usage.reconcile': [PRODUCT, opt(DATE)] },
};

/** The op table's shape, for the contract spec (family → op ids). */
export const CCP_SERVER_OPS: Readonly<Record<CommerceCcpFamily, readonly string[]>> = Object.fromEntries(
  Object.entries(OPS).map(([f, ops]) => [f, Object.keys(ops)]),
) as unknown as Record<CommerceCcpFamily, readonly string[]>;

function invalid(requestId: string, reason: string, extra: Obj = {}): AramoError {
  return new AramoError('VALIDATION_ERROR', 'the console call is not valid', 400, { requestId, details: { reason, ...extra } });
}

@Injectable()
export class CcpDispatcher {
  private readonly ports: Readonly<Record<CommerceCcpFamily, Readonly<Record<string, object>>>>;

  constructor(
    apply: CommercialApplyService,
    audit: CommercialAuditRepository,
    adjustments: CommercialBillingAdjustmentService,
    regions: CommercialBillingRegionReadService,
    status: BillingStatusReadService,
    store: StoreBillingService,
    billingProducts: BillingProductsService,
    refundable: RefundablePaymentsService,
    commands: BillingCommandService,
    inbox: BillingWebhookInboxService,
    catalog: CommercialCatalogService,
    changeRequests: CommercialChangeRequestService,
    payments: ContractPaymentReadService,
    contracts: ContractRepository,
    conversions: CommercialConversionService,
    reports: BillingFinanceReportService,
    policies: CommercialPolicyGovernanceService,
    roster: CommercialOperatorRosterService,
    operators: CommercialOperatorRepository,
    exporter: CommercialAuditExportService,
    alerts: CommercialAlertService,
    refunds: CommercialRefundReportService,
    revenue: BillingRevenueReportService,
    reads: CommercialSubscriptionReadService,
    extensions: SupportExtensionService,
    usage: UsageRollupService,
  ) {
    this.ports = {
      apply: { apply },
      audit: { audit },
      'billing-adjustments': { adjustments },
      'billing-regions': { regions },
      'billing-status': { status, store, billingProducts, refundable },
      billing: { commands, inbox },
      catalog: { catalog, billingProducts },
      'change-requests': { service: changeRequests },
      'contract-payments': { payments },
      contracts: { contracts },
      conversions: { conversions },
      finance: { reports },
      governance: { policies, roster, exporter, operators },
      observability: { alerts },
      'refund-report': { refunds },
      revenue: { revenue },
      subscriptions: { reads },
      'support-extension': { service: extensions },
      usage: { usage },
    };
  }

  /** One console call: digest, allow-list, typed checks, the library method, the wire answer. */
  async call(family: CommerceCcpFamily, digest: unknown, raw: unknown, requestId: string): Promise<unknown> {
    if (typeof digest !== 'string' || digest !== commerceS2sBodyDigest(raw)) {
      throw new AramoError('AUTH_REQUIRED', 'commerce service request body does not match its signature', 401, { requestId, details: { reason: 'body_digest_mismatch' } });
    }
    let decoded: { op: string; args: unknown[] } | null;
    try {
      decoded = decodeCommerceCcpCall(raw);
    } catch {
      throw invalid(requestId, 'invalid_body');
    }
    if (decoded === null) throw invalid(requestId, 'invalid_body');
    const call = decoded;
    const allowed = COMMERCE_CCP_FAMILIES[family] as Readonly<Record<string, readonly string[]>>;
    const [port, method] = call.op.split('.') as [string, string];
    const checks = OPS[family][call.op];
    if (checks === undefined || !(allowed[port] ?? []).includes(method)) throw invalid(requestId, 'op_not_allowed', { op: call.op });
    if (call.args.length > checks.length) throw invalid(requestId, 'too_many_arguments', { op: call.op });
    checks.forEach((check, i) => {
      if (!check(call.args[i])) throw invalid(requestId, 'invalid_argument', { op: call.op, position: i });
    });
    const target = this.ports[family][port] as Record<string, (...a: unknown[]) => Promise<unknown>>;
    try {
      const result = await target[method]!.apply(target, call.args);
      return result === undefined ? { void: true } : encodeCommerceWire({ result });
    } catch (e) {
      const wire = encodeCommerceCcpError(e, CCP_WIRE_ERRORS);
      if (wire === null) throw e;
      return encodeCommerceWire({ error: wire });
    }
  }
}

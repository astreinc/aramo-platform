import { Global, Logger, Module, type Provider } from '@nestjs/common';
import {
  COMMERCE_CCP_FAMILIES,
  COMMERCE_CCP_FAMILY_KEYS,
  COMMERCE_CCP_TIMEOUT_MS,
  COMMERCE_S2S_CALLER,
  CommerceTransport,
  commerceCcpFamilyClient,
  type CommerceCcpFamily,
  type CommerceS2sCaller,
} from '@aramo/commerce-contracts';
import {
  CCP_WIRE_ERRORS,
  type BillingCommandService,
  type BillingFinanceReportService,
  type BillingProductsService,
  type BillingRevenueReportService,
  type BillingStatusReadService,
  type BillingWebhookInboxService,
  type CommercialAlertService,
  type CommercialApplyService,
  type CommercialAuditExportService,
  type CommercialAuditRepository,
  type CommercialBillingAdjustmentService,
  type CommercialBillingRegionReadService,
  type CommercialCatalogService,
  type CommercialChangeRequestService,
  type CommercialConversionService,
  type CommercialOperatorRosterService,
  type CommercialPolicyGovernanceService,
  type CommercialRefundReportService,
  type CommercialSubscriptionReadService,
  type ContractPaymentReadService,
  type ContractRepository,
  type RefundablePaymentsService,
  type StoreBillingService,
  type SupportExtensionService,
  type UsageRollupService,
} from '@aramo/subscription';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) S4c / R-7, PO ruling RQ-2 — the commercial control plane's services are
// commerce-service's: each CCP controller field is a port with the IDENTICAL signature of the libs/subscription
// method it called in-process (`Pick<Service, methods>`, the methods of COMMERCE_CCP_FAMILIES), bound to the family's
// signed client (aramo-commerce-s2s-v1, caller `platform`, COMMERCE_CCP_TIMEOUT_MS, never retried, fail closed 503
// COMMERCE_SERVICE_UNAVAILABLE). The controllers, their JWT, roles, scopes, DTOs and error mappings are unchanged: a
// typed refusal crosses as an instance of its own class (CCP_WIRE_ERRORS).

export type CcpApplyPort = Pick<CommercialApplyService, 'apply'>;
export type CcpAuditPort = Pick<CommercialAuditRepository, 'list'>;
export type CcpBillingAdjustmentsPort = Pick<CommercialBillingAdjustmentService, 'apply' | 'resolveRefund' | 'view'>;
export type CcpBillingRegionsPort = Pick<CommercialBillingRegionReadService, 'listDetailed'>;
export type CcpBillingStatusPort = Pick<BillingStatusReadService, 'portalConfigurationStatus' | 'tenantBillingStatus'>;
export type CcpStorePricesPort = Pick<StoreBillingService, 'priceReconciliation'>;
export type CcpBillingProductsReportPort = Pick<BillingProductsService, 'mismatchReport'>;
export type CcpRefundablePort = Pick<RefundablePaymentsService, 'list'>;
export type CcpBillingCommandsPort = Pick<BillingCommandService, 'list'>;
export type CcpWebhookInboxPort = Pick<BillingWebhookInboxService, 'list'>;
export type CcpCatalogPort = Pick<CommercialCatalogService, 'createDraft' | 'readCatalog' | 'readVersion' | 'renamePlan' | 'updateDraft'>;
export type CcpBillingProductsPort = Pick<BillingProductsService, 'carryForward' | 'preview' | 'retry' | 'status' | 'uploadReviewScreenshot'>;
export type CcpChangeRequestsPort = Pick<CommercialChangeRequestService, 'approve' | 'create' | 'get' | 'list' | 'reject' | 'submit' | 'withdraw'>;
export type CcpContractPaymentsPort = Pick<ContractPaymentReadService, 'contractPayments'>;
export type CcpContractsPort = Pick<ContractRepository, 'get' | 'list'>;
export type CcpConversionsPort = Pick<CommercialConversionService, 'apply' | 'view'>;
export type CcpFinancePort = Pick<BillingFinanceReportService, 'outstandingPayments' | 'reconciliationReport' | 'renewals'>;
export type CcpPoliciesPort = Pick<CommercialPolicyGovernanceService, 'createDraft' | 'list' | 'updateDraft'>;
export type CcpRosterPort = Pick<CommercialOperatorRosterService, 'read'>;
export type CcpAuditExportPort = Pick<CommercialAuditExportService, 'export'>;
export type CcpAlertsPort = Pick<CommercialAlertService, 'approvalMetrics' | 'billingMetrics' | 'list'>;
export type CcpRefundReportPort = Pick<CommercialRefundReportService, 'list'>;
export type CcpRevenuePort = Pick<BillingRevenueReportService, 'revenue'>;
export type CcpSubscriptionsPort = Pick<CommercialSubscriptionReadService, 'listWorkbench' | 'tenantOverview'>;
export type CcpSupportExtensionPort = Pick<SupportExtensionService, 'overview' | 'request'>;
export type CcpUsagePort = Pick<UsageRollupService, 'listPeriods' | 'reconcile'>;

const token = (name: string): symbol => Symbol.for(`aramo.platform.ccp.${name}`);

export const CCP_APPLY = token('apply');
export const CCP_AUDIT = token('audit');
export const CCP_BILLING_ADJUSTMENTS = token('billing-adjustments');
export const CCP_BILLING_REGIONS = token('billing-regions');
export const CCP_BILLING_STATUS = token('billing-status');
export const CCP_STORE_PRICES = token('store-prices');
export const CCP_BILLING_PRODUCTS_REPORT = token('billing-products-report');
export const CCP_REFUNDABLE = token('refundable');
export const CCP_BILLING_COMMANDS = token('billing-commands');
export const CCP_WEBHOOK_INBOX = token('webhook-inbox');
export const CCP_CATALOG = token('catalog');
export const CCP_BILLING_PRODUCTS = token('billing-products');
export const CCP_CHANGE_REQUESTS = token('change-requests');
export const CCP_CONTRACT_PAYMENTS = token('contract-payments');
export const CCP_CONTRACTS = token('contracts');
export const CCP_CONVERSIONS = token('conversions');
export const CCP_FINANCE = token('finance');
export const CCP_POLICIES = token('policies');
export const CCP_ROSTER = token('roster');
export const CCP_AUDIT_EXPORT = token('audit-export');
export const CCP_ALERTS = token('alerts');
export const CCP_REFUND_REPORT = token('refund-report');
export const CCP_REVENUE = token('revenue');
export const CCP_SUBSCRIPTIONS = token('subscriptions');
export const CCP_SUPPORT_EXTENSION = token('support-extension');
export const CCP_USAGE = token('usage');

/** Each port token → its family and the port name in COMMERCE_CCP_FAMILIES (the port spec pins the coverage). */
export const CCP_PORT_BINDINGS: ReadonlyArray<readonly [symbol, CommerceCcpFamily, string]> = [
  [CCP_APPLY, 'apply', 'apply'],
  [CCP_AUDIT, 'audit', 'audit'],
  [CCP_BILLING_ADJUSTMENTS, 'billing-adjustments', 'adjustments'],
  [CCP_BILLING_REGIONS, 'billing-regions', 'regions'],
  [CCP_BILLING_STATUS, 'billing-status', 'status'],
  [CCP_STORE_PRICES, 'billing-status', 'store'],
  [CCP_BILLING_PRODUCTS_REPORT, 'billing-status', 'billingProducts'],
  [CCP_REFUNDABLE, 'billing-status', 'refundable'],
  [CCP_BILLING_COMMANDS, 'billing', 'commands'],
  [CCP_WEBHOOK_INBOX, 'billing', 'inbox'],
  [CCP_CATALOG, 'catalog', 'catalog'],
  [CCP_BILLING_PRODUCTS, 'catalog', 'billingProducts'],
  [CCP_CHANGE_REQUESTS, 'change-requests', 'service'],
  [CCP_CONTRACT_PAYMENTS, 'contract-payments', 'payments'],
  [CCP_CONTRACTS, 'contracts', 'contracts'],
  [CCP_CONVERSIONS, 'conversions', 'conversions'],
  [CCP_FINANCE, 'finance', 'reports'],
  [CCP_POLICIES, 'governance', 'policies'],
  [CCP_ROSTER, 'governance', 'roster'],
  [CCP_AUDIT_EXPORT, 'governance', 'exporter'],
  [CCP_ALERTS, 'observability', 'alerts'],
  [CCP_REFUND_REPORT, 'refund-report', 'refunds'],
  [CCP_REVENUE, 'revenue', 'revenue'],
  [CCP_SUBSCRIPTIONS, 'subscriptions', 'reads'],
  [CCP_SUPPORT_EXTENSION, 'support-extension', 'service'],
  [CCP_USAGE, 'usage', 'usage'],
];

const CCP_TRANSPORT = Symbol.for('aramo.platform.ccp.Transport');
const CCP_CLIENTS = Symbol.for('aramo.platform.ccp.Clients');

type FamilyClients = Record<CommerceCcpFamily, Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>>>;

/** The family clients of one transport (exported for the port spec). */
export function ccpFamilyClients(transport: CommerceTransport): FamilyClients {
  return Object.fromEntries(COMMERCE_CCP_FAMILY_KEYS.map((f) => [f, commerceCcpFamilyClient(transport, f, CCP_WIRE_ERRORS)])) as FamilyClients;
}

const portProviders: Provider[] = CCP_PORT_BINDINGS.map(([provide, family, port]) => ({
  provide,
  useFactory: (clients: FamilyClients) => {
    const p = clients[family][port];
    if (p === undefined || !(port in (COMMERCE_CCP_FAMILIES[family] as object))) throw new Error(`CCP port ${family}.${port} is not a console contract port`);
    return p;
  },
  inject: [CCP_CLIENTS],
}));

@Global()
@Module({
  providers: [
    {
      provide: CCP_TRANSPORT,
      useFactory: (caller: CommerceS2sCaller | undefined) =>
        new CommerceTransport({
          ...(caller === undefined ? {} : { caller }),
          timeoutMs: COMMERCE_CCP_TIMEOUT_MS,
          onFailure: (reason) => new Logger('CommerceConsole').warn(`commerce console call refused (fail closed): ${reason}`),
        }),
      inject: [{ token: COMMERCE_S2S_CALLER, optional: true }],
    },
    { provide: CCP_CLIENTS, useFactory: ccpFamilyClients, inject: [CCP_TRANSPORT] },
    ...portProviders,
  ],
  exports: CCP_PORT_BINDINGS.map(([t]) => t),
})
export class CommerceCcpModule {}

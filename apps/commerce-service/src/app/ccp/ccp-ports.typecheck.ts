// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 / S6 — compile-time pin: every libs/subscription service still satisfies the
// explicit console port written in @aramo/commerce-contracts (ccp-ports.ts). A signature drift on either side fails the
// commerce-service typecheck. Types only; nothing here runs.
import type {
  CcpAlertsPort,
  CcpApplyPort,
  CcpAuditExportPort,
  CcpAuditPort,
  CcpBillingAdjustmentsPort,
  CcpBillingCommandsPort,
  CcpBillingProductsPort,
  CcpBillingProductsReportPort,
  CcpBillingRegionsPort,
  CcpBillingStatusPort,
  CcpCatalogPort,
  CcpChangeRequestsPort,
  CcpContractPaymentsPort,
  CcpContractsPort,
  CcpConversionsPort,
  CcpFinancePort,
  CcpOperatorsPort,
  CcpPoliciesPort,
  CcpRefundReportPort,
  CcpRefundablePort,
  CcpRevenuePort,
  CcpRosterPort,
  CcpStorePricesPort,
  CcpSubscriptionsPort,
  CcpSupportExtensionPort,
  CcpUsagePort,
  CcpWebhookInboxPort,
} from '@aramo/commerce-contracts';
import type {
  BillingCommandService,
  BillingFinanceReportService,
  BillingProductsService,
  BillingRevenueReportService,
  BillingStatusReadService,
  BillingWebhookInboxService,
  CommercialAlertService,
  CommercialApplyService,
  CommercialAuditExportService,
  CommercialAuditRepository,
  CommercialBillingAdjustmentService,
  CommercialBillingRegionReadService,
  CommercialCatalogService,
  CommercialChangeRequestService,
  CommercialConversionService,
  CommercialOperatorRepository,
  CommercialOperatorRosterService,
  CommercialPolicyGovernanceService,
  CommercialRefundReportService,
  CommercialSubscriptionReadService,
  ContractPaymentReadService,
  ContractRepository,
  RefundablePaymentsService,
  StoreBillingService,
  SupportExtensionService,
  UsageRollupService,
} from '@aramo/subscription';

type Satisfies<Impl extends Port, Port> = Impl extends Port ? true : never;

export type CcpApplyPortSatisfied = Satisfies<Pick<CommercialApplyService, 'apply'>, CcpApplyPort>;
export type CcpAuditPortSatisfied = Satisfies<Pick<CommercialAuditRepository, 'list'>, CcpAuditPort>;
export type CcpBillingAdjustmentsPortSatisfied = Satisfies<Pick<CommercialBillingAdjustmentService, 'apply' | 'resolveRefund' | 'view'>, CcpBillingAdjustmentsPort>;
export type CcpBillingRegionsPortSatisfied = Satisfies<Pick<CommercialBillingRegionReadService, 'listDetailed'>, CcpBillingRegionsPort>;
export type CcpBillingStatusPortSatisfied = Satisfies<Pick<BillingStatusReadService, 'portalConfigurationStatus' | 'tenantBillingStatus'>, CcpBillingStatusPort>;
export type CcpStorePricesPortSatisfied = Satisfies<Pick<StoreBillingService, 'priceReconciliation'>, CcpStorePricesPort>;
export type CcpBillingProductsReportPortSatisfied = Satisfies<Pick<BillingProductsService, 'mismatchReport'>, CcpBillingProductsReportPort>;
export type CcpRefundablePortSatisfied = Satisfies<Pick<RefundablePaymentsService, 'list'>, CcpRefundablePort>;
export type CcpBillingCommandsPortSatisfied = Satisfies<Pick<BillingCommandService, 'list'>, CcpBillingCommandsPort>;
export type CcpWebhookInboxPortSatisfied = Satisfies<Pick<BillingWebhookInboxService, 'list'>, CcpWebhookInboxPort>;
export type CcpCatalogPortSatisfied = Satisfies<Pick<CommercialCatalogService, 'createDraft' | 'readCatalog' | 'readVersion' | 'renamePlan' | 'updateDraft'>, CcpCatalogPort>;
export type CcpBillingProductsPortSatisfied = Satisfies<Pick<BillingProductsService, 'carryForward' | 'preview' | 'retry' | 'status' | 'uploadReviewScreenshot'>, CcpBillingProductsPort>;
export type CcpChangeRequestsPortSatisfied = Satisfies<Pick<CommercialChangeRequestService, 'approve' | 'create' | 'get' | 'list' | 'reject' | 'submit' | 'withdraw'>, CcpChangeRequestsPort>;
export type CcpContractPaymentsPortSatisfied = Satisfies<Pick<ContractPaymentReadService, 'contractPayments'>, CcpContractPaymentsPort>;
export type CcpContractsPortSatisfied = Satisfies<Pick<ContractRepository, 'get' | 'list'>, CcpContractsPort>;
export type CcpConversionsPortSatisfied = Satisfies<Pick<CommercialConversionService, 'apply' | 'view'>, CcpConversionsPort>;
export type CcpFinancePortSatisfied = Satisfies<Pick<BillingFinanceReportService, 'outstandingPayments' | 'reconciliationReport' | 'renewals'>, CcpFinancePort>;
export type CcpPoliciesPortSatisfied = Satisfies<Pick<CommercialPolicyGovernanceService, 'createDraft' | 'list' | 'updateDraft'>, CcpPoliciesPort>;
export type CcpRosterPortSatisfied = Satisfies<Pick<CommercialOperatorRosterService, 'read'>, CcpRosterPort>;
export type CcpAuditExportPortSatisfied = Satisfies<Pick<CommercialAuditExportService, 'export'>, CcpAuditExportPort>;
export type CcpAlertsPortSatisfied = Satisfies<Pick<CommercialAlertService, 'approvalMetrics' | 'billingMetrics' | 'list'>, CcpAlertsPort>;
export type CcpRefundReportPortSatisfied = Satisfies<Pick<CommercialRefundReportService, 'list'>, CcpRefundReportPort>;
export type CcpRevenuePortSatisfied = Satisfies<Pick<BillingRevenueReportService, 'revenue'>, CcpRevenuePort>;
export type CcpSubscriptionsPortSatisfied = Satisfies<Pick<CommercialSubscriptionReadService, 'listWorkbench' | 'tenantOverview'>, CcpSubscriptionsPort>;
export type CcpSupportExtensionPortSatisfied = Satisfies<Pick<SupportExtensionService, 'overview' | 'request'>, CcpSupportExtensionPort>;
export type CcpUsagePortSatisfied = Satisfies<Pick<UsageRollupService, 'listPeriods' | 'reconcile'>, CcpUsagePort>;
export type CcpOperatorsPortSatisfied = Satisfies<Pick<CommercialOperatorRepository, 'isHumanRefActive' | 'readOperatorNow' | 'recordAttestation'>, CcpOperatorsPort>;

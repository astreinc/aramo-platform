// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 / S6 — the platform console's commerce ports, written out explicitly (they
// were `Pick<Service, methods>` of the libs/subscription services in S4c). platform-admin binds each to its family's
// signed client (COMMERCE_CCP_FAMILIES); commerce-service's CcpDispatcher serves them from the services, and its
// ccp-ports.typecheck.ts pins that every service still satisfies its port (a signature drift fails the build).
//
// Type-only imports from the package index (erased at runtime: no import cycle).

import type {
  ApprovalOperationsMetrics,
  BillableProductKey,
  BillingAdjustmentApplyResult,
  BillingAdjustmentView,
  BillingCommandListQuery,
  BillingCommandRow,
  BillingInterval,
  BillingOperationsMetrics,
  BillingPortalConfigurationStatus,
  BillingProductView,
  BillingProductsPayload,
  BillingProvider,
  BillingRegionConsoleDetail,
  BillingWebhookInboxRow,
  BillingWebhookInboxStatus,
  CatalogVersionDetail,
  CatalogVersionSummary,
  CatalogView,
  ChangeRequestView,
  CommercialActor,
  CommercialAlertFamily,
  CommercialAlertListQuery,
  CommercialAlertRow,
  CommercialAlertThresholds,
  CommercialApplyResult,
  CommercialApprovalRow,
  CommercialAuditExportQuery,
  CommercialAuditExportResult,
  CommercialAuditPage,
  CommercialAuditQuery,
  CommercialCallContext,
  CommercialCatalogPlanView,
  CommercialChangeRequestRow,
  CommercialPolicyVersionRow,
  CommercialRosterView,
  ContractDetailView,
  ContractPaymentsView,
  ContractStatus,
  ContractSummaryView,
  ConversionApplyResult,
  ConversionView,
  CreateChangeRequestInput,
  CreateDraftInput,
  FinanceFilter,
  ListChangeRequestsQuery,
  LiveOperator,
  MismatchEntry,
  OutstandingReport,
  PolicyListView,
  PreviewProviderPrice,
  ReconciliationReport,
  RefundReconciliationOutcome,
  RefundReportQuery,
  RefundReportRow,
  RefundablePayments,
  RenewalsReport,
  RequestSupportExtensionInput,
  RevenueReport,
  RoleChangeApplyOutcome,
  StorePriceReconciliationEntry,
  SupportExtensionOutcome,
  SupportExtensionOverview,
  TenantBillingStatus,
  TenantCommercialOverview,
  UpdateDraftInput,
  UsagePeriodsQuery,
  UsagePeriodsResult,
  UsageReconciliation,
  WorkbenchResult,
} from '../../index.js';

export interface CcpApplyPort {
  apply(actor: CommercialActor, id: string, ctx: CommercialCallContext): Promise<CommercialApplyResult>;
}

export interface CcpAuditPort {
  list(query: CommercialAuditQuery): Promise<CommercialAuditPage>;
}

export interface CcpBillingAdjustmentsPort {
  apply(actor: CommercialActor, id: string, ctx: CommercialCallContext): Promise<BillingAdjustmentApplyResult>;
  resolveRefund(actor: CommercialActor, id: string, ctx: CommercialCallContext): Promise<BillingAdjustmentView & { resolution: 'RESOLVED_NOT_EXECUTED' | 'CONFIRMED'; outcomes: RefundReconciliationOutcome[]; }>;
  view(id: string): Promise<BillingAdjustmentView>;
}

export interface CcpBillingRegionsPort {
  listDetailed(): Promise<BillingRegionConsoleDetail[]>;
}

export interface CcpBillingStatusPort {
  portalConfigurationStatus(opts?: { now?: Date; }): Promise<BillingPortalConfigurationStatus>;
  tenantBillingStatus(tenant_id: string, product_key: unknown, opts?: { invoice_limit?: number; now?: Date; }): Promise<TenantBillingStatus>;
}

export interface CcpStorePricesPort {
  priceReconciliation(product_key: BillableProductKey): Promise<StorePriceReconciliationEntry[]>;
}

export interface CcpBillingProductsReportPort {
  mismatchReport(): Promise<MismatchEntry[]>;
}

export interface CcpRefundablePort {
  list(tenant_id: string, product_key: unknown, opts?: { now?: Date; }): Promise<RefundablePayments>;
}

export interface CcpBillingCommandsPort {
  list(q: BillingCommandListQuery): Promise<{ commands: BillingCommandRow[]; next_cursor: string | null; }>;
}

export interface CcpWebhookInboxPort {
  list(q: { status?: BillingWebhookInboxStatus; limit?: number; cursor?: string; }): Promise<{ events: BillingWebhookInboxRow[]; next_cursor: string | null; }>;
}

export interface CcpCatalogPort {
  createDraft(actor: CommercialActor, plan_id: string, input: CreateDraftInput, ctx: CommercialCallContext): Promise<CatalogVersionSummary>;
  readCatalog(now?: Date): Promise<CatalogView>;
  readVersion(version_id: string, now?: Date): Promise<CatalogVersionDetail>;
  renamePlan(actor: CommercialActor, plan_id: string, input: { name: string; expected_name: string; }, ctx: CommercialCallContext): Promise<Omit<CommercialCatalogPlanView, "versions">>;
  updateDraft(actor: CommercialActor, version_id: string, input: UpdateDraftInput, ctx: CommercialCallContext): Promise<CatalogVersionSummary>;
}

export interface CcpBillingProductsPort {
  status(plan_version_id: string): Promise<BillingProductView[]>;
  carryForward(plan_id: string): Promise<{ products: BillingProductsPayload['products']; eligible: readonly BillingProvider[]; }>;
  preview(plan_version_id: string, products: BillingProductsPayload['products']): Promise<{ provider: BillingProvider; interval: BillingInterval; product_id: string; configured: boolean; prices: PreviewProviderPrice[]; stops: string[]; error: string | null; }[]>;
  retry(job_id: string): Promise<void>;
  uploadReviewScreenshot(input: { plan_id: string; file_name: string; content_type: string; bytes: Buffer; created_by: string; }): Promise<{ id: string; width: number; height: number; sha256: string; }>;
}

export interface CcpChangeRequestsPort {
  list(actor: CommercialActor, query: ListChangeRequestsQuery, ctx: CommercialCallContext): Promise<{ requests: CommercialChangeRequestRow[]; next_cursor: string | null; }>;
  approve(actor: CommercialActor, id: string, input: { step_index: number; comment?: string | null; }, ctx: CommercialCallContext): Promise<{ request: CommercialChangeRequestRow; approval: CommercialApprovalRow; apply: RoleChangeApplyOutcome | null; }>;
  create(actor: CommercialActor, input: CreateChangeRequestInput, ctx: CommercialCallContext, opts?: { support_extension_decided?: boolean; }): Promise<{ request: CommercialChangeRequestRow; replayed: boolean; }>;
  get(actor: CommercialActor, id: string, ctx: CommercialCallContext): Promise<ChangeRequestView>;
  reject(actor: CommercialActor, id: string, input: { reason: string; }, ctx: CommercialCallContext): Promise<CommercialChangeRequestRow>;
  submit(actor: CommercialActor, id: string, ctx: CommercialCallContext): Promise<CommercialChangeRequestRow>;
  withdraw(actor: CommercialActor, id: string, ctx: CommercialCallContext): Promise<CommercialChangeRequestRow>;
}

export interface CcpContractPaymentsPort {
  contractPayments(contract_id: string, at?: Date): Promise<ContractPaymentsView | null>;
}

export interface CcpContractsPort {
  list(query?: { tenant_id?: string; status?: ContractStatus; limit?: number; }): Promise<ContractSummaryView[]>;
  get(id: string): Promise<ContractDetailView | null>;
}

export interface CcpConversionsPort {
  apply(actor: CommercialActor, id: string, ctx: CommercialCallContext): Promise<ConversionApplyResult>;
  view(id: string): Promise<ConversionView>;
}

export interface CcpFinancePort {
  outstandingPayments(opts?: FinanceFilter & { as_of?: Date; }): Promise<OutstandingReport>;
  reconciliationReport(opts?: FinanceFilter & { as_of?: Date; }): Promise<ReconciliationReport>;
  renewals(opts?: FinanceFilter & { within_days?: number; as_of?: Date; }): Promise<RenewalsReport>;
}

export interface CcpPoliciesPort {
  list(actor: CommercialActor, ctx: CommercialCallContext): Promise<PolicyListView>;
  createDraft(actor: CommercialActor, input: { source_version_id: string; note?: string | null; }, ctx: CommercialCallContext): Promise<CommercialPolicyVersionRow>;
  updateDraft(actor: CommercialActor, id: string, input: { content?: Record<string, unknown>; note?: string | null; }, ctx: CommercialCallContext): Promise<CommercialPolicyVersionRow>;
}

export interface CcpRosterPort {
  read(platform_tenant_id: string): Promise<CommercialRosterView>;
}

export interface CcpAuditExportPort {
  export(actor: CommercialActor, query: CommercialAuditExportQuery, ctx: CommercialCallContext, now?: Date): Promise<CommercialAuditExportResult>;
}

export interface CcpAlertsPort {
  list(family: CommercialAlertFamily, q: CommercialAlertListQuery): Promise<{ alerts: CommercialAlertRow[]; next_cursor: string | null; }>;
  approvalMetrics(at: Date, thresholds?: CommercialAlertThresholds): Promise<ApprovalOperationsMetrics>;
  billingMetrics(at: Date, thresholds?: CommercialAlertThresholds): Promise<BillingOperationsMetrics>;
}

export interface CcpRefundReportPort {
  list(q: RefundReportQuery): Promise<{ refunds: RefundReportRow[]; next_cursor: string | null; }>;
}

export interface CcpRevenuePort {
  revenue(opts?: { as_of?: Date; months?: number; product_key?: BillableProductKey; }): Promise<RevenueReport>;
}

export interface CcpSubscriptionsPort {
  listWorkbench(opts?: { product_key?: BillableProductKey; as_of?: Date; }): Promise<WorkbenchResult>;
  tenantOverview(tenant_id: string, opts?: { as_of?: Date; }): Promise<TenantCommercialOverview | null>;
}

export interface CcpSupportExtensionPort {
  overview(tenant_id: string, product_key?: string): Promise<SupportExtensionOverview>;
  request(actor: CommercialActor, input: RequestSupportExtensionInput, ctx: CommercialCallContext): Promise<SupportExtensionOutcome>;
}

export interface CcpUsagePort {
  listPeriods(q: UsagePeriodsQuery, now?: Date): Promise<UsagePeriodsResult>;
  reconcile(product_key: BillableProductKey, now?: Date): Promise<UsageReconciliation>;
}

/** S6 (R-13) — the D9 operator facts platform-admin's commercial invitation reads and records (governance family). */
export interface CcpOperatorsPort {
  readOperatorNow(platform_tenant_id: string, user_id: string): Promise<LiveOperator>;
  isHumanRefActive(human_ref_hash: string): Promise<boolean>;
  recordAttestation(input: { user_id: string; human_ref_hash: string; method: 'BOOTSTRAP' | 'PLATFORM_OWNER'; attested_by: string; attested_at: Date; correlation_id: string }): Promise<{ id: string; user_id: string }>;
}

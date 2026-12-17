import { AramoError } from '@aramo/common';

import { ProductContextError } from '../../billing/billable-products.js';
import { type CommerceCcpErrorClass, type CommerceCcpErrorRegistry } from '../../console/ccp-contract.js';
import { BillingCommandError } from '../billing/billing-command.service.contract.js';
import { BillingStatusQueryError } from '../billing/billing-status-read.service.contract.js';
import { BillingWebhookInboxQueryError } from '../billing/billing-webhook-inbox.service.contract.js';
import { BillingProductsError } from '../billing/sync/billing-products.service.contract.js';
import { CommercialAlertQueryError } from '../observability/commercial-alert.service.contract.js';

import { CommercialApplyRefusedError } from './commercial-approval-eligibility.js';
import { CommercialApplyFailedError } from './commercial-apply-records.contract.js';
import { CommercialAuditExportTooLargeError } from './commercial-audit-export.service.contract.js';
import { CommercialAuditCursorError } from './commercial-audit.repository.contract.js';
import { BillingAdjustmentRefusedError } from './commercial-billing-adjustment.js';
import { CommercialCatalogError } from './commercial-catalog.service.contract.js';
import {
  CommercialApprovalRefusedError,
  CommercialChangeRequestCursorError,
  CommercialChangeRequestError,
  CommercialNotBootstrappedError,
} from './commercial-change-request.service.contract.js';
import { ConversionApplyFailedError } from './commercial-conversion.js';
import { CommercialPolicyUnavailableError } from './commercial-policy.js';
import { RefundReportQueryError } from './commercial-refund-report.service.contract.js';

// COMMERCE-OWNER-1 (LOCKED) S4c / RQ-2 — the typed refusals that cross the platform console contracts: exactly the
// classes platform-admin's 19 CCP controllers map (`instanceof`), plus AramoError (an error commerce-service already
// shaped — e.g. 503 ORG_SERVICE_UNAVAILABLE from its organization reads — passes through with its code and status).
// commerce-service encodes a thrown instance of one of these (name, message, own fields); platform-admin rebuilds it
// as an instance of the same class. Anything else is a 500 on commerce-service and a fail-closed 503 on the console.
const CLASSES: readonly (CommerceCcpErrorClass & { name: string })[] = [
  AramoError,
  ProductContextError,
  BillingAdjustmentRefusedError,
  BillingCommandError,
  BillingProductsError,
  BillingStatusQueryError,
  BillingWebhookInboxQueryError,
  CommercialAlertQueryError,
  CommercialApplyFailedError,
  CommercialApplyRefusedError,
  CommercialApprovalRefusedError,
  CommercialAuditCursorError,
  CommercialAuditExportTooLargeError,
  CommercialCatalogError,
  CommercialChangeRequestCursorError,
  CommercialChangeRequestError,
  CommercialNotBootstrappedError,
  CommercialPolicyUnavailableError,
  ConversionApplyFailedError,
  RefundReportQueryError,
];

/** The registry both sides of the console contracts use (keyed by each class's `name`, which each sets as this.name). */
export const CCP_WIRE_ERRORS: CommerceCcpErrorRegistry = new Map(CLASSES.map((c) => [c.name, c]));

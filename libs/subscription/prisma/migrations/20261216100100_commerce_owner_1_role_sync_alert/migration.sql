-- COMMERCE-OWNER-1 (LOCKED bddec0fe) D-3 + ruling RQ-1 (PO 2026-12-16), S4d — the operational alert of a governed role
-- change whose identity side org-service refused for good: ROLE_SYNC_REFUSED (APPROVAL, change_request), raised by the
-- scanner for every subscription."CommercialRoleSync" row in REFUSED (the request stays APPLIED, the role unchanged,
-- never reverted automatically). The ONE definition of "CommercialOperationalAlert_type_check" is re-asserted whole:
-- the 12 triples of 20261029000100_ccp_alert_type_union verbatim, plus this one (13), in the order of
-- COMMERCIAL_ALERT_DEFINITIONS (libs/subscription/src/lib/observability/commercial-alert.ts, asserted by
-- ccp-d3-alerts.spec.ts D3-U-1). A superset: every existing row satisfies it. No other object changes. Apply whole-file.
-- A separate migration from 20261216100000 because the alert table is not part of the narrower role-change test chain.
-- Compensation: src/tests/fixtures/commerce-role-sync-alert-compensating.sql. Design approval is not production
-- migration authority (ruling A0-C15).

ALTER TABLE "subscription"."CommercialOperationalAlert" DROP CONSTRAINT "CommercialOperationalAlert_type_check";

ALTER TABLE "subscription"."CommercialOperationalAlert" ADD CONSTRAINT "CommercialOperationalAlert_type_check" CHECK (
        ("alert_type" = 'COMMAND_PENDING_PROVIDER_STUCK' AND "family" = 'BILLING' AND "subject_kind" = 'billing_command')
     OR ("alert_type" = 'COMMAND_FAILED' AND "family" = 'BILLING' AND "subject_kind" = 'billing_command')
     OR ("alert_type" = 'HELD_ACTIVATION' AND "family" = 'BILLING' AND "subject_kind" = 'reconciliation_flag')
     OR ("alert_type" = 'WEBHOOK_INBOX_FAILED' AND "family" = 'BILLING' AND "subject_kind" = 'webhook_inbox')
     OR ("alert_type" = 'USAGE_NOT_RECONCILED' AND "family" = 'BILLING' AND "subject_kind" = 'usage_metric')
     OR ("alert_type" = 'ENTITLEMENT_WITHOUT_ACTIVE_SUBSCRIPTION' AND "family" = 'BILLING' AND "subject_kind" = 'product_entitlement')
     OR ("alert_type" = 'APPLY_FAILED' AND "family" = 'APPROVAL' AND "subject_kind" = 'change_request')
     OR ("alert_type" = 'APPROVAL_NEARING_EXPIRY' AND "family" = 'APPROVAL' AND "subject_kind" = 'change_request')
     OR ("alert_type" = 'APPROVAL_PAST_EXPIRY' AND "family" = 'APPROVAL' AND "subject_kind" = 'change_request')
     OR ("alert_type" = 'APPLY_DEADLINE_NEARING' AND "family" = 'APPROVAL' AND "subject_kind" = 'change_request')
     OR ("alert_type" = 'APPLY_DEADLINE_PASSED' AND "family" = 'APPROVAL' AND "subject_kind" = 'change_request')
     -- ==== BEGIN CCP-C8-PR (20261030010000_ccp_c8pr_payment_record) ====
     OR ("alert_type" = 'PAYMENT_RECEIPT_UNLINKED' AND "family" = 'BILLING' AND "subject_kind" = 'payment_receipt')
     -- ==== END CCP-C8-PR ====
     -- ==== BEGIN COMMERCE-OWNER-1 S4d (20261216100100_commerce_owner_1_role_sync_alert) ====
     OR ("alert_type" = 'ROLE_SYNC_REFUSED' AND "family" = 'APPROVAL' AND "subject_kind" = 'change_request')
     -- ==== END COMMERCE-OWNER-1 S4d ====
    );

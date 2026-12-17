-- COMMERCE-OWNER-1 S4d — compensating SQL for 20261216100100_commerce_owner_1_role_sync_alert. NOT a forward migration.
-- Re-asserts the CHECK of 20261029000100_ccp_alert_type_union verbatim (the 12 triples, without ROLE_SYNC_REFUSED).
-- Refused (RAISE, nothing changed) while a ROLE_SYNC_REFUSED alert row exists (alert rows are never deleted).
-- Production execution needs separate PO authorization (A0-C15). splitDdl-safe: no semicolons in comment lines.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "subscription"."CommercialOperationalAlert" WHERE "alert_type" = 'ROLE_SYNC_REFUSED') THEN
    RAISE EXCEPTION 'COMMERCE-OWNER-1 role-sync alert compensation refused: a ROLE_SYNC_REFUSED alert row exists';
  END IF;
END
$$;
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
    );

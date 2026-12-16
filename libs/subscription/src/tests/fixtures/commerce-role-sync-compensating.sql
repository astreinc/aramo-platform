-- COMMERCE-OWNER-1 S4d — compensating SQL for 20261216100000_commerce_owner_1_role_sync. NOT a forward migration.
-- Drops subscription."CommercialRoleSync", its guard triggers and function. Refused (RAISE, nothing changed) while a
-- role-sync row exists (an APPLIED governed role change would lose the record of its identity side).
-- Production execution needs separate PO authorization (A0-C15). splitDdl-safe: no semicolons in comment lines.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "subscription"."CommercialRoleSync") THEN
    RAISE EXCEPTION 'COMMERCE-OWNER-1 role-sync compensation refused: a CommercialRoleSync row exists';
  END IF;
END
$$;
DROP TRIGGER "commercial_role_sync_guard_delete" ON "subscription"."CommercialRoleSync";
DROP TRIGGER "commercial_role_sync_guard_update" ON "subscription"."CommercialRoleSync";
DROP TRIGGER "commercial_role_sync_guard_insert" ON "subscription"."CommercialRoleSync";
DROP FUNCTION "subscription"."guard_commercial_role_sync"();
DROP TABLE "subscription"."CommercialRoleSync";

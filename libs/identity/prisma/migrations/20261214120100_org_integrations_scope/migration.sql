-- Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-1 (Phase 3b) — the scope
-- tenant:admin:integrations, which manages the organization's Microsoft 365 connection.
-- ONE guarded, idempotent, fail-closed DO block on FIXED ids (the 20261028060000_ccp_a1a1 pattern):
--   scope   tenant:admin:integrations on 0x337 (seed-identical text)
--   grants  exactly 2 rows: tenant_owner (0x14), tenant_admin (0x2b0),
--           ids md5(org-ms-1:role_id:scope_id) (orgMs1RoleScopeId in libs/identity/prisma/seed.ts)
-- Totals: +1 scope / +2 grants (roles unchanged).
-- Steps (inside the DO block, so a refusal applies NOTHING):
--   0. No role catalog yet = no-op (the seed writes the model).
--   1. Fail closed. The 2 holder roles must exist on their fixed ids with their keys (ROLES-1
--      applied). The scope id holding a different key, or the scope key on a different id, is
--      refused with no fallback id.
--   2. Effective (tenant, user, scope) set before.
--   3. The Scope row and the 2 RoleScope rows ensured (ON CONFLICT DO NOTHING), then verified:
--      the description is seed-identical and EXACTLY the 2 holder roles hold the scope.
--   4. AuthorizationVersion bump for every principal whose effective set changed (an owner or
--      admin gains the scope, so its cached authorization is invalidated).
-- Idempotent: a re-run inserts nothing and bumps nobody. No existing migration is edited.
-- splitDdl-safe: no semicolons and no double hyphens inside the single-quoted DO body, no
-- statement terminator at a line end inside it, and no semicolon in a comment line.

DO '
DECLARE
  c_scope uuid := ''01900000-0000-7000-8000-000000000337''
  ; c_key text := ''tenant:admin:integrations''
  ; c_desc text := ''Organization: manage the Microsoft 365 connection, connect or disconnect it, grant or remove SharePoint sites and choose the Aramo products that may use it (org-service /v1/org/microsoft). Granted to tenant_owner and tenant_admin (Phase 3 R-1)''
  ; v_scopes integer
  ; v_grants integer
  ; v_n integer
; BEGIN
  IF NOT EXISTS (SELECT 1 FROM "identity"."Role") THEN
    RAISE NOTICE ''org_ms_1: no role catalog yet, nothing to apply (the seed writes the model)''
    ; RETURN
  ; END IF

  ; DROP TABLE IF EXISTS pg_temp."_org_ms_1_holder"
  ; CREATE TEMP TABLE "_org_ms_1_holder" ON COMMIT DROP AS
    SELECT * FROM (VALUES
      (''01900000-0000-7000-8000-000000000014''::uuid, ''tenant_owner''),
      (''01900000-0000-7000-8000-0000000002b0''::uuid, ''tenant_admin'')
    ) AS t ("id", "key")

  ; IF (SELECT count(*) FROM "_org_ms_1_holder" t JOIN "identity"."Role" r ON r."id" = t."id" AND r."key" = t."key") <> 2 THEN
    RAISE EXCEPTION ''org_ms_1: the 2 holder roles are not on their fixed ids (ROLES-1 must precede), refused''
  ; END IF
  ; IF EXISTS (SELECT 1 FROM "identity"."Scope" s WHERE s."id" = c_scope AND s."key" IS DISTINCT FROM c_key)
     OR EXISTS (SELECT 1 FROM "identity"."Scope" s WHERE s."key" = c_key AND s."id" IS DISTINCT FROM c_scope) THEN
    RAISE EXCEPTION ''org_ms_1: scope id/key conflict refused (fixed id only, no fallback)''
  ; END IF

  ; DROP TABLE IF EXISTS pg_temp."_org_ms_1_eff_before"
  ; CREATE TEMP TABLE "_org_ms_1_eff_before" ON COMMIT DROP AS
    SELECT DISTINCT m."tenant_id", m."user_id", rs."scope_id"
    FROM "identity"."UserTenantMembership" m
    JOIN "identity"."UserTenantMembershipRole" r ON r."membership_id" = m."id"
    JOIN "identity"."Role" ro ON ro."id" = r."role_id" AND ro."is_active"
    JOIN "identity"."RoleScope" rs ON rs."role_id" = r."role_id"

  ; INSERT INTO "identity"."Scope" ("id", "key", "description")
    VALUES (c_scope, c_key, c_desc)
    ON CONFLICT ("id") DO NOTHING
  ; GET DIAGNOSTICS v_scopes = ROW_COUNT
  ; INSERT INTO "identity"."RoleScope" ("id", "role_id", "scope_id")
    SELECT md5(''org-ms-1:'' || h."id"::text || '':'' || c_scope::text)::uuid, h."id", c_scope
    FROM "_org_ms_1_holder" h
    ON CONFLICT ("role_id", "scope_id") DO NOTHING
  ; GET DIAGNOSTICS v_grants = ROW_COUNT

  ; IF NOT EXISTS (SELECT 1 FROM "identity"."Scope" s WHERE s."id" = c_scope AND s."key" = c_key AND s."description" = c_desc) THEN
    RAISE EXCEPTION ''org_ms_1: scope row differs from the seed definition, refused''
  ; END IF
  ; IF EXISTS (SELECT rs."role_id" FROM "identity"."RoleScope" rs WHERE rs."scope_id" = c_scope
               EXCEPT SELECT h."id" FROM "_org_ms_1_holder" h)
     OR (SELECT count(*) FROM "identity"."RoleScope" rs WHERE rs."scope_id" = c_scope) <> 2 THEN
    RAISE EXCEPTION ''org_ms_1: the holders of tenant:admin:integrations differ from R-1 (exactly 2 roles), refused''
  ; END IF

  ; DROP TABLE IF EXISTS pg_temp."_org_ms_1_eff_after"
  ; CREATE TEMP TABLE "_org_ms_1_eff_after" ON COMMIT DROP AS
    SELECT DISTINCT m."tenant_id", m."user_id", rs."scope_id"
    FROM "identity"."UserTenantMembership" m
    JOIN "identity"."UserTenantMembershipRole" r ON r."membership_id" = m."id"
    JOIN "identity"."Role" ro ON ro."id" = r."role_id" AND ro."is_active"
    JOIN "identity"."RoleScope" rs ON rs."role_id" = r."role_id"
  ; INSERT INTO "identity"."AuthorizationVersion" ("id", "tenant_id", "principal_id", "version", "updated_at")
    SELECT md5(''org-ms-1:authz:'' || c."tenant_id"::text || '':'' || c."user_id"::text)::uuid, c."tenant_id", c."user_id", 2, now()
    FROM (
      SELECT d."tenant_id", d."user_id" FROM (
        (SELECT * FROM "_org_ms_1_eff_before" EXCEPT SELECT * FROM "_org_ms_1_eff_after")
        UNION
        (SELECT * FROM "_org_ms_1_eff_after" EXCEPT SELECT * FROM "_org_ms_1_eff_before")) d
      GROUP BY d."tenant_id", d."user_id") c
    ON CONFLICT ("tenant_id", "principal_id") DO UPDATE SET "version" = "identity"."AuthorizationVersion"."version" + 1, "updated_at" = now()
  ; GET DIAGNOSTICS v_n = ROW_COUNT

  ; RAISE NOTICE ''org_ms_1: scopes inserted: %, grants inserted: %, authorization versions bumped: %'', v_scopes, v_grants, v_n
; END
';

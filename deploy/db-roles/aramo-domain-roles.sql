-- Aramo-Sign-Domain-Isolation-Reconciliation-V1-Directive-v1_0-LOCKED §2 R-2/R-4, §4 D-4 —
-- per-domain PostgreSQL group roles for the shared `aramo` database.
--
-- REVIEWED ROLLOUT ONLY. Running this in production is a separately authorized step (exact
-- SQL, credentials, dependency analysis and rollback reviewed by the Lead and PO); see
-- documents/Aramo-Sign-Domain-Isolation-DB-Role-Rollout-Plan. Nothing in the deploy or
-- migration tooling runs it.
--
-- Run as the migration owner (today the `aramo` superuser that owns every schema), in the
-- `aramo` database, AFTER every migration run (it is idempotent: re-running converges the
-- grants for schemas and tables a later migration created). Plain SQL, no psql variables:
-- it creates NOLOGIN group roles and their grants only. Login roles (with passwords) are
-- created by the operator per the rollout plan and granted ONE group role each.
--
--   aramo_ats_rw       apps/ats-service, talent-intake-worker and the CLIs run from the api image:
--                      every application schema EXCEPT sign (and intelligence, ADR-0036) and
--                      documents (Documents Amendment A3-5: the ATS's own document data is
--                      ats_documents; templates reach it only through documents-service's
--                      approved-template contract). No USAGE on sign: the ATS cannot read, insert,
--                      update or delete a Sign table, directly or through a trigger it fires.
--   aramo_sign_rw      sign-service: sign plus the platform schemas Sign uses (identity,
--                      auth_storage, entitlement, subscription, metering). identity leaves the
--                      list once the D-7(b) S6 owner-only gate is on (see below).
--   aramo_auth_rw      auth-service: every application schema except sign, intelligence, documents
--                      and ats_documents.
--   aramo_platform_rw  platform-admin, the operator console: every application schema except
--                      intelligence, documents and ats_documents (it decides Sign abuse reports and
--                      reads the Sign privacy inventory by design; narrowing it is a recorded
--                      follow-up). Documents Amendment A3-5: the privacy inspector's ATS document
--                      legal holds come from the ATS privacy read API, never from a table.
--                      auth and platform are all_except roles, so documents and ats_documents are
--                      excluded EXPLICITLY (otherwise they would reach the schemas automatically).
--   aramo_org_rw       org-service (Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED
--                      M-2 / D-c): the schemas the organization administration used under the
--                      ATS login — identity (organization data it now writes), auth_storage
--                      (session revoke on user removal), entitlement, subscription and metering
--                      (seat limit, product availability). No sign, no ATS schemas. Phase 3b (R-1,
--                      D-c): plus its OWN schema org_integration, read-write (the only writer).
--   aramo_documents_rw documents-service (Aramo-Documents-Service-Directive-v1_0-LOCKED R-1): read-write
--                      on documents (its templates — Documents Amendment A3: documents holds templates
--                      only; the ATS's document data is ats_documents, reached by aramo_ats_rw only) and,
--                      from the separate $documents_reads$ block below, SELECT ONLY on the D-7
--                      authorization tables (Documents Amendment A3 D-7: the effective-authorization
--                      resolver and the Studio's role grants) — identity UserTenantMembership,
--                      UserTenantMembershipRole, Role, RoleScope, Scope, SignCustomRoleAssignment,
--                      SignCustomRole, AuthorizationVersion and entitlement TenantEntitlement — and
--                      nothing else in identity, entitlement or subscription: A1-4 moved branding and
--                      A3-9 / D-8 moved tenant existence, the write freeze and the organization-visible
--                      template audit to org-service contracts, so no Tenant / User read, no
--                      IdentityAuditEvent INSERT and no subscription privilege. No consent privilege
--                      (A3-5: documents-service writes no DocumentAssociation, so the S2 trigger is
--                      never its to fire). No sign, org_integration, ats_documents, ATS or
--                      intelligence schema.
--   aramo_commerce_rw  commerce-service (COMMERCE-OWNER-1 (LOCKED bddec0fe) R-1, S1): read-write on
--                      entitlement, subscription and metering ONLY — the three schemas it owns. S1 only
--                      ADDED the role; S6 (R-13) revokes the three from every other role behind the
--                      owner-only gate aramo.commerce_owner_only (see below). The postcondition proves the
--                      commerce role has full DML on every table of the three and USAGE on no other schema.
--
-- ats_documents (Documents Amendment A3-1 / A3-5): aramo_ats_rw read-write, the ONLY role; documents:
-- aramo_documents_rw read-write, the ONLY role. Neither has a PUBLIC privilege. The postcondition
-- verifies both, plus the consent privileges the ats_documents S2 triggers need as aramo_ats_rw.
--
-- org_integration (Phase 3 R-1; Org Phase 3 Amendment A2-3, D-2 (a)): aramo_org_rw read-write, the
-- ONLY role. aramo_sign_rw has NOTHING there (sign-service reads the connection over org-service's
-- signed route GET /internal/org/microsoft/connection); the separate $sign_org_revoke$ block below
-- revokes the earlier Phase 3 SELECT grant on each run. NO other role (it is in every all_except
-- list, and no PUBLIC privilege). The postcondition block verifies all of this.
--
-- sign."LegacyRenderRecord" (Documents Amendment A4-1): aramo_sign_rw ONLY, of the group roles; the
-- separate $sign_legacy_archive$ block below revokes it from aramo_platform_rw (which otherwise reaches
-- every sign table) and every other role, and the postcondition proves it.
--
-- sign."TenantRiskState" (Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-5, S4b): the
-- Personal risk state, moved from identity by migration 20261215120000_d7b_tenant_risk_state_to_sign.
-- aramo_sign_rw ONLY, of the group roles: the separate $sign_risk_state$ block below revokes it from
-- aramo_platform_rw (the operator console now acts through sign-service's /internal/sign/personal-risk/*
-- routes) and every other role, and the postcondition proves it.
--
-- auth_storage."ExternalIdentity", "ExternalIdentityIdp", "PendingIdentityLink"
-- (Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-2 / R-5, S4b part 2): the sign-in link data,
-- moved from identity by migration 20261215140000_d7b_sign_in_links_to_auth_storage. aramo_auth_rw ONLY, of
-- the group roles: the separate $auth_sign_in_links$ block below revokes the three tables from every other
-- role (org-service and sign-service reach them through auth-service's signed /internal/auth/sign-in-links/*
-- routes; aramo_sign_rw and aramo_org_rw keep the rest of auth_storage as before), and the postcondition proves
-- it and that the identity copies are gone.
--
-- identity (Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-7, S6): the organization data is
-- org-service's; aramo_org_rw keeps full DML. The revoke is the LAST release step (R-10 step 5): migrate-prod.sh
-- re-runs this script after every migration run, so the revoke is gated on the database setting
-- aramo.identity_owner_only = 'on', which the one-time D-7(b) S6 runbook step sets (ALTER DATABASE) only after
-- every service runs the new images; every later re-run (a new session) then keeps the revoke (PO 2026-12-15: a
-- one-way release-order switch, not a restore path). With it on: aramo_ats_rw, aramo_auth_rw and aramo_platform_rw
-- (identity in their all_except lists), aramo_sign_rw (identity removed from its only-list) and aramo_documents_rw
-- (no identity part in $documents_reads$) reach nothing in identity, PUBLIC holds nothing there, and the
-- postcondition proves that no role other than aramo_org_rw (and its members) holds any identity privilege.
-- aramo_sign_rw's last identity read — the Sign archive guard's account-deletion check — moved into Sign's code
-- (PO ruling 2026-12-15: sign-service asks org-service, then deletes under a Sign advisory lock that the guard
-- replaced by sign migration 20261215150000_sign_legacy_render_guard_lock tests; no identity reference left).
--
-- entitlement, subscription, metering (COMMERCE-OWNER-1 (LOCKED bddec0fe) R-13, S6): the plan-access, subscription and
-- usage data is commerce-service's; aramo_commerce_rw keeps full DML. Like identity's, the revoke is a release-order
-- switch: it is gated on the database setting aramo.commerce_owner_only = 'on', which the one-time COMMERCE-OWNER-1
-- S6 runbook step sets (ALTER DATABASE) only after every service runs the images that call commerce-service; every
-- later re-run keeps the revoke. With it on: aramo_ats_rw, aramo_auth_rw and aramo_platform_rw (the three join their
-- all_except lists — this closes the auth over-grant of the recon, iii-3), aramo_sign_rw and aramo_org_rw (the three
-- leave their only-lists) and aramo_documents_rw (no entitlement part in $documents_reads$) reach nothing there,
-- PUBLIC holds nothing there, and the postcondition raises if any role other than aramo_commerce_rw (and its
-- members) keeps a privilege on these schemas.
--
-- The migration owner keeps ownership of every object; no group role owns or can ALTER/DROP
-- anything. Table privileges are SELECT, INSERT, UPDATE, DELETE (no TRUNCATE, REFERENCES or
-- TRIGGER); sequences USAGE, SELECT, UPDATE. EXECUTE stays as each migration set it (PUBLIC by
-- default; the S2 erasure entry point is granted to its operator role only).

DO $roles$
DECLARE
  r TEXT;
BEGIN
  FOREACH r IN ARRAY ARRAY['aramo_ats_rw', 'aramo_sign_rw', 'aramo_auth_rw', 'aramo_platform_rw', 'aramo_org_rw', 'aramo_documents_rw', 'aramo_commerce_rw'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', r);
    END IF;
  END LOOP;
END
$roles$;

DO $grants$
DECLARE
  -- Application schemas: everything a migration created, never the catalogs.
  app_schemas TEXT[];
  s TEXT;
  plan JSONB := jsonb_build_object(
    'aramo_ats_rw',      jsonb_build_object('mode', 'all_except', 'schemas', jsonb_build_array('sign', 'intelligence', 'org_integration', 'documents')),
    'aramo_sign_rw',     jsonb_build_object('mode', 'only',       'schemas', jsonb_build_array('sign', 'identity', 'auth_storage', 'entitlement', 'subscription', 'metering')),
    'aramo_auth_rw',     jsonb_build_object('mode', 'all_except', 'schemas', jsonb_build_array('sign', 'intelligence', 'org_integration', 'documents', 'ats_documents', 'ats_usage')),
    'aramo_platform_rw', jsonb_build_object('mode', 'all_except', 'schemas', jsonb_build_array('intelligence', 'org_integration', 'documents', 'ats_documents', 'ats_usage')),
    'aramo_org_rw',      jsonb_build_object('mode', 'only',       'schemas', jsonb_build_array('identity', 'auth_storage', 'entitlement', 'subscription', 'metering', 'org_integration')),
    'aramo_documents_rw', jsonb_build_object('mode', 'only',      'schemas', jsonb_build_array('documents')),
    'aramo_commerce_rw', jsonb_build_object('mode', 'only',       'schemas', jsonb_build_array('entitlement', 'subscription', 'metering'))
  );
  role TEXT;
  listed TEXT[];
  allowed BOOLEAN;
BEGIN
  -- D-7(b) R-7 (S6) — once the owner-only gate is on, identity joins the all_except lists of aramo_ats_rw,
  -- aramo_auth_rw and aramo_platform_rw, and leaves aramo_sign_rw's only-list (see the header).
  IF coalesce(current_setting('aramo.identity_owner_only', true), '') = 'on' THEN
    plan := jsonb_set(plan, '{aramo_ats_rw,schemas}', (plan -> 'aramo_ats_rw' -> 'schemas') || '["identity"]'::jsonb);
    plan := jsonb_set(plan, '{aramo_auth_rw,schemas}', (plan -> 'aramo_auth_rw' -> 'schemas') || '["identity"]'::jsonb);
    plan := jsonb_set(plan, '{aramo_platform_rw,schemas}', (plan -> 'aramo_platform_rw' -> 'schemas') || '["identity"]'::jsonb);
    plan := jsonb_set(plan, '{aramo_sign_rw,schemas}', (plan -> 'aramo_sign_rw' -> 'schemas') - 'identity');
  END IF;
  -- COMMERCE-OWNER-1 R-13 (S6) — once the commerce owner-only gate is on, entitlement, subscription and metering
  -- join the all_except lists of aramo_ats_rw, aramo_auth_rw and aramo_platform_rw, and leave the only-lists of
  -- aramo_sign_rw and aramo_org_rw (see the header).
  IF coalesce(current_setting('aramo.commerce_owner_only', true), '') = 'on' THEN
    plan := jsonb_set(plan, '{aramo_ats_rw,schemas}', (plan -> 'aramo_ats_rw' -> 'schemas') || '["entitlement", "subscription", "metering"]'::jsonb);
    plan := jsonb_set(plan, '{aramo_auth_rw,schemas}', (plan -> 'aramo_auth_rw' -> 'schemas') || '["entitlement", "subscription", "metering"]'::jsonb);
    plan := jsonb_set(plan, '{aramo_platform_rw,schemas}', (plan -> 'aramo_platform_rw' -> 'schemas') || '["entitlement", "subscription", "metering"]'::jsonb);
    plan := jsonb_set(plan, '{aramo_sign_rw,schemas}', (plan -> 'aramo_sign_rw' -> 'schemas') - 'entitlement' - 'subscription' - 'metering');
    plan := jsonb_set(plan, '{aramo_org_rw,schemas}', (plan -> 'aramo_org_rw' -> 'schemas') - 'entitlement' - 'subscription' - 'metering');
  END IF;
  SELECT array_agg(nspname ORDER BY nspname) INTO app_schemas
    FROM pg_namespace
   WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
     AND nspname NOT LIKE 'pg_temp_%' AND nspname NOT LIKE 'pg_toast_temp_%';

  FOR role IN SELECT jsonb_object_keys(plan) LOOP
    SELECT array_agg(v) INTO listed FROM jsonb_array_elements_text(plan -> role -> 'schemas') v;
    FOREACH s IN ARRAY app_schemas LOOP
      IF plan -> role ->> 'mode' = 'only' THEN
        allowed := s = ANY (listed);
      ELSE
        allowed := NOT (s = ANY (listed));
      END IF;
      IF allowed THEN
        EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', s, role);
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO %I', s, role);
        EXECUTE format('GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA %I TO %I', s, role);
        -- Tables and sequences a later migration (run by this same owner) creates.
        EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I', current_user, s, role);
        EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO %I', current_user, s, role);
      ELSE
        -- Converge: a schema this role must not reach carries no privilege at all for it.
        EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON TABLES FROM %I', current_user, s, role);
        EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON SEQUENCES FROM %I', current_user, s, role);
        EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I', s, role);
        EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM %I', s, role);
        EXECUTE format('REVOKE ALL ON SCHEMA %I FROM %I', s, role);
      END IF;
    END LOOP;
  END LOOP;
END
$grants$;

-- The Sign schema is reachable by no one but its grantees: no PUBLIC privilege on it.
DO $public$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'sign') THEN
    REVOKE ALL ON SCHEMA sign FROM PUBLIC;
    REVOKE ALL ON ALL TABLES IN SCHEMA sign FROM PUBLIC;
  END IF;
  -- Phase 3 R-1 — likewise org_integration (org-service's own schema).
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'org_integration') THEN
    REVOKE ALL ON SCHEMA org_integration FROM PUBLIC;
    REVOKE ALL ON ALL TABLES IN SCHEMA org_integration FROM PUBLIC;
  END IF;
  -- COMMERCE-OWNER-1 R-13 (S6) — with the commerce owner-only gate on, no PUBLIC privilege on the commerce schemas.
  IF coalesce(current_setting('aramo.commerce_owner_only', true), '') = 'on' THEN
    DECLARE
      c TEXT;
    BEGIN
      FOREACH c IN ARRAY ARRAY['entitlement', 'subscription', 'metering'] LOOP
        IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = c) THEN
          EXECUTE format('REVOKE ALL ON SCHEMA %I FROM PUBLIC', c);
          EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM PUBLIC', c);
          EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM PUBLIC', c);
        END IF;
      END LOOP;
    END;
  END IF;
  -- D-7(b) R-7 (S6) — no PUBLIC privilege on identity (org-service's): its group-role grants are the only path.
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'identity') THEN
    REVOKE ALL ON SCHEMA identity FROM PUBLIC;
    REVOKE ALL ON ALL TABLES IN SCHEMA identity FROM PUBLIC;
  END IF;
  -- Documents Amendment A3-5 — documents (documents-service) and ats_documents (ats-service) likewise.
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'documents') THEN
    REVOKE ALL ON SCHEMA documents FROM PUBLIC;
    REVOKE ALL ON ALL TABLES IN SCHEMA documents FROM PUBLIC;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'ats_documents') THEN
    REVOKE ALL ON SCHEMA ats_documents FROM PUBLIC;
    REVOKE ALL ON ALL TABLES IN SCHEMA ats_documents FROM PUBLIC;
  END IF;
  -- COMMERCE-OWNER-1 (LOCKED) R-8 (S5) — ats_usage (the ATS usage outbox) likewise.
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'ats_usage') THEN
    REVOKE ALL ON SCHEMA ats_usage FROM PUBLIC;
    REVOKE ALL ON ALL TABLES IN SCHEMA ats_usage FROM PUBLIC;
  END IF;
END
$public$;

-- Documents Amendment A4-1 — sign."LegacyRenderRecord" (Sign's archive of the pre-A2 render records)
-- is reached by aramo_sign_rw ONLY, of the group roles (the cut-over copy job writes it as the
-- migration owner, which owns it). The plan above grants aramo_platform_rw every sign table by design,
-- so this block revokes the archive from every other group role and from PUBLIC on each run
-- (idempotent, converging), and re-grants aramo_sign_rw its four table privileges. The postcondition
-- proves it.
DO $sign_legacy_archive$
DECLARE
  r TEXT;
BEGIN
  IF to_regclass('sign."LegacyRenderRecord"') IS NOT NULL THEN
    REVOKE ALL ON TABLE sign."LegacyRenderRecord" FROM PUBLIC;
    FOREACH r IN ARRAY ARRAY['aramo_ats_rw', 'aramo_auth_rw', 'aramo_platform_rw', 'aramo_org_rw', 'aramo_documents_rw'] LOOP
      EXECUTE format('REVOKE ALL ON TABLE sign."LegacyRenderRecord" FROM %I', r);
    END LOOP;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE sign."LegacyRenderRecord" TO aramo_sign_rw;
  END IF;
END
$sign_legacy_archive$;

-- D-7(b) (LOCKED) R-5 (S4b) — sign."TenantRiskState" is reached by aramo_sign_rw ONLY, of the group roles.
-- platform-admin (operator console) and org-service (Personal signup) reach it through sign-service's
-- signed aramo-sign-s2s-v1 routes. Same shape as $sign_legacy_archive$: revoke from every other group
-- role and PUBLIC on each run (idempotent, converging), re-grant aramo_sign_rw its four table privileges.
DO $sign_risk_state$
DECLARE
  r TEXT;
BEGIN
  IF to_regclass('sign."TenantRiskState"') IS NOT NULL THEN
    REVOKE ALL ON TABLE sign."TenantRiskState" FROM PUBLIC;
    FOREACH r IN ARRAY ARRAY['aramo_ats_rw', 'aramo_auth_rw', 'aramo_platform_rw', 'aramo_org_rw', 'aramo_documents_rw'] LOOP
      EXECUTE format('REVOKE ALL ON TABLE sign."TenantRiskState" FROM %I', r);
    END LOOP;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE sign."TenantRiskState" TO aramo_sign_rw;
  END IF;
END
$sign_risk_state$;

-- D-7(b) (LOCKED) R-2 / R-5 (S4b part 2) — the sign-in link tables in auth_storage are reached by aramo_auth_rw
-- ONLY, of the group roles. Same shape as $sign_risk_state$: revoke from every other group role and PUBLIC on
-- each run (idempotent, converging), re-grant aramo_auth_rw its four table privileges.
DO $auth_sign_in_links$
DECLARE
  t TEXT;
  r TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['ExternalIdentity', 'ExternalIdentityIdp', 'PendingIdentityLink'] LOOP
    IF to_regclass(format('auth_storage.%I', t)) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE auth_storage.%I FROM PUBLIC', t);
      FOREACH r IN ARRAY ARRAY['aramo_ats_rw', 'aramo_sign_rw', 'aramo_platform_rw', 'aramo_org_rw', 'aramo_documents_rw'] LOOP
        EXECUTE format('REVOKE ALL ON TABLE auth_storage.%I FROM %I', t, r);
      END LOOP;
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE auth_storage.%I TO aramo_auth_rw', t);
    END IF;
  END LOOP;
END
$auth_sign_in_links$;

-- Org Phase 3 Amendment A2-3 (LOCKED, D-2 (a)) — sign-service no longer reads org_integration (it
-- calls org-service's signed connection route). This block revokes every privilege the earlier
-- Phase 3 R-4 SELECT grant gave aramo_sign_rw there — tables, schema USAGE and the default
-- privilege for tables a later migration adds — on each run: idempotent, converging. (The plan above
-- already revokes them, org_integration not being in aramo_sign_rw's list; this states it outright.)
DO $sign_org_revoke$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'org_integration') THEN
    REVOKE ALL ON ALL TABLES IN SCHEMA org_integration FROM aramo_sign_rw;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA org_integration FROM aramo_sign_rw;
    REVOKE USAGE ON SCHEMA org_integration FROM aramo_sign_rw;
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA org_integration REVOKE ALL ON TABLES FROM aramo_sign_rw', current_user);
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA org_integration REVOKE ALL ON SEQUENCES FROM aramo_sign_rw', current_user);
  END IF;
END
$sign_org_revoke$;

-- Aramo-Documents-Service-Directive-v1_0-LOCKED R-1 — documents-service's reads. The plan above gave
-- aramo_documents_rw full DML on documents only and revoked everything else (table, sequence, schema
-- and default privileges), so this block re-grants exactly, on each run (idempotent, converging).
-- Documents Amendment A3 (LOCKED) A3-9 / D-8 — ONLY the D-7 authorization reads stay:
--   identity     USAGE + SELECT on UserTenantMembership, UserTenantMembershipRole, Role, RoleScope,
--                Scope, SignCustomRoleAssignment, SignCustomRole (RoleService — the resolver's and the
--                Studio's live role grants) and AuthorizationVersion (the resolver's cache version);
--   entitlement  USAGE + SELECT on TenantEntitlement (the resolver's live capability read and the
--                EntitlementGuard / template entitlement filter);
--   NOTHING else: no Tenant (A3-9: tenant existence, kind and the write freeze come from org-service's
--                tenant-status contract), no User (A1-4: branding through org-service), no
--                IdentityAuditEvent INSERT (A3-9: org-service's organization audit-event contract), no
--                subscription privilege (no reader), no default privilege (a table a later migration
--                adds is not readable until it is listed here);
--   consent      NOTHING (Documents Amendment A3-5: documents-service writes no DocumentAssociation).
-- D-7(b) (LOCKED) R-7 (S6) — documents-service resolves authorization through org-service's endpoint and reads
-- the Studio's role grants through its memberships contract (S1 / S2), so once the owner-only gate is on the
-- identity part is not granted at all (the plan above has already revoked every identity privilege).
DO $documents_reads$
DECLARE
  t TEXT;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'identity')
     AND coalesce(current_setting('aramo.identity_owner_only', true), '') <> 'on' THEN
    GRANT USAGE ON SCHEMA identity TO aramo_documents_rw;
    FOREACH t IN ARRAY ARRAY['UserTenantMembership', 'UserTenantMembershipRole', 'Role', 'RoleScope', 'Scope',
                             'SignCustomRoleAssignment', 'SignCustomRole', 'AuthorizationVersion'] LOOP
      IF to_regclass(format('identity.%I', t)) IS NOT NULL THEN
        EXECUTE format('GRANT SELECT ON identity.%I TO aramo_documents_rw', t);
      END IF;
    END LOOP;
  END IF;
  -- COMMERCE-OWNER-1 R-13 (S6) — documents-service reads plan access through commerce-service (S2): with the
  -- commerce owner-only gate on, the entitlement part is not granted (the plan above revoked it).
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'entitlement')
     AND coalesce(current_setting('aramo.commerce_owner_only', true), '') <> 'on' THEN
    GRANT USAGE ON SCHEMA entitlement TO aramo_documents_rw;
    IF to_regclass('entitlement."TenantEntitlement"') IS NOT NULL THEN
      GRANT SELECT ON entitlement."TenantEntitlement" TO aramo_documents_rw;
    END IF;
  END IF;
END
$documents_reads$;

-- Postcondition (fail loudly, never a silent partial grant): the ATS role reaches no Sign
-- table, and the Sign role reaches every one of them.
DO $verify$
DECLARE
  v_hit TEXT;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'sign') THEN
    IF has_schema_privilege('aramo_ats_rw', 'sign', 'USAGE') THEN
      RAISE EXCEPTION 'domain roles: aramo_ats_rw still has USAGE on schema sign';
    END IF;
    SELECT format('%I.%I', schemaname, tablename) INTO v_hit FROM pg_tables
     WHERE schemaname = 'sign'
       AND (has_table_privilege('aramo_ats_rw', format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE')
            OR NOT has_table_privilege('aramo_sign_rw', format('%I.%I', schemaname, tablename), 'SELECT')
            OR NOT has_table_privilege('aramo_sign_rw', format('%I.%I', schemaname, tablename), 'INSERT')
            OR NOT has_table_privilege('aramo_sign_rw', format('%I.%I', schemaname, tablename), 'UPDATE')
            OR NOT has_table_privilege('aramo_sign_rw', format('%I.%I', schemaname, tablename), 'DELETE'))
     LIMIT 1;
    IF v_hit IS NOT NULL THEN
      RAISE EXCEPTION 'domain roles: wrong privileges on %', v_hit;
    END IF;
  END IF;
  -- Phase 3 R-1 / Amendment A2-3 — org_integration: org-service read-write on every table, and no
  -- other role (Sign included) reaches the schema at all.
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'org_integration') THEN
    IF has_schema_privilege('aramo_ats_rw', 'org_integration', 'USAGE')
       OR has_schema_privilege('aramo_sign_rw', 'org_integration', 'USAGE')
       OR has_schema_privilege('aramo_auth_rw', 'org_integration', 'USAGE')
       OR has_schema_privilege('aramo_platform_rw', 'org_integration', 'USAGE')
       OR has_schema_privilege('aramo_documents_rw', 'org_integration', 'USAGE') THEN
      RAISE EXCEPTION 'domain roles: a role other than aramo_org_rw has USAGE on schema org_integration';
    END IF;
    IF NOT has_schema_privilege('aramo_org_rw', 'org_integration', 'USAGE') THEN
      RAISE EXCEPTION 'domain roles: aramo_org_rw needs USAGE on schema org_integration';
    END IF;
    v_hit := NULL;
    SELECT format('%I.%I', schemaname, tablename) INTO v_hit FROM pg_tables
     WHERE schemaname = 'org_integration'
       AND (NOT has_table_privilege('aramo_org_rw', format('%I.%I', schemaname, tablename), 'SELECT')
            OR NOT has_table_privilege('aramo_org_rw', format('%I.%I', schemaname, tablename), 'INSERT')
            OR NOT has_table_privilege('aramo_org_rw', format('%I.%I', schemaname, tablename), 'UPDATE')
            OR NOT has_table_privilege('aramo_org_rw', format('%I.%I', schemaname, tablename), 'DELETE')
            OR has_table_privilege('aramo_sign_rw', format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            OR has_table_privilege('aramo_ats_rw', format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE')
            OR has_table_privilege('aramo_auth_rw', format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE')
            OR has_table_privilege('aramo_platform_rw', format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE'))
     LIMIT 1;
    IF v_hit IS NOT NULL THEN
      RAISE EXCEPTION 'domain roles: wrong org_integration privileges on %', v_hit;
    END IF;
    -- Amendment A2-3 — Sign keeps no sequence privilege and no default privilege there either.
    v_hit := NULL;
    SELECT format('%I.%I', sequence_schema, sequence_name) INTO v_hit FROM information_schema.sequences
     WHERE sequence_schema = 'org_integration'
       AND has_sequence_privilege('aramo_sign_rw', format('%I.%I', sequence_schema, sequence_name), 'USAGE,SELECT,UPDATE')
     LIMIT 1;
    IF v_hit IS NOT NULL THEN
      RAISE EXCEPTION 'domain roles: aramo_sign_rw keeps a privilege on sequence % (Amendment A2-3)', v_hit;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_default_acl d
                 JOIN pg_namespace n ON n.oid = d.defaclnamespace
                 CROSS JOIN LATERAL aclexplode(d.defaclacl) a
                WHERE n.nspname = 'org_integration' AND a.grantee = 'aramo_sign_rw'::regrole) THEN
      RAISE EXCEPTION 'domain roles: aramo_sign_rw keeps a default privilege in schema org_integration (Amendment A2-3)';
    END IF;
  END IF;
  -- Aramo-Documents-Service-Directive-v1_0-LOCKED R-1 — aramo_documents_rw: full DML on every documents
  -- table; SELECT only on the D-7 authorization tables of identity / entitlement and nothing else there
  -- or in subscription (A3-9); nothing in consent (A3-5); no sign, org_integration or ats_documents.
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'documents') THEN
    v_hit := NULL;
    SELECT format('%I.%I', schemaname, tablename) INTO v_hit FROM pg_tables
     WHERE schemaname = 'documents'
       AND (NOT has_table_privilege('aramo_documents_rw', format('%I.%I', schemaname, tablename), 'SELECT')
            OR NOT has_table_privilege('aramo_documents_rw', format('%I.%I', schemaname, tablename), 'INSERT')
            OR NOT has_table_privilege('aramo_documents_rw', format('%I.%I', schemaname, tablename), 'UPDATE')
            OR NOT has_table_privilege('aramo_documents_rw', format('%I.%I', schemaname, tablename), 'DELETE'))
     LIMIT 1;
    IF v_hit IS NOT NULL THEN
      RAISE EXCEPTION 'domain roles: aramo_documents_rw lacks full DML on %', v_hit;
    END IF;
  END IF;
  -- Documents Amendment A3 (LOCKED) A3-9 / D-8 — in identity, entitlement and subscription the documents
  -- role holds SELECT on EXACTLY the D-7 authorization tables, and nothing else on any table there.
  -- D-7(b) R-7 (S6) — with the owner-only gate on, the identity tables leave that list (the identity block of
  -- the D-7(b) postcondition below proves the documents role reaches nothing there).
  v_hit := NULL;
  SELECT format('%I.%I', schemaname, tablename) INTO v_hit FROM pg_tables
   WHERE schemaname IN ('identity', 'entitlement')
     AND (schemaname::text, tablename::text) IN (('identity', 'UserTenantMembership'), ('identity', 'UserTenantMembershipRole'),
                                     ('identity', 'Role'), ('identity', 'RoleScope'), ('identity', 'Scope'),
                                     ('identity', 'SignCustomRoleAssignment'), ('identity', 'SignCustomRole'),
                                     ('identity', 'AuthorizationVersion'), ('entitlement', 'TenantEntitlement'))
     AND (schemaname <> 'identity' OR coalesce(current_setting('aramo.identity_owner_only', true), '') <> 'on')
     AND (schemaname <> 'entitlement' OR coalesce(current_setting('aramo.commerce_owner_only', true), '') <> 'on')
     AND (NOT has_table_privilege('aramo_documents_rw', format('%I.%I', schemaname, tablename), 'SELECT')
          OR has_table_privilege('aramo_documents_rw', format('%I.%I', schemaname, tablename), 'INSERT,UPDATE,DELETE,TRUNCATE'))
   LIMIT 1;
  IF v_hit IS NOT NULL THEN
    RAISE EXCEPTION 'domain roles: aramo_documents_rw must hold SELECT only on the D-7 authorization table %', v_hit;
  END IF;
  v_hit := NULL;
  SELECT format('%I.%I', schemaname, tablename) INTO v_hit FROM pg_tables
   WHERE schemaname IN ('identity', 'entitlement', 'subscription')
     AND (schemaname::text, tablename::text) NOT IN (('identity', 'UserTenantMembership'), ('identity', 'UserTenantMembershipRole'),
                                         ('identity', 'Role'), ('identity', 'RoleScope'), ('identity', 'Scope'),
                                         ('identity', 'SignCustomRoleAssignment'), ('identity', 'SignCustomRole'),
                                         ('identity', 'AuthorizationVersion'), ('entitlement', 'TenantEntitlement'))
     AND has_table_privilege('aramo_documents_rw', format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
   LIMIT 1;
  IF v_hit IS NOT NULL THEN
    RAISE EXCEPTION 'domain roles: aramo_documents_rw must not reach % (tenant status, branding and audit go through org-service; Documents Amendment A1-4 / A3-9)', v_hit;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'subscription')
     AND has_schema_privilege('aramo_documents_rw', 'subscription', 'USAGE') THEN
    RAISE EXCEPTION 'domain roles: aramo_documents_rw must not reach schema subscription';
  END IF;
  -- Documents Amendment A3-5 — documents-service reaches nothing in consent.
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'consent') THEN
    IF has_schema_privilege('aramo_documents_rw', 'consent', 'USAGE') THEN
      RAISE EXCEPTION 'domain roles: aramo_documents_rw must not reach schema consent';
    END IF;
    v_hit := NULL;
    SELECT format('%I.%I', schemaname, tablename) INTO v_hit FROM pg_tables
     WHERE schemaname = 'consent'
       AND has_table_privilege('aramo_documents_rw', format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
     LIMIT 1;
    IF v_hit IS NOT NULL THEN
      RAISE EXCEPTION 'domain roles: aramo_documents_rw must not reach consent table %', v_hit;
    END IF;
  END IF;
  -- Documents Amendment A3-5 — documents is documents-service's alone: no other role has USAGE on the
  -- schema or any privilege on its tables.
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'documents') THEN
    IF has_schema_privilege('aramo_ats_rw', 'documents', 'USAGE')
       OR has_schema_privilege('aramo_sign_rw', 'documents', 'USAGE')
       OR has_schema_privilege('aramo_auth_rw', 'documents', 'USAGE')
       OR has_schema_privilege('aramo_platform_rw', 'documents', 'USAGE')
       OR has_schema_privilege('aramo_org_rw', 'documents', 'USAGE') THEN
      RAISE EXCEPTION 'domain roles: a role other than aramo_documents_rw has USAGE on schema documents';
    END IF;
    v_hit := NULL;
    SELECT format('%I.%I', schemaname, tablename) INTO v_hit FROM pg_tables
     WHERE schemaname = 'documents'
       AND (has_table_privilege('aramo_ats_rw', format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
            OR has_table_privilege('aramo_sign_rw', format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
            OR has_table_privilege('aramo_auth_rw', format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
            OR has_table_privilege('aramo_platform_rw', format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
            OR has_table_privilege('aramo_org_rw', format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE'))
     LIMIT 1;
    IF v_hit IS NOT NULL THEN
      RAISE EXCEPTION 'domain roles: a role other than aramo_documents_rw reaches documents table %', v_hit;
    END IF;
  END IF;
  -- COMMERCE-OWNER-1 (LOCKED) R-8 (S5) — ats_usage (the ATS usage outbox) is the ATS's alone: aramo_ats_rw full DML
  -- on every table; no other role has USAGE on the schema or any privilege on its tables.
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'ats_usage') THEN
    IF NOT has_schema_privilege('aramo_ats_rw', 'ats_usage', 'USAGE') THEN
      RAISE EXCEPTION 'domain roles: aramo_ats_rw needs USAGE on schema ats_usage';
    END IF;
    IF has_schema_privilege('aramo_documents_rw', 'ats_usage', 'USAGE')
       OR has_schema_privilege('aramo_sign_rw', 'ats_usage', 'USAGE')
       OR has_schema_privilege('aramo_auth_rw', 'ats_usage', 'USAGE')
       OR has_schema_privilege('aramo_platform_rw', 'ats_usage', 'USAGE')
       OR has_schema_privilege('aramo_org_rw', 'ats_usage', 'USAGE')
       OR has_schema_privilege('aramo_commerce_rw', 'ats_usage', 'USAGE') THEN
      RAISE EXCEPTION 'domain roles: a role other than aramo_ats_rw has USAGE on schema ats_usage';
    END IF;
    v_hit := NULL;
    SELECT format('%I.%I', schemaname, tablename) INTO v_hit FROM pg_tables
     WHERE schemaname = 'ats_usage'
       AND (NOT has_table_privilege('aramo_ats_rw', format('%I.%I', schemaname, tablename), 'SELECT')
            OR NOT has_table_privilege('aramo_ats_rw', format('%I.%I', schemaname, tablename), 'INSERT')
            OR NOT has_table_privilege('aramo_ats_rw', format('%I.%I', schemaname, tablename), 'UPDATE')
            OR NOT has_table_privilege('aramo_ats_rw', format('%I.%I', schemaname, tablename), 'DELETE')
            OR has_table_privilege('aramo_documents_rw', format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
            OR has_table_privilege('aramo_sign_rw', format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
            OR has_table_privilege('aramo_auth_rw', format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
            OR has_table_privilege('aramo_platform_rw', format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
            OR has_table_privilege('aramo_org_rw', format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
            OR has_table_privilege('aramo_commerce_rw', format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE'))
     LIMIT 1;
    IF v_hit IS NOT NULL THEN
      RAISE EXCEPTION 'domain roles: wrong ats_usage privileges on %', v_hit;
    END IF;
  END IF;
  -- Documents Amendment A3-1 / A3-5 — ats_documents is the ATS's alone: aramo_ats_rw full DML on every
  -- table; no other role has USAGE on the schema or any privilege on its tables.
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'ats_documents') THEN
    IF NOT has_schema_privilege('aramo_ats_rw', 'ats_documents', 'USAGE') THEN
      RAISE EXCEPTION 'domain roles: aramo_ats_rw needs USAGE on schema ats_documents';
    END IF;
    IF has_schema_privilege('aramo_documents_rw', 'ats_documents', 'USAGE')
       OR has_schema_privilege('aramo_sign_rw', 'ats_documents', 'USAGE')
       OR has_schema_privilege('aramo_auth_rw', 'ats_documents', 'USAGE')
       OR has_schema_privilege('aramo_platform_rw', 'ats_documents', 'USAGE')
       OR has_schema_privilege('aramo_org_rw', 'ats_documents', 'USAGE') THEN
      RAISE EXCEPTION 'domain roles: a role other than aramo_ats_rw has USAGE on schema ats_documents';
    END IF;
    v_hit := NULL;
    SELECT format('%I.%I', schemaname, tablename) INTO v_hit FROM pg_tables
     WHERE schemaname = 'ats_documents'
       AND (NOT has_table_privilege('aramo_ats_rw', format('%I.%I', schemaname, tablename), 'SELECT')
            OR NOT has_table_privilege('aramo_ats_rw', format('%I.%I', schemaname, tablename), 'INSERT')
            OR NOT has_table_privilege('aramo_ats_rw', format('%I.%I', schemaname, tablename), 'UPDATE')
            OR NOT has_table_privilege('aramo_ats_rw', format('%I.%I', schemaname, tablename), 'DELETE')
            OR has_table_privilege('aramo_documents_rw', format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
            OR has_table_privilege('aramo_sign_rw', format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
            OR has_table_privilege('aramo_auth_rw', format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
            OR has_table_privilege('aramo_platform_rw', format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
            OR has_table_privilege('aramo_org_rw', format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE'))
     LIMIT 1;
    IF v_hit IS NOT NULL THEN
      RAISE EXCEPTION 'domain roles: wrong ats_documents privileges on %', v_hit;
    END IF;
    -- The S2 triggers on ats_documents."DocumentAssociation" / "DocumentRequirement" fire as aramo_ats_rw
    -- (SECURITY INVOKER) and read consent."TalentErasureRun"; the append-only rule calls
    -- consent.s2_authorized_record_ids and the guard consent.s2_talent_lock_key.
    IF to_regclass('consent."TalentErasureRun"') IS NOT NULL
       AND (NOT has_schema_privilege('aramo_ats_rw', 'consent', 'USAGE')
            OR NOT has_table_privilege('aramo_ats_rw', 'consent."TalentErasureRun"', 'SELECT')) THEN
      RAISE EXCEPTION 'domain roles: aramo_ats_rw needs USAGE on consent and SELECT on consent.TalentErasureRun (the ats_documents S2 triggers)';
    END IF;
    IF to_regprocedure('consent.s2_talent_lock_key(uuid)') IS NOT NULL
       AND NOT has_function_privilege('aramo_ats_rw', 'consent.s2_talent_lock_key(uuid)', 'EXECUTE') THEN
      RAISE EXCEPTION 'domain roles: aramo_ats_rw needs EXECUTE on consent.s2_talent_lock_key';
    END IF;
    IF to_regprocedure('consent.s2_authorized_record_ids(uuid)') IS NOT NULL
       AND NOT has_function_privilege('aramo_ats_rw', 'consent.s2_authorized_record_ids(uuid)', 'EXECUTE') THEN
      RAISE EXCEPTION 'domain roles: aramo_ats_rw needs EXECUTE on consent.s2_authorized_record_ids';
    END IF;
  END IF;
  -- Documents Amendment A4-1 — sign."LegacyRenderRecord": aramo_sign_rw only (no other group role, no PUBLIC).
  IF to_regclass('sign."LegacyRenderRecord"') IS NOT NULL THEN
    SELECT r INTO v_hit
      FROM unnest(ARRAY['aramo_ats_rw', 'aramo_auth_rw', 'aramo_platform_rw', 'aramo_org_rw', 'aramo_documents_rw', 'public']) AS r
     WHERE has_table_privilege(r, 'sign."LegacyRenderRecord"', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     LIMIT 1;
    IF v_hit IS NOT NULL THEN
      RAISE EXCEPTION 'domain roles: % reaches sign."LegacyRenderRecord" (Documents Amendment A4-1: aramo_sign_rw only)', v_hit;
    END IF;
    IF NOT has_table_privilege('aramo_sign_rw', 'sign."LegacyRenderRecord"', 'SELECT')
       OR NOT has_table_privilege('aramo_sign_rw', 'sign."LegacyRenderRecord"', 'DELETE') THEN
      RAISE EXCEPTION 'domain roles: aramo_sign_rw needs SELECT and DELETE on sign."LegacyRenderRecord" (its erasure and purge paths)';
    END IF;
  END IF;
  -- D-7(b) R-5 (S4b) — sign."TenantRiskState": aramo_sign_rw only (no other group role, no PUBLIC), and the
  -- identity copy is gone (the move migration dropped it).
  IF to_regclass('sign."TenantRiskState"') IS NOT NULL THEN
    SELECT r INTO v_hit
      FROM unnest(ARRAY['aramo_ats_rw', 'aramo_auth_rw', 'aramo_platform_rw', 'aramo_org_rw', 'aramo_documents_rw', 'public']) AS r
     WHERE has_table_privilege(r, 'sign."TenantRiskState"', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     LIMIT 1;
    IF v_hit IS NOT NULL THEN
      RAISE EXCEPTION 'domain roles: % reaches sign."TenantRiskState" (D-7(b) R-5: aramo_sign_rw only)', v_hit;
    END IF;
    IF NOT has_table_privilege('aramo_sign_rw', 'sign."TenantRiskState"', 'SELECT,INSERT,UPDATE,DELETE') THEN
      RAISE EXCEPTION 'domain roles: aramo_sign_rw needs SELECT, INSERT, UPDATE and DELETE on sign."TenantRiskState"';
    END IF;
  END IF;
  IF to_regclass('identity."TenantRiskState"') IS NOT NULL THEN
    RAISE EXCEPTION 'domain roles: identity."TenantRiskState" still exists (D-7(b) R-5: run migration 20261215120000_d7b_tenant_risk_state_to_sign first)';
  END IF;
  -- D-7(b) R-2 / R-5 (S4b part 2) — the sign-in link tables: aramo_auth_rw only (no other group role, no PUBLIC),
  -- and the identity copies are gone (the move migration dropped them).
  DECLARE
    t TEXT;
  BEGIN
    FOREACH t IN ARRAY ARRAY['ExternalIdentity', 'ExternalIdentityIdp', 'PendingIdentityLink'] LOOP
      IF to_regclass(format('identity.%I', t)) IS NOT NULL THEN
        RAISE EXCEPTION 'domain roles: identity.% still exists (D-7(b) R-5: run migration 20261215140000_d7b_sign_in_links_to_auth_storage first)', t;
      END IF;
      IF to_regclass(format('auth_storage.%I', t)) IS NOT NULL THEN
        v_hit := NULL;
        SELECT r INTO v_hit
          FROM unnest(ARRAY['aramo_ats_rw', 'aramo_sign_rw', 'aramo_platform_rw', 'aramo_org_rw', 'aramo_documents_rw', 'public']) AS r
         WHERE has_table_privilege(r, format('auth_storage.%I', t), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         LIMIT 1;
        IF v_hit IS NOT NULL THEN
          RAISE EXCEPTION 'domain roles: % reaches auth_storage.% (D-7(b) R-5: aramo_auth_rw only)', v_hit, t;
        END IF;
        IF NOT has_table_privilege('aramo_auth_rw', format('auth_storage.%I', t), 'SELECT,INSERT,UPDATE,DELETE') THEN
          RAISE EXCEPTION 'domain roles: aramo_auth_rw needs SELECT, INSERT, UPDATE and DELETE on auth_storage.%', t;
        END IF;
      END IF;
    END LOOP;
  END;
  -- D-7(b) (LOCKED) R-7 (S6) — identity is org-service's. Always: aramo_org_rw holds USAGE and full DML on every
  -- identity table, and PUBLIC holds nothing there. With the owner-only gate on: every revoked role
  -- (aramo_ats_rw, aramo_sign_rw, aramo_auth_rw, aramo_platform_rw, aramo_documents_rw) holds no USAGE on the
  -- schema, no privilege on any of its tables or sequences and no default privilege there; and NO other role at
  -- all — a login or group role a grant reached directly — holds a schema, table, sequence or default privilege in
  -- identity, except a superuser, the owner of the schema / a table, and aramo_org_rw and its members.
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'identity') THEN
    IF NOT has_schema_privilege('aramo_org_rw', 'identity', 'USAGE') THEN
      RAISE EXCEPTION 'domain roles: aramo_org_rw needs USAGE on schema identity (D-7(b) R-7: org-service owns it)';
    END IF;
    v_hit := NULL;
    SELECT format('%I.%I', schemaname, tablename) INTO v_hit FROM pg_tables
     WHERE schemaname = 'identity'
       AND (NOT has_table_privilege('aramo_org_rw', format('%I.%I', schemaname, tablename), 'SELECT')
            OR NOT has_table_privilege('aramo_org_rw', format('%I.%I', schemaname, tablename), 'INSERT')
            OR NOT has_table_privilege('aramo_org_rw', format('%I.%I', schemaname, tablename), 'UPDATE')
            OR NOT has_table_privilege('aramo_org_rw', format('%I.%I', schemaname, tablename), 'DELETE')
            OR has_table_privilege('public', format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))
     LIMIT 1;
    IF v_hit IS NOT NULL THEN
      RAISE EXCEPTION 'domain roles: wrong identity privileges on % (D-7(b) R-7: aramo_org_rw full DML, PUBLIC nothing)', v_hit;
    END IF;
    IF has_schema_privilege('public', 'identity', 'USAGE') THEN
      RAISE EXCEPTION 'domain roles: PUBLIC has USAGE on schema identity (D-7(b) R-7)';
    END IF;
    IF coalesce(current_setting('aramo.identity_owner_only', true), '') = 'on' THEN
      DECLARE
        r TEXT;
      BEGIN
        FOREACH r IN ARRAY ARRAY['aramo_ats_rw', 'aramo_sign_rw', 'aramo_auth_rw', 'aramo_platform_rw', 'aramo_documents_rw'] LOOP
          IF has_schema_privilege(r, 'identity', 'USAGE') THEN
            RAISE EXCEPTION 'domain roles: % still has USAGE on schema identity (D-7(b) R-7: aramo_org_rw only)', r;
          END IF;
          v_hit := NULL;
          SELECT format('%I.%I', schemaname, tablename) INTO v_hit FROM pg_tables
           WHERE schemaname = 'identity'
             AND has_table_privilege(r, format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
           LIMIT 1;
          IF v_hit IS NOT NULL THEN
            RAISE EXCEPTION 'domain roles: % reaches % (D-7(b) R-7: aramo_org_rw only)', r, v_hit;
          END IF;
          v_hit := NULL;
          SELECT format('%I.%I', sequence_schema, sequence_name) INTO v_hit FROM information_schema.sequences
           WHERE sequence_schema = 'identity'
             AND has_sequence_privilege(r, format('%I.%I', sequence_schema, sequence_name), 'USAGE,SELECT,UPDATE')
           LIMIT 1;
          IF v_hit IS NOT NULL THEN
            RAISE EXCEPTION 'domain roles: % keeps a privilege on sequence % (D-7(b) R-7)', r, v_hit;
          END IF;
          IF EXISTS (SELECT 1 FROM pg_default_acl d
                       JOIN pg_namespace n ON n.oid = d.defaclnamespace
                       CROSS JOIN LATERAL aclexplode(d.defaclacl) a
                      WHERE n.nspname = 'identity' AND a.grantee = r::regrole) THEN
            RAISE EXCEPTION 'domain roles: % keeps a default privilege in schema identity (D-7(b) R-7)', r;
          END IF;
        END LOOP;
        -- Every other role: aramo_org_rw (and its members) only.
        v_hit := NULL;
        SELECT ro.rolname INTO v_hit
          FROM pg_roles ro
         WHERE NOT ro.rolsuper
           AND ro.rolname NOT LIKE 'pg\_%'
           AND ro.oid <> (SELECT nspowner FROM pg_namespace WHERE nspname = 'identity')
           AND NOT pg_has_role(ro.oid, 'aramo_org_rw', 'MEMBER')
           AND (has_schema_privilege(ro.oid, 'identity', 'USAGE,CREATE')
                OR EXISTS (SELECT 1 FROM pg_tables t
                            WHERE t.schemaname = 'identity' AND t.tableowner <> ro.rolname
                              AND has_table_privilege(ro.oid, format('%I.%I', t.schemaname, t.tablename), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))
                OR EXISTS (SELECT 1 FROM information_schema.sequences q
                            WHERE q.sequence_schema = 'identity'
                              AND has_sequence_privilege(ro.oid, format('%I.%I', q.sequence_schema, q.sequence_name), 'USAGE,SELECT,UPDATE'))
                OR EXISTS (SELECT 1 FROM pg_default_acl d
                             JOIN pg_namespace n ON n.oid = d.defaclnamespace
                             CROSS JOIN LATERAL aclexplode(d.defaclacl) a
                            WHERE n.nspname = 'identity' AND a.grantee = ro.oid))
         ORDER BY ro.rolname
         LIMIT 1;
        IF v_hit IS NOT NULL THEN
          RAISE EXCEPTION 'domain roles: % holds a privilege in schema identity (D-7(b) R-7: aramo_org_rw only)', v_hit;
        END IF;
      END;
    END IF;
  END IF;
  IF (EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'sign') AND has_schema_privilege('aramo_documents_rw', 'sign', 'USAGE'))
     OR (EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'org_integration') AND has_schema_privilege('aramo_documents_rw', 'org_integration', 'USAGE')) THEN
    RAISE EXCEPTION 'domain roles: aramo_documents_rw must not reach sign or org_integration';
  END IF;
  -- COMMERCE-OWNER-1 (LOCKED bddec0fe) R-1 (S1) — aramo_commerce_rw: USAGE and full DML on every table of
  -- entitlement, subscription and metering, and USAGE on no other application schema. (Who ELSE may reach
  -- the three schemas is S6's postcondition below, behind its owner-only gate.)
  DECLARE
    s TEXT;
  BEGIN
    FOREACH s IN ARRAY ARRAY['entitlement', 'subscription', 'metering'] LOOP
      IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = s) THEN
        IF NOT has_schema_privilege('aramo_commerce_rw', s, 'USAGE') THEN
          RAISE EXCEPTION 'domain roles: aramo_commerce_rw needs USAGE on schema %', s;
        END IF;
        v_hit := NULL;
        SELECT format('%I.%I', schemaname, tablename) INTO v_hit FROM pg_tables
         WHERE schemaname = s
           AND (NOT has_table_privilege('aramo_commerce_rw', format('%I.%I', schemaname, tablename), 'SELECT')
                OR NOT has_table_privilege('aramo_commerce_rw', format('%I.%I', schemaname, tablename), 'INSERT')
                OR NOT has_table_privilege('aramo_commerce_rw', format('%I.%I', schemaname, tablename), 'UPDATE')
                OR NOT has_table_privilege('aramo_commerce_rw', format('%I.%I', schemaname, tablename), 'DELETE'))
         LIMIT 1;
        IF v_hit IS NOT NULL THEN
          RAISE EXCEPTION 'domain roles: aramo_commerce_rw lacks full DML on %', v_hit;
        END IF;
      END IF;
    END LOOP;
    v_hit := NULL;
    SELECT nspname INTO v_hit FROM pg_namespace
     WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast', 'entitlement', 'subscription', 'metering')
       AND nspname NOT LIKE 'pg_temp_%' AND nspname NOT LIKE 'pg_toast_temp_%'
       AND has_schema_privilege('aramo_commerce_rw', nspname, 'USAGE')
       AND NOT has_schema_privilege('public', nspname, 'USAGE')
     ORDER BY nspname
     LIMIT 1;
    IF v_hit IS NOT NULL THEN
      RAISE EXCEPTION 'domain roles: aramo_commerce_rw must reach only entitlement, subscription and metering (has USAGE on schema %)', v_hit;
    END IF;
  END;
  -- COMMERCE-OWNER-1 (LOCKED bddec0fe) R-13 (S6) — with the commerce owner-only gate on, no login or role other than
  -- aramo_commerce_rw (and its members) keeps any privilege on entitlement, subscription or metering: schema USAGE
  -- or CREATE, a table, a sequence or a default privilege. PUBLIC included. Superusers, the pg_* roles and each
  -- schema's owner (the migration owner) are the only exemptions.
  IF coalesce(current_setting('aramo.commerce_owner_only', true), '') = 'on' THEN
    DECLARE
      c TEXT;
    BEGIN
      FOREACH c IN ARRAY ARRAY['entitlement', 'subscription', 'metering'] LOOP
        IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = c) THEN
          IF has_schema_privilege('public', c, 'USAGE') THEN
            RAISE EXCEPTION 'domain roles: PUBLIC has USAGE on schema % (COMMERCE-OWNER-1 R-13)', c;
          END IF;
          v_hit := NULL;
          SELECT ro.rolname INTO v_hit
            FROM pg_roles ro
           WHERE NOT ro.rolsuper
             AND ro.rolname NOT LIKE 'pg\_%'
             AND ro.oid <> (SELECT nspowner FROM pg_namespace WHERE nspname = c)
             AND NOT pg_has_role(ro.oid, 'aramo_commerce_rw', 'MEMBER')
             AND (has_schema_privilege(ro.oid, c, 'USAGE,CREATE')
                  OR EXISTS (SELECT 1 FROM pg_tables t
                              WHERE t.schemaname = c AND t.tableowner <> ro.rolname
                                AND has_table_privilege(ro.oid, format('%I.%I', t.schemaname, t.tablename), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))
                  OR EXISTS (SELECT 1 FROM information_schema.sequences q
                              WHERE q.sequence_schema = c
                                AND has_sequence_privilege(ro.oid, format('%I.%I', q.sequence_schema, q.sequence_name), 'USAGE,SELECT,UPDATE'))
                  OR EXISTS (SELECT 1 FROM pg_default_acl d
                               JOIN pg_namespace n ON n.oid = d.defaclnamespace
                               CROSS JOIN LATERAL aclexplode(d.defaclacl) a
                              WHERE n.nspname = c AND a.grantee = ro.oid))
           ORDER BY ro.rolname
           LIMIT 1;
          IF v_hit IS NOT NULL THEN
            RAISE EXCEPTION 'domain roles: % holds a privilege in schema % (COMMERCE-OWNER-1 R-13: aramo_commerce_rw only)', v_hit, c;
          END IF;
        END IF;
      END LOOP;
    END;
  END IF;
END
$verify$;

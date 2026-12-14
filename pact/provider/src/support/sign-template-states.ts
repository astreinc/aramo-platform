import type { Client } from 'pg';

// Aramo-Documents-Service-Directive-v1_0-LOCKED R-5 / R-8 (Phase 4a) — the provider states of the
// sign-service TEMPLATE interactions (pact/consumers/sign-source-consumer template-library +
// template-studio), verified by verify-documents.ts against apps/documents-service (provider
// `aramo-documents-service`). Moved VERBATIM out of verify-api.ts (where these interactions were
// verified against aramo-core before the template routes moved); the source-pull and webhook
// states stay there. Every seed writes only the documents, identity and entitlement schemas.

/** The sign-service consumer's default tenant (the same id the consumer tests address). */
export const SIGN_TEMPLATE_TENANT_ID = '11111111-1111-7111-8111-111111111111';

export type WithClient = <T>(fn: (c: Client) => Promise<T>) => Promise<T>;

export function signTemplateStateHandlers(withClient: WithClient): Record<string, () => Promise<void>> {
  const TENANT_ID = SIGN_TEMPLATE_TENANT_ID;
  const stateHandlers: Record<string, () => Promise<void>> = {
    // ===== DOC-TEMPLATE-LIB-1 T-5 — sign-service → apps/documents-service template library =====
    // Seed the SYSTEM Right to Represent DocumentType (the DOC-5 seed is not registered
    // here) and an Aramo (PLATFORM) RTR default with one ACTIVE rtr-generated-v1 version
    // (the RTR-TEMPLATE-1 default content: only {{talent.full_name}}). The tenant has no
    // selection, so it resolves to this default. Fixed ids + ON CONFLICT ⇒ idempotent;
    // documents."IdempotencyKey" rows of the tenant are cleared so the render key is new.
    'an Aramo default template is resolvable for the tenant': async () => {
      await withClient(async (c) => {
        const TPL = 'd0c4c000-0000-7000-8000-0000000000d1';
        const VER = 'd0c4c000-0000-7000-8000-0000000000d2';
        const RTR_TYPE = 'd0c50005-0000-7000-8000-000000000001';
        const ACTOR = 'd0c4c000-0000-7000-8000-0000000000ac';
        await c.query(
          // TEMPLATE-PRODUCT-1 §5.1/§5.4 — Sign renders only configured EDITABLE types tagged
          // `sign`: the type carries its §4.1 backfill (EDITABLE, {ats,sign}, Recruiting), which
          // the TP-3 migration applies only to a row that exists when it runs.
          `INSERT INTO documents."DocumentType" ("id","tenant_id","key","name","description","scope","execution_mode_default","retention_class","system_defined","active","type_class","template_kind","products","category")
           VALUES ($1::uuid,NULL,'RIGHT_TO_REPRESENT','Right to Represent','Talent authorization (pact seed).','SYSTEM','SINGLE_SIGNATURE','CONTRACT_RECORD',true,true,'TEMPLATE','EDITABLE',ARRAY['ats','sign'],'Recruiting')
           ON CONFLICT ("id") DO UPDATE SET "type_class" = 'TEMPLATE', "template_kind" = 'EDITABLE', "products" = ARRAY['ats','sign'], "active" = true`,
          [RTR_TYPE],
        );
        await c.query(`DELETE FROM documents."IdempotencyKey" WHERE "tenant_id" = $1::uuid`, [TENANT_ID]);
        await c.query(
          `INSERT INTO documents."DocumentTemplate" ("id","tenant_id","owner_scope","document_type_id","client_id","name","description","template_kind","status","current_version_id","products","created_by","updated_at")
           VALUES ($1::uuid,NULL,'PLATFORM',$2::uuid,NULL,'Standard Right to Represent','Aramo default (pact seed).','GENERATED','ACTIVE',NULL,ARRAY['ats','sign'],$3::uuid,now())
           ON CONFLICT ("id") DO NOTHING`,
          [TPL, RTR_TYPE, ACTOR],
        );
        await c.query(
          `INSERT INTO documents."TemplateVersion" ("id","tenant_id","template_id","version_number","status","render_schema_version","field_schema","created_by","activated_at")
           VALUES ($1::uuid,NULL,$2::uuid,1,'ACTIVE','rtr-generated-v1',
             '{"render_schema_version":"rtr-generated-v1","title":"Right to Represent","blocks":[{"type":"HEADING","text":"Right to Represent"},{"type":"TEXT","text":"This authorizes representation of {{talent.full_name}} to the associated client for the associated requisition."}]}'::jsonb,
             $3::uuid,now())
           ON CONFLICT ("id") DO NOTHING`,
          [VER, TPL, ACTOR],
        );
        await c.query(`UPDATE documents."DocumentTemplate" SET "current_version_id" = $2::uuid WHERE "id" = $1::uuid AND "current_version_id" IS NULL`, [TPL, VER]);
        // ORG-UX-1 (LOCKED §5.3, T-A) — gallery-first: a tenant resolves an Aramo default ONLY
        // through a grandfathered (legacy_platform) selection, exactly as the 20261022130000
        // migration writes one for a tenant that relied on the default. Without it the state
        // would mean "must adopt first" (409 TEMPLATE_SELECTION_REQUIRED).
        await c.query(
          `INSERT INTO documents."TenantTemplateSelection" ("id","tenant_id","document_type_id","client_id","template_id","selected_by","updated_at","legacy_platform")
           VALUES (gen_random_uuid(),$1::uuid,$2::uuid,NULL,$3::uuid,$4::uuid,now(),true)
           ON CONFLICT ("tenant_id","document_type_id","client_id") DO UPDATE SET "template_id" = EXCLUDED."template_id", "legacy_platform" = true`,
          [TENANT_ID, RTR_TYPE, TPL, ACTOR],
        );
      });
    },
    // TEMPLATE-PRODUCT-1 TP-6 (§7.4) — a published Aramo fixed form tagged `sign` under its OWN
    // tenant: a FIXED_FORM type, a PLATFORM default whose ACTIVE version carries the official
    // PDF (a PlatformTemplateAsset, recorded while the version was DRAFT, as the trigger
    // requires) and one SIGNATURE field for the `employee` role. The mocked object storage
    // returns '%PDF-1.4 pact source bytes' for every read, so the asset records that digest;
    // with no prefilled field the frozen revision is those bytes. A fixed form is visible to
    // every entitled tenant, so the state hides it from the tenants of the two states above
    // (TenantTemplateVisibility) — their lists stay exactly as contracted.
    'an Aramo fixed form tagged sign is visible to the tenant': async () => {
      await withClient(async (c) => {
        const FORM_TENANT = '11111111-1111-7111-8111-1111111111f6';
        const TYPE = 'd0c4c000-0000-7000-8000-0000000000f0';
        const TPL = 'd0c4c000-0000-7000-8000-0000000000f1';
        const VER = 'd0c4c000-0000-7000-8000-0000000000f2';
        const ASSET = 'd0c4c000-0000-7000-8000-0000000000f3';
        const ACTOR = 'd0c4c000-0000-7000-8000-0000000000ac';
        const SHA = (require('node:crypto') as typeof import('node:crypto')).createHash('sha256').update(Buffer.from('%PDF-1.4 pact source bytes', 'utf8')).digest('hex');
        await c.query(`ALTER TABLE identity."Tenant" ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'PROVISIONED'`);
        await c.query(
          `INSERT INTO identity."Tenant" (id, name, status, is_active, updated_at) VALUES ($1::uuid, 'pact-tp6-fixed-form', 'ACTIVE', true, now()) ON CONFLICT (id) DO NOTHING`,
          [FORM_TENANT],
        );
        await c.query(
          `INSERT INTO documents."DocumentType" ("id","tenant_id","key","name","description","scope","execution_mode_default","retention_class","system_defined","active","type_class","template_kind","products","category")
           VALUES ($1::uuid,NULL,'PACT_FIXED_FORM','Pact fixed form','Fixed legal form (pact seed).','SYSTEM','SINGLE_SIGNATURE','CONTRACT_RECORD',false,true,'TEMPLATE','FIXED_FORM',ARRAY['sign'],'Employment')
           ON CONFLICT ("id") DO NOTHING`,
          [TYPE],
        );
        await c.query(`DELETE FROM documents."IdempotencyKey" WHERE "tenant_id" = $1::uuid`, [FORM_TENANT]);
        const exists = await c.query(`SELECT 1 FROM documents."DocumentTemplate" WHERE "id" = $1::uuid`, [TPL]);
        if (exists.rowCount === 0) {
          await c.query(
            `INSERT INTO documents."DocumentTemplate" ("id","tenant_id","owner_scope","document_type_id","client_id","name","description","template_kind","status","current_version_id","products","created_by","updated_at")
             VALUES ($1::uuid,NULL,'PLATFORM',$2::uuid,NULL,'Employment eligibility form',NULL,'UPLOADED_PDF','DRAFT',NULL,ARRAY['sign'],$3::uuid,now())`,
            [TPL, TYPE, ACTOR],
          );
          await c.query(
            `INSERT INTO documents."TemplateVersion" ("id","tenant_id","template_id","version_number","status","render_schema_version","field_schema","created_by")
             VALUES ($1::uuid,NULL,$2::uuid,1,'DRAFT','fixed-form-pdf-v1',$3::jsonb,$4::uuid)`,
            [
              VER,
              TPL,
              JSON.stringify({
                render_schema_version: 'fixed-form-pdf-v1',
                title: 'Employment eligibility form',
                pdf: { asset_id: ASSET, sha256: SHA, byte_size: 26, page_count: 1, pages: [{ width: 612, height: 792 }] },
                signing: { roles: [{ role_key: 'employee', label: 'Employee', kind: 'SIGNER', order: 1 }], routing_mode: 'PARALLEL' },
              }),
              ACTOR,
            ],
          );
          await c.query(
            `INSERT INTO documents."PlatformTemplateAsset" ("id","template_version_id","storage_key","mime","sha256","byte_size","page_count","created_by")
             VALUES ($1::uuid,$2::uuid,$3,'application/pdf',$4,26,1,$5::uuid)`,
            [ASSET, VER, `documents/platform/template-assets/${VER}/${SHA}.pdf`, SHA, ACTOR],
          );
          await c.query(
            `INSERT INTO documents."TemplateFieldDefinition" ("id","template_version_id","field_key","field_type","binding_key","required","page_number","x","y","width","height","signer_role","ordinal")
             VALUES (gen_random_uuid(),$1::uuid,'employee_signature','SIGNATURE',NULL,true,0,72,72,160,32,'employee',0)`,
            [VER],
          );
          await c.query(`UPDATE documents."TemplateVersion" SET "status" = 'ACTIVE', "activated_at" = now() WHERE "id" = $1::uuid`, [VER]);
          await c.query(`UPDATE documents."DocumentTemplate" SET "status" = 'ACTIVE', "current_version_id" = $2::uuid WHERE "id" = $1::uuid`, [TPL, VER]);
        }
        for (const other of [TENANT_ID, '11111111-1111-7111-8111-1111111111a6']) {
          await c.query(
            `INSERT INTO documents."TenantTemplateVisibility" ("tenant_id","template_id","hidden","updated_by","updated_at") VALUES ($1::uuid,$2::uuid,true,$3::uuid,now())
             ON CONFLICT ("tenant_id","template_id") DO UPDATE SET "hidden" = true`,
            [other, TPL, ACTOR],
          );
        }
      });
    },
    // Amendment M-A6 §3 — a TENANT rtr-html-v1 template with signing roles (2 SIGNER + 1 CC)
    // under its OWN tenant (so the lists of the default-template state never include it).
    // No selection: it is usable but not the automatic per-type choice (resolution AVAILABLE).
    'a tenant template with signing roles is usable for the tenant': async () => {
      await withClient(async (c) => {
        const ROLES_TENANT = '11111111-1111-7111-8111-1111111111a6';
        const TPL = 'd0c4c000-0000-7000-8000-0000000000a1';
        const VER = 'd0c4c000-0000-7000-8000-0000000000a2';
        const RTR_TYPE = 'd0c50005-0000-7000-8000-000000000001';
        const ACTOR = 'd0c4c000-0000-7000-8000-0000000000ac';
        await c.query(`ALTER TABLE identity."Tenant" ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'PROVISIONED'`);
        await c.query(
          `INSERT INTO identity."Tenant" (id, name, status, is_active, updated_at) VALUES ($1::uuid, 'pact-m-a6-roles', 'ACTIVE', true, now()) ON CONFLICT (id) DO NOTHING`,
          [ROLES_TENANT],
        );
        await c.query(
          // TEMPLATE-PRODUCT-1 §5.1/§5.4 — Sign renders only configured EDITABLE types tagged
          // `sign`: the type carries its §4.1 backfill (EDITABLE, {ats,sign}, Recruiting), which
          // the TP-3 migration applies only to a row that exists when it runs.
          `INSERT INTO documents."DocumentType" ("id","tenant_id","key","name","description","scope","execution_mode_default","retention_class","system_defined","active","type_class","template_kind","products","category")
           VALUES ($1::uuid,NULL,'RIGHT_TO_REPRESENT','Right to Represent','Talent authorization (pact seed).','SYSTEM','SINGLE_SIGNATURE','CONTRACT_RECORD',true,true,'TEMPLATE','EDITABLE',ARRAY['ats','sign'],'Recruiting')
           ON CONFLICT ("id") DO UPDATE SET "type_class" = 'TEMPLATE', "template_kind" = 'EDITABLE', "products" = ARRAY['ats','sign'], "active" = true`,
          [RTR_TYPE],
        );
        await c.query(`DELETE FROM documents."IdempotencyKey" WHERE "tenant_id" = $1::uuid`, [ROLES_TENANT]);
        await c.query(
          // TEMPLATE-PRODUCT-1 §6.1/§6.3 — a tenant template carries its type's tags (server-
          // written); Sign lists only templates tagged `sign`.
          `INSERT INTO documents."DocumentTemplate" ("id","tenant_id","owner_scope","document_type_id","client_id","name","description","template_kind","status","current_version_id","products","created_by","updated_at")
           VALUES ($1::uuid,$2::uuid,'TENANT',$3::uuid,NULL,'Mutual Agreement','Two-party agreement (pact seed).','GENERATED','ACTIVE',NULL,ARRAY['ats','sign'],$4::uuid,now())
           ON CONFLICT ("id") DO UPDATE SET "products" = ARRAY['ats','sign']`,
          [TPL, ROLES_TENANT, RTR_TYPE, ACTOR],
        );
        await c.query(
          `INSERT INTO documents."TemplateVersion" ("id","tenant_id","template_id","version_number","status","render_schema_version","field_schema","created_by","activated_at")
           VALUES ($1::uuid,$2::uuid,$3::uuid,1,'ACTIVE','rtr-html-v1',$4::jsonb,$5::uuid,now())
           ON CONFLICT ("id") DO NOTHING`,
          [
            VER,
            ROLES_TENANT,
            TPL,
            JSON.stringify({
              render_schema_version: 'rtr-html-v1',
              title: 'Mutual Agreement',
              html: '<p>Agreement for <span data-field="requisition.title"></span>.</p>',
              logo: null,
              signing: {
                roles: [
                  { role_key: 'client', label: 'Client', kind: 'SIGNER', order: 1 },
                  { role_key: 'agency', label: 'Agency', kind: 'SIGNER', order: 2 },
                  { role_key: 'hr_copy', label: 'HR copy', kind: 'CC', order: 3 },
                ],
                routing_mode: 'SEQUENTIAL',
              },
            }),
            ACTOR,
          ],
        );
        await c.query(`UPDATE documents."DocumentTemplate" SET "current_version_id" = $2::uuid WHERE "id" = $1::uuid AND "current_version_id" IS NULL`, [TPL, VER]);
      });
    },
    // ===== TEMPLATE-FIELDS-1 F-19 — an editable template with fields placed in its text =====
    // A tenant template (tagged `sign` only: F-17) whose ACTIVE rtr-html-v3 version carries two
    // inline markers and their TemplateFieldDefinition rows (NULL geometry: positions are computed
    // per render, F-10). "Use" returns the rows with this render's positions + inline_fields. Its
    // own tenant, so it never shows in the other lists. Rows are written while the version is a
    // DRAFT (the M-A6 §3.4 immutability trigger), then it is activated.
    'a tenant template with fields in its text is usable for the tenant': async () => {
      await withClient(async (c) => {
        const FIELDS_TENANT = '11111111-1111-7111-8111-1111111111c3';
        const TPL = 'd0c4c000-0000-7000-8000-0000000000c1';
        const VER = 'd0c4c000-0000-7000-8000-0000000000c2';
        const RTR_TYPE = 'd0c50005-0000-7000-8000-000000000001';
        const ACTOR = 'd0c4c000-0000-7000-8000-0000000000ac';
        await c.query(`ALTER TABLE identity."Tenant" ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'PROVISIONED'`);
        await c.query(
          `INSERT INTO identity."Tenant" (id, name, status, is_active, updated_at) VALUES ($1::uuid, 'pact-template-fields-1', 'ACTIVE', true, now()) ON CONFLICT (id) DO NOTHING`,
          [FIELDS_TENANT],
        );
        await c.query(
          `INSERT INTO documents."DocumentType" ("id","tenant_id","key","name","description","scope","execution_mode_default","retention_class","system_defined","active","type_class","template_kind","products","category")
           VALUES ($1::uuid,NULL,'RIGHT_TO_REPRESENT','Right to Represent','Talent authorization (pact seed).','SYSTEM','SINGLE_SIGNATURE','CONTRACT_RECORD',true,true,'TEMPLATE','EDITABLE',ARRAY['ats','sign'],'Recruiting')
           ON CONFLICT ("id") DO UPDATE SET "type_class" = 'TEMPLATE', "template_kind" = 'EDITABLE', "products" = ARRAY['ats','sign'], "active" = true`,
          [RTR_TYPE],
        );
        await c.query(`DELETE FROM documents."IdempotencyKey" WHERE "tenant_id" = $1::uuid`, [FIELDS_TENANT]);
        const exists = await c.query(`SELECT 1 FROM documents."DocumentTemplate" WHERE "id" = $1::uuid`, [TPL]);
        if (exists.rowCount === 0) {
          await c.query(
            `INSERT INTO documents."DocumentTemplate" ("id","tenant_id","owner_scope","document_type_id","client_id","name","description","template_kind","status","current_version_id","products","created_by","updated_at")
             VALUES ($1::uuid,$2::uuid,'TENANT',$3::uuid,NULL,'Employee Handbook','Handbook acknowledgement (pact seed).','GENERATED','ACTIVE',NULL,ARRAY['sign'],$4::uuid,now())`,
            [TPL, FIELDS_TENANT, RTR_TYPE, ACTOR],
          );
          await c.query(
            `INSERT INTO documents."TemplateVersion" ("id","tenant_id","template_id","version_number","status","render_schema_version","field_schema","created_by")
             VALUES ($1::uuid,$2::uuid,$3::uuid,1,'DRAFT','rtr-html-v3',$4::jsonb,$5::uuid)`,
            [
              VER,
              FIELDS_TENANT,
              TPL,
              JSON.stringify({
                render_schema_version: 'rtr-html-v3',
                title: 'Employee Handbook',
                html:
                  '<p>I have read the Employee Handbook. Initials: <span data-sign-field="employee_initials"></span></p>' +
                  '<p>Signed: <span data-sign-field="employee_signature"></span></p>',
                logo: null,
                signing: { roles: [{ role_key: 'employee', label: 'Employee', kind: 'SIGNER', order: 1 }], routing_mode: 'PARALLEL' },
              }),
              ACTOR,
            ],
          );
          for (const [key, type, ordinal] of [
            ['employee_initials', 'INITIALS', 0],
            ['employee_signature', 'SIGNATURE', 1],
          ] as const) {
            await c.query(
              `INSERT INTO documents."TemplateFieldDefinition" ("id","template_version_id","field_key","field_type","binding_key","required","page_number","x","y","width","height","signer_role","ordinal")
               VALUES (gen_random_uuid(),$1::uuid,$2,$3,NULL,true,NULL,NULL,NULL,NULL,NULL,'employee',$4)`,
              [VER, key, type, ordinal],
            );
          }
          await c.query(`UPDATE documents."TemplateVersion" SET "status" = 'ACTIVE', "activated_at" = now() WHERE "id" = $1::uuid`, [VER]);
          await c.query(`UPDATE documents."DocumentTemplate" SET "current_version_id" = $2::uuid WHERE "id" = $1::uuid`, [TPL, VER]);
        }
      });
    },
    // ===== TEMPLATE-PRODUCT-1 §8.3 / §8.5 — sign-service → apps/documents-service Studio + "Use as it is" =====
    // The T-5 Aramo RTR default (tagged {ats,sign}) + a PERSONAL tenant whose owner holds
    // document_template:author + :manage through a live role grant (the Studio reads the
    // person's grants, never a token). The tenant's own templates are cleared first, so every
    // interaction starts with nothing adopted (Use as it is / adopt are 201, not 409).
    'a personal account may adopt and use Aramo templates tagged sign': async () => {
      await stateHandlers['an Aramo default template is resolvable for the tenant']!();
      await withClient(async (c) => {
        const PERSONAL = '11111111-1111-7111-8111-1111111111b7';
        const OWNER = 'd0c4c000-0000-7000-8000-0000000000b7';
        const ROLE = 'd0c4c000-0000-7000-8000-0000000000b8';
        await c.query(`ALTER TABLE identity."Tenant" ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'PROVISIONED'`);
        await c.query(
          `INSERT INTO identity."Tenant" (id, name, status, is_active, updated_at, kind) VALUES ($1::uuid, 'pact-tp7-personal', 'ACTIVE', true, now(), 'PERSONAL')
           ON CONFLICT (id) DO UPDATE SET kind = 'PERSONAL', status = 'ACTIVE'`,
          [PERSONAL],
        );
        // TEMPLATE-PRODUCT-1 §6.3 (TP-5) — the Studio drives the same library / adopt code as
        // Org Home, which offers only defaults whose products ∩ E ≠ ∅: a Sign account holds
        // `sign` (a sign session requires it).
        await c.query(
          `INSERT INTO entitlement."TenantEntitlement" (tenant_id, capability, granted_source)
           VALUES ($1::uuid, 'sign', 'PROVISIONING') ON CONFLICT DO NOTHING`,
          [PERSONAL],
        );
        await c.query(`UPDATE documents."DocumentTemplate" SET "products" = ARRAY['ats','sign'] WHERE "id" = 'd0c4c000-0000-7000-8000-0000000000d1'::uuid`);
        await c.query(
          `DELETE FROM documents."TemplateFieldDefinition" WHERE "template_version_id" IN (SELECT "id" FROM documents."TemplateVersion" WHERE "tenant_id" = $1::uuid)`,
          [PERSONAL],
        );
        await c.query(`DELETE FROM documents."TenantTemplateSelection" WHERE "tenant_id" = $1::uuid`, [PERSONAL]);
        await c.query(`UPDATE documents."DocumentTemplate" SET "current_version_id" = NULL WHERE "tenant_id" = $1::uuid`, [PERSONAL]);
        // Documents A3-2 — an activated TemplateVersion is never deleted (template_version_never_delete_activated).
        // This reset is test-fixture teardown, not a product path: the Personal account's adopted copies
        // (and the copy the state below seeds) must go so every interaction starts with nothing adopted.
        // Only that one trigger is set aside, inside one transaction (ALTER TABLE is transactional), so
        // every FK and every other trigger still applies and the guard is back before COMMIT.
        await c.query('BEGIN');
        try {
          await c.query(`ALTER TABLE documents."TemplateVersion" DISABLE TRIGGER template_version_never_delete_activated`);
          await c.query(`DELETE FROM documents."TemplateVersion" WHERE "tenant_id" = $1::uuid`, [PERSONAL]);
          await c.query(`ALTER TABLE documents."TemplateVersion" ENABLE TRIGGER template_version_never_delete_activated`);
          await c.query(`DELETE FROM documents."DocumentTemplate" WHERE "tenant_id" = $1::uuid`, [PERSONAL]);
          await c.query('COMMIT');
        } catch (e) {
          await c.query('ROLLBACK');
          throw e;
        }
        await c.query(
          `INSERT INTO identity."User" (id, email, display_name, tenant_id, updated_at) VALUES ($1::uuid, 'pact-tp7-owner@example.test', 'Pat Pact', $2::uuid, now()) ON CONFLICT (id) DO NOTHING`,
          [OWNER, PERSONAL],
        );
        await c.query(
          `INSERT INTO identity."UserTenantMembership" (id, user_id, tenant_id, is_active, updated_at) VALUES (gen_random_uuid(), $1::uuid, $2::uuid, true, now()) ON CONFLICT (user_id) DO NOTHING`,
          [OWNER, PERSONAL],
        );
        await c.query(`INSERT INTO identity."Role" (id, key, description, is_active, updated_at) VALUES ($1::uuid, 'pact_tp7_personal_owner', 'TP-7 pact role', true, now()) ON CONFLICT (key) DO NOTHING`, [ROLE]);
        for (const key of ['document_template:read', 'document_template:author', 'document_template:manage']) {
          await c.query(`INSERT INTO identity."Scope" (id, key, description) VALUES (gen_random_uuid(), $1, 'TP-7 pact scope') ON CONFLICT (key) DO NOTHING`, [key]);
          await c.query(
            `INSERT INTO identity."RoleScope" (id, role_id, scope_id)
             SELECT gen_random_uuid(), r.id, s.id FROM identity."Role" r, identity."Scope" s WHERE r.key = 'pact_tp7_personal_owner' AND s.key = $1
             ON CONFLICT (role_id, scope_id) DO NOTHING`,
            [key],
          );
        }
        await c.query(
          `INSERT INTO identity."UserTenantMembershipRole" (id, membership_id, role_id)
           SELECT gen_random_uuid(), m.id, r.id FROM identity."UserTenantMembership" m, identity."Role" r WHERE m.user_id = $1::uuid AND r.key = 'pact_tp7_personal_owner'
           ON CONFLICT (membership_id, role_id) DO NOTHING`,
          [OWNER],
        );
      });
    },
    // ===== TEMPLATE-SYNC-1 (Directive v1.0 LOCKED) S-15 — the `master` object on the Studio =====
    // The Personal account of the state above + an ADOPTED copy of the T-5 Aramo default (d1). So
    // that a newer master version exists without moving the shared default's current version
    // (d2, v1 — other interactions pin it), the copy is based on an earlier RETIRED version
    // (version_number 0) of the same default, added here. Idempotent (fixed ids, ON CONFLICT).
    'a personal account has an adopted copy of an Aramo template with a newer version': async () => {
      await stateHandlers['a personal account may adopt and use Aramo templates tagged sign']!();
      await withClient(async (c) => {
        const PERSONAL = '11111111-1111-7111-8111-1111111111b7';
        const OWNER = 'd0c4c000-0000-7000-8000-0000000000b7';
        const DEFAULT = 'd0c4c000-0000-7000-8000-0000000000d1';
        const RTR_TYPE = 'd0c50005-0000-7000-8000-000000000001';
        const OLD_MASTER_VERSION = 'd0c4c000-0000-7000-8000-0000000000f0';
        const COPY = 'd0c4c000-0000-7000-8000-0000000000f1';
        const COPY_VERSION = 'd0c4c000-0000-7000-8000-0000000000f2';
        await c.query(
          `INSERT INTO documents."TemplateVersion" ("id","tenant_id","template_id","version_number","status","render_schema_version","field_schema","created_by","activated_at","retired_at")
           VALUES ($1::uuid,NULL,$2::uuid,0,'RETIRED','rtr-generated-v1',
             '{"render_schema_version":"rtr-generated-v1","title":"Right to Represent","blocks":[{"type":"TEXT","text":"An earlier version (pact seed)."}]}'::jsonb,
             $3::uuid,now(),now())
           ON CONFLICT ("id") DO NOTHING`,
          [OLD_MASTER_VERSION, DEFAULT, OWNER],
        );
        await c.query(
          `INSERT INTO documents."DocumentTemplate" ("id","tenant_id","owner_scope","document_type_id","client_id","name","description","template_kind","status","current_version_id","products","created_by","updated_at","adopted_from_template_id","adopted_from_version_id")
           VALUES ($1::uuid,$2::uuid,'TENANT',$3::uuid,NULL,'Standard Right to Represent',NULL,'GENERATED','ACTIVE',NULL,ARRAY['ats','sign'],$4::uuid,now(),$5::uuid,$6::uuid)`,
          [COPY, PERSONAL, RTR_TYPE, OWNER, DEFAULT, OLD_MASTER_VERSION],
        );
        await c.query(
          `INSERT INTO documents."TemplateVersion" ("id","tenant_id","template_id","version_number","status","render_schema_version","field_schema","created_by","activated_at","based_on_platform_version_id")
           VALUES ($1::uuid,$2::uuid,$3::uuid,1,'ACTIVE','rtr-html-v1',$4::jsonb,$5::uuid,now(),$6::uuid)`,
          [
            COPY_VERSION,
            PERSONAL,
            COPY,
            JSON.stringify({ render_schema_version: 'rtr-html-v1', title: 'Right to Represent', html: '<p>Our wording.</p>', logo: null }),
            OWNER,
            OLD_MASTER_VERSION,
          ],
        );
        await c.query(`UPDATE documents."DocumentTemplate" SET "current_version_id" = $2::uuid WHERE "id" = $1::uuid`, [COPY, COPY_VERSION]);
        // Sign Field-Test Batch 1 (Directive v1.0 LOCKED) F15-4 — the copy's open DRAFT (the version
        // the Personal Studio opens for its owner) with inline field rows, so the Studio fields read
        // returns labelled rows. A DRAFT keeps the rows deletable by the state above (the M-A6 trigger
        // freezes rows of a non-DRAFT version), and the `master` object reads the current version
        // first, so the TEMPLATE-SYNC-1 interaction is unchanged.
        const COPY_DRAFT = 'd0c4c000-0000-7000-8000-0000000000f4';
        await c.query(
          `INSERT INTO documents."TemplateVersion" ("id","tenant_id","template_id","version_number","status","render_schema_version","field_schema","created_by","based_on_platform_version_id")
           VALUES ($1::uuid,$2::uuid,$3::uuid,2,'DRAFT','rtr-html-v3',$4::jsonb,$5::uuid,$6::uuid)`,
          [
            COPY_DRAFT,
            PERSONAL,
            COPY,
            JSON.stringify({
              render_schema_version: 'rtr-html-v3',
              title: 'Right to Represent',
              html: '<p>Our wording.</p><p>Signed: <span data-sign-field="client_signature"></span> on <span data-sign-field="client_sign_date"></span></p>',
              logo: null,
              signing: { roles: [{ role_key: 'client', label: 'Client', kind: 'SIGNER', order: 1 }], routing_mode: 'PARALLEL' },
            }),
            OWNER,
            OLD_MASTER_VERSION,
          ],
        );
        for (const [key, type, label, ordinal] of [
          ['client_signature', 'SIGNATURE', 'Client signature', 0],
          ['client_sign_date', 'SIGN_DATE', 'Date signed', 1],
        ] as const) {
          await c.query(
            `INSERT INTO documents."TemplateFieldDefinition" ("id","template_version_id","field_key","field_type","binding_key","required","page_number","x","y","width","height","signer_role","ordinal","label")
             VALUES (gen_random_uuid(),$1::uuid,$2,$3,NULL,true,NULL,NULL,NULL,NULL,NULL,'client',$4,$5)`,
            [COPY_DRAFT, key, type, ordinal, label],
          );
        }
      });
    },
  };
  return stateHandlers;
}

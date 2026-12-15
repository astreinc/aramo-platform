import { describe, expect, it, vi } from 'vitest';

import {
  EVENT_TYPES,
  IdentityAuditRepository,
  TENANT_SCOPED_EVENT_TYPES,
} from '../lib/audit/identity-audit.repository.js';
import type { PrismaService } from '../lib/prisma/prisma.service.js';

const USER_ID = '01900000-0000-7000-8000-000000000001';
const TENANT_ID = '01900000-0000-7000-8000-0000000000aa';

function makePrisma(create: ReturnType<typeof vi.fn>): PrismaService {
  return { identityAuditEvent: { create } } as unknown as PrismaService;
}

describe('IdentityAuditRepository — PR-8.0a-Reground §6 amendment', () => {
  // Test 4: 4 new event_types accepted without closed-set violation.
  it('accepts the 4 new session.* event_types without throwing', async () => {
    const create = vi.fn().mockResolvedValue({ id: 'r' });
    const repo = new IdentityAuditRepository(makePrisma(create));

    const newTypes = [
      'identity.session.issued',
      'identity.session.refreshed',
      'identity.session.revoked',
      'identity.session.reuse_detected',
    ] as const;

    for (const event_type of newTypes) {
      await expect(
        repo.writeEvent({
          event_type,
          actor_type: 'user',
          actor_id: USER_ID,
          tenant_id: TENANT_ID,
          subject_id: USER_ID,
          event_payload: {},
        }),
      ).resolves.toMatchObject({ id: expect.any(String) });
    }
    expect(create).toHaveBeenCalledTimes(4);
  });

  // Test 5: each new event_type is recorded with tenant_id set (tenant-scoped).
  it('writes the 4 new session.* event_types with tenant_id set', async () => {
    const create = vi.fn().mockResolvedValue({ id: 'r' });
    const repo = new IdentityAuditRepository(makePrisma(create));

    const newTypes = [
      'identity.session.issued',
      'identity.session.refreshed',
      'identity.session.revoked',
      'identity.session.reuse_detected',
    ] as const;

    for (const event_type of newTypes) {
      await repo.writeEvent({
        event_type,
        actor_type: 'user',
        actor_id: USER_ID,
        tenant_id: TENANT_ID,
        subject_id: USER_ID,
        event_payload: {},
      });
    }

    for (const call of create.mock.calls) {
      const arg = call[0] as { data: { tenant_id: string | null } };
      expect(arg.data.tenant_id).toBe(TENANT_ID);
    }
  });

  // Schema/catalog test 47: EVENT_TYPES tuple now contains 26 values; arbitrary
  // strings are still rejected.
  // AUTHZ-2: +2 invitation lifecycle events (11 -> 13).
  // AUTHZ-D4a: +9 team-model substrate events (13 -> 22).
  // Settings S2: +1 tenant_setting.updated event (22 -> 23).
  // Settings S3a: +1 tenant_user.disabled event (23 -> 24).
  // Settings S3b: +2 tenant_user.role_assigned + tenant_user.role_removed (24 -> 26).
  // Settings D3: +1 tenant_profile.updated (26 -> 27).
  // Settings D4: +3 site.created + site.updated + site.deactivated (27 -> 30).
  // Domain-Enforcement P2b: +2 domain.verification.requested + domain.verified (30 -> 32).
  // IC-1 PR-1: +1 invitation.rejected_cross_tenant (41 -> 42).
  // IC-3 PR-7: +1 tenant_user.enabled (42 -> 43).
  // DOC-TEMPLATE-ADMIN-RTR-1 A1 §1: +1 document_template.draft_discarded (43 -> 44).
  // ROLES-1 PR-2 §5.3: +2 ROLES1_RECONCILE_GRANT + ROLES1_RECONCILE_REVOKE (44 -> 46).
  // DOC-TEMPLATE-LIB-1 T-6: +2 GLOBAL document_template.withdrawal_published/_cancelled (46 -> 48).
  // TEMPLATE-PRODUCT-1 §3.3: +2 GLOBAL document_template.platform_draft_discarded/_template_deleted (83 -> 85).
  // TEMPLATE-PRODUCT-1 §4.3: +4 GLOBAL document_type.created/updated/retired/deleted (85 -> 89).
  // TEMPLATE-PRODUCT-1 §7.3: +2 tenant-scoped document_template.fixed_form_hidden/_shown (89 -> 91).
  // CONTACTS-1 SD-11: +2 contact.deleted / contact.restored (91 -> 93).
  // Apple Go-Live A1 L-5: +1 GLOBAL external_identity.unlinked (93 -> 94).
  // TEMPLATE-IMPORT-1 W-8: +1 GLOBAL document_template.platform_imported (94 -> 95).
  // TEMPLATE-SYNC-1 S-13: +1 GLOBAL document_template.platform_published, +2 tenant-scoped
  // document_template.draft_from_master / master_version_kept (95 -> 98).
  // SUBDOMAIN-1 S-2: +1 tenant-scoped tenant.subdomain.set (98 -> 99).
  // D-7(b) R-4: +1 tenant-scoped tenant.billing_region_locked (104 -> 105).
  it('EVENT_TYPES contains 105 values (32 + 9 PC-Inc2 tenant-lifecycle + 1 IC-1 cross-tenant refusal + 1 IC-3 PR-7 enable + 1 A1 template draft discard + 2 ROLES-1 reconciliation + 2 T-6 withdrawal + 9 Domain-Enforcement P3 claim/exception/delegation + 12 Sign Personal signup/risk/invite/send-location/attempt-purge + 5 ORG-UX-1 template governance + 3 ORG-UX-1 tenant-user resend/revoke/email-change + 1 M-A8 product access removal + 5 Sign custom roles + 2 TEMPLATE-PRODUCT-1 platform template deletes + 4 TEMPLATE-PRODUCT-1 document type changes + 2 TEMPLATE-PRODUCT-1 fixed-form hide/show + 2 CONTACTS-1 contact delete/restore + 1 A1 sign-in method removal + 1 TEMPLATE-IMPORT-1 platform Word import + 3 TEMPLATE-SYNC-1 platform publish / draft from master / keep my version + 1 SUBDOMAIN-1 address set + 5 Phase 3 org_microsoft connection + 1 D-7(b) billing-region lock; the Feature-Parity §5 Personal → Business upgrade event was removed by Amendment A5) and rejects unlisted', async () => {
    expect(EVENT_TYPES).toHaveLength(105);
    expect(TENANT_SCOPED_EVENT_TYPES.has('identity.tenant.billing_region_locked')).toBe(true);
    expect(TENANT_SCOPED_EVENT_TYPES.has('identity.tenant.subdomain.set')).toBe(true);
    // Sign Feature-Parity §1.21 — the custom Sign role events are tenant-scoped.
    for (const t of [
      'identity.sign_custom_role.created',
      'identity.sign_custom_role.updated',
      'identity.sign_custom_role.deleted',
      'identity.sign_custom_role.assigned',
      'identity.sign_custom_role.unassigned',
    ] as const) {
      expect(EVENT_TYPES, t).toContain(t);
      expect(TENANT_SCOPED_EVENT_TYPES.has(t), t).toBe(true);
    }
    // ORG-UX-1 §5.4 / §8.3 — tenant-scoped governance + Users & invitations events.
    for (const t of [
      'identity.document_template.adopted',
      'identity.document_template.created',
      'identity.document_template.version_activated',
      'identity.document_template.selection_set',
      'identity.document_template.selection_cleared',
      'identity.tenant_user.invitation_resent',
      'identity.tenant_user.invitation_revoked',
      'identity.tenant_user.email_changed',
      'identity.tenant_user.product_access_removed',
    ] as const) {
      expect(TENANT_SCOPED_EVENT_TYPES.has(t), t).toBe(true);
    }
    expect(TENANT_SCOPED_EVENT_TYPES.has('identity.domain.claim.authoritative')).toBe(true);
    expect(TENANT_SCOPED_EVENT_TYPES.has('ROLES1_RECONCILE_GRANT')).toBe(true);
    expect(TENANT_SCOPED_EVENT_TYPES.has('ROLES1_RECONCILE_REVOKE')).toBe(true);
    // T-6 — Aramo default withdrawal events are GLOBAL (a PLATFORM template has no tenant).
    expect(TENANT_SCOPED_EVENT_TYPES.has('identity.document_template.withdrawal_published')).toBe(false);
    expect(TENANT_SCOPED_EVENT_TYPES.has('identity.document_template.withdrawal_cancelled')).toBe(false);
    // TEMPLATE-PRODUCT-1 §3.3 — platform template deletes are GLOBAL too.
    expect(EVENT_TYPES).toContain('identity.document_template.platform_draft_discarded');
    expect(EVENT_TYPES).toContain('identity.document_template.platform_template_deleted');
    expect(EVENT_TYPES).toContain('identity.document_template.platform_imported');
    expect(TENANT_SCOPED_EVENT_TYPES.has('identity.document_template.platform_draft_discarded')).toBe(false);
    expect(TENANT_SCOPED_EVENT_TYPES.has('identity.document_template.platform_template_deleted')).toBe(false);
    expect(TENANT_SCOPED_EVENT_TYPES.has('identity.document_template.platform_imported')).toBe(false);
    // TEMPLATE-SYNC-1 S-13 — publish is GLOBAL; draft from master / keep are tenant-scoped.
    expect(EVENT_TYPES).toContain('identity.document_template.platform_published');
    expect(TENANT_SCOPED_EVENT_TYPES.has('identity.document_template.platform_published')).toBe(false);
    for (const t of ['identity.document_template.draft_from_master', 'identity.document_template.master_version_kept'] as const) {
      expect(EVENT_TYPES, t).toContain(t);
      expect(TENANT_SCOPED_EVENT_TYPES.has(t), t).toBe(true);
    }
    for (const t of ['identity.document_type.created', 'identity.document_type.updated', 'identity.document_type.retired', 'identity.document_type.deleted'] as const) {
      expect(EVENT_TYPES, t).toContain(t);
      expect(TENANT_SCOPED_EVENT_TYPES.has(t), t).toBe(false);
    }
    expect(TENANT_SCOPED_EVENT_TYPES.has('identity.document_template.draft_discarded')).toBe(true);
    expect(TENANT_SCOPED_EVENT_TYPES.has('identity.tenant_user.enabled')).toBe(true);
    expect(TENANT_SCOPED_EVENT_TYPES.has('identity.invitation.rejected_cross_tenant')).toBe(true);
    // Sign Personal (Free) v1.1 — risk events are tenant-scoped; the pilot invite issue is GLOBAL.
    expect(TENANT_SCOPED_EVENT_TYPES.has('identity.personal.risk.restricted')).toBe(true);
    expect(TENANT_SCOPED_EVENT_TYPES.has('identity.personal.invite.issued')).toBe(false);
    // The signup-attempt cleanup is GLOBAL too (no tenant exists for those attempts).
    expect(TENANT_SCOPED_EVENT_TYPES.has('identity.personal.signup.attempts_purged')).toBe(false);
    const create = vi.fn().mockResolvedValue({ id: 'r' });
    const repo = new IdentityAuditRepository(makePrisma(create));

    await expect(
      repo.writeEvent({
        event_type: 'identity.session.bogus' as never,
        actor_type: 'user',
        actor_id: USER_ID,
        tenant_id: TENANT_ID,
        subject_id: USER_ID,
        event_payload: {},
      }),
    ).rejects.toThrow(/event_type outside closed set/);
    expect(create).not.toHaveBeenCalled();
  });

  // Schema/catalog test 48: tenant-scoped index covers all 21 tenant-scoped
  // types. AUTHZ-2 adds invitation.created + invitation.accepted (6 -> 8);
  // AUTHZ-D4a adds 9 team-model substrate events (8 -> 17); Settings S2 adds
  // tenant_setting.updated (17 -> 18); Settings S3a adds
  // tenant_user.disabled (18 -> 19); Settings S3b adds tenant_user.
  // role_assigned + tenant_user.role_removed (19 -> 21).
  // Settings D3 adds tenant_profile.updated (21 -> 22).
  // Settings D4 adds site.created + site.updated + site.deactivated (22 -> 25).
  // Domain-Enforcement P2b adds domain.verification.requested + domain.verified (25 -> 27).
  // IC-3 PR-7 adds tenant_user.enabled (27 -> 28).
  it('TENANT_SCOPED_EVENT_TYPES contains all the tenant-scoped values', () => {
    const expected = [
      'identity.tenant.created',
      'identity.membership.created',
      'identity.session.issued',
      'identity.session.refreshed',
      'identity.session.revoked',
      'identity.session.reuse_detected',
      'identity.invitation.created',
      'identity.invitation.accepted',
      // IC-1 PR-1 — cross-tenant invitation refusal (scoped to the target tenant).
      'identity.invitation.rejected_cross_tenant',
      // AUTHZ-D4a — 9 team-model substrate events.
      'identity.management_edge.set',
      'identity.management_edge.cleared',
      'identity.team.created',
      'identity.team.membership.added',
      'identity.team.membership.removed',
      'identity.team.client_ownership.added',
      'identity.team.client_ownership.removed',
      'identity.user_client_assignment.created',
      'identity.user_client_assignment.removed',
      // Settings S2 — tenant-config write event.
      'identity.tenant_setting.updated',
      // Settings S3a — tenant-user lifecycle DISABLE event.
      'identity.tenant_user.disabled',
      // IC-3 PR-7 — tenant-user lifecycle ENABLE event (identity + IdP confirmed).
      'identity.tenant_user.enabled',
      // Settings S3b — tenant-user role-assign events (per-delta gating).
      'identity.tenant_user.role_assigned',
      'identity.tenant_user.role_removed',
      // Settings D3 — tenant-profile update event.
      'identity.tenant_profile.updated',
      // Settings D4 — sites/branches CRUD events.
      'identity.site.created',
      'identity.site.updated',
      'identity.site.deactivated',
      // Domain-Enforcement P2b — DNS-TXT verification events.
      'identity.domain.verification.requested',
      'identity.domain.verified',
      // Platform-Console Increment-2 PR-1 — 9 tenant-lifecycle events.
      'tenant.provisioned',
      'tenant.owner_invite.sent',
      'tenant.owner_invite.accepted',
      'tenant.activated',
      'tenant.suspended',
      'tenant.reactivated',
      'tenant.offboarding_started',
      'tenant.closed',
      'tenant.lifecycle_transition_rejected',
      // DOC-TEMPLATE-ADMIN-RTR-1 A1 §1 — template draft discard audit.
      'identity.document_template.draft_discarded',
      // ROLES-1 PR-2 §5.3 — the reconciliation migration's grant / removal rows.
      'ROLES1_RECONCILE_GRANT',
      'ROLES1_RECONCILE_REVOKE',
      // Sign Personal (Free) v1.1 — signup + risk-state events.
      'identity.personal.signup.provisioned',
      'identity.personal.signup.lapsed',
      'identity.personal.risk.review_flagged',
      'identity.personal.risk.step_up_required',
      'identity.personal.risk.phone_verified',
      'identity.personal.risk.restricted',
      'identity.personal.risk.review_cleared',
      'identity.personal.risk.reinstated',
      'identity.personal.risk.closed',
      'identity.personal.risk.send_location_signal',
      // Sign Feature-Parity §1.21 — custom Sign role events.
      'identity.sign_custom_role.created',
      'identity.sign_custom_role.updated',
      'identity.sign_custom_role.deleted',
      'identity.sign_custom_role.assigned',
      'identity.sign_custom_role.unassigned',
      // CONTACTS-1 SD-11 — contact soft delete / restore.
      'identity.contact.deleted',
      'identity.contact.restored',
      // TEMPLATE-SYNC-1 S-13 — draft from master / keep my version.
      'identity.document_template.draft_from_master',
      'identity.document_template.master_version_kept',
      // SUBDOMAIN-1 S-2 — an organization's Aramo address set.
      'identity.tenant.subdomain.set',
      // Phase 3 R-3 — the organization Microsoft 365 connection.
      'identity.org_microsoft.connected',
      'identity.org_microsoft.disconnected',
      'identity.org_microsoft.products_updated',
      'identity.org_microsoft.site_granted',
      'identity.org_microsoft.site_revoked',
    ];
    expect(TENANT_SCOPED_EVENT_TYPES.size).toBe(87); // D-7(b) R-4 +1 tenant.billing_region_locked; Phase 3 R-3 +5 org_microsoft.*; SUBDOMAIN-1 +1 tenant.subdomain.set; TEMPLATE-SYNC-1 +2 draft_from_master/master_version_kept; TEMPLATE-PRODUCT-1 §7.3 +2 fixed_form_hidden/_shown; CONTACTS-1 +2 contact.deleted/restored; Sign custom roles +5; (Feature-Parity §5 tenant.upgraded_to_business removed by A5); M-A8 +1 tenant_user.product_access_removed; Personal send-location +1; ORG-UX-1 +8 (5 template governance + 3 tenant-user resend/revoke/email-change). // IC-3 PR-7 +1 tenant_user.enabled; A1 +1 draft_discarded; ROLES-1 PR-2 +2; P3 +9; Personal +10
    for (const t of expected) {
      expect(TENANT_SCOPED_EVENT_TYPES.has(t as never)).toBe(true);
    }
  });

  // Index-mapping enforcement: tenant-scoped event with null tenant_id is rejected.
  it('rejects a tenant-scoped session event written with null tenant_id', async () => {
    const create = vi.fn();
    const repo = new IdentityAuditRepository(makePrisma(create));

    await expect(
      repo.writeEvent({
        event_type: 'identity.session.issued',
        actor_type: 'user',
        actor_id: USER_ID,
        tenant_id: null,
        subject_id: USER_ID,
        event_payload: {},
      }),
    ).rejects.toThrow(/tenant-scoped/);
    expect(create).not.toHaveBeenCalled();
  });
});

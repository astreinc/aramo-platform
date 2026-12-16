import { Module } from '@nestjs/common';
import { AiDraftModule } from '@aramo/ai-draft';
import { AuthModule } from '@aramo/auth';
import { AuthorizationModule } from '@aramo/authorization';
import { CommercePlanAccessModule } from '@aramo/commerce-contracts';
import { JobDomainModule } from '@aramo/job-domain';
import { CanonicalReconcileModule } from '@aramo/canonical-reconcile';
import { PlacementCapacityModule } from '@aramo/placement';
import { SubmittalEligibilityModule } from '@aramo/submittal-eligibility';
import {
  PolicyStore,
  PrismaService as PolicyStorePrismaService,
} from '@aramo/policy-store';

import { PrismaService } from './prisma/prisma.service.js';
import { SetPriorityPolicyService } from './policy/set-priority-policy.service.js';
import {
  RequisitionTransitionPolicyService,
  REQUISITION_POLICY_STORE,
} from './policy/requisition-transition-policy.service.js';
import { RequisitionAssignmentRepository } from './requisition-assignment.repository.js';
import { RequisitionController } from './requisition.controller.js';
import { RequisitionIntakeService } from './requisition-intake.service.js';
import { RequisitionProfileService } from './requisition-profile.service.js';
import { RequisitionRepository } from './requisition.repository.js';
import { RequisitionSkillRequirementRepository } from './requisition-skill-requirement.repository.js';
import { RequisitionEmbeddingRepository } from './requisition-embedding.repository.js';

// RequisitionModule — PR-A3 Gate 5 ATS Batch 2.
//
// Leaf import set (lint:nx-boundaries — no domain back-edges):
//   - AuthModule          → JwtAuthGuard
//   - AuthorizationModule → RolesGuard
//   - CommercePlanAccessModule   → EntitlementGuard
//
// No imports of @aramo/company or @aramo/contact. The cross-schema
// references (company_id, contact_id, company_department_id, recruiter_id,
// owner_id) are UUID-only logical references per Architecture §7.3.
// company_id (CLIENT check) and contact_id (the hiring manager, CONTACTS-1
// HM-1) are validated through ports bound by apps/ats-service
// (COMPANY_CLIENT_CHECK_PORT, REQUISITION_HIRING_MANAGER_VALIDATOR), so this
// module still takes no @aramo/company or @aramo/contact edge.
@Module({
  // Job-Module LB-3 — AiDraftModule (the 2nd declared ai-draft consumer,
  // ADR-0015 v1.2) + JobDomainModule (the seam mint: Job + GoldenProfile).
  // Both are leaf/terminal w.r.t. requisition (no back-edge to requisition);
  // lint:nx-boundaries stays green (the dep graph is acyclic).
  imports: [
    AuthModule,
    AuthorizationModule,
    CommercePlanAccessModule,
    AiDraftModule,
    JobDomainModule,
    // SKILL-TAX Canonical Reconciliation Activation — best-effort producer.
    CanonicalReconcileModule,
    // Track 4 / T4-B1 — PULL the placement-owned capacity projection (§4). Leaf
    // w.r.t. requisition: placement has NO edge back (verified zero-outgoing),
    // so lint:nx-boundaries stays acyclic. Read-only exposure; nothing removed.
    PlacementCapacityModule,
    SubmittalEligibilityModule,
  ],
  controllers: [RequisitionController],
  providers: [
    PrismaService,
    // ADR-0024 PR-7 — the SET_PRIORITY policy gate (R1, repository floor). The
    // policy-store PrismaService is its OWN generated client (lazy DATABASE_URL),
    // distinct from the requisition client above.
    PolicyStorePrismaService,
    // L1-F2 — provide the requisition PolicyStore under a DEDICATED string token,
    // NOT the bare `PolicyStore` class token. A third bare class-token PolicyStore
    // (alongside pipeline's add-talent + this one) shifts what
    // `app.get(PolicyStore, { strict: false })` resolves and breaks the add-talent
    // version-pinning invariant. Both requisition policy gates @Inject this token.
    { provide: REQUISITION_POLICY_STORE, useClass: PolicyStore },
    SetPriorityPolicyService,
    // T1-e — the governed-transition policy gate (§2.2), wired at the same
    // repository floor as SET_PRIORITY. Shares the PolicyStore provider above.
    RequisitionTransitionPolicyService,
    RequisitionRepository,
    RequisitionAssignmentRepository,
    RequisitionProfileService,
    RequisitionIntakeService,
    // GS-2B — the pgvector Requisition embedding repository (lifecycle + OR-union semantic retrieval).
    RequisitionEmbeddingRepository,
    // TIP-E2E INC-2 — expose the requisition-keyed skill-requirement read for the
    // Talent Intelligence requisition-context read-seam adapter (apps/ats-service).
    RequisitionSkillRequirementRepository,
  ],
  exports: [
    RequisitionRepository,
    RequisitionAssignmentRepository,
    RequisitionEmbeddingRepository,
    RequisitionSkillRequirementRepository,
  ],
})
export class RequisitionModule {}

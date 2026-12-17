import { Module } from '@nestjs/common';
import { AuthModule } from '@aramo/auth';
import { AuthorizationModule } from '@aramo/authorization';
import { CommercePlanAccessModule } from '@aramo/commerce-contracts';
import { ObjectStorageModule } from '@aramo/object-storage';
import { TalentRecordModule } from '@aramo/talent-record';

import { AttachmentController } from './attachment.controller.js';
import { AttachmentRepository } from './attachment.repository.js';
import { AttachmentResumeResolver } from './attachment-resume-resolver.js';
import { PrismaService } from './prisma/prisma.service.js';

// AttachmentModule — PR-A4 Gate 5 ATS Batch 3.
//
// Leaf import set (lint:nx-boundaries):
//   - AuthModule          → JwtAuthGuard
//   - AuthorizationModule → RolesGuard
//   - CommercePlanAccessModule   → EntitlementGuard
//   - ObjectStorageModule → ObjectStorageService (A8-3b: the orphan-
//                           sweep coordination on is_resume=true attach;
//                           markResumeCommitted clears the tag baked
//                           into the presigned PUT URL)
//   - TalentRecordModule  → TalentRecordRepository (the only owner path
//                           wired at A4 — the directional attachment →
//                           talent-record edge; no cycle, talent-record
//                           does NOT import attachment)
//
// The attachment owner path depends on TalentRecordModule only — no separate
// identity-lib dependency.
@Module({
  imports: [
    AuthModule,
    AuthorizationModule,
    CommercePlanAccessModule,
    ObjectStorageModule,
    TalentRecordModule,
  ],
  controllers: [AttachmentController],
  // TALENT-INTEL-1 (TI-1B) — AttachmentResumeResolver is the concrete
  // ResumeAttachmentResolver port impl (EDIT/re-extraction ownership seam). It
  // is provided + exported here; the composition layer that owns the EDIT
  // consumer binds it to talent-record's RESUME_ATTACHMENT_RESOLVER token
  // (`{ provide: RESUME_ATTACHMENT_RESOLVER, useExisting: AttachmentResumeResolver }`).
  providers: [PrismaService, AttachmentRepository, AttachmentResumeResolver],
  exports: [AttachmentRepository, AttachmentResumeResolver],
})
export class AttachmentModule {}

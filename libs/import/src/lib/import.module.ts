import { Module } from '@nestjs/common';
import { AuthModule } from '@aramo/auth';
import { AuthorizationModule } from '@aramo/authorization';
import { CompanyModule } from '@aramo/company';
import { ContactModule } from '@aramo/contact';
import { CommercePlanAccessModule } from '@aramo/commerce-contracts';
import { RequisitionModule } from '@aramo/requisition';
import { TalentRecordModule } from '@aramo/talent-record';

import { ImportController } from './import.controller.js';
import { RequisitionImportController } from './requisition-import.controller.js';
import { ImportService } from './import.service.js';
import { MappingSuggestionService } from './mapping/mapping-suggestion.service.js';
import { PrismaService } from './prisma/prisma.service.js';

// ImportModule — PR-A8-1 Gate 5 (the import ENGINE).
//
// Leaf import set (lint:nx-boundaries — directional edges only):
//   - AuthModule          → JwtAuthGuard
//   - AuthorizationModule → RolesGuard
//   - CommercePlanAccessModule   → EntitlementGuard
//   - CompanyModule       → CompanyRepository.createForImport / deleteByImportBatch
//   - ContactModule       → ContactRepository.createForImport / deleteByImportBatch
//   - RequisitionModule   → RequisitionRepository.createForImport / deleteByImportBatch
//   - TalentRecordModule  → TalentRecordRepository.createForImport / deleteByImportBatch
//
// All 4 cross-lib edges are forward (import → target); none of the 4
// target libs imports @aramo/import — no cycle. This is the A6
// saved-list shape: the engine reaches forward to write its target's
// rows; the target lib remains ignorant of the engine.
//
// THE non-negotiable boundary (directive §0): the import engine performs no
// identity resolution — it creates ATS rows only. The integration spec
// asserts this boundary at the import layer.
@Module({
  imports: [
    AuthModule,
    AuthorizationModule,
    CommercePlanAccessModule,
    CompanyModule,
    ContactModule,
    RequisitionModule,
    TalentRecordModule,
  ],
  controllers: [ImportController, RequisitionImportController],
  providers: [PrismaService, ImportService, MappingSuggestionService],
  exports: [ImportService, MappingSuggestionService],
})
export class ImportModule {}

import { Module } from '@nestjs/common';
import { AuthModule } from '@aramo/auth';
import { AuthorizationModule } from '@aramo/authorization';
import { CommercePlanAccessModule } from '@aramo/commerce-contracts';
import { TalentEvidenceModule } from '@aramo/talent-evidence';
import { TalentRecordModule } from '@aramo/talent-record';

import { TalentEducationController } from './talent-education.controller.js';
import { TalentEducationService } from './talent-education.service.js';

// ATS-QA-1 I-4 (L2) — the education WRITE surface, kept apart from the read-only
// Talent 360 composition. It owns no schema: entries + lineage + audit live in
// talent_evidence (TalentEducationRepository).
@Module({
  imports: [
    AuthModule,
    AuthorizationModule,
    CommercePlanAccessModule,
    TalentEvidenceModule,
    TalentRecordModule,
  ],
  controllers: [TalentEducationController],
  providers: [TalentEducationService],
})
export class TalentEducationModule {}

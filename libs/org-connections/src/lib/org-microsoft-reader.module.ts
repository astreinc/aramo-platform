import { Module } from '@nestjs/common';

import { ORG_MICROSOFT_READER_V1 } from './microsoft-contract.js';
import { OrgMicrosoftReaderV1Impl } from './org-microsoft-reader.js';
import { OrgIntegrationPrismaService } from './prisma/org-integration-prisma.service.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-4 — what a consumer imports to read
// the organization's Microsoft connection in-process: ORG_MICROSOFT_READER_V1 → the read-only
// implementation over org_integration (sign-service: SELECT grant only).
@Module({
  providers: [
    OrgIntegrationPrismaService,
    OrgMicrosoftReaderV1Impl,
    { provide: ORG_MICROSOFT_READER_V1, useExisting: OrgMicrosoftReaderV1Impl },
  ],
  exports: [ORG_MICROSOFT_READER_V1],
})
export class OrgMicrosoftReaderModule {}

import { Module } from '@nestjs/common';
import { AuthModule } from '@aramo/auth';
import { AuthorizationModule } from '@aramo/authorization';
import { CommonModule } from '@aramo/common';
import { EntitlementModule } from '@aramo/entitlement';
import { IdentityCoreModule } from '@aramo/identity';
import { OrgIntegrationPrismaService } from '@aramo/org-connections-store';

import {
  ORG_MICROSOFT_APP_CREDENTIAL_SOURCE,
  SecretsManagerOrgMicrosoftCredentialSource,
} from './microsoft-app-credential.source.js';
import { OrgMicrosoftCallbackController } from './microsoft-callback.controller.js';
import { OrgMicrosoftConnectionController } from './microsoft-connection.controller.js';
import { OrgMicrosoftConnectionService } from './microsoft-connection.service.js';
import { OrgMicrosoftGraphClient } from './microsoft-graph.client.js';
import { ORG_MICROSOFT_FETCH, defaultOrgMicrosoftFetch } from './microsoft-http.js';
import { OrgMicrosoftInternalTokenController } from './microsoft-internal-token.controller.js';
import { OrgMicrosoftOAuthStateService } from './microsoft-oauth-state.service.js';
import { OrgMicrosoftTokenCache } from './microsoft-token-cache.js';
import { OrgS2sRequestGuard } from './org-service-request.guard.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED Phase 3b — the organization Microsoft
// 365 connection: 7 tenant-facing routes (6 authenticated + the fixed callback) and the private
// token endpoint. org_integration is written here only (aramo_org_rw).
@Module({
  imports: [CommonModule, AuthModule, AuthorizationModule, EntitlementModule, IdentityCoreModule],
  controllers: [OrgMicrosoftConnectionController, OrgMicrosoftCallbackController, OrgMicrosoftInternalTokenController],
  providers: [
    OrgIntegrationPrismaService,
    OrgMicrosoftConnectionService,
    OrgMicrosoftGraphClient,
    OrgMicrosoftOAuthStateService,
    OrgMicrosoftTokenCache,
    OrgS2sRequestGuard,
    { provide: ORG_MICROSOFT_FETCH, useValue: defaultOrgMicrosoftFetch },
    { provide: ORG_MICROSOFT_APP_CREDENTIAL_SOURCE, useClass: SecretsManagerOrgMicrosoftCredentialSource },
  ],
})
export class OrgMicrosoftModule {}

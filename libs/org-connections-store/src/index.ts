// @aramo/org-connections-store — the org_integration Prisma client and the in-process read port
// (Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-2, R-4). Server-side only: it
// imports the generated Prisma client. The contracts (types, paths, S2S scheme, token request) stay
// in @aramo/org-connections, which is pure and safe for the web panel and the Pact consumers.
export { OrgIntegrationPrismaService } from './lib/prisma/org-integration-prisma.service.js';
export {
  OrgMicrosoftReaderV1Impl,
  ORG_MICROSOFT_CONNECTION_SELECT,
  toOrgMicrosoftConnectionV1,
  type OrgMicrosoftConnectionRow,
  type OrgMicrosoftReadClient,
} from './lib/org-microsoft-reader.js';
export { OrgMicrosoftReaderModule } from './lib/org-microsoft-reader.module.js';

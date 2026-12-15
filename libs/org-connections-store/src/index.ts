// @aramo/org-connections-store — the org_integration Prisma client and the v1 connection mapping
// (Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-2, R-4). Server-side only: it
// imports the generated Prisma client. Amendment A2-2 (LOCKED): org-service is its only importer;
// Sign reads the connection through org-service's signed route, never in-process. The contracts (types, paths, S2S scheme, token request) stay
// in @aramo/org-connections, which is pure and safe for the web panel and the Pact consumers.
export { OrgIntegrationPrismaService } from './lib/prisma/org-integration-prisma.service.js';
export {
  ORG_MICROSOFT_CONNECTION_SELECT,
  toOrgMicrosoftConnectionV1,
  type OrgMicrosoftConnectionRow,
} from './lib/org-microsoft-reader.js';

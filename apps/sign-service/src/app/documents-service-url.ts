// Aramo-Documents-Service-Directive-v1_0-LOCKED R-5 (Phase 4a) — the private origin Aramo Sign reads
// templates from: documents-service, over the SAME aramo-sign-s2s-v1 signed channel. Amendment A2:
// the template list and the ONE approved-template contract — Sign fills, renders and stores template
// documents itself. Used by the TEMPLATE adapters only
// (DocumentTemplatesHttpAdapter, DocumentTemplateStudioHttpAdapter). The document-source pull
// (DocumentSourceHttpAdapter) and the Sign events webhook target stay on ats-service
// (DOCUMENTS_API_URL) in Phase 4a: signed and executed documents remain ATS data until 4b / 4c.
// Compose-internal only — the template S2S routes have no public nginx location.
export const DOCUMENTS_SERVICE_DEFAULT_URL = 'http://documents-service:3006';

export function documentsServiceBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return env['DOCUMENTS_SERVICE_URL'] ?? DOCUMENTS_SERVICE_DEFAULT_URL;
}

// Aramo-Documents-Service-Directive-v1_0-LOCKED R-5 (Phase 4a) — the private origin Aramo Sign reads
// templates from: documents-service, over the SAME aramo-sign-s2s-v1 signed channel. Amendment A2:
// the template list and the ONE approved-template contract — Sign fills, renders and stores template
// documents itself. Used by the TEMPLATE adapters only
// (DocumentTemplatesHttpAdapter, DocumentTemplateStudioHttpAdapter). Amendment A3-3 / A3-4 — this is
// Sign's ONLY private origin into another service: the document-source pull from ats-service and
// its DOCUMENTS_API_URL are removed, and the ATS receives Sign's events as a webhook subscription.
// Compose-internal only — the template S2S routes have no public nginx location.
export const DOCUMENTS_SERVICE_DEFAULT_URL = 'http://documents-service:3006';

export function documentsServiceBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return env['DOCUMENTS_SERVICE_URL'] ?? DOCUMENTS_SERVICE_DEFAULT_URL;
}

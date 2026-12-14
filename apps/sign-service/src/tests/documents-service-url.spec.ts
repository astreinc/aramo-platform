import { describe, expect, it } from 'vitest';

import { DOCUMENTS_SERVICE_DEFAULT_URL, documentsServiceBaseUrl } from '../app/documents-service-url.js';

// Aramo-Documents-Service-Directive-v1_0-LOCKED R-5 (Phase 4a) — the template adapters read the
// documents-service origin (DOCUMENTS_SERVICE_URL, compose-internal default); the document-source
// pull and the Sign events target keep DOCUMENTS_API_URL (ats-service) — see
// document-source-http.adapter.spec.ts.
describe('documentsServiceBaseUrl', () => {
  it('defaults to the compose-internal documents-service origin', () => {
    expect(DOCUMENTS_SERVICE_DEFAULT_URL).toBe('http://documents-service:3006');
    expect(documentsServiceBaseUrl({})).toBe('http://documents-service:3006');
  });

  it('DOCUMENTS_SERVICE_URL overrides it; DOCUMENTS_API_URL does not', () => {
    expect(documentsServiceBaseUrl({ DOCUMENTS_SERVICE_URL: 'http://docs.test' })).toBe('http://docs.test');
    expect(documentsServiceBaseUrl({ DOCUMENTS_API_URL: 'http://ats-service:3000' })).toBe('http://documents-service:3006');
  });
});

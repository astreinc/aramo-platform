import { createHash } from 'node:crypto';

import { type ApprovedTemplateResponseV1 } from '@aramo/documents-contracts';
import { type LetterheadModel } from '@aramo/documents-rendering';

import { parseTemplateContent, type ResolvedRtrTemplate } from './rtr-template-resolver.service.js';

// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-2 — what a product
// makes of the approved-template contract's answer: the SAME ResolvedRtrTemplate + LetterheadModel the
// in-process resolver and letterhead produced before A1 (so the fill-in and the PDF are identical for
// the same inputs). The content is re-validated with the shared content-contract parse and the logo
// bytes are re-hashed against the sha the answer carries; anything that does not hold ⇒ null (the
// caller fails closed, DOCUMENTS_SERVICE_UNAVAILABLE documents_malformed). The letterhead name stays
// null here: the product names it from the organization-branding contract.
export function approvedTemplateFromResponse(
  r: ApprovedTemplateResponseV1,
): { template: ResolvedRtrTemplate; letterhead: LetterheadModel | undefined } | null {
  const content = parseTemplateContent(r.render_schema_version, r.content);
  if (content === null) return null;
  let letterhead: LetterheadModel | undefined;
  if (r.letterhead !== null) {
    const bytes = Buffer.from(r.letterhead.image_base64, 'base64');
    if (bytes.byteLength === 0 || createHash('sha256').update(bytes).digest('hex') !== r.letterhead.image_sha256) return null;
    letterhead = { image_bytes: new Uint8Array(bytes), image_format: r.letterhead.image_format, image_sha256: r.letterhead.image_sha256, name: null };
  }
  return {
    template: {
      template_id: r.template_id,
      template_version_id: r.template_version_id,
      template_name: r.template_name,
      version_number: r.version_number,
      render_schema_version: r.render_schema_version,
      content,
      owner_scope: r.owner_scope,
      source: r.source,
    },
    letterhead,
  };
}

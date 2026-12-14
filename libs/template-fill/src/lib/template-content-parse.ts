import { type ApprovedTemplateSource } from '@aramo/documents-contracts';
import { isHtmlContentVersion } from '@aramo/template-content';
import {
  RTR_GENERATED_SCHEMA_V1,
  parseHtmlContent,
  sanitizeRtrHtml,
  type RtrContentBlock,
  type RtrTemplateContent,
  type RtrTemplateContentV1,
} from '@aramo/template-html';

// Aramo-Documents-Service-Amendment-A2-Sign-Fills-Its-Own-Templates-v1_0-LOCKED A2-3 — the resolved
// template shape and the content-contract parse, moved unchanged from @aramo/documents-runtime
// (rtr-template-resolver.service.ts, which re-exports them) so a product fills from the approved-
// template answer without importing the `documents` Prisma library. `source` is the contract's
// ApprovedTemplateSource (the same four values as the resolution service's TemplateResolutionSource).

export interface ResolvedRtrTemplate {
  template_id: string;
  template_version_id: string;
  template_name: string;
  version_number: number;
  render_schema_version: string;
  content: RtrTemplateContent;
  owner_scope: 'PLATFORM' | 'TENANT';
  source: ApprovedTemplateSource;
}

// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-2 — the PURE content-
// contract parse of a version's stored content, shared by the resolver above (documents-service) and
// by a product re-validating the content the approved-template contract returned. Null ⇒ not usable
// (the caller fails closed). An unrecognised render_schema_version ⇒ null.
export function parseTemplateContent(render_schema_version: string, fieldSchema: unknown): RtrTemplateContent | null {
  if (render_schema_version !== RTR_GENERATED_SCHEMA_V1 && !isHtmlContentVersion(render_schema_version)) return null;
  return isHtmlContentVersion(render_schema_version) ? parseHtml(fieldSchema) : parseContent(fieldSchema);
}

// A1 — rtr-html-v1: structurally valid AND still clean under the allowlist (the stored
// html was sanitised at PATCH; a non-canonical / unknown-field html fails closed).
function parseHtml(fieldSchema: unknown): RtrTemplateContent | null {
  const c = parseHtmlContent(fieldSchema);
  if (c === null || c.title.trim().length === 0) return null;
  const res = sanitizeRtrHtml(c.html, undefined, c.render_schema_version);
  if ('issue' in res) return null;
  return { ...c, html: res.html };
}

// Structural validation of the stored field_schema against the rtr-generated-v1
// contract. Closed shape only (INV-9): title + ordered HEADING/TEXT blocks with
// string text. Returns null on any structural mismatch (caller fails closed).
function parseContent(fieldSchema: unknown): RtrTemplateContentV1 | null {
  if (typeof fieldSchema !== 'object' || fieldSchema === null) return null;
  const obj = fieldSchema as Record<string, unknown>;
  if (obj.render_schema_version !== RTR_GENERATED_SCHEMA_V1) return null;
  if (typeof obj.title !== 'string' || obj.title.length === 0) return null;
  if (!Array.isArray(obj.blocks) || obj.blocks.length === 0) return null;
  const blocks: RtrContentBlock[] = [];
  for (const raw of obj.blocks) {
    if (typeof raw !== 'object' || raw === null) return null;
    const b = raw as Record<string, unknown>;
    if (b.type !== 'HEADING' && b.type !== 'TEXT') return null;
    if (typeof b.text !== 'string') return null;
    blocks.push({ type: b.type, text: b.text });
  }
  return { render_schema_version: RTR_GENERATED_SCHEMA_V1, title: obj.title, blocks };
}

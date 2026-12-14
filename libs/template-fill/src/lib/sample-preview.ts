import { AramoError } from '@aramo/common';
import { type InlineFieldRowInput } from '@aramo/documents-contracts';
import { isHtmlContentVersion, placeholderTokenRe } from '@aramo/template-content';
import {
  RTR_GENERATED_SCHEMA_V1,
  hasLogoNode,
  htmlWithSamples,
  inlineFieldLabeller,
  parseHtmlContent,
  sanitizeRtrHtml,
  type HtmlNode,
  type RtrContentBlock,
  type RtrTemplateContentHtmlV1,
  type RtrTemplateContentV1,
} from '@aramo/template-html';

// DOC-TEMPLATE-ADMIN-RTR-1 / Amendment A1 — the sample preview of an editable template version: the
// content validated against the type's closed binding catalog, then every field replaced by its
// catalog sample (or the caller's override). No renderer, no storage.
//
// Aramo-Documents-Service-Amendment-A2-Sign-Fills-Its-Own-Templates-v1_0-LOCKED A2-3 (D-3) — moved
// unchanged out of apps/documents-service RtrTemplateCapabilities (renderSamplePreview,
// validateAgainst, validateHtml, parse, collectTokens), which now delegates here. Aramo Sign builds its
// template preview with this SAME code from the catalog the approved-template contract returns, so no
// Sign value leaves Sign. The catalog is an INPUT (no repository).

/** One allowed binding of the type's catalog (descriptor + the safe preview sample, '' when none). */
export interface SampleCatalogBinding {
  readonly key: string;
  readonly label: string;
  readonly group: string;
  readonly sample: string;
}

/** The type's catalog split as the capability reads it: resolvable bindings + keys without a resolver. */
export interface SampleCatalog {
  readonly allowed: readonly SampleCatalogBinding[];
  readonly unresolvable: ReadonlySet<string>;
}

/** Structurally identical to @aramo/documents TemplateSamplePreview (kept Prisma-free here). */
export interface SamplePreview {
  readonly title: string;
  readonly blocks: ReadonlyArray<{ readonly type: string; readonly text: string }>;
  readonly signature_block?: { readonly printed_name: string | null };
  readonly sample_values?: ReadonlyArray<{ readonly key: string; readonly label: string; readonly value: string }>;
  readonly html?: string;
  readonly logo?: { readonly asset_id: string } | null;
}

export function htmlInvalid(requestId: string, reason: string, keys?: string[]): AramoError {
  return new AramoError('VALIDATION_ERROR', `RTR template content rejected: ${reason}`, 422, {
    requestId,
    details: { reason, ...(keys !== undefined ? { keys } : {}) },
  });
}

function unsupportedBinding(requestId: string, key: string, reason?: 'no_resolver'): AramoError {
  return new AramoError('TEMPLATE_BINDING_UNSUPPORTED', `template content references an unsupported binding: {{${key}}}`, 422, {
    requestId,
    details: { binding_key: key, ...(reason !== undefined ? { reason } : {}) },
  });
}

// Parse + structurally validate the stored field_schema as RTR content V1.
export function parseRtrContentV1(input: { field_schema: unknown; render_schema_version: string; requestId: string }): RtrTemplateContentV1 {
  if (input.render_schema_version !== RTR_GENERATED_SCHEMA_V1) {
    throw new AramoError('VALIDATION_ERROR', `unsupported RTR content version: ${input.render_schema_version}`, 400, { requestId: input.requestId });
  }
  const fs = input.field_schema;
  if (fs === null || typeof fs !== 'object' || Array.isArray(fs)) {
    throw new AramoError('VALIDATION_ERROR', 'RTR content is empty or invalid', 400, { requestId: input.requestId });
  }
  const obj = fs as Record<string, unknown>;
  if (typeof obj.title !== 'string' || !Array.isArray(obj.blocks)) {
    throw new AramoError('VALIDATION_ERROR', 'RTR content must have a string title and a blocks array', 400, { requestId: input.requestId });
  }
  const blocks: RtrContentBlock[] = obj.blocks.map((b) => {
    const bb = b as Record<string, unknown>;
    if ((bb.type !== 'HEADING' && bb.type !== 'TEXT') || typeof bb.text !== 'string') {
      throw new AramoError('VALIDATION_ERROR', 'invalid RTR content block (type must be HEADING|TEXT, text a string)', 400, { requestId: input.requestId });
    }
    return { type: bb.type, text: bb.text };
  });
  return { render_schema_version: RTR_GENERATED_SCHEMA_V1, title: obj.title, blocks };
}

function collectTokens(content: RtrTemplateContentV1): Set<string> {
  const out = new Set<string>();
  for (const text of [content.title, ...content.blocks.map((b) => b.text)]) {
    for (const m of text.matchAll(placeholderTokenRe())) {
      if (m[1] !== undefined) out.add(m[1]);
    }
  }
  return out;
}

// rtr-html-v1 structural + allowlist validation (activation / preview). The stored html was
// sanitised at PATCH; re-checking here keeps activation authoritative.
function validateHtml(
  input: { field_schema: unknown; requestId: string },
  allowedKeys: ReadonlySet<string>,
  unresolvable: ReadonlySet<string>,
): { content: RtrTemplateContentHtmlV1; nodes: HtmlNode[] } {
  const content = parseHtmlContent(input.field_schema);
  if (content === null) throw new AramoError('VALIDATION_ERROR', 'RTR html content is empty or invalid', 400, { requestId: input.requestId });
  const res = sanitizeRtrHtml(content.html, (k) => allowedKeys.has(k), content.render_schema_version);
  if ('issue' in res) {
    if (res.issue.reason === 'unknown_field') {
      const keys = res.issue.keys ?? [];
      const noResolver = keys.length > 0 && keys.every((k) => unresolvable.has(k));
      throw new AramoError('TEMPLATE_BINDING_UNSUPPORTED', `template content references an unsupported binding: ${keys.join(', ')}`, 422, {
        requestId: input.requestId,
        details: { reason: noResolver ? 'no_resolver' : 'unknown_field', keys: res.issue.keys },
      });
    }
    throw htmlInvalid(input.requestId, res.issue.reason, res.issue.keys);
  }
  const hasText = res.nodes.some(function nonEmpty(n): boolean {
    if (n.type === 'text') return n.text.trim().length > 0;
    if (n.tag === 'span' && (n.attrs['data-field'] !== undefined || n.attrs['data-sign-field'] !== undefined)) return true;
    return n.children.some(nonEmpty);
  });
  if (content.title.trim() === '' || !hasText) {
    throw new AramoError('VALIDATION_ERROR', 'template content must have a title and some content', 400, { requestId: input.requestId });
  }
  // A logo node needs a captured logo asset (and vice versa) — fail closed.
  if (hasLogoNode(res.nodes) !== (content.logo !== null && content.logo !== undefined)) {
    throw htmlInvalid(input.requestId, 'logo_asset_mismatch');
  }
  return { content, nodes: res.nodes };
}

// Structure + closed-binding validation against an already-loaded catalog (one catalog read per
// request). Returns the parsed content for the preview.
export function validateContentAgainst(
  cat: SampleCatalog,
  input: { field_schema: unknown; render_schema_version: string; requestId: string },
): { html: { content: RtrTemplateContentHtmlV1; nodes: HtmlNode[] } } | { v1: RtrTemplateContentV1 } {
  const allowedKeys = new Set(cat.allowed.map((d) => d.key));
  if (isHtmlContentVersion(input.render_schema_version)) {
    return { html: validateHtml(input, allowedKeys, cat.unresolvable) };
  }
  const content = parseRtrContentV1(input);
  if (content.title.trim() === '' || content.blocks.length === 0) {
    throw new AramoError('VALIDATION_ERROR', 'template content must have a title and at least one block', 400, { requestId: input.requestId });
  }
  for (const key of collectTokens(content)) {
    if (!allowedKeys.has(key)) {
      throw unsupportedBinding(input.requestId, key, cat.unresolvable.has(key) ? 'no_resolver' : undefined);
    }
  }
  return { v1: content };
}

/** The sample preview of a version's content against its type's catalog (validated first; fails closed). */
export function samplePreviewOf(
  cat: SampleCatalog,
  input: {
    field_schema: unknown;
    render_schema_version: string;
    requestId: string;
    sample_overrides?: Readonly<Record<string, string>>;
    fields?: readonly InlineFieldRowInput[];
  },
): SamplePreview {
  const parsed = validateContentAgainst(cat, input); // validate structure + bindings first (fail closed)
  // DOC-TEMPLATE-LIB-1 T-4 — a tenant-branded preview replaces the sample of an allowed
  // key with the tenant's own value (organization.*); unknown keys are ignored.
  const overrides = input.sample_overrides ?? {};
  const valueOf = (d: SampleCatalogBinding): string =>
    Object.prototype.hasOwnProperty.call(overrides, d.key) ? (overrides[d.key] as string) : d.sample;
  const samples = new Map(cat.allowed.map((d) => [d.key, valueOf(d)]));
  const sub = (text: string): string => text.replace(placeholderTokenRe(), (_whole, key: string) => samples.get(key) ?? `{{${key}}}`);
  const sample_values = cat.allowed.map((d) => ({ key: d.key, label: d.label, value: valueOf(d) }));
  const signature_block = { printed_name: samples.get('talent.full_name') ?? null };
  if ('html' in parsed) {
    const { content, nodes } = parsed.html;
    return {
      title: sub(content.title),
      blocks: [],
      // TEMPLATE-FIELDS-1 F-13 — each inline field is a labelled box (its type and role).
      html: htmlWithSamples(nodes, (key) => samples.get(key) ?? '', inlineFieldLabeller(input.fields ?? [], content.signing)),
      logo: content.logo ? { asset_id: content.logo.asset_id } : null,
      sample_values,
      signature_block,
    };
  }
  const content = parsed.v1;
  return {
    title: sub(content.title),
    blocks: content.blocks.map((b) => ({ type: b.type, text: sub(b.text) })),
    // B2 — the fixed signature block (PRINTED NAME = the talent.full_name sample).
    signature_block,
    sample_values,
  };
}

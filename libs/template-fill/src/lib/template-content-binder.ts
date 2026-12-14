import { AramoError } from '@aramo/common';
import { type LetterheadModel, type RenderModel } from '@aramo/documents-rendering';
import type { OrgTenantBrandingV1 } from '@aramo/org-connections';
import { hasV2Features } from '@aramo/template-content';
import {
  InlineFieldNotPlacedError,
  collectFieldKeys,
  htmlWithSamples,
  isHtmlContent,
  isRtrBindingKey,
  sanitizeRtrHtml,
  toRichBlocks,
  type InlineFieldBox,
  type RtrBindingKey,
  type RtrTemplateContent,
  type RtrTemplateContentHtml,
} from '@aramo/template-html';

// Aramo-Documents-Service-Directive-v1_0-LOCKED R-2 (Phase 4a) — the closed-catalog BINDING CORE,
// split out of apps/ats-service/src/rtr/rtr-template-binding.service.ts unchanged.
//
// RTR-TEMPLATE-1 (§9, §10, INV-8/INV-9): takes resolved template content (ordered HEADING/TEXT
// blocks whose text may embed {{binding.key}} tokens, or the allowlisted html) and a value
// resolver, and returns a fully RESOLVED RenderModel. No arbitrary expressions, no open traversal
// (INV-9) — a token outside the closed catalog is a configuration error; a required value that
// cannot be resolved fails closed BEFORE rendering, so a raw {{token}} or empty value can never
// reach the PDF (§9).
//
// WHERE the values come from is the caller's: ats-service resolves the ATS values (talent,
// requisition, client — RtrTemplateBindingService.bind) and documents-service binds SUPPLIED
// values for Aramo Sign (bindProvided). Both share this one core, so the substitution, the
// letterhead name and every refusal stay identical.
//
// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-4 — this core holds
// NO repository: the tenant's branding (the organization-branding contract, A1-3) is an INPUT, read
// by the caller from org-service. The organization-name rule below is unchanged.

export const TEMPLATE_TOKEN_RE = /\{\{\s*([\w.]+)\s*\}\}/g;

export type BoundRenderModel = RenderModel & { signature_block: { printed_name: string }; bound_html?: string };

// The tenant branding the fill-in reads — the organization-branding contract's fields (A1-3). Null
// when no organization is on record for the tenant.
export type TemplateBranding = OrgTenantBrandingV1;

export interface BindContentInput {
  content: RtrTemplateContent;
  letterhead?: LetterheadModel;
  // A1-4 — the tenant's branding, read by the caller through the organization-branding contract.
  branding: TemplateBranding | null;
  template_version_id: string;
  tenant_id: string;
  requestId: string;
}

export class TemplateContentBinder {

  async bindContent(
    input: BindContentInput,
    resolve: (used: Set<RtrBindingKey>) => Promise<Map<string, string>>,
  ): Promise<BoundRenderModel> {
    if (isHtmlContent(input.content)) return this.bindHtml(input, input.content, resolve);
    const content = input.content;
    const used = this.collectTokens([content.title, ...content.blocks.map((b) => b.text)], input.requestId);
    // B2 (spec §9.3) — the fixed signature block's PRINTED NAME is the bound
    // talent.full_name for EVERY version, whether or not the content references it, so it
    // is always resolved (fail closed when missing, like any other binding).
    used.add('talent.full_name');
    const values = await resolve(used);
    // DOC-TEMPLATE-LIB-1 T-3 (§4.3) — an Aramo default rendered for this tenant may carry
    // the tenant's letterhead (logo captured at render by the orchestrator). A tenant's
    // own rtr-generated-v1 content never receives one, so its output is byte-identical.
    const letterhead = input.letterhead !== undefined ? this.namedLetterhead(input.branding, input.letterhead) : undefined;
    return {
      template_version_id: input.template_version_id,
      // The RENDERER's schema (flat resolved blocks) — distinct from the template
      // content-contract version (rtr-generated-v1). Values are already resolved.
      render_schema_version: 'v1',
      title: this.substitute(content.title, values, input.requestId),
      blocks: content.blocks.map((b) => ({ type: b.type, text: this.substitute(b.text, values, input.requestId) })),
      ...(letterhead !== undefined ? { letterhead } : {}),
      signature_block: { printed_name: values.get('talent.full_name') as string },
    };
  }

  // A1 §2.4 / DOC-TEMPLATE-LIB-1 §4.3 — the organisation name beside the letterhead logo:
  // the tenant's branding label (display_name), else its legal name, else the workspace name.
  namedLetterhead(branding: TemplateBranding | null, letterhead: LetterheadModel): LetterheadModel {
    return { ...letterhead, name: organizationNameOf(branding) };
  }

  // A1 §2.3 — rtr-html-v1: keys come from the data-field nodes (same closed catalog, same
  // fail-closed rules); bound values are substituted as PLAIN TEXT inside the styled runs.
  // The html is re-sanitised here (defence in depth) — a non-clean stored html fails
  // closed as a configuration error.
  async bindHtml(
    input: { letterhead?: LetterheadModel; branding: TemplateBranding | null; template_version_id: string; tenant_id: string; requestId: string },
    content: RtrTemplateContentHtml,
    resolve: (used: Set<RtrBindingKey>) => Promise<Map<string, string>>,
    talentBlock = true,
    box?: InlineFieldBox,
  ): Promise<RenderModel & { signature_block: { printed_name: string }; bound_html: string }> {
    const res = sanitizeRtrHtml(content.html, undefined, content.render_schema_version);
    if ('issue' in res) {
      throw new AramoError('RTR_TEMPLATE_CONFIGURATION_INVALID', `RTR template content is not usable: ${res.issue.reason}`, 422, {
        requestId: input.requestId,
        details: { reason: res.issue.reason, ...(res.issue.keys !== undefined ? { keys: res.issue.keys } : {}) },
      });
    }
    const used = this.collectTokens([content.title], input.requestId);
    for (const key of collectFieldKeys(res.nodes)) {
      if (!isRtrBindingKey(key)) {
        throw new AramoError('RTR_TEMPLATE_CONFIGURATION_INVALID', `RTR template references a binding outside the closed catalog: ${key}`, 422, {
          requestId: input.requestId,
          details: { reason: 'unknown_binding', binding_key: key },
        });
      }
      used.add(key);
    }
    if (talentBlock) used.add('talent.full_name');
    const values = await resolve(used);
    // A1 §2.4 — the organisation name beside the letterhead logo: the tenant's branding
    // label (display_name), else its legal name, else the workspace name.
    const letterhead = input.letterhead !== undefined ? this.namedLetterhead(input.branding, input.letterhead) : undefined;
    const value = (key: string): string => {
      const v = values.get(key);
      if (v === undefined) throw this.missing(key, input.requestId);
      return v;
    };
    return {
      template_version_id: input.template_version_id,
      render_schema_version: 'rich-v1',
      title: this.substitute(content.title, values, input.requestId),
      blocks: [],
      rich_blocks: this.richBlocks(res.nodes, value, box, input.requestId),
      // TEMPLATE-CONTENT-2 C-9 — keep headings with the next block for v2 (and v3, F-1) content only,
      // so v1 content keeps its exact layout.
      ...(hasV2Features(content.render_schema_version) ? { heading_keep_with_next: true } : {}),
      ...(letterhead !== undefined ? { letterhead } : {}),
      signature_block: { printed_name: values.get('talent.full_name') as string },
      // The bound content as allowlisted html (field nodes → <span data-sample> with the
      // REAL value) for the recruiter compose preview. Never rendered by the PDF path.
      bound_html: htmlWithSamples(res.nodes, value),
    };
  }

  // TEMPLATE-FIELDS-1 F-10 — a marker without a row (no box size) is never dropped silently: the
  // render fails (field_not_placed).
  private richBlocks(nodes: Parameters<typeof toRichBlocks>[0], value: (key: string) => string, box: InlineFieldBox | undefined, requestId: string) {
    try {
      return toRichBlocks(nodes, value, box);
    } catch (e) {
      if (!(e instanceof InlineFieldNotPlacedError)) throw e;
      throw new AramoError('RTR_TEMPLATE_CONFIGURATION_INVALID', `the field ${e.field_key} in the text could not be placed`, 422, {
        requestId,
        details: { reason: 'field_not_placed', field_key: e.field_key },
      });
    }
  }

  // Every {{token}} the content uses must be in the closed catalog, else the
  // template is misconfigured (an unknown/prohibited binding — INV-9).
  collectTokens(texts: readonly string[], requestId: string): Set<RtrBindingKey> {
    const out = new Set<RtrBindingKey>();
    for (const text of texts) {
      for (const match of text.matchAll(TEMPLATE_TOKEN_RE)) {
        const key = match[1];
        if (key === undefined) continue;
        if (!isRtrBindingKey(key)) {
          throw new AramoError(
            'RTR_TEMPLATE_CONFIGURATION_INVALID',
            `RTR template references a binding outside the closed catalog: {{${key}}}`,
            422,
            { requestId, details: { reason: 'unknown_binding', binding_key: key } },
          );
        }
        out.add(key);
      }
    }
    return out;
  }

  // Replace every token with its resolved value. A token without a resolved value
  // throws rather than leaving a raw {{token}} in the output (defense in depth).
  private substitute(text: string, values: Map<string, string>, requestId: string): string {
    return text.replace(TEMPLATE_TOKEN_RE, (_whole, key: string) => {
      const value = values.get(key);
      if (value === undefined) throw this.missing(key, requestId);
      return value;
    });
  }

  missing(key: string, requestId: string): AramoError {
    return new AramoError(
      'RTR_TEMPLATE_BINDING_MISSING',
      `required RTR binding {{${key}}} could not be resolved to an authoritative value`,
      422,
      { requestId, details: { binding_key: key } },
    );
  }
}

// TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 5, ruling L-2 — the name the services bind, stamp or
// print as organization.name. A BUSINESS tenant: organizationName below. A PERSONAL tenant:
// the account holder's plain name (the tenant owner's display name; else the stored handle
// without its " (Personal <id8>)" uniqueness fragment) — never the stored handle itself.
// A1-3 / A1-4 — the owner's display name now arrives in the branding (org-service reads it); the rule
// is unchanged.
export type OrganizationNameSource = Pick<TemplateBranding, 'name' | 'kind' | 'display_name' | 'legal_name' | 'owner_display_name'>;

export function organizationNameOf(b: OrganizationNameSource | null): string | null {
  if (b === null || b.kind !== 'PERSONAL') return organizationName(b);
  const holder = (b.owner_display_name ?? '').trim();
  if (holder.length > 0) return holder;
  const plain = personalHandleName(b.name);
  return plain.length > 0 ? plain : null;
}

/** A Personal tenant's stored handle ("Jane Doe (Personal 88df9551)") without its id fragment. */
export function personalHandleName(handle: string): string {
  return handle.replace(/\s*\(Personal [0-9a-f]{8}\)\s*$/i, '').trim();
}

// The tenant's organisation name: branding label (display_name), else legal name, else the
// workspace name. Null when none is on record (unknown tenant).
export function organizationName(
  b: { name: string; display_name: string | null; legal_name: string | null } | null,
): string | null {
  const name = (b?.display_name ?? '').trim() || (b?.legal_name ?? '').trim() || (b?.name ?? '').trim();
  return name.length > 0 ? name : null;
}

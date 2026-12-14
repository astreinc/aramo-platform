import { type LetterheadModel, type RenderModel } from '@aramo/documents-rendering';
import { type InlineFieldRowInput } from '@aramo/documents-contracts';
import {
  collectFieldKeys,
  inlineFieldBoxes,
  isHtmlContent,
  isRtrBindingKey,
  sanitizeRtrHtml,
  signerRoles,
  type RtrBindingKey,
  type RtrTemplateContent,
} from '@aramo/template-html';
import { AramoError } from '@aramo/common';

import { type OrgBrandingReader } from './org-branding.client.js';
import { TemplateContentBinder, organizationNameOf, type TemplateBranding } from './template-content-binder.js';

// Aramo-Documents-Service-Directive-v1_0-LOCKED R-2 (Phase 4a) — the Aramo Sign / organization half
// of the former apps/ats-service RtrTemplateBindingService, moved unchanged. It reads ONLY the
// tenant profile and identity (organization values, the Personal holder's name) — never ATS data;
// the ATS value resolution (talent, requisition, client, recruiter) stays in ats-service. Both
// halves share the closed-catalog binding core (@aramo/documents-runtime TemplateContentBinder).
//
// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-3 / A1-4 — the
// tenant-profile values and the letterhead name come from org-service's organization-branding
// contract (OrgBrandingReader), never from identity tables; the binding core takes them as input.
//
// Aramo-Documents-Service-Amendment-A2-Sign-Fills-Its-Own-Templates-v1_0-LOCKED A2-3 — moved
// unchanged from apps/documents-service (template-engine/template-provided-binding.service.ts) into
// this shared, Prisma-free library: Aramo Sign fills its own templates (preview and "Use") with this
// SAME code, and documents-service keeps using it for its authoring previews.
export class TemplateProvidedBindingService {
  private readonly core = new TemplateContentBinder();

  constructor(private readonly branding: OrgBrandingReader) {}

  // DOC-TEMPLATE-LIB-1 T-5 (§7; ADR-0034 D7) — Aramo Sign has no ATS context: the same
  // closed-catalog binding, but every value is SUPPLIED (the tenant-profile values the
  // caller read + the sender-entered ones). A used key without a supplied value fails
  // closed exactly like an unresolvable ATS value (RTR_TEMPLATE_BINDING_MISSING), so no
  // raw {{token}} or empty value can reach the PDF.
  async bindProvided(input: {
    content: RtrTemplateContent;
    letterhead?: LetterheadModel;
    template_version_id: string;
    tenant_id: string;
    values: ReadonlyMap<string, string>;
    requestId: string;
    // TEMPLATE-FIELDS-1 F-8 — the version's inline field rows (their catalog box sizes).
    inline_fields?: readonly InlineFieldRowInput[];
  }): Promise<RenderModel & { bound_html?: string }> {
    // Amendment M-A6 §3.3 — Sign path: a template with SIGNER roles renders one block per
    // role (the printed name is a SIGNER_NAME placement Sign fills), so talent.full_name
    // is not bound for it. Without `signing` this is exactly the single talent block.
    const roles = isHtmlContent(input.content) ? signerRoles(input.content) : [];
    // The branding names the letterhead only — read only when there is one (as before A1).
    const branding = input.letterhead !== undefined ? await this.branding.read(input.tenant_id, input.requestId) : null;
    if (roles.length > 0 && isHtmlContent(input.content)) {
      const rows = input.inline_fields ?? [];
      const model = await this.core.bindHtml({ ...input, branding }, input.content, async (used) => this.supplied(used, input.values, input.requestId), false, inlineFieldBoxes(rows));
      const { signature_block: _single, ...rest } = model;
      void _single;
      // TEMPLATE-FIELDS-1 F-6 (ruling R-4) — a role with an inline SIGNATURE does not get the
      // appended signature block; the other roles keep theirs.
      const inlineSigners = new Set(rows.filter((r) => r.field_type === 'SIGNATURE' && r.signer_role !== null).map((r) => r.signer_role as string));
      const blocks = roles.filter((r) => !inlineSigners.has(r.role_key)).map((r) => ({ role_key: r.role_key, label: r.label }));
      return { ...rest, ...(blocks.length > 0 ? { signature_blocks: blocks } : {}) };
    }
    return this.core.bindContent({ ...input, branding }, async (used) => {
      const out = new Map<string, string>();
      for (const key of used) {
        const v = (input.values.get(key) ?? '').trim();
        if (v.length === 0) throw this.core.missing(key, input.requestId);
        out.set(key, v);
      }
      return out;
    });
  }

  private supplied(used: ReadonlySet<RtrBindingKey>, values: ReadonlyMap<string, string>, requestId: string): Map<string, string> {
    const out = new Map<string, string>();
    for (const key of used) {
      const v = (values.get(key) ?? '').trim();
      if (v.length === 0) throw this.core.missing(key, requestId);
      out.set(key, v);
    }
    return out;
  }

  // DOC-TEMPLATE-LIB-1 T-5 — every catalog key a content version uses (title + body tokens,
  // or the html field nodes), plus talent.full_name (the fixed signature block's printed
  // name, always bound). Fails closed on an unknown key / unusable html like bind().
  usedKeys(content: RtrTemplateContent, requestId: string): RtrBindingKey[] {
    if (isHtmlContent(content)) {
      const res = sanitizeRtrHtml(content.html, undefined, content.render_schema_version);
      if ('issue' in res) {
        throw new AramoError('RTR_TEMPLATE_CONFIGURATION_INVALID', `RTR template content is not usable: ${res.issue.reason}`, 422, {
          requestId,
          details: { reason: res.issue.reason },
        });
      }
      const used = this.core.collectTokens([content.title], requestId);
      for (const key of collectFieldKeys(res.nodes)) {
        if (!isRtrBindingKey(key)) {
          throw new AramoError('RTR_TEMPLATE_CONFIGURATION_INVALID', `RTR template references a binding outside the closed catalog: ${key}`, 422, {
            requestId,
            details: { reason: 'unknown_binding', binding_key: key },
          });
        }
        used.add(key);
      }
      // M-A6 §3.3 — with SIGNER roles the printed name is Sign-filled, not a template value.
      if (signerRoles(content).length === 0) used.add('talent.full_name');
      return [...used];
    }
    const used = this.core.collectTokens([content.title, ...content.blocks.map((b) => b.text)], requestId);
    used.add('talent.full_name');
    return [...used];
  }

  // DOC-TEMPLATE-LIB-1 T-5 — the tenant-profile values (the SAME sources the ATS resolvers
  // read: organization.* from the tenant branding, recruiting_company.name = the legal name).
  // Only non-blank values; a key the profile lacks is absent (the sender fills it).
  // A1-3 — one organization-branding read (org-service) per call.
  async organizationValues(tenant_id: string, requestId?: string): Promise<Map<string, string>> {
    return organizationValuesOf(await this.branding.read(tenant_id, requestId));
  }
}

/** The organization.* / recruiting_company.name template values a tenant's branding supplies (pure). */
export function organizationValuesOf(b: TemplateBranding | null): Map<string, string> {
  const out = new Map<string, string>();
  const put = (key: RtrBindingKey, v: string | null | undefined): void => {
    const t = (v ?? '').trim();
    if (t.length > 0) out.set(key, t);
  };
  // TEMPLATES-PARITY-1 item 5 (L-2) — a PERSONAL tenant's name is the account holder's.
  put('organization.name', organizationNameOf(b));
  put('organization.address_line1', b?.address_line1);
  put('organization.address_line2', b?.address_line2);
  put('organization.city', b?.city);
  put('organization.region', b?.state_province);
  put('organization.postal_code', b?.postal_code);
  put('organization.country', b?.country_code);
  put('recruiting_company.name', b?.legal_name);
  return out;
}

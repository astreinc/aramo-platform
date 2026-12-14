import { Injectable } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import { type LetterheadModel, type RenderModel } from '@aramo/documents-rendering';
import { TalentRecordRepository } from '@aramo/talent-record';
import { RequisitionRepository } from '@aramo/requisition';
import { CompanyRepository } from '@aramo/company';
import {
  TemplateContentBinder,
  memoizedBranding,
  organizationNameOf,
  type OrgBrandingReader,
  type OrgUserDisplayNameReader,
  type TemplateBranding,
} from '@aramo/documents-runtime';
import { hasInlineFields, isHtmlContent, sanitizeRtrHtml, type RtrBindingKey, type RtrTemplateContent } from '@aramo/template-html';

// RTR-TEMPLATE-1 (§9, §10, INV-8/INV-9) — the server-owned RTR binding resolver.
//
// Takes the resolved template content (ordered HEADING/TEXT blocks whose text may
// embed {{binding.key}} tokens) + authoritative identifiers, resolves ONLY the
// closed binding catalog from authoritative repositories, and returns a fully
// RESOLVED RenderModel for the renderer. The renderer never queries ATS data
// (INV-8): all substitution happens here. No arbitrary expressions, no open
// traversal (INV-9) — a token outside the closed catalog is a configuration
// error; a required value that cannot be resolved fails closed BEFORE rendering,
// so a raw {{token}} or empty value can never reach the PDF (§9).
//
// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-3 / A1-4 — the tenant's
// branding (organization.*, recruiting_company.name = the legal name, the letterhead name, a Personal
// tenant's holder name) is read ONLY through org-service's organization-branding contract
// (OrgBrandingReader), at most once per document and only when the template needs it — never from
// identity tables. Documents Amendment A3 (LOCKED) A3-9 / D-8 — the recruiter's display name
// (recruiter.display_name, the sending USER's) is read through org-service's user display-name operation
// (OrgUserDisplayNameReader, same contract family, fail closed) — the ATS reads no identity table here.

export interface RtrBindingInput {
  // A1 §2.1 — rtr-generated-v1 (title + HEADING/TEXT) or rtr-html-v1 (title + allowlisted html).
  content: RtrTemplateContent;
  // A1 §2.4 — the version's FROZEN logo (bytes read by the orchestrator from the
  // TemplateAsset, sha-verified). Only meaningful for rtr-html-v1 content.
  letterhead?: LetterheadModel;
  template_version_id: string;
  tenant_id: string;
  talent_id: string;
  requisition_id: string;
  company_id: string;
  // DOC-TEMPLATE-ADMIN-RTR-1 (§13 ruling) — the SENDING recruiter (created_by), the
  // authority for recruiter.display_name. Not the requisition owner.
  recruiter_user_id: string;
  requestId: string;
}

@Injectable()
export class RtrTemplateBindingService {
  // Aramo-Documents-Service-Directive-v1_0-LOCKED R-2 (Phase 4a) — the substitution core is shared
  // with documents-service (@aramo/documents-runtime); this service keeps only the ATS VALUE
  // resolution (talent, requisition, client, recruiter). The Aramo Sign path (bindProvided,
  // usedKeys, organizationValues) moved to documents-service.
  private readonly core = new TemplateContentBinder();

  constructor(
    private readonly talent: TalentRecordRepository,
    private readonly requisitions: RequisitionRepository,
    private readonly companies: CompanyRepository,
    private readonly branding: OrgBrandingReader,
    private readonly users: OrgUserDisplayNameReader,
  ) {}

  async bind(input: RtrBindingInput): Promise<RenderModel & { signature_block: { printed_name: string }; bound_html?: string }> {
    // TEMPLATE-FIELDS-1 F-17 (ruling R-9) — ATS never carries inline fields: content with them is
    // refused here (publish / activate already refuse them on an `ats` template).
    if (isHtmlContent(input.content)) {
      const res = sanitizeRtrHtml(input.content.html, undefined, input.content.render_schema_version);
      if (!('issue' in res) && hasInlineFields(res.nodes)) {
        throw new AramoError('RTR_TEMPLATE_CONFIGURATION_INVALID', 'A template with fields in its text cannot be used in ATS', 422, {
          requestId: input.requestId,
          details: { reason: 'inline_fields_not_supported_for_ats' },
        });
      }
    }
    // A1-3 — one organization-branding read per document, only if a value or the letterhead needs it.
    const getBranding = memoizedBranding(this.branding, input.tenant_id, input.requestId);
    const branding = input.letterhead !== undefined ? await getBranding() : null;
    return this.core.bindContent(
      { content: input.content, template_version_id: input.template_version_id, tenant_id: input.tenant_id, letterhead: input.letterhead, branding, requestId: input.requestId },
      (used) => this.resolveValues(used, input, getBranding),
    );
  }

  // Resolve each used binding from its authoritative repository. A missing
  // required value fails closed (RTR_TEMPLATE_BINDING_MISSING). The switch is
  // exhaustive over the closed catalog — a catalog key with no branch is a
  // configuration error, never a silent empty value.
  private async resolveValues(used: Set<RtrBindingKey>, input: RtrBindingInput, getBranding: () => Promise<TemplateBranding | null>): Promise<Map<string, string>> {
    const values = new Map<string, string>();
    // Memoize the requisition read — title + reference both derive from it (one query).
    type ReqFacts = { title: string; requisition_number: number; description: string | null };
    let reqPromise: Promise<ReqFacts | null> | undefined;
    const getReq = (): Promise<ReqFacts | null> => {
      if (reqPromise === undefined) {
        reqPromise = this.requisitions
          .findByIdAdmin({ tenant_id: input.tenant_id, id: input.requisition_id })
          .then((r) =>
            r === null
              ? null
              : { title: r.title, requisition_number: r.requisition_number, description: r.description ?? null },
          );
      }
      return reqPromise;
    };
    // DOC-TEMPLATE-LIB-1 T-3 — the tenant-profile values (organization.* keys), memoized by the caller.
    const setOrganization = async (key: RtrBindingKey, pick: (b: TemplateBranding) => string | null): Promise<void> => {
      const b = await getBranding();
      const v = (b === null ? '' : (pick(b) ?? '')).trim();
      if (v.length === 0) throw this.core.missing(key, input.requestId);
      values.set(key, v);
    };
    // Memoize the talent read — full_name + desired_pay_rate both derive from it.
    let talentPromise: ReturnType<TalentRecordRepository['findById']> | undefined;
    const getTalent = (): ReturnType<TalentRecordRepository['findById']> => {
      if (talentPromise === undefined) talentPromise = this.talent.findById({ tenant_id: input.tenant_id, id: input.talent_id });
      return talentPromise;
    };
    for (const key of used) {
      switch (key) {
        case 'talent.full_name': {
          const t = await getTalent();
          const name = t === null ? '' : `${t.first_name} ${t.last_name}`.trim();
          if (name.length === 0) throw this.core.missing(key, input.requestId);
          values.set(key, name);
          break;
        }
        case 'talent.desired_pay_rate': {
          // Amendment A2 — TalentRecord.desired_pay printed as recorded (leading `$` when it
          // starts with a digit or '.'). The talent's STATED desired rate — never an agreed
          // rate, never agreed_pay_rate.*. Blank/null ⇒ MISSING (fail closed).
          const t = await getTalent();
          const pay = formatDesiredPayRate(t?.desired_pay ?? null);
          if (pay === null) throw this.core.missing(key, input.requestId);
          values.set(key, pay);
          break;
        }
        case 'client.name': {
          // The CLIENT company associated with the requisition (company_id supplied by the
          // authorized RTR request). Never an arbitrary Company.
          const names = await this.companies.findNamesByIds({ tenant_id: input.tenant_id, ids: [input.company_id] });
          const name = (names.get(input.company_id) ?? '').trim();
          if (name.length === 0) throw this.core.missing(key, input.requestId);
          values.set(key, name);
          break;
        }
        case 'requisition.title': {
          const req = await getReq();
          const title = (req?.title ?? '').trim();
          if (title.length === 0) throw this.core.missing(key, input.requestId);
          values.set(key, title);
          break;
        }
        case 'requisition.reference': {
          // Ruling: requisition_number (REQ-N), never the nullable external_req_id.
          const req = await getReq();
          if (req === null) throw this.core.missing(key, input.requestId);
          values.set(key, `REQ-${req.requisition_number}`);
          break;
        }
        case 'requisition.description': {
          // Slice 1 B3 — the exact Requisition's description, flattened to plain text
          // (markup stripped, whitespace normalised, paragraph breaks kept). Null/blank ⇒
          // MISSING (fail closed); never substituted from another field.
          const req = await getReq();
          const text = flattenToPlainText(req?.description ?? '');
          if (text.length === 0) throw this.core.missing(key, input.requestId);
          values.set(key, text);
          break;
        }
        case 'recruiting_company.name': {
          // PO ruling 2026-10-16 — the tenant's LEGAL name (Tenant.legal_name). Null ⇒
          // MISSING (fail closed); never the workspace name or display_name.
          const legal = ((await getBranding())?.legal_name ?? '').trim();
          if (legal.length === 0) throw this.core.missing(key, input.requestId);
          values.set(key, legal);
          break;
        }
        case 'recruiter.display_name': {
          // Ruling: the SENDING recruiter (created_by), not the requisition owner.
          const name = ((await this.users.displayName(input.recruiter_user_id, input.requestId)) ?? '').trim();
          if (name.length === 0) throw this.core.missing(key, input.requestId);
          values.set(key, name);
          break;
        }
        // DOC-TEMPLATE-LIB-1 T-3 (§4.3) — organization (tenant profile) variables.
        case 'organization.name': {
          const name = organizationNameOf(await getBranding());
          if (name === null) throw this.core.missing(key, input.requestId);
          values.set(key, name);
          break;
        }
        case 'organization.address_line1':
          await setOrganization(key, (b) => b.address_line1);
          break;
        case 'organization.address_line2':
          await setOrganization(key, (b) => b.address_line2);
          break;
        case 'organization.city':
          await setOrganization(key, (b) => b.city);
          break;
        case 'organization.region':
          await setOrganization(key, (b) => b.state_province);
          break;
        case 'organization.postal_code':
          await setOrganization(key, (b) => b.postal_code);
          break;
        case 'organization.country':
          await setOrganization(key, (b) => b.country_code);
          break;
        default: {
          // Defense: a catalog key added without a resolver branch fails closed (never a
          // raw token / empty value in the PDF). Unreachable while the catalog + switch agree.
          throw new AramoError(
            'RTR_TEMPLATE_CONFIGURATION_INVALID',
            `no resolver is wired for RTR binding {{${key as string}}}`,
            422,
            { requestId: input.requestId, details: { reason: 'binding_resolver_missing', binding_key: key } },
          );
        }
      }
    }
    return values;
  }
}

// TEMPLATES-PARITY-1 item 5 (ruling L-2) — organizationNameOf / personalHandleName /
// organizationName moved with the binding core to @aramo/documents-runtime (Phase 4a R-2);
// re-exported here so the ATS RTR callers keep one import.
export { organizationName, organizationNameOf, personalHandleName, type OrganizationNameSource } from '@aramo/documents-runtime';

// Slice 1 B3 — flatten a (possibly HTML / rich-text) description to plain text for the
// PDF: block-level tags and <br> become line breaks, every other tag is dropped, the
// common entities are decoded, runs of spaces/tabs collapse to one space per line, and
// 3+ consecutive line breaks collapse to one blank line (paragraph break). Pure.
export function flattenToPlainText(input: string): string {
  const withBreaks = input
    .replace(/\r\n?/g, '\n')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\s*\/\s*(p|div|h[1-6]|ul|ol|blockquote|table|section|article)\s*>/gi, '\n\n')
    .replace(/<\s*\/\s*(li|tr)\s*>/gi, '\n')
    .replace(/<\s*li(\s[^>]*)?>/gi, '\u2022 ')
    .replace(/<[^>]*>/g, '');
  const decoded = withBreaks
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&');
  const lines = decoded.split('\n').map((l) => l.replace(/[ \t\f\v\u00a0]+/g, ' ').trim());
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// Amendment A2 — the app's desired-pay display rule: printed as recorded, with a leading
// `$` when the trimmed value starts with a digit or '.'; a value that already carries a
// currency/prefix (e.g. "$70/hr", "USD 70/hr", "INR 1,00,000") passes through unchanged.
// Blank/null → null (the caller fails closed).
export function formatDesiredPayRate(raw: string | null): string | null {
  const v = (raw ?? '').trim();
  if (v.length === 0) return null;
  return /^[0-9.]/.test(v) ? `$${v}` : v;
}

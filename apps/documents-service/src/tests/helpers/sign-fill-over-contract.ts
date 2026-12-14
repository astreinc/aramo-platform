import { AramoError } from '@aramo/common';
import { buildApprovedTemplateRequest, isApprovedTemplateResponseV1 } from '@aramo/documents-contracts';
import { PdfLibDocumentRenderingAdapter, type RenderModel } from '@aramo/documents-rendering';
import {
  TemplateFill,
  TemplateProvidedBindingService,
  approvedForFill,
  organizationValuesOf,
  type ApprovedForFill,
  type OrgBrandingReader,
} from '@aramo/template-fill';

// Aramo-Documents-Service-Amendment-A2-Sign-Fills-Its-Own-Templates-v1_0-LOCKED A2-3 — TEST-ONLY. The ONE
// shared helper the documents-service integration specs use since the Sign fill routes were removed
// (A2-6): it does what Aramo Sign does (apps/sign-service SignTemplateFillService) against the booted
// documents-service — the ONE approved-template contract over real HTTP, signed aramo-sign-s2s-v1, for
// product `sign` and the chosen template; the answer decoded with the shared library; the organization
// values from the organization-branding stand-in (the same reader the spec binds for documents-service);
// the shared fill-in (TemplateFill) and the real PDF renderer. Results come back in the shape the removed
// routes answered ({ status, body }; a refusal as { error: { code, message, details } }), so each spec
// keeps its status / code assertions. Nothing here writes: the PDF is returned, never stored.

export interface SignFillResult {
  status: number;
  body: Record<string, unknown>;
  // The render model the PDF was made from ("Use" only; bound text observable in the specs).
  model?: RenderModel;
}

function refusal(e: unknown): SignFillResult {
  if (!(e instanceof AramoError)) throw e;
  return { status: e.statusCode, body: { error: { code: e.code, message: e.message, details: e.context.details ?? null } } };
}

/** Records the render model the binding produced (the PDF is rendered from exactly this). */
class RecordingBinding extends TemplateProvidedBindingService {
  last: RenderModel | undefined;
  override async bindProvided(input: Parameters<TemplateProvidedBindingService['bindProvided']>[0]) {
    const model = await super.bindProvided(input);
    this.last = model;
    return model;
  }
}

export function signFillOverContract(opts: { baseUrl: () => string; secret: string; branding: () => OrgBrandingReader }) {
  async function approved(tenant_id: string, template_id: string, letterhead: boolean, actor_id: string): Promise<ApprovedForFill | SignFillResult> {
    const req = buildApprovedTemplateRequest({
      baseUrl: opts.baseUrl(),
      scheme: 'sign',
      body: { tenant_id, document_type_id: null, product: 'sign', client_id: null, letterhead, actor_id, template_id },
      secret: opts.secret,
      nowSec: Math.floor(Date.now() / 1000),
    });
    const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
    const text = await res.text();
    const body = text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (!res.ok) return { status: res.status, body };
    const decoded = isApprovedTemplateResponseV1(body) ? approvedForFill(body) : null;
    if (decoded === null) throw new Error(`the approved-template answer does not decode: ${text.slice(0, 200)}`);
    return decoded;
  }

  const isResult = (x: ApprovedForFill | SignFillResult): x is SignFillResult => 'status' in x;

  return {
    /** The raw approved-template answer (status + JSON). */
    async approvedRaw(tenant_id: string, template_id: string, letterhead = false, actor_id = tenant_id): Promise<SignFillResult> {
      const req = buildApprovedTemplateRequest({
        baseUrl: opts.baseUrl(),
        scheme: 'sign',
        body: { tenant_id, document_type_id: null, product: 'sign', client_id: null, letterhead, actor_id, template_id },
        secret: opts.secret,
        nowSec: Math.floor(Date.now() / 1000),
      });
      const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
      const text = await res.text();
      return { status: res.status, body: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {} };
    },

    /** Sign's preview (was POST /v1/documents/esign/templates/:id/preview). */
    async preview(tenant_id: string, template_id: string, values: Record<string, string>, actor_id = tenant_id, include_pdf = false): Promise<SignFillResult> {
      const a = await approved(tenant_id, template_id, include_pdf, actor_id);
      if (isResult(a)) return a;
      try {
        const brand = await opts.branding().read(tenant_id, 'spec');
        const org = organizationValuesOf(brand);
        const fill = new TemplateFill({ binding: new TemplateProvidedBindingService(opts.branding()), renderer: new PdfLibDocumentRenderingAdapter() });
        const out = await fill.preview({
          approved: a,
          values,
          include_pdf,
          org,
          letterhead: { organization_name: org.get('organization.name') ?? null, logo_available: (brand?.logo_url ?? '').trim().length > 0 },
          tenant_id,
          requestId: 'spec',
        });
        return { status: 200, body: out as unknown as Record<string, unknown> };
      } catch (e) {
        return refusal(e);
      }
    },

    /** Sign's "Use" (was POST /v1/documents/esign/templates/:id/render): the PDF made, nothing stored. */
    async render(tenant_id: string, template_id: string, values: Record<string, string>, actor_id: string): Promise<SignFillResult> {
      const a = await approved(tenant_id, template_id, true, actor_id);
      if (isResult(a)) return a;
      try {
        const org = organizationValuesOf(await opts.branding().read(tenant_id, 'spec'));
        const binding = new RecordingBinding(opts.branding());
        const fill = new TemplateFill({ binding, renderer: new PdfLibDocumentRenderingAdapter() });
        const out = await fill.render({ approved: a, values, org, tenant_id, requestId: 'spec' });
        const { bytes, ...rest } = out;
        return {
          status: 201,
          body: { ...rest, source_sha256: out.sha256, byte_size: bytes.byteLength, pdf: Buffer.from(bytes) } as unknown as Record<string, unknown>,
          ...(binding.last !== undefined ? { model: binding.last } : {}),
        };
      } catch (e) {
        return refusal(e);
      }
    },
  };
}

import { Logger } from '@nestjs/common';
import { PdfLibDocumentRenderingAdapter } from '@aramo/documents-rendering';
import { ApprovedTemplateService } from '@aramo/documents-runtime';
import { TemplateFill, TemplateProvidedBindingService, approvedForFill, organizationValuesOf } from '@aramo/template-fill';
import { describe, expect, it } from 'vitest';

import { FixedFormService } from '../app/documents/fixed-form.service.js';
import { SignFixedFormsService } from '../app/documents/sign-fixed-forms.service.js';
import { SignTemplateLibraryService } from '../app/documents/sign-template-library.service.js';
import { RtrTemplateCapabilities } from '../app/template-engine/rtr-template-capabilities.service.js';

import { ACTOR, PARITY_CASES, TENANT, personalLabel, previewDigest, renderDigest, world } from './helpers/a2-parity-world.js';

// Aramo-Documents-Service-Amendment-A2-Sign-Fills-Its-Own-Templates-v1_0-LOCKED — Acceptance 1: "the same
// Sign template with the same values gives the same PDF bytes before and after (preview and render,
// editable and fixed forms, single-signer and multi-role, Personal and Business)".
//
// BEFORE: the digests below were recorded by running the PRE-A2 documents-service fill code — the
// removed preview / render path (SignTemplateLibraryService.preview / .render, SignFixedFormsService,
// TemplateProvidedBindingService, RtrTemplateCapabilities and fixed-form stamping exactly as at main
// 319e88247), with the real PdfLibDocumentRenderingAdapter and RenderService — over the worlds in
// helpers/a2-parity-world.ts (the preview as Sign showed it: its PERSONAL header label applied). For
// "Use" the PDF digest is of the frozen bytes the documents bucket received.
//
// AFTER (this spec): the SAME worlds through the post-A2 path — documents-service's read-only approved-
// template contract (ApprovedTemplateService + the SignTemplateLibraryService / SignFixedFormsService
// extension), its answer over the wire (JSON) and decoded as Aramo Sign decodes it, the organization
// values from the branding contract, Sign's fill-in (TemplateFill) and the same renderer — must give
// the SAME digests: PDF bytes, the preview Sign shows, and every field / placement / role "Use" hands
// to the envelope. A renderer change that alters the bytes on purpose must re-record them (both sides
// share the renderer, so parity itself is unaffected by such a change).

const GOLDEN: Record<string, { preview: { json: string; pdf: string | null }; render: { pdf: string; json: string } }> = {
  "editable · Aramo default (rtr-generated-v1) · Business · tenant profile logo · single signer": {
    "preview": {
      "json": "e434630631297ada00eb7a2c77a5032ff23f63a3f6b38eced27b0a1b6fc6b011",
      "pdf": "9bde93f5514f1173b5afa9e1ec3ce778e4e3fe1f4df57581f4b2e9501a99b471"
    },
    "render": {
      "pdf": "eab957cf6d620dfbaad49ec87d55e52bce91af1b81464f7d0becacd65c917a71",
      "json": "0d8ff03ab71971b64ea06e382f13b5b88960163a97976f03435041cc97d95e0b"
    }
  },
  "editable · tenant template (rtr-html-v1) · Business · frozen logo · multi-role (2 signers + CC)": {
    "preview": {
      "json": "56016426a4437096458be777d1b4c80587a595f7b1835988665c686dcc27fe9b",
      "pdf": "862907c89a7e363eec5733242a9c9b45226adab736f82a843bbf478296d77d58"
    },
    "render": {
      "pdf": "48fe68374171f50192385003b5c39c6b01855046b35f1c800096a78381e4d305",
      "json": "84cb25a4b81302f5760d3a067e56c74f921f7c204c1bf5d45ccbc16d704bc1f7"
    }
  },
  "editable · Aramo default (rtr-html-v3, fields in the text) · Personal · no logo · one signer role": {
    "preview": {
      "json": "cb6e28e085e1a5c87cc6875471b2ac0234f969a5080782c7299b12dd7ee62c7c",
      "pdf": "c1ef865def2899dcc5558a0293eb3babcfaa5e9e04ba763e9dc94b02b9133274"
    },
    "render": {
      "pdf": "c1ef865def2899dcc5558a0293eb3babcfaa5e9e04ba763e9dc94b02b9133274",
      "json": "1ac65832ffcff3bb45c6d879095cfe6c811f3827c1a70994cd18f2db1420c00e"
    }
  },
  "editable · Aramo default (rtr-generated-v1) · Personal · tenant profile logo · single signer": {
    "preview": {
      "json": "58bd653dc41f33b998feed128ea4a6474015c53fbf54100e078d6eb2b9f7037c",
      "pdf": "b45f19f9dc70233770e08a8d0353056e556f80a4a312d906eb006b1aee86b06a"
    },
    "render": {
      "pdf": "a52171ce54f2be0a193ccc854d5dc4d98c1c5835265205e84e514acf7f635020",
      "json": "159ccad3c5c4d9a37c1f8ffed75f15dbce48a6d890d6e25203384ffde7d175c0"
    }
  },
  "fixed form · Business · prefilled organization values · multi-role (2 signers)": {
    "preview": {
      "json": "af3eb4a43209766da7fe328042ff3e26e7e159fa892d6525f9a58c2bd6b8d701",
      "pdf": "2ee3def22a713741abbd3374ac8e40318108a0bf8775962055d6d779c420936e"
    },
    "render": {
      "pdf": "d7b712947d5c194bf9069cb2f09ca54fabd70821141b0b13576715369afb9bbe",
      "json": "629d6d8fc9cdabde988bb58553f15e73655792b69e15d340776ea816784352be"
    }
  },
  "fixed form · Personal · prefilled holder name · single signer": {
    "preview": {
      "json": "f5465bc3475612c5a77441aace2f19cf831737dc12beb017bd4e3847282543ed",
      "pdf": "eba6793474047731e6561f3f18962778d92642be647312e966bde484d8e7f7d4"
    },
    "render": {
      "pdf": "eba6793474047731e6561f3f18962778d92642be647312e966bde484d8e7f7d4",
      "json": "7c913acfaf37199b04b43be2af8e783bcc48fac5f59f4795fc972cec0218a79e"
    }
  }
};

// Acceptance 3 — every repository / storage / logo method the contract call reaches is recorded; a
// write-shaped one (create / put / write / update / delete / upsert / capture) must never be called.
const WRITE = /^(create|put|write|update|delete|upsert|capture|set|insert)/i;
function recording<T extends object>(target: T, calls: string[], label: string): T {
  return new Proxy(target, {
    get(t, prop, receiver) {
      const v = Reflect.get(t, prop, receiver) as unknown;
      if (typeof v !== 'function' || typeof prop !== 'string') return v;
      return (...args: unknown[]) => {
        calls.push(`${label}.${prop}`);
        return (v as (...a: unknown[]) => unknown).apply(t, args);
      };
    },
  });
}

async function afterA2(c: (typeof PARITY_CASES)[number]) {
  const raw = await world(c);
  const calls: string[] = [];
  const w = {
    ...raw,
    templates: recording(raw.templates, calls, 'templates'),
    forms: recording(raw.forms, calls, 'forms'),
    storage: recording(raw.storage, calls, 'storage'),
    tenantLogo: recording(raw.tenantLogo, calls, 'tenantLogo'),
    variables: recording(raw.variables, calls, 'variables'),
  };
  const caps = new RtrTemplateCapabilities(w.variables as never, w.templates as never);
  const fixedForms = new SignFixedFormsService({
    forms: w.forms as never,
    service: new FixedFormService(w.forms as never, w.templates as never, w.variables as never, w.storage as never),
    templates: w.templates as never,
  });
  const library = new SignTemplateLibraryService({
    templates: w.templates as never,
    resolver: w.resolver as never,
    binding: new TemplateProvidedBindingService(w.brandingReader),
    tenants: w.tenants as never,
    caps,
    fixedForms,
  });
  const contract = new ApprovedTemplateService({ templates: w.templates as never, storage: w.storage as never, tenantLogo: w.tenantLogo as never, logger: new Logger('parity'), extension: library });
  const before = new Set(w.objects.keys());
  const beforeAssets = w.assets.size;
  const contractCalls = (): string[] => [...calls];
  // Aramo Sign: the answer over the wire, decoded; organization values + header from branding.
  const approved = async (letterhead: boolean) => {
    const raw = await contract.approved({ tenant_id: TENANT, document_type_id: null, product: 'sign', client_id: null, letterhead, actor_id: ACTOR, template_id: c.template_id }, 'parity');
    const decoded = approvedForFill(JSON.parse(JSON.stringify(raw)));
    if (decoded === null) throw new Error(`the answer for ${c.name} does not decode`);
    return decoded;
  };
  const brand = await w.brandingReader.read();
  const org = organizationValuesOf(brand);
  const fill = new TemplateFill({ binding: new TemplateProvidedBindingService(w.brandingReader), renderer: new PdfLibDocumentRenderingAdapter() });
  const preview = await fill.preview({
    approved: await approved(true),
    values: c.preview_values,
    include_pdf: true,
    org,
    letterhead: {
      organization_name: brand.kind === 'PERSONAL' ? personalLabel(brand.owner_display_name) : (org.get('organization.name') ?? null),
      logo_available: (brand.logo_url ?? '').trim().length > 0,
    },
    tenant_id: TENANT,
    requestId: 'parity',
  });
  const use = await fill.render({ approved: await approved(true), values: c.render_values, org, tenant_id: TENANT, requestId: 'parity' });
  const { bytes, ...envelopeInputs } = use;
  return {
    preview: previewDigest(preview as unknown as Record<string, unknown>),
    render: renderDigest(bytes, envelopeInputs as unknown as Record<string, unknown>),
    wroteObjects: [...w.objects.keys()].filter((k) => !before.has(k)),
    wroteAssets: w.assets.size - beforeAssets,
    contractCalls: contractCalls(),
  };
}

describe('A2 acceptance 1 — same template + same values ⇒ same PDF bytes before and after', () => {
  it('the matrix is covered (editable + fixed, single + multi-role, Personal + Business, profile + frozen logo, fields in the text)', () => {
    expect(PARITY_CASES).toHaveLength(6);
    expect(new Set(PARITY_CASES.map((c) => c.kind))).toEqual(new Set(['EDITABLE', 'FIXED_FORM']));
    expect(new Set(PARITY_CASES.map((c) => c.tenant_kind))).toEqual(new Set(['BUSINESS', 'PERSONAL']));
    expect(new Set(PARITY_CASES.map((c) => c.logo))).toEqual(new Set(['tenant-profile', 'frozen', 'none']));
    expect(Object.keys(GOLDEN).sort()).toEqual(PARITY_CASES.map((c) => c.name).sort());
  });

  it.each(PARITY_CASES.map((c) => [c.name, c] as const))('%s', async (name, c) => {
    const after = await afterA2(c);
    expect(after.render.pdf).toBe(GOLDEN[name]!.render.pdf); // "Use": the PDF bytes
    expect(after.render.json).toBe(GOLDEN[name]!.render.json); // its fields, placements, roles, title
    expect(after.preview.pdf).toBe(GOLDEN[name]!.preview.pdf); // the preview PDF
    expect(after.preview.json).toBe(GOLDEN[name]!.preview.json); // the preview Sign shows
    // A2-2 — and the approved-template call wrote nothing (the pre-A2 render captured a logo asset +
    // object for an Aramo default and froze the PDF in the documents bucket).
    expect(after.wroteObjects).toEqual([]);
    expect(after.wroteAssets).toBe(0);
    expect(after.contractCalls.length).toBeGreaterThan(0); // the recorder really sat on the path
    expect(after.contractCalls.filter((m) => WRITE.test(m.split('.')[1] ?? ''))).toEqual([]);
  });

  it('the write recorder is non-vacuous (a write-shaped call is caught)', () => {
    const calls: string[] = [];
    const store = recording({ putArtifact: () => undefined, getArtifact: () => undefined }, calls, 'storage');
    store.getArtifact();
    store.putArtifact();
    expect(calls.filter((m) => WRITE.test(m.split('.')[1] ?? ''))).toEqual(['storage.putArtifact']);
  });
});

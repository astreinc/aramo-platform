import { describe, expect, it } from 'vitest';
import { AramoError } from '@aramo/common';
import { RTR_HTML_V3 } from '@aramo/template-content';
import { parseHtmlContent, type RtrTemplateContentHtmlV1 } from '@aramo/template-html';

import { RtrTemplateBindingService } from '../rtr/rtr-template-binding.service.js';

// TEMPLATE-FIELDS-1 (Aramo-Template-Fields-1-Directive-v1_0-LOCKED) F-17 — the ATS half of
// template-fields-1-server.unit.spec.ts. Aramo-Documents-Service-Directive-v1_0-LOCKED R-2 (Phase 4a)
// moved the template code and that spec to apps/documents-service; the ATS binding (talent,
// requisition, client values) stays in ats-service, so its inline-field refusal is proven here with
// the SAME fixture and assertion.

const SIGNING = {
  roles: [
    { role_key: 'employee', label: 'Employee', kind: 'SIGNER', order: 1 },
    { role_key: 'manager', label: 'Manager', kind: 'SIGNER', order: 2 },
  ],
  routing_mode: 'PARALLEL',
};

async function reasonOfCall(p: Promise<unknown>): Promise<{ reason: unknown; details: Record<string, unknown> }> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(AramoError);
    const details = ((e as AramoError).context.details ?? {}) as Record<string, unknown>;
    return { reason: details['reason'], details };
  }
  throw new Error('expected a refusal');
}

describe('F-17 — the ATS binding', () => {
  const tenants = { findBrandingById: async () => null };
  const binding = new RtrTemplateBindingService({} as never, {} as never, {} as never, tenants as never, {} as never);
  const html = '<p>I, <span data-field="talent.full_name"></span>, accept. Signed: <span data-sign-field="employee_signature"></span></p><p>Manager initials <span data-sign-field="manager_initials"></span></p>';
  const content = parseHtmlContent({ render_schema_version: RTR_HTML_V3, title: 'Offer', html, signing: SIGNING }) as RtrTemplateContentHtmlV1;

  it('ATS binding refuses content with inline fields', async () => {
    const r = await reasonOfCall(binding.bind({ content, template_version_id: 'v', tenant_id: 't', talent_id: 'x', requisition_id: 'y', company_id: 'z', recruiter_user_id: 'u', requestId: 'r' }));
    expect(r.reason).toBe('inline_fields_not_supported_for_ats');
  });
});

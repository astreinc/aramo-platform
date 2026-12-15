import type { InMemoryOrgService } from '@aramo/common';

import { signTemplateStateHandlers, type WithClient } from './sign-template-states.js';

// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-2 — the provider states
// of the ats-service consumer `ats-documents-template` (pact/consumers/ats-documents-template), verified
// by verify-documents.ts against apps/documents-service. The resolvable case REUSES the Sign state
// 'an Aramo default template is resolvable for the tenant' (the same Aramo RTR default, tagged ats and
// sign, with a grandfathered tenant-wide selection for SIGN_TEMPLATE_TENANT_ID); the refusal case below
// seeds the same default and leaves a SECOND tenant without any selection (gallery-first ⇒
// TEMPLATE_SELECTION_REQUIRED). Every seed writes only the documents schema.

/** A tenant that has not chosen a template (the consumer's TENANT_WITHOUT_CHOICE). */
export const ATS_TEMPLATE_TENANT_WITHOUT_CHOICE = '11111111-1111-7111-8111-1111111111a7';

export function atsTemplateStateHandlers(withClient: WithClient, org: InMemoryOrgService): Record<string, () => Promise<void>> {
  const sign = signTemplateStateHandlers(withClient, org);
  const seedDefault = sign['an Aramo default template is resolvable for the tenant'];
  if (seedDefault === undefined) throw new Error('the Aramo default seed state is missing');
  return {
    'an Aramo default exists and the tenant has not chosen a template': async () => {
      await seedDefault();
      await withClient(async (c) => {
        await c.query(`DELETE FROM documents."TenantTemplateSelection" WHERE "tenant_id" = $1::uuid`, [ATS_TEMPLATE_TENANT_WITHOUT_CHOICE]);
      });
    },
  };
}

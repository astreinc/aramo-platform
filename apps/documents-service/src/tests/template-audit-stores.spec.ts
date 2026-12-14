import { describe, expect, it, vi } from 'vitest';

import { templateAuditFromStores } from '../app/template-engine/rtr-template-capabilities.module.js';

// Aramo-Documents-Service-Directive-v1_0-LOCKED R-2 (Phase 4a) — template audit has its OWN store.
// Every event is written to documents."TemplateAuditEvent" with its unchanged name; an event an
// organization sees (tenant-scoped) is ALSO recorded in the organization audit ledger (Org Home's audit
// log) — Documents Amendment A3 (LOCKED) A3-9 / D-8: through org-service's organization audit-event
// contract (OrgAuditEventWriter), never by a direct identity write; a global event (tenant_id NULL) is
// not. Both writes are non-swallowing, the organization write first.
function stores(failOrg = false) {
  const calls: string[] = [];
  const own = { writeEvent: vi.fn(async (e: { event_type: string }) => { calls.push(`own:${e.event_type}`); return { id: 'o' }; }) };
  const org = {
    write: vi.fn(async (e: { event_type: string }, _requestId?: string) => {
      calls.push(`org:${e.event_type}`);
      if (failOrg) throw new Error('org down');
    }),
  };
  return { own, org, calls, port: templateAuditFromStores(own as never, org) };
}

describe('template audit — own store + organization-visible events through org-service', () => {
  it('a tenant-scoped (organization-visible) event: org-service first, then the own store, same name and payload', async () => {
    const s = stores();
    await s.port.recordGovernance({ action: 'adopted', actor_id: 'u', tenant_id: 't', subject_id: 'x', payload: { a: 1 }, requestId: 'r' } as never);
    expect(s.calls).toEqual(['org:identity.document_template.adopted', 'own:identity.document_template.adopted']);
    const { requestId, ...ownWithoutRequestId } = s.own.writeEvent.mock.calls[0]?.[0] as unknown as Record<string, unknown>;
    expect(requestId).toBe('r');
    expect(s.org.write.mock.calls[0]?.[0]).toEqual(ownWithoutRequestId);
    expect(s.org.write.mock.calls[0]?.[1]).toBe('r');
    expect(s.org.write.mock.calls[0]?.[0]).toEqual({
      event_type: 'identity.document_template.adopted',
      actor_type: 'user',
      actor_id: 'u',
      tenant_id: 't',
      subject_id: 'x',
      event_payload: { a: 1 },
    });
    expect(s.own.writeEvent.mock.calls[0]?.[0]).toMatchObject({ tenant_id: 't', subject_id: 'x', event_payload: { a: 1 }, actor_type: 'user' });
  });

  it('a draft discard (tenant-scoped) is written to both', async () => {
    const s = stores();
    await s.port.recordDraftDiscarded({ tenant_id: 't', actor_id: 'u', template_id: 'tp', version_id: 'v', version_number: 2, requestId: 'r' });
    expect(s.calls).toEqual(['org:identity.document_template.draft_discarded', 'own:identity.document_template.draft_discarded']);
  });

  it('a global (Aramo default) event is written to the own store only', async () => {
    const s = stores();
    await s.port.recordPlatformPublished({ actor_id: 'u', template_id: 'tp', document_type_id: 'd', version_id: 'v', version_number: 3, requestId: 'r' } as never);
    await s.port.recordPlatformDocumentType({ action: 'created', actor_id: 'u', document_type_id: 'd', key: 'K', name: 'N', requestId: 'r' });
    expect(s.calls).toEqual(['own:identity.document_template.platform_published', 'own:identity.document_type.created']);
    expect(s.org.write).not.toHaveBeenCalled();
  });

  it('non-swallowing: a failed organization write fails the audit (and the own row is not written)', async () => {
    const s = stores(true);
    await expect(s.port.recordGovernance({ action: 'created', actor_id: 'u', tenant_id: 't', subject_id: 'x', payload: {}, requestId: 'r' } as never)).rejects.toThrow('org down');
    expect(s.own.writeEvent).not.toHaveBeenCalled();
  });
});

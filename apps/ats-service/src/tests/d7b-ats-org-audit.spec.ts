import { describe, expect, it, vi } from 'vitest';
import { orgAuditEventRequestProblem } from '@aramo/org-connections';

import { IdentityContactAuditSink } from '../contact-audit/contact-audit-sink.adapter.js';
import { AtsOrgAuditWriter } from '../org-directory/ats-org-audit.writer.js';

// D-7(b) (LOCKED) R-4 / S3a — ats-service's organization audit events go through org-service's
// audit-events contract (ORG_AUDIT_EVENT_WRITER, caller ats), best-effort like the IdentityAuditService
// writes they replace; every event type ats emits is on its versioned allowlist.

const T = '019000a0-0000-7000-8000-000000000001';
const U = '019000a0-0000-7000-8000-000000000002';
const S = '019000a0-0000-7000-8000-000000000003';

describe('AtsOrgAuditWriter', () => {
  it('maps the event onto the contract body and forwards the request id', async () => {
    const org = { write: vi.fn(async () => undefined) };
    await new AtsOrgAuditWriter(org).writeEvent(
      { event_type: 'identity.tenant_setting.updated', actor_type: 'user', actor_id: U, tenant_id: T, subject_id: T, payload: { key: 'k', value: 1, previous_value: null } },
      'req-1',
    );
    expect(org.write).toHaveBeenCalledWith(
      { tenant_id: T, actor_type: 'user', actor_id: U, event_type: 'identity.tenant_setting.updated', subject_id: T, event_payload: { key: 'k', value: 1, previous_value: null } },
      'req-1',
    );
  });

  it('is best-effort: a failed write is swallowed (the change already committed)', async () => {
    const org = { write: vi.fn(async () => { throw new Error('org down'); }) };
    await expect(new AtsOrgAuditWriter(org).writeEvent({ event_type: 'identity.contact.deleted', actor_type: 'user', actor_id: U, tenant_id: T, subject_id: S, payload: {} })).resolves.toBeUndefined();
  });

  it('the contact sink records identity.contact.deleted / restored with the company id only', async () => {
    const writer = { writeEvent: vi.fn(async () => undefined) };
    const sink = new IdentityContactAuditSink(writer as never);
    await sink.record({ event: 'restored', tenant_id: T, actor_id: U, contact_id: S, company_id: 'c-1' });
    expect(writer.writeEvent).toHaveBeenCalledWith({ event_type: 'identity.contact.restored', actor_type: 'user', actor_id: U, tenant_id: T, subject_id: S, payload: { company_id: 'c-1' } });
  });

  it('every event type ats emits is on its allowlist (version 1)', () => {
    for (const event_type of [
      'identity.contact.deleted',
      'identity.contact.restored',
      'identity.tenant_setting.updated',
      'identity.user_client_assignment.created',
      'identity.user_client_assignment.removed',
      'identity.team.client_ownership.added',
      'identity.team.client_ownership.removed',
    ]) {
      expect(orgAuditEventRequestProblem({ tenant_id: T, actor_type: 'user', actor_id: U, event_type, subject_id: S, event_payload: {} }, 'ats'), event_type).toBeNull();
    }
  });
});

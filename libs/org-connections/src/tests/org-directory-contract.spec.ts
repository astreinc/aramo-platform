import { describe, expect, it } from 'vitest';

import {
  ORG_AUDIT_EVENTS_PATH,
  ORG_AUDIT_EVENT_TYPE_PREFIX,
  ORG_S2S_BODY_DIGEST_PARAM,
  ORG_S2S_CALLER_HEADER,
  ORG_S2S_SIGNATURE_HEADER,
  ORG_S2S_TIMESTAMP_HEADER,
  ORG_TENANT_STATUS_PATH,
  ORG_USER_DISPLAY_NAME_PATH,
  buildOrgAuditEventRequest,
  buildOrgTenantStatusRequest,
  buildOrgUserDisplayNameRequest,
  isOrgAuditEventResponseV1,
  isOrgTenantStatusV1,
  isOrgUserDisplayNameV1,
  orgAuditEventRequestProblem,
  ORG_AUDIT_EVENT_ALLOWLIST_VERSION,
  ORG_AUDIT_EVENT_TYPES_BY_CALLER_V1,
  orgS2sBodyDigest,
  verifyOrgServiceRequest,
  type OrgAuditEventRequestV1,
} from '../index.js';

// Documents Amendment A3 (LOCKED) A3-9 / D-8 — the user display name, tenant status and organization
// audit-event operations of the org-service contract family (aramo-org-s2s-v2, Phase 3 Amendment A2-1).

const SECRET = 'org-directory-contract-secret';
const NOW = 1_800_000_000;
const T = '01900000-0000-7000-8000-0000000000e1';
const U = '01900000-0000-7000-8000-0000000000e2';
const S = '01900000-0000-7000-8000-0000000000e3';
const EVENT: OrgAuditEventRequestV1 = {
  tenant_id: T,
  actor_type: 'user',
  actor_id: U,
  event_type: 'identity.document_template.adopted',
  subject_id: S,
  event_payload: {},
};

function verifies(r: { url: string; method: string; headers: Record<string, string> }): boolean {
  const u = new URL(r.url);
  return (
    verifyOrgServiceRequest({
      method: r.method,
      path: u.pathname,
      rawQuery: u.search,
      callerHeader: r.headers[ORG_S2S_CALLER_HEADER],
      timestampHeader: r.headers[ORG_S2S_TIMESTAMP_HEADER],
      signatureHeader: r.headers[ORG_S2S_SIGNATURE_HEADER],
      allowedCallers: ['ats', 'sign', 'documents'],
      keyFor: () => SECRET,
      nowSec: NOW,
    }).ok === true
  );
}

describe('A3-9 — org directory contract', () => {
  it('the paths are private /internal/org/ routes', () => {
    expect(ORG_USER_DISPLAY_NAME_PATH).toBe('/internal/org/users/display-name');
    expect(ORG_TENANT_STATUS_PATH).toBe('/internal/org/tenants/status');
    expect(ORG_AUDIT_EVENTS_PATH).toBe('/internal/org/audit-events');
    expect(ORG_AUDIT_EVENT_TYPE_PREFIX).toBe('identity.document_template.');
  });

  it('the builders sign exactly the user / tenant / body asked (trailing slash on the base tolerated)', () => {
    const n = buildOrgUserDisplayNameRequest({ baseUrl: 'http://org-service:3005/', user_id: U, caller: 'ats', secret: SECRET, nowSec: NOW });
    expect(n.url).toBe(`http://org-service:3005${ORG_USER_DISPLAY_NAME_PATH}?user_id=${U}`);
    expect(verifies(n)).toBe(true);
    const t = buildOrgTenantStatusRequest({ baseUrl: 'http://org-service:3005', tenant_id: T, caller: 'documents', secret: SECRET, nowSec: NOW });
    expect(t.url).toBe(`http://org-service:3005${ORG_TENANT_STATUS_PATH}?tenant_id=${T}`);
    expect(verifies(t)).toBe(true);
    const a = buildOrgAuditEventRequest({ baseUrl: 'http://org-service:3005', event: EVENT, caller: 'documents', secret: SECRET, nowSec: NOW });
    expect(a.url).toBe(`http://org-service:3005${ORG_AUDIT_EVENTS_PATH}?${ORG_S2S_BODY_DIGEST_PARAM}=${orgS2sBodyDigest(EVENT)}`);
    expect(a.method).toBe('POST');
    expect(JSON.parse(a.body)).toEqual(EVENT);
    expect(verifies(a)).toBe(true);
    // A re-targeted request does not verify.
    expect(verifies({ ...t, url: t.url.replace(T, U) })).toBe(false);
  });

  it('the response guards', () => {
    expect(isOrgUserDisplayNameV1({ user_id: U, display_name: null })).toBe(true);
    expect(isOrgUserDisplayNameV1({ user_id: U, display_name: 1 })).toBe(false);
    expect(isOrgUserDisplayNameV1([])).toBe(false);
    expect(isOrgTenantStatusV1({ tenant_id: T, kind: 'BUSINESS', status: 'ACTIVE', is_active: false })).toBe(true);
    expect(isOrgTenantStatusV1({ tenant_id: T, kind: 'BUSINESS', status: 'ACTIVE' })).toBe(false);
    expect(isOrgAuditEventResponseV1({ id: 'x' })).toBe(true);
    expect(isOrgAuditEventResponseV1({ id: 1 })).toBe(false);
  });

  it('D-7(b) R-4 — the per-caller allowlist (version 3): each caller only its own event types; a caller with no list nothing', () => {
    expect(ORG_AUDIT_EVENT_ALLOWLIST_VERSION).toBe(3);
    expect(orgAuditEventRequestProblem({ ...EVENT, event_type: 'identity.contact.restored' }, 'ats')).toBeNull();
    expect(orgAuditEventRequestProblem({ ...EVENT, event_type: 'identity.team.client_ownership.removed' }, 'ats')).toBeNull();
    expect(orgAuditEventRequestProblem(EVENT, 'ats')).toBe('event_type');
    expect(orgAuditEventRequestProblem({ ...EVENT, event_type: 'identity.contact.deleted' }, 'documents')).toBe('event_type');
    expect(orgAuditEventRequestProblem(EVENT, 'sign')).toBe('event_type');
    expect(ORG_AUDIT_EVENT_TYPES_BY_CALLER_V1.documents?.every((t) => t.startsWith(ORG_AUDIT_EVENT_TYPE_PREFIX))).toBe(true);
  });

  it('the audit-event shape check accepts only an organization-visible template event of a tenant', () => {
    expect(orgAuditEventRequestProblem(EVENT, 'documents')).toBeNull();
    expect(orgAuditEventRequestProblem({ ...EVENT, actor_type: 'system', actor_id: null }, 'documents')).toBeNull();
    expect(orgAuditEventRequestProblem(null, 'documents')).toBe('body');
    expect(orgAuditEventRequestProblem({ ...EVENT, tenant_id: null }, 'documents')).toBe('tenant_id');
    expect(orgAuditEventRequestProblem({ ...EVENT, actor_type: 'platform' }, 'documents')).toBe('actor_type');
    expect(orgAuditEventRequestProblem({ ...EVENT, actor_id: 'u' }, 'documents')).toBe('actor_id');
    expect(orgAuditEventRequestProblem({ ...EVENT, event_type: 'identity.document_type.created' }, 'documents')).toBe('event_type');
    expect(orgAuditEventRequestProblem({ ...EVENT, event_type: 'identity.tenant.suspended' }, 'documents')).toBe('event_type');
    expect(orgAuditEventRequestProblem({ ...EVENT, subject_id: 'x' }, 'documents')).toBe('subject_id');
    expect(orgAuditEventRequestProblem({ ...EVENT, event_payload: null }, 'documents')).toBe('event_payload');
  });

  it('D-7(b) S4 (version 2) — auth records its session events per tenant and its link event globally; nobody else records a global event', () => {
    const session = { ...EVENT, event_type: 'identity.session.issued' };
    expect(orgAuditEventRequestProblem(session, 'auth')).toBeNull();
    // The ledger maps session events to a tenant: never global.
    expect(orgAuditEventRequestProblem({ ...session, tenant_id: null }, 'auth')).toBe('tenant_id');
    expect(orgAuditEventRequestProblem({ ...EVENT, event_type: 'identity.external_identity.linked', tenant_id: null }, 'auth')).toBeNull();
    expect(orgAuditEventRequestProblem(EVENT, 'auth')).toBe('event_type');
    expect(orgAuditEventRequestProblem({ ...EVENT, event_type: 'identity.contact.deleted', tenant_id: null }, 'ats')).toBe('tenant_id');
    expect(orgAuditEventRequestProblem({ ...EVENT, event_type: 'identity.external_identity.linked', tenant_id: null }, 'documents')).toBe('event_type');
    expect(orgAuditEventRequestProblem({ ...session, tenant_id: 'not-a-uuid' }, 'auth')).toBe('tenant_id');
  });

  it('D-7(b) S4b (version 3) — sign records the Personal risk events, per tenant only; no other caller may', () => {
    const risk = { ...EVENT, event_type: 'identity.personal.risk.restricted' };
    expect(orgAuditEventRequestProblem(risk, 'sign')).toBeNull();
    expect(orgAuditEventRequestProblem({ ...risk, event_type: 'identity.personal.risk.send_location_signal', actor_type: 'system', actor_id: null }, 'sign')).toBeNull();
    expect(orgAuditEventRequestProblem({ ...risk, tenant_id: null }, 'sign')).toBe('tenant_id');
    expect(orgAuditEventRequestProblem(risk, 'ats')).toBe('event_type');
    expect(orgAuditEventRequestProblem({ ...EVENT, event_type: 'identity.personal.signup.provisioned' }, 'sign')).toBe('event_type');
    expect(ORG_AUDIT_EVENT_TYPES_BY_CALLER_V1.sign).toHaveLength(8);
  });
});

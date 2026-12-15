import { afterEach, describe, expect, it, vi } from 'vitest';
import { orgPrivacyFrom } from '@aramo/org-connections';

import { SignPrivacyExecutionService } from '../app/privacy/sign-privacy-execution.service.js';


// Retention and Purge directive (ebd41d99) W9 / finding F-P4-1 — the Sign deletion path
// asks the dependency inspector for the Sign scope, which never reads an ATS schema
// (aramo_sign has no grant on documents). Driven to the inspection on a held tenant so
// nothing is deleted.
// D-7(b) D-8 — the inspection is assembled from org-service's part, the Cognito pool and Sign's own
// counts; the Sign scope still never asks for the ATS document check (document_artifacts 0).

const FLAG = 'SIGN_PRIVACY_DELETION_EXECUTION_ENABLED';

describe('F-P4-1 — Sign privacy execution uses the Sign inspection scope', () => {
  afterEach(() => {
    delete process.env[FLAG];
  });

  it('inspects through org-service (no ATS document check) and holds on the identity legal hold', async () => {
    process.env[FLAG] = '1';
    const req = { id: 'r-1', product: 'SIGN', request_type: 'DELETION', status: 'EXECUTING', subject_user_id: 'u-1', subject_tenant_id: 't-1' };
    const requests = {
      findById: vi.fn(async () => req),
      recordEvent: vi.fn(async () => undefined),
      transition: vi.fn(async () => ({ ...req, status: 'DATA_INVENTORY' })),
    };
    const subjects = {
      context: vi.fn(async () => ({ user_id: 'u-1', tenant_id: 't-1', tenant_kind: 'PERSONAL', role_keys: ['tenant_owner'], legal_hold: false, user_active: true, email: 'pat@gmail.com' })),
    };
    const dependencies = vi.fn(async () => ({ a_other_products: [], b_other_memberships: 0, c_shared_identity_users: 0, d_platform_roles: [], tenant_legal_hold: true, cognito_sub: null }));
    const idp = { lookup: vi.fn(async () => ({ status: 'ok', subject_found: false, linked_providers: 0, other_users_same_email: 0 })), retire: vi.fn() };
    const sign = { preservedCounts: vi.fn(async () => ({ agreements_awaiting_user: 0, agreements_sent_open: 0, completed_agreements: 0, signed_signer_records: 0 })) };
    const svc = new SignPrivacyExecutionService(
      orgPrivacyFrom({ requests: requests as never, subjects: subjects as never, dependencies }),
      {} as never,
      sign as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      idp as never,
    );
    const out = await svc.execute('r-1');
    expect(dependencies).toHaveBeenCalledTimes(1);
    expect(idp.lookup).toHaveBeenCalledWith({ cognito_sub: null, email: 'pat@gmail.com' });
    expect(idp.retire).not.toHaveBeenCalled();
    expect(out.status).toBe('held');
    expect(requests.recordEvent).toHaveBeenCalledWith('r-1', 'LEGAL_HOLD', expect.anything(), { reason: 'tenant_legal_hold', document_artifacts: 0 });
  });
});

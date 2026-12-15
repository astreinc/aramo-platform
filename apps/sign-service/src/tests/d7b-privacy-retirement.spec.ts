import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { orgPrivacyFrom } from '@aramo/org-connections';

import { SignPrivacyExecutionService } from '../app/privacy/sign-privacy-execution.service.js';


// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED D-8 + PO ruling H1 — the Personal
// account retirement, Sign side: Sign deletes its own data FIRST and reports it (SIGN_DATA_DELETED);
// org-service closes the tenant and retires the account (deactivate → Sign's Cognito retirement →
// complete: email tombstone + auth-service link removal). A failed step leaves the request EXECUTING
// and the retry resumes; an account already tombstoned skips Cognito and re-runs `complete`.

const FLAG = 'SIGN_PRIVACY_DELETION_EXECUTION_ENABLED';
const NOW = new Date('2026-12-15T10:00:00.000Z');

const rec = {
  id: 'r1',
  reference: 'PR-0000-0000-0001',
  product: 'SIGN',
  request_type: 'DELETION',
  subject_kind: 'ACCOUNT_HOLDER',
  channel: 'IN_APP',
  status: 'EXECUTING',
  subject_user_id: 'u1',
  subject_tenant_id: 't1',
  referred_tenant_id: null,
  contact_email_hash: null,
  contact_email_ciphertext: null,
  due_at: NOW,
  assigned_operator_id: null,
  inventory: null,
  completion_evidence: null,
  outcome_code: null,
  outcome_text: null,
  identity_validated_at: NOW,
  completed_at: null,
  created_at: NOW,
  updated_at: NOW,
};
const ctx = { user_id: 'u1', tenant_id: 't1', email: 'Pat@Example.test', user_active: true, tenant_kind: 'PERSONAL', tenant_status: 'ACTIVE', legal_hold: false, membership_id: 'm1', membership_active: true, role_keys: ['tenant_owner'], is_owner: true };
const clear = { a_other_products: [], b_other_memberships: 0, c_shared_identity_users: 0, d_platform_roles: [], tenant_legal_hold: false, cognito_sub: 'sub-1' };

function harness(opts: { subject?: typeof ctx; retire?: string; failComplete?: Error } = {}) {
  const order: string[] = [];
  const requests = {
    findById: vi.fn(async () => rec),
    transition: vi.fn(async (_id: string, to: string) => ({ ...rec, status: to })),
    recordEvent: vi.fn(async (_id: string, type: string) => {
      order.push(`event:${type}`);
    }),
    executionAttempts: vi.fn(async () => new Map([['r1', { attempts: 1, last_failure_at: NOW, last_error: 'E' }]])),
  };
  const org = orgPrivacyFrom({
    requests: requests as never,
    subjects: { context: vi.fn(async () => opts.subject ?? ctx) } as never,
    dependencies: async () => clear,
    closeTenant: async () => {
      order.push('org:close-tenant');
      return true;
    },
    retire: {
      deactivate: async () => {
        order.push('org:deactivate');
        return { memberships_deactivated: 1, users_deactivated: 1 };
      },
      complete: async (idp) => {
        order.push(`org:complete:${idp}`);
        if (opts.failComplete !== undefined) throw opts.failComplete;
        return { email_tombstoned: 1, external_identities_removed: 2, external_identity_idps_removed: 1, pending_links_removed: 0 };
      },
    },
  });
  const sign = {
    revokeSignSessions: vi.fn(async () => {
      order.push('sign:sessions');
      return { device_sessions_revoked: 1, refresh_tokens_revoked: 1 };
    }),
    removeRecipientBindings: vi.fn(async () => 0),
    draftEnvelopeIds: vi.fn(async () => []),
    preservedCounts: vi.fn(async () => ({ agreements_awaiting_user: 0, agreements_sent_open: 0, completed_agreements: 0, signed_signer_records: 0 })),
  };
  const idp = {
    lookup: vi.fn(async () => ({ status: 'ok', subject_found: true, linked_providers: 0, other_users_same_email: 0 })),
    retire: vi.fn(async () => {
      order.push('cognito:retire');
      return opts.retire ?? 'deleted';
    }),
  };
  const risk = { riskStateOf: vi.fn(async () => ({ state: 'active' })), close: vi.fn(async () => order.push('sign:risk-closed')) };
  const svc = new SignPrivacyExecutionService(
    org,
    risk as never,
    sign as never,
    { deleteDraft: vi.fn() } as never,
    { purgeOwner: vi.fn(async () => ({})) } as never,
    { removeAllForUser: vi.fn(async () => 0) } as never,
    { removeAllForUser: vi.fn(async () => 0) } as never,
    idp as never,
  );
  return { svc, order, requests, idp, sign };
}

describe('D-7(b) H1 — Personal account retirement (Sign side)', () => {
  beforeEach(() => {
    process.env[FLAG] = '1';
  });
  afterEach(() => {
    delete process.env[FLAG];
  });

  it('Sign data first, reported, then org-service closes + deactivates, Cognito retires, org-service completes', async () => {
    const { svc, order, requests, idp, sign } = harness();
    const out = await svc.execute('r1', NOW);
    expect(out.status).toBe('completed');
    expect(order).toEqual(['sign:sessions', 'event:SIGN_DATA_DELETED', 'sign:risk-closed', 'org:close-tenant', 'org:deactivate', 'cognito:retire', 'org:complete:deleted']);
    expect(idp.lookup).toHaveBeenCalledWith({ cognito_sub: 'sub-1', email: 'pat@example.test' });
    expect(sign.preservedCounts).toHaveBeenCalledWith({ tenant_id: 't1', user_id: 'u1', email: 'pat@example.test' });
    const ev = (requests.transition.mock.calls[0] as unknown as [string, string, unknown, { patch: { completion_evidence: Record<string, unknown> } }])[3].patch.completion_evidence;
    expect(ev).toMatchObject({ path: 'personal', identity_retained: false, users_deactivated: 1, idp_retirement: 'deleted', email_tombstoned: 1, external_identities_removed: 2, external_identity_idps_removed: 1, pending_links_removed: 0, tenant_closed: true });
  });

  it('a Cognito retirement that did not complete throws before `complete`: the links stay, the request stays EXECUTING', async () => {
    const { svc, order, requests } = harness({ retire: 'failed' });
    await expect(svc.execute('r1', NOW)).rejects.toMatchObject({ name: 'IdentityRetirementIncomplete' });
    expect(order).not.toContain('org:complete:failed');
    expect(requests.recordEvent).toHaveBeenCalledWith('r1', 'EXECUTION_FAILED', expect.anything(), { error: 'IdentityRetirementIncomplete' }, { touch: true });
    expect(requests.transition).not.toHaveBeenCalled();
  });

  it('auth-service unreachable at `complete`: EXECUTION_FAILED; the retry (already tombstoned) skips Cognito and re-runs `complete`', async () => {
    const down = Object.assign(new Error('auth'), { name: 'AramoError' });
    const first = harness({ failComplete: down });
    await expect(first.svc.execute('r1', NOW)).rejects.toBe(down);
    expect(first.order.slice(-3)).toEqual(['cognito:retire', 'org:complete:deleted', 'event:EXECUTION_FAILED']);

    const retired = { ...ctx, user_active: false, email: 'retired+u1@invalid.aramo' };
    const retry = harness({ subject: retired });
    expect((await retry.svc.execute('r1', NOW)).status).toBe('completed');
    expect(retry.idp.retire).not.toHaveBeenCalled();
    expect(retry.order).toContain('org:complete:already_retired');
  });
});

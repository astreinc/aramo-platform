import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  decideLegacyRenderErasure,
  LEGACY_RENDER_ERASURE_LOCK_PREFIX,
  LEGACY_RENDER_ERASURE_LOCK_SQL,
  SignLegacyRenderArchiveRepository,
  type LegacyRenderErasureAdmission,
} from '@aramo/sign';
import { orgPrivacyFrom } from '@aramo/org-connections';

import { SignPrivacyExecutionService } from '../app/privacy/sign-privacy-execution.service.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED (PO ruling 2026-12-15) — account deletion's
// DELETE of the never-sent legacy archive rows is authorized in Sign's code from org-service's answer, and the
// archive guard no longer reads anything outside the sign schema:
//   - the ONE rule (decideLegacyRenderErasure): an EXECUTING Aramo Sign DELETION request whose subject tenant is
//     this PERSONAL tenant, else a typed refusal;
//   - the execution service re-reads the request and subject from org-service before any legacy delete; a
//     refusal or an org-service outage fails closed (nothing deleted, the request stays EXECUTING);
//   - the repository takes the tenant's account-deletion lock first, in the DELETE's own transaction;
//   - the new sign migration replaces the guard: path (2) admits only under that lock, with no reference to
//     any schema but sign; the applied A4 migration is unchanged.
// The guard on real Postgres: libs/sign legacy-render-record.integration.spec.ts (CI integration).

const ROOT = resolve(__dirname, '../../../..');
const MIGRATION_DIR = resolve(ROOT, 'libs/sign/prisma/migrations/20261215150000_sign_legacy_render_guard_lock');
const MIGRATION = readFileSync(resolve(MIGRATION_DIR, 'migration.sql'), 'utf8');
const T = '00000000-0000-4000-8000-0000000000a1';

const request = (over: Partial<{ product: string; request_type: string; status: string; subject_tenant_id: string | null }> = {}) => ({
  id: 'r1',
  product: 'SIGN',
  request_type: 'DELETION',
  status: 'EXECUTING',
  subject_tenant_id: T,
  ...over,
});
const subject = (tenant_kind = 'PERSONAL', tenant_id = T) => ({ tenant_id, tenant_kind });

describe('D-7(b) — decideLegacyRenderErasure (the ONE rule)', () => {
  it('admits an EXECUTING Aramo Sign DELETION request of the PERSONAL tenant', () => {
    const d = decideLegacyRenderErasure({ tenant_id: T, request: request(), subject: subject() });
    expect(d).toEqual({ admitted: true, admission: { tenant_id: T, request_id: 'r1' } });
  });

  it.each([
    ['DATA_INVENTORY'],
    ['COMPLETED'],
    ['RECEIVED'],
    ['CANCELLED'],
  ])('refuses a request that is %s (not EXECUTING)', (status) => {
    expect(decideLegacyRenderErasure({ tenant_id: T, request: request({ status }), subject: subject() })).toEqual({ admitted: false, reason: 'request_not_executing' });
  });

  it('refuses a BUSINESS tenant (and any kind but PERSONAL)', () => {
    expect(decideLegacyRenderErasure({ tenant_id: T, request: request(), subject: subject('BUSINESS') })).toEqual({ admitted: false, reason: 'tenant_not_personal' });
    expect(decideLegacyRenderErasure({ tenant_id: T, request: request(), subject: subject('') })).toEqual({ admitted: false, reason: 'tenant_not_personal' });
  });

  it('refuses a missing request, another request type or product, another tenant and a missing subject', () => {
    expect(decideLegacyRenderErasure({ tenant_id: T, request: null, subject: subject() })).toEqual({ admitted: false, reason: 'request_not_found' });
    expect(decideLegacyRenderErasure({ tenant_id: T, request: request({ request_type: 'ACCESS' }), subject: subject() })).toEqual({ admitted: false, reason: 'not_a_sign_deletion' });
    expect(decideLegacyRenderErasure({ tenant_id: T, request: request({ product: 'ATS' }), subject: subject() })).toEqual({ admitted: false, reason: 'not_a_sign_deletion' });
    expect(decideLegacyRenderErasure({ tenant_id: T, request: request({ subject_tenant_id: 'other' }), subject: subject() })).toEqual({ admitted: false, reason: 'tenant_mismatch' });
    expect(decideLegacyRenderErasure({ tenant_id: T, request: request({ subject_tenant_id: null }), subject: subject() })).toEqual({ admitted: false, reason: 'tenant_mismatch' });
    expect(decideLegacyRenderErasure({ tenant_id: T, request: request(), subject: subject('PERSONAL', 'other') })).toEqual({ admitted: false, reason: 'tenant_mismatch' });
    expect(decideLegacyRenderErasure({ tenant_id: T, request: request(), subject: null })).toEqual({ admitted: false, reason: 'subject_not_found' });
  });
});

describe('D-7(b) — eraseUnenveloped takes the tenant lock in the DELETE\'s own transaction', () => {
  it('lock first, then the never-sent DELETE, both on the transaction client', async () => {
    const calls: Array<{ on: string; sql: string; args: unknown[] }> = [];
    const tx = {
      $executeRawUnsafe: vi.fn(async (sql: string, ...args: unknown[]) => {
        calls.push({ on: 'tx', sql, args });
        return sql.startsWith('DELETE') ? 4 : 1;
      }),
    };
    const prisma = {
      $transaction: vi.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
      $executeRaw: vi.fn(async () => {
        calls.push({ on: 'prisma', sql: 'outside', args: [] });
        return 0;
      }),
      $executeRawUnsafe: vi.fn(async () => {
        calls.push({ on: 'prisma', sql: 'outside', args: [] });
        return 0;
      }),
    };
    const repo = new SignLegacyRenderArchiveRepository(prisma as never);
    const admission = decideLegacyRenderErasure({ tenant_id: T, request: request(), subject: subject() });
    if (!admission.admitted) throw new Error('expected an admission');
    expect(await repo.eraseUnenveloped(admission.admission)).toBe(4);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(calls.map((c) => c.on)).toEqual(['tx', 'tx']);
    expect(calls[0]).toEqual({ on: 'tx', sql: LEGACY_RENDER_ERASURE_LOCK_SQL, args: [T] });
    expect(calls[1]?.sql).toBe('DELETE FROM "sign"."LegacyRenderRecord" WHERE tenant_id = $1::uuid AND envelope_document_id IS NULL');
    expect(calls[1]?.args).toEqual([T]);
  });

  it('the lock statement is the transaction-scoped advisory lock the guard tests', () => {
    expect(LEGACY_RENDER_ERASURE_LOCK_PREFIX).toBe('sign.legacy-render-erasure:');
    expect(LEGACY_RENDER_ERASURE_LOCK_SQL).toBe(`SELECT pg_advisory_xact_lock(hashtextextended('sign.legacy-render-erasure:' || $1::text, 0))`);
  });
});

const FLAG = 'SIGN_PRIVACY_DELETION_EXECUTION_ENABLED';
const NOW = new Date('2026-12-15T10:00:00.000Z');

function rec(over: Record<string, unknown> = {}) {
  return {
    id: 'r1', reference: 'PR-0000-0000-0001', product: 'SIGN', request_type: 'DELETION', subject_kind: 'ACCOUNT_HOLDER', channel: 'IN_APP', status: 'EXECUTING',
    subject_user_id: 'u1', subject_tenant_id: 't1', referred_tenant_id: null, contact_email_hash: null, contact_email_ciphertext: null, due_at: NOW,
    assigned_operator_id: null, inventory: null, completion_evidence: null, outcome_code: null, outcome_text: null, identity_validated_at: NOW, completed_at: null, created_at: NOW, updated_at: NOW,
    ...over,
  };
}
const personalCtx = { user_id: 'u1', tenant_id: 't1', email: 'pat@example.test', user_active: true, tenant_kind: 'PERSONAL', tenant_status: 'ACTIVE', legal_hold: false, membership_id: 'm1', membership_active: true, role_keys: ['tenant_owner'], is_owner: true };

// The execution service with the org side scripted per call: the first find / subject are the execution's
// own reads, every later one is the legacy-render admission re-read.
function execution(opts: { findAfter?: () => Promise<unknown>; subjectAfter?: () => Promise<unknown> }) {
  let finds = 0;
  let subjects = 0;
  const requests = {
    findById: vi.fn(async () => {
      finds += 1;
      return finds === 1 || opts.findAfter === undefined ? rec() : opts.findAfter();
    }),
    transition: vi.fn(async (_id: string, to: string) => rec({ status: to })),
    recordEvent: vi.fn(async () => undefined),
    executionAttempts: vi.fn(async () => new Map([['r1', { attempts: 1, last_failure_at: NOW, last_error: 'E' }]])),
  };
  const context = vi.fn(async () => {
    subjects += 1;
    return subjects === 1 || opts.subjectAfter === undefined ? personalCtx : opts.subjectAfter();
  });
  const sign = {
    revokeSignSessions: vi.fn(async () => ({ device_sessions_revoked: 0, refresh_tokens_revoked: 0 })),
    removeRecipientBindings: vi.fn(async () => 0),
    draftEnvelopeIds: vi.fn(async () => []),
    preservedCounts: vi.fn(async () => ({ agreements_awaiting_user: 0, agreements_sent_open: 0, completed_agreements: 0, signed_signer_records: 0 })),
  };
  const dependencies = async () => ({ a_other_products: ['ats'], b_other_memberships: 0, c_shared_identity_users: 0, d_platform_roles: [], tenant_legal_hold: false, cognito_sub: 's1' });
  const idp = { lookup: vi.fn(async () => ({ status: 'ok', subject_found: true, linked_providers: 0, other_users_same_email: 0 })), retire: vi.fn() };
  const deleteLegacyRender = vi.fn(async () => undefined);
  const legacyRenders = {
    unenvelopedObjectKeys: vi.fn(async () => ['k1']),
    eraseUnenveloped: vi.fn(async (admission: LegacyRenderErasureAdmission) => (admission.tenant_id === 't1' ? 3 : 0)),
  };
  const svc = new SignPrivacyExecutionService(
    orgPrivacyFrom({ requests: requests as never, subjects: { context } as never, dependencies }),
    { riskStateOf: vi.fn(async () => ({ state: 'closed' })), close: vi.fn() } as never,
    sign as never,
    { deleteDraft: vi.fn() } as never,
    { purgeOwner: vi.fn(async () => ({})) } as never,
    { removeAllForUser: vi.fn(async () => 0) } as never,
    { removeAllForUser: vi.fn(async () => 0) } as never,
    idp as never,
    { deleteLegacyRender } as never,
    undefined,
    undefined,
    legacyRenders as never,
  );
  return { svc, requests, context, legacyRenders, deleteLegacyRender };
}

describe('D-7(b) — account deletion asks org-service before the legacy delete (fail closed)', () => {
  beforeEach(() => {
    process.env[FLAG] = '1';
  });
  afterEach(() => {
    delete process.env[FLAG];
  });

  it('request EXECUTING + tenant PERSONAL (fresh read): objects, then rows under the admission', async () => {
    const { svc, requests, context, legacyRenders, deleteLegacyRender } = execution({});
    expect((await svc.execute('r1', NOW)).status).toBe('completed');
    expect(requests.findById).toHaveBeenCalledTimes(2);
    expect(context).toHaveBeenCalledTimes(2);
    expect(context).toHaveBeenLastCalledWith('u1', 't1');
    expect(deleteLegacyRender).toHaveBeenCalledWith('k1');
    expect(legacyRenders.eraseUnenveloped).toHaveBeenCalledWith({ tenant_id: 't1', request_id: 'r1' });
  });

  it('the request is no longer EXECUTING at the re-read: nothing deleted, the request stays EXECUTING', async () => {
    const { svc, requests, legacyRenders, deleteLegacyRender } = execution({ findAfter: async () => rec({ status: 'CANCELLED' }) });
    await expect(svc.execute('r1', NOW)).rejects.toMatchObject({ name: 'LegacyRenderErasureRefused', reason: 'request_not_executing' });
    expect(deleteLegacyRender).not.toHaveBeenCalled();
    expect(legacyRenders.unenvelopedObjectKeys).not.toHaveBeenCalled();
    expect(legacyRenders.eraseUnenveloped).not.toHaveBeenCalled();
    expect(requests.transition).not.toHaveBeenCalledWith('r1', 'COMPLETED', expect.anything(), expect.anything());
    expect(requests.recordEvent).toHaveBeenCalledWith('r1', 'EXECUTION_FAILED', expect.anything(), expect.anything(), expect.anything());
  });

  it('the subject tenant is BUSINESS at the re-read: refused, nothing deleted', async () => {
    const { svc, legacyRenders, deleteLegacyRender } = execution({ subjectAfter: async () => ({ ...personalCtx, tenant_kind: 'BUSINESS' }) });
    await expect(svc.execute('r1', NOW)).rejects.toMatchObject({ name: 'LegacyRenderErasureRefused', reason: 'tenant_not_personal' });
    expect(deleteLegacyRender).not.toHaveBeenCalled();
    expect(legacyRenders.eraseUnenveloped).not.toHaveBeenCalled();
  });

  it('org-service outage on the re-read (find or subject): fails closed, nothing deleted', async () => {
    const outage = () => Promise.reject(Object.assign(new Error('org down'), { name: 'OrgServiceUnavailable' }));
    for (const opts of [{ findAfter: outage }, { subjectAfter: outage }]) {
      const { svc, requests, legacyRenders, deleteLegacyRender } = execution(opts);
      await expect(svc.execute('r1', NOW)).rejects.toThrow();
      expect(deleteLegacyRender).not.toHaveBeenCalled();
      expect(legacyRenders.eraseUnenveloped).not.toHaveBeenCalled();
      expect(requests.transition).not.toHaveBeenCalledWith('r1', 'COMPLETED', expect.anything(), expect.anything());
    }
  });
});

describe('D-7(b) — the new sign migration replaces the guard (no identity reference at all)', () => {
  const guard = /CREATE OR REPLACE FUNCTION "sign"\.legacy_render_record_guard\(\)[\s\S]*?\$\$ LANGUAGE plpgsql;/.exec(MIGRATION)?.[0] ?? '';
  const code = MIGRATION.split('\n').filter((l) => !l.trimStart().startsWith('--')).join('\n');

  it('replaces the function only: no table, trigger, grant or drop; splitDdl-safe', () => {
    expect(guard).not.toBe('');
    expect(code).not.toMatch(/\b(CREATE TABLE|CREATE TRIGGER|ALTER|DROP|GRANT|REVOKE)\b/);
    expect(MIGRATION.match(/\$\$/g)?.length).toBe(2);
    for (const line of MIGRATION.split('\n')) if (line.trimStart().startsWith('--')) expect(line).not.toContain(';');
  });

  it('reads nothing outside the sign schema (no privacy-request ledger, no tenant table)', () => {
    expect(code).not.toMatch(/identity/i);
    expect(code).not.toMatch(/PrivacyRequest|"Tenant"/);
  });

  it('path (2) admits a never-sent row only under the account-deletion lock (objsubid 1, this backend, granted)', () => {
    const p2 = guard.slice(guard.indexOf('-- DELETE (2)'), guard.indexOf('RAISE EXCEPTION \'LegacyRenderRecord is append-only: DELETE only'));
    expect(p2).toContain('IF OLD.envelope_document_id IS NULL THEN');
    expect(p2).toContain(`v_key := hashtextextended('sign.legacy-render-erasure:' || OLD.tenant_id::text, 0);`);
    for (const t of ["l.locktype = 'advisory'", 'l.pid = pg_backend_pid()', 'l.granted', 'l.classid = ((v_key >> 32) & 4294967295)::oid', 'l.objid = (v_key & 4294967295)::oid', 'l.objsubid = 1']) {
      expect(p2).toContain(t);
    }
  });

  it('keeps paths (1) and (3) and the UPDATE / TRUNCATE rejection; three admits, then the refusal', () => {
    expect(guard).toMatch(/IF TG_OP = 'UPDATE' THEN\s+RAISE EXCEPTION/);
    expect(guard).toMatch(/IF TG_OP = 'TRUNCATE' THEN\s+RAISE EXCEPTION/);
    expect(guard).toContain(`"sign".envelope_purge_due(v_envelope, 'DOCUMENTS_AND_METADATA')`);
    expect(guard).toContain(`hashtextextended('sign.talent-erasure:' || OLD.tenant_id::text, 0)`);
    expect(guard).toContain(`OLD.legacy_table IN ('IdempotencyKey', 'OutboxEvent')`);
    expect(guard.match(/RETURN OLD;/g)?.length).toBe(3);
    expect(guard.trimEnd()).toMatch(/RAISE EXCEPTION 'LegacyRenderRecord is append-only: DELETE only through Sign erasure or retention purge'[^\n]*\nEND;\n\$\$ LANGUAGE plpgsql;$/);
  });

  it('the guard key and the repository lock use the same namespace', () => {
    expect(guard).toContain(`'${LEGACY_RENDER_ERASURE_LOCK_PREFIX}' || OLD.tenant_id::text`);
  });
});

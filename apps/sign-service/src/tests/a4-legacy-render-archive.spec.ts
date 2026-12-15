import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignTalentErasureRepository } from '@aramo/sign';
import { orgPrivacyFrom } from '@aramo/org-connections';

import { isSignBucketKey, isSignLegacyRenderKey, isSignSourceKey, signLegacyRenderKey } from '../app/custody/sign-artifact-storage.config.js';
import { EsignObjectStorageDocumentAdapter } from '../app/esign-object-storage-document.adapter.js';
import { SignPrivacyExecutionService } from '../app/privacy/sign-privacy-execution.service.js';
import { SignPurgeService } from '../app/retention/sign-purge.service.js';

import { FakeSignS3, fakeStore } from './fixtures/fake-sign-s3.js';
import type { PrivacyRequestRecord } from './helpers/privacy-record.js';

// Aramo-Documents-Service-Amendment-A4-Sign-Render-History-Moves-Into-Sign-v1_0-LOCKED — the Sign
// side, without a database (the guard, the erasure deletes and the purge path run on real Postgres
// in libs/sign legacy-render-record.integration.spec.ts and sign-retention-purge.integration.spec.ts):
//   A4-3 / D-2  the never-enveloped render key layout, and its delete (Sign bucket only);
//   A4-1        account deletion: never-sent render PDFs first, then their archive rows; a storage
//               port that cannot delete keeps every row (the key is the only record of the object);
//               a Business member's request never touches the archive;
//   A4-1        the talent-erasure contract erases the archived replay caches / outbox events in
//               the same transaction (under its tenant lock), counted in the existing counters;
//   A4-3a       (v1.1) every Sign-group file has a Sign copy, an enveloped document's too: the
//               retention purge removes those copies with the envelope's own objects (every
//               version, Object Lock honoured);
//   A4-5        the one migration: additive, UPDATE / TRUNCATE rejected, DELETE only on the three
//               existing paths, aramo_sign_rw the only group role.

const ROOT = resolve(__dirname, '../../../..');
const MIGRATION = readFileSync(resolve(ROOT, 'libs/sign/prisma/migrations/20261214190000_sign_a4_legacy_render_record/migration.sql'), 'utf8');
const ROLES_SQL = readFileSync(resolve(ROOT, 'deploy/db-roles/aramo-domain-roles.sql'), 'utf8');
const T = '00000000-0000-4000-8000-000000000001';
const D = '00000000-0000-4000-8000-000000000002';
const A = '00000000-0000-4000-8000-000000000003';

describe('A4-3 / D-2 — the legacy render key', () => {
  it('is tenant first, under the legacy document and artifact ids, and is no envelope source key', () => {
    const key = signLegacyRenderKey(T, D, A);
    expect(key).toBe(`tenants/${T}/legacy-renders/${D}/${A}`);
    expect(isSignLegacyRenderKey(key)).toBe(true);
    expect(isSignBucketKey(key)).toBe(true);
    expect(isSignSourceKey(key)).toBe(false);
    expect(isSignLegacyRenderKey(`tenants/${T}/envelopes/${D}/source/${A}`)).toBe(false);
    expect(() => signLegacyRenderKey('not-a-uuid', D, A)).toThrow(/tenant_id must be a UUID/);
    expect(() => signLegacyRenderKey(T, D, 'x')).toThrow(/artifact_id must be a UUID/);
  });

  it('the storage adapter deletes only a legacy render key, in the Sign bucket', async () => {
    const deleteLegacyRender = vi.fn(async () => undefined);
    const adapter = new EsignObjectStorageDocumentAdapter({ enabled: true, deleteLegacyRender } as never);
    await adapter.deleteLegacyRender(signLegacyRenderKey(T, D, A));
    expect(deleteLegacyRender).toHaveBeenCalledWith(`tenants/${T}/legacy-renders/${D}/${A}`);
    await expect(adapter.deleteLegacyRender(`tenants/${T}/envelopes/${D}/source/${A}`)).rejects.toThrow(/not a Sign legacy render object key/);
    await expect(adapter.deleteLegacyRender(`documents/${T}/${D}/rendered/a.pdf`)).rejects.toThrow(/not a Sign legacy render object key/);
    expect(deleteLegacyRender).toHaveBeenCalledTimes(1);
  });
});

const FLAG = 'SIGN_PRIVACY_DELETION_EXECUTION_ENABLED';
const NOW = new Date('2026-12-14T10:00:00.000Z');

function rec(): PrivacyRequestRecord {
  return {
    id: 'r1', reference: 'PR-0000-0000-0001', product: 'SIGN', request_type: 'DELETION', subject_kind: 'ACCOUNT_HOLDER', channel: 'IN_APP', status: 'EXECUTING',
    subject_user_id: 'u1', subject_tenant_id: 't1', referred_tenant_id: null, contact_email_hash: null, contact_email_ciphertext: null, due_at: NOW,
    assigned_operator_id: null, inventory: null, completion_evidence: null, outcome_code: null, outcome_text: null, identity_validated_at: NOW, completed_at: null, created_at: NOW, updated_at: NOW,
  };
}

const memberCtx = { user_id: 'u1', tenant_id: 't1', email: 'pat@example.test', user_active: true, tenant_kind: 'BUSINESS', tenant_status: 'ACTIVE', legal_hold: false, membership_id: 'm1', membership_active: true, role_keys: ['sign_sender'], is_owner: false };
const personalCtx = { ...memberCtx, tenant_kind: 'PERSONAL', role_keys: ['tenant_owner'], is_owner: true };

function execution(opts: { ctx: unknown; storage?: unknown; keys?: string[]; order?: string[] }) {
  const order: string[] = opts.order ?? [];
  const requests = {
    findById: vi.fn(async () => rec()),
    transition: vi.fn(async (_id: string, to: string) => ({ ...rec(), status: to })),
    recordEvent: vi.fn(async () => undefined),
    executionAttempts: vi.fn(async () => new Map([['r1', { attempts: 1, last_failure_at: NOW, last_error: 'E' }]])),
  };
  const sign = { revokeSignSessions: vi.fn(async () => ({ device_sessions_revoked: 0, refresh_tokens_revoked: 0 })), removeRecipientBindings: vi.fn(async () => 0), draftEnvelopeIds: vi.fn(async () => []) };
  // D-7(b) D-8 — the org part of the inspection (another product → the retain path), the pool, Sign's (g).
  const dependencies = async () => ({ a_other_products: ['ats'], b_other_memberships: 0, c_shared_identity_users: 0, d_platform_roles: [], tenant_legal_hold: false, cognito_sub: 's1' });
  Object.assign(sign, { preservedCounts: vi.fn(async () => ({ agreements_awaiting_user: 0, agreements_sent_open: 0, completed_agreements: 0, signed_signer_records: 0 })) });
  const idp = { lookup: vi.fn(async () => ({ status: 'ok', subject_found: true, linked_providers: 0, other_users_same_email: 0 })), retire: vi.fn() };
  const legacyRenders = {
    unenvelopedObjectKeys: vi.fn(async (tenant_id: string) => {
      order.push(`keys:${tenant_id}`);
      return opts.keys ?? [];
    }),
    eraseUnenveloped: vi.fn(async ({ tenant_id }: { tenant_id: string }) => {
      order.push(`rows:${tenant_id}`);
      return 5;
    }),
  };
  const svc = new SignPrivacyExecutionService(
    orgPrivacyFrom({ requests: requests as never, subjects: { context: vi.fn(async () => opts.ctx) } as never, dependencies }),
    { riskStateOf: vi.fn(async () => ({ state: 'closed' })), close: vi.fn() } as never,
    sign as never,
    { deleteDraft: vi.fn() } as never,
    { purgeOwner: vi.fn(async () => ({})) } as never,
    { removeAllForUser: vi.fn(async () => 0) } as never,
    { removeAllForUser: vi.fn(async () => 0) } as never,
    idp as never,
    opts.storage as never,
    undefined,
    undefined,
    legacyRenders as never,
  );
  const evidence = (): Record<string, unknown> =>
    (requests.transition.mock.calls[0] as unknown as [string, string, unknown, { patch: { completion_evidence: Record<string, unknown> } }])[3].patch.completion_evidence;
  return { svc, legacyRenders, order, requests, evidence };
}

describe('A4-1 — account deletion removes the never-sent legacy renders', () => {
  beforeEach(() => {
    process.env[FLAG] = '1';
  });
  afterEach(() => {
    delete process.env[FLAG];
  });

  it('Personal: every never-sent render PDF is deleted from the Sign bucket, then the archive rows; counts in the evidence', async () => {
    const k1 = signLegacyRenderKey(T, D, A);
    const k2 = signLegacyRenderKey(T, D, '00000000-0000-4000-8000-000000000004');
    const order: string[] = [];
    const deleteLegacyRender = vi.fn(async (key: string) => {
      order.push(`object:${key}`);
    });
    const { svc, legacyRenders, evidence } = execution({ ctx: personalCtx, storage: { deleteLegacyRender }, keys: [k1, k2], order });
    expect((await svc.execute('r1', NOW)).status).toBe('completed');
    expect(order).toEqual(['keys:t1', `object:${k1}`, `object:${k2}`, 'rows:t1']);
    expect(legacyRenders.eraseUnenveloped).toHaveBeenCalledWith({ tenant_id: 't1', request_id: 'r1' });
    expect(evidence()).toMatchObject({ path: 'personal', legacy_render_objects_deleted: 2, legacy_render_records_deleted: 5 });
  });

  it('Personal: a storage port that cannot delete keeps every archive row (retried; the request stays EXECUTING)', async () => {
    const { svc, legacyRenders, requests } = execution({ ctx: personalCtx, storage: {}, keys: [signLegacyRenderKey(T, D, A)] });
    await expect(svc.execute('r1', NOW)).rejects.toMatchObject({ name: 'LegacyRenderStorageUnavailable' });
    expect(legacyRenders.eraseUnenveloped).not.toHaveBeenCalled();
    expect(requests.transition).not.toHaveBeenCalledWith('r1', 'COMPLETED', expect.anything(), expect.anything());
  });

  it('Business member: the organization-owned archive is never touched', async () => {
    const { svc, legacyRenders, evidence } = execution({ ctx: memberCtx, storage: { deleteLegacyRender: vi.fn() }, keys: ['x'] });
    expect((await svc.execute('r1', NOW)).status).toBe('completed');
    expect(legacyRenders.unenvelopedObjectKeys).not.toHaveBeenCalled();
    expect(legacyRenders.eraseUnenveloped).not.toHaveBeenCalled();
    expect(evidence()).not.toHaveProperty('legacy_render_records_deleted');
  });
});

describe('A4-1 — the talent-erasure contract covers the archived replay caches and outbox events', () => {
  it('erases them in the same transaction, after the tenant lock, counted in the existing counters', async () => {
    const sql: string[] = [];
    const tx = {
      $executeRawUnsafe: vi.fn(async (q: string) => {
        sql.push(q);
        return 1;
      }),
      $queryRawUnsafe: vi.fn(async (q: string) => {
        sql.push(q);
        if (/^\s*WITH d AS \(DELETE FROM sign\."LegacyRenderRecord"/.test(q)) return [{ n: 2 }];
        if (/^\s*WITH d AS \(DELETE/.test(q)) return [{ n: 1 }];
        return [{ n: 0 }];
      }),
    };
    const prisma = { $transaction: async (fn: (t: unknown) => unknown) => fn(tx) };
    const repo = new SignTalentErasureRepository(prisma as never, { tenantUnderLegalHold: async () => false } as never);
    const out = await repo.erase({ tenant_id: T, record_ids: [A], document_refs: [], envelope_refs: [] });
    expect(out).toEqual({ status: 'erased', counts: { idempotency_keys: 3, api_idempotency_keys: 1, outbox_events: 3 } });
    const lock = sql.findIndex((q) => q.includes("pg_advisory_xact_lock(hashtextextended('sign.talent-erasure:'"));
    const archived = sql.map((q, i) => [q, i] as const).filter(([q]) => q.includes('DELETE FROM sign."LegacyRenderRecord"'));
    expect(lock).toBe(0);
    expect(archived.map(([q]) => /legacy_table = '(\w+)'/.exec(q)?.[1])).toEqual(['IdempotencyKey', 'OutboxEvent']);
    expect(archived.every(([q, i]) => i > lock && q.includes('"row"::text LIKE ANY'))).toBe(true);
  });
});

describe('A4-5 — the one sign migration and the role script', () => {
  const guard = /CREATE OR REPLACE FUNCTION "sign"\.legacy_render_record_guard\(\)[\s\S]*?\$\$ LANGUAGE plpgsql;/.exec(MIGRATION)?.[0] ?? '';

  it('is additive: it creates one table, its guard and grants, and alters or drops nothing', () => {
    expect(MIGRATION).toContain('CREATE TABLE "sign"."LegacyRenderRecord"');
    expect(MIGRATION).toContain('CONSTRAINT "LegacyRenderRecord_pkey" PRIMARY KEY ("legacy_table", "id")');
    expect(MIGRATION).not.toMatch(/\bALTER TABLE\b|\bDROP\b/);
    expect(MIGRATION.match(/\$\$/g)?.length).toBe(4); // splitDdl-safe: plain double-dollar quotes only
    for (const line of MIGRATION.split('\n')) if (line.trimStart().startsWith('--')) expect(line).not.toContain(';');
  });

  it('UPDATE and TRUNCATE are rejected; DELETE is admitted only on the purge, account-deletion and talent-erasure paths', () => {
    expect(MIGRATION).toContain('BEFORE UPDATE OR DELETE ON "sign"."LegacyRenderRecord"');
    expect(MIGRATION).toContain('BEFORE TRUNCATE ON "sign"."LegacyRenderRecord"');
    expect(guard).toMatch(/IF TG_OP = 'UPDATE' THEN\s+RAISE EXCEPTION/);
    expect(guard).toMatch(/IF TG_OP = 'TRUNCATE' THEN\s+RAISE EXCEPTION/);
    expect(guard).toContain(`"sign".envelope_purge_due(v_envelope, 'DOCUMENTS_AND_METADATA')`);
    expect(guard).toContain(`p.product = 'SIGN' AND p.request_type = 'DELETION' AND p.status = 'EXECUTING'`);
    expect(guard).toContain(`t.kind = 'PERSONAL'`);
    expect(guard).toContain(`hashtextextended('sign.talent-erasure:' || OLD.tenant_id::text, 0)`);
    expect(guard).toContain(`OLD.legacy_table IN ('IdempotencyKey', 'OutboxEvent')`);
    expect(guard.match(/RETURN OLD;/g)?.length).toBe(3);
    expect(guard.trimEnd()).toMatch(/RAISE EXCEPTION 'LegacyRenderRecord is append-only: DELETE only through Sign erasure or retention purge'[^\n]*\nEND;\n\$\$ LANGUAGE plpgsql;$/);
  });

  it('the talent-erasure lock key in the guard is the one the contract takes', () => {
    const repoSrc = readFileSync(resolve(ROOT, 'libs/sign/src/lib/privacy/sign-talent-erasure.repository.ts'), 'utf8');
    expect(repoSrc).toContain(`pg_advisory_xact_lock(hashtextextended('sign.talent-erasure:' || $1::text, 0))`);
  });

  it('grants: PUBLIC and every other group role revoked, aramo_sign_rw granted; the role script re-revokes and proves it', () => {
    expect(MIGRATION).toContain('REVOKE ALL ON TABLE "sign"."LegacyRenderRecord" FROM PUBLIC');
    expect(MIGRATION).toContain(`ARRAY['aramo_ats_rw', 'aramo_auth_rw', 'aramo_platform_rw', 'aramo_org_rw', 'aramo_documents_rw']`);
    expect(MIGRATION).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "sign"."LegacyRenderRecord" TO aramo_sign_rw');
    const block = /DO \$sign_legacy_archive\$([\s\S]*?)\$sign_legacy_archive\$;/.exec(ROLES_SQL)?.[1] ?? '';
    expect(ROLES_SQL.indexOf('DO $sign_legacy_archive$')).toBeGreaterThan(ROLES_SQL.indexOf('$grants$;'));
    expect(block).toContain(`ARRAY['aramo_ats_rw', 'aramo_auth_rw', 'aramo_platform_rw', 'aramo_org_rw', 'aramo_documents_rw']`);
    expect(block).toContain('REVOKE ALL ON TABLE sign."LegacyRenderRecord" FROM PUBLIC');
    const verify = /DO \$verify\$([\s\S]*?)\$verify\$;/.exec(ROLES_SQL)?.[1] ?? '';
    expect(verify).toContain(`unnest(ARRAY['aramo_ats_rw', 'aramo_auth_rw', 'aramo_platform_rw', 'aramo_org_rw', 'aramo_documents_rw', 'public'])`);
    expect(verify).toContain(`has_table_privilege(r, 'sign."LegacyRenderRecord"', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')`);
    expect(verify).toContain(`NOT has_table_privilege('aramo_sign_rw', 'sign."LegacyRenderRecord"', 'DELETE')`);
  });
});

describe('A4-3a (v1.1) — the retention purge removes the copies of an envelope\'s legacy files', () => {
  const NOW_P = new Date('2026-12-14T10:00:00.000Z');
  const E = '00000000-0000-4000-8000-000000000004';
  const A2 = '00000000-0000-4000-8000-000000000005';

  it('the store deletes every version of each exact legacy key only, and refuses any other key', async () => {
    const fake = new FakeSignS3();
    const k1 = signLegacyRenderKey(T, D, A);
    const sibling = signLegacyRenderKey(T, D, A2);
    fake.seed(k1, Buffer.from('preview v1'));
    fake.seed(k1, Buffer.from('preview v2'));
    fake.seed(sibling, Buffer.from('other file'));
    fake.seed(`${k1}0`, Buffer.from('a longer key sharing the prefix'));
    const res = await fakeStore(fake).purgeLegacyRenderObjects([k1], { now: NOW_P });
    expect(res).toMatchObject({ locked: [] });
    expect(res.deleted.map((d) => d.key)).toEqual([k1, k1]);
    expect(fake.current(k1)).toBeUndefined();
    expect(fake.current(sibling)?.body.toString()).toBe('other file');
    expect(fake.current(`${k1}0`)).toBeDefined();
    for (const d of fake.callsOf('DeleteObjectCommand')) expect(d).not.toHaveProperty('BypassGovernanceRetention');
    await expect(fakeStore(fake).purgeLegacyRenderObjects([`tenants/${T}/envelopes/${E}/source/${A}`])).rejects.toThrow(/not a Sign legacy render object key/);
  });

  it('a copy under an unexpired Object Lock is skipped and reported (R-16)', async () => {
    const fake = new FakeSignS3();
    const k1 = signLegacyRenderKey(T, D, A);
    fake.seed(k1, Buffer.from('locked'), { retain_until: new Date('2030-01-01T00:00:00Z') });
    const res = await fakeStore(fake).purgeLegacyRenderObjects([k1], { now: NOW_P });
    expect(res.deleted).toEqual([]);
    expect(res.locked.map((l) => l.key)).toEqual([k1]);
  });

  function engine(keys: string[], locked = false) {
    const prev = process.env['SIGN_PURGE_ENABLED'];
    process.env['SIGN_PURGE_ENABLED'] = '1';
    const order: string[] = [];
    const repo = {
      retentionDue: vi.fn(async () => []),
      allPartiesDeletedDue: vi.fn(async () => []),
      dueForExecution: vi.fn(async () => [{ tenant_id: T, envelope_id: E, level: 'DOCUMENTS', reason: 'retention' }]),
      execute: vi.fn(async (_t: string, _e: string, objects: { deleted: number }) => {
        order.push(`execute:${objects.deleted}`);
        return { status: 'executed' };
      }),
      markWaiting: vi.fn(async () => undefined),
      integrationCopyDelivered: vi.fn(async () => null),
    };
    const store = {
      enabled: true,
      purgeEnvelopeObjects: vi.fn(async () => {
        order.push('envelope_objects');
        return { deleted: [{ key: 'source', version_id: 'v' }], locked: [] as Array<{ key: string; version_id: string; retain_until: Date }> };
      }),
      purgeLegacyRenderObjects: vi.fn(async (ks: string[]) => {
        order.push('legacy_objects');
        return locked
          ? { deleted: [], locked: ks.map((key) => ({ key, version_id: 'v', retain_until: new Date('2030-01-01T00:00:00Z') })) }
          : { deleted: ks.map((key) => ({ key, version_id: 'v' })), locked: [] };
      }),
    };
    const archive = { envelopeObjectKeys: vi.fn(async () => keys) };
    const svc = new SignPurgeService(repo as never, store as never, undefined, archive as never);
    const restore = (): void => {
      if (prev === undefined) delete process.env['SIGN_PURGE_ENABLED'];
      else process.env['SIGN_PURGE_ENABLED'] = prev;
    };
    return { svc, repo, store, archive, order, restore };
  }

  it('at every level: the envelope\'s legacy copies go with its objects, before the database transaction', async () => {
    const keys = [signLegacyRenderKey(T, D, A), signLegacyRenderKey(T, D, A2)];
    const { svc, repo, store, archive, order, restore } = engine(keys);
    try {
      const r = await svc.run(NOW_P);
      expect(r.executed).toBe(1);
      expect(archive.envelopeObjectKeys).toHaveBeenCalledWith(T, E);
      expect(store.purgeLegacyRenderObjects).toHaveBeenCalledWith(keys, { now: NOW_P });
      expect(order).toEqual(['envelope_objects', 'legacy_objects', 'execute:3']);
      expect(repo.markWaiting).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('a locked copy makes the envelope wait like any locked object; no copies: no legacy call', async () => {
    const locked = engine([signLegacyRenderKey(T, D, A)], true);
    try {
      const r = await locked.svc.run(NOW_P);
      expect(r.waiting_lock).toBe(1);
      expect(locked.repo.execute).not.toHaveBeenCalled();
      expect(locked.repo.markWaiting).toHaveBeenCalledTimes(1);
    } finally {
      locked.restore();
    }
    const none = engine([]);
    try {
      await none.svc.run(NOW_P);
      expect(none.store.purgeLegacyRenderObjects).not.toHaveBeenCalled();
      expect(none.order).toEqual(['envelope_objects', 'execute:1']);
    } finally {
      none.restore();
    }
  });

  it('the archive repository resolves inside the module that hosts SignPurgeService', () => {
    const mod = readFileSync(resolve(ROOT, 'apps/sign-service/src/app/app.module.ts'), 'utf8');
    const extra = /extraProviders: \[([\s\S]*?)\n {6}\],/.exec(mod)?.[1] ?? '';
    expect(extra).toMatch(/SignLegacyRenderArchiveRepository,\s+SignPurgeService,/);
  });

  it('the migration admits a copied file\'s key on an enveloped document\'s artifact row too', () => {
    const check = /CONSTRAINT "LegacyRenderRecord_object_key_check" CHECK \(([\s\S]*?)\n\);/.exec(MIGRATION)?.[1] ?? '';
    expect(check).toContain(`"legacy_table" = 'DocumentArtifact' AND "legacy_document_id" IS NOT NULL`);
    expect(check).not.toContain('envelope_document_id');
  });
});

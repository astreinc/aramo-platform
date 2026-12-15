import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { Test, type TestingModule } from '@nestjs/testing';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE, AUTH_STORAGE_SIGN_IN_LINKS_MIGRATION } from '@aramo/common';
import { AuthStorageModule, PENDING_LINK_TTL_MS, SignInLinkRepository, hashLinkHandle, hashLinkOtp } from '@aramo/auth-storage';
import type { OrgAuditEventRequestV1, OrgSignInDirectory, OrgSignInUserV1 } from '@aramo/org-connections';
import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AccountLinkAdapter } from '../app/auth/account-link.adapter.js';

// Aramo Sign Apple Platform Go-Live v1.0 (LOCKED) W1 + Amendment A1 (LOCKED) — proven account linking, on REAL
// Postgres 17, through auth-service's AccountLinkAdapter over SignInLinkRepository (auth_storage).
//
// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-2 / R-5 (S4b part 2 / S6) — REWRITTEN from the
// deleted libs/identity/src/tests/apple-go-live-account-link.integration.spec.ts: the link tables are auth_storage's
// and the attach runs in auth-service; the organization facts (user active, account email, whether the tenant
// permits the provider) and the audit ledger are org-service's, reached through OrgSignInDirectory — bound here to
// an in-memory org that answers those facts (the pin / Personal rules themselves are proven where they live:
// libs/identity-contracts apple-go-live-idp.spec.ts and org-service's sign-in specs). Covered:
//   - W1: the provider record CHECK accepts apple and refuses unknown providers (auth_storage);
//   - L-2: a pending link stores only the hash, expires in 10 minutes, is single use; unknown / expired handles
//     refused; rows expired for more than a day deleted on the next write;
//   - L-1 / L-5 attach: path 3 by provider proof and by code (the code goes to the matched account), path 2 by
//     code to a typed email (unknown email answers null and stores nothing; resend gap), path 1 (signed in);
//   - code expiry and the attempt cap;
//   - refusals: idp_not_permitted_for_tenant, identity_already_linked, idp_already_linked, user_inactive;
//   - methods: list, remove (unlinked audit), the last method is never removed;
//   - audit: identity.external_identity.linked / unlinked handed to org-service's ledger.

const ROOT = resolve(__dirname, '../../../..');

interface OrgUser {
  email: string;
  active: boolean;
  /** The providers the user's tenant permits (org-service's pin / Personal rules, decided there). */
  permits: (idp: string) => boolean;
}

class InMemoryOrg implements Pick<OrgSignInDirectory, 'userById' | 'userByEmail' | 'linkAttachPolicy' | 'recordAudit'> {
  readonly users = new Map<string, OrgUser>();
  readonly audit: OrgAuditEventRequestV1[] = [];

  async userById(user_id: string): Promise<OrgSignInUserV1 | null> {
    const u = this.users.get(user_id);
    return u === undefined ? null : { user_id, email: u.email, is_active: u.active };
  }

  async userByEmail(email: string): Promise<OrgSignInUserV1 | null> {
    for (const [user_id, u] of this.users) if (u.email.toLowerCase() === email.trim().toLowerCase()) return { user_id, email: u.email, is_active: u.active };
    return null;
  }

  async linkAttachPolicy(req: { user_id: string; idp: string }): Promise<{ user_id: string; active: boolean; account_email: string | null; idp_permitted: boolean }> {
    const u = this.users.get(req.user_id);
    if (u === undefined) return { user_id: req.user_id, active: false, account_email: null, idp_permitted: false };
    return { user_id: req.user_id, active: u.active, account_email: u.email, idp_permitted: u.permits(req.idp) };
  }

  async recordAudit(event: OrgAuditEventRequestV1): Promise<{ id: string }> {
    this.audit.push(event);
    return { id: uuidv7() };
  }
}

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('Apple Go-Live A1 — proven account linking in auth-service (real Postgres 17, auth_storage)', () => {
  let container: StartedPostgreSqlContainer;
  let db: Client;
  let module: TestingModule;
  let repo: SignInLinkRepository;
  let links: AccountLinkAdapter;
  const org = new InMemoryOrg();
  const saved = process.env['DATABASE_URL'];

  beforeAll(async () => {
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    db = new Client({ connectionString: container.getConnectionUri() });
    await db.connect();
    // Only the sign-in link tables: no foreign key leaves auth_storage, so no identity row is needed.
    await db.query('CREATE SCHEMA IF NOT EXISTS auth_storage');
    await db.query(readFileSync(resolve(ROOT, AUTH_STORAGE_SIGN_IN_LINKS_MIGRATION), 'utf8'));
    process.env['DATABASE_URL'] = container.getConnectionUri();
    module = await Test.createTestingModule({ imports: [AuthStorageModule] }).compile();
    repo = module.get(SignInLinkRepository);
    links = new AccountLinkAdapter(repo, org as unknown as OrgSignInDirectory);
  }, 240_000);

  afterAll(async () => {
    await module?.close();
    await db?.end();
    await container?.stop();
    if (saved === undefined) delete process.env['DATABASE_URL'];
    else process.env['DATABASE_URL'] = saved;
  }, 60_000);

  function user(opts: { email?: string; active?: boolean; permits?: (idp: string) => boolean } = {}): { id: string; email: string } {
    const id = uuidv7();
    const email = opts.email ?? `u-${id}@acme.test`;
    org.users.set(id, { email, active: opts.active ?? true, permits: opts.permits ?? (() => true) });
    return { id, email };
  }
  async function linkWith(user_id: string, idp: 'google' | 'microsoft' | 'apple'): Promise<string> {
    const sub = `${idp}-${uuidv7()}`;
    const l = await repo.link({ user_id, provider: 'cognito', provider_subject: sub, email_snapshot: null });
    await repo.recordLinkIdp(l.id, idp);
    return sub;
  }
  const appleIdentity = () => ({ provider: 'cognito', provider_subject: `apple-${uuidv7()}`, idp: 'apple', verified_email: 'x7k2@privaterelay.appleid.com' });
  const audited = (type: string, subject: string) => org.audit.filter((e) => e.event_type === type && e.subject_id === subject);

  it('W1: the provider record CHECK accepts apple and still refuses unknown providers', async () => {
    const u = user();
    await linkWith(u.id, 'apple');
    expect(await repo.recordedIdps(u.id)).toEqual(['apple']);
    await expect(db.query(`INSERT INTO auth_storage."ExternalIdentityIdp" (external_identity_id, idp) VALUES ($1, 'facebook')`, [uuidv7()])).rejects.toThrow();
    await expect(
      db.query(`INSERT INTO auth_storage."PendingIdentityLink" (id, handle_hash, provider, provider_subject, idp, reason, expires_at) VALUES ($1, 'h', 'cognito', 's', 'okta', 'user_not_provisioned', now())`, [uuidv7()]),
    ).rejects.toThrow();
  });

  it('L-2 + path 3 by provider proof: only the hash is stored, 10-minute expiry, single use; the attach is audited', async () => {
    const u = user();
    await linkWith(u.id, 'google');
    const before = Date.now();
    const created = await links.createPendingLink({ ...appleIdentity(), verified_email: u.email, reason: 'idp_identity_conflict' });
    expect(created).toMatchObject({ idp: 'apple' });
    const handle = created!.handle;
    const rows = (await db.query(`SELECT * FROM auth_storage."PendingIdentityLink" WHERE handle_hash = $1`, [hashLinkHandle(handle)])).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].matched_user_id).toBe(u.id);
    expect(JSON.stringify(rows)).not.toContain(handle);
    const ttl = new Date(rows[0].expires_at).getTime() - before;
    expect(ttl).toBeGreaterThanOrEqual(PENDING_LINK_TTL_MS - 5_000);
    expect(ttl).toBeLessThanOrEqual(PENDING_LINK_TTL_MS + 5_000);

    expect(await links.attachPendingLink({ handle, principal_id: u.id })).toEqual({ ok: true, idp: 'apple', account_email: u.email });
    expect((await repo.recordedIdps(u.id)).sort()).toEqual(['apple', 'google']);
    const ev = audited('identity.external_identity.linked', u.id);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ tenant_id: null, actor_type: 'user', actor_id: u.id, event_payload: expect.objectContaining({ reason: 'user_proven_link', proof: 'existing_provider', idp: 'apple' }) });
    // Reused, unknown.
    expect(await links.attachPendingLink({ handle, principal_id: u.id })).toEqual({ ok: false, reason: 'link_expired' });
    expect(await links.attachPendingLink({ handle: 'Z'.repeat(43), principal_id: u.id })).toEqual({ ok: false, reason: 'link_expired' });
  });

  it('L-2: a conflict with no matching account, or an unknown provider, stores nothing', async () => {
    expect(await links.createPendingLink({ ...appleIdentity(), verified_email: 'nobody@nowhere.test', reason: 'idp_identity_conflict' })).toBeNull();
    expect(await links.createPendingLink({ ...appleIdentity(), idp: 'okta', reason: 'user_not_provisioned' })).toBeNull();
  });

  it('L-2: an expired handle is refused; rows expired for more than a day are deleted on the next write', async () => {
    const u = user();
    const stale = await repo.createPendingLink({ provider: 'cognito', provider_subject: `apple-${uuidv7()}`, idp: 'apple', email_snapshot: null, reason: 'user_not_provisioned', matched_user_id: null }, new Date(Date.now() - 2 * 24 * 60 * 60 * 1000));
    const recent = await repo.createPendingLink({ provider: 'cognito', provider_subject: `apple-${uuidv7()}`, idp: 'apple', email_snapshot: null, reason: 'user_not_provisioned', matched_user_id: null }, new Date(Date.now() - 11 * 60 * 1000));
    expect(await links.attachPendingLink({ handle: recent.handle, principal_id: u.id })).toEqual({ ok: false, reason: 'link_expired' });
    await links.createPendingLink({ ...appleIdentity(), reason: 'user_not_provisioned' });
    const left = await db.query(`SELECT handle_hash FROM auth_storage."PendingIdentityLink" WHERE handle_hash = ANY($1)`, [[hashLinkHandle(stale.handle), hashLinkHandle(recent.handle)]]);
    expect(left.rows.map((r: { handle_hash: string }) => r.handle_hash)).toEqual([hashLinkHandle(recent.handle)]);
  });

  it('path 3 by code: the code goes to the matched account (the typed email is ignored); verify attaches', async () => {
    const u = user();
    await linkWith(u.id, 'microsoft');
    const { handle } = (await links.createPendingLink({ ...appleIdentity(), verified_email: u.email, reason: 'idp_identity_conflict' }))!;
    const sent = await links.startEmailProof({ handle, email: 'attacker@evil.test' });
    expect(sent).toMatchObject({ to: u.email, idp: 'apple' });
    expect(await links.verifyEmailProof({ handle, code: sent!.code === '000000' ? '111111' : '000000' })).toEqual({ ok: false, reason: 'code_invalid', attempts_remaining: 4 });
    expect(await links.verifyEmailProof({ handle, code: sent!.code })).toEqual({ ok: true, idp: 'apple', account_email: u.email });
    expect(audited('identity.external_identity.linked', u.id)[0]).toMatchObject({ event_payload: expect.objectContaining({ proof: 'email_code' }) });
    expect(await links.verifyEmailProof({ handle, code: sent!.code })).toEqual({ ok: false, reason: 'link_expired' });
  });

  it('path 2 by code to a typed email; an unknown email answers null and stores nothing; resend gap', async () => {
    const u = user({ email: `p-${uuidv7()}@gmail.com` });
    await linkWith(u.id, 'google');
    const { handle } = (await links.createPendingLink({ ...appleIdentity(), reason: 'user_not_provisioned' }))!;
    expect(await links.startEmailProof({ handle, email: 'nobody@nowhere.test' })).toBeNull();
    const row = (await db.query(`SELECT code_hash, code_send_count FROM auth_storage."PendingIdentityLink" WHERE handle_hash = $1`, [hashLinkHandle(handle)])).rows[0];
    expect(row).toEqual({ code_hash: null, code_send_count: 0 });
    // A code entered when none was sent is counted like a wrong code (no oracle).
    expect(await links.verifyEmailProof({ handle, code: '123456' })).toEqual({ ok: false, reason: 'code_invalid', attempts_remaining: 4 });
    const sent = await links.startEmailProof({ handle, email: ` ${u.email.toUpperCase()} ` });
    expect(sent?.to).toBe(u.email);
    expect(await links.startEmailProof({ handle, email: u.email })).toBeNull(); // inside 60 s
    expect(await links.verifyEmailProof({ handle, code: sent!.code })).toMatchObject({ ok: true, idp: 'apple' });
    expect((await repo.recordedIdps(u.id)).sort()).toEqual(['apple', 'google']);
  });

  it('code expiry and attempt cap', async () => {
    const u = user();
    const { handle } = (await links.createPendingLink({ ...appleIdentity(), verified_email: u.email, reason: 'idp_identity_conflict' }))!;
    const sent = await links.startEmailProof({ handle, email: null });
    for (let i = 4; i >= 1; i -= 1) expect(await links.verifyEmailProof({ handle, code: 'x' })).toEqual({ ok: false, reason: 'code_invalid', attempts_remaining: i });
    expect(await links.verifyEmailProof({ handle, code: 'x' })).toEqual({ ok: false, reason: 'code_attempts_exceeded' });
    expect(await links.verifyEmailProof({ handle, code: sent!.code })).toEqual({ ok: false, reason: 'code_attempts_exceeded' });
    const second = (await links.createPendingLink({ ...appleIdentity(), verified_email: u.email, reason: 'idp_identity_conflict' }))!;
    const r = (await db.query(`SELECT id FROM auth_storage."PendingIdentityLink" WHERE handle_hash = $1`, [hashLinkHandle(second.handle)])).rows[0];
    await db.query(`UPDATE auth_storage."PendingIdentityLink" SET code_hash = $2, code_expires_at = now() - interval '1 second' WHERE id = $1`, [r.id, hashLinkOtp(r.id, '123456')]);
    expect(await links.verifyEmailProof({ handle: second.handle, code: '123456' })).toEqual({ ok: false, reason: 'code_expired' });
  });

  it('L-5 refusals: idp_not_permitted_for_tenant, identity_already_linked, idp_already_linked, user_inactive; path 1 succeeds where permitted', async () => {
    // org-service answers the tenant does not permit the provider (a Business pin, or Microsoft on Personal).
    const pinned = user({ permits: (idp) => idp === 'microsoft' });
    expect(await links.attachIdentity({ ...appleIdentity(), principal_id: pinned.id, proof: 'signed_in' })).toEqual({ ok: false, reason: 'idp_not_permitted_for_tenant' });
    expect(await links.attachIdentity({ ...appleIdentity(), idp: 'okta', principal_id: pinned.id, proof: 'signed_in' })).toEqual({ ok: false, reason: 'idp_not_permitted_for_tenant' });
    const ou = user();
    const other = user();
    const takenSub = await linkWith(other.id, 'apple');
    expect(await links.attachIdentity({ provider: 'cognito', provider_subject: takenSub, idp: 'apple', verified_email: ou.email, principal_id: ou.id, proof: 'signed_in' })).toEqual({ ok: false, reason: 'identity_already_linked' });
    await linkWith(ou.id, 'apple');
    expect(await links.attachIdentity({ ...appleIdentity(), principal_id: ou.id, proof: 'signed_in' })).toEqual({ ok: false, reason: 'idp_already_linked' });
    org.users.set(other.id, { ...org.users.get(other.id)!, active: false });
    expect(await links.attachIdentity({ provider: 'cognito', provider_subject: `g-${uuidv7()}`, idp: 'google', verified_email: other.email, principal_id: other.id, proof: 'signed_in' })).toEqual({ ok: false, reason: 'user_inactive' });
    // No refusal is audited.
    expect(audited('identity.external_identity.linked', pinned.id)).toHaveLength(0);
    expect(audited('identity.external_identity.linked', other.id)).toHaveLength(0);
    // Path 1 succeeds where the tenant permits it.
    expect(await links.attachIdentity({ provider: 'cognito', provider_subject: `g-${uuidv7()}`, idp: 'google', verified_email: ou.email, principal_id: ou.id, proof: 'signed_in' })).toEqual({ ok: true, idp: 'google', account_email: ou.email });
    expect(audited('identity.external_identity.linked', ou.id)[0]).toMatchObject({ event_payload: expect.objectContaining({ proof: 'signed_in', idp: 'google' }) });
  });

  it('methods: list, remove with unlinked audit, and the last method is never removed', async () => {
    const u = user();
    await linkWith(u.id, 'google');
    await linkWith(u.id, 'apple');
    expect((await links.listSignInMethods(u.id)).map((m) => m.idp)).toEqual(['google', 'apple']);
    expect(await links.removeSignInMethod({ principal_id: u.id, idp: 'google' })).toEqual({ ok: true, idp: 'google', account_email: u.email });
    expect(audited('identity.external_identity.unlinked', u.id)).toHaveLength(1);
    expect(await links.removeSignInMethod({ principal_id: u.id, idp: 'apple' })).toEqual({ ok: false, reason: 'last_sign_in_method' });
    expect(await links.removeSignInMethod({ principal_id: u.id, idp: 'microsoft' })).toEqual({ ok: false, reason: 'sign_in_method_not_found' });
    expect((await links.listSignInMethods(u.id)).map((m) => m.idp)).toEqual(['apple']);
  });
});

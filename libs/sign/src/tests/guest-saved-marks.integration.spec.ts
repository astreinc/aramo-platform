import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE } from '@aramo/common';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PrismaService } from '../index.js';
import { EsignRepository } from '../lib/esign.repository.js';
import { EsignService, type SessionContext } from '../lib/esign.service.js';
import { EsignSenderRepository, type SenderRecipientInput } from '../lib/sender-workspace.repository.js';
import { GuestSavedMarksRepository } from '../lib/guest-saved-marks.repository.js';
import { SoftwareEvidenceManifestSigner } from '../lib/ports/evidence-manifest-signer.port.js';

import { SignOrgFactsFake } from './support/org-contract-fake.js';

// Aramo-Sign-Mobile-Amendment-M-A15-Guest-Saved-Signature-v1_0 §3 against the real sign
// migrations: whose saved signature a signing session may use. D-7(b) R-8 (S7) — the accounts are
// org-service's and the sign-in links auth-service's: the shared contract fake (SignOrgFactsFake).

const ROOT = resolve(__dirname, '../../../..');
function migrationsOf(lib: string): string[] {
  const dir = resolve(ROOT, `libs/${lib}/prisma/migrations`);
  return readdirSync(dir).filter((n) => /^\d/.test(n)).sort().map((n) => resolve(dir, n, 'migration.sql'));
}

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('M-A15 saved signature binding — real Postgres 17', () => {
  let container: StartedPostgreSqlContainer;
  let db: Client;
  let prisma: PrismaService;
  let service: EsignService;
  let sender: EsignSenderRepository;
  let bindings: GuestSavedMarksRepository;

  const SENDER_TENANT = randomUUID();
  const SENDER = randomUUID();
  const facts = new SignOrgFactsFake();
  const { org } = facts;

  beforeAll(async () => {
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    const url = container.getConnectionUri();
    db = new Client({ connectionString: url });
    await db.connect();
    for (const m of migrationsOf('sign')) await db.query(readFileSync(m, 'utf8'));
    prisma = new PrismaService(url);
    await prisma.$connect();
    const repo = new EsignRepository(prisma);
    service = new EsignService(prisma, repo, new SoftwareEvidenceManifestSigner());
    sender = new EsignSenderRepository(prisma, repo);
    bindings = new GuestSavedMarksRepository(prisma, facts, facts);
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await db?.end();
    await container?.stop();
  }, 60_000);

  async function account(email: string, kind: 'BUSINESS' | 'PERSONAL' = 'BUSINESS', active = true): Promise<{ id: string; tenant_id: string }> {
    const tenant_id = randomUUID();
    const id = randomUUID();
    org.seedTenant({ tenant_id, name: `t-${tenant_id.slice(0, 8)}`, slug: `t-${tenant_id.slice(0, 8)}`, kind, status: 'ACTIVE' });
    org.seedUser({ user_id: id, tenant_id, email, display_name: 'U', is_active: active });
    return { id, tenant_id };
  }
  // A federated sign-in link (auth-service's fact): provider google, the email it recorded.
  async function federated(user_id: string, snapshot: string): Promise<void> {
    facts.link(user_id, snapshot, new Date(), 'google');
  }
  // A Personal signup (org-service's fact): only a verified one proves the email.
  async function personalSignup(user_id: string, email: string, verified: boolean): Promise<void> {
    if (verified) facts.verifiedSignups.set(user_id, email);
  }
  async function sessionFor(email: string, kind: SenderRecipientInput['recipient_kind'] = 'SIGNER'): Promise<SessionContext> {
    const env = await sender.createDraft({ tenant_id: SENDER_TENANT, subject: 'Agreement', created_by: SENDER });
    const doc = await sender.addDraftDocument({
      tenant_id: SENDER_TENANT, envelope_id: env.id, actor_ref: SENDER, title: 'Agreement', source_object_key: `k/${env.id}`,
      content_type: 'application/pdf', byte_size: 100, source_sha256: 'a'.repeat(64),
    });
    const people = await sender.replaceDraftRecipients({ tenant_id: SENDER_TENANT, envelope_id: env.id, recipients: [{ name: 'Pat', email, ...(kind ? { recipient_kind: kind } : {}) }] });
    const p = people[0];
    if (p === undefined) throw new Error('no signer');
    await sender.replaceDraftFields({
      tenant_id: SENDER_TENANT, envelope_id: env.id,
      fields: [{ envelope_document_id: doc.id, signer_id: p.id, field_type: 'SIGNATURE', page_number: 0, x: 10, y: 10, width: 40, height: 20, required: true }],
    });
    await service.send(SENDER_TENANT, env.id, SENDER);
    const s = (await db.query(`SELECT id FROM "sign"."SigningSession" WHERE envelope_id = $1 AND signer_id = $2 LIMIT 1`, [env.id, p.id])).rows[0] as { id: string };
    return { session_id: s.id, tenant_id: SENDER_TENANT, envelope_id: env.id, signer_id: p.id };
  }
  const setOrigin = (ctx: SessionContext, origin: string | null, user: string | null = null) =>
    db.query(`UPDATE "sign"."SigningSession" SET origin = $2, authenticated_user_id = $3 WHERE id = $1`, [ctx.session_id, origin, user]);

  it('§3.2 an emailed link matches a federated-verified account, case- and space-insensitively, under its own tenant', async () => {
    const a = await account('fed.user@example.test');
    await federated(a.id, 'Fed.User@Example.test');
    const ctx = await sessionFor('  FED.user@example.TEST ');
    await setOrigin(ctx, 'LINK');
    expect(await bindings.bindingFor(ctx)).toEqual({ kind: 'email_match', user_id: a.id, tenant_id: a.tenant_id });
    await setOrigin(ctx, null);
    expect(await bindings.bindingFor(ctx)).toEqual({ kind: 'email_match', user_id: a.id, tenant_id: a.tenant_id });
  });

  it('§3.2 a verified Personal signup also proves the email; an unverified one does not', async () => {
    const p = await account('personal.user@example.test', 'PERSONAL');
    await personalSignup(p.id, 'personal.user@example.test', true);
    const ctx = await sessionFor('personal.user@example.test');
    await setOrigin(ctx, 'LINK');
    expect(await bindings.bindingFor(ctx)).toEqual({ kind: 'email_match', user_id: p.id, tenant_id: p.tenant_id });

    const u = await account('unverified.user@example.test', 'PERSONAL');
    await personalSignup(u.id, 'unverified.user@example.test', false);
    const ctx2 = await sessionFor('unverified.user@example.test');
    await setOrigin(ctx2, 'LINK');
    expect(await bindings.bindingFor(ctx2)).toBeNull();
  });

  it('§3.2 nothing for an inactive account, or when two accounts share the email', async () => {
    const off = await account('inactive.user@example.test', 'BUSINESS', false);
    await federated(off.id, 'inactive.user@example.test');
    const ctx = await sessionFor('inactive.user@example.test');
    await setOrigin(ctx, 'LINK');
    expect(await bindings.bindingFor(ctx)).toBeNull();

    const one = await account('twin@example.test');
    const two = await account('Twin@example.test');
    await federated(one.id, 'twin@example.test');
    await federated(two.id, 'Twin@example.test');
    const ctx2 = await sessionFor('twin@example.test');
    await setOrigin(ctx2, 'LINK');
    expect(await bindings.bindingFor(ctx2)).toBeNull();
  });

  it('§3.1 a SELF session is the authenticated user, with no email match', async () => {
    // A SELF session is minted only for the sender's own bound recipient, so its user is a member of the
    // sender's tenant (IC-1: that is the user's own tenant); org-service's users/by-id read is under it.
    const me = { id: randomUUID(), tenant_id: SENDER_TENANT };
    org.seedUser({ user_id: me.id, tenant_id: SENDER_TENANT, email: 'someone.else@example.test', display_name: 'U', is_active: true });
    const ctx = await sessionFor('recipient@example.test');
    await setOrigin(ctx, 'SELF', me.id);
    expect(await bindings.bindingFor(ctx)).toEqual({ kind: 'signed_in', user_id: me.id, tenant_id: me.tenant_id });
  });

  it('D-1 an INBOX session (no user on the row) is the verified-email user, treated as signed in', async () => {
    const a = await account('inbox.user@example.test');
    await federated(a.id, 'inbox.user@example.test');
    const ctx = await sessionFor('inbox.user@example.test');
    await setOrigin(ctx, 'INBOX');
    expect(await bindings.bindingFor(ctx)).toEqual({ kind: 'signed_in', user_id: a.id, tenant_id: a.tenant_id });
  });

  it('§3.3 never for a HOSTED session', async () => {
    const a = await account('hosted.user@example.test');
    await federated(a.id, 'hosted.user@example.test');
    const ctx = await sessionFor('hosted.user@example.test');
    // A hosted session records its host (SigningSession_host_user_check).
    await db.query(`UPDATE "sign"."SigningSession" SET origin = 'HOSTED', authenticated_user_id = NULL, host_user_id = $2 WHERE id = $1`, [ctx.session_id, a.id]);
    expect(await bindings.bindingFor(ctx)).toBeNull();
  });
});

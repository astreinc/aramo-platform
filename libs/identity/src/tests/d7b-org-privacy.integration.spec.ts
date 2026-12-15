import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE, AUTH_STORAGE_SIGN_IN_LINKS_MIGRATION, resolveIdentityMigrations } from '@aramo/common';

import { PrismaService } from '../lib/prisma/prisma.service.js';
import { inProcessAuthSignInLinks } from '../lib/testing-support-auth-sign-in-links.testing.js';
import { OrgPrivacyService, type PrivacySignInLinks } from '../lib/privacy/org-privacy.service.js';
import { PrivacyRequestService } from '../lib/privacy/privacy-request.service.js';
import { PrivacySubjectService } from '../lib/privacy/privacy-subject.service.js';

// D-7(b) (LOCKED) D-8 + PO ruling H1 — org-service's privacy commands on REAL PostgreSQL 17 with the identity
// migrations: a WEB request created from a consumed proof (contact copied, proof linked, never the email on
// the wire), the SIGN_DATA_DELETED precondition, deactivate → complete (email tombstone, then the sign-in
// links removed through the auth-service port — here the in-process auth_storage test support, D-7(b) S4b part 2),
// each step idempotent on a repeat.

const ROOT = resolve(__dirname, '../../../..');
const splitDdl = (sql: string) => sql.replace(/--[^\n]*$/gm, '').split(/;\s*\n/);
const SYS = { actor_type: 'SYSTEM' as const, actor_id: null };

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('D-7(b) org-service privacy commands (real Postgres 17)', () => {
  let container: StartedPostgreSqlContainer;
  let prisma: PrismaService;
  let svc: OrgPrivacyService;
  const tenant = randomUUID();
  const user = randomUUID();
  const savedKey = process.env['PRIVACY_REQUEST_EMAIL_KEY'];

  beforeAll(async () => {
    process.env['PRIVACY_REQUEST_EMAIL_KEY'] = randomBytes(32).toString('base64');
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    prisma = new PrismaService(container.getConnectionUri());
    await prisma.$connect();
    for (const p of resolveIdentityMigrations(ROOT)) {
      for (const stmt of splitDdl(readFileSync(p, 'utf8'))) if (stmt.trim().length > 0) await prisma.$executeRawUnsafe(stmt.trim());
    }
    // D-7(b) S4b part 2 — the sign-in link tables are auth-service's (auth_storage).
    await prisma.$executeRawUnsafe('CREATE SCHEMA IF NOT EXISTS auth_storage');
    for (const stmt of splitDdl(readFileSync(resolve(ROOT, AUTH_STORAGE_SIGN_IN_LINKS_MIGRATION), 'utf8'))) if (stmt.trim().length > 0) await prisma.$executeRawUnsafe(stmt.trim());
    await prisma.$executeRawUnsafe(`INSERT INTO identity."Tenant" (id, name, kind, updated_at) VALUES ('${tenant}', 'T', 'PERSONAL', now())`);
    await prisma.$executeRawUnsafe(`INSERT INTO identity."User" (id, email, tenant_id, updated_at) VALUES ('${user}', 'ada@example.com', '${tenant}', now())`);
    const membership = await prisma.userTenantMembership.create({ data: { id: randomUUID(), user_id: user, tenant_id: tenant } });
    const role = await prisma.role.upsert({ where: { key: 'tenant_owner' }, update: {}, create: { id: randomUUID(), key: 'tenant_owner' } });
    await prisma.userTenantMembershipRole.create({ data: { id: randomUUID(), membership_id: membership.id, role_id: role.id } });
    await prisma.$executeRawUnsafe(`INSERT INTO auth_storage."ExternalIdentity" (id, provider, provider_subject, user_id, email_snapshot, updated_at) VALUES ('${randomUUID()}', 'cognito', 'sub-ada', '${user}', 'ada@example.com', now())`);
    const repo = inProcessAuthSignInLinks(prisma);
    const links: PrivacySignInLinks = {
      removeForUser: async (q) => ({ user_id: q.user_id, ...(await repo.removeAllForUser(q.user_id)) }),
      facts: async (q) => ({ user_id: q.user_id, ...(await repo.retirementFacts(q.user_id, q.emails)) }),
    };
    const entitlements = { getCapabilities: async () => new Set(['core', 'sign']) };
    const tenants = { transitionTenantStatus: async () => ({ changed: true }) };
    svc = new OrgPrivacyService(new PrivacyRequestService(prisma), new PrivacySubjectService(prisma), tenants as never, entitlements as never, links);
  }, 180_000);

  afterAll(async () => {
    if (savedKey === undefined) delete process.env['PRIVACY_REQUEST_EMAIL_KEY'];
    else process.env['PRIVACY_REQUEST_EMAIL_KEY'] = savedKey;
    await prisma?.$disconnect();
    await container?.stop();
  });

  it('WEB: created from a consumed proof (contact copied, proof linked); the proof cannot start a second request', async () => {
    const issued = await svc.issueProof({ request_id: 'rq', email: 'Guest@Example.com', request_type: 'DELETION', product: 'SIGN' });
    const consumed = await svc.consumeProof({ request_id: 'rq', token: issued.token });
    expect(consumed).toMatchObject({ kind: 'fresh', email: 'guest@example.com' });
    const r = await svc.create('sign', { request_id: 'rq', product: 'SIGN', request_type: 'DELETION', subject_kind: 'GUEST_SIGNER', channel: 'WEB', email_proof_id: issued.proof_id, actor: SYS });
    expect(r.contact_present).toBe(true);
    expect(JSON.stringify(r)).not.toContain('guest@example.com');
    expect((await svc.find('sign', { request_id: 'rq', reference: r.reference, contact_email: 'guest@example.com' })).request?.id).toBe(r.id);
    expect((await svc.find('sign', { request_id: 'rq', reference: r.reference, contact_email: 'other@example.com' })).request).toBeNull();
    await expect(svc.create('sign', { request_id: 'rq', product: 'SIGN', request_type: 'DELETION', subject_kind: 'GUEST_SIGNER', channel: 'WEB', email_proof_id: issued.proof_id, actor: SYS })).rejects.toMatchObject({ statusCode: 409 });
  });

  it('retirement: refused until SIGN_DATA_DELETED; deactivate → complete (tombstone + links removed); repeats are idempotent', async () => {
    let r = await svc.create('sign', { request_id: 'rq', product: 'SIGN', request_type: 'DELETION', subject_kind: 'ACCOUNT_HOLDER', channel: 'IN_APP', subject_user_id: user, subject_tenant_id: tenant, actor: { actor_type: 'SUBJECT', actor_id: user } });
    for (const to of ['IDENTITY_VALIDATED', 'DATA_INVENTORY', 'EXECUTING'] as const) r = await svc.transition('sign', { request_id: 'rq', id: r.id, to, actor: SYS });
    await expect(svc.retireAccount({ request_id: 'rq', id: r.id, step: 'deactivate' })).rejects.toMatchObject({ statusCode: 409 });
    await svc.recordEvent('sign', { request_id: 'rq', id: r.id, event_type: 'SIGN_DATA_DELETED', actor: SYS });
    // Production closes the tenant first (closeTenant → CLOSED) and the ROLES-1 last-owner trigger guards only
    // ACTIVE / PROVISIONED tenants; the `tenants` stub above does not write, so close it here as closeTenant would.
    await prisma.$executeRawUnsafe(`UPDATE identity."Tenant" SET status = 'CLOSED' WHERE id = '${tenant}'`);
    expect(await svc.retireAccount({ request_id: 'rq', id: r.id, step: 'deactivate' })).toEqual({ id: r.id, step: 'deactivate', memberships_deactivated: 1, users_deactivated: 1 });
    expect(await svc.retireAccount({ request_id: 'rq', id: r.id, step: 'complete', idp_retirement: 'deleted' })).toEqual({
      id: r.id,
      step: 'complete',
      email_tombstoned: 1,
      external_identities_removed: 1,
      external_identity_idps_removed: 0,
      pending_links_removed: 0,
    });
    const u = await prisma.user.findUniqueOrThrow({ where: { id: user } });
    expect(u).toMatchObject({ is_active: false, email: `retired+${user}@invalid.aramo` });
    expect(await svc.retireAccount({ request_id: 'rq', id: r.id, step: 'complete', idp_retirement: 'already_retired' })).toMatchObject({ email_tombstoned: 0, external_identities_removed: 0 });
  });
});

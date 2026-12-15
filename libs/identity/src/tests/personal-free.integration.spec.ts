import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE, AUTH_STORAGE_SIGN_IN_LINKS_MIGRATION, resolveIdentityMigrations } from '@aramo/common';
import { v7 as uuidv7 } from 'uuid';
import { InMemoryPersonalSignupRiskState, PERSONAL_PROVISIONING_STALE_MS } from '@aramo/identity-contracts';

import { PrismaService } from '../lib/prisma/prisma.service.js';
import { PersonalSignupRepository } from '../lib/personal/personal-signup.repository.js';
import { inProcessPersonalSignupSignInLinks } from '../lib/personal/in-process-signup-sign-in-links.testing.js';
import { inProcessAuthSignInLinks } from '../lib/testing-support-auth-sign-in-links.testing.js';
import { IdentityProviderPolicyService } from '../lib/identity-provider-policy.service.js';

// Aramo-Sign-Personal-Free-Launch-Directive-v1_1 (LOCKED) — the identity-side
// Personal rows on REAL PostgreSQL 17 (the full identity migration set incl.
// 20261022120000_sign_personal_free): signup → provisioned risk state (seeded through
// the port); invites; the review queue; the unbound 7-day lapse (and a bound owner
// never lapses); the signup-attempt cleanup; the pilot cap's reservation release; the
// Google pre-pin.
//
// D-7(b) (LOCKED) R-5 (S4b / S6) — the risk state is Sign's: the store reaches it through
// PERSONAL_SIGNUP_RISK_STATE, bound here to InMemoryPersonalSignupRiskState. The risk-state
// transitions (clear-review never sets phone assurance, a restriction is never shortened, close
// is final, idempotent flags) moved with the table: libs/sign/src/tests/personal-risk-state.integration.spec.ts.

const ROOT = resolve(__dirname, '../../../..');
const splitDdl = (sql: string) => sql.replace(/--[^\n]*$/gm, '').split(/;\s*\n/);
const DAY = 24 * 60 * 60 * 1000;
const OPERATOR = '01900000-0000-7000-8000-00000000e0aa';

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('Sign Personal (Free) — identity rows (real Postgres 17)', () => {
  let container: StartedPostgreSqlContainer;
  let prisma: PrismaService;
  const risk = new InMemoryPersonalSignupRiskState();
  let signups: PersonalSignupRepository;
  let n = 0;

  beforeAll(async () => {
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    prisma = new PrismaService(container.getConnectionUri());
    await prisma.$connect();
    for (const p of resolveIdentityMigrations(ROOT)) {
      for (const stmt of splitDdl(readFileSync(p, 'utf8'))) if (stmt.trim().length > 0) await prisma.$executeRawUnsafe(stmt.trim());
    }
    // D-7(b) S4b part 2 — the sign-in link tables are auth-service's (auth_storage).
    await prisma.$executeRawUnsafe('CREATE SCHEMA IF NOT EXISTS auth_storage');
    for (const stmt of splitDdl(readFileSync(resolve(ROOT, AUTH_STORAGE_SIGN_IN_LINKS_MIGRATION), 'utf8'))) if (stmt.trim().length > 0) await prisma.$executeRawUnsafe(stmt.trim());
    // D-7(b) D-5 — the store's two ports: auth-service's link count (in-process here, over auth_storage — S4b part 2) and Sign's risk state (in-memory — S4b).
    signups = new PersonalSignupRepository(prisma, inProcessPersonalSignupSignInLinks(inProcessAuthSignInLinks(prisma)), risk);
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await container?.stop();
  });

  const events = (tenant_id: string | null, event_type: string) => prisma.identityAuditEvent.findMany({ where: { tenant_id, event_type } });

  async function personalTenant(opts: { state?: 'clear' | 'review' | 'restricted' | 'closed' } = {}): Promise<string> {
    n += 1;
    const id = uuidv7();
    await prisma.tenant.create({ data: { id, name: `Person ${n} (Personal)`, kind: 'PERSONAL' } });
    if (opts.state !== undefined) risk.set(id, { state: opts.state });
    return id;
  }
  const GEO = { country: 'US', looked_up_at: '2026-10-21T12:00:00.000Z', db_version: 'GeoLite2-Country 2026-10-20T00:00:00.000Z' };

  async function signupRow(overrides: { email?: string; phone?: string; decision?: 'allow' | 'step_up' | 'review'; ip?: string; now?: Date } = {}) {
    n += 1;
    const email = overrides.email ?? `person${n}@gmail.com`;
    return signups.create({
      email,
      canonical_email: email,
      display_name: `Person ${n}`,
      phone_e164: overrides.phone ?? `+1202555${String(1000 + n).slice(-4)}`,
      declared_residence: 'US',
      ip: overrides.ip ?? '203.0.113.7',
      ip_country: 'US',
      phone_region: 'US',
      network_kind: 'residential',
      geo_evidence: GEO,
      risk_points: 0,
      risk_signals: [],
      decision: overrides.decision ?? 'allow',
      invite_id: null,
      status: 'PENDING',
      now: overrides.now ?? new Date(),
    });
  }

  async function signupInput(now: Date) {
    n += 1;
    const email = `person${n}@gmail.com`;
    return {
      email,
      canonical_email: email,
      display_name: `Person ${n}`,
      phone_e164: `+1202555${String(1000 + n).slice(-4)}`,
      declared_residence: 'US',
      ip: '203.0.113.7',
      ip_country: 'US',
      phone_region: 'US',
      network_kind: 'residential',
      geo_evidence: GEO,
      risk_points: 0,
      risk_signals: [],
      decision: 'allow' as const,
      invite_id: null,
      status: 'PENDING' as const,
      now,
    };
  }

  it('the migration created the signup tables with their CHECKs', async () => {
    await expect(
      prisma.$executeRawUnsafe(`INSERT INTO "identity"."PersonalSignupRequest" (id, email, canonical_email, display_name, phone_e164, declared_residence, decision, expires_at) VALUES ('${uuidv7()}', 'a@gmail.com', 'a@gmail.com', 'A', '+12025550100', 'US', 'maybe', now())`),
    ).rejects.toThrow();
  });

  it('completeProvisioning opens the risk state from the decision, consumes the invite and audits — all at once', async () => {
    const now = new Date();
    const email = `invited${++n}@gmail.com`;
    const invite = await signups.issueInvite(email, OPERATOR, now);
    expect(invite.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(await events(null, 'identity.personal.invite.issued')).toEqual(expect.arrayContaining([expect.objectContaining({ subject_id: invite.id, actor_id: OPERATOR })]));
    expect(JSON.stringify(await prisma.personalSignupInvite.findUnique({ where: { id: invite.id } }))).not.toContain(invite.code);
    expect(await signups.findValidInvite(invite.code, email, now)).toEqual({ id: invite.id });
    expect(await signups.findValidInvite(invite.code, 'other@gmail.com', now)).toBeNull();
    expect(await signups.findValidInvite(invite.code, email, new Date(now.getTime() + 8 * DAY))).toBeNull();

    const row = await signups.create({ ...(await baseFor(email)), decision: 'step_up', invite_id: invite.id, status: 'PENDING', now });
    await signups.markEmailVerified(row.id, now);
    expect(await signups.claimForProvisioning(row.id, { documents: [], ip: '203.0.113.7', at: now })).toBe(true);
    expect(await signups.claimForProvisioning(row.id, { documents: [], ip: '203.0.113.7', at: now })).toBe(false);
    const t = await personalTenant();
    const user = uuidv7();
    await prisma.user.create({ data: { id: user, email, tenant_id: t } });
    // Sign Catalog v2 §4.3 — no PROVISIONED signup yet: no declared residence.
    expect(await signups.declaredResidenceOf(t)).toBeNull();
    await signups.completeProvisioning({ id: row.id, tenant_id: t, owner_user_id: user, now, sms_available: false });
    expect(await signups.declaredResidenceOf(t)).toBe('IN'); // this fixture is an India signup
    expect(await signups.declaredResidenceOf(uuidv7())).toBeNull();
    // PERSONAL-NO-SMS-1 (LOCKED) NS-5 — a step_up decision without SMS opens clear (young-account limits apply at send).
    expect(risk.stateOf(t)).toMatchObject({ state: 'clear', step_up_required: false, phone_verified_at: null, reason: null });
    expect(await signups.findValidInvite(invite.code, email, now)).toBeNull();
    const prov = await events(t, 'identity.personal.signup.provisioned');
    expect(prov).toHaveLength(1);
    expect(prov[0]!.event_payload).toMatchObject({ reason: null, geo: { country: 'IN', looked_up_at: GEO.looked_up_at, db_version: GEO.db_version } });
    // NS-5 — a clear account is not in the operator's review queue.
    expect((await signups.reviewQueue()).items.find((i) => i.tenant_id === t)).toBeUndefined();
    expect(await signups.activePersonalTenantCount()).toBeGreaterThanOrEqual(1);
  });

  async function baseFor(email: string) {
    return {
      email,
      canonical_email: email,
      display_name: 'Invited Person',
      phone_e164: '+919876543210',
      declared_residence: 'IN',
      ip: '198.51.100.4',
      ip_country: 'IN',
      phone_region: 'IN',
      network_kind: 'residential',
      geo_evidence: { ...GEO, country: 'IN' },
      risk_points: 30,
      risk_signals: [],
    };
  }

  it('duplicate signals: Gmail alias of an existing User; phone held by another account; per-IP count', async () => {
    const t = await personalTenant({ state: 'clear' });
    await prisma.user.create({ data: { id: uuidv7(), email: 'jane.doe+old@gmail.com', tenant_id: t } });
    expect(await signups.gmailAliasOfExisting('janedoe@gmail.com', 'janedoe@gmail.com')).toBe(true);
    expect(await signups.gmailAliasOfExisting('nobody@gmail.com', 'nobody@gmail.com')).toBe(false);
    // UAT SUP-13 — the existing account's address, for the dot / +tag variant only.
    expect(await signups.gmailAliasUserEmails('janedoe@gmail.com', 'janedoe@gmail.com')).toEqual(['jane.doe+old@gmail.com']);
    expect(await signups.gmailAliasUserEmails('janedoe@gmail.com', 'jane.doe+old@gmail.com')).toEqual([]);
    expect(await signups.gmailAliasUserEmails('jane@outlook.com', 'jane@outlook.com')).toEqual([]);
    risk.set(t, { phone_e164: '+12025550999' });
    expect(await signups.phoneUsedByAnother('+12025550999', 'x@gmail.com')).toBe(true);
    expect(await signups.phoneUsedByAnother('+12025550998', 'x@gmail.com')).toBe(false);
    const ip = '192.0.2.200';
    await signupRow({ ip });
    await signupRow({ ip });
    expect(await signups.countByIpSince(ip, new Date(Date.now() - DAY))).toBe(2);
  });

  it('the 7-day unbound lapse soft-disables the tenant (audited); a bound owner or a fresh signup never lapses', async () => {
    const now = new Date();
    const old = new Date(now.getTime() - 8 * DAY);
    const make = async (provisioned_at: Date) => {
      const row = await signupRow({ now: provisioned_at });
      await signups.markEmailVerified(row.id, provisioned_at);
      await signups.claimForProvisioning(row.id, { documents: [], ip: null, at: provisioned_at });
      const t = await personalTenant();
      const user = uuidv7();
      await prisma.user.create({ data: { id: user, email: row.email, tenant_id: t } });
      await signups.completeProvisioning({ id: row.id, tenant_id: t, owner_user_id: user, now: provisioned_at });
      return { row, t, user };
    };
    const unbound = await make(old);
    const bound = await make(old);
    await prisma.$executeRawUnsafe(`INSERT INTO auth_storage."ExternalIdentity" (id, provider, provider_subject, user_id, updated_at) VALUES ($1::uuid, 'cognito', $2, $3::uuid, now())`, uuidv7(), `sub-${uuidv7()}`, bound.user);
    const fresh = await make(new Date(now.getTime() - 2 * DAY));

    expect(await signups.lapseUnbound(now)).toBe(1);
    expect(await signups.lapseUnbound(now)).toBe(0);
    expect((await prisma.tenant.findUnique({ where: { id: unbound.t } }))?.is_active).toBe(false);
    expect((await signups.findById(unbound.row.id))?.status).toBe('LAPSED');
    expect(await events(unbound.t, 'identity.personal.signup.lapsed')).toHaveLength(1);
    for (const kept of [bound, fresh]) {
      expect((await prisma.tenant.findUnique({ where: { id: kept.t } }))?.is_active).toBe(true);
      expect((await signups.findById(kept.row.id))?.status).toBe('PROVISIONED');
    }
  });

  it('attempt cleanup: abandoned attempts go 3 days after expiry, refused after 180 days, in one run (audited, counts only); bound, accepted, in-flight and invite-used rows are kept; idempotent', async () => {
    // A clock long before every other row in this database keeps the counts exact.
    const now = new Date('2020-01-10T12:00:00.000Z');
    const MIN = 60_000;
    const abandoned_cutoff = new Date(now.getTime() - 3 * DAY);
    const refused_cutoff = new Date(now.getTime() - 180 * DAY);
    // An attempt expires 24 h after it starts (PERSONAL_SIGNUP_TTL_MS).
    const startedToExpireAt = (expires: Date) => new Date(expires.getTime() - DAY);
    const over = startedToExpireAt(new Date(abandoned_cutoff.getTime() - MIN));
    const verified = async (at: Date) => {
      const r = await signupRow({ now: at });
      await signups.markEmailVerified(r.id, at);
      return r;
    };
    const refusedAt = async (at: Date) => signups.create({ ...(await signupInput(at)), status: 'REFUSED', decision: 'refuse' });

    // Rule (a) — deleted.
    const pendingOver = await signupRow({ now: over });
    const pendingAtCutoff = await signupRow({ now: startedToExpireAt(abandoned_cutoff) });
    const verifiedOver = await verified(over);
    const failedUnaccepted = await verified(over);
    await prisma.personalSignupRequest.update({ where: { id: failedUnaccepted.id }, data: { status: 'FAILED', failure_code: 'x' } });
    // Rule (a) — kept.
    const pendingUnder = await signupRow({ now: startedToExpireAt(new Date(abandoned_cutoff.getTime() + MIN)) });
    const failedAccepted = await verified(over);
    await signups.claimForProvisioning(failedAccepted.id, { documents: [], ip: null, at: over });
    await signups.markFailed(failedAccepted.id, 'provisioning_failed', over);
    const verifiedAccepted = await verified(over);
    await prisma.personalSignupRequest.update({ where: { id: verifiedAccepted.id }, data: { accepted_at: over } });
    const provisioning = await verified(over);
    await signups.claimForProvisioning(provisioning.id, { documents: [], ip: null, at: over });
    const bind = async (r: { id: string; email: string }) => {
      await signups.claimForProvisioning(r.id, { documents: [], ip: null, at: over });
      const t = await personalTenant();
      const user = uuidv7();
      await prisma.user.create({ data: { id: user, email: r.email, tenant_id: t } });
      await signups.completeProvisioning({ id: r.id, tenant_id: t, owner_user_id: user, now: over });
    };
    const provisioned = await verified(over);
    await bind(provisioned);
    const lapsed = await verified(over);
    await bind(lapsed);
    await prisma.personalSignupRequest.update({ where: { id: lapsed.id }, data: { status: 'LAPSED' } });
    const inviteUsed = await signupRow({ now: over });
    const inv = await signups.issueInvite(`invite${++n}@gmail.com`, OPERATOR, over);
    await prisma.personalSignupInvite.update({ where: { id: inv.id }, data: { used_at: over, used_by_signup_id: inviteUsed.id } });
    // Rule (b) — a refusal is evidence: kept at 179 days (and at 4 days, though long expired), deleted at 180 and 181.
    const refused179 = await refusedAt(new Date(now.getTime() - 179 * DAY));
    const refused4 = await refusedAt(new Date(now.getTime() - 4 * DAY));
    const refused180 = await refusedAt(refused_cutoff);
    const refused181 = await refusedAt(new Date(now.getTime() - 181 * DAY));

    const purged = () => prisma.identityAuditEvent.findMany({ where: { tenant_id: null, event_type: 'identity.personal.signup.attempts_purged' }, orderBy: { created_at: 'desc' } });
    const before = (await purged()).length;
    expect(await signups.purgeExpiredAttempts(now)).toEqual({ abandoned: 4, refused: 2, abandoned_cutoff, refused_cutoff });
    for (const gone of [pendingOver, pendingAtCutoff, verifiedOver, failedUnaccepted, refused180, refused181]) expect(await signups.findById(gone.id)).toBeNull();
    const kept = { pendingUnder, failedAccepted, verifiedAccepted, provisioning, provisioned, lapsed, inviteUsed, refused179, refused4 };
    for (const r of Object.values(kept)) expect(await signups.findById(r.id)).not.toBeNull();
    expect((await signups.findById(failedAccepted.id))?.status).toBe('FAILED');
    expect((await signups.findById(provisioning.id))?.status).toBe('PROVISIONING');
    expect((await signups.findById(provisioned.id))?.status).toBe('PROVISIONED');
    expect((await signups.findById(lapsed.id))?.status).toBe('LAPSED');

    const ev = await purged();
    expect(ev).toHaveLength(before + 1);
    expect(ev[0]).toMatchObject({
      actor_id: null,
      actor_type: 'system',
      event_payload: {
        abandoned: 4,
        refused: 2,
        abandoned_cutoff: abandoned_cutoff.toISOString(),
        refused_cutoff: refused_cutoff.toISOString(),
        abandoned_days: 3,
        refused_days: 180,
      },
    });
    // Counts only: no email, phone or address in the audit payload.
    expect(JSON.stringify(ev[0]!.event_payload)).not.toMatch(/@|\+1202|203\.0\.113/);

    // Idempotent: a re-run deletes nothing and writes no audit event.
    expect(await signups.purgeExpiredAttempts(now)).toEqual({ abandoned: 0, refused: 0, abandoned_cutoff, refused_cutoff });
    expect(await purged()).toHaveLength(before + 1);
    // Two minutes later only the attempt just under the boundary goes; nothing else moves.
    expect(await signups.purgeExpiredAttempts(new Date(now.getTime() + 2 * MIN))).toMatchObject({ abandoned: 1, refused: 0 });
    expect(await signups.findById(pendingUnder.id)).toBeNull();
    for (const r of Object.values(kept).filter((r) => r !== pendingUnder)) expect(await signups.findById(r.id)).not.toBeNull();
  });

  // ── pilot cap (A1-8: atomic reservation with expiry / release) ─────────────
  describe('pilot cap', () => {
    // The open count every cap below is relative to (other tests leave rows behind).
    async function occupied(now: Date): Promise<number> {
      const live = await prisma.personalSignupRequest.count({
        where: { status: 'PROVISIONING', updated_at: { gt: new Date(now.getTime() - PERSONAL_PROVISIONING_STALE_MS) }, expires_at: { gt: now } },
      });
      return (await signups.activePersonalTenantCount()) + live;
    }
    const accepted = (at: Date) => ({ documents: [], ip: null, at });
    async function verifiedNow(now: Date) {
      const r = await signupRow({ now });
      await signups.markEmailVerified(r.id, now);
      return r;
    }
    async function provisionedTenant(now: Date): Promise<string> {
      const r = await verifiedNow(now);
      await signups.claimForProvisioning(r.id, accepted(now));
      const t = await personalTenant();
      const user = uuidv7();
      await prisma.user.create({ data: { id: user, email: r.email, tenant_id: t } });
      await signups.completeProvisioning({ id: r.id, tenant_id: t, owner_user_id: user, now });
      return t;
    }

    it('an account closed by its owner or an operator (risk state closed) frees its slot', async () => {
      const now = new Date();
      const t = await provisionedTenant(now);
      const cap = await occupied(now);
      const next = await verifiedNow(now);
      expect(await signups.claimForProvisioningWithinCap(next.id, accepted(now), cap)).toBe('full');
      // Sign closed it (owner or operator): the port reports the tenant closed.
      risk.set(t, { state: 'closed', reason: 'owner_closed' });
      expect((await prisma.tenant.findUnique({ where: { id: t } }))?.status).not.toBe('CLOSED');
      expect(await occupied(now)).toBe(cap - 1);
      expect(await signups.claimForProvisioningWithinCap(next.id, accepted(now), cap)).toBe('claimed');
      await signups.markFailed(next.id, 'test_release', now);
    });

    it('a stale reservation (PROVISIONING older than the stale window) frees its slot; a fresh one still blocks; an expired one frees it', async () => {
      const now = new Date();
      const held = await verifiedNow(now);
      expect(await signups.claimForProvisioningWithinCap(held.id, accepted(now), (await occupied(now)) + 1)).toBe('claimed');
      const cap = await occupied(now);
      const next = await verifiedNow(now);
      // Fresh (just under the stale window): blocks.
      await prisma.personalSignupRequest.update({ where: { id: held.id }, data: { updated_at: new Date(now.getTime() - PERSONAL_PROVISIONING_STALE_MS + 1000) } });
      expect(await signups.claimForProvisioningWithinCap(next.id, accepted(now), cap)).toBe('full');
      // Stale (at / past the window): released.
      await prisma.personalSignupRequest.update({ where: { id: held.id }, data: { updated_at: new Date(now.getTime() - PERSONAL_PROVISIONING_STALE_MS) } });
      expect(await signups.claimForProvisioningWithinCap(next.id, accepted(now), cap)).toBe('claimed');
      await signups.markFailed(next.id, 'test_release', now);
      // Fresh again but its attempt expired: released.
      await prisma.personalSignupRequest.update({ where: { id: held.id }, data: { updated_at: now, expires_at: now } });
      expect(await signups.claimForProvisioningWithinCap(next.id, accepted(now), cap)).toBe('claimed');
      await signups.markFailed(next.id, 'test_release', now);
      await signups.markFailed(held.id, 'test_release', now);
    });

    it('two concurrent claims at cap-1 still serialize: exactly one is claimed', async () => {
      const now = new Date();
      const a = await verifiedNow(now);
      const b = await verifiedNow(now);
      const cap = (await occupied(now)) + 1;
      const outcomes = (await Promise.all([a, b].map((r) => signups.claimForProvisioningWithinCap(r.id, accepted(now), cap)))).sort();
      expect(outcomes).toEqual(['claimed', 'full']);
      for (const r of [a, b]) await signups.markFailed(r.id, 'test_release', now);
    });
  });

  it('Google pre-pin: the enforced cohort is pinned to google before any sign-in', async () => {
    const t = await personalTenant();
    const idp = new IdentityProviderPolicyService(prisma);
    await idp.enrollEnforcedTenantPinned(t, 'google');
    await idp.enrollEnforcedTenantPinned(t, 'microsoft');
    expect(await idp.policyOf(t)).toEqual({ enforced: true, pin: 'google', kind: 'PERSONAL' });
  });
});

import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE } from '@aramo/common';
import { Client } from 'pg';
import { DisabledSmsAdapter, LogSmsAdapter } from '@aramo/identity-contracts';
import { v7 as uuidv7 } from 'uuid';

import { PrismaService } from '../lib/prisma/prisma.service.js';
import { PersonalRiskService, type PersonalRiskAudit, type PersonalRiskAuditEvent } from '../lib/personal/personal-risk.service.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-5 (S4b / S6) — the Personal risk state's
// transitions on REAL Postgres, now that the table and its one service are Sign's. MOVED from
// libs/identity/src/tests/personal-free.integration.spec.ts (Aramo-Sign-Personal-Free-Launch-Directive-v1_1
// LOCKED §6.3–§6.6): clear-review NEVER sets phone assurance; SMS-unavailable review lifts the phone step; a
// restriction is never shortened; close is final; step-up / review flags are idempotent. The organization
// audit events go through PERSONAL_RISK_AUDIT (org-service's audit-events command in production); here an
// in-memory recorder stands for it, so each assertion reads the event the service handed over.

const ROOT = resolve(__dirname, '../../../..');
const DAY = 24 * 60 * 60 * 1000;
const OPERATOR = '01900000-0000-7000-8000-00000000e0aa';

// The sign schema is self-contained (tenant ids are opaque UUIDs, no cross-schema FK): its own migrations only.
function signMigrations(): string[] {
  const dir = resolve(ROOT, 'libs/sign/prisma/migrations');
  return readdirSync(dir).filter((n) => /^\d/.test(n)).sort().map((n) => resolve(dir, n, 'migration.sql'));
}

class RecordedRiskAudit implements PersonalRiskAudit {
  readonly events: PersonalRiskAuditEvent[] = [];
  async record(event: PersonalRiskAuditEvent): Promise<void> {
    this.events.push(event);
  }
}

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('Sign Personal (Free) — the Sign risk state (real Postgres 17)', () => {
  let container: StartedPostgreSqlContainer;
  let prisma: PrismaService;
  const audit = new RecordedRiskAudit();
  // `risk` = SMS configured (phone codes can be sent); `riskNoSms` = SMS unavailable
  // (the production default until a provider is approved).
  let risk: PersonalRiskService;
  let riskNoSms: PersonalRiskService;

  beforeAll(async () => {
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    const db = new Client({ connectionString: container.getConnectionUri() });
    await db.connect();
    for (const m of signMigrations()) await db.query(readFileSync(m, 'utf8'));
    await db.end();
    prisma = new PrismaService(container.getConnectionUri());
    await prisma.$connect();
    risk = new PersonalRiskService(prisma, audit, new LogSmsAdapter());
    riskNoSms = new PersonalRiskService(prisma, audit, new DisabledSmsAdapter());
  }, 240_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await container?.stop();
  });

  const events = (tenant_id: string, event_type: string) => audit.events.filter((e) => e.tenant_id === tenant_id && e.event_type === event_type);

  /** A Personal tenant id with (optionally) its Sign risk row — the table has no cross-schema FK. */
  async function personalTenant(opts: { state?: string; step_up?: boolean; created_at?: Date } = {}): Promise<string> {
    const id = uuidv7();
    if (opts.state !== undefined) {
      await prisma.tenantRiskState.create({
        data: { tenant_id: id, state: opts.state, step_up_required: opts.step_up ?? false, ...(opts.created_at === undefined ? {} : { created_at: opts.created_at }) },
      });
    }
    return id;
  }

  it('the Sign table keeps its CHECKs', async () => {
    const t = await personalTenant();
    await expect(prisma.tenantRiskState.create({ data: { tenant_id: t, state: 'nonsense' } })).rejects.toThrow();
  });

  it('review → clear (approve) is audited and NEVER sets phone_verified_at', async () => {
    const t = await personalTenant({ state: 'review', step_up: true });
    const v = await risk.clearReview(t, OPERATOR, 'looks fine');
    expect(v).toMatchObject({ state: 'clear', step_up_required: true, phone_verified_at: null, decided_by: OPERATOR });
    expect(await risk.phoneVerified(t)).toBe(false);
    expect((await risk.assertPersonalSendAllowed(t, { ip_country: 'US', now: new Date() }))).toEqual({ ok: false, reason: 'phone_verification_required', location: 'inside' });
    expect(v.step_up_cleared_by).toBeNull();
    const ev = events(t, 'identity.personal.risk.review_cleared');
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ actor_id: OPERATOR, subject_id: t, payload: expect.objectContaining({ step_up_cleared: false }) });
    await expect(risk.clearReview(t, OPERATOR)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('SMS unavailable: clearing review lifts the phone step (step_up_cleared_by review, audited) — phone_verified_at stays NULL', async () => {
    const t = await personalTenant({ state: 'review', step_up: true, created_at: new Date(Date.now() - 30 * DAY) });
    const v = await riskNoSms.clearReview(t, OPERATOR, 'reviewed; SMS unavailable');
    expect(v).toMatchObject({ state: 'clear', step_up_required: false, step_up_cleared_by: 'review', phone_verified_at: null, decided_by: OPERATOR });
    expect(await riskNoSms.phoneVerified(t)).toBe(false);
    expect(await riskNoSms.assertPersonalSendAllowed(t, { ip_country: 'US', now: new Date() })).toEqual({ ok: true, location: 'inside' });
    const ev = events(t, 'identity.personal.risk.review_cleared');
    expect(ev).toHaveLength(1);
    expect(ev[0]!.payload).toMatchObject({ step_up_cleared: true, step_up_cleared_by: 'review', phone_verified: false, sms_available: false });
    // The column only ever holds 'review'.
    await expect(prisma.tenantRiskState.update({ where: { tenant_id: t }, data: { step_up_cleared_by: 'phone' } })).rejects.toThrow();
  });

  it('SMS unavailable: a send-time step-up routes the account to review (step_up_phone_unavailable)', async () => {
    const t = await personalTenant({ state: 'clear' });
    const v = await riskNoSms.requireStepUp(t, 'young_account_pdf_links');
    expect(v).toMatchObject({ state: 'review', step_up_required: true, reason: 'step_up_phone_unavailable', phone_verified_at: null });
    expect(events(t, 'identity.personal.risk.step_up_required')).toHaveLength(1);
    const flagged = events(t, 'identity.personal.risk.review_flagged');
    expect(flagged).toHaveLength(1);
    expect(flagged[0]!.payload).toMatchObject({ reason: 'step_up_phone_unavailable', step_up_reason: 'young_account_pdf_links' });
  });

  it('send location: outside / UNKNOWN is allowed + audited with geo evidence on an established account; flagged for review on a young one', async () => {
    const now = new Date();
    const geoGB = { country: 'GB', looked_up_at: now.toISOString(), db_version: 'GeoLite2-Country 2026-10-20T00:00:00.000Z' };
    const established = await personalTenant({ state: 'clear', created_at: new Date(now.getTime() - 30 * DAY) });
    expect(await risk.assertPersonalSendAllowed(established, { ip_country: 'GB', now, geo: geoGB })).toEqual({ ok: true, location: 'outside' });
    expect(await risk.assertPersonalSendAllowed(established, { ip_country: null, now })).toEqual({ ok: true, location: 'unknown' });
    const sig = events(established, 'identity.personal.risk.send_location_signal');
    expect(sig.map((e) => e.payload)).toEqual([
      expect.objectContaining({ location: 'outside', outcome: 'allowed', geo: geoGB }),
      expect.objectContaining({ location: 'unknown', outcome: 'allowed', geo: expect.objectContaining({ country: null, db_version: null }) }),
    ]);
    expect((await risk.riskStateOf(established))?.state).toBe('clear');
    // Inside: no location signal is written.
    await risk.assertPersonalSendAllowed(established, { ip_country: 'US', now });
    expect(events(established, 'identity.personal.risk.send_location_signal')).toHaveLength(2);

    const young = await personalTenant({ state: 'clear' });
    expect(await risk.assertPersonalSendAllowed(young, { ip_country: 'GB', now, geo: geoGB })).toMatchObject({ ok: false, reason: 'personal_review_pending', flag_review: 'send_location_outside' });
    expect(await risk.riskStateOf(young)).toMatchObject({ state: 'review', reason: 'send_location_outside' });
    const flagged = events(young, 'identity.personal.risk.review_flagged');
    expect(flagged[0]!.payload).toMatchObject({ reason: 'send_location_outside', geo: geoGB, location: 'outside' });
    expect((events(young, 'identity.personal.risk.send_location_signal'))[0]!.payload).toMatchObject({ outcome: 'flagged_for_review', refusal: 'personal_review_pending', geo: geoGB });
  });

  it('only a phone code check sets phone assurance; it satisfies the step-up', async () => {
    const t = await personalTenant({ state: 'clear', step_up: true });
    await risk.markPhoneVerified(t, '+12025550111');
    expect(await risk.phoneVerified(t)).toBe(true);
    expect(await risk.assertPersonalSendAllowed(t, { ip_country: 'US', now: new Date() })).toEqual({ ok: true, location: 'inside' });
    expect(events(t, 'identity.personal.risk.phone_verified')).toHaveLength(1);
  });

  it('a temporary pause expires by itself; it never shortens a longer / indefinite restriction; reinstate is audited', async () => {
    const now = new Date();
    const t = await personalTenant({ state: 'clear' });
    await risk.restrict(t, 'abuse_reports', new Date(now.getTime() + 72 * 3600_000), null, now);
    expect(await risk.assertPersonalSendAllowed(t, { ip_country: 'US', now })).toEqual({ ok: false, reason: 'personal_restricted' });
    expect(await risk.assertPersonalSendAllowed(t, { ip_country: 'US', now: new Date(now.getTime() + 73 * 3600_000) })).toEqual({ ok: true, location: 'inside' });
    // Operator confirms (indefinite); a later automatic pause does not shorten it.
    await risk.restrict(t, 'confirmed', null, OPERATOR, now);
    const after = await risk.restrict(t, 'abuse_reports', new Date(now.getTime() + 3600_000), null, now);
    expect(after.restricted_until).toBeNull();
    expect(events(t, 'identity.personal.risk.restricted')).toHaveLength(3);
    const back = await risk.reinstate(t, OPERATOR, 'appeal upheld');
    expect(back).toMatchObject({ state: 'clear', restricted_until: null });
    expect(events(t, 'identity.personal.risk.reinstated')).toHaveLength(1);
  });

  it('a temporary pause over a pending review never erases the review; clearing the review keeps the pause', async () => {
    const now = new Date();
    const t = await personalTenant({ state: 'review' });
    const r = await risk.restrict(t, 'abuse_reports', new Date(now.getTime() + 72 * 3600_000), null, now);
    expect(r).toMatchObject({ state: 'restricted', review_pending: true });
    const later = new Date(now.getTime() + 73 * 3600_000);
    expect(await risk.assertPersonalSendAllowed(t, { ip_country: 'US', now: later })).toEqual({ ok: false, reason: 'personal_review_pending' });
    // A review flagged during a pause is recorded as owed, not dropped.
    const t2 = await personalTenant({ state: 'clear' });
    await risk.restrict(t2, 'abuse_reports', new Date(now.getTime() + 3600_000), null, now);
    expect(await risk.flagForReview(t2, 'impersonation_wording')).toMatchObject({ state: 'restricted', review_pending: true });
    // Clearing the owed review keeps the restriction; once it lapses, sending resumes.
    const cleared = await risk.clearReview(t, OPERATOR, 'reviewed');
    expect(cleared).toMatchObject({ state: 'restricted', review_pending: false });
    expect(cleared.phone_verified_at).toBeNull();
    expect(await risk.assertPersonalSendAllowed(t, { ip_country: 'US', now: later })).toEqual({ ok: true, location: 'inside' });
  });

  it('close is final for sends; restrict leaves a closed account closed', async () => {
    const t = await personalTenant({ state: 'review' });
    await risk.close(t, OPERATOR, 'fraud');
    expect((await risk.restrict(t, 'abuse_reports', null)).state).toBe('closed');
    expect(await risk.assertPersonalSendAllowed(t, { ip_country: 'US', now: new Date() })).toEqual({ ok: false, reason: 'personal_restricted' });
    await expect(risk.reinstate(t, OPERATOR)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('young-account checks: step-up and review flags are idempotent and audited', async () => {
    const t = await personalTenant({ state: 'clear' });
    await risk.requireStepUp(t, 'first_send_many_recipients');
    await risk.requireStepUp(t, 'again');
    expect(events(t, 'identity.personal.risk.step_up_required')).toHaveLength(1);
    await risk.flagForReview(t, 'lure_wording');
    await risk.flagForReview(t, 'again');
    expect((await risk.riskStateOf(t))?.state).toBe('review');
    expect(events(t, 'identity.personal.risk.review_flagged')).toHaveLength(1);
    const none = await personalTenant();
    await expect(risk.requireStepUp(none, 'x')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await risk.assertPersonalSendAllowed(none, { ip_country: 'US', now: new Date() })).toEqual({ ok: false, reason: 'personal_review_pending' });
  });

});

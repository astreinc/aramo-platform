import { resolve } from 'node:path';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Test, type TestingModule } from '@nestjs/testing';
import { APP_FILTER } from '@nestjs/core';
import { Global, Module, ValidationPipe, type INestApplication } from '@nestjs/common';
import { SignJWT, importPKCS8 } from 'jose';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ARAMO_POSTGRES_TEST_IMAGE,
  AramoError,
  AramoExceptionFilter,
  CommonModule,
  RequestIdMiddleware,
  applySignupTestSchema,
} from '@aramo/common';
import { AuthModule, EFFECTIVE_AUTHORIZATION_RESOLVER, PLATFORM_TENANT_SENTINEL_ID } from '@aramo/auth';
import { AuthorizationModule } from '@aramo/authorization';
import { IdentityCoreModule, PrismaService as IdentityPrismaService, inProcessOrgPlatformConsoleProvider } from '@aramo/identity';
import { InMemorySignPersonalRisk, PERSONAL_SIGNUP_RISK_STATE, personalSignupRiskStateFrom } from '@aramo/identity-contracts';
import { AbuseReportService } from '@aramo/sign';

import { PlatformPersonalController } from '../app/platform/platform-personal.controller.js';
import { SIGN_PERSONAL_RISK } from '../app/platform/sign-personal-risk.module.js';

import { ConfigurableAuthzResolver } from './support/configurable-authz-resolver.js';
import { generateTestKeyPair } from './test-keys.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED D-5 (a) — the Sign signup moved to
// org-service (apps/org-service/src/tests/personal-signup.integration.spec.ts covers the signup flow);
// the operator's Personal surface STAYS in platform-admin. This spec pins those routes' guard, mapping and
// refusals on REAL Postgres 17 (Aramo-Sign-Personal-Free-Launch-Directive-v1_1 §6.5 / §10): the review
// queue's review_clears_phone_step / phone_verification_available, clear-review with and without SMS (PO
// "Review replaces phone"), restrict / reinstate / close audited, a non-personal tenant 404, tenant tokens
// 403, abuse reports (§6.4; the sign schema is not loaded — libs/sign covers AbuseReportService against
// Postgres) and the invite route's refusals.
//
// D-7(b) (LOCKED) R-5 (S4b / S6) — the risk state is Sign's: the routes reach it through SIGN_PERSONAL_RISK
// (sign-service's /internal/sign/personal-risk/* in production), bound here to InMemorySignPersonalRisk. A
// Personal account = a Tenant kind PERSONAL row + its Sign risk state in the fake. The fake's actions list
// stands for the audit events Sign records; the transitions themselves are Sign's
// (libs/sign/src/tests/personal-risk-state.integration.spec.ts).

const ROOT = resolve(__dirname, '../../../..');

let smsAvailable = false;
const signRisk = new InMemorySignPersonalRisk({
  smsAvailable: () => smsAvailable,
  refuse: (reason) => new AramoError('VALIDATION_ERROR', 'Refused by Sign', 400, { requestId: 'sign', details: { reason } }),
});

@Global()
@Module({
  providers: [
    { provide: SIGN_PERSONAL_RISK, useValue: signRisk },
    { provide: PERSONAL_SIGNUP_RISK_STATE, useValue: personalSignupRiskStateFrom(signRisk) },
  ],
  exports: [SIGN_PERSONAL_RISK, PERSONAL_SIGNUP_RISK_STATE],
})
class InMemorySignRiskModule {}

const authz = new ConfigurableAuthzResolver();

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('platform-admin — Sign Personal operator surface (real Postgres 17)', () => {
  let container: StartedPostgreSqlContainer;
  let app: INestApplication;
  let db: IdentityPrismaService;
  let privatePem: string;
  const saved = { ...process.env };
  const OPERATOR = uuidv7();

  const REPORT = {
    id: uuidv7(),
    envelope_id: uuidv7(),
    signer_id: uuidv7(),
    reason: 'phishing',
    note: 'asked for a bank login',
    reporter_domain: 'gmail.com',
    severity: 1,
    independence: 1,
    credibility: 1,
    weight: 1,
    triggered_restriction: false,
    outcome: 'OPEN',
    outcome_reason: null,
    decided_by: null,
    decided_at: null,
    created_at: new Date('2026-10-21T00:00:00Z'),
  };
  const queueTenant = { id: '' };
  const reportsStub = {
    listForTenant: vi.fn(async () => [REPORT]),
    listQueue: vi.fn(async () => [{ ...REPORT, tenant_id: queueTenant.id }, { ...REPORT, id: uuidv7(), tenant_id: uuidv7() }]),
    decide: vi.fn(async (a: { report_id: string; outcome: string; reason: string }) =>
      a.report_id === REPORT.id ? { ...REPORT, outcome: a.outcome, outcome_reason: a.reason, decided_at: new Date('2026-10-21T01:00:00Z') } : null,
    ),
  };

  beforeAll(async () => {
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    const url = container.getConnectionUri();
    const setup = new IdentityPrismaService(url);
    await setup.$connect();
    const { Client } = await import('pg');
    const sql = new Client({ connectionString: url });
    await sql.connect();
    await applySignupTestSchema(ROOT, { statement: (q) => setup.$executeRawUnsafe(q), file: (q) => sql.query(q) });
    await sql.end();
    await setup.$disconnect();

    const keys = generateTestKeyPair();
    privatePem = keys.privatePem;
    Object.assign(process.env, { DATABASE_URL: url, AUTH_AUDIENCE: 'aramo-personal-operator-test', AUTH_PUBLIC_KEY: keys.publicPem });
    db = new IdentityPrismaService(url);
    await db.$connect();

    const module: TestingModule = await Test.createTestingModule({
      imports: [CommonModule, AuthModule, AuthorizationModule, InMemorySignRiskModule, IdentityCoreModule],
      controllers: [PlatformPersonalController],
      providers: [
        { provide: EFFECTIVE_AUTHORIZATION_RESOLVER, useValue: authz },
        { provide: AbuseReportService, useValue: reportsStub },
        { provide: APP_FILTER, useClass: AramoExceptionFilter },
        // D-7(b) (LOCKED) R-3 — the queue's organization evidence, the senders and the pilot invite are org-service's
        // console contract; in-process here (one database; the identity signup store reads the in-memory risk states).
        inProcessOrgPlatformConsoleProvider(),
      ],
    }).compile();
    app = module.createNestApplication();
    app.use((req: never, res: never, next: () => void) => new RequestIdMiddleware().use(req, res, next));
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    await container?.stop();
    process.env = saved;
  }, 60_000);

  beforeEach(() => {
    delete process.env['SIGN_PERSONAL_PILOT_CAP'];
    smsAvailable = false;
  });

  const http = () => request(app.getHttpServer());
  async function jwt(scopes: string[], consumer_type = 'platform'): Promise<string> {
    const key = await importPKCS8(privatePem, 'RS256');
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ consumer_type, actor_kind: 'user', tenant_id: PLATFORM_TENANT_SENTINEL_ID, authz_version: authz.grant(PLATFORM_TENANT_SENTINEL_ID, OPERATOR, scopes) })
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuer('Aramo Core Auth')
      .setAudience('aramo-personal-operator-test')
      .setSubject(OPERATOR)
      .setIssuedAt(now)
      .setExpirationTime(now + 900)
      .sign(key);
  }
  const op = async () => `Bearer ${await jwt(['platform:tenant:lifecycle:manage'])}`;
  const reason = (r: request.Response) => (r.body as { error?: { details?: { reason?: string } } }).error?.details?.reason;

  /** A Personal account as a signup leaves it: a PERSONAL tenant + its risk state. */
  async function personalTenant(risk: { state: 'clear' | 'review' | 'restricted' | 'closed'; step_up_required?: boolean; reason?: string | null } = { state: 'clear' }): Promise<string> {
    const id = uuidv7();
    await db.tenant.create({ data: { id, name: `Personal ${id}`, kind: 'PERSONAL' } });
    signRisk.put(id, { state: risk.state, step_up_required: risk.step_up_required ?? false, reason: risk.reason ?? null });
    return id;
  }
  const acted = (tenant_id: string, action: string) => signRisk.actions.filter((a) => a.tenant_id === tenant_id && a.action === action);

  it('review queue + clear-review with SMS unavailable: the item says review clears the phone step, and clearing lifts it without phone assurance (audited)', async () => {
    const t = await personalTenant({ state: 'review', step_up_required: true, reason: 'step_up_phone_unavailable' });
    const auth = await op();
    const queue = await http().get('/platform/personal-review').set('Authorization', auth);
    expect(queue.status).toBe(200);
    expect(queue.body.phone_verification_available).toBe(false);
    expect(queue.body.items.find((i: { tenant_id: string }) => i.tenant_id === t)).toMatchObject({ state: 'review', reason: 'step_up_phone_unavailable', review_clears_phone_step: true, step_up_cleared_by: null });
    const cleared = await http().post(`/platform/tenants/${t}/personal/clear-review`).set('Authorization', auth).send({ reason: 'reviewed' });
    expect(cleared.status).toBe(200);
    expect(cleared.body).toMatchObject({ state: 'clear', phone_verified_at: null, step_up_required: false, step_up_cleared_by: 'review' });
    expect(acted(t, 'clear_review')).toEqual([{ action: 'clear_review', tenant_id: t, actor_id: OPERATOR, reason: 'reviewed' }]);
  });

  it('review queue + clear-review with SMS configured: review does NOT lift the phone step', async () => {
    smsAvailable = true;
    const t = await personalTenant({ state: 'review', step_up_required: true, reason: 'signup_step_up_unverified' });
    const auth = await op();
    const queue = await http().get('/platform/personal-review').set('Authorization', auth);
    expect(queue.body.phone_verification_available).toBe(true);
    expect(queue.body.items.find((i: { tenant_id: string }) => i.tenant_id === t)).toMatchObject({ reason: 'signup_step_up_unverified', review_clears_phone_step: false });
    const cleared = await http().post(`/platform/tenants/${t}/personal/clear-review`).set('Authorization', auth).send({ reason: 'reviewed' });
    expect(cleared.body).toMatchObject({ state: 'clear', phone_verified_at: null, step_up_required: true, step_up_cleared_by: null });
  });

  it('operator abuse reports: listed per Personal account, decided with a reason; unknown report 404, bad outcome 400', async () => {
    const t = await personalTenant();
    const auth = await op();
    const listed = await http().get(`/platform/tenants/${t}/personal/reports`).set('Authorization', auth);
    expect(listed.status).toBe(200);
    expect(listed.body.items).toEqual([
      expect.objectContaining({ id: REPORT.id, envelope_id: REPORT.envelope_id, reporter_domain: 'gmail.com', weight: 1, outcome: 'OPEN', created_at: '2026-10-21T00:00:00.000Z' }),
    ]);
    expect(listed.body.items[0]).not.toHaveProperty('signer_id');
    expect(reportsStub.listForTenant).toHaveBeenCalledWith(t);
    const notPersonal = await http().get(`/platform/tenants/${uuidv7()}/personal/reports`).set('Authorization', auth);
    expect(notPersonal.status).toBe(404);

    const bad = await http().post(`/platform/personal-reports/${REPORT.id}/decide`).set('Authorization', auth).send({ outcome: 'OPEN', reason: 'x' });
    expect(bad.status).toBe(400);
    const unknown = await http().post(`/platform/personal-reports/${uuidv7()}/decide`).set('Authorization', auth).send({ outcome: 'DISMISSED', reason: 'duplicate' });
    expect(unknown.status).toBe(404);
    const decided = await http().post(`/platform/personal-reports/${REPORT.id}/decide`).set('Authorization', auth).send({ outcome: 'FALSE_REPORT', reason: 'sender verified' });
    expect(decided.status).toBe(200);
    expect(decided.body).toMatchObject({ id: REPORT.id, outcome: 'FALSE_REPORT', outcome_reason: 'sender verified', decided_at: '2026-10-21T01:00:00.000Z' });
    expect(reportsStub.decide).toHaveBeenLastCalledWith({ report_id: REPORT.id, outcome: 'FALSE_REPORT', actor: expect.any(String), reason: 'sender verified' });

    // M-A7 §5.2 — the queue across every sender names each report's sender kind.
    queueTenant.id = t;
    const queue = await http().get('/platform/sign-abuse-reports?outcome=OPEN').set('Authorization', auth);
    expect(queue.status).toBe(200);
    expect(reportsStub.listQueue).toHaveBeenLastCalledWith({ outcome: 'OPEN', limit: 200 });
    expect(queue.body.items[0]).toMatchObject({ id: REPORT.id, tenant_id: t, sender_kind: 'PERSONAL', outcome: 'OPEN' });
    expect(queue.body.items[0]).not.toHaveProperty('signer_id');
    expect(queue.body.items[1]).toMatchObject({ sender_kind: null, sender_name: null });
    expect((await http().get('/platform/sign-abuse-reports?outcome=MAYBE').set('Authorization', auth)).status).toBe(400);
  });

  it('operator: restrict / reinstate / close are audited; a non-personal tenant is 404; tenant tokens are refused', async () => {
    const t = await personalTenant();
    const auth = await op();
    const post = (action: string, body: Record<string, unknown>) => http().post(`/platform/tenants/${t}/personal/${action}`).set('Authorization', auth).send(body);
    expect((await post('restrict', { reason: 'reports confirmed' })).body).toMatchObject({ state: 'restricted', restricted_until: null });
    expect((await post('restrict', { reason: 'x', until: '2020-01-01T00:00:00Z' })).status).toBe(400);
    expect((await post('reinstate', { reason: 'appeal upheld' })).body).toMatchObject({ state: 'clear' });
    expect((await post('reinstate', { reason: 'again' })).status).toBe(400);
    expect((await post('restrict', {})).status).toBe(400);
    expect((await post('close', { reason: 'fraud' })).body).toMatchObject({ state: 'closed' });
    // Each accepted action reached Sign with the operator as actor (Sign records its audit event).
    for (const a of ['reinstate', 'close']) expect(acted(t, a).filter((x) => x.actor_id === OPERATOR)).toHaveLength(1);
    expect(acted(t, 'restrict').filter((x) => x.actor_id === OPERATOR)).toEqual([expect.objectContaining({ reason: 'reports confirmed' })]);
    const business = uuidv7();
    await db.tenant.create({ data: { id: business, name: `Biz ${business}` } });
    expect((await http().post(`/platform/tenants/${business}/personal/close`).set('Authorization', auth).send({ reason: 'x' })).status).toBe(404);
    const tenantToken = await jwt(['platform:tenant:lifecycle:manage'], 'recruiter');
    expect((await http().get('/platform/personal-review').set('Authorization', `Bearer ${tenantToken}`)).status).toBe(403);
  });

  it('invite issue: the code is shown once (hash stored); a business address is refused; a full pilot refuses issue', async () => {
    const auth = await op();
    const email = `pat.invite.${uuidv7().slice(-8)}@gmail.com`;
    const issued = await http().post('/platform/personal-invites').set('Authorization', auth).send({ email });
    expect(issued.status).toBe(201);
    expect(issued.body).toEqual({ code: expect.stringMatching(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/), email, expires_at: expect.any(String) });
    expect(reason(await http().post('/platform/personal-invites').set('Authorization', auth).send({ email: 'pat@acme-corp.example' }))).toBe('personal_email_required');
    process.env['SIGN_PERSONAL_PILOT_CAP'] = '0';
    expect(reason(await http().post('/platform/personal-invites').set('Authorization', auth).send({ email: `pat.full.${uuidv7().slice(-8)}@gmail.com` }))).toBe('personal_pilot_full');
  });
});

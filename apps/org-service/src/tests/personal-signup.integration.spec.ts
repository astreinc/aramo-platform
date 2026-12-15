import { resolve } from 'node:path';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Test, type TestingModule } from '@nestjs/testing';
import { APP_FILTER } from '@nestjs/core';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ARAMO_POSTGRES_TEST_IMAGE,
  AramoExceptionFilter,
  CommonModule,
  RequestIdMiddleware,
  applySignupTestSchema,
} from '@aramo/common';
import { AuthModule, EFFECTIVE_AUTHORIZATION_RESOLVER } from '@aramo/auth';
import { AuthorizationModule } from '@aramo/authorization';
import { EntitlementModule } from '@aramo/entitlement';
import {
  IdentityCoreModule,
  PersonalSignupRepository,
  PrismaService as IdentityPrismaService,
  withInProcessPersonalSignupSignInLinks,
} from '@aramo/identity';
import {
  GEO_IP_PORT,
  LogSmsAdapter,
  DisabledSmsAdapter,
  ROBOT_CHECK_PORT,
  PERSONAL_SIGNUP_RISK_STATE,
  SMS_VERIFICATION_PORT,
  type PersonalSignupRiskSeed,
  type PersonalSignupRiskState,
  type SignPersonalRiskReviewStatesV1,
  type SmsVerificationPort,
} from '@aramo/identity-contracts';
import { MAILER_PORT } from '@aramo/mailer';
import {
  LEGAL_DOCUMENTS,
  LEGAL_DOCUMENT_REGISTRY,
  LegalAcceptanceService,
  PERSONAL_LEGAL_PREDECESSORS,
  SubscriptionPrismaService,
  type LegalDocumentVersion,
} from '@aramo/subscription';

import { PersonalLapseSweeper } from '../app/signup/personal-lapse-sweeper.service.js';
import { PersonalSignupAttemptPurgeSweeper } from '../app/signup/personal-signup-attempt-purge-sweeper.service.js';
import { PersonalSignupController } from '../app/signup/personal-signup.controller.js';
import { PERSONAL_LEGAL_KEYS, PersonalSignupService } from '../app/signup/personal-signup.service.js';
import { LegalTextSource } from '../app/signup/legal-text.source.js';
import { SignSignupController } from '../app/signup/sign-signup.controller.js';
import { SignSignupService, SignupBudget } from '../app/signup/sign-signup.service.js';
import { AddressSuggestService } from '../app/signup/address-suggest.service.js';
import { OrgSignupSignInLinksModule } from '../app/signup/signup.module.js';

import { ConfigurableTestResolver, generateTestKeyPair } from './support/test-auth-harness.js';

// Aramo-Sign-Personal-Free-Launch-Directive-v1_1 (LOCKED) — the PUBLIC Personal
// (Free) signup on REAL Postgres 17 (stubbed GeoIP / robot
// check / SMS, capturing mailer, no Cognito anywhere): dark when off; the §2
// classification; §6.6 location checks (phone region + residence hard; the
// GeoLite2 network country a risk signal only — Architect ruling 2026-10-21, with
// its evidence stored); §6.2 refusals stored; OTP lifecycle;
// binding preconditions (owner email == OTP-verified email, PROVISIONED tenant,
// tenant_owner ONLY, no ExternalIdentity, no subscription, enforced cohort with no pin — Apple Go-Live R-4);
// legal-not-approved refusal; invite mode / cap / expiry; held accounts; operator
// review actions (clear-review never sets phone assurance; while SMS is
// unavailable it lifts the phone step — PO "Review replaces phone"); the unbound lapse.
//
// D-7(b) D-5 (a) — moved from platform-admin with the signup. The operator ROUTES stay in platform-admin
// (apps/platform-admin/src/tests/platform-personal.integration.spec.ts pins their guard, mapping and
// refusals); here the operator steps a signup case needs are the identity calls those routes make
// (PersonalSignupRepository.reviewQueue / issueInvite); the Sign risk state is Sign's (S4b) and is bound
// to an in-memory PERSONAL_SIGNUP_RISK_STATE fake here. The sign-in link
// port is bound in-process (withInProcessPersonalSignupSignInLinks) — no auth-service in this spec.

const ROOT = resolve(__dirname, '../../../..');
// Test-only APPROVED versions (independent of the real registry's contents). ToS v2.0 — the
// pre-release state: the terms slot (sign.terms_of_service) has no effective version, so the
// Personal Terms (its predecessor) are what a Personal signup accepts; Business signup, reading
// the same registry, presents no terms — exactly as before v2.0 was registered.
const APPROVED: LegalDocumentVersion[] = PERSONAL_LEGAL_KEYS.map((k) => PERSONAL_LEGAL_PREDECESSORS[k] ?? k).map((key, i) => ({
  key,
  version: '1.0.0',
  status: 'APPROVED',
  path: `test/${key}.md`,
  sha256: String(i + 1).repeat(64),
  url: `https://aramo.ai/legal/${key}/1.0.0`,
  effective_from: '2026-01-01T00:00:00Z',
}));
const registryDocs: LegalDocumentVersion[] = [...LEGAL_DOCUMENTS];
const useRegistry = (docs: readonly LegalDocumentVersion[]) => registryDocs.splice(0, registryDocs.length, ...docs);
const ACCEPT_ALL = APPROVED.map((d) => ({ key: d.key, version: d.version }));

// Stubs for the three ports (mutable per test).
const DB_VERSION = 'GeoLite2-Country 2026-10-20T00:00:00.000Z';
const geo = { country: 'US' as string | null, network: 'residential' as const, db_version: DB_VERSION as string | null, throws: false };
const geoStub = {
  countryOf: async () => geo.country,
  networkKind: async () => geo.network,
  lookup: async (_ip: string, now: Date = new Date()) => {
    if (geo.throws) throw new Error('mmdb exploded');
    return { country: geo.country, network_kind: geo.network, looked_up_at: now.toISOString(), db_version: geo.db_version };
  },
};
const robotStub = { verdict: 'pass' as 'pass' | 'low' | 'fail' | 'unavailable', verify: async () => ({ verdict: robotStub.verdict }) };
const logSms = new LogSmsAdapter();
let smsImpl: SmsVerificationPort = new DisabledSmsAdapter();
const smsStub: SmsVerificationPort = {
  get configured() {
    return smsImpl.configured;
  },
  send: (to: string, text: string) => smsImpl.send(to, text),
};



// D-7(b) (LOCKED) R-5 (S4b) — the Personal risk state is Sign's: org-service's signup reaches it only through the
// PERSONAL_SIGNUP_RISK_STATE port (sign-service's /internal/sign/personal-risk/* contract in production). This spec
// has no sign-service, so the port is an in-memory stand-in that records what the signup seeds and answers the
// review queue from it. The Sign-side risk rules (step-up, clear-review, the send gate) are sign-service's and
// covered there (apps/sign-service/src/tests/personal-free.spec.ts, sender-phone-step-up.spec.ts).
class InMemoryPersonalRiskState implements PersonalSignupRiskState {
  readonly states = new Map<string, PersonalSignupRiskSeed>();

  stateOf(tenant_id: string): (PersonalSignupRiskSeed & { restricted_until: null; decided_by: null }) | null {
    const s = this.states.get(tenant_id);
    return s === undefined ? null : { ...s, restricted_until: null, decided_by: null };
  }

  async phoneHeldByTenant(phone_e164: string, except_tenant_id: string | null): Promise<boolean> {
    return [...this.states.values()].some((s) => s.phone_e164 === phone_e164 && s.tenant_id !== except_tenant_id);
  }

  async closedTenantIds(tenant_ids: readonly string[]): Promise<string[]> {
    return tenant_ids.filter((id) => this.states.get(id)?.state === 'closed');
  }

  async seed(input: PersonalSignupRiskSeed): Promise<void> {
    this.states.set(input.tenant_id, { ...input });
  }

  async reviewStates(limit: number): Promise<SignPersonalRiskReviewStatesV1> {
    const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());
    const items = [...this.states.values()]
      .filter((s) => s.state === 'review' || s.state === 'restricted')
      .slice(0, limit)
      .map((s) => ({
        tenant_id: s.tenant_id,
        state: s.state,
        step_up_required: s.step_up_required,
        review_pending: s.state === 'review',
        phone_verified_at: iso(s.phone_verified_at),
        restricted_until: null,
        reason: s.reason,
        decided_by: null,
        step_up_cleared_by: null,
        review_clears_phone_step: false,
        created_at: s.now.toISOString(),
        updated_at: s.now.toISOString(),
      }));
    return { items, phone_verification_available: false };
  }
}

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('org-service — Sign Personal (Free) signup (real Postgres 17)', () => {
  let container: StartedPostgreSqlContainer;
  let module: TestingModule;
  const riskState = new InMemoryPersonalRiskState();
  let app: INestApplication;
  let db: IdentityPrismaService;
  let sql: import('pg').Client;
  const saved = { ...process.env };
  const mail: { to: string; subject: string; html: string; text?: string }[] = [];
  const OPERATOR = uuidv7();

  beforeAll(async () => {
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    const url = container.getConnectionUri();
    // D-7(b) D-5 — the ONE signup schema + role seed (CLAUDE.md shared-helper law).
    const setup = new IdentityPrismaService(url);
    await setup.$connect();
    const { Client } = await import('pg');
    sql = new Client({ connectionString: url });
    await sql.connect();
    await applySignupTestSchema(ROOT, { statement: (q) => setup.$executeRawUnsafe(q), file: (q) => sql.query(q) });
    await setup.$disconnect();

    const keys = await generateTestKeyPair();
    Object.assign(process.env, {
      DATABASE_URL: url,
      AUTH_AUDIENCE: 'aramo-personal-test',
      AUTH_PUBLIC_KEY: keys.publicPem,
      SIGN_SENDER_WEB_BASE_URL: 'https://sign.example.test',
      SIGN_PERSONAL_SIGNUP_MODE: 'open',
      // Every request in this spec comes from one loopback IP: lift the per-IP
      // signal thresholds (they are unit-covered) so they do not leak across tests.
      SIGN_PERSONAL_RISK_CONFIG: JSON.stringify({ ip_signups_points_over: 1000, ip_signups_refuse_over: 1000 }),
    });
    db = new IdentityPrismaService(url);
    await db.$connect();

    module = await withInProcessPersonalSignupSignInLinks(Test.createTestingModule({
      imports: [CommonModule, AuthModule, AuthorizationModule, IdentityCoreModule, EntitlementModule, OrgSignupSignInLinksModule],
      controllers: [PersonalSignupController, SignSignupController],
      providers: [
        PersonalSignupService,
        // M-A11 §2.2 — the hash-pinned legal texts (native terms screen).
        LegalTextSource,
        SignSignupService,
        AddressSuggestService,
        SignupBudget,
        PersonalLapseSweeper,
        PersonalSignupAttemptPurgeSweeper,
        LegalAcceptanceService,
        SubscriptionPrismaService,
        { provide: LEGAL_DOCUMENT_REGISTRY, useValue: registryDocs },
        { provide: MAILER_PORT, useValue: { send: async (m: { to: string; subject: string; html: string }) => (mail.push(m), { message_id: 'm' }) } },
        { provide: EFFECTIVE_AUTHORIZATION_RESOLVER, useValue: new ConfigurableTestResolver() },
        { provide: APP_FILTER, useClass: AramoExceptionFilter },
      ],
    }))
      .overrideProvider(GEO_IP_PORT)
      .useValue(geoStub)
      .overrideProvider(ROBOT_CHECK_PORT)
      .useValue(robotStub)
      .overrideProvider(SMS_VERIFICATION_PORT)
      .useValue(smsStub)
      .overrideProvider(PERSONAL_SIGNUP_RISK_STATE)
      .useValue(riskState)
      .compile();
    app = module.createNestApplication();
    app.use((req: never, res: never, next: () => void) => new RequestIdMiddleware().use(req, res, next));
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    await sql?.end();
    await container?.stop();
    process.env = saved;
  }, 60_000);

  beforeEach(() => {
    useRegistry(APPROVED);
    module.get(SignupBudget).reset();
    process.env['SIGN_PERSONAL_SIGNUP_MODE'] = 'open';
    delete process.env['SIGN_PERSONAL_PILOT_CAP'];
    geo.country = 'US';
    geo.db_version = DB_VERSION;
    geo.throws = false;
    robotStub.verdict = 'pass';
    smsImpl = new DisabledSmsAdapter();
  });

  const http = () => request(app.getHttpServer());
  let n = 0;
  const person = (over: Record<string, unknown> = {}) => {
    n += 1;
    return {
      name: `Pat Person`,
      email: `pat.person.${n}@gmail.com`,
      phone: `+1202555${String(100 + n).padStart(4, '0')}`,
      residence: 'US',
      robot_token: 'tok',
      elapsed_ms: 20_000,
      ...over,
    };
  };
  const codeFrom = (to: string) => {
    const m = [...mail].reverse().find((x) => x.to === to && /verification code/.test(x.subject));
    const c = m?.subject.match(/(\d{6})/)?.[1];
    if (c === undefined) throw new Error(`no code mailed to ${to}`);
    return c;
  };
  const start = (body: Record<string, unknown>) => http().post('/v1/signup/sign/personal/start').send(body);
  async function startedAndVerified(over: Record<string, unknown> = {}) {
    const p = person(over);
    const s = await start(p);
    expect(s.status).toBe(202);
    const v = await http().post('/v1/signup/sign/personal/verify-email').send({ signup_id: s.body.signup_id, code: codeFrom(p.email as string) });
    expect(v.status).toBe(200);
    return { ...p, signup_id: s.body.signup_id as string, next: v.body.next as string };
  }
  const complete = (signup_id: string, accept: unknown = ACCEPT_ALL) => http().post('/v1/signup/sign/personal/complete').send({ signup_id, accept });

  // The identity calls the platform-admin operator routes make (their HTTP surface: platform-personal.integration.spec).
  const reviewItem = async (tenant_id: string) => (await module.get(PersonalSignupRepository).reviewQueue()).items.find((i) => i.tenant_id === tenant_id);
  const issueInvite = (email: unknown) => module.get(PersonalSignupRepository).issueInvite(email as string, OPERATOR, new Date());
  const reason = (r: request.Response) => (r.body as { error?: { details?: { reason?: string } } }).error?.details?.reason;

  // ── activation mode ──────────────────────────────────────────────────────────

  it('mode off (the shipped default): every Personal route is 404', async () => {
    for (const v of ['off', '', 'yes']) {
      process.env['SIGN_PERSONAL_SIGNUP_MODE'] = v;
      expect((await http().get('/v1/signup/sign/personal/terms')).status).toBe(404);
      for (const path of ['start', 'resend-email', 'verify-email', 'phone/send', 'phone/verify', 'complete']) {
        expect((await http().post(`/v1/signup/sign/personal/${path}`).send(person())).status).toBe(404);
      }
    }
    delete process.env['SIGN_PERSONAL_SIGNUP_MODE'];
    expect((await http().get('/v1/signup/sign/personal/terms')).status).toBe(404);
  });

  // ── the whole flow + binding preconditions ───────────────────────────────────

  it('allow → email code → terms → complete: PROVISIONED PERSONAL tenant, tenant_owner only, no Cognito / ExternalIdentity / subscription', async () => {
    const p = await startedAndVerified();
    expect(p.next).toBe('terms');
    const terms = await http().get('/v1/signup/sign/personal/terms');
    expect(terms.body.documents.map((d: { key: string }) => d.key)).toEqual(APPROVED.map((d) => d.key));
    const done = await complete(p.signup_id);
    expect(done.status).toBe(200);
    expect(done.body).toEqual({ status: 'PROVISIONED', email: p.email, sign_in: { google: expect.stringContaining('idp=google'), apple: expect.stringContaining('idp=apple') }, held: null });

    const row = await db.personalSignupRequest.findUnique({ where: { id: p.signup_id } });
    expect(row).toMatchObject({ status: 'PROVISIONED', decision: 'allow', accepted_ip: expect.any(String) });
    const tenant = await db.tenant.findUnique({ where: { id: row!.tenant_id! } });
    // Apple Go-Live R-4 — enrolled in the enforced cohort WITHOUT a pin (allowed {google, apple}).
    expect(tenant).toMatchObject({ kind: 'PERSONAL', status: 'PROVISIONED', allowed_domain: null, is_active: true, identity_provider: null });
    expect(await db.tenantIdentityProviderPolicy.findUnique({ where: { tenant_id: tenant!.id } })).toMatchObject({ pinned_at: null });
    expect(await db.tenantDomainClaim.findUnique({ where: { tenant_id: tenant!.id } })).toBeNull();
    const owner = await db.user.findUnique({ where: { id: row!.owner_user_id! } });
    expect(owner?.email).toBe(p.email);
    const membership = await db.userTenantMembership.findFirst({ where: { user_id: owner!.id }, include: { role_assignments: { include: { role: true } } } });
    expect(membership).toMatchObject({ tenant_id: tenant!.id, is_active: true, invite_status: 'ACTIVE' });
    const roles = membership!.role_assignments.map((r) => r.role.key);
    expect(roles).toEqual(['tenant_owner']);
    expect((await sql.query(`SELECT count(*)::int AS n FROM auth_storage."ExternalIdentity" WHERE user_id = $1`, [owner!.id])).rows[0].n).toBe(0);
    expect((await sql.query(`SELECT count(*)::int AS n FROM subscription."TenantSubscription" WHERE tenant_id = $1`, [tenant!.id])).rows[0].n).toBe(0);
    const caps = (await sql.query(`SELECT capability::text FROM entitlement."TenantEntitlement" WHERE tenant_id = $1 ORDER BY 1`, [tenant!.id])).rows.map((r) => r.capability);
    expect(caps).toEqual(['core', 'sign']);
    const acc = (await sql.query(`SELECT document_key, version, context, context_ref FROM subscription."LegalAcceptance" WHERE tenant_id = $1 ORDER BY 1`, [tenant!.id])).rows;
    expect(acc.map((a) => a.document_key)).toEqual(APPROVED.map((d) => d.key).sort());
    expect(acc.every((a) => a.context === 'SIGNUP' && a.context_ref === p.signup_id)).toBe(true);
    expect(riskState.stateOf(tenant!.id)).toMatchObject({ state: 'clear', step_up_required: false, phone_verified_at: null });
    expect(await db.identityAuditEvent.count({ where: { tenant_id: tenant!.id, event_type: 'identity.personal.signup.provisioned' } })).toBe(1);
    expect(mail.some((m) => m.to === p.email && /ready/.test(m.subject) && m.text?.includes(`Sign in with the Google account for ${p.email}`))).toBe(true);

    // Idempotent: a repeat answers the same and creates nothing.
    expect((await complete(p.signup_id)).body.status).toBe('PROVISIONED');
    expect(await db.tenant.count({ where: { name: tenant!.name } })).toBe(1);
  });

  it('legal documents not approved: terms null and complete refused (nothing provisioned)', async () => {
    // A registry with no APPROVED Personal document (independent of what the real registry holds).
    useRegistry(LEGAL_DOCUMENTS.filter((d) => !(PERSONAL_LEGAL_KEYS as readonly string[]).includes(d.key)));
    const p = await startedAndVerified();
    expect((await http().get('/v1/signup/sign/personal/terms')).body).toEqual({ documents: null });
    const r = await complete(p.signup_id, []);
    expect(r.status).toBe(400);
    expect(reason(r)).toBe('legal_documents_not_approved');
    expect((await db.personalSignupRequest.findUnique({ where: { id: p.signup_id } }))?.tenant_id).toBeNull();
    // A partly approved set is still "not approved".
    useRegistry([APPROVED[0]!, APPROVED[1]!]);
    expect(reason(await complete(p.signup_id))).toBe('legal_documents_not_approved');
    // Approved, but the person did not accept every exact version.
    useRegistry(APPROVED);
    expect(reason(await complete(p.signup_id, ACCEPT_ALL.slice(1)))).toBe('terms_not_accepted');
    expect(reason(await complete(p.signup_id, [...ACCEPT_ALL.slice(1), { key: ACCEPT_ALL[0]!.key, version: '0.9.0' }]))).toBe('terms_not_accepted');
  });

  // ── §2 classification + §6.6 location ────────────────────────────────────────

  it('business email → Business signup; disposable refused; Business signup still refuses personal', async () => {
    expect(reason(await start(person({ email: 'pat@acme-corp.example' })))).toBe('business_email_use_business_signup');
    expect(reason(await start(person({ email: 'pat@mailinator.com' })))).toBe('personal_email_not_allowed');
    process.env['SIGN_PUBLIC_SIGNUP_ENABLED'] = '1';
    const b = await http().post('/v1/signup/sign/start').send({ email: 'pat@gmail.com', organization_name: 'Pat Co' });
    expect(reason(b)).toBe('business_email_required');
    delete process.env['SIGN_PUBLIC_SIGNUP_ENABLED'];
  });

  it('location: Canadian phone, residence mismatch, residence outside US/IN → refused (hard); India passes', async () => {
    expect(reason(await start(person({ phone: '+14165550123' })))).toBe('personal_location_not_supported');
    expect(reason(await start(person({ residence: 'IN' })))).toBe('personal_location_not_supported');
    expect(reason(await start(person({ residence: 'GB', phone: '+447911123456' })))).toBe('personal_location_not_supported');
    geo.country = 'IN';
    const india = person({ residence: 'IN', phone: `+91987654${String(3000 + n).slice(-4)}` });
    expect((await start(india)).status).toBe(202);
    const row = await db.personalSignupRequest.findFirst({ where: { email: india.email as string } });
    expect(row).toMatchObject({ decision: 'allow', ip_country: 'IN', risk_signals: [] });
  });

  it('network country outside US/IN is a risk signal, not a refusal: 202 → review, with the geo evidence stored', async () => {
    geo.country = 'GB';
    const p = await startedAndVerified();
    expect(p.next).toBe('review');
    const row = await db.personalSignupRequest.findUnique({ where: { id: p.signup_id } });
    expect(row).toMatchObject({ decision: 'review', ip_country: 'GB', risk_points: 75 });
    expect(row!.risk_signals).toEqual([
      { key: 'ip_country_outside', points: 60, detail: 'GB' },
      { key: 'phone_ip_country_mismatch', points: 15, detail: 'US/GB' },
    ]);
    expect(row!.geo_evidence).toEqual({ country: 'GB', looked_up_at: expect.any(String), db_version: DB_VERSION });
    expect(new Date((row!.geo_evidence as { looked_up_at: string }).looked_up_at).getTime()).toBeGreaterThan(Date.now() - 60_000);
    const done = await complete(p.signup_id);
    expect(done.body).toMatchObject({ status: 'PROVISIONED', held: 'review' });
    const t = (await db.personalSignupRequest.findUnique({ where: { id: p.signup_id } }))!.tenant_id!;
    const prov = await db.identityAuditEvent.findFirst({ where: { tenant_id: t, event_type: 'identity.personal.signup.provisioned' } });
    expect(prov!.event_payload).toMatchObject({ decision: 'review', geo: { country: 'GB', db_version: DB_VERSION } });
    const item = await reviewItem(t);
    expect(item).toMatchObject({ state: 'review', geo: { country: 'GB', db_version: DB_VERSION }, signals: expect.arrayContaining([expect.objectContaining({ key: 'ip_country_outside' })]) });
  });

  it('a missing GeoLite2 database no longer refuses: signup proceeds with ip_country_unknown (step-up; SMS off → terms, PERSONAL-NO-SMS-1 NS-5), evidence country null', async () => {
    geo.country = null;
    geo.db_version = null;
    const p = await startedAndVerified();
    expect(p.next).toBe('terms');
    const row = await db.personalSignupRequest.findUnique({ where: { id: p.signup_id } });
    expect(row).toMatchObject({ decision: 'step_up', ip_country: null, risk_points: 30, risk_signals: [{ key: 'ip_country_unknown', points: 30 }] });
    expect(row!.geo_evidence).toEqual({ country: null, looked_up_at: expect.any(String), db_version: null });
    // A lookup error is UNKNOWN too — never a 500, never a refusal.
    geo.throws = true;
    const q = person();
    expect((await start(q)).status).toBe(202);
    expect(await db.personalSignupRequest.findFirst({ where: { email: q.email as string } })).toMatchObject({ decision: 'step_up', ip_country: null, geo_evidence: expect.objectContaining({ country: null, db_version: null }) });
  });

  // ── non-enumeration + refusals ───────────────────────────────────────────────

  it('an address with an account: the same 202 + "already have an account" email, nothing stored', async () => {
    const t = uuidv7();
    await db.tenant.create({ data: { id: t, name: `Existing ${t}`, kind: 'PERSONAL' } });
    const email = `existing.${n}@gmail.com`;
    await db.user.create({ data: { id: uuidv7(), email, tenant_id: t } });
    const r = await start(person({ email }));
    expect(r.status).toBe(202);
    expect(r.body.signup_id).toEqual(expect.any(String));
    expect(await db.personalSignupRequest.count({ where: { email } })).toBe(0);
    expect(mail.some((m) => m.to === email && /already have/.test(m.subject))).toBe(true);
    // The decoy id answers like a wrong code.
    expect(reason(await http().post('/v1/signup/sign/personal/verify-email').send({ signup_id: r.body.signup_id, code: '123456' }))).toBe('code_invalid');
  });

  it('honeypot / failed robot check / unavailable robot check → personal_signup_refused; the decision and signals are stored', async () => {
    const hp = person({ hp: 'http://spam' });
    expect(reason(await start(hp))).toBe('personal_signup_refused');
    const row = await db.personalSignupRequest.findFirst({ where: { email: hp.email as string } });
    expect(row).toMatchObject({ status: 'REFUSED', decision: 'refuse' });
    expect(row!.risk_signals).toEqual(expect.arrayContaining([expect.objectContaining({ key: 'honeypot_filled', refuse: true })]));
    robotStub.verdict = 'fail';
    expect(reason(await start(person()))).toBe('personal_signup_refused');
    robotStub.verdict = 'unavailable';
    const u = person();
    expect(reason(await start(u))).toBe('personal_signup_refused');
    expect(await db.personalSignupRequest.count({ where: { email: u.email as string } })).toBe(0);
  });

  // ── OTP lifecycle ────────────────────────────────────────────────────────────

  it('email code: wrong → code_invalid with attempts left; 5 wrong → exhausted; expired → code_expired; resend after 60 s', async () => {
    const p = person();
    const s = await start(p);
    const id = s.body.signup_id as string;
    const verify = (code: string) => http().post('/v1/signup/sign/personal/verify-email').send({ signup_id: id, code });
    const first = await verify('000000');
    expect(reason(first)).toBe('code_invalid');
    expect(first.body.error.details.attempts_remaining).toBe(4);
    for (let i = 0; i < 4; i += 1) await verify('000000');
    expect(reason(await verify(codeFrom(p.email as string)))).toBe('code_attempts_exceeded');

    // Resend: inside 60 s nothing new; after the gap a fresh code (attempts reset).
    const before = mail.length;
    expect((await http().post('/v1/signup/sign/personal/resend-email').send({ signup_id: id })).status).toBe(202);
    expect(mail.length).toBe(before);
    await db.personalSignupRequest.update({ where: { id }, data: { email_otp_last_sent_at: new Date(Date.now() - 61_000) } });
    await http().post('/v1/signup/sign/personal/resend-email').send({ signup_id: id });
    expect(mail.length).toBe(before + 1);
    await db.personalSignupRequest.update({ where: { id }, data: { email_otp_expires_at: new Date(Date.now() - 1000) } });
    expect(reason(await verify(codeFrom(p.email as string)))).toBe('code_expired');
    await db.personalSignupRequest.update({ where: { id }, data: { email_otp_expires_at: new Date(Date.now() + 60_000) } });
    expect((await verify(codeFrom(p.email as string))).body).toEqual({ next: 'terms' });
  });

  // ── step-up / review held accounts (§6.3) ────────────────────────────────────

  it('step-up with SMS disabled: opens clear (PERSONAL-NO-SMS-1 NS-5) — the signup seeds a clear Sign risk state', async () => {
    const p = await startedAndVerified({ elapsed_ms: 1000 });
    // NS-5 — no SMS: no phone step and no review at signup; the account opens clear.
    expect(p.next).toBe('terms');
    expect((await http().post('/v1/signup/sign/personal/phone/send').send({ signup_id: p.signup_id })).body).toEqual({ sent: false });
    const done = await complete(p.signup_id);
    expect(done.body).toMatchObject({ status: 'PROVISIONED', held: null });
    const row = await db.personalSignupRequest.findUnique({ where: { id: p.signup_id } });
    expect(row).toMatchObject({ decision: 'step_up' });
    expect(riskState.stateOf(row!.tenant_id!)).toMatchObject({ state: 'clear', step_up_required: false, phone_verified_at: null });
    // NS-7 (the later no-SMS step-up, clear-review and the send gate) are Sign's rules: sign-service specs.
  });

  it('step-up with SMS configured but the phone never verified: held for the phone; the Sign risk state is seeded in review', async () => {
    smsImpl = logSms;
    const p = await startedAndVerified({ elapsed_ms: 1000 });
    expect(p.next).toBe('phone');
    const done = await complete(p.signup_id);
    expect(done.body).toMatchObject({ status: 'PROVISIONED', held: 'phone_verification_required' });
    const t = (await db.personalSignupRequest.findUnique({ where: { id: p.signup_id } }))!.tenant_id!;
    expect(riskState.stateOf(t)).toMatchObject({ step_up_required: true, phone_verified_at: null });
    const item = await reviewItem(t);
    expect(item).toMatchObject({ reason: 'signup_step_up_unverified' });
  });

  it('step-up with SMS (log adapter): phone code verified → next terms → complete not held, phone assurance recorded', async () => {
    smsImpl = logSms;
    const p = await startedAndVerified({ elapsed_ms: 1000 });
    expect((await http().post('/v1/signup/sign/personal/phone/send').send({ signup_id: p.signup_id })).body).toEqual({ sent: true });
    const text = logSms.sent.filter((s) => s.to === p.phone).pop()!.text;
    const code = text.match(/(\d{6})/)![1]!;
    expect(reason(await http().post('/v1/signup/sign/personal/phone/verify').send({ signup_id: p.signup_id, code: code === '000000' ? '111111' : '000000' }))).toBe('code_invalid');
    expect((await http().post('/v1/signup/sign/personal/phone/verify').send({ signup_id: p.signup_id, code })).body).toEqual({ next: 'terms' });
    const done = await complete(p.signup_id);
    expect(done.body.held).toBeNull();
    const row = await db.personalSignupRequest.findUnique({ where: { id: p.signup_id } });
    expect(riskState.stateOf(row!.tenant_id!)).toMatchObject({ state: 'clear', step_up_required: true, phone_verified_at: expect.any(Date) });
  });

  it('review decision proceeds to terms + complete and is held for review', async () => {
    const q = await startedAndVerifiedReview();
    expect(q.next).toBe('review');
    expect((await complete(q.signup_id)).body).toMatchObject({ status: 'PROVISIONED', held: 'review' });
  });

  async function startedAndVerifiedReview() {
    const prev = process.env['SIGN_PERSONAL_RISK_CONFIG'];
    process.env['SIGN_PERSONAL_RISK_CONFIG'] = JSON.stringify({ ip_signups_points_over: 1000, ip_signups_refuse_over: 1000, points: { fast_form: 65 } });
    try {
      return await startedAndVerified({ elapsed_ms: 1000 });
    } finally {
      process.env['SIGN_PERSONAL_RISK_CONFIG'] = prev;
    }
  }

  // ── invite mode + pilot cap ──────────────────────────────────────────────────

  // The cap's tenant term: provisioned by a Personal signup, active, not CLOSED and
  // not closed by the owner / an operator (risk state 'closed').
  const openPersonalTenants = async (): Promise<number> =>
    Number(
      (
        await sql.query(
          `SELECT count(*)::int AS n FROM identity."PersonalSignupRequest" r JOIN identity."Tenant" t ON t.id = r.tenant_id
             LEFT JOIN identity."TenantRiskState" s ON s.tenant_id = t.id
            WHERE r.status = 'PROVISIONED' AND t.is_active AND t.status <> 'CLOSED' AND (s.state IS NULL OR s.state <> 'closed')`,
        )
      ).rows[0].n,
    );

  // The invite route's own refusals (personal_email_required, personal_pilot_full at issue) are pinned in
  // platform-admin (platform-personal.integration.spec); the cap at start and complete is pinned here.
  it('invite mode: code required, bound to the email, single use, 7-day expiry; pilot cap enforced at start and complete', async () => {
    process.env['SIGN_PERSONAL_SIGNUP_MODE'] = 'invite';
    const p = person();
    expect(reason(await start(p))).toBe('invite_required');
    const issued = { body: await issueInvite(p.email) };
    expect(issued.body).toMatchObject({ code: expect.stringMatching(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/), email: p.email, expires_at: expect.any(Date) });
    expect(reason(await start({ ...person(), invite_code: issued.body.code }))).toBe('invite_invalid');

    // An expired invite is refused.
    const old = person();
    const oldInvite = { body: await issueInvite(old.email) };
    await db.personalSignupInvite.updateMany({ where: { email: old.email as string }, data: { expires_at: new Date(Date.now() - 1000) } });
    expect(reason(await start({ ...old, invite_code: oldInvite.body.code }))).toBe('invite_invalid');

    const s = await start({ ...p, invite_code: issued.body.code.toLowerCase() });
    expect(s.status).toBe(202);
    await http().post('/v1/signup/sign/personal/verify-email').send({ signup_id: s.body.signup_id, code: codeFrom(p.email as string) });

    // Pilot full (cap == active count) → complete refused; room → completes and consumes the invite.
    const active = await openPersonalTenants();
    process.env['SIGN_PERSONAL_PILOT_CAP'] = String(active);
    expect(reason(await complete(s.body.signup_id))).toBe('personal_pilot_full');
    process.env['SIGN_PERSONAL_PILOT_CAP'] = String(active + 1);
    expect((await complete(s.body.signup_id)).body.status).toBe('PROVISIONED');
    expect((await db.personalSignupInvite.findFirst({ where: { email: p.email as string } }))?.used_at).not.toBeNull();
    // Now full again for the next person: a start with a fresh invite is refused.
    const q = person();
    const qi = await issueInvite(q.email);
    expect(reason(await start({ ...q, invite_code: qi.code }))).toBe('personal_pilot_full');
  });

  it('pilot cap is serialized: two concurrent completes at cap-1 → exactly one provisions', async () => {
    process.env['SIGN_PERSONAL_SIGNUP_MODE'] = 'invite';
    const active = await openPersonalTenants();
    process.env['SIGN_PERSONAL_PILOT_CAP'] = String(active + 1);
    const ids: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const p = person();
      const inv = await issueInvite(p.email);
      const s = await start({ ...p, invite_code: inv.code });
      expect(s.status).toBe(202);
      await http().post('/v1/signup/sign/personal/verify-email').send({ signup_id: s.body.signup_id, code: codeFrom(p.email as string) });
      ids.push(s.body.signup_id);
    }
    const [a, b] = await Promise.all(ids.map((id) => complete(id)));
    const outcomes = [a!, b!].map((r) => (r.status === 200 ? r.body.status : reason(r))).sort();
    expect(outcomes).toEqual(['PROVISIONED', 'personal_pilot_full']);
    const after = await openPersonalTenants();
    expect(after).toBe(active + 1);
  });

  it('a signup that lapsed UNBOUND can sign up again: same tenant + owner re-activated, fresh risk state + acceptances (audited)', async () => {
    const p = await startedAndVerified();
    await complete(p.signup_id);
    const first = (await db.personalSignupRequest.findUnique({ where: { id: p.signup_id } }))!;
    // The Sign risk state was left restricted (Sign's rule — the fake stands for sign-service's port).
    riskState.states.set(first.tenant_id!, { ...riskState.states.get(first.tenant_id!)!, state: 'restricted', reason: 'old' });
    await db.personalSignupRequest.update({ where: { id: first.id }, data: { provisioned_at: new Date(Date.now() - 8 * 24 * 3600_000) } });
    expect(await module.get(PersonalLapseSweeper).tick()).toBeGreaterThanOrEqual(1);
    expect((await db.tenant.findUnique({ where: { id: first.tenant_id! } }))?.is_active).toBe(false);

    // Start again: the normal flow (a real code), not the "already have an account" email.
    const already = mail.filter((m) => m.to === p.email && /already have/.test(m.subject)).length;
    const s = await start({ ...p, signup_id: undefined, next: undefined });
    expect(s.status).toBe(202);
    expect(mail.filter((m) => m.to === p.email && /already have/.test(m.subject)).length).toBe(already);
    const v = await http().post('/v1/signup/sign/personal/verify-email').send({ signup_id: s.body.signup_id, code: codeFrom(p.email as string) });
    expect(v.body).toEqual({ next: 'terms' });
    const done = await complete(s.body.signup_id);
    expect(done.body).toMatchObject({ status: 'PROVISIONED', held: null });

    const second = (await db.personalSignupRequest.findUnique({ where: { id: s.body.signup_id } }))!;
    expect(second.tenant_id).toBe(first.tenant_id);
    expect(second.owner_user_id).toBe(first.owner_user_id);
    expect(await db.user.count({ where: { email: p.email as string } })).toBe(1);
    expect((await db.personalSignupRequest.findUnique({ where: { id: first.id } }))?.status).toBe('LAPSED');
    expect(await db.tenant.findUnique({ where: { id: first.tenant_id! } })).toMatchObject({ is_active: true, status: 'PROVISIONED', kind: 'PERSONAL', identity_provider: null });
    expect((await sql.query(`SELECT count(*)::int AS n FROM auth_storage."ExternalIdentity" WHERE user_id = $1`, [first.owner_user_id])).rows[0].n).toBe(0);
    expect(riskState.stateOf(first.tenant_id!)).toMatchObject({ state: 'clear', restricted_until: null, decided_by: null });
    const acc = (await sql.query(`SELECT count(*)::int AS n FROM subscription."LegalAcceptance" WHERE tenant_id = $1 AND context_ref = $2`, [first.tenant_id, second.id])).rows[0].n;
    expect(acc).toBe(3);
    const ev = await db.identityAuditEvent.findMany({ where: { tenant_id: first.tenant_id!, event_type: 'identity.personal.signup.provisioned' }, orderBy: { created_at: 'asc' } });
    expect(ev).toHaveLength(2);
    expect(ev[1]!.event_payload).toMatchObject({ signup_id: second.id, resumed_from_signup_id: first.id });

    // A bound owner (signed in once) is never resumable: the non-enumerating path.
    // D-7(b) S4b part 2 — the sign-in link lives in auth_storage (auth-service's).
    await sql.query(`INSERT INTO auth_storage."ExternalIdentity" (id, provider, provider_subject, user_id, updated_at) VALUES ($1, 'cognito', $2, $3, now())`, [uuidv7(), `sub-${uuidv7()}`, first.owner_user_id]);
    await db.tenant.update({ where: { id: first.tenant_id! }, data: { is_active: false } });
    await db.personalSignupRequest.update({ where: { id: second.id }, data: { status: 'LAPSED' } });
    const r = await start({ ...person(), email: p.email });
    expect(r.status).toBe(202);
    expect(mail.filter((m) => m.to === p.email && /already have/.test(m.subject)).length).toBe(already + 1);
  });

  // ── signup-attempt cleanup (PO / Lead 2026-10-22) ───────────────────────────

  it('the cleanup sweeper deletes an abandoned attempt 3 days after it expired and a refused one after 180 days; a verified, unexpired attempt stays; re-run is a no-op', async () => {
    const unverified = person();
    const s = await start(unverified);
    expect(s.status).toBe(202);
    const pendingId = s.body.signup_id as string;
    const verified = await startedAndVerified();
    const sweeper = module.get(PersonalSignupAttemptPurgeSweeper);
    const DAY = 24 * 3600_000;
    const expires = (await db.personalSignupRequest.findUnique({ where: { id: pendingId } }))!.expires_at.getTime();
    const globalPurges = () => db.identityAuditEvent.count({ where: { tenant_id: null, event_type: 'identity.personal.signup.attempts_purged' } });
    const before = await globalPurges();

    // Just under 3 days after expiry: kept.
    expect(await sweeper.tick(new Date(expires + 3 * DAY - 60_000))).toBeGreaterThanOrEqual(0);
    expect(await db.personalSignupRequest.findUnique({ where: { id: pendingId } })).not.toBeNull();
    // Push the verified attempt's expiry forward: it is still completable, so never deleted.
    await db.personalSignupRequest.update({ where: { id: verified.signup_id }, data: { expires_at: new Date(expires + 10 * DAY) } });
    // Just over 3 days after expiry: the row (email, phone, address) is gone.
    expect(await sweeper.tick(new Date(expires + 3 * DAY + 60_000))).toBeGreaterThanOrEqual(1);
    expect(await db.personalSignupRequest.findUnique({ where: { id: pendingId } })).toBeNull();
    expect(await db.personalSignupRequest.count({ where: { email: unverified.email as string } })).toBe(0);
    expect((await db.personalSignupRequest.findUnique({ where: { id: verified.signup_id } }))?.status).toBe('EMAIL_VERIFIED');
    expect(await globalPurges()).toBeGreaterThanOrEqual(before + 1);
    const after = await globalPurges();
    expect(await sweeper.tick(new Date(expires + 3 * DAY + 60_000))).toBe(0);
    expect(await globalPurges()).toBe(after);

    // A refused attempt is security evidence: kept at 179 days, deleted at 181.
    const hp = person({ hp: 'http://spam' });
    expect(reason(await start(hp))).toBe('personal_signup_refused');
    const refused = await db.personalSignupRequest.findFirst({ where: { email: hp.email as string, status: 'REFUSED' } });
    expect(refused).not.toBeNull();
    const created = refused!.created_at.getTime();
    expect(await sweeper.tick(new Date(created + 179 * DAY))).toBeGreaterThanOrEqual(0);
    expect(await db.personalSignupRequest.findUnique({ where: { id: refused!.id } })).not.toBeNull();
    expect(await sweeper.tick(new Date(created + 181 * DAY))).toBeGreaterThanOrEqual(1);
    expect(await db.personalSignupRequest.findUnique({ where: { id: refused!.id } })).toBeNull();
  });

  // ── unbound lapse ────────────────────────────────────────────────────────────

  it('the sweeper lapses an unbound PROVISIONED personal signup after 7 days (tenant soft-disabled, audited)', async () => {
    const p = await startedAndVerified();
    await complete(p.signup_id);
    const row = (await db.personalSignupRequest.findUnique({ where: { id: p.signup_id } }))!;
    const sweeper = module.get(PersonalLapseSweeper);
    expect(await sweeper.tick()).toBe(0);
    await db.personalSignupRequest.update({ where: { id: row.id }, data: { provisioned_at: new Date(Date.now() - 8 * 24 * 3600_000) } });
    expect(await sweeper.tick()).toBeGreaterThanOrEqual(1);
    expect((await db.tenant.findUnique({ where: { id: row.tenant_id! } }))?.is_active).toBe(false);
    expect((await db.personalSignupRequest.findUnique({ where: { id: row.id } }))?.status).toBe('LAPSED');
    expect(await db.identityAuditEvent.count({ where: { tenant_id: row.tenant_id!, event_type: 'identity.personal.signup.lapsed' } })).toBe(1);
  });
});

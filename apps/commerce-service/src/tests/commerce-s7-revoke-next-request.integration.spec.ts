import 'reflect-metadata';

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { type CanActivate, Controller, type ExecutionContext, Get, type INestApplication, Injectable, UseGuards } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE, AramoExceptionFilter, resolveEntitlementMigrations } from '@aramo/common';
import { CommerceCallerModule, CommercePlanAccessModule, EntitlementGuard, RequireCapability } from '@aramo/commerce-contracts';
import { EntitlementRepository, revokeCapabilitiesInTx } from '@aramo/entitlement';
import { Client } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { type CommerceOwner, startCommerceOwner } from '../testing/commerce-owner.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) AC-3 — the integration twin of the four per-service specs
// (apps/{ats,sign,documents,org}-service/src/tests/commerce-s7-ac3-revoke.spec.ts): the REAL wire. A product's plan-access
// wiring (CommerceCallerModule.forRoot('ats') + CommercePlanAccessModule — the signed aramo-commerce-s2s-v1 client, no
// cache) guards a probe route; commerce-service runs in-process on real Postgres 17 (startCommerceOwner). A governed
// revoke (the owner's revokeCapabilitiesInTx) stops the capability on the next request; the owner's ungoverned grant
// cannot resurrect it (resurrection guard); commerce down → fail closed.

const ROOT = resolve(__dirname, '../../../..');
const TENANT = randomUUID();
const OPERATOR = randomUUID();

@Injectable()
class AuthStub implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<Record<string, unknown>>();
    req['requestId'] = 'ac3-int';
    req['authContext'] = { sub: 'ac3-user', tenant_id: TENANT, consumer_type: 'recruiter', actor_kind: 'user', scopes: [], iat: 0, exp: 0 };
    return true;
  }
}

@Controller('ac3-probe')
@UseGuards(AuthStub, EntitlementGuard)
class ProbeController {
  @Get()
  @RequireCapability('ats')
  probe(): { ok: true } {
    return { ok: true };
  }
}

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('AC-3 revoke → next request refused over the real commerce wire (Postgres 17)', { timeout: 180_000 }, () => {
  let container: StartedPostgreSqlContainer;
  let pg: Client;
  let owner: CommerceOwner;
  let app: INestApplication;
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    const url = container.getConnectionUri();
    pg = new Client({ connectionString: url });
    await pg.connect();
    for (const m of resolveEntitlementMigrations(ROOT)) await pg.query(readFileSync(m, 'utf8'));
    for (const k of ['DATABASE_URL', 'COMMERCE_SERVICE_URL']) saved[k] = process.env[k];
    process.env['DATABASE_URL'] = url;
    owner = await startCommerceOwner();
    const moduleRef = await Test.createTestingModule({
      imports: [CommerceCallerModule.forRoot('ats'), CommercePlanAccessModule],
      controllers: [ProbeController],
      providers: [AuthStub, { provide: APP_FILTER, useClass: AramoExceptionFilter }],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.init();
  }, 300_000);

  afterAll(async () => {
    await app?.close();
    await owner?.close();
    await pg?.end();
    await container?.stop();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }, 60_000);

  const probe = async (): Promise<request.Response> => request(app.getHttpServer()).get('/ac3-probe');
  const raw = () => ({ $queryRawUnsafe: async <T>(q: string, ...v: unknown[]) => (await pg.query(q, v)).rows as T });

  it('granted → 200; governed revoke → the next request 403; an ungoverned grant cannot resurrect it', async () => {
    const repo = owner.get(EntitlementRepository);
    await repo.grantCapabilities({ tenant_id: TENANT, capabilities: ['core', 'ats'], granted_source: 'PROVISIONING' });
    expect((await probe()).status).toBe(200);
    expect(await revokeCapabilitiesInTx(raw(), { tenant_id: TENANT, capabilities: ['ats'], revoked_by: OPERATOR, change_request_id: randomUUID() })).toEqual(['ats']);
    const refused = await probe();
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('TENANT_CAPABILITY_NOT_ENTITLED');
    expect(refused.body.error.details.missing_capabilities).toEqual(['ats']);
    await repo.grantCapabilities({ tenant_id: TENANT, capabilities: ['ats'], granted_source: 'PROVISIONING' });
    expect((await probe()).status).toBe(403);
  });

  it('commerce-service unreachable → fail closed (no stale allow)', async () => {
    const url = process.env['COMMERCE_SERVICE_URL'];
    process.env['COMMERCE_SERVICE_URL'] = 'http://127.0.0.1:9';
    try {
      expect((await probe()).status).not.toBe(200);
    } finally {
      process.env['COMMERCE_SERVICE_URL'] = url;
    }
  });
});

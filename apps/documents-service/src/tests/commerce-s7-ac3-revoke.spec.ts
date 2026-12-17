import 'reflect-metadata';

import { type CanActivate, Controller, type ExecutionContext, Get, type INestApplication, Injectable, UseGuards } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { AramoExceptionFilter } from '@aramo/common';
import { CommerceCallerModule, CommercePlanAccessModule, EntitlementGuard, RequireCapability } from '@aramo/commerce-contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { documentsCommerce, newDocumentsOrgFake, withDocumentsOrgContractFake } from './support/org-contract-fake.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) AC-3 — documents-service: a revoke stops the capability on the NEXT request. The service's
// own plan-access wiring (CommerceCallerModule.forRoot('documents') + CommercePlanAccessModule: the guard's
// TENANT_CAPABILITIES_READER is the COMMERCE_PLAN_ACCESS client) bound by the service's test choke point to the shared
// commerce contract fake (@aramo/common InMemoryCommerceService); a probe route guarded by the real EntitlementGuard.
// No cache sits between two requests: the second request after the revoke is refused 403 TENANT_CAPABILITY_NOT_ENTITLED.
// The real wire (product client → commerce-service on Postgres) is the integration twin:
// apps/commerce-service/src/tests/commerce-s7-revoke-next-request.integration.spec.ts.

const TENANT = '0190ac30-0000-7000-8000-000000000002';

@Injectable()
class AuthStub implements CanActivate {
  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<Record<string, unknown> & { headers: Record<string, string> }>();
    req['requestId'] = 'ac3';
    req['authContext'] = { sub: 'ac3-user', tenant_id: TENANT, consumer_type: 'recruiter', actor_kind: 'user', scopes: [], iat: 0, exp: 0 };
    return true;
  }
}

@Controller('ac3-probe')
@UseGuards(AuthStub, EntitlementGuard)
class ProbeController {
  @Get()
  @RequireCapability('core')
  probe(): { ok: true } {
    return { ok: true };
  }
}

describe('AC-3 documents-service: revoke → refused on the next request (shared commerce fake)', () => {
  let app: INestApplication;
  const org = newDocumentsOrgFake();
  const commerce = documentsCommerce(org);

  beforeAll(async () => {

    const moduleRef = await withDocumentsOrgContractFake(Test.createTestingModule({
      imports: [CommerceCallerModule.forRoot('documents'), CommercePlanAccessModule],
      controllers: [ProbeController],
      providers: [AuthStub, { provide: APP_FILTER, useClass: AramoExceptionFilter }],
    }), org, commerce).compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('allowed while granted; the request after the revoke is refused 403; a re-grant allows again', async () => {
    commerce.grantCapability(TENANT, 'core');
    expect((await request(app.getHttpServer()).get('/ac3-probe')).status).toBe(200);
    commerce.revokeCapability(TENANT, 'core');
    const refused = await request(app.getHttpServer()).get('/ac3-probe');
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('TENANT_CAPABILITY_NOT_ENTITLED');
    expect(refused.body.error.details.missing_capabilities).toEqual(['core']);
    commerce.grantCapability(TENANT, 'core');
    expect((await request(app.getHttpServer()).get('/ac3-probe')).status).toBe(200);
    expect(commerce.calls.filter((c) => c.port === 'planAccess').length + (0)).toBeGreaterThanOrEqual(3);
  });

  it('commerce unavailable: the guard fails closed (no stale allow)', async () => {
    commerce.grantCapability(TENANT, 'core');
    commerce.unavailable = true;
    try {
      expect((await request(app.getHttpServer()).get('/ac3-probe')).status).not.toBe(200);
    } finally {
      commerce.unavailable = false;
    }
  });
});

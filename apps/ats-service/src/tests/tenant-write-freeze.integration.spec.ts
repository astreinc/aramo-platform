import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import {
  CanActivate,
  Controller,
  type ExecutionContext,
  Get,
  Injectable,
  type INestApplication,
  Post,
  UseGuards,
} from '@nestjs/common';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import { AramoExceptionFilter } from '@aramo/common';
import { TENANT_LIFECYCLE_READER, TenantWriteFreezeInterceptor } from '@aramo/identity-contracts';

import { atsOrg } from './support/org-contract-fake.js';
import { ensureWriteFreezeTenant } from './write-freeze-tenant.js';

// Inc-3 PR-3.7 §4 — the live write-freeze proof. A stub
// guard stands in for JwtAuthGuard: it populates request.authContext for a fixed
// tenant/consumer (the "still-valid token" — the point is that the interceptor
// reads LIVE tenant status, not the token, so a token minted before suspension
// is frozen the instant the tenant flips). The interceptor + AramoExceptionFilter
// are wired exactly as apps/ats-service wires them, so the 403 envelope is real.
//
// D-7(b) S7 (R-8) — ats-service reads the tenant lifecycle through org-service's tenants/status
// contract (ORG_TENANT_STATUS_READER → the interceptor's TENANT_LIFECYCLE_READER), so the reader is the
// spec file's fake org-service and the status flips are seeds on it (no Postgres, no identity table:
// the spec runs in the unit suite). The flip-on-the-live-row behaviour of the stored tenant is
// org-service's, covered by its own specs.

const TENANT_ID = uuidv7();
let CONSUMER: 'recruiter' | 'platform' = 'recruiter';

@Injectable()
class StubAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context
      .switchToHttp()
      .getRequest<{ authContext?: unknown; requestId?: string }>();
    req.authContext = {
      sub: 'u1',
      consumer_type: CONSUMER,
      actor_kind: 'user',
      tenant_id: TENANT_ID,
      scopes: [],
      iat: 0,
      exp: 0,
    };
    req.requestId = 'itest';
    return true;
  }
}

@Controller('__test/write-freeze')
@UseGuards(StubAuthGuard)
class ProbeController {
  @Post()
  write(): { ok: true } {
    return { ok: true };
  }

  @Get()
  read(): { ok: true } {
    return { ok: true };
  }
}

describe(
  'TenantWriteFreezeInterceptor — live suspend/reactivate (org-service tenants/status contract)',
  () => {
    let app: INestApplication;
    let module: TestingModule;

    beforeAll(async () => {
      // Seed the tenant ACTIVE.
      atsOrg().seedTenant({ tenant_id: TENANT_ID, name: 'Write Freeze Co', status: 'ACTIVE' });

      module = await Test.createTestingModule({
        controllers: [ProbeController],
        providers: [
          // D-7(b) S6 — the interceptor (@aramo/identity-contracts) injects its reader by token;
          // ats-service binds it to org-service's tenants/status contract (here the fake's).
          { provide: TENANT_LIFECYCLE_READER, useValue: atsOrg().tenantStatus },
          { provide: APP_INTERCEPTOR, useClass: TenantWriteFreezeInterceptor },
          { provide: APP_FILTER, useClass: AramoExceptionFilter },
        ],
      }).compile();
      app = module.createNestApplication();
      await app.init();
    });

    afterAll(async () => {
      await app?.close();
    });

    it('ACTIVE tenant: POST writes (200)', async () => {
      CONSUMER = 'recruiter';
      await request(app.getHttpServer())
        .post('/__test/write-freeze')
        .expect(201);
    });

    it('SUSPENDED tenant: POST is frozen (403 TENANT_SUSPENDED) but GET still reads (200)', async () => {
      CONSUMER = 'recruiter';
      await ensureWriteFreezeTenant(TENANT_ID, 'SUSPENDED');

      const post = await request(app.getHttpServer())
        .post('/__test/write-freeze')
        .expect(403);
      expect(post.body?.error?.code).toBe('TENANT_SUSPENDED');

      // The still-valid session can READ — the freeze is write-only.
      await request(app.getHttpServer())
        .get('/__test/write-freeze')
        .expect(200);
    });

    it('platform consumer is exempt: POST writes even while SUSPENDED (200)', async () => {
      CONSUMER = 'platform';
      await request(app.getHttpServer())
        .post('/__test/write-freeze')
        .expect(201);
      CONSUMER = 'recruiter';
    });

    it('the lifecycle is read through the contract on every mutation', () => {
      expect(atsOrg().calls.filter((c) => c.port === 'tenantStatus' && c.method === 'findLifecycleById').length).toBeGreaterThan(0);
    });

    it('CLOSED tenant: POST is frozen (403 TENANT_CLOSED)', async () => {
      await ensureWriteFreezeTenant(TENANT_ID, 'CLOSED');
      const post = await request(app.getHttpServer())
        .post('/__test/write-freeze')
        .expect(403);
      expect(post.body?.error?.code).toBe('TENANT_CLOSED');
    });

    it('reactivate → POST writes again (200)', async () => {
      await ensureWriteFreezeTenant(TENANT_ID, 'ACTIVE');
      await request(app.getHttpServer())
        .post('/__test/write-freeze')
        .expect(201);
    });
  },
);

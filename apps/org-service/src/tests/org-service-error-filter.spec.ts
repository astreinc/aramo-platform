import { APP_FILTER } from '@nestjs/core';
import { AramoExceptionFilter } from '@aramo/common';
import { describe, expect, it } from 'vitest';

import { AppModule } from '../app/app.module.js';

// Phase 3 (LOCKED) M-1 — org-service maps AramoError to the error envelope exactly like
// ats-service (ConsentModule's APP_FILTER), auth-service and platform-admin. Without it every
// refusal (403 / 409 …) on the moved routes would surface as a 500.
describe('org-service error envelope', () => {
  it('AppModule registers AramoExceptionFilter as the global APP_FILTER', () => {
    const providers = (Reflect.getMetadata('providers', AppModule) ?? []) as Array<{ provide?: unknown; useClass?: unknown }>;
    expect(providers.some((p) => p.provide === APP_FILTER && p.useClass === AramoExceptionFilter)).toBe(true);
  });
});

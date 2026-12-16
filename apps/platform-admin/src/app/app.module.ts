import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { CommonModule, RequestIdMiddleware } from '@aramo/common';
import { CommerceCallerModule, CommerceSubscriptionsModule } from '@aramo/commerce-contracts';

import { PlatformModule } from './platform/platform.module.js';

// D-7(b) (LOCKED) D-5 (a) — the public Sign signup (and the Personal sweeps) moved to org-service, the owner of
// the tables it writes; platform-admin keeps the operator console only.
@Module({
  // COMMERCE-OWNER-1 (LOCKED) S2 — platform-admin's commerce identity (caller `platform`, COMMERCE_S2S_KEY_PLATFORM).
  imports: [CommonModule, CommerceCallerModule.forRoot('platform'), CommerceSubscriptionsModule, PlatformModule],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestIdMiddleware).forRoutes('*');
  }
}

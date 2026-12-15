import 'reflect-metadata';
import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { assertAuthS2sKeys } from '@aramo/auth-connections';
import { assertOrgS2sKeys } from '@aramo/org-connections';

import { AppModule } from './app/app.module.js';
import { applyTrustProxy } from './trust-proxy.js';

async function bootstrap(): Promise<void> {
  // Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-1 — every authorization resolution is a
  // signed call to org-service with this service's own key (ORG_S2S_KEY_AUTH). A missing key refuses boot;
  // an unset key is never treated as "skip".
  assertOrgS2sKeys('auth-service');
  // D-7(b) (LOCKED) R-2 / R-5, PO ruling H1 — auth-service verifies its sign-in link contracts
  // (aramo-auth-s2s-v1) with each caller's own key: AUTH_S2S_KEY_ORG (account retirement) and
  // AUTH_S2S_KEY_SIGN (sign-in provider read). A missing key refuses boot.
  assertAuthS2sKeys('auth-service');
  const port = process.env['PORT'] ?? 3001;
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  // Front-Door PR-1 (D-PROXY-IP-1 / Ruling 3): trust exactly one proxy hop
  // BEFORE any middleware, so req.ip resolves to the proxy-observed client IP
  // and PortalLoginBudget keys per-client (not the single proxy socket peer).
  applyTrustProxy(app);
  app.use(cookieParser());
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  Logger.log('aramo-core auth-service starting', 'Bootstrap');
  await app.listen(port);
}

void bootstrap();

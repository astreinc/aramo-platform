import 'reflect-metadata';
import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import cookieParser from 'cookie-parser';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { assertAuthS2sKeys } from '@aramo/auth-connections';
import { assertSignS2sKeys } from '@aramo/identity-contracts';
import { assertCommerceS2sKeys } from '@aramo/commerce-contracts';
import { assertOrgS2sKeys } from '@aramo/org-connections';

import { AppModule } from './app/app.module.js';

async function bootstrap(): Promise<void> {
  // Aramo-Org-Microsoft-SharePoint-Phase-3-Amendment-A2-Close-Out-v1_0-LOCKED A2-1 — the organization
  // service-to-service keys this service holds (one per direction). A missing key refuses boot; an
  // unset key is never treated as "skip".
  assertOrgS2sKeys('sign-service');
  // COMMERCE-OWNER-1 (LOCKED) S2 — this service's own commerce key (aramo-commerce-s2s-v1): plan access is a
  // signed commerce call on every guarded request. A missing key refuses boot.
  assertCommerceS2sKeys('sign-service');
  // D-7(b) (LOCKED) R-2 — the sign-in provider read is signed aramo-auth-s2s-v1 with AUTH_S2S_KEY_SIGN.
  assertAuthS2sKeys('sign-service');
  // D-7(b) (LOCKED) R-5 (S4b) — the Personal risk contract's aramo-sign-s2s-v1 key(s); refuse to boot without them.
  assertSignS2sKeys('sign-service');
  const port = process.env['PORT'] ?? 3003;
  // Aramo Sign launch — rawBody keeps the exact bytes of each request so the
  // billing webhook verifies the provider signature over what was actually sent.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true });
  // PX-1 — sender PDF upload travels as base64 JSON (25 MiB source ceiling →
  // ≈34 MiB encoded). Express's default JSON limit (100 KB) would refuse it.
  app.useBodyParser('json', { limit: '36mb' });
  // PX-1 — the sender console authenticates with the HttpOnly `sign` session
  // cookie (consumer-suffixed); JwtAuthGuard reads it from req.cookies when no
  // Authorization header is sent. Unsigned cookies only (same as api/auth-service).
  app.use(cookieParser());
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
  );
  // E-Sign OC v2 (DEC-B) — enable Nest lifecycle signals so the outbound delivery
  // worker stops cleanly (onApplicationShutdown) on SIGTERM/SIGINT.
  app.enableShutdownHooks();
  Logger.log('aramo sign-service starting', 'Bootstrap');
  await app.listen(port);
}

void bootstrap();

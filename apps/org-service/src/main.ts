import 'reflect-metadata';
import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import express from 'express';
import { resolveReleaseRevision } from '@aramo/common';
import { assertSignS2sKeys } from '@aramo/identity-contracts';
import { assertCommerceS2sKeys } from '@aramo/commerce-contracts';
import { assertOrgS2sKeys } from '@aramo/org-connections';
import { assertAuthS2sKeys } from '@aramo/auth-connections';

import { AppModule } from './app/app.module.js';
import { applyTrustProxy } from './trust-proxy.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-1 / M-1 — the organization
// service (:3005). It serves the organization administration that moved from ats-service, with the
// same parsers, ValidationPipe options and trust-proxy hop, so every moved route behaves the same.
async function bootstrap(): Promise<void> {
  // Aramo-Org-Microsoft-SharePoint-Phase-3-Amendment-A2-Close-Out-v1_0-LOCKED A2-1 — the organization
  // service-to-service keys this service holds (one per direction). A missing key refuses boot; an
  // unset key is never treated as "skip".
  assertOrgS2sKeys('org-service');
  // COMMERCE-OWNER-1 (LOCKED) S2 — this service's own commerce key (aramo-commerce-s2s-v1): plan access is a
  // signed commerce call on every guarded request. A missing key refuses boot.
  assertCommerceS2sKeys('org-service');
  // D-7(b) S3b (PO ruling H1) — the account retirement calls auth-service (aramo-auth-s2s-v1, caller org).
  assertAuthS2sKeys('org-service');
  // D-7(b) (LOCKED) R-5 (S4b) — the Personal risk contract's aramo-sign-s2s-v1 key(s); refuse to boot without them.
  assertSignS2sKeys('org-service');
  const port = process.env['PORT'] ?? 3005;
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bodyParser: false });
  applyTrustProxy(app);
  app.use(cookieParser());
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  // GLH-2-A — an unstamped governed image never serves (fail-closed before the socket opens).
  const releaseRevision = resolveReleaseRevision();
  Logger.log(`aramo org-service starting — release revision ${releaseRevision}`, 'Bootstrap');
  await app.listen(port);
}

void bootstrap();

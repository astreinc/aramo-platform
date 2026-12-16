import 'reflect-metadata';
import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import express from 'express';
import { resolveReleaseRevision } from '@aramo/common';
import { assertCommerceS2sKeys } from '@aramo/commerce-contracts';
import { assertOrgS2sKeys } from '@aramo/org-connections';

import { AppModule } from './app/app.module.js';
import { applyTrustProxy } from './trust-proxy.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-1 / S1 — the commerce service (:3007), the only owner of the
// entitlement, subscription and metering schemas. S1 is the skeleton: the composition root, the
// boot checks and the signed-request verifier. Its contracts (§3) land in S2–S5.
async function bootstrap(): Promise<void> {
  // R-2 — the caller keys commerce-service verifies with (one per caller). A missing key refuses
  // boot; an unset key is never treated as "skip".
  assertCommerceS2sKeys('commerce-service');
  // F-5 — commerce-service's own organization key (it calls org's roles/replace and directory reads
  // from S4). Required from S1 so the key is provisioned with the service.
  assertOrgS2sKeys('commerce-service');
  const port = process.env['PORT'] ?? 3007;
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bodyParser: false });
  applyTrustProxy(app);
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
  Logger.log(`aramo commerce-service starting — release revision ${releaseRevision}`, 'Bootstrap');
  await app.listen(port);
}

void bootstrap();

import 'reflect-metadata';
import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { resolveReleaseRevision } from '@aramo/common';
import { assertCommerceS2sKeys } from '@aramo/commerce-contracts';
import { assertOrgS2sKeys } from '@aramo/org-connections';

import { AppModule } from './app/app.module.js';
import { mountCommerceCatalogBodyParser } from './app/ccp/catalog-body-parser.js';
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
  // S4a (R-6) — rawBody keeps the exact bytes of each request so the billing webhooks (Stripe, Razorpay,
  // App Store, Google Play) verify the provider signature over what was actually sent (as sign-service did).
  // The default JSON / urlencoded parsers stay (the signed /internal/commerce/ bodies are bound by body_sha256
  // over the parsed JSON).
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true });
  applyTrustProxy(app);
  // S4a — the billing routes take the Sign session: JwtAuthGuard reads the HttpOnly `sign` session cookie when
  // no Authorization header is sent (unsigned cookies only, as in sign-service).
  app.use(cookieParser());
  // S4c (RQ-2) — the catalog family's own 8 MB body cap; every other route keeps Nest's default parser (see the helper:
  // it must not be mounted as a bare express.json(), or Nest drops its global JSON parser).
  mountCommerceCatalogBodyParser(app);
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  // GLH-2-A — an unstamped governed image never serves (fail-closed before the socket opens).
  const releaseRevision = resolveReleaseRevision();
  // S4a — the billing workers stop cleanly (onApplicationShutdown) on SIGTERM / SIGINT.
  app.enableShutdownHooks();
  Logger.log(`aramo commerce-service starting — release revision ${releaseRevision}`, 'Bootstrap');
  await app.listen(port);
}

void bootstrap();

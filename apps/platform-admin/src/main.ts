import 'reflect-metadata';
import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import express from 'express';
import { assertSignS2sKeys } from '@aramo/identity-contracts';
import { assertCommerceS2sKeys } from '@aramo/commerce-contracts';
import { assertOrgS2sKeys } from '@aramo/org-connections';

import { AppModule } from './app/app.module.js';
import { BILLING_ASSET_UPLOAD_MAX_BODY, BILLING_ASSET_UPLOAD_ROUTE } from './app/platform/billing-asset-upload.constants.js';
import { applyTrustProxy } from './trust-proxy.js';

// AUTHZ-2 bootstrap. Mirrors apps/auth-service main.ts 1:1 — same
// ValidationPipe options, same cookie-parser middleware order. The
// platform-admin app is the Option-1 structural separation of D1 (a
// SEPARATE Nest deployable; platform-tier code physically cannot leak
// into tenant code because they live in different bundles + behind
// different IAM roles + behind different Cognito user pools).
async function bootstrap(): Promise<void> {
  // Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-1 — every authorization resolution is a
  // signed call to org-service with this service's own key (ORG_S2S_KEY_PLATFORM). A missing key refuses boot;
  // an unset key is never treated as "skip".
  assertOrgS2sKeys('platform-admin');
  // COMMERCE-OWNER-1 (LOCKED) S2 — this service's own commerce key (aramo-commerce-s2s-v1): plan access is a
  // signed commerce call on every guarded request. A missing key refuses boot.
  assertCommerceS2sKeys('platform-admin');
  // D-7(b) (LOCKED) R-5 (S4b) — the Personal risk contract's aramo-sign-s2s-v1 key(s); refuse to boot without them.
  assertSignS2sKeys('platform-admin');
  const port = process.env['PORT'] ?? 3002;
  // CCP Billing Products (BP-7): bodyParser is disabled at create() so the Apple review screenshot upload
  // can get a route-scoped JSON parser with a larger limit (the apps/ats-service fixed-form PDF precedent).
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bodyParser: false });
  // Front-Door PR-1 (D-PROXY-IP-1 / Ruling 3): trust exactly one proxy hop
  // BEFORE any middleware. platform-admin has no budget sites today, but the
  // topology is uniform across all three deployables (Ruling 2).
  applyTrustProxy(app);
  // The screenshot upload (JSON { file_name, content_type, content_base64 }, an image of up to 8 MB)
  // is parsed first with its own limit; the global parsers then skip the already-parsed body. Every
  // other route keeps Nest's default parsers (behaviour-preserving).
  app.use(BILLING_ASSET_UPLOAD_ROUTE, express.json({ limit: BILLING_ASSET_UPLOAD_MAX_BODY }));
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use(cookieParser());
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  Logger.log('aramo platform-admin starting', 'Bootstrap');
  await app.listen(port);
}

void bootstrap();

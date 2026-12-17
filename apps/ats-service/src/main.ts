import 'reflect-metadata';
import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import express from 'express';
import { resolveReleaseRevision } from '@aramo/common';
import { assertCommerceS2sKeys } from '@aramo/commerce-contracts';
import { assertOrgS2sKeys } from '@aramo/org-connections';

import { AppModule } from './app.module.js';
import { registerBackgroundJobSchedules } from './jobs/registration.js';
import { applyTrustProxy } from './trust-proxy.js';
import {
  INDEED_APPLY_MAX_BODY_BYTES,
  INDEED_APPLY_WEBHOOK_ROUTE,
} from './webhooks/indeed-apply.constants.js';
import {
  ZOOM_WEBHOOK_MAX_BODY_BYTES,
  ZOOM_WEBHOOK_ROUTE,
} from './communications/zoom-webhook.constants.js';
import {
  SIGN_PUBLIC_WEBHOOK_MAX_BODY_BYTES,
  SIGN_PUBLIC_WEBHOOK_ROUTE,
} from './integrations/sign/esign-webhook.constants.js';
import {
  DOCUSIGN_WEBHOOK_MAX_BODY_BYTES,
  DOCUSIGN_WEBHOOK_ROUTE,
} from './esignature-providers/docusign/docusign-connect.js';
import {
  INTELLIGENCE_EVENTS_MAX_BODY_BYTES,
  INTELLIGENCE_EVENTS_WEBHOOK_ROUTE,
} from './integrations/intelligence/intelligence-webhook.constants.js';

async function bootstrap(): Promise<void> {
  // Aramo-Org-Microsoft-SharePoint-Phase-3-Amendment-A2-Close-Out-v1_0-LOCKED A2-1 — the organization
  // service-to-service keys this service holds (one per direction). A missing key refuses boot; an
  // unset key is never treated as "skip".
  assertOrgS2sKeys('ats-service');
  // COMMERCE-OWNER-1 (LOCKED) S2 — this service's own commerce key (aramo-commerce-s2s-v1): plan access is a
  // signed commerce call on every guarded request. A missing key refuses boot.
  assertCommerceS2sKeys('ats-service');
  const port = process.env['PORT'] ?? 3000;
  // SRC-1 PR-2 (RECON-3c): bodyParser is disabled at create() so we control
  // parser ORDER — the Indeed apply webhook needs the RAW request bytes (the
  // X-Indeed-Signature HMAC covers them), and Express body parsers consume the
  // stream in registration order, so a route-scoped raw parser must be mounted
  // BEFORE the JSON parser. Every OTHER route keeps the default JSON+urlencoded
  // behaviour (re-added explicitly below), untouched.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bodyParser: false,
  });
  // Front-Door PR-1 (D-PROXY-IP-1 / Ruling 3): trust exactly one proxy hop
  // BEFORE any middleware, so req.ip resolves to the proxy-observed client IP
  // and the per-IP budgets key per-client (not the single proxy socket peer).
  applyTrustProxy(app);
  // PR-8.0b directive §8.4: parse cookies so JwtAuthGuard can read the
  // `aramo_access_token` access cookie when the Authorization header is
  // absent. No signed cookies (directive §3 Topic 3).
  app.use(cookieParser());
  // Route-scoped RAW body for the Indeed apply webhook ONLY: raw Buffer, its own
  // larger size cap (base64 resume payloads), mounted at the exact path and
  // BEFORE json — body-parser marks req._body once it reads, so json/urlencoded
  // skip the already-consumed webhook body while parsing every other route.
  app.use(
    INDEED_APPLY_WEBHOOK_ROUTE,
    express.raw({ type: () => true, limit: INDEED_APPLY_MAX_BODY_BYTES }),
  );
  // COMM-B6 — route-scoped RAW body for the Zoom Phone webhook ONLY: the
  // x-zm-signature HMAC-SHA256 covers `v0:{timestamp}:{raw body}`, so the exact
  // signed bytes must survive to the verifier (never the re-serialized JSON).
  app.use(
    ZOOM_WEBHOOK_ROUTE,
    express.raw({ type: () => true, limit: ZOOM_WEBHOOK_MAX_BODY_BYTES }),
  );
  // Documents Amendment A3-4 — route-scoped RAW body for the Aramo Sign public-webhook
  // receiver ONLY: the x-aramo-sign-signature HMAC covers `${timestamp}.${raw
  // body}`, so the exact signed bytes must survive to the verifier (never the
  // re-serialized JSON).
  app.use(
    SIGN_PUBLIC_WEBHOOK_ROUTE,
    express.raw({ type: () => true, limit: SIGN_PUBLIC_WEBHOOK_MAX_BODY_BYTES }),
  );
  // Multi-Provider E-Sign §G — route-scoped RAW body for the DocuSign Connect
  // webhook ONLY: the X-DocuSign-Signature-N HMAC covers the exact raw bytes.
  app.use(
    DOCUSIGN_WEBHOOK_ROUTE,
    express.raw({ type: () => true, limit: DOCUSIGN_WEBHOOK_MAX_BODY_BYTES }),
  );
  // ATI-SEP-1 T8 — route-scoped RAW body for the Talent Intelligence webhook
  // ONLY: the x-aramo-intelligence-signature HMAC covers the exact raw bytes.
  app.use(
    INTELLIGENCE_EVENTS_WEBHOOK_ROUTE,
    express.raw({ type: () => true, limit: INTELLIGENCE_EVENTS_MAX_BODY_BYTES }),
  );
  // Aramo-Documents-Service-Directive-v1_0-LOCKED R-2 (Phase 4a) — the template body-parser limits
  // (fixed-form PDF upload 15 MB, Word import 15 MB, template version content 1 MB) moved with
  // their routes to apps/documents-service/src/main.ts.
  // Restore Nest's default global parsers for every other route (behaviour-
  // preserving — Nest uses express json+urlencoded under the hood).
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  // class-validator at the controller boundary. whitelist+forbidNonWhitelisted
  // enforces the OpenAPI `additionalProperties: false` contract for every DTO.
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  // M5 PR-11 §4.6 — register 4 Aramo Core BullMQ repeating job schedules
  // (Architecture v2.1 §9.2 / Plan v1.5 §M5 Track A item 6). Gated on
  // RedisConnectionConfig.isConfigured so REDIS_URL-less environments boot
  // silently.
  await registerBackgroundJobSchedules(app);
  // GLH-2-A (GLH-2 Release Integrity, R9) — resolve the build-stamped release
  // revision BEFORE the socket opens. In a governed runtime a missing/malformed
  // revision throws here (fail-closed) so an unstamped image never serves; a
  // local runtime resolves the `dev` sentinel and boots normally.
  const releaseRevision = resolveReleaseRevision();
  Logger.log(`aramo-core api starting — release revision ${releaseRevision}`, 'Bootstrap');
  await app.listen(port);
}

void bootstrap();

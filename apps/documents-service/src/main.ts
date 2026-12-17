import 'reflect-metadata';
import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import express from 'express';
import { resolveReleaseRevision } from '@aramo/common';
import { assertCommerceS2sKeys } from '@aramo/commerce-contracts';
import { assertOrgS2sKeys } from '@aramo/org-connections';

import { AppModule } from './app/app.module.js';
import {
  FIXED_FORM_PDF_UPLOAD_MAX_BODY,
  FIXED_FORM_PDF_UPLOAD_ROUTE,
} from './app/document-templates-platform/fixed-form-upload.constants.js';
import { TEMPLATE_CONTENT_WRITE_MAX_BODY, isTemplateContentWrite } from './app/document-templates-platform/template-content-upload.constants.js';
import { WORD_IMPORT_MAX_BODY, WORD_IMPORT_ROUTE } from './app/document-templates-platform/word-import/word-import.constants.js';
import { applyTrustProxy } from './trust-proxy.js';

// Aramo-Documents-Service-Directive-v1_0-LOCKED R-1 / R-2 (Phase 4a) — the documents service (:3006):
// templates and rendering. It serves the template routes that moved from ats-service with the same
// trust-proxy hop, cookie parser, ValidationPipe options and — moved with their routes (R-2) — the
// same route-scoped body-parser limits, mounted BEFORE the global JSON parser exactly as
// apps/ats-service/src/main.ts mounted them, so every moved route behaves the same.
async function bootstrap(): Promise<void> {
  // Aramo-Org-Microsoft-SharePoint-Phase-3-Amendment-A2-Close-Out-v1_0-LOCKED A2-1 — the organization
  // service-to-service keys this service holds (one per direction). A missing key refuses boot; an
  // unset key is never treated as "skip".
  assertOrgS2sKeys('documents-service');
  // COMMERCE-OWNER-1 (LOCKED) S2 — this service's own commerce key (aramo-commerce-s2s-v1): plan access is a
  // signed commerce call on every guarded request. A missing key refuses boot.
  assertCommerceS2sKeys('documents-service');
  const port = process.env['PORT'] ?? 3006;
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bodyParser: false });
  applyTrustProxy(app);
  app.use(cookieParser());
  // TEMPLATE-PRODUCT-1 §7.1 — the fixed-form PDF upload (JSON { content_base64 }, a PDF of up
  // to 10 MB) gets a route-scoped JSON parser with a larger limit, mounted BEFORE the global
  // one (which then skips the already-parsed body). Every other route keeps the default.
  app.use(FIXED_FORM_PDF_UPLOAD_ROUTE, express.json({ limit: FIXED_FORM_PDF_UPLOAD_MAX_BODY }));
  // TEMPLATE-IMPORT-1 W-1 — the Word import (JSON { filename, content_base64 }, a .docx of up to
  // 10 MB) gets the same route-scoped 15 MB parser, also before the global one.
  app.use(WORD_IMPORT_ROUTE, express.json({ limit: WORD_IMPORT_MAX_BODY }));
  // TEMPLATE-CONTENT-2 C-7 — template version content (up to 256 KiB) on the version WRITE
  // routes only, also before the global parser.
  const templateContentJson = express.json({ limit: TEMPLATE_CONTENT_WRITE_MAX_BODY });
  app.use((req: express.Request, res: express.Response, next: express.NextFunction) =>
    isTemplateContentWrite(req.method, req.path) ? templateContentJson(req, res, next) : next(),
  );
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
  Logger.log(`aramo documents-service starting — release revision ${releaseRevision}`, 'Bootstrap');
  await app.listen(port);
}

void bootstrap();

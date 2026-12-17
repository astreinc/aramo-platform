import type { INestApplication } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { json } from 'express';
import { COMMERCE_CCP_CATALOG_MAX_BODY, commerceCcpPath } from '@aramo/commerce-contracts';

// COMMERCE-OWNER-1 S4c (RQ-2) — the console's catalog family carries the Apple review screenshot (up to 8 MB, base64
// in JSON). It gets its own body cap, mounted before Nest's default parser, which then skips the already-parsed body.
//
// The parser is wrapped in a NAMED function on purpose (S7 CI finding). Nest's Express adapter registers its default
// JSON parser only if no router layer is already named `jsonParser`. Mounting express.json() directly, even on one
// path, makes Nest skip its global parser. Every other JSON route then gets `req.body === undefined`: each signed
// /internal/commerce/ POST fails body_sha256 (401) and the Sign billing JSON routes lose their bodies. The wrapper's
// layer is named `commerceCatalogJson`, so the default parser stays (100 kB everywhere else).
export function mountCommerceCatalogBodyParser(app: Pick<INestApplication, 'use'>): void {
  const catalogJson = json({ limit: COMMERCE_CCP_CATALOG_MAX_BODY });
  app.use(commerceCcpPath('catalog'), function commerceCatalogJson(req: Request, res: Response, next: NextFunction): void {
    catalogJson(req, res, next);
  });
}

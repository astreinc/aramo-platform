import 'reflect-metadata';
import { Body, Controller, HttpCode, Module, Post } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { COMMERCE_GRANTS_PATH, buildCommercePost, commerceCcpPath, commerceS2sKey } from '@aramo/commerce-contracts';

import { mountCommerceCatalogBodyParser } from '../app/ccp/catalog-body-parser.js';
import { type CommerceOwner, startCommerceOwner } from '../testing/commerce-owner.js';

// COMMERCE-OWNER-1 S7 (CI finding) — the catalog family's 8 MB parser must not disable Nest's default JSON parser.
// Mounting a bare express.json() on one path made Nest skip its global parser: every other JSON body arrived
// undefined, so each signed /internal/commerce/ POST failed body_sha256 with 401. Database-free.

@Controller()
class EchoController {
  @Post('internal/commerce/echo')
  @HttpCode(200)
  echo(@Body() body: unknown): { body: unknown } {
    return { body: body ?? null };
  }

  @Post(commerceCcpPath('catalog').replace(/^\//, ''))
  @HttpCode(200)
  catalog(@Body() body: unknown): { size: number } {
    return { size: JSON.stringify(body ?? null).length };
  }
}

@Module({ controllers: [EchoController] })
class EchoModule {}

const big = (bytes: number): string => JSON.stringify({ s: 'x'.repeat(bytes) });

describe('commerce-service body parsers (S7)', () => {
  let app: NestExpressApplication;
  let url: string;

  beforeAll(async () => {
    app = await NestFactory.create<NestExpressApplication>(EchoModule, { rawBody: true, logger: false });
    mountCommerceCatalogBodyParser(app);
    await app.listen(0, '127.0.0.1');
    url = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
  });

  const post = (path: string, body: string): Promise<Response> =>
    fetch(`${url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });

  it('every other route still gets a parsed JSON body (Nest keeps its default parser)', async () => {
    const r = await post('/internal/commerce/echo', JSON.stringify({ a: 1, granted_by: null }));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ body: { a: 1, granted_by: null } });
  });

  it('the catalog family accepts a body above the default 100 kB; other routes keep the default cap (413)', async () => {
    const catalog = await post(commerceCcpPath('catalog'), big(300_000));
    expect(catalog.status).toBe(200);
    expect(((await catalog.json()) as { size: number }).size).toBeGreaterThan(300_000);
    expect((await post('/internal/commerce/echo', big(300_000))).status).toBe(413);
  });
});

describe('the commerce owner harness boots like main.ts: a signed POST passes body_sha256 (S7)', () => {
  let owner: CommerceOwner;
  const saved = process.env['DATABASE_URL'];

  beforeAll(async () => {
    // Unreachable on purpose: the request must clear the signature and the body digest, then fail at the database.
    process.env['DATABASE_URL'] = 'postgresql://nobody:nothing@127.0.0.1:1/none';
    owner = await startCommerceOwner();
  }, 60_000);

  afterAll(async () => {
    await owner?.close();
    if (saved === undefined) delete process.env['DATABASE_URL'];
    else process.env['DATABASE_URL'] = saved;
  });

  it('a signed grants POST is not refused as body_digest_mismatch', async () => {
    const body = { tenant_id: '00000000-0000-4000-8000-000000000001', capabilities: ['sign'], granted_source: 'PROVISIONING', granted_by: null };
    const req = buildCommercePost({ baseUrl: owner.url, path: COMMERCE_GRANTS_PATH, body, caller: 'org', secret: commerceS2sKey('org') as string, nowSec: Math.floor(Date.now() / 1000) });
    const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
    const text = await res.text();
    expect(text).not.toContain('body_digest_mismatch');
    expect(res.status).not.toBe(401);
  }, 60_000);
});

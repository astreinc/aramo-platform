import { Body, Controller, Get, Header, HttpCode, HttpStatus, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AramoError, RequestId } from '@aramo/common';
import {
  COMMERCE_USAGE_MAX_EVENTS,
  COMMERCE_UUID_RE,
  commerceS2sBodyDigest,
  decodeCommerceWire,
  encodeCommerceWire,
  usageIngestEventProblem,
  type UsageIngestEventV1,
  type UsageIngestSource,
} from '@aramo/commerce-contracts';
import { UsageIngestService } from '@aramo/subscription';

import { CommerceS2sRequestGuard, verifiedCommerceS2sCaller } from '../s2s/commerce-s2s-request.guard.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-8 + F-2 (S5) — the usage contracts (paths = @aramo/commerce-contracts
// COMMERCE_USAGE_EVENTS_PATH / COMMERCE_USAGE_SUMMARY_PATH; callers in COMMERCE_S2S_ROUTE_CALLERS):
//   POST usage-events  (ats, sign) — a batch (1..COMMERCE_USAGE_MAX_EVENTS) from a product usage outbox; the
//                       source of every event is the VERIFIED caller (never a body field). Answers one result per
//                       event (recorded / duplicate / refused). The body is bound by body_sha256, then wire-decoded.
//   GET  usage/summary (ats) — the tenant-reset PRESERVE count of metering."UsageEvent" as of a time (F-2).
// Never cached. A malformed body or parameter is 400 VALIDATION_ERROR (the relay keeps the batch and logs it).

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

function invalid(requestId: string, field: string): AramoError {
  return new AramoError('VALIDATION_ERROR', `${field} is missing or not valid`, 400, { requestId, details: { reason: `invalid_${field}`, field } });
}

@Controller('internal/commerce')
@UseGuards(CommerceS2sRequestGuard)
export class UsageInternalController {
  constructor(private readonly usage: UsageIngestService) {}

  @Post('usage-events')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async ingest(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @Req() req: Request, @RequestId() requestId: string): Promise<unknown> {
    if (typeof digest !== 'string' || digest !== commerceS2sBodyDigest(raw)) {
      throw new AramoError('AUTH_REQUIRED', 'commerce service request body does not match its signature', 401, { requestId, details: { reason: 'body_digest_mismatch' } });
    }
    let b: unknown;
    try {
      b = decodeCommerceWire(raw);
    } catch {
      throw invalid(requestId, 'body');
    }
    if (!isObj(b) || !Array.isArray(b['events']) || b['events'].length === 0 || b['events'].length > COMMERCE_USAGE_MAX_EVENTS) throw invalid(requestId, 'events');
    const events = b['events'] as unknown[];
    events.forEach((e) => {
      const problem = usageIngestEventProblem(e);
      if (problem !== null) throw invalid(requestId, problem);
    });
    const ids = new Set(events.map((e) => (e as UsageIngestEventV1).event_id));
    if (ids.size !== events.length) throw invalid(requestId, 'event_id');
    const source = verifiedCommerceS2sCaller(req) as UsageIngestSource;
    return encodeCommerceWire({ results: await this.usage.ingest(source, events as UsageIngestEventV1[]) });
  }

  @Get('usage/summary')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async summary(@Query('tenant_id') tenant_id: unknown, @Query('as_of') as_of: unknown, @RequestId() requestId: string): Promise<unknown> {
    if (typeof tenant_id !== 'string' || !COMMERCE_UUID_RE.test(tenant_id)) throw invalid(requestId, 'tenant_id');
    if (typeof as_of !== 'string' || !ISO.test(as_of) || Number.isNaN(Date.parse(as_of))) throw invalid(requestId, 'as_of');
    return encodeCommerceWire(await this.usage.summary(tenant_id, new Date(as_of)));
  }
}

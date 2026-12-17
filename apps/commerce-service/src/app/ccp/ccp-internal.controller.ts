import { Body, Controller, Header, HttpCode, HttpStatus, Post, Query, UseGuards } from '@nestjs/common';
import { RequestId } from '@aramo/common';

import { CommerceS2sRequestGuard } from '../s2s/commerce-s2s-request.guard.js';

import { CcpDispatcher } from './ccp-dispatcher.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) S4c / R-7, PO ruling RQ-2 — the platform console contracts: ONE signed route per
// CCP controller family (19), caller `platform` only (COMMERCE_S2S_ROUTE_CALLERS), private network only (/internal/ is
// never proxied by nginx). Each takes { op, args } (@aramo/commerce-contracts ccp-contract.ts) and is answered by
// CcpDispatcher. The literal paths equal commerceCcpPath(family) (the contract spec pins the parity). Never cached.
@Controller('internal/commerce/ccp')
@UseGuards(CommerceS2sRequestGuard)
export class CcpInternalController {
  constructor(private readonly dispatcher: CcpDispatcher) {}

  @Post('apply')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  apply(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    return this.dispatcher.call('apply', digest, raw, requestId);
  }

  @Post('audit')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  audit(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    return this.dispatcher.call('audit', digest, raw, requestId);
  }

  @Post('billing-adjustments')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  billingAdjustments(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    return this.dispatcher.call('billing-adjustments', digest, raw, requestId);
  }

  @Post('billing-regions')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  billingRegions(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    return this.dispatcher.call('billing-regions', digest, raw, requestId);
  }

  @Post('billing-status')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  billingStatus(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    return this.dispatcher.call('billing-status', digest, raw, requestId);
  }

  @Post('billing')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  billing(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    return this.dispatcher.call('billing', digest, raw, requestId);
  }

  @Post('catalog')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  catalog(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    return this.dispatcher.call('catalog', digest, raw, requestId);
  }

  @Post('change-requests')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  changeRequests(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    return this.dispatcher.call('change-requests', digest, raw, requestId);
  }

  @Post('contract-payments')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  contractPayments(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    return this.dispatcher.call('contract-payments', digest, raw, requestId);
  }

  @Post('contracts')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  contracts(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    return this.dispatcher.call('contracts', digest, raw, requestId);
  }

  @Post('conversions')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  conversions(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    return this.dispatcher.call('conversions', digest, raw, requestId);
  }

  @Post('finance')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  finance(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    return this.dispatcher.call('finance', digest, raw, requestId);
  }

  @Post('governance')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  governance(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    return this.dispatcher.call('governance', digest, raw, requestId);
  }

  @Post('observability')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  observability(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    return this.dispatcher.call('observability', digest, raw, requestId);
  }

  @Post('refund-report')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  refundReport(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    return this.dispatcher.call('refund-report', digest, raw, requestId);
  }

  @Post('revenue')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  revenue(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    return this.dispatcher.call('revenue', digest, raw, requestId);
  }

  @Post('subscriptions')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  subscriptions(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    return this.dispatcher.call('subscriptions', digest, raw, requestId);
  }

  @Post('support-extension')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  supportExtension(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    return this.dispatcher.call('support-extension', digest, raw, requestId);
  }

  @Post('usage')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  usage(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    return this.dispatcher.call('usage', digest, raw, requestId);
  }
}

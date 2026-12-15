import { Body, Controller, Delete, Get, Headers, HttpCode, HttpStatus, Param, Post, Put, Query, Res, UseFilters } from '@nestjs/common';
import { AramoExceptionFilter, RequestId } from '@aramo/common';
import { AuthContext, type AuthContextType } from '@aramo/auth';
import { ESIGN_SCOPE, EsignSenderBoundary } from '@aramo/identity-contracts';
import type { Response } from 'express';

import { envelopeEtag, idempotencyKey, senderHttp } from '../sender/envelope-contracts.js';
import { ESIGN_CREATE_SCOPE, ESIGN_READ_SCOPE } from '../sender/sender-context.service.js';

import { SignSharePointService } from './sharepoint.service.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-7 — SharePoint on the authenticated
// sender surface (sign.aramo.ai/v1/sign/sender/*, already proxied by nginx). Business only (R-9);
// the plan key sign.cloud_sharepoint (R-8) and the organization's Microsoft 365 connection decide
// the rest (sharepoint.service.ts).
//   GET    sharepoint/filing                        any workspace reader (`can_manage` tells the console)
//   PUT    sharepoint/filing                        sign:settings:manage (Sign admin): choose the library
//   DELETE sharepoint/filing                        sign:settings:manage: turn filing off
//   GET    sharepoint/sites/:site_id/libraries      a granted site's document libraries
//   GET    sharepoint/sources                       the picker's libraries (all granted sites)
//   GET    sharepoint/items                         folders and files of one granted library
//   POST   envelopes/:id/documents/sharepoint-import  add a file to a draft (the same upload)
//   GET    envelopes/:id/sharepoint-copy            "Filed in SharePoint · Open"
@Controller('v1/sign/sender')
@UseFilters(AramoExceptionFilter)
export class SignSharePointController {
  constructor(private readonly sharepoint: SignSharePointService) {}

  private async run<T>(requestId: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      throw senderHttp(e, requestId);
    }
  }

  @Get('sharepoint/filing')
  @EsignSenderBoundary(ESIGN_READ_SCOPE)
  filing(@AuthContext() auth: AuthContextType, @RequestId() requestId: string) {
    return this.run(requestId, () => this.sharepoint.filingView(auth, requestId));
  }

  @Put('sharepoint/filing')
  @EsignSenderBoundary(ESIGN_SCOPE.SETTINGS_MANAGE)
  putFiling(@AuthContext() auth: AuthContextType, @RequestId() requestId: string, @Body() body: { site_id?: unknown; drive_id?: unknown; folder_path?: unknown }) {
    return this.run(requestId, () => this.sharepoint.putFiling(auth, body, requestId));
  }

  @Delete('sharepoint/filing')
  @EsignSenderBoundary(ESIGN_SCOPE.SETTINGS_MANAGE)
  disableFiling(@AuthContext() auth: AuthContextType, @RequestId() requestId: string) {
    return this.run(requestId, () => this.sharepoint.disableFiling(auth, requestId));
  }

  @Get('sharepoint/sites/:site_id/libraries')
  @EsignSenderBoundary(ESIGN_READ_SCOPE)
  libraries(@AuthContext() auth: AuthContextType, @RequestId() requestId: string, @Param('site_id') site_id: string) {
    return this.run(requestId, () => this.sharepoint.siteLibraries(auth, site_id, requestId));
  }

  @Get('sharepoint/sources')
  @EsignSenderBoundary(ESIGN_READ_SCOPE)
  sources(@AuthContext() auth: AuthContextType, @RequestId() requestId: string) {
    return this.run(requestId, () => this.sharepoint.sources(auth, requestId));
  }

  @Get('sharepoint/items')
  @EsignSenderBoundary(ESIGN_READ_SCOPE)
  items(
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
    @Query('site_id') site_id?: string,
    @Query('drive_id') drive_id?: string,
    @Query('folder_id') folder_id?: string,
    @Query('q') q?: string,
    @Query('cursor') cursor?: string,
    @Query('folders') folders?: string,
    @Query('include_word') include_word?: string,
  ) {
    return this.run(requestId, () => this.sharepoint.items(auth, { site_id, drive_id, folder_id, q, cursor, folders, include_word }, requestId));
  }

  // Import: the same answer (and ETag) as POST envelopes/:id/documents.
  @Post('envelopes/:id/documents/sharepoint-import')
  @HttpCode(HttpStatus.CREATED)
  @EsignSenderBoundary(ESIGN_CREATE_SCOPE)
  importFile(
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
    @Param('id') id: string,
    @Body() body: { site_id?: unknown; drive_id?: unknown; file_id?: unknown },
    @Res({ passthrough: true }) res: Response,
    @Headers('if-match') ifMatch?: string,
    @Headers('idempotency-key') idemKey?: string,
  ) {
    return this.run(requestId, async () => {
      const key = idempotencyKey(idemKey, requestId);
      const out = await this.sharepoint.importFile(auth, id, body, requestId, { ...(ifMatch !== undefined ? { ifMatch } : {}), ...(key !== undefined ? { idempotencyKey: key } : {}) });
      if (typeof out.revision === 'number') res.setHeader('ETag', envelopeEtag(id, out.revision));
      return out;
    });
  }

  @Get('envelopes/:id/sharepoint-copy')
  @EsignSenderBoundary(ESIGN_READ_SCOPE)
  copy(@AuthContext() auth: AuthContextType, @RequestId() requestId: string, @Param('id') id: string) {
    return this.run(requestId, () => this.sharepoint.copy(auth, id, requestId));
  }
}

import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Req, UseFilters } from '@nestjs/common';
import { AramoExceptionFilter, RequestId } from '@aramo/common';
import type { Request } from 'express';

import { toHttp } from '../esign-http.controller.js';
import { clientIp } from '../personal/personal-send.gate.js';

import { SignFormsService } from './sign-forms.service.js';

// Aramo-Sign-Forms-1-Directive-v1_0-LOCKED (b4154667) R-3 — the PUBLIC form routes (no sign-in). The
// link token is the only credential; an unknown or closed link reads as not found (nothing revealed).
//
//   GET  /v1/sign/forms/public/:token          the form's name, the account's name, whether it is open
//   POST /v1/sign/forms/public/:token/start    { name, email, robot_token } → a code to that email
//   POST /v1/sign/forms/public/:token/verify   { name, email, code } → the envelope is created and sent,
//                                              and the respondent's signing session token is returned
//
// Budgeted per client address in the service, per form and email by the code rules, and at the nginx
// edge (zone sign_form).
@Controller('v1/sign/forms/public')
@UseFilters(AramoExceptionFilter)
export class SignFormsPublicController {
  constructor(private readonly forms: SignFormsService) {}

  private async run<T>(requestId: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Get(':token')
  view(@Param('token') token: string, @RequestId() requestId: string) {
    return this.run(requestId, () => this.forms.publicView(token, requestId));
  }

  @Post(':token/start')
  @HttpCode(HttpStatus.ACCEPTED)
  start(@Param('token') token: string, @Body() body: Record<string, unknown>, @Req() req: Request, @RequestId() requestId: string) {
    return this.run(requestId, () => this.forms.start(token, body ?? {}, clientIp(req), requestId));
  }

  @Post(':token/verify')
  @HttpCode(HttpStatus.OK)
  verify(@Param('token') token: string, @Body() body: Record<string, unknown>, @Req() req: Request, @RequestId() requestId: string) {
    return this.run(requestId, () => this.forms.verify(token, body ?? {}, clientIp(req), requestId));
  }
}

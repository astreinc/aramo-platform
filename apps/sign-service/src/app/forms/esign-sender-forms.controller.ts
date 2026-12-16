import { Body, Controller, Get, HttpCode, HttpStatus, Param, Patch, Post, UseFilters } from '@nestjs/common';
import { AramoExceptionFilter, RequestId } from '@aramo/common';
import { AuthContext, type AuthContextType } from '@aramo/auth';
import { EsignSenderBoundary } from '@aramo/identity-contracts';

import { toHttp } from '../esign-http.controller.js';
import { ESIGN_CREATE_SCOPE } from '../sender/sender-context.service.js';

import { SignFormsService } from './sign-forms.service.js';

// Aramo-Sign-Forms-1-Directive-v1_0-LOCKED (b4154667) R-2 — the publisher's Forms routes (signed in,
// the sender zone). Every route also runs SignFormsService.assertMayManage: sign.forms launched, a
// plan that includes templates, the template / create / send permissions. A form is visible to its
// publisher, and to a user who may manage every envelope.
//
//   GET    /v1/sign/sender/forms                     the forms
//   GET    /v1/sign/sender/forms/templates           the templates, each with whether it can be a form
//   POST   /v1/sign/sender/forms                     publish a template as a form
//   GET    /v1/sign/sender/forms/:id                 one form and its responses
//   PATCH  /v1/sign/sender/forms/:id                 settings (name, limit, expiry, duplicate window)
//   POST   /v1/sign/sender/forms/:id/pause | resume | close | new-link | update-version
@Controller('v1/sign/sender/forms')
@UseFilters(AramoExceptionFilter)
export class EsignSenderFormsController {
  constructor(private readonly forms: SignFormsService) {}

  private async run<T>(requestId: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Get()
  @EsignSenderBoundary(ESIGN_CREATE_SCOPE)
  list(@AuthContext() auth: AuthContextType, @RequestId() requestId: string) {
    return this.run(requestId, () => this.forms.list(auth, requestId));
  }

  @Get('templates')
  @EsignSenderBoundary(ESIGN_CREATE_SCOPE)
  templates(@AuthContext() auth: AuthContextType, @RequestId() requestId: string) {
    return this.run(requestId, () => this.forms.templateChoices(auth, requestId));
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @EsignSenderBoundary(ESIGN_CREATE_SCOPE)
  create(@AuthContext() auth: AuthContextType, @RequestId() requestId: string, @Body() body: Record<string, unknown>) {
    return this.run(requestId, () => this.forms.create(auth, body ?? {}, requestId));
  }

  @Get(':id')
  @EsignSenderBoundary(ESIGN_CREATE_SCOPE)
  get(@AuthContext() auth: AuthContextType, @RequestId() requestId: string, @Param('id') id: string) {
    return this.run(requestId, () => this.forms.get(auth, id, requestId));
  }

  @Patch(':id')
  @EsignSenderBoundary(ESIGN_CREATE_SCOPE)
  update(@AuthContext() auth: AuthContextType, @RequestId() requestId: string, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.run(requestId, () => this.forms.update(auth, id, body ?? {}, requestId));
  }

  @Post(':id/pause')
  @HttpCode(HttpStatus.OK)
  @EsignSenderBoundary(ESIGN_CREATE_SCOPE)
  pause(@AuthContext() auth: AuthContextType, @RequestId() requestId: string, @Param('id') id: string) {
    return this.run(requestId, () => this.forms.pause(auth, id, requestId));
  }

  @Post(':id/resume')
  @HttpCode(HttpStatus.OK)
  @EsignSenderBoundary(ESIGN_CREATE_SCOPE)
  resume(@AuthContext() auth: AuthContextType, @RequestId() requestId: string, @Param('id') id: string) {
    return this.run(requestId, () => this.forms.resume(auth, id, requestId));
  }

  @Post(':id/close')
  @HttpCode(HttpStatus.OK)
  @EsignSenderBoundary(ESIGN_CREATE_SCOPE)
  close(@AuthContext() auth: AuthContextType, @RequestId() requestId: string, @Param('id') id: string) {
    return this.run(requestId, () => this.forms.close(auth, id, requestId));
  }

  @Post(':id/new-link')
  @HttpCode(HttpStatus.OK)
  @EsignSenderBoundary(ESIGN_CREATE_SCOPE)
  newLink(@AuthContext() auth: AuthContextType, @RequestId() requestId: string, @Param('id') id: string) {
    return this.run(requestId, () => this.forms.newLink(auth, id, requestId));
  }

  @Post(':id/update-version')
  @HttpCode(HttpStatus.OK)
  @EsignSenderBoundary(ESIGN_CREATE_SCOPE)
  updateVersion(@AuthContext() auth: AuthContextType, @RequestId() requestId: string, @Param('id') id: string) {
    return this.run(requestId, () => this.forms.updateVersion(auth, id, requestId));
  }
}

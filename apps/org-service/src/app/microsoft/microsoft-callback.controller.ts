import { Controller, Get, Query, Res } from '@nestjs/common';
import type { Response } from 'express';

import { OrgMicrosoftConnectionService } from './microsoft-connection.service.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-3 — the ONE fixed Microsoft redirect
// URI, https://sign.aramo.ai/v1/org/microsoft/callback (literal = ORG_MICROSOFT_CALLBACK_PATH), for
// the admin consent AND the one-time delegated site grant / removal; the single-use state names
// which. Intentionally NOT behind JwtAuthGuard (the COMM-C2B precedent): Microsoft redirects the
// browser here, and the request is authenticated by the single-use, 10-minute state bound to the
// tenant and the admin. It always answers 302 to the panel page with
// ?microsoft=connected|site_granted|site_removed|cancelled|error[&reason=<code>] — never a token,
// never state. nginx logs this location at `crit` only (?code= is a credential).
@Controller('v1/org/microsoft/callback')
export class OrgMicrosoftCallbackController {
  constructor(private readonly service: OrgMicrosoftConnectionService) {}

  @Get()
  async callback(@Query() query: Record<string, unknown>, @Res() res: Response): Promise<void> {
    const url = await this.service.completeCallback(query);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.redirect(302, url);
  }
}

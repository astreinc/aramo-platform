import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { AramoError, RequestId } from '@aramo/common';
import { InvitationLifecycleService } from '@aramo/identity';

// Invite-S2 (Pattern-2) — the PUBLIC (un-guarded) invitation-acceptance endpoint
// (POST /v1/invitations/accept). No JwtAuthGuard: the invitee has no session yet; the authority is
// the single-use token in the body. Phase 3 (LOCKED) M-1 / M-2 — moved unchanged from ats-service;
// org-service is its only host.
@Controller('v1/invitations')
export class PublicInvitationController {
  constructor(private readonly invitations: InvitationLifecycleService) {}

  @Post('accept')
  @HttpCode(HttpStatus.OK)
  async accept(@Body() body: unknown, @RequestId() requestId: string): Promise<{ status: string; tenant_id: string }> {
    const token = parseAcceptBody(body, requestId);
    return this.invitations.acceptInvitation({ raw_token: token, request_id: requestId });
  }
}

function parseAcceptBody(body: unknown, requestId: string): string {
  if (typeof body !== 'object' || body === null) {
    throw new AramoError('VALIDATION_ERROR', 'request body required', 400, { requestId, details: { reason: 'missing_body' } });
  }
  const token = (body as Record<string, unknown>)['token'];
  if (typeof token !== 'string' || token.trim().length === 0) {
    throw new AramoError('VALIDATION_ERROR', 'token is required', 400, { requestId, details: { reason: 'missing_token' } });
  }
  return token;
}

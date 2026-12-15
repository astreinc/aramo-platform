import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ORG_IDENTITY_DIRECTORY, type OrgIdentityDirectory } from '@aramo/org-connections';
import { MAILER_PORT, type MailerPort } from '@aramo/mailer';
import type { SignWebhookSubscriptionRow } from '@aramo/sign';

import { tenantOwnerEmail } from '../org-directory/sign-org-directory.js';

// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-4.6 — when a webhook is switched off
// after repeated failed deliveries, the organization is told by email: the Sign admin who
// created the webhook (while still an active member) and the organization's owner. The email
// names the address and how to switch it back on; it carries no agreement data.

@Injectable()
export class SignWebhookDisabledNotice {
  private readonly log = new Logger(SignWebhookDisabledNotice.name);

  constructor(
    // D-7(b) R-3 — the people come from org-service's read contracts (users/by-id, memberships, tenants/by-id).
    @Inject(ORG_IDENTITY_DIRECTORY) private readonly org: OrgIdentityDirectory,
    @Optional() @Inject(MAILER_PORT) private readonly mailer?: MailerPort,
  ) {}

  async send(sub: Pick<SignWebhookSubscriptionRow, 'id' | 'tenant_id' | 'target_url' | 'created_by'>): Promise<number> {
    if (this.mailer === undefined || sub.tenant_id === null) return 0;
    const to = new Set<string>();
    if (sub.created_by !== null) {
      const user = await this.org.user({ tenant_id: sub.tenant_id, user_id: sub.created_by });
      const member = user === null ? null : await this.org.membership({ tenant_id: sub.tenant_id, user_id: user.user_id });
      if (user !== null && user.is_active && user.deactivated_at === null && member !== null && member.is_active) to.add(user.email);
    }
    const owner = await tenantOwnerEmail(this.org, sub.tenant_id);
    if (owner !== null) to.add(owner.email);
    const host = (() => {
      try {
        return new URL(sub.target_url).host;
      } catch {
        return 'your webhook address';
      }
    })();
    const subject = 'Aramo Sign switched off a webhook that kept failing';
    const text = [
      `Aramo Sign could not deliver events to ${host} after many tries, so it switched that webhook off.`,
      '',
      'Nothing was lost on the Aramo Sign side. Fix the address, then switch the webhook back on in Aramo Sign: Settings → Integrations → Webhooks.',
    ].join('\n');
    const html = `<p>Aramo Sign could not deliver events to <strong>${escapeHtml(host)}</strong> after many tries, so it switched that webhook off.</p><p>Nothing was lost on the Aramo Sign side. Fix the address, then switch the webhook back on in Aramo Sign: Settings → Integrations → Webhooks.</p>`;
    let sent = 0;
    for (const email of to) {
      try {
        await this.mailer.send({ to: email, subject, html, text });
        sent += 1;
      } catch (e) {
        this.log.warn(`webhook disabled notice failed subscription=${sub.id} error=${(e as Error).message}`);
      }
    }
    this.log.log(`webhook auto-disabled subscription=${sub.id} tenant=${sub.tenant_id} notices=${sent}`);
    return sent;
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

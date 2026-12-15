import { Inject, Injectable } from '@nestjs/common';
import { ORG_IDENTITY_DIRECTORY, type OrgIdentityDirectory } from '@aramo/org-connections';
import { type SenderContact, type SenderDirectoryPort } from '@aramo/sign';

// Aramo Sign launch — binds the E-Sign SenderDirectoryPort to the organization directory.
// A contact is returned only for an ACTIVE user whose membership is in the envelope's
// tenant: an envelope can never leak a notification across tenants.
// D-7(b) R-3 — read from org-service's contracts (memberships, users/by-id), not the identity tables.
@Injectable()
export class IdentitySenderDirectoryAdapter implements SenderDirectoryPort {
  constructor(@Inject(ORG_IDENTITY_DIRECTORY) private readonly org: OrgIdentityDirectory) {}

  async findSender(tenant_id: string, user_id: string): Promise<SenderContact | null> {
    const membership = await this.org.membership({ tenant_id, user_id });
    if (membership === null) return null;
    const user = await this.org.user({ tenant_id, user_id });
    if (user === null || !user.is_active) return null;
    return { email: user.email, name: user.display_name ?? user.email };
  }
}

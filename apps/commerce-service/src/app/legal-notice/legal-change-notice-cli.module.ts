import { type DynamicModule, Module } from '@nestjs/common';
import { MailerModule } from '@aramo/mailer';
import { ORG_IDENTITY_DIRECTORY, OrgIdentityDirectoryHttpClient } from '@aramo/org-connections';
import { LegalChangeNoticeRepository, SubscriptionPrismaService } from '@aramo/subscription';

// Privacy Notice 1.1 remediation E-6 — the minimal application context of the operator
// command: the account-holder read (D-7(b) R-3 / S2: org-service's GET /internal/org/account-holders
// through OrgIdentityDirectoryHttpClient, caller commerce since COMMERCE-OWNER-1 S6 — no identity database read here), the
// subscription evidence store and, in send
// mode only, the mailer (MailerModule binds SES, the stub or the local outbox from
// MAILER_PROVIDER, failing loud on misconfiguration). A dry run never binds a mailer.
// No HTTP server, no workers, no schedulers.
@Module({})
export class LegalChangeNoticeCliModule {
  static forMode(mode: 'DRY_RUN' | 'SEND'): DynamicModule {
    return {
      module: LegalChangeNoticeCliModule,
      imports: mode === 'SEND' ? [MailerModule] : [],
      providers: [
        { provide: ORG_IDENTITY_DIRECTORY, useFactory: () => new OrgIdentityDirectoryHttpClient({ caller: 'commerce' }) },
        SubscriptionPrismaService,
        LegalChangeNoticeRepository,
      ],
    };
  }
}

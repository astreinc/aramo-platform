import { Injectable, Logger, Optional, type OnModuleDestroy } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';

import { PrismaClient } from '../../../prisma/generated/client/client.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-1 / R-4 — the Prisma client of
// schema `org_integration`. org-service binds it to WRITE (aramo_org_rw); sign-service binds it to
// READ through OrgMicrosoftReaderV1 (aramo_sign_rw has SELECT only, so a write from Sign fails at
// the database). Same lazy-validation shape as every per-module PrismaService (identity, settings):
// an inert constructor, DATABASE_URL validated at the first connect, disconnect on shutdown.
@Injectable()
export class OrgIntegrationPrismaService extends PrismaClient implements OnModuleDestroy {
  private readonly logger = new Logger('PrismaService (org_integration)');
  private readonly explicitUrl?: string;
  private validated = false;

  constructor(@Optional() databaseUrl?: string) {
    super({
      adapter: new PrismaPg({
        connectionString: databaseUrl ?? process.env['DATABASE_URL'] ?? '',
      }),
    });
    this.explicitUrl = databaseUrl;
  }

  override async $connect(): Promise<void> {
    if (!this.validated) {
      const url = this.explicitUrl ?? process.env['DATABASE_URL'];
      if (url === undefined || url.length === 0) {
        throw new Error('DATABASE_URL is not configured');
      }
      this.validated = true;
    }
    await super.$connect();
    this.logger.log('prisma_service_connected org_integration');
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}

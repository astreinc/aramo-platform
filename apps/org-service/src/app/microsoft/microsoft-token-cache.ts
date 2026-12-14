import { Injectable } from '@nestjs/common';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-4 — app-only Graph tokens are cached
// IN MEMORY only (never Redis, never the database, never disk), per Aramo tenant, until one minute
// before they expire. Disconnect and a product switch-off drop the tenant's entry.

export const ORG_MICROSOFT_TOKEN_REFRESH_MARGIN_MS = 60_000;

interface Entry {
  access_token: string;
  expires_at_ms: number;
  ms_tenant_id: string;
}

@Injectable()
export class OrgMicrosoftTokenCache {
  private readonly entries = new Map<string, Entry>();

  /** A cached token still valid for more than the margin, for exactly this Microsoft tenant. */
  get(tenantId: string, msTenantId: string, nowMs: number = Date.now()): { access_token: string; expires_at_ms: number } | null {
    const e = this.entries.get(tenantId);
    if (e === undefined) return null;
    if (e.ms_tenant_id !== msTenantId || nowMs >= e.expires_at_ms - ORG_MICROSOFT_TOKEN_REFRESH_MARGIN_MS) {
      this.entries.delete(tenantId);
      return null;
    }
    return { access_token: e.access_token, expires_at_ms: e.expires_at_ms };
  }

  set(tenantId: string, msTenantId: string, accessToken: string, expiresAtMs: number): void {
    this.entries.set(tenantId, { access_token: accessToken, expires_at_ms: expiresAtMs, ms_tenant_id: msTenantId });
  }

  invalidate(tenantId: string): void {
    this.entries.delete(tenantId);
  }

  size(): number {
    return this.entries.size;
  }
}

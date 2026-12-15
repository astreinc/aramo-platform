import { Inject, Injectable } from '@nestjs/common';
import { extractTenantSlugFromHost } from '@aramo/identity-contracts';
import { ORG_SIGN_IN_DIRECTORY, type OrgSignInDirectory } from '@aramo/org-connections';
import type { HostContext, HostContextDirectory } from '@aramo/auth-core';

// Auth-Decoupling PR-5a (ADR-0021 §2) — the Aramo-side adapter implementing auth's
// HostContextDirectory. It OWNS slug extraction (R-P5a-1): extractTenantSlugFromHost
// (host, APP_ROOT_DOMAIN) → the active tenant at that slug → { context_id,
// identity_provider } | null. D-7(b) R-2: the tenant comes from org-service's sign-in host read
// (GET /internal/org/sign-in/host, signed as `auth`).
//
// FAIL-OPEN verbatim (R-P5a-4): every null case of extractTenantSlugFromHost
// (empty hostname, wrong suffix, bare apex, multi-label) → null; an inactive/absent
// tenant → null; ANY error (org-service unreachable included) → null (caught). It NEVER
// throws where the old inline code returned null.
@Injectable()
export class IdentityHostContextAdapter implements HostContextDirectory {
  constructor(@Inject(ORG_SIGN_IN_DIRECTORY) private readonly org: OrgSignInDirectory) {}

  async resolveByHost(host: string): Promise<HostContext | null> {
    try {
      const rootDomain = process.env['APP_ROOT_DOMAIN'] ?? 'aramo.ai';
      const slug = extractTenantSlugFromHost(host, rootDomain);
      if (slug === null) return null;
      const tenant = await this.org.hostBySlug(slug);
      if (tenant === null) return null;
      return { context_id: tenant.tenant_id, identity_provider: tenant.identity_provider ?? null };
    } catch {
      // Fail-open — a resolution error is a miss, never a throw.
      return null;
    }
  }
}

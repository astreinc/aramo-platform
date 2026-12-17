import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  UseGuards,
} from '@nestjs/common';
import { AramoError, RequestId } from '@aramo/common';
import { AuthContext, JwtAuthGuard, type AuthContextType } from '@aramo/auth';
import { RolesGuard } from '@aramo/authorization';
import { EntitlementGuard, RequireCapability } from '@aramo/commerce-contracts';
import { ORG_IDENTITY_DIRECTORY, type OrgIdentityDirectory, type OrgMeV1, type OrgMeViewV1 } from '@aramo/org-connections';

// Aramo-Identity-Me-Endpoint-UserMenu-Directive-v1_0 — GET /v1/me.
//
// The "who am I" self-read that feeds the shell's top-right user menu, the org-
// context label, and the rail footer. It is the DISPLAY companion to the lean
// session JWT: the token carries authorization (sub, consumer_type, tenant_id,
// scopes) and stays frozen at 6 fields (openapi/auth.yaml, additionalProperties
// false); this endpoint carries the human display data the token deliberately
// omits — the caller's name + email, their role display names, and the tenant
// org label. READS ONLY: no token issuance, no scope mutation, no membership
// write (the normal-merge premise — it never touches the auth surface).
//
// Lives in apps/ats-service (NOT auth-service, NOT libs/identity): it is a plain tenant
// read endpoint composed on IdentityService (the same placement as
// AssignableUsersController), not part of the token-issuance surface.
//
// SCOPING: implicit-self. Both the user_id (authContext.sub) and tenant_id
// (authContext.tenant_id) come ONLY from the JWT — no URL/body/query override —
// so a caller can read only their OWN identity in their OWN tenant. A member of
// tenant A can never resolve tenant B (the repo keys on the composite
// (user_id, tenant_id); a missing membership → 404).
//
// GATE: the LIGHTEST read gate. JwtAuthGuard (authenticated) + the `core`
// tenant-axis capability — but NO @RequireScopes. /me must answer for EVERY
// authenticated tenant member regardless of role (an admin, a recruiter, an
// auditor), so it cannot be gated behind any one role's scope; RolesGuard
// no-ops without @RequireScopes (roles.guard.ts), and the self-read exposes
// only the caller's own data, so no scope narrowing is needed or correct.
//
// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 — both payloads come from org-service's
// `me` contract (tenant + principal from the JWT, signed as `ats`): the identity view and the product
// availability org-service computes from its own tables and entitlement read. Payload shapes unchanged.
export type MeView = OrgMeViewV1;
export type ProductAvailabilityView = OrgMeV1['products'];

@Controller('v1/me')
@UseGuards(JwtAuthGuard, EntitlementGuard, RolesGuard)
@RequireCapability('core')
export class MeController {
  constructor(@Inject(ORG_IDENTITY_DIRECTORY) private readonly identity: OrgIdentityDirectory) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  async me(
    @AuthContext() authContext: AuthContextType,
    @RequestId() requestId: string,
  ): Promise<MeView> {
    const { me: view } = await this.identity.me({ tenant_id: authContext.tenant_id, principal_id: authContext.sub }, requestId);
    if (view === null) {
      throw new AramoError('NOT_FOUND', 'Membership not found', 404, {
        requestId,
        details: { tenant_id: authContext.tenant_id },
      });
    }
    return view;
  }

  // D-ORG (R5 / §3.D) — GET /v1/me/products: the backend-authoritative product
  // availability for App Home. Implicit-self scoping exactly like GET /v1/me (sub +
  // tenant_id from the JWT only; no scope required — every authenticated member of
  // the tenant may ask which products it may enter). Answers per product whether
  // the TENANT subscribes, whether THIS USER is authorized, and whether the entry
  // is activated; exposes nothing else.
  @Get('products')
  @HttpCode(HttpStatus.OK)
  async products(@AuthContext() authContext: AuthContextType, @RequestId() requestId: string): Promise<ProductAvailabilityView> {
    return (await this.identity.me({ tenant_id: authContext.tenant_id, principal_id: authContext.sub }, requestId)).products;
  }
}

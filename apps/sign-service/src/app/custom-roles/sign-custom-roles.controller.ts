import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Inject, Param, Patch, Post, Put, UseFilters } from '@nestjs/common';
import { AramoExceptionFilter, RequestId } from '@aramo/common';
import { AuthContext, type AuthContextType } from '@aramo/auth';
import { ORG_IDENTITY_COMMANDS, type OrgIdentityCommands, type OrgSignCustomRoleV1 } from '@aramo/org-connections';
import {
  ESIGN_SCOPE,
  EsignSenderBoundary,
  SIGN_CUSTOM_ROLE_COMPOSABLE_SCOPES,
} from '@aramo/identity-contracts';

import { SignCustomRolesGate } from './sign-custom-roles.gate.js';

// Aramo Sign Feature-Parity Program Directive v1.0 (LOCKED) §1.21 — custom roles and
// permissions, administered in the Sign workspace by holders of sign:member:manage (Sign
// Admin; the organization's Tenant Owner / Tenant Admin):
//
//   GET    v1/sign/sender/custom-roles                       roles + the composable Sign permissions
//   POST   v1/sign/sender/custom-roles                       create
//   PATCH  v1/sign/sender/custom-roles/:id                   edit name, description, permissions
//   DELETE v1/sign/sender/custom-roles/:id                   delete (refused while assigned)
//   GET    v1/sign/sender/custom-roles/members               members and the roles they hold
//   PUT    v1/sign/sender/custom-roles/:id/members/:user_id  assign
//   DELETE v1/sign/sender/custom-roles/:id/members/:user_id  remove
//
// DARK: every route is refused (ESIGN_FEATURE_NOT_AVAILABLE) while `sign.custom_roles` is
// NOT_AVAILABLE, for a PERSONAL tenant, and for a plan without the feature (SignCustomRolesGate).
// tenant_id and the actor come only from the verified auth context.
//
// D-7(b) R-4 — the routes stay here; the reads and writes are org-service's sign-custom-roles commands
// (signed as `sign`). org-service resolves the actor's Sign scopes itself (the R-1 resolver at the actor's
// current authorization version) and runs the unchanged anti-escalation rules; its refusals reach the
// person with the same code, status and details (signOrgCommandRefused).

const MANAGE = ESIGN_SCOPE.MEMBER_MANAGE;

@Controller('v1/sign/sender/custom-roles')
@UseFilters(AramoExceptionFilter)
export class SignCustomRolesController {
  constructor(
    @Inject(ORG_IDENTITY_COMMANDS) private readonly commands: OrgIdentityCommands,
    private readonly gate: SignCustomRolesGate,
  ) {}

  @Get()
  @EsignSenderBoundary(MANAGE)
  async list(@AuthContext() auth: AuthContextType, @RequestId() requestId: string) {
    await this.gate.assertUsable(auth, requestId);
    const held = new Set(auth.scopes);
    return {
      // Every permission a custom role may be composed of, and whether the caller may grant it.
      permissions: SIGN_CUSTOM_ROLE_COMPOSABLE_SCOPES.map((key) => ({ key, grantable: held.has(key) })),
      roles: (await this.commands.signCustomRoles({ tenant_id: auth.tenant_id }, requestId)).roles.map(toWire),
    };
  }

  @Get('members')
  @EsignSenderBoundary(MANAGE)
  async members(@AuthContext() auth: AuthContextType, @RequestId() requestId: string) {
    await this.gate.assertUsable(auth, requestId);
    return { members: (await this.commands.signCustomRoleMembers({ tenant_id: auth.tenant_id }, requestId)).members };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @EsignSenderBoundary(MANAGE)
  async create(@AuthContext() auth: AuthContextType, @RequestId() requestId: string, @Body() body: { name?: unknown; description?: unknown; scope_keys?: unknown }) {
    await this.gate.assertUsable(auth, requestId);
    const r = await this.commands.createSignCustomRole({ ...actorOf(auth, requestId), name: body?.name, description: body?.description, scope_keys: body?.scope_keys });
    return { role: toWire(r.role) };
  }

  @Patch(':id')
  @EsignSenderBoundary(MANAGE)
  async update(
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
    @Param('id') id: string,
    @Body() body: { name?: unknown; description?: unknown; scope_keys?: unknown },
  ) {
    await this.gate.assertUsable(auth, requestId);
    const r = await this.commands.updateSignCustomRole({ ...actorOf(auth, requestId), custom_role_id: id, name: body?.name, description: body?.description, scope_keys: body?.scope_keys });
    return { role: toWire(r.role) };
  }

  @Delete(':id')
  @EsignSenderBoundary(MANAGE)
  async remove(@AuthContext() auth: AuthContextType, @RequestId() requestId: string, @Param('id') id: string) {
    await this.gate.assertUsable(auth, requestId);
    await this.commands.deleteSignCustomRole({ ...actorOf(auth, requestId), custom_role_id: id });
    return { deleted: true };
  }

  @Put(':id/members/:user_id')
  @EsignSenderBoundary(MANAGE)
  async assign(@AuthContext() auth: AuthContextType, @RequestId() requestId: string, @Param('id') id: string, @Param('user_id') userId: string) {
    await this.gate.assertUsable(auth, requestId);
    const r = await this.commands.assignSignCustomRole({ ...actorOf(auth, requestId), custom_role_id: id, user_id: userId });
    return { assigned: r.assigned };
  }

  @Delete(':id/members/:user_id')
  @EsignSenderBoundary(MANAGE)
  async unassign(@AuthContext() auth: AuthContextType, @RequestId() requestId: string, @Param('id') id: string, @Param('user_id') userId: string) {
    await this.gate.assertUsable(auth, requestId);
    const r = await this.commands.unassignSignCustomRole({ ...actorOf(auth, requestId), custom_role_id: id, user_id: userId });
    return { unassigned: r.unassigned };
  }
}

function actorOf(auth: AuthContextType, requestId: string): { tenant_id: string; actor_user_id: string; request_id: string } {
  return { tenant_id: auth.tenant_id, actor_user_id: auth.sub, request_id: requestId };
}

function toWire(r: OrgSignCustomRoleV1) {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    scope_keys: r.scope_keys,
    member_count: r.member_count,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

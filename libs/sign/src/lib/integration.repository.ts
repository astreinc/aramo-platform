import { randomUUID } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import { PrismaService } from './prisma/prisma.service.js';

// Sign Unified Product S-4 (Aramo-Sign-Unified-Product-Permission-Contract-
// Platform-API-Directive-v1_0-LOCKED §4.4) — persistence for the Sign-owned
// application registry, tenant installations, client credentials, narrowing role
// mappings and short-lived access tokens. Every tenant-facing read is keyed by
// tenant_id. Secrets and tokens are only ever stored as digests (the caller
// hashes); this repository never sees a raw secret.

export interface InstallationGrant {
  granted_permissions: string[];
  modes: string[];
  integration_role: string | null;
  role_assertion_enabled: boolean;
}

// Public API Phase 1 (R-2) — a user's authorizations of applications are convenience data:
// they go on account close, privacy deletion and user removal, with their codes and refresh
// tokens (cascade); the access tokens issued under them are revoked. One rule, used by the
// account-close and the convenience-purge paths.
type GrantTx = Pick<PrismaService, 'signUserGrant' | 'signAccessToken' | 'signAgentConfirmation' | 'signAgentDownloadLink'>;
export async function deleteUserGrantsIn(tx: GrantTx, owner: { tenant_id: string; user_id: string }, now: Date): Promise<number> {
  // MCP Phase 2 (R-7, R-8) — the owner's pending agent confirmations and signed-copy links go too.
  await tx.signAgentConfirmation.deleteMany({ where: owner });
  await tx.signAgentDownloadLink.deleteMany({ where: owner });
  const grants = await tx.signUserGrant.findMany({ where: owner, select: { id: true } });
  if (grants.length === 0) return 0;
  await tx.signAccessToken.updateMany({ where: { grant_id: { in: grants.map((g) => g.id) }, revoked_at: null }, data: { revoked_at: now } });
  const r = await tx.signUserGrant.deleteMany({ where: owner });
  return r.count;
}

// Explicit row shapes for the library boundary (callers in apps/sign-service
// compile against these, not the generated client).
export interface SignApplicationRow {
  id: string;
  key: string;
  name: string;
  kind: string;
  status: string;
  requested_permissions: string[];
  modes: string[];
  assertable_roles: string[];
  delegation_profile: string[];
  delegation_required_scope: string | null;
  created_at: Date;
  updated_at: Date;
  // Public API Phase 1 (R-2, R-10).
  redirect_uris: string[];
  owner_tenant_id: string | null;
  publisher: string | null;
  description: string | null;
}
export interface SignRoleMappingRow {
  installation_id: string;
  external_role: string;
  sign_role: string;
  created_at: Date;
}
export interface SignInstallationRow {
  id: string;
  tenant_id: string;
  application_id: string;
  status: string;
  granted_permissions: string[];
  modes: string[];
  integration_role: string | null;
  role_assertion_enabled: boolean;
  first_party_auto: boolean;
  // MCP Phase 2 (R-10).
  auto_installed: boolean;
  approved_by: string | null;
  approved_at: Date;
  revoked_by: string | null;
  revoked_at: Date | null;
  created_at: Date;
  updated_at: Date;
}
export interface SignCredentialRow {
  id: string;
  application_id: string;
  installation_id: string | null;
  client_id: string;
  secret_hash: string;
  status: string;
  // Public API Phase 1 (R-2) — CONFIDENTIAL (has a secret) or PUBLIC (PKCE only).
  client_type: string;
  // MCP Phase 2 (R-2) — this client's own redirect URIs and name.
  redirect_uris: string[];
  label: string | null;
  created_by: string | null;
  created_at: Date;
  expires_at: Date | null;
  last_used_at: Date | null;
  revoked_at: Date | null;
}
export interface SignAccessTokenRow {
  id: string;
  token_hash: string;
  credential_id: string;
  installation_id: string;
  tenant_id: string;
  mode: string;
  subject_id: string;
  external_actor: string | null;
  external_role: string | null;
  scopes: string[];
  audience: string;
  expires_at: Date;
  created_at: Date;
  revoked_at: Date | null;
  grant_kind: string;
  envelope_id: string | null;
  event_id: string | null;
  grant_id: string | null;
}
export type InstallationWithApp = SignInstallationRow & { application: SignApplicationRow };
export type InstallationFull = InstallationWithApp & { role_mappings: SignRoleMappingRow[] };
export type InstallationListed = InstallationFull & { credentials: { id: string; client_id: string; client_type: string; created_at: Date; last_used_at: Date | null }[] };

@Injectable()
export class SignIntegrationRepository {
  constructor(private readonly prisma: PrismaService) {}

  // ── Applications ───────────────────────────────────────────────────────────
  findApplicationByKey(key: string): Promise<SignApplicationRow | null> {
    return this.prisma.signApplication.findUnique({ where: { key } });
  }

  findApplicationById(id: string): Promise<SignApplicationRow | null> {
    return this.prisma.signApplication.findUnique({ where: { id } });
  }

  // Public API Phase 1 (R-6) — application names for the activity ("via <app>").
  async applicationNames(ids: readonly string[]): Promise<Map<string, string>> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map();
    const rows = await this.prisma.signApplication.findMany({ where: { id: { in: unique } }, select: { id: true, name: true } });
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  // Public API Phase 1 (R-10) — the applications an organization may see: Aramo's and public
  // ones, plus its OWN private applications (never another organization's).
  listActiveApplications(tenant_id?: string): Promise<SignApplicationRow[]> {
    return this.prisma.signApplication.findMany({
      where: { status: 'ACTIVE', OR: [{ owner_tenant_id: null }, ...(tenant_id !== undefined ? [{ owner_tenant_id: tenant_id }] : [])] },
      orderBy: [{ kind: 'asc' }, { name: 'asc' }],
    });
  }

  async updateApplicationProfile(id: string, input: { name?: string; redirect_uris?: string[]; publisher?: string | null; description?: string | null }): Promise<SignApplicationRow> {
    return this.prisma.signApplication.update({ where: { id }, data: { ...input, updated_at: new Date() } });
  }

  createApplication(input: {
    key: string;
    name: string;
    kind: 'FIRST_PARTY' | 'THIRD_PARTY';
    requested_permissions: string[];
    modes: string[];
    assertable_roles: string[];
    // Public API Phase 1 (R-10) — optional for operator-registered applications.
    redirect_uris?: string[];
    owner_tenant_id?: string | null;
    publisher?: string | null;
    description?: string | null;
  }): Promise<SignApplicationRow> {
    return this.prisma.signApplication.create({ data: { id: randomUUID(), ...input } });
  }

  // ── Installations ──────────────────────────────────────────────────────────
  findInstallation(tenant_id: string, application_id: string): Promise<InstallationWithApp | null> {
    return this.prisma.signInstallation.findUnique({
      where: { tenant_id_application_id: { tenant_id, application_id } },
      include: { application: true },
    });
  }

  getInstallation(tenant_id: string, id: string): Promise<InstallationFull | null> {
    return this.prisma.signInstallation.findFirst({ where: { tenant_id, id }, include: { application: true, role_mappings: true } });
  }

  findInstallationById(id: string): Promise<InstallationFull | null> {
    return this.prisma.signInstallation.findUnique({ where: { id }, include: { application: true, role_mappings: true } });
  }

  listInstallations(tenant_id: string): Promise<InstallationListed[]> {
    return this.prisma.signInstallation.findMany({
      where: { tenant_id },
      include: { application: true, role_mappings: true, credentials: { where: { status: 'ACTIVE' }, select: { id: true, client_id: true, client_type: true, created_at: true, last_used_at: true } } },
      orderBy: { created_at: 'asc' },
    });
  }

  // Creates the installation, or re-activates a revoked one with the new grants.
  upsertInstallation(input: { tenant_id: string; application_id: string; approved_by: string | null; first_party_auto: boolean } & InstallationGrant): Promise<InstallationWithApp> {
    const now = new Date();
    const grant = {
      granted_permissions: input.granted_permissions,
      modes: input.modes,
      integration_role: input.integration_role,
      role_assertion_enabled: input.role_assertion_enabled,
    };
    return this.prisma.signInstallation.upsert({
      where: { tenant_id_application_id: { tenant_id: input.tenant_id, application_id: input.application_id } },
      create: {
        id: randomUUID(),
        tenant_id: input.tenant_id,
        application_id: input.application_id,
        status: 'ACTIVE',
        ...grant,
        first_party_auto: input.first_party_auto,
        approved_by: input.approved_by,
        approved_at: now,
      },
      update: { status: 'ACTIVE', ...grant, approved_by: input.approved_by, approved_at: now, revoked_at: null, revoked_by: null, updated_at: now },
      include: { application: true },
    });
  }

  // MCP Phase 2 (R-10) — a Personal user's consent installs the application in their own tenant
  // (USER mode, the application's requested permissions; recorded, revocable). A revoked
  // installation stays revoked (null).
  async autoInstallIfAbsent(input: { tenant_id: string; application_id: string; grants: string[] }): Promise<InstallationFull | null> {
    const existing = await this.prisma.signInstallation.findUnique({
      where: { tenant_id_application_id: { tenant_id: input.tenant_id, application_id: input.application_id } },
      include: { application: true, role_mappings: true },
    });
    if (existing !== null) return existing.status === 'ACTIVE' ? existing : null;
    return this.prisma.signInstallation.create({
      data: { id: randomUUID(), tenant_id: input.tenant_id, application_id: input.application_id, status: 'ACTIVE', granted_permissions: input.grants, modes: ['USER'], auto_installed: true },
      include: { application: true, role_mappings: true },
    });
  }

  // Creates the first-party installation only if none exists (a revoked one stays revoked).
  async createFirstPartyIfAbsent(input: { tenant_id: string; application_id: string; grants: string[]; modes: string[] }): Promise<InstallationWithApp | null> {
    const existing = await this.findInstallation(input.tenant_id, input.application_id);
    if (existing !== null) return existing;
    try {
      return await this.prisma.signInstallation.create({
        data: {
          id: randomUUID(),
          tenant_id: input.tenant_id,
          application_id: input.application_id,
          status: 'ACTIVE',
          granted_permissions: input.grants,
          modes: input.modes,
          first_party_auto: true,
        },
        include: { application: true },
      });
    } catch {
      // A concurrent first use created it — read the winner.
      return this.findInstallation(input.tenant_id, input.application_id);
    }
  }

  async updateInstallationGrant(tenant_id: string, id: string, grant: InstallationGrant): Promise<void> {
    await this.prisma.signInstallation.updateMany({ where: { tenant_id, id }, data: { ...grant, updated_at: new Date() } });
  }

  // Revokes the installation, every credential bound to it and every live token
  // it issued, in one transaction.
  async revokeInstallation(tenant_id: string, id: string, revoked_by: string): Promise<boolean> {
    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      const r = await tx.signInstallation.updateMany({
        where: { tenant_id, id, status: 'ACTIVE' },
        data: { status: 'REVOKED', revoked_at: now, revoked_by, updated_at: now },
      });
      if (r.count === 0) return false;
      await tx.signCredential.updateMany({ where: { installation_id: id, status: 'ACTIVE' }, data: { status: 'REVOKED', revoked_at: now } });
      await tx.signAccessToken.updateMany({ where: { installation_id: id, revoked_at: null }, data: { revoked_at: now } });
      // Public API Phase 1 (R-2) — every user's grant to the installation ends with it.
      const grants = await tx.signUserGrant.findMany({ where: { installation_id: id, revoked_at: null }, select: { id: true } });
      if (grants.length > 0) {
        const ids = grants.map((g) => g.id);
        await tx.signUserGrant.updateMany({ where: { id: { in: ids } }, data: { revoked_at: now, updated_at: now } });
        await tx.signRefreshToken.updateMany({ where: { grant_id: { in: ids }, revoked_at: null }, data: { revoked_at: now } });
      }
      return true;
    });
  }

  replaceRoleMappings(installation_id: string, mappings: { external_role: string; sign_role: string }[]): Promise<void> {
    return this.prisma.$transaction(async (tx) => {
      await tx.signRoleMapping.deleteMany({ where: { installation_id } });
      if (mappings.length > 0) await tx.signRoleMapping.createMany({ data: mappings.map((m) => ({ installation_id, ...m })) });
    });
  }

  // ── Credentials ────────────────────────────────────────────────────────────
  createCredential(input: {
    application_id: string;
    installation_id: string | null;
    client_id: string;
    secret_hash: string;
    created_by: string | null;
    expires_at?: Date | null;
    client_type?: 'CONFIDENTIAL' | 'PUBLIC';
    // MCP Phase 2 (R-2) — an assistant platform's own redirect URIs and name.
    redirect_uris?: string[];
    label?: string | null;
  }): Promise<SignCredentialRow> {
    return this.prisma.signCredential.create({
      data: { id: randomUUID(), ...input, expires_at: input.expires_at ?? null },
    });
  }

  findCredentialByClientId(client_id: string): Promise<(SignCredentialRow & { application: SignApplicationRow }) | null> {
    return this.prisma.signCredential.findUnique({ where: { client_id }, include: { application: true } });
  }

  // MCP Phase 2 (R-2) — a client described by its own metadata document: its redirect URIs and name.
  async updateCredentialProfile(id: string, input: { redirect_uris: string[]; label: string | null }): Promise<void> {
    await this.prisma.signCredential.update({ where: { id }, data: input });
  }

  async touchCredential(id: string): Promise<void> {
    await this.prisma.signCredential.update({ where: { id }, data: { last_used_at: new Date() } });
  }

  // Revokes one credential of the tenant's installation and every live token it issued.
  async revokeCredential(tenant_id: string, installation_id: string, credential_id: string): Promise<boolean> {
    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      const inst = await tx.signInstallation.findFirst({ where: { tenant_id, id: installation_id }, select: { id: true } });
      if (inst === null) return false;
      const r = await tx.signCredential.updateMany({
        where: { id: credential_id, installation_id, status: 'ACTIVE' },
        data: { status: 'REVOKED', revoked_at: now },
      });
      if (r.count === 0) return false;
      await tx.signAccessToken.updateMany({ where: { credential_id, revoked_at: null }, data: { revoked_at: now } });
      return true;
    });
  }

  // Operator revocation by client id: the credential and every live token it issued.
  async revokeCredentialByClientId(client_id: string): Promise<boolean> {
    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      const cred = await tx.signCredential.findUnique({ where: { client_id }, select: { id: true } });
      if (cred === null) return false;
      await tx.signCredential.update({ where: { id: cred.id }, data: { status: 'REVOKED', revoked_at: now } });
      await tx.signAccessToken.updateMany({ where: { credential_id: cred.id, revoked_at: null }, data: { revoked_at: now } });
      return true;
    });
  }

  // ── Access tokens ──────────────────────────────────────────────────────────
  createToken(input: {
    token_hash: string;
    credential_id: string;
    installation_id: string;
    tenant_id: string;
    mode: 'USER' | 'APPLICATION';
    subject_id: string;
    external_actor: string | null;
    external_role: string | null;
    scopes: string[];
    audience: string;
    expires_at: Date;
    // Addendum S6 — event-bound executed-artifact grants.
    grant_kind?: 'STANDARD' | 'EVENT_ARTIFACT';
    envelope_id?: string | null;
    event_id?: string | null;
    // Public API Phase 1 (R-2) — tokens issued under a user grant.
    grant_id?: string | null;
  }): Promise<SignAccessTokenRow> {
    return this.prisma.signAccessToken.create({ data: { id: randomUUID(), ...input } });
  }

  async revokeAccessToken(id: string): Promise<void> {
    await this.prisma.signAccessToken.updateMany({ where: { id, revoked_at: null }, data: { revoked_at: new Date() } });
  }

  findTokenByHash(token_hash: string): Promise<(SignAccessTokenRow & { credential: SignCredentialRow; installation: InstallationWithApp }) | null> {
    return this.prisma.signAccessToken.findUnique({
      where: { token_hash },
      include: { credential: true, installation: { include: { application: true } } },
    });
  }
}

// ── Public API Phase 1 (R-2) — user grants, authorization codes, refresh tokens ──

export interface SignUserGrantRow {
  id: string;
  tenant_id: string;
  user_id: string;
  application_id: string;
  installation_id: string;
  scopes: string[];
  created_at: Date;
  updated_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
}
export type UserGrantWithApp = SignUserGrantRow & { application: SignApplicationRow; installation: SignInstallationRow };

export interface SignAuthorizationCodeRow {
  id: string;
  code_hash: string;
  grant_id: string;
  credential_id: string;
  redirect_uri: string;
  code_challenge: string;
  scopes: string[];
  audience: string;
  expires_at: Date;
  used_at: Date | null;
  created_at: Date;
}

export interface SignRefreshTokenRow {
  id: string;
  token_hash: string;
  grant_id: string;
  credential_id: string;
  scopes: string[];
  audience: string;
  expires_at: Date;
  used_at: Date | null;
  revoked_at: Date | null;
  created_at: Date;
}

export type CodeRedemption =
  | { ok: true; code: SignAuthorizationCodeRow; grant: UserGrantWithApp }
  | { ok: false; reason: 'unknown' | 'expired' | 'used' };

export type RefreshRotation =
  | { ok: true; previous: SignRefreshTokenRow; grant: UserGrantWithApp }
  | { ok: false; reason: 'unknown' | 'expired' | 'revoked' | 'reused' };

@Injectable()
export class SignUserGrantRepository {
  constructor(private readonly prisma: PrismaService) {}

  findCredentialWithApplication(client_id: string): Promise<(SignCredentialRow & { application: SignApplicationRow }) | null> {
    return this.prisma.signCredential.findUnique({ where: { client_id }, include: { application: true } });
  }

  // One grant per (installation, user): a new consent replaces the scopes and re-activates it.
  upsertGrant(input: { tenant_id: string; user_id: string; application_id: string; installation_id: string; scopes: string[] }): Promise<SignUserGrantRow> {
    const now = new Date();
    return this.prisma.signUserGrant.upsert({
      where: { installation_id_user_id: { installation_id: input.installation_id, user_id: input.user_id } },
      create: { id: randomUUID(), ...input },
      update: { scopes: input.scopes, revoked_at: null, updated_at: now },
    });
  }

  async createCode(input: { code_hash: string; grant_id: string; credential_id: string; redirect_uri: string; code_challenge: string; scopes: string[]; expires_at: Date; audience?: string }): Promise<void> {
    await this.prisma.signAuthorizationCode.create({ data: { id: randomUUID(), ...input } });
  }

  // Single use: the code is marked used in the same statement that reads it, so two
  // concurrent redemptions cannot both succeed.
  async redeemCode(code_hash: string, now: Date): Promise<CodeRedemption> {
    const claimed = await this.prisma.signAuthorizationCode.updateMany({ where: { code_hash, used_at: null, expires_at: { gt: now } }, data: { used_at: now } });
    const code = await this.prisma.signAuthorizationCode.findUnique({ where: { code_hash }, include: { grant: { include: { application: true, installation: true } } } });
    if (code === null) return { ok: false, reason: 'unknown' };
    if (claimed.count === 0) {
      if (code.used_at !== null && code.used_at.getTime() !== now.getTime()) {
        // RFC 6749 §4.1.2 — a reused code revokes what it issued.
        await this.revokeGrantById(code.grant_id, now);
        return { ok: false, reason: 'used' };
      }
      return { ok: false, reason: 'expired' };
    }
    const { grant, ...row } = code;
    return { ok: true, code: row, grant };
  }

  async createRefreshToken(input: { token_hash: string; grant_id: string; credential_id: string; scopes: string[]; expires_at: Date; audience?: string }): Promise<void> {
    await this.prisma.signRefreshToken.create({ data: { id: randomUUID(), ...input } });
  }

  // Rotation: the presented token is marked used atomically. Presenting a token that was
  // already rotated is treated as theft and revokes the whole grant.
  async rotateRefreshToken(token_hash: string, now: Date): Promise<RefreshRotation> {
    const claimed = await this.prisma.signRefreshToken.updateMany({ where: { token_hash, used_at: null, revoked_at: null, expires_at: { gt: now } }, data: { used_at: now } });
    const row = await this.prisma.signRefreshToken.findUnique({ where: { token_hash }, include: { grant: { include: { application: true, installation: true } } } });
    if (row === null) return { ok: false, reason: 'unknown' };
    if (claimed.count === 0) {
      if (row.revoked_at !== null) return { ok: false, reason: 'revoked' };
      if (row.used_at !== null) {
        await this.revokeGrantById(row.grant_id, now);
        return { ok: false, reason: 'reused' };
      }
      return { ok: false, reason: 'expired' };
    }
    const { grant, ...previous } = row;
    return { ok: true, previous, grant };
  }

  findRefreshToken(token_hash: string): Promise<(SignRefreshTokenRow & { credential: SignCredentialRow }) | null> {
    return this.prisma.signRefreshToken.findUnique({ where: { token_hash }, include: { credential: true } });
  }

  async touchGrant(id: string): Promise<void> {
    await this.prisma.signUserGrant.update({ where: { id }, data: { last_used_at: new Date() } });
  }

  // Revoking a grant revokes its refresh tokens and every access token issued under it.
  async revokeGrantById(id: string, now: Date = new Date()): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.signUserGrant.updateMany({ where: { id, revoked_at: null }, data: { revoked_at: now, updated_at: now } });
      await tx.signRefreshToken.updateMany({ where: { grant_id: id, revoked_at: null }, data: { revoked_at: now } });
      await tx.signAccessToken.updateMany({ where: { grant_id: id, revoked_at: null }, data: { revoked_at: now } });
    });
  }

  // Connected apps — the signed-in user's own grants in their organization.
  listForUser(tenant_id: string, user_id: string): Promise<UserGrantWithApp[]> {
    return this.prisma.signUserGrant.findMany({
      where: { tenant_id, user_id, revoked_at: null },
      include: { application: true, installation: true },
      orderBy: { created_at: 'asc' },
    });
  }

  async revokeForUser(tenant_id: string, user_id: string, id: string): Promise<boolean> {
    const g = await this.prisma.signUserGrant.findFirst({ where: { id, tenant_id, user_id, revoked_at: null }, select: { id: true } });
    if (g === null) return false;
    await this.revokeGrantById(g.id);
    return true;
  }

  // Revoking an installation ends every user's grant to it.
  async revokeGrantsOfInstallation(installation_id: string, now: Date = new Date()): Promise<void> {
    const grants = await this.prisma.signUserGrant.findMany({ where: { installation_id, revoked_at: null }, select: { id: true } });
    for (const g of grants) await this.revokeGrantById(g.id, now);
  }

  // Housekeeping: expired codes and refresh tokens are deleted (digests only; nothing to keep).
  async deleteExpired(now: Date): Promise<number> {
    const a = await this.prisma.signAuthorizationCode.deleteMany({ where: { expires_at: { lt: new Date(now.getTime() - 3_600_000) } } });
    const b = await this.prisma.signRefreshToken.deleteMany({ where: { expires_at: { lt: now } } });
    return a.count + b.count;
  }
}

// ── MCP Phase 2 (R-7, R-8) — agent confirmations and signed-copy links (digests only) ──

export interface SignAgentConfirmationRow {
  id: string;
  token_hash: string;
  tenant_id: string;
  user_id: string;
  envelope_id: string;
  action: string;
  revision: number;
  reason: string | null;
  expires_at: Date;
  used_at: Date | null;
  created_at: Date;
}

export interface SignAgentDownloadLinkRow {
  id: string;
  token_hash: string;
  tenant_id: string;
  user_id: string;
  envelope_id: string;
  expires_at: Date;
  created_at: Date;
}

@Injectable()
export class SignAgentRepository {
  constructor(private readonly prisma: PrismaService) {}

  async createConfirmation(input: Omit<SignAgentConfirmationRow, 'id' | 'used_at' | 'created_at'>): Promise<void> {
    await this.prisma.signAgentConfirmation.create({ data: { id: randomUUID(), ...input } });
  }

  // Single use: marked used in the statement that claims it.
  async useConfirmation(token_hash: string, now: Date): Promise<SignAgentConfirmationRow | null> {
    const claimed = await this.prisma.signAgentConfirmation.updateMany({ where: { token_hash, used_at: null, expires_at: { gt: now } }, data: { used_at: now } });
    if (claimed.count === 0) return null;
    return this.prisma.signAgentConfirmation.findUnique({ where: { token_hash } });
  }

  async createDownloadLink(input: Omit<SignAgentDownloadLinkRow, 'id' | 'created_at'>): Promise<void> {
    await this.prisma.signAgentDownloadLink.create({ data: { id: randomUUID(), ...input } });
  }

  findDownloadLink(token_hash: string): Promise<SignAgentDownloadLinkRow | null> {
    return this.prisma.signAgentDownloadLink.findUnique({ where: { token_hash } });
  }

  async deleteExpired(now: Date): Promise<number> {
    const a = await this.prisma.signAgentConfirmation.deleteMany({ where: { expires_at: { lt: new Date(now.getTime() - 3_600_000) } } });
    const b = await this.prisma.signAgentDownloadLink.deleteMany({ where: { expires_at: { lt: new Date(now.getTime() - 3_600_000) } } });
    return a.count + b.count;
  }
}

// ── Public API Phase 1 (R-5) — one-minute request counters ──

@Injectable()
export class SignApiRateRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Counts one request in the bucket's window and returns the window's count (one statement). */
  async hit(bucket: string, window_start: Date): Promise<number> {
    const rows = await this.prisma.$queryRaw<{ count: number }[]>`
      INSERT INTO "sign"."SignApiRateWindow" ("bucket", "window_start", "count")
      VALUES (${bucket}, ${window_start}, 1)
      ON CONFLICT ("bucket", "window_start") DO UPDATE SET "count" = "SignApiRateWindow"."count" + 1
      RETURNING "count"`;
    return Number(rows[0]?.count ?? 1);
  }

  async deleteBefore(cutoff: Date): Promise<number> {
    const r = await this.prisma.signApiRateWindow.deleteMany({ where: { window_start: { lt: cutoff } } });
    return r.count;
  }
}

// ── Sign Unified Product S-5 — webhook subscriptions and per-subscription delivery ──

// Public API Phase 1 (R-4) — a subscription whose last 20 deliveries all went dead is disabled.
export const AUTO_DISABLE_AFTER = 20;

export interface SignWebhookDeliveryLogRow {
  id: string;
  event_id: string;
  event_type: string;
  envelope_id: string;
  status: string;
  attempt_count: number;
  last_attempt_at: Date | null;
  last_error_code: string | null;
  delivered_at: Date | null;
  created_at: Date;
}

export interface SignWebhookSubscriptionRow {
  id: string;
  application_id: string;
  installation_id: string | null;
  tenant_id: string | null;
  target_url: string;
  event_types: string[];
  secret_ciphertext: string;
  status: string;
  internal: boolean;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
  secret_rotated_at: Date | null;
  // Public API Phase 1 (R-4).
  payload_version: string;
  consecutive_dead: number;
  disabled_reason: string | null;
}

export interface SignWebhookDeliveryRow {
  id: string;
  subscription_id: string;
  event_id: string;
  tenant_id: string;
  envelope_id: string;
  event_type: string;
  payload: unknown;
  status: string;
  attempt_count: number;
  next_attempt_at: Date | null;
  last_attempt_at: Date | null;
  last_error_code: string | null;
  delivered_at: Date | null;
  created_at: Date;
}

@Injectable()
export class SignWebhookRepository {
  constructor(private readonly prisma: PrismaService) {}

  createSubscription(input: {
    application_id: string;
    installation_id: string | null;
    tenant_id: string | null;
    target_url: string;
    event_types: string[];
    secret_ciphertext: string;
    internal: boolean;
    created_by: string | null;
    // Public API Phase 1 (R-4) — new subscriptions get the public payload.
    payload_version?: 'internal-v0' | 'public-v1';
  }): Promise<SignWebhookSubscriptionRow> {
    return this.prisma.signWebhookSubscription.create({ data: { id: randomUUID(), ...input } });
  }

  listForInstallation(tenant_id: string, installation_id: string): Promise<SignWebhookSubscriptionRow[]> {
    return this.prisma.signWebhookSubscription.findMany({ where: { tenant_id, installation_id }, orderBy: { created_at: 'asc' } });
  }

  getForInstallation(tenant_id: string, installation_id: string, id: string): Promise<SignWebhookSubscriptionRow | null> {
    return this.prisma.signWebhookSubscription.findFirst({ where: { tenant_id, installation_id, id } });
  }

  async rotateSecret(id: string, secret_ciphertext: string): Promise<void> {
    const now = new Date();
    await this.prisma.signWebhookSubscription.update({ where: { id }, data: { secret_ciphertext, secret_rotated_at: now, updated_at: now } });
  }

  async setStatus(id: string, status: 'ACTIVE' | 'DISABLED'): Promise<void> {
    // Public API Phase 1 (R-4) — an admin's change; enabling clears the failure count.
    await this.prisma.signWebhookSubscription.update({
      where: { id },
      data: status === 'ACTIVE' ? { status, disabled_reason: null, consecutive_dead: 0, updated_at: new Date() } : { status, disabled_reason: 'ADMIN', updated_at: new Date() },
    });
  }

  // Public API Phase 1 (R-4) — the delivery log of one subscription (last 30 days, newest first,
  // no payloads), and redelivery of one of its deliveries with a fresh attempt budget.
  listDeliveries(subscription_id: string, since: Date, limit: number): Promise<SignWebhookDeliveryLogRow[]> {
    return this.prisma.signWebhookDelivery.findMany({
      where: { subscription_id, created_at: { gte: since } },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take: limit,
      select: { id: true, event_id: true, event_type: true, envelope_id: true, status: true, attempt_count: true, last_attempt_at: true, last_error_code: true, delivered_at: true, created_at: true },
    });
  }

  async redeliver(subscription_id: string, delivery_id: string): Promise<boolean> {
    const r = await this.prisma.signWebhookDelivery.updateMany({
      where: { id: delivery_id, subscription_id, status: { in: ['DELIVERED', 'DEAD'] } },
      data: { status: 'PENDING', attempt_count: 0, next_attempt_at: null, last_error_code: null },
    });
    return r.count === 1;
  }

  // The ACTIVE subscriptions that receive an envelope's events: those of the
  // envelope's installation, plus the application-level (first-party) ones of the
  // envelope's source application — never another application's.
  async subscriptionsForEnvelope(tenant_id: string, envelope_id: string): Promise<{ envelope: { source_application: string; installation_id: string | null } | null; subscriptions: SignWebhookSubscriptionRow[] }> {
    const envelope = await this.prisma.signatureEnvelope.findFirst({ where: { tenant_id, id: envelope_id }, select: { source_application: true, installation_id: true } });
    if (envelope === null) return { envelope: null, subscriptions: [] };
    const app = await this.prisma.signApplication.findUnique({ where: { key: envelope.source_application }, select: { id: true, kind: true } });
    const subscriptions = await this.prisma.signWebhookSubscription.findMany({
      where: {
        status: 'ACTIVE',
        OR: [
          ...(envelope.installation_id !== null ? [{ installation_id: envelope.installation_id, tenant_id }] : []),
          ...(app !== null && app.kind === 'FIRST_PARTY' ? [{ application_id: app.id, installation_id: null }] : []),
        ],
      },
    });
    // An application-level subscription only covers tenants where the application is installed and ACTIVE.
    if (app !== null && subscriptions.some((s) => s.installation_id === null)) {
      const inst = await this.prisma.signInstallation.findUnique({ where: { tenant_id_application_id: { tenant_id, application_id: app.id } }, select: { status: true } });
      const active = inst !== null && inst.status === 'ACTIVE';
      return { envelope, subscriptions: subscriptions.filter((s) => s.installation_id !== null || active) };
    }
    return { envelope, subscriptions };
  }

  // Addendum S6 — the deliveries of one event to the subscriptions of ONE
  // application (Sign-owned record of who received what). Never another
  // application's subscription.
  deliveriesOfEventForApplication(event_id: string, application_id: string): Promise<(SignWebhookDeliveryRow & { subscription: SignWebhookSubscriptionRow })[]> {
    return this.prisma.signWebhookDelivery.findMany({
      where: { event_id, subscription: { application_id } },
      include: { subscription: true },
    });
  }

  // Operator recovery: a DEAD delivery (or every DEAD delivery of a subscription)
  // goes back to PENDING with a fresh attempt budget.
  async redrive(input: { delivery_id?: string; subscription_id?: string }): Promise<number> {
    const r = await this.prisma.signWebhookDelivery.updateMany({
      where: { status: 'DEAD', ...(input.delivery_id !== undefined ? { id: input.delivery_id } : {}), ...(input.subscription_id !== undefined ? { subscription_id: input.subscription_id } : {}) },
      data: { status: 'PENDING', attempt_count: 0, next_attempt_at: null, last_error_code: null },
    });
    return r.count;
  }

  // Idempotent fan-out: one delivery row per (subscription, event).
  async enqueue(rows: { subscription_id: string; event_id: string; tenant_id: string; envelope_id: string; event_type: string; payload: object }[]): Promise<void> {
    if (rows.length === 0) return;
    await this.prisma.signWebhookDelivery.createMany({ data: rows.map((r) => ({ id: randomUUID(), ...r })), skipDuplicates: true });
  }

  // Public API Phase 1 (R-4) — claim and lease in ONE statement (FOR UPDATE SKIP LOCKED), so
  // two workers never claim the same delivery. Receivers still dedupe on the event id.
  async claimDue(now: Date, limit: number, leaseMs: number): Promise<(SignWebhookDeliveryRow & { subscription: SignWebhookSubscriptionRow })[]> {
    const leaseUntil = new Date(now.getTime() + leaseMs);
    const claimed = await this.prisma.$queryRaw<{ id: string }[]>`
      UPDATE "sign"."SignWebhookDelivery" d SET "next_attempt_at" = ${leaseUntil}
      WHERE d."id" IN (
        SELECT "id" FROM "sign"."SignWebhookDelivery"
        WHERE "status" = 'PENDING' AND ("next_attempt_at" IS NULL OR "next_attempt_at" <= ${now})
        ORDER BY "created_at" ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING d."id"`;
    if (claimed.length === 0) return [];
    return this.prisma.signWebhookDelivery.findMany({
      where: { id: { in: claimed.map((c) => c.id) } },
      orderBy: { created_at: 'asc' },
      include: { subscription: true },
    });
  }

  async markDelivered(id: string): Promise<void> {
    const now = new Date();
    const row = await this.prisma.signWebhookDelivery.update({ where: { id }, data: { status: 'DELIVERED', delivered_at: now, last_attempt_at: now, attempt_count: { increment: 1 }, last_error_code: null } });
    // Public API Phase 1 (R-4) — a success resets the subscription's run of dead deliveries.
    await this.prisma.signWebhookSubscription.updateMany({ where: { id: row.subscription_id, consecutive_dead: { gt: 0 } }, data: { consecutive_dead: 0 } });
  }

  // Returns, for a delivery that just went DEAD, whether its subscription was auto-disabled
  // (Public API Phase 1 R-4: the last AUTO_DISABLE_AFTER deliveries all dead).
  async markFailed(id: string, error_code: string, next_attempt_at: Date | null): Promise<{ disabled_subscription_id: string | null }> {
    const now = new Date();
    const row = await this.prisma.signWebhookDelivery.update({
      where: { id },
      data: {
        status: next_attempt_at === null ? 'DEAD' : 'PENDING',
        attempt_count: { increment: 1 },
        last_attempt_at: now,
        last_error_code: error_code.slice(0, 64),
        next_attempt_at,
      },
    });
    if (next_attempt_at !== null) return { disabled_subscription_id: null };
    const sub = await this.prisma.signWebhookSubscription.update({ where: { id: row.subscription_id }, data: { consecutive_dead: { increment: 1 } } });
    if (sub.status !== 'ACTIVE' || sub.internal || sub.consecutive_dead < AUTO_DISABLE_AFTER) return { disabled_subscription_id: null };
    const off = await this.prisma.signWebhookSubscription.updateMany({
      where: { id: sub.id, status: 'ACTIVE' },
      data: { status: 'DISABLED', disabled_reason: 'DELIVERY_FAILURES', updated_at: now },
    });
    return { disabled_subscription_id: off.count === 1 ? sub.id : null };
  }
}

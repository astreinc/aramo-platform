import { PrismaService, SignIntegrationRepository, SignWebhookRepository } from '@aramo/sign';

import { digest, newClientId, newClientSecret } from './credentials.js';
import { encryptWebhookSecret, newWebhookSecret } from './webhook-secrets.js';

// Sign Unified Product S-4 — the OPERATOR CLI for the Sign application registry
// (no HTTP surface). Tenants manage their own installations and third-party
// credentials in the Sign workspace; what only an operator does lives here:
//
//   register-application  register a THIRD_PARTY application (inactive in
//                         production until public third-party activation — D-13)
//   first-party-credential issue an application-level credential for a
//                         FIRST_PARTY application (e.g. aramo-ats); the secret is
//                         printed ONCE and stored only as a digest
//   revoke-credential      revoke a credential by client id
//   first-party-webhook    an application-level webhook subscription for a
//                         FIRST_PARTY application (may target the private
//                         network; payload public-v1); its signing secret is
//                         printed ONCE. The ATS: first-party-webhook aramo-ats
//                         http://ats-service:3000/v1/integrations/sign/webhooks
//
// Usage (after build):
//   node dist/apps/sign-service/src/app/integrations/sign-integration.command.js first-party-credential aramo-ats
//   node …/sign-integration.command.js register-application <key> "<name>" <perm,perm,…> <USER|APPLICATION,…> [role,role,…]
//   node …/sign-integration.command.js revoke-credential <client_id>
//   node …/sign-integration.command.js set-public-profile <key> "<publisher>" <redirect,redirect,…> ["<description>"]
//   node …/sign-integration.command.js application-credential <key> [public]
//   node …/sign-integration.command.js assistant-client "<platform>" <redirect,redirect,…>

async function main(argv: string[]): Promise<number> {
  const [cmd, ...args] = argv;
  const prisma = new PrismaService();
  const repo = new SignIntegrationRepository(prisma);
  try {
    if (cmd === 'first-party-credential') {
      const key = args[0];
      if (key === undefined) return usage();
      const app = await repo.findApplicationByKey(key);
      if (app === null || app.kind !== 'FIRST_PARTY' || app.status !== 'ACTIVE') {
        console.error(`no ACTIVE FIRST_PARTY application "${key}"`);
        return 1;
      }
      const client_id = newClientId();
      const client_secret = newClientSecret();
      await repo.createCredential({ application_id: app.id, installation_id: null, client_id, secret_hash: digest(client_secret), created_by: null });
      console.log(`client_id=${client_id}`);
      console.log(`client_secret=${client_secret}`);
      console.error('Store the secret in the application’s secret configuration now — it is not stored and cannot be shown again.');
      return 0;
    }
    if (cmd === 'first-party-webhook') {
      const [key, url, events] = args;
      if (key === undefined || url === undefined) return usage();
      const app = await repo.findApplicationByKey(key);
      if (app === null || app.kind !== 'FIRST_PARTY' || app.status !== 'ACTIVE') {
        console.error(`no ACTIVE FIRST_PARTY application "${key}"`);
        return 1;
      }
      const secret = newWebhookSecret();
      const w = await new SignWebhookRepository(prisma).createSubscription({
        application_id: app.id,
        installation_id: null,
        tenant_id: null,
        target_url: url,
        event_types: (events ?? '').split(',').filter(Boolean),
        secret_ciphertext: encryptWebhookSecret(secret),
        internal: true,
        // Documents Amendment A3-4 — a first-party application receives the documented
        // public payload (public-v1), exactly like any other application.
        payload_version: 'public-v1',
        created_by: null,
      });
      console.log(`webhook_id=${w.id}`);
      console.log(`signing_secret=${secret}`);
      console.error('Store the signing secret in the receiving application’s configuration now — it cannot be shown again.');
      return 0;
    }
    // Public API Phase 1 (R-10) — a public application's consent-screen profile and redirect
    // URIs, and an application-level credential (CONFIDENTIAL, or PUBLIC for native / CLI / MCP
    // clients, which use PKCE and have no secret). Organizations still install the application.
    if (cmd === 'set-public-profile') {
      const [key, publisher, redirects, description] = args;
      if (key === undefined || publisher === undefined || redirects === undefined) return usage();
      const app = await repo.findApplicationByKey(key);
      if (app === null || app.kind !== 'THIRD_PARTY' || app.owner_tenant_id != null) {
        console.error(`no public THIRD_PARTY application "${key}"`);
        return 1;
      }
      await repo.updateApplicationProfile(app.id, { publisher, redirect_uris: redirects.split(',').filter(Boolean), ...(description !== undefined ? { description } : {}) });
      console.log(`updated ${key}`);
      return 0;
    }
    if (cmd === 'application-credential') {
      const [key, type] = args;
      if (key === undefined) return usage();
      const app = await repo.findApplicationByKey(key);
      if (app === null || app.kind !== 'THIRD_PARTY' || app.owner_tenant_id != null || app.status !== 'ACTIVE') {
        console.error(`no ACTIVE public THIRD_PARTY application "${key}"`);
        return 1;
      }
      const client_type = type === 'public' ? 'PUBLIC' : 'CONFIDENTIAL';
      const client_id = newClientId();
      const client_secret = newClientSecret();
      await repo.createCredential({ application_id: app.id, installation_id: null, client_id, secret_hash: digest(client_secret), created_by: null, client_type });
      console.log(`client_id=${client_id}`);
      if (client_type === 'CONFIDENTIAL') {
        console.log(`client_secret=${client_secret}`);
        console.error('Store the secret in the application’s secret configuration now — it is not stored and cannot be shown again.');
      } else {
        console.error('PUBLIC client: no secret; the application must use PKCE (S256).');
      }
      return 0;
    }
    // MCP Phase 2 (R-2) — one PUBLIC client per AI assistant platform, with its own redirect URIs.
    if (cmd === 'assistant-client') {
      const [label, redirects] = args;
      if (label === undefined || redirects === undefined) return usage();
      const app = await repo.findApplicationByKey('aramo-sign-mcp');
      if (app === null || app.status !== 'ACTIVE') {
        console.error('register the aramo-sign-mcp application first (register-application aramo-sign-mcp "Aramo for AI assistants" sign:envelope:read,sign:envelope:create,sign:envelope:send USER, then set-public-profile)');
        return 1;
      }
      const client_id = newClientId();
      await repo.createCredential({ application_id: app.id, installation_id: null, client_id, secret_hash: digest(newClientSecret()), created_by: null, client_type: 'PUBLIC', redirect_uris: redirects.split(',').filter(Boolean), label });
      console.log(`client_id=${client_id} (${label}; PUBLIC, PKCE, no secret)`);
      return 0;
    }
    if (cmd === 'register-application') {
      const [key, name, perms, modes, roles] = args;
      if (key === undefined || name === undefined || perms === undefined || modes === undefined) return usage();
      const app = await repo.createApplication({
        key,
        name,
        kind: 'THIRD_PARTY',
        requested_permissions: perms.split(',').filter(Boolean),
        modes: modes.split(',').filter(Boolean),
        assertable_roles: (roles ?? '').split(',').filter(Boolean),
      });
      console.log(`registered ${app.key} (${app.id})`);
      return 0;
    }
    if (cmd === 'revoke-credential') {
      const client_id = args[0];
      if (client_id === undefined) return usage();
      if (!(await repo.revokeCredentialByClientId(client_id))) {
        console.error('no such credential');
        return 1;
      }
      console.log(`revoked ${client_id}`);
      return 0;
    }
    return usage();
  } finally {
    await (prisma as unknown as { $disconnect(): Promise<void> }).$disconnect();
  }
}

function usage(): number {
  console.error('usage: sign-integration.command.js first-party-credential <app-key> | first-party-webhook <app-key> <url> [events] | register-application <key> <name> <perms> <modes> [roles] | revoke-credential <client_id> | set-public-profile <key> <publisher> <redirects> [description] | application-credential <key> [public] | assistant-client <label> <redirect,redirect,…>');
  return 1;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    },
  );
}

export { main as signIntegrationCli };

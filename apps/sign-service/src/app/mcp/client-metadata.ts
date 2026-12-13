import { Injectable, Logger } from '@nestjs/common';
import { SignIntegrationRepository } from '@aramo/sign';

import { MCP_APPLICATION_KEY, newClientSecret, digest } from '../integrations/credentials.js';
import { checkTargetResolves } from '../integrations/webhook-target.js';

// Aramo-Sign-MCP-Phase-2-Directive-v1_0-LOCKED R-2 — Client ID Metadata Documents. An AI assistant
// may identify itself by an https URL (its client_id) that serves a JSON document naming its
// redirect URIs. Sign accepts this ONLY for hosts on the allowlist (SIGN_MCP_CLIENT_METADATA_HOSTS,
// comma-separated; unset = off), fetches the document with the public-HTTPS check used for
// webhooks, a 5-second timeout, no redirects and a 64 KB cap, and keeps the client as a PUBLIC
// client of the Aramo MCP application (PKCE, no secret). The document is re-read after an hour.

const MAX_BYTES = 64 * 1024;
const REFRESH_MS = 60 * 60_000;
const TIMEOUT_MS = 5000;

export function metadataHosts(env: NodeJS.ProcessEnv = process.env): Set<string> {
  return new Set((env['SIGN_MCP_CLIENT_METADATA_HOSTS'] ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean));
}

export function isMetadataClientId(client_id: string, hosts: ReadonlySet<string>): boolean {
  try {
    const u = new URL(client_id);
    return u.protocol === 'https:' && u.username === '' && u.password === '' && u.hash === '' && hosts.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function validRedirect(r: unknown): r is string {
  if (typeof r !== 'string' || r.length > 2048) return false;
  try {
    const u = new URL(r);
    return (u.protocol === 'https:' || (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))) && u.hash === '';
  } catch {
    return false;
  }
}

@Injectable()
export class SignClientMetadataResolver {
  private readonly log = new Logger(SignClientMetadataResolver.name);
  private readonly fetched = new Map<string, number>();

  constructor(private readonly integrations: SignIntegrationRepository) {}

  /** Makes sure an allowlisted metadata client exists (and is fresh). Never throws: an unusable
   *  document simply leaves the client unknown, and the OAuth flow refuses it as invalid_client. */
  async ensure(client_id: unknown, fetcher: typeof fetch = fetch): Promise<void> {
    if (typeof client_id !== 'string' || !isMetadataClientId(client_id, metadataHosts())) return;
    const last = this.fetched.get(client_id);
    if (last !== undefined && Date.now() - last < REFRESH_MS) return;
    try {
      if ((await checkTargetResolves(client_id)) !== null) return;
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
      const res = await fetcher(client_id, { redirect: 'error', signal: ctl.signal, headers: { accept: 'application/json' } }).finally(() => clearTimeout(timer));
      if (!res.ok) return;
      const text = await res.text();
      if (text.length > MAX_BYTES) return;
      const doc = JSON.parse(text) as { client_id?: unknown; client_name?: unknown; redirect_uris?: unknown };
      if (doc.client_id !== client_id || !Array.isArray(doc.redirect_uris) || doc.redirect_uris.length === 0 || doc.redirect_uris.length > 10 || !doc.redirect_uris.every(validRedirect)) return;
      const label = typeof doc.client_name === 'string' ? doc.client_name.slice(0, 100) : null;
      const app = await this.integrations.findApplicationByKey(MCP_APPLICATION_KEY);
      if (app === null || app.status !== 'ACTIVE') return;
      const existing = await this.integrations.findCredentialByClientId(client_id);
      if (existing === null) {
        await this.integrations.createCredential({ application_id: app.id, installation_id: null, client_id, secret_hash: digest(newClientSecret()), created_by: null, client_type: 'PUBLIC', redirect_uris: doc.redirect_uris as string[], label });
      } else if (existing.application_id === app.id && existing.client_type === 'PUBLIC') {
        await this.integrations.updateCredentialProfile(existing.id, { redirect_uris: doc.redirect_uris as string[], label });
      } else {
        return;
      }
      this.fetched.set(client_id, Date.now());
    } catch (e) {
      this.log.warn(`client metadata not usable client_id=${client_id} error=${(e as Error).message}`);
    }
  }
}

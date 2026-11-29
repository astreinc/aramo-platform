import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import type { HostBindingClass } from './host-binding.js';

// Per directive §8.1 step 2 + §3 PKCE state cookie. RFC 7636 mandates a
// 43-128-char verifier (base64url-encoded high-entropy). Cognito S256
// challenge = base64url(SHA-256(verifier)).
//
// State-cookie encryption: AES-256-GCM with a 12-byte IV. Output is
// base64url(iv || ciphertext || tag). 32-byte AUTH_PKCE_STATE_KEY,
// supplied as base64url-encoded string.

export interface PkcePair {
  verifier: string;
  challenge: string;
  state: string;
}

export interface PkceStatePayload {
  verifier: string;
  state: string;
  consumer: string;
  issued_at: number;
  // IC-2 PR-4 — the host class + host context sealed at login (F-5). OPTIONAL:
  // a cookie minted before PR-4 carries neither and is a LEGACY (unbound) state
  // for at most its 600 s TTL (F-8). The cookie format and TTL are unchanged.
  host_class?: HostBindingClass | null;
  context_id?: string | null;
  // D-ORG-2 — the sanitized same-host deep link to return to after sign-in.
  return_to?: string | null;
  // Apple Go-Live R-5 (web) — `signup`: a user_not_provisioned result hands the
  // verified email/name to the Personal signup page instead of a pending link.
  intent?: 'signup' | null;
  // Apple Go-Live A1 L-4 proof (a) — the pending-link handle, sealed here (the
  // cookie is encrypted) and never echoed into a URL or a log.
  link_handle?: string | null;
  // Apple Go-Live A1 L-4 path 1 — the signed-in principal the new provider is
  // attached to (no session is resolved at the callback), and where to return.
  link_user_id?: string | null;
  link_return?: string | null;
  // AUTH-SIGNIN-1 Amendment A1 (LOCKED) — present only on the central relay's own
  // PKCE cookie: the organization host the sign-in started on (re-validated) and
  // the SHA-256 of that host's browser-binding nonce. The callback then resolves the
  // principal but does NOT mint; it issues a single-use hand-back to that host.
  handback?: { target_host: string; nonce_hash: string } | null;
}

const VERIFIER_BYTES = 64; // 64 random bytes → ~86-char base64url verifier (within 43-128 range)
const STATE_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

function base64url(buf: Buffer): string {
  return buf.toString('base64url');
}

function fromBase64url(s: string): Buffer {
  return Buffer.from(s, 'base64url');
}

@Injectable()
export class PkceService {
  generate(): PkcePair {
    const verifier = base64url(randomBytes(VERIFIER_BYTES));
    const challenge = base64url(createHash('sha256').update(verifier).digest());
    const state = base64url(randomBytes(STATE_BYTES));
    return { verifier, challenge, state };
  }

  encryptState(payload: PkceStatePayload): string {
    const key = this.loadKey();
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const json = JSON.stringify(payload);
    const ct = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return base64url(Buffer.concat([iv, ct, tag]));
  }

  decryptState(cipherText: string): PkceStatePayload {
    const key = this.loadKey();
    const raw = fromBase64url(cipherText);
    if (raw.length < IV_BYTES + TAG_BYTES) {
      throw new Error('pkce_state_decrypt_failed');
    }
    const iv = raw.subarray(0, IV_BYTES);
    const tag = raw.subarray(raw.length - TAG_BYTES);
    const ct = raw.subarray(IV_BYTES, raw.length - TAG_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    let plain: Buffer;
    try {
      plain = Buffer.concat([decipher.update(ct), decipher.final()]);
    } catch {
      throw new Error('pkce_state_decrypt_failed');
    }
    return JSON.parse(plain.toString('utf8')) as PkceStatePayload;
  }

  // AUTH-SIGNIN-1 Amendment A1 (LOCKED) — the central relay's tickets (the hop from
  // an organization host to the relay, and the sign-out return). The same AES-256-GCM
  // sealing as the state cookie; every ticket carries a `purpose` that open() checks,
  // so a ticket for one step can never be replayed as another (or as a PKCE state).
  seal(purpose: string, body: Record<string, unknown>): string {
    return this.encryptRaw(JSON.stringify({ ...body, purpose, iat: Math.floor(Date.now() / 1000) }));
  }

  /** The ticket body, or null (bad seal, wrong purpose, older than `maxAgeSec`, or from the future). */
  open(purpose: string, cipherText: string | undefined, maxAgeSec: number): Record<string, unknown> | null {
    if (cipherText === undefined || cipherText.length === 0 || cipherText.length > 4096) return null;
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(this.decryptRaw(cipherText)) as Record<string, unknown>;
    } catch {
      return null;
    }
    const iat = body['iat'];
    const now = Math.floor(Date.now() / 1000);
    if (body['purpose'] !== purpose || typeof iat !== 'number' || iat > now + 5 || now - iat > maxAgeSec) return null;
    return body;
  }

  private encryptRaw(json: string): string {
    const key = this.loadKey();
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
    return base64url(Buffer.concat([iv, ct, cipher.getAuthTag()]));
  }

  private decryptRaw(cipherText: string): string {
    const key = this.loadKey();
    const raw = fromBase64url(cipherText);
    if (raw.length < IV_BYTES + TAG_BYTES) throw new Error('seal_open_failed');
    const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, IV_BYTES));
    decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
    return Buffer.concat([decipher.update(raw.subarray(IV_BYTES, raw.length - TAG_BYTES)), decipher.final()]).toString('utf8');
  }

  private loadKey(): Buffer {
    const v = process.env['AUTH_PKCE_STATE_KEY'];
    if (v === undefined || v.length === 0) {
      throw new Error('AUTH_PKCE_STATE_KEY is not configured');
    }
    const buf = fromBase64url(v);
    if (buf.length !== KEY_BYTES) {
      throw new Error(
        `AUTH_PKCE_STATE_KEY must decode to ${KEY_BYTES} bytes (got ${buf.length})`,
      );
    }
    return buf;
  }
}

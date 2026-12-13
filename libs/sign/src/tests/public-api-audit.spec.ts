import { describe, expect, it, vi } from 'vitest';

import { EsignRepository } from '../lib/esign.repository.js';
import { computeEventHash } from '../lib/hash-chain.js';
import { currentIntegrationActor, runAsIntegration } from '../lib/integration-actor.js';

// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-6 — who an action came through, on the
// append-only ledger, without changing any existing hash.

const core = { envelope_id: 'e', event_type: 'ENVELOPE_SENT', actor_type: 'SERVICE', actor_ref: 'u', payload: { a: 1 }, occurred_at: '2026-12-13T10:00:00.000Z' };

function fakeTx() {
  const created: Record<string, unknown>[] = [];
  return {
    created,
    tx: {
      signatureEvent: { findFirst: vi.fn(async () => null), create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => created.push(data)) },
      signNotificationOutbox: { create: vi.fn(async () => ({})) },
    },
  };
}

describe('hash chain stability', () => {
  it('an event without integration fields hashes exactly as before (null and undefined alike)', () => {
    const before = computeEventHash(null, core);
    expect(computeEventHash(null, { ...core, via: null, application_id: null, installation_id: null })).toBe(before);
    expect(computeEventHash(null, { ...core, via: undefined })).toBe(before);
  });
  it('the integration fields are hashed when present', () => {
    expect(computeEventHash(null, { ...core, via: 'API', application_id: 'a', installation_id: 'i' })).not.toBe(computeEventHash(null, core));
  });
});

describe('appendEvent under the Sign API', () => {
  it('outside an API request nothing changes', async () => {
    const { tx, created } = fakeTx();
    await new EsignRepository({} as never).appendEvent(tx as never, { tenant_id: 't', envelope_id: 'e', event_type: 'ENVELOPE_SENT', actor_type: 'SERVICE', actor_ref: 'u' });
    expect(created[0]).toMatchObject({ actor_type: 'SERVICE' });
    expect(created[0]?.['via']).toBeUndefined();
    expect(currentIntegrationActor()).toBeUndefined();
  });
  it('a user acting through an app keeps the user as actor and records the app; an app alone is APPLICATION', async () => {
    const user = fakeTx();
    await runAsIntegration({ application_id: 'a', installation_id: 'i', mode: 'USER', via: 'API' }, () =>
      new EsignRepository({} as never).appendEvent(user.tx as never, { tenant_id: 't', envelope_id: 'e', event_type: 'ENVELOPE_SENT', actor_type: 'SERVICE', actor_ref: 'u' }),
    );
    expect(user.created[0]).toMatchObject({ actor_type: 'SERVICE', actor_ref: 'u', via: 'API', application_id: 'a', installation_id: 'i' });
    const appOnly = fakeTx();
    await runAsIntegration({ application_id: 'a', installation_id: 'i', mode: 'APPLICATION', via: 'API' }, () =>
      new EsignRepository({} as never).appendEvent(appOnly.tx as never, { tenant_id: 't', envelope_id: 'e', event_type: 'ENVELOPE_SENT', actor_type: 'SERVICE', actor_ref: 'i' }),
    );
    expect(appOnly.created[0]).toMatchObject({ actor_type: 'APPLICATION', via: 'API' });
    const stored = appOnly.created[0] as { event_hash: string; occurred_at: Date };
    expect(stored.event_hash).toBe(
      computeEventHash(null, { envelope_id: 'e', event_type: 'ENVELOPE_SENT', actor_type: 'APPLICATION', actor_ref: 'i', payload: null, occurred_at: stored.occurred_at.toISOString(), via: 'API', application_id: 'a', installation_id: 'i' }),
    );
  });
});

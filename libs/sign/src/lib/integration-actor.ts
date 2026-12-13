import { AsyncLocalStorage } from 'node:async_hooks';

// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-6 — who an action came through. The
// Sign API sets this for the duration of one request; every SignatureEvent appended while it is
// set records the application, the installation and how (API, or AGENT in Phase 2). An
// APPLICATION-mode action (no user) is recorded with actor_type APPLICATION. Outside an API
// request nothing is set and events are written exactly as before.

export interface IntegrationActor {
  application_id: string;
  installation_id: string;
  mode: 'USER' | 'APPLICATION';
  via: 'API' | 'AGENT';
}

export const integrationActorStore = new AsyncLocalStorage<IntegrationActor>();

export function runAsIntegration<T>(actor: IntegrationActor, fn: () => Promise<T>): Promise<T> {
  return integrationActorStore.run(actor, fn);
}

export const currentIntegrationActor = (): IntegrationActor | undefined => integrationActorStore.getStore();

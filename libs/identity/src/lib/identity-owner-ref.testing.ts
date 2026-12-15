import type { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

import { IdentityCoreModule } from './identity-core.module.js';
import { PrismaService } from './prisma/prisma.service.js';

// TEST SUPPORT ONLY — Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-7 / S6.
//
// The interim in-process bindings (with/inProcess* in this library) answer a non-org service's contract ports
// from the owner's services. Until S6 they found those services in the booted AppModule graph, which only
// worked because every service imported IdentityCoreModule in PRODUCTION. S6 removes that import from the
// services that no longer read the identity schema (ats, auth, documents and their libs), so the bindings
// resolve the owner's services from HERE instead: the app graph when it still holds IdentityCoreModule (org-
// service, platform-admin, sign-service, or a spec module that imports it), otherwise ONE standalone
// IdentityCoreModule context per test process (same DATABASE_URL, lazily connected). Production code never
// calls this; the S7 shared contract fake (libs/common, directive R-8) retires it with the bindings.

/** What the bindings read: a class (typed) or a string / symbol token. */
export interface IdentityOwnerRef {
  get<T>(typeOrToken: (abstract new (...args: never[]) => T) | string | symbol, options?: { strict?: boolean }): T;
}

/** ModuleRef, a TestingModule or any Nest application context. */
type NestRef = Pick<INestApplicationContext, 'get'>;

let standalone: Promise<INestApplicationContext> | undefined;

function wrap(ref: NestRef): IdentityOwnerRef {
  return { get: <T>(t: unknown, o?: { strict?: boolean }): T => ref.get(t as never, { strict: o?.strict ?? false }) as T };
}

function inGraph(ref: NestRef): boolean {
  try {
    return ref.get(PrismaService, { strict: false }) !== undefined;
  } catch {
    return false;
  }
}

/** The app graph if it holds the identity owner's services, else the standalone owner context. */
export async function identityOwnerRef(ref: NestRef): Promise<IdentityOwnerRef> {
  if (inGraph(ref)) return wrap(ref);
  standalone ??= NestFactory.createApplicationContext(IdentityCoreModule, { logger: false, abortOnError: false });
  return wrap(await standalone);
}

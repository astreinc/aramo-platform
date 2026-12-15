// CCP-A9 — the one-time D7 platform-owner bootstrap command (T2-F1-H3 Amendment A1 A1-2).
//
// NOT a seed. It is never invoked by deploy/seed-prod.sh and never imported by seed.ts,
// seed-platform-owner.ts or seed-astre.ts. Running it against production is a production
// write that needs its own PO authorization (A1-2(7)); it must not be run from a context the
// standing engineering laws prohibit.
//
// It grants exactly platform_owner to the single T2-F1-H3 :28 operator and records the
// operator's D9 attestation. It takes no user, email, tenant or role argument.
//
// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED + PO ruling H2 (2026-12-15): the grant is
// org-service's command (POST /internal/org/commercial/platform-owner-bootstrap, the whole change in ONE
// transaction inside org-service). This CLI never touches the database: it signs the command as the operator
// console (aramo-org-s2s-v2, caller platform, ORG_S2S_KEY_PLATFORM) and reports org-service's answer. Usage
// (inside the platform-admin container, which holds the key and reaches org-service):
//
//   ORG_SERVICE_URL=… ORG_S2S_KEY_PLATFORM=… npm run ccp:bootstrap-platform-owner -- \
//     --po-authorization-ref "<PO authorization reference>" --human-ref-hash <sha256 hex>
//
// Exit codes: 0 granted or already granted (no write); 2 refused; 1 error.
import { randomUUID } from 'node:crypto';
import { hostname, userInfo } from 'node:os';

import { OrgPlatformCommandsHttpClient, orgS2sKey } from '@aramo/org-connections';

import {
  PlatformOwnerBootstrapRefusedError,
  assertBootstrapArguments,
  parseBootstrapArgs,
} from '../src/lib/commercial/commercial-platform-owner-bootstrap.js';

// Through deploy/jiti-tsconfig-runner.mjs (the `npm run` path) the entry file is argv[2];
// directly, argv[1]. The arguments are everything after this file's own entry (D5-DEF-3: a bare
// argv.slice(2) handed the entry path to the parser, which refused it INVALID_ARGUMENT).
function scriptArgs(argv: readonly string[] = process.argv): string[] {
  const i = argv.findIndex((a) => /ccp-bootstrap-platform-owner\.(ts|js)$/.test(a));
  return argv.slice(i < 0 ? 2 : i + 1);
}

async function main(): Promise<number> {
  const args = parseBootstrapArgs(scriptArgs());
  assertBootstrapArguments(args);
  if (orgS2sKey('platform') === undefined) {
    console.error('[ccp-bootstrap] FATAL: ORG_S2S_KEY_PLATFORM is not set.');
    return 1;
  }
  const correlation_id = `ccp-a9-bootstrap:${randomUUID()}`;
  const res = await new OrgPlatformCommandsHttpClient().bootstrapPlatformOwner({
    ...args,
    executed_by: `${userInfo().username}@${hostname()} pid ${process.pid}`,
    correlation_id,
    request_id: correlation_id,
  });
  if (res.outcome === 'REFUSED') throw new PlatformOwnerBootstrapRefusedError(res.refusal as never, res.detail);
  if (res.outcome === 'NOOP_ALREADY_GRANTED') {
    console.log(`[ccp-bootstrap] no-op: ${res.user_id} already holds platform_owner (nothing written).`);
  } else {
    console.log(`[ccp-bootstrap] granted platform_owner to ${res.user_id}; attestation ${res.attestation_id}; audit event ${res.audit_event_id}.`);
  }
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err: unknown) => {
    if (err instanceof PlatformOwnerBootstrapRefusedError) {
      console.error(`[ccp-bootstrap] REFUSED: ${err.refusal} ${JSON.stringify(err.detail)}`);
      process.exit(2);
    }
    console.error(`[ccp-bootstrap] FATAL: ${(err as Error).message}`);
    process.exit(1);
  });

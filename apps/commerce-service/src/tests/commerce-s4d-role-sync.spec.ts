import { afterEach, describe, expect, it, vi } from 'vitest';
import { PLATFORM_TENANT_SENTINEL_ID } from '@aramo/auth';
import { OrgCommandRefusedError, OrgCommandUnavailableError, ORG_ROLES_REPLACE_PLATFORM_ROLE_POLICY_V1, type OrgRolesReplaceRequestV1 } from '@aramo/org-connections';
import { type CommercialChangeRequestService } from '@aramo/subscription';
import { COMMERCIAL_ROLE_CHANGE_ROLE_KEYS, RoleChangeApplyError, commercialPlatformRoleSyncOverOrg, commercialRoleSyncBackoffMs, type CommercialPlatformRoleSyncInput } from '@aramo/commerce-contracts';

import { commerceOrgCommandRefused, commerceOrgDirectoryUnavailable } from '../app/org/commerce-org-directory.module.js';
import { CCP_ROLE_SYNC_DEFAULT_INTERVAL_MS, RoleSyncWorker, roleSyncEnabled, roleSyncIntervalMs } from '../app/ccp-workers/role-sync-worker.service.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) D-3 + ruling RQ-1 (S4d) — commerce's side of the governed role change:
//   S4D-U-1 the role-sync worker is ON unless CCP_ROLE_SYNC_ENABLED=0; interval default 60 s, floor 10 s;
//   S4D-U-2 a tick retries through the change-request service as the platform tenant, never throws, never overlaps;
//   S4D-U-3 the binding sends the governed change to org roles/replace as the difference expected → target,
//           idempotent on change_request_id, the actor a user or the system;
//   S4D-U-4 org-service's refusals, in the shapes they reach commerce (the AramoError commerceOrgCommandRefused
//           re-raises, the default OrgCommandRefusedError), are PERMANENT with the typed reason; 503 / timeout /
//           401 / 429 / a plain error are TRANSIENT (rethrown unchanged);
//   S4D-U-5 the backoff: 60 s after the first attempt, doubling, capped at 1 hour;
//   S4D-U-6 the org policy's commerce keys are exactly the CCP role-change keys (one list, two owners).

const input = (over: Partial<CommercialPlatformRoleSyncInput> = {}): CommercialPlatformRoleSyncInput => ({
  platform_tenant_id: PLATFORM_TENANT_SENTINEL_ID,
  user_id: '00000000-0000-7000-8000-0000000000a1',
  add: ['finance_admin'],
  remove: [],
  change_request_id: '00000000-0000-7000-8000-0000000000c1',
  actor_user_id: '00000000-0000-7000-8000-0000000000b1',
  request_id: 'req-s4d',
  dry_run: false,
  ...over,
});

const okResult = (req: OrgRolesReplaceRequestV1) => ({
  tenant_id: req.tenant_id,
  user_id: req.user_id,
  membership_id: 'm-1',
  changed: true,
  before_role_keys: req.expected_role_keys ?? [],
  role_keys: req.role_keys,
});

const refusal = (status: number, code: string, details: Record<string, unknown>) => commerceOrgCommandRefused({ status, code, message: 'refused', details }, 'req-s4d');

async function reasonOf(p: Promise<unknown>): Promise<string> {
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(RoleChangeApplyError);
  return (e as RoleChangeApplyError).reason;
}

describe('COMMERCE-OWNER-1 S4d — the governed role change, commerce side', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('S4D-U-1 the worker is ON unless CCP_ROLE_SYNC_ENABLED=0; interval default 60 s, floor 10 s', () => {
    expect(roleSyncEnabled({})).toBe(true);
    expect(roleSyncEnabled({ CCP_ROLE_SYNC_ENABLED: '1' })).toBe(true);
    expect(roleSyncEnabled({ CCP_ROLE_SYNC_ENABLED: '0' })).toBe(false);
    expect(CCP_ROLE_SYNC_DEFAULT_INTERVAL_MS).toBe(60_000);
    expect(roleSyncIntervalMs({})).toBe(60_000);
    expect(roleSyncIntervalMs({ CCP_ROLE_SYNC_INTERVAL_MS: '9999' })).toBe(60_000);
    expect(roleSyncIntervalMs({ CCP_ROLE_SYNC_INTERVAL_MS: 'x' })).toBe(60_000);
    expect(roleSyncIntervalMs({ CCP_ROLE_SYNC_INTERVAL_MS: '10000' })).toBe(10_000);
  });

  it('S4D-U-2 a tick retries as the platform tenant, arms per env, never throws and never overlaps', async () => {
    let release: () => void = () => undefined;
    const retry = vi.fn(() => new Promise<{ attempted: number; done: number; refused: number; pending: number }>((r) => (release = () => r({ attempted: 1, done: 1, refused: 0, pending: 0 }))));
    const w = new RoleSyncWorker({ retryPendingRoleSyncs: retry } as unknown as CommercialChangeRequestService);
    const now = new Date('2026-12-16T10:00:00.000Z');
    const first = w.tick(now);
    expect(await w.tick(now)).toBe('SKIPPED');
    release();
    expect(await first).toBe('RAN');
    expect(retry).toHaveBeenCalledTimes(1);
    expect(retry).toHaveBeenCalledWith(now, { platform_tenant_id: PLATFORM_TENANT_SENTINEL_ID, correlation_id: 'ccp-role-sync:2026-12-16T10:00:00.000Z' });

    const failing = new RoleSyncWorker({ retryPendingRoleSyncs: vi.fn().mockRejectedValue(new Error('db down')) } as unknown as CommercialChangeRequestService);
    expect(await failing.tick(now)).toBe('FAILED');

    process.env['CCP_ROLE_SYNC_ENABLED'] = '0';
    const off = new RoleSyncWorker({ retryPendingRoleSyncs: retry } as unknown as CommercialChangeRequestService);
    off.onApplicationBootstrap();
    expect(off.scheduled).toBe(false);
    delete process.env['CCP_ROLE_SYNC_ENABLED'];
    const on = new RoleSyncWorker({ retryPendingRoleSyncs: retry } as unknown as CommercialChangeRequestService);
    on.onApplicationBootstrap();
    expect(on.scheduled).toBe(true);
    await on.onApplicationShutdown();
    expect(on.scheduled).toBe(false);
    expect(await on.tick(now)).toBe('SKIPPED');
  });

  it('S4D-U-3 the binding sends the difference expected → target, idempotent on change_request_id, actor user or system', async () => {
    const sent: OrgRolesReplaceRequestV1[] = [];
    const sync = commercialPlatformRoleSyncOverOrg({
      replaceRoles: async (req) => {
        sent.push(req);
        return okResult(req);
      },
    });
    expect(await sync.replace(input({ dry_run: true }))).toEqual({ changed: true, before_role_keys: [], role_keys: ['finance_admin'] });
    await sync.replace(input({ add: [], remove: ['platform_owner'], actor_user_id: null }));
    expect(sent).toEqual([
      {
        tenant_id: PLATFORM_TENANT_SENTINEL_ID,
        user_id: '00000000-0000-7000-8000-0000000000a1',
        role_keys: ['finance_admin'],
        expected_role_keys: [],
        change_request_id: '00000000-0000-7000-8000-0000000000c1',
        dry_run: true,
        actor: { actor_type: 'user', actor_id: '00000000-0000-7000-8000-0000000000b1' },
        request_id: 'req-s4d',
      },
      {
        tenant_id: PLATFORM_TENANT_SENTINEL_ID,
        user_id: '00000000-0000-7000-8000-0000000000a1',
        role_keys: [],
        expected_role_keys: ['platform_owner'],
        change_request_id: '00000000-0000-7000-8000-0000000000c1',
        dry_run: false,
        actor: { actor_type: 'system', actor_id: null },
        request_id: 'req-s4d',
      },
    ]);
  });

  it('S4D-U-4 org refusals are permanent with the typed reason; 503 / timeout / 401 / 429 / a plain error are transient', async () => {
    const failing = (err: unknown) =>
      commercialPlatformRoleSyncOverOrg({
        replaceRoles: async () => {
          throw err;
        },
      }).replace(input());
    // The AramoError commerce-service's client re-raises (statusCode + context.details).
    expect(await reasonOf(failing(refusal(404, 'NOT_FOUND', { reason: 'membership_not_found' })))).toBe('SUBJECT_NOT_PLATFORM_MEMBER');
    expect(await reasonOf(failing(refusal(400, 'VALIDATION_ERROR', { reason: 'role_not_in_catalog', role_key: 'x' })))).toBe('ROLE_NOT_IN_CATALOG');
    expect(await reasonOf(failing(refusal(409, 'TENANT_LAST_OWNER', { reason: 'platform_last_owner' })))).toBe('PLATFORM_LAST_OWNER');
    expect(await reasonOf(failing(refusal(400, 'VALIDATION_ERROR', { reason: 'role_not_held' })))).toBe('ROLE_CHANGE_REFUSED');
    expect(await reasonOf(failing(refusal(403, 'INSUFFICIENT_PERMISSIONS', { reason: 'role_change_not_allowed' })))).toBe('ROLE_CHANGE_REFUSED');
    // The default re-raised refusal (refusal.status + refusal.details).
    expect(await reasonOf(failing(new OrgCommandRefusedError({ status: 409, code: 'TENANT_LAST_OWNER', message: 'x', details: { reason: 'platform_last_owner' } }, 'r')))).toBe('PLATFORM_LAST_OWNER');
    const detail = await failing(refusal(409, 'TENANT_LAST_OWNER', { reason: 'platform_last_owner' })).catch((e: RoleChangeApplyError) => e.detail);
    expect(detail).toEqual({ org_status: 409, org_code: 'TENANT_LAST_OWNER', org_reason: 'platform_last_owner' });

    for (const transient of [
      commerceOrgDirectoryUnavailable('timeout', 'r'),
      new OrgCommandUnavailableError('org_unreachable', 'r'),
      refusal(429, 'AI_RATE_LIMITED', {}),
      Object.assign(new Error('unauthorized'), { statusCode: 401 }),
      new Error('socket hang up'),
    ]) {
      const e = await failing(transient).catch((x: unknown) => x);
      expect(e).toBe(transient);
      expect(e).not.toBeInstanceOf(RoleChangeApplyError);
    }
  });

  it('S4D-U-5 the backoff: 60 s after the first attempt, doubling, capped at 1 hour', () => {
    expect([0, 1, 2, 3, 6, 7, 50].map(commercialRoleSyncBackoffMs)).toEqual([60_000, 60_000, 120_000, 240_000, 1_920_000, 3_600_000, 3_600_000]);
  });

  it("S4D-U-6 the org policy's commerce keys are exactly the CCP role-change keys", () => {
    expect([...ORG_ROLES_REPLACE_PLATFORM_ROLE_POLICY_V1.commerce!.may_add].sort()).toEqual([...COMMERCIAL_ROLE_CHANGE_ROLE_KEYS].sort());
    expect([...ORG_ROLES_REPLACE_PLATFORM_ROLE_POLICY_V1.commerce!.may_remove].sort()).toEqual([...COMMERCIAL_ROLE_CHANGE_ROLE_KEYS].sort());
  });
});

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  TENANT_RESET_REQUIRED_ENV,
  tenantResetCommitFromEnv,
  tenantResetEnvProblem,
} from '../tenant-reset/tenant-reset-env.js';

// D-7(b) (LOCKED) — PO ruling 2026-12-15: the tenant-reset CLI runs inside the server (the ats-service
// container) and refuses, before any connection, when its organization read or its database login is missing.
// The refusal names the variables, never their values.

const SECRET_KEY = 'k3y-material-never-printed-0123456789abcdef';
const SECRET_PASSWORD = 'pw-never-printed-9876';
const FULL = {
  DATABASE_URL: `postgresql://aramo_ats:${SECRET_PASSWORD}@postgres:5432/aramo?schema=public`,
  ORG_SERVICE_URL: 'http://org-service:3005',
  ORG_S2S_KEY_ATS: SECRET_KEY,
  COMMERCE_SERVICE_URL: 'http://commerce-service:3007',
  COMMERCE_S2S_KEY_ATS: SECRET_KEY,
};

describe('tenant-reset CLI environment check (PO ruling 2026-12-15)', () => {
  it('passes when the container environment carries every required variable', () => {
    expect(tenantResetEnvProblem(FULL)).toBeNull();
    expect([...TENANT_RESET_REQUIRED_ENV]).toEqual(['DATABASE_URL', 'ORG_SERVICE_URL', 'ORG_S2S_KEY_ATS', 'COMMERCE_SERVICE_URL', 'COMMERCE_S2S_KEY_ATS']);
  });

  it('refuses when ORG_S2S_KEY_ATS is missing or blank, naming it and pointing at the in-container run', () => {
    for (const v of [undefined, '', '   ']) {
      const msg = tenantResetEnvProblem({ ...FULL, ORG_S2S_KEY_ATS: v });
      expect(msg).toContain('ORG_S2S_KEY_ATS is not set');
      expect(msg).toContain('exec ats-service');
      expect(msg).toContain('dist/apps/ats-service/src/tenant-reset/tenant-reset.command.js');
      expect(msg).not.toContain('ORG_SERVICE_URL');
    }
  });

  it('refuses when the commerce usage summary key is missing (COMMERCE-OWNER-1 S5 / F-2)', () => {
    expect(tenantResetEnvProblem({ ...FULL, COMMERCE_S2S_KEY_ATS: undefined })).toContain('COMMERCE_S2S_KEY_ATS is not set');
  });

  it('refuses when ORG_SERVICE_URL is missing', () => {
    expect(tenantResetEnvProblem({ ...FULL, ORG_SERVICE_URL: undefined })).toContain('ORG_SERVICE_URL is not set');
  });

  it('lists every missing variable when several are absent (a Mac shell with only a DATABASE_URL)', () => {
    const msg = tenantResetEnvProblem({ DATABASE_URL: FULL.DATABASE_URL });
    expect(msg).toContain('ORG_SERVICE_URL, ORG_S2S_KEY_ATS, COMMERCE_SERVICE_URL, COMMERCE_S2S_KEY_ATS are not set');
    expect(msg).toContain('Never run it from the Mac');
  });

  it('never prints a value — not the key, not the database password', () => {
    for (const env of [
      { ...FULL, ORG_SERVICE_URL: undefined },
      { ...FULL, ORG_S2S_KEY_ATS: undefined },
      { ORG_S2S_KEY_ATS: SECRET_KEY },
      { DATABASE_URL: FULL.DATABASE_URL },
    ]) {
      const msg = tenantResetEnvProblem(env) ?? '';
      expect(msg.length).toBeGreaterThan(0);
      expect(msg).not.toContain(SECRET_KEY);
      expect(msg).not.toContain(SECRET_PASSWORD);
    }
  });

  it('records the image release revision when the container has no git checkout', () => {
    expect(tenantResetCommitFromEnv(undefined, { ARAMO_RELEASE_REVISION: 'abc1234' })).toBe('abc1234');
    expect(tenantResetCommitFromEnv('explicit', { ARAMO_RELEASE_REVISION: 'abc1234' })).toBe('explicit');
    expect(tenantResetCommitFromEnv(undefined, { ARAMO_EXECUTION_COMMIT: 'e1', ARAMO_RELEASE_REVISION: 'r1' })).toBe('e1');
    expect(tenantResetCommitFromEnv(undefined, { ARAMO_RELEASE_REVISION: 'unknown' })).toBeNull();
    expect(tenantResetCommitFromEnv(undefined, {})).toBeNull();
  });

  it('the CLI checks the environment before it opens any connection', () => {
    const src = readFileSync(resolve(__dirname, '../tenant-reset/tenant-reset.command.ts'), 'utf8');
    const check = src.indexOf('tenantResetEnvProblem(process.env)');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(src.indexOf('new Client('));
    expect(check).toBeLessThan(src.indexOf('new OrgIdentityDirectoryHttpClient('));
    expect(src).not.toMatch(/approved Mac/);
  });
});

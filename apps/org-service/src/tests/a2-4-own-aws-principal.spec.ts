import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Amendment-A2-Close-Out-v1_1-LOCKED A2-4 (v1.1) — org-service
// runs on exactly one AWS credential, its own (IAM user from infrastructure-lightsail/org-service-iam.tf).
// Static check of docker-compose.prod.yml: the box-wide AWS key is never passed through to org-service;
// its AWS_* pair comes only from the guarded ORG_AWS_* pair. ci/scripts/verify-env-passthrough.ts
// (assertion 5) enforces the same rule in CI.

const ROOT = resolve(__dirname, '../../../..');
const compose = parseYaml(readFileSync(resolve(ROOT, 'docker-compose.prod.yml'), 'utf8')) as {
  services: Record<string, { environment?: string[] }>;
};
const env = (compose.services['org-service']?.environment ?? []).map(String);
const tf = readFileSync(resolve(ROOT, 'infrastructure-lightsail/org-service-iam.tf'), 'utf8');

describe('A2-4 (v1.1) — org-service AWS principal', () => {
  it('has no bare-name passthrough of the box-wide AWS key', () => {
    expect(env).not.toContain('AWS_ACCESS_KEY_ID');
    expect(env).not.toContain('AWS_SECRET_ACCESS_KEY');
  });

  it('maps AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY only from its own guarded ORG_AWS_* pair', () => {
    const ids = env.filter((e) => e.startsWith('AWS_ACCESS_KEY_ID'));
    const secrets = env.filter((e) => e.startsWith('AWS_SECRET_ACCESS_KEY'));
    expect(ids).toHaveLength(1);
    expect(secrets).toHaveLength(1);
    expect(ids[0]).toMatch(/^AWS_ACCESS_KEY_ID=\$\{ORG_AWS_ACCESS_KEY_ID:\?[^}]+\}$/);
    expect(secrets[0]).toMatch(/^AWS_SECRET_ACCESS_KEY=\$\{ORG_AWS_SECRET_ACCESS_KEY:\?[^}]+\}$/);
  });

  it('the org IAM user: 3 statements, no access key in state, pool id from a variable', () => {
    expect(tf).toContain('resource "aws_iam_user" "org"');
    expect(tf).toContain('resource "aws_iam_user_policy" "org"');
    expect(tf).not.toContain('aws_iam_access_key');
    expect([...tf.matchAll(/^\s+sid\s+=/gm)]).toHaveLength(3);
    expect(tf).toContain('secret:aramo/${var.secrets_env}/org/*');
    expect(tf).toContain('actions   = ["cognito-idp:AdminDisableUser", "cognito-idp:AdminEnableUser"]');
    expect(tf).toContain('userpool/${var.org_cognito_tenant_user_pool_id}');
    expect(tf).not.toMatch(/userpool\/[a-z]{2}-[a-z]+-\d_/);
    expect(tf).toContain('actions   = ["ses:SendEmail", "ses:SendRawEmail"]');
    expect(tf).toContain('variable = "ses:FromAddress"');
    expect(tf).toContain('values   = [var.org_ses_from_address]');
    expect(tf).toContain('output "org_iam_user_name"');
  });
});

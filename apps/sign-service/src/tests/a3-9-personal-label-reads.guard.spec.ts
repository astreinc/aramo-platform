import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

// Documents Amendment A3 (LOCKED) A3-9 / D-8 — the Sign half of the direct-identity guard: the Personal
// workspace label ("<name> — Personal") is made from org-service's user display-name operation
// (ORG_USER_DISPLAY_NAME_READER → OrgUserDisplayNameHttpClient), never from an identity user read.
// Scope: the label sites (sender-template-studio.service.ts — the Studio letterhead / gallery preview;
// sender-context.service.ts — the workspace name of the sender context). Sign's other identity reads
// (the sender context's user e-mail / tenant row / membership, billing, inbox, …) are NOT label reads
// and are outside A3-9 (listed in the A3-9 report).

const SIGN_SRC = resolve(__dirname, '..');
const ROOT = resolve(SIGN_SRC, '../../..');

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === 'tests') continue;
      out.push(...sourceFiles(p));
    } else if (name.endsWith('.ts') && !name.endsWith('.spec.ts') && !name.endsWith('.test.ts')) {
      out.push(p);
    }
  }
  return out;
}

// personalWorkspaceLabel(<anything but the org-service answer>) — the label made from an identity read.
const LABEL_CALL = /personalWorkspaceLabel\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g;
const CONTRACT_ARG = /^await this\.users\.displayName\([^)]*\)$/;
// Documents Amendment A2-5 — Sign's own template fill labels a Personal letterhead from the A1-3
// organization-branding contract's owner_display_name (also an org-service answer, not an identity read).
const BRANDING_ARG = /^brand\.owner_display_name$/;

function labelArgs(src: string): string[] {
  return [...stripComments(src).matchAll(LABEL_CALL)].map((m) => (m[1] ?? '').trim());
}

describe('A3-9 — Sign\'s Personal workspace label is read through org-service', () => {
  it('the scanner is non-vacuous', () => {
    expect(labelArgs('x = personalWorkspaceLabel(user?.display_name);')).toEqual(['user?.display_name']);
    expect(labelArgs('x = personalWorkspaceLabel(await this.users.displayName(auth.sub, requestId));')).toEqual(['await this.users.displayName(auth.sub, requestId)']);
    expect(CONTRACT_ARG.test('user?.display_name')).toBe(false);
  });

  it('every personalWorkspaceLabel(...) call in sign-service source takes an org-service answer (display name or branding owner name)', () => {
    const hits: string[] = [];
    let calls = 0;
    for (const f of sourceFiles(join(SIGN_SRC, 'app'))) {
      for (const arg of labelArgs(readFileSync(f, 'utf8'))) {
        // The function's own definition (its parameter list) is not a call site.
        if (arg.startsWith('display_name:')) continue;
        calls += 1;
        if (!CONTRACT_ARG.test(arg) && !BRANDING_ARG.test(arg)) hits.push(`${relative(ROOT, f)}: personalWorkspaceLabel(${arg})`);
      }
    }
    // sender-template-studio (1) + sender-context (1): the display-name operation; sign-template-fill (1): branding.
    expect(calls).toBe(3);
    expect(hits).toEqual([]);
  });

  it('the Studio imports nothing from @aramo/identity; both label sites inject ORG_USER_DISPLAY_NAME_READER; the dead identity label helper is gone', () => {
    const studio = stripComments(readFileSync(join(SIGN_SRC, 'app/sender/sender-template-studio.service.ts'), 'utf8'));
    expect(studio).not.toMatch(/from\s+['"]@aramo\/identity['"]/);
    expect(studio).not.toMatch(/findUserById/);
    expect(studio).toMatch(/@Inject\(ORG_USER_DISPLAY_NAME_READER\) private readonly users: OrgUserDisplayNameReader/);
    const context = stripComments(readFileSync(join(SIGN_SRC, 'app/sender/sender-context.service.ts'), 'utf8'));
    expect(context).toMatch(/@Inject\(ORG_USER_DISPLAY_NAME_READER\) private readonly users: OrgUserDisplayNameReader/);
    expect(context).not.toMatch(/personalLabelOf/);
    const app = stripComments(readFileSync(join(SIGN_SRC, 'app/app.module.ts'), 'utf8'));
    expect(app).toMatch(/provide: ORG_USER_DISPLAY_NAME_READER, useFactory: \(\): OrgUserDisplayNameReader => new OrgUserDisplayNameHttpClient\('sign'\)/);
  });
});

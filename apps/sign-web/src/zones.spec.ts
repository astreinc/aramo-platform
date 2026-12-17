import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { zoneFor } from './zones';

describe('Sign S-2 — authentication zones of the one Sign application', () => {
  it.each([
    ['/s/abc', '', 'guest-sign'],
    ['/s/abc/', '?x=1', 'guest-sign'],
    ['/d/abc', '', 'guest-download'],
    ['/c/abc', '', 'guest-copy'],
    ['/f/abc', '', 'guest-form'],
    ['/forms', '', 'workspace'],
    ['/forms/abc', '', 'workspace'],
    ['/qes/callback', '?code=c&state=s', 'guest-sign'],
    ['/qes/callbackx', '', 'workspace'],
    ['/', '?token=abc', 'guest-sign'],
    ['/', '', 'workspace'],
    ['/sign/envelopes', '', 'workspace'],
    ['/personal', '', 'workspace'],
    ['/login', '?error=X', 'workspace'],
    ['/signup', '', 'workspace'],
    ['/sign', '?token=abc', 'workspace'],
    ['/settings', '', 'workspace'],
    ['/cloud/google-picker', '', 'cloud-picker'],
    ['/cloud/google-picker/x', '', 'workspace'],
  ] as const)('%s%s → %s', (path, search, zone) => {
    expect(zoneFor(path, search)).toBe(zone);
  });

  // The guest zone must never import the session/auth library or workspace code:
  // a guest page makes no session call and carries no workspace credentials.
  // Client Rule Consolidation G-3 / C2 — the ONE exception is @aramo/sign-client: pure
  // TypeScript rules (no session, no network, no React, no npm dependency).
  it('guest code imports no @aramo library except @aramo/sign-client, and not the workspace', () => {
    const dir = resolve(__dirname, 'guest');
    const files: string[] = [];
    const walk = (d: string): void => {
      for (const n of readdirSync(d)) {
        const p = join(d, n);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(n) && !/\.spec\./.test(n)) files.push(p);
      }
    };
    walk(dir);
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      expect(src, f).not.toMatch(/from ['"]@aramo\/(?!sign-client['"])/);
      expect(src, f).not.toMatch(/from ['"]\.\.\/workspace/);
    }
  });

  // A4 G-4 — the page hosting Google's picker for the app: no session, no workspace code, and
  // its one API call (redeeming the single-use code) carries no cookies.
  it('the cloud-picker zone imports no workspace code and its API call omits credentials', () => {
    const dir = resolve(__dirname, 'cloud-picker');
    for (const n of readdirSync(dir).filter((x) => /\.(ts|tsx)$/.test(x) && !/\.spec\./.test(x))) {
      const src = readFileSync(join(dir, n), 'utf8');
      expect(src, n).not.toMatch(/from ['"]@aramo\/(?!sign-client['"])/);
      expect(src, n).not.toMatch(/from ['"]\.\.\/workspace/);
    }
    const page = readFileSync(join(dir, 'GooglePickerPage.tsx'), 'utf8');
    expect([...page.matchAll(/fetchFn\(/g)].length).toBe(1);
    expect(page).toContain("credentials: 'omit'");
  });

  it.each(['guest/sign-api.ts', 'guest/form-api.ts'])('every guest API call omits credentials (%s)', (file) => {
    const src = readFileSync(resolve(__dirname, file), 'utf8');
    const calls = [...src.matchAll(/fetch\(/g)].length;
    expect(calls).toBeGreaterThan(0);
    expect([...src.matchAll(/^\s+credentials: 'omit',$/gm)].length).toBe(calls);
  });

  // FORMS-1 — the shared robot check imports nothing from either zone (the guest bundle uses it).
  it('the shared robot check imports no @aramo library and no zone code', () => {
    const src = readFileSync(resolve(__dirname, 'turnstile.tsx'), 'utf8');
    expect(src).not.toMatch(/from ['"]@aramo\//);
    expect(src).not.toMatch(/from ['"]\.\/(workspace|guest)/);
  });
});

// UAT DEL-09 / PRF-01 retest — elements drawn outside the `.sg` shell (the fe-foundation
// dialog portal and the workspace toast) must get the Sign tokens, or their colours resolve
// to nothing (invisible primary buttons; an invisible "Profile saved" toast).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const css = readFileSync(resolve(__dirname, 'styles.css'), 'utf8');

/** The selector list of the first rule that defines `--ink`. */
function tokenSelectors(): string[] {
  const at = css.indexOf('--ink:');
  const open = css.lastIndexOf('{', at);
  const prevClose = css.lastIndexOf('}', open);
  const header = css.slice(prevClose + 1, open).replace(/\/\*[\s\S]*?\*\//g, '');
  return header.split(',').map((s) => s.trim()).filter(Boolean);
}

describe('Sign tokens reach elements outside the shell', () => {
  it('the token rule covers .sg, the dialog portal and the toast', () => {
    expect(tokenSelectors()).toEqual(expect.arrayContaining(['.sg', '.tc-dialog__content', '.sg-toast']));
  });

  it('the toast keeps its own dark background and white text', () => {
    const rule = css.slice(css.lastIndexOf('.sg-toast {'));
    expect(rule).toMatch(/background:\s*var\(--ink\)/);
    expect(rule).toMatch(/color:\s*#fff/);
  });
});

// TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 3 — the template preview keeps its PDF inside the row.
describe('template preview PDF', () => {
  const guest = readFileSync(resolve(__dirname, '../guest/index.css'), 'utf8');
  it('caps the canvas to its container inside the scoped preview wrapper', () => {
    expect(css).toMatch(/\.sg-tplpreview \.sg-pdfpage canvas \{[^}]*width: 100%/);
    expect(css).toMatch(/\.sg-tplpreview \.sg-pdfpage \{[^}]*position: relative/);
    expect(css).toMatch(/\.sg-tplpreview \.sg-onpage \{[^}]*position: absolute/);
  });
  it('the PDF page class never collides with the workspace page layout class', () => {
    expect(guest).not.toMatch(/\.sg-page[\s{]/);
    expect(guest).toMatch(/\.sg-pdfpage canvas \{[^}]*width: 100%/);
  });
});

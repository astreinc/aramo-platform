import { ORG_MICROSOFT_BASE_PATH } from '@aramo/org-connections';
import { describe, expect, it } from 'vitest';

import { ORG_SECTIONS, orgSectionByKey, orgSectionForPath, orgSectionsFor } from '../sections';

import { MICROSOFT_API_BASE } from './microsoft-api';
import {
  MICROSOFT_PANEL_RETURN_PATHS,
  MICROSOFT_RETURN_OUTCOMES,
  MICROSOFT_WORDS,
  microsoftReasonText,
  microsoftReturnNotice,
  microsoftReturnOf,
  withoutMicrosoftReturn,
} from './microsoft-words';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-6 / S-12 / §3 web — the words
// module, the return contract, the mirrored API base, and the Org Home section registration.

/** Every string the words module can produce (functions called with a sample name). */
function allStrings(v: unknown): string[] {
  if (typeof v === 'string') return [v];
  if (typeof v === 'function') return [String((v as (s: string) => string)('Contracts'))];
  if (v !== null && typeof v === 'object') return Object.values(v).flatMap(allStrings);
  return [];
}

describe('microsoft-words', () => {
  it('never says a bare "Sites"/"site": always "SharePoint site(s)" (S-12)', () => {
    const strings = allStrings(MICROSOFT_WORDS);
    expect(strings.length).toBeGreaterThan(40);
    const bare = strings
      .map((s) => s.replace(/https?:\/\/\S+/g, ''))
      .filter((s) => /(?<!SharePoint )\bsites?\b/i.test(s));
    expect(bare).toEqual([]);
    expect(MICROSOFT_WORDS.sites_title).toBe('SharePoint sites');
  });

  it('parses the return parameters and ignores unknown outcomes', () => {
    expect(MICROSOFT_RETURN_OUTCOMES).toEqual(['connected', 'site_granted', 'site_removed', 'cancelled', 'error']);
    expect(microsoftReturnOf('?microsoft=connected')).toEqual({ outcome: 'connected', reason: null });
    expect(microsoftReturnOf('?microsoft=error&reason=consent_denied')).toEqual({ outcome: 'error', reason: 'consent_denied' });
    expect(microsoftReturnOf('?microsoft=hacked')).toBeNull();
    expect(microsoftReturnOf('?x=1')).toBeNull();
    expect(withoutMicrosoftReturn('?microsoft=error&reason=x&tab=2')).toBe('?tab=2');
    expect(withoutMicrosoftReturn('?microsoft=connected')).toBe('');
  });

  it('notices: success words, a known reason’s words, else the outcome’s words', () => {
    expect(microsoftReturnNotice({ outcome: 'site_granted', reason: null })).toEqual({ ok: true, text: MICROSOFT_WORDS.returned.site_granted });
    expect(microsoftReturnNotice({ outcome: 'error', reason: 'state_expired' }).text).toBe(MICROSOFT_WORDS.reasons['state_expired']);
    expect(microsoftReturnNotice({ outcome: 'cancelled', reason: 'nope' })).toEqual({ ok: false, text: MICROSOFT_WORDS.returned.cancelled });
    expect(microsoftReasonText('toString')).toBeNull();
  });

  it('return paths are the two hosts of the panel', () => {
    expect(MICROSOFT_PANEL_RETURN_PATHS).toEqual({ org_home: '/org/microsoft', sign_settings: '/sign/settings/integrations' });
    expect(orgSectionByKey('microsoft').path).toBe(MICROSOFT_PANEL_RETURN_PATHS.org_home);
  });

  it('the mirrored API base equals the v1 contract’s ORG_MICROSOFT_BASE_PATH', () => {
    expect(MICROSOFT_API_BASE).toBe(ORG_MICROSOFT_BASE_PATH);
  });
});

describe('Org Home section "Microsoft 365"', () => {
  it('is registered in group shared at /org/microsoft, after Settings', () => {
    const s = orgSectionByKey('microsoft');
    expect(s).toMatchObject({ label: 'Microsoft 365', path: '/org/microsoft', group: 'shared' });
    const shared = ORG_SECTIONS.filter((x) => x.group === 'shared').map((x) => x.key);
    expect(shared).toEqual(['settings', 'microsoft', 'templates', 'gallery', 'audit']);
    expect(orgSectionForPath('/org/microsoft')?.key).toBe('microsoft');
  });

  it('has the same audience as the other shared admin sections (admins, not template authors)', () => {
    expect(orgSectionsFor('admin').map((x) => x.key)).toContain('microsoft');
    expect(orgSectionsFor('templates').map((x) => x.key)).not.toContain('microsoft');
    expect(orgSectionsFor('none')).toEqual([]);
  });
});

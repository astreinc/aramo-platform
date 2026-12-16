import { describe, expect, it } from 'vitest';

import { maskPhone } from '../index.js';

// D-7(b) (LOCKED) D-5 — maskPhone moved here from libs/sign so Sign and org-service's signup mask with ONE
// definition. (The signup-SMS wire contract that shared this spec was retired by SIGNUP-SMS-ORG-1 R-5.)

describe('maskPhone', () => {
  it('masks all but the first country digit and the last two digits', () => {
    expect(maskPhone('+14155550123')).toBe(`+1${'•'.repeat(8)}23`);
    expect(maskPhone('+14155550123')).not.toContain('555');
    expect(maskPhone('+123')).toBe('+••');
  });
});

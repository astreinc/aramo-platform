// Runs under vitest and mobile Jest (globals only).
// UAT 2026-12-03 — ticking the answers of a "one of" condition (web and app use this rule).
import { CONDITION_ONE_OF_COPY, toggleOneOfValue } from '../index.js';

describe('toggleOneOfValue', () => {
  const choices = ['opt1', 'opt2', 'opt3'];

  it('ticks an answer, keeping the dropdown order', () => {
    expect(toggleOneOfValue(choices, ['opt3'], 'opt1', true)).toEqual({ values: ['opt1', 'opt3'], kept_one: false });
  });

  it('unticks an answer while another stays', () => {
    expect(toggleOneOfValue(choices, ['opt1', 'opt2'], 'opt1', false)).toEqual({ values: ['opt2'], kept_one: false });
  });

  it('refuses to untick the last answer and keeps it', () => {
    expect(toggleOneOfValue(choices, ['opt2'], 'opt2', false)).toEqual({ values: ['opt2'], kept_one: true });
  });

  it('drops a stored value that is no longer a choice', () => {
    expect(toggleOneOfValue(choices, ['gone', 'opt1'], 'opt2', true)).toEqual({ values: ['opt1', 'opt2'], kept_one: false });
  });

  it('has the shared words', () => {
    expect(CONDITION_ONE_OF_COPY.hint).toBe('Tick every answer that shows this field.');
    expect(CONDITION_ONE_OF_COPY.keep_one).toMatch(/^Keep at least one answer ticked\./);
  });
});

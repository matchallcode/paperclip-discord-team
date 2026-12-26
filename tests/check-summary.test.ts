import { describe, expect, it } from 'vitest';
import { summarizeChecks } from '../src/check-summary.js';

describe('summarizeChecks', () => {
  it('counts two passes and one failure', () => {
    expect(summarizeChecks(['PASS', 'FAIL', 'PASS'])).toStrictEqual({
      passed: 2,
      failed: 1,
      total: 3,
    });
  });

  it('returns zero counts for an empty array', () => {
    expect(summarizeChecks([])).toStrictEqual({ passed: 0, failed: 0, total: 0 });
  });

  it('counts all passes', () => {
    expect(summarizeChecks(['PASS', 'PASS'])).toStrictEqual({ passed: 2, failed: 0, total: 2 });
  });

  it('counts all failures', () => {
    expect(summarizeChecks(['FAIL', 'FAIL'])).toStrictEqual({ passed: 0, failed: 2, total: 2 });
  });

  it.each([
    { category: 'non-array string', values: 'PASS' },
    { category: 'non-array null', values: null },
    { category: 'non-array object', values: { 0: 'PASS', length: 1 } },
    { category: 'middle hole', values: ['PASS', ...[]].concat(new Array(1), ['FAIL']) },
    { category: 'trailing hole', values: ['PASS'].concat(new Array(1)) },
    { category: 'lowercase string', values: ['pass'] },
    { category: 'mixed-case string', values: ['Fail'] },
    { category: 'other string', values: ['PASS', 'UNKNOWN'] },
    { category: 'string with whitespace', values: ['PASS '] },
    { category: 'non-string number', values: [1] },
    { category: 'non-string boolean', values: [true] },
    { category: 'non-string null', values: [null] },
    { category: 'explicit undefined', values: [undefined] },
    { category: 'wrapped string', values: [new String('PASS')] },
    { category: 'object coercible to FAIL', values: [{ toString: () => 'FAIL' }] },
  ])('throws TypeError for $category', ({ values }) => {
    expect(() => summarizeChecks(values)).toThrow(TypeError);
  });
});

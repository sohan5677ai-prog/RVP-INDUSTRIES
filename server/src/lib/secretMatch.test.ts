import { describe, expect, it } from 'vitest';
import { secretMatches } from './secretMatch.js';

describe('secretMatches', () => {
  it('accepts only the exact secret', () => {
    expect(secretMatches('abc123', 'abc123')).toBe(true);
    expect(secretMatches('abc124', 'abc123')).toBe(false);
    expect(secretMatches('abc', 'abc123')).toBe(false);
  });
  it('never matches when either side is missing', () => {
    for (const [a, b] of [['', ''], [undefined, undefined], ['x', ''], ['x', undefined], [['x'], 'x']] as const) {
      expect(secretMatches(a, b as string | undefined)).toBe(false);
    }
  });
});

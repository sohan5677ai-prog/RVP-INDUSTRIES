import { describe, expect, it } from 'vitest';
import {
  baseMime,
  cleanRatings,
  computeScore,
  gradeFor,
  missingRequiredSlots,
  sniffMatches,
  SHOT_SLOTS,
} from './qualityRules.js';

const params = [
  { key: 'a', weight: 3 },
  { key: 'b', weight: 1 },
];

describe('computeScore', () => {
  it('maps all-5 to 100 and all-1 to 0', () => {
    expect(computeScore({ a: 5, b: 5 }, params)).toBe(100);
    expect(computeScore({ a: 1, b: 1 }, params)).toBe(0);
  });

  it('weights parameters', () => {
    // a=5 (100% x3), b=1 (0% x1) -> 75
    expect(computeScore({ a: 5, b: 1 }, params)).toBe(75);
  });

  it('is null while any active parameter is unrated or out of range', () => {
    expect(computeScore({ a: 5 }, params)).toBeNull();
    expect(computeScore({ a: 5, b: 6 }, params)).toBeNull();
    expect(computeScore({ a: 5, b: 2.5 }, params)).toBeNull();
  });
});

describe('gradeFor', () => {
  it('bands the score', () => {
    expect(gradeFor(90)).toBe('A');
    expect(gradeFor(85)).toBe('A');
    expect(gradeFor(70)).toBe('B');
    expect(gradeFor(50)).toBe('C');
    expect(gradeFor(49)).toBe('D');
    expect(gradeFor(null)).toBeNull();
  });
});

describe('cleanRatings', () => {
  it('drops unknown keys and bad values', () => {
    expect(cleanRatings({ a: 3, b: '4', c: 5, d: 0 }, ['a', 'b', 'd'])).toEqual({ a: 3, b: 4 });
    expect(cleanRatings(null, ['a'])).toEqual({});
  });
});

describe('missingRequiredSlots', () => {
  it('lists required slots with nothing uploaded', () => {
    const required = SHOT_SLOTS.filter((s) => s.required).map((s) => s.key);
    expect(missingRequiredSlots([]).map((s) => s.key)).toEqual(required);
    expect(missingRequiredSlots(required)).toEqual([]);
  });
});

describe('sniffMatches', () => {
  it('accepts real headers and rejects mismatches', () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom')]);
    const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]);
    expect(sniffMatches(jpeg, 'image/jpeg')).toBe(true);
    expect(sniffMatches(mp4, 'video/mp4;codecs=avc1')).toBe(true);
    expect(sniffMatches(webm, 'video/webm')).toBe(true);
    expect(sniffMatches(jpeg, 'video/mp4')).toBe(false);
    expect(sniffMatches(Buffer.from('<html>'), 'image/jpeg')).toBe(false);
  });

  it('strips codec parameters', () => {
    expect(baseMime('Video/MP4; codecs="avc1"')).toBe('video/mp4');
  });
});

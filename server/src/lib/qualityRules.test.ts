import { describe, expect, it } from 'vitest';
import {
  ACTIVE_SLOTS,
  activeSlotByKey,
  baseMime,
  cleanRatings,
  computeScore,
  DEFAULT_ACTIVE_KEYS,
  DEFAULT_PARAMETERS,
  gradeFor,
  missingRequiredSlots,
  slotLabel,
  sniffMatches,
} from './qualityRules.js';

const params = [
  { key: 'a', weight: 3 },
  { key: 'b', weight: 1 },
];

describe('computeScore (0-100 %)', () => {
  it('is the weighted mean of the percentages', () => {
    expect(computeScore({ a: 100, b: 100 }, params)).toBe(100);
    expect(computeScore({ a: 0, b: 0 }, params)).toBe(0);
    // (80*3 + 40*1) / 4 = 70
    expect(computeScore({ a: 80, b: 40 }, params)).toBe(70);
  });

  it('treats 0 % as a real rating, not a missing one', () => {
    expect(computeScore({ a: 0, b: 100 }, params)).toBe(25);
  });

  it('is null while any active parameter is unrated or out of range', () => {
    expect(computeScore({ a: 50 }, params)).toBeNull();
    expect(computeScore({ a: 50, b: 101 }, params)).toBeNull();
    expect(computeScore({ a: 50, b: 12.5 }, params)).toBeNull();
    expect(computeScore({ a: 50, b: null }, params)).toBeNull();
  });
});

describe('computeScore with lower-is-better parameters', () => {
  const mixed = [
    { key: 'neatness', weight: 1, higherIsBetter: true },
    { key: 'holes', weight: 1, higherIsBetter: false },
  ];
  it('counts a lower-is-better reading as 100 - reading', () => {
    // neat 90 (quality 90) + holes 10 % (quality 90) = 90
    expect(computeScore({ neatness: 90, holes: 10 }, mixed)).toBe(90);
    // 0 % holes is perfect, 100 % holes is the worst
    expect(computeScore({ neatness: 100, holes: 0 }, mixed)).toBe(100);
    expect(computeScore({ neatness: 100, holes: 100 }, mixed)).toBe(50);
  });
  it('sets holes/damage and dust to lower-is-better by default', () => {
    const dir = Object.fromEntries(DEFAULT_PARAMETERS.map((p) => [p.key, p.higherIsBetter]));
    expect(dir).toMatchObject({ neatness: true, holes_damage: false, dust: false });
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
  it('keeps whole 0-100 values of known keys', () => {
    expect(cleanRatings({ a: 0, b: '75', c: 50, d: 101, e: null }, ['a', 'b', 'd', 'e'])).toEqual({ a: 0, b: 75 });
    expect(cleanRatings(null, ['a'])).toEqual({});
  });
});

describe('shot list', () => {
  it('is 2-4 photos (2 required) and up to 2 optional videos', () => {
    expect(ACTIVE_SLOTS.map((s) => [s.key, s.kind, s.min, s.max])).toEqual([
      ['photos', 'PHOTO', 2, 4],
      ['videos', 'VIDEO', 0, 2],
    ]);
  });

  it('needs two photos before submitting; videos are optional', () => {
    expect(missingRequiredSlots([]).map((s) => s.key)).toEqual(['photos']);
    expect(missingRequiredSlots(['photos']).map((s) => s.key)).toEqual(['photos']);
    expect(missingRequiredSlots(['photos', 'photos'])).toEqual([]);
  });

  it('keeps labels for old slots but refuses new uploads into them', () => {
    expect(slotLabel('plate')).toBe('Number plate');
    expect(activeSlotByKey('plate')).toBeUndefined();
    expect(activeSlotByKey('photos')?.max).toBe(4);
  });

  it('switches on only neatness, holes/damage and dust by default', () => {
    expect(DEFAULT_ACTIVE_KEYS).toEqual(['neatness', 'holes_damage', 'dust']);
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

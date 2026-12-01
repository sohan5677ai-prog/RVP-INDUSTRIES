import { describe, expect, it } from 'vitest';
import { cleanAiRatings, computeFlags, normalisePlate, platesMatch } from './qualityAiRules.js';

describe('platesMatch', () => {
  it('matches after normalising and on partial reads', () => {
    expect(normalisePlate('ap 03 tx-1234')).toBe('AP03TX1234');
    expect(platesMatch('AP03 TX 1234', 'AP03TX1234')).toBe(true);
    expect(platesMatch('TX1234', 'AP03TX1234')).toBe(true);
  });

  it('forgives O/0, I/1, B/8, S/5, Z/2 misreads', () => {
    expect(platesMatch('AP03TXI234', 'AP03TX1234')).toBe(true);
    expect(platesMatch('APO3TX1234', 'AP03TX1234')).toBe(true);
  });

  it('flags a different lorry but not a fragment too short to judge', () => {
    expect(platesMatch('KA01MN9999', 'AP03TX1234')).toBe(false);
    expect(platesMatch('AP0', 'AP03TX1234')).toBe(true);
  });
});

describe('computeFlags', () => {
  const ai = {
    ratings: [
      { key: 'holes_damage', rating: 25, reason: 'Several torn bags visible' },
      { key: 'neatness', rating: 75, reason: 'Tidy stack' },
      { key: 'insects', rating: null, reason: 'Cannot see' },
    ],
    plateText: 'AP03TX1234',
    photoProblems: null,
  };

  it('flags only gaps of 25+ points where both sides rated', () => {
    const flags = computeFlags(ai, { holes_damage: 100, neatness: 55, insects: 0 }, 'AP03 TX 1234');
    expect(flags).toEqual([{ type: 'RATING_GAP', key: 'holes_damage', inspector: 100, ai: 25, reason: 'Several torn bags visible' }]);
  });

  it('flags a plate mismatch and photo problems', () => {
    const flags = computeFlags({ ...ai, plateText: 'KA01MN9999', photoProblems: 'Number plate photo is blurry' }, {}, 'AP03TX1234');
    expect(flags.map((f) => f.type)).toEqual(['PLATE_MISMATCH', 'PHOTO_PROBLEM']);
  });
});

describe('cleanAiRatings', () => {
  it('drops unknown/duplicate keys, rounds, and nulls out-of-range ratings', () => {
    const out = cleanAiRatings(
      [{ key: 'neatness', rating: 74.6, reason: 'ok' }, { key: 'neatness', rating: 10 }, { key: 'bogus', rating: 30 }, { key: 'dust', rating: 170 }, { key: 'holes_damage', rating: 0 }],
      ['neatness', 'dust', 'holes_damage'],
    );
    expect(out).toEqual([{ key: 'neatness', rating: 75, reason: 'ok' }, { key: 'dust', rating: null, reason: '' }, { key: 'holes_damage', rating: 0, reason: '' }]);
    expect(cleanAiRatings('nope', ['x'])).toEqual([]);
  });
});

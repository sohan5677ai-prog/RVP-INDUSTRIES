import { describe, it, expect, vi } from 'vitest';

vi.mock('../lib/prisma.js', () => ({ prisma: {} }));
vi.mock('./marketPriceWhatsapp.service.js', () => ({ sendInternalNotice: vi.fn() }));
vi.mock('../lib/gemini.js', () => ({ generateMarketDigest: vi.fn() }));
vi.mock('./marketInsights.service.js', () => ({ marketInsights: vi.fn(), crushMarginPerKg: vi.fn() }));
vi.mock('./marketForecast.service.js', () => ({ forecastSummaryLines: vi.fn() }));

const { trippedRules } = await import('./marketAlert.service.js');
const { weekKeyOf } = await import('./marketDigest.service.js');

const rule = (kind: 'ABOVE' | 'BELOW' | 'MOVE_PCT', value: number) => ({ kind, value });

describe('price alert rules', () => {
  it('ABOVE fires only on the crossing day', () => {
    expect(trippedRules([rule('ABOVE', 30)], 30.5, 29.8)).toHaveLength(1);
    expect(trippedRules([rule('ABOVE', 30)], 31, 30.5)).toHaveLength(0); // already above yesterday
    expect(trippedRules([rule('ABOVE', 30)], 29.9, 29)).toHaveLength(0);
  });

  it('BELOW fires only on the crossing day', () => {
    expect(trippedRules([rule('BELOW', 27)], 26.9, 27.4)).toHaveLength(1);
    expect(trippedRules([rule('BELOW', 27)], 26.5, 26.9)).toHaveLength(0);
  });

  it('MOVE_PCT fires on a big move either way', () => {
    expect(trippedRules([rule('MOVE_PCT', 3)], 30.9, 30)).toHaveLength(1); // +3%
    expect(trippedRules([rule('MOVE_PCT', 3)], 29, 30)).toHaveLength(1); // -3.3%
    expect(trippedRules([rule('MOVE_PCT', 3)], 30.5, 30)).toHaveLength(0);
    expect(trippedRules([rule('MOVE_PCT', 3)], 30.5, null)).toHaveLength(0); // no yesterday
  });
});

describe('weekly summary week', () => {
  it('keys a week by its Monday', () => {
    expect(weekKeyOf('2026-11-30')).toBe('2026-11-30'); // a Monday
    expect(weekKeyOf('2026-12-06')).toBe('2026-11-30'); // Sunday
    expect(weekKeyOf('2026-12-07')).toBe('2026-12-07');
  });
});

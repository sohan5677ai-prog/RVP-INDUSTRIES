import { describe, it, expect } from 'vitest';
import { addDays, dailySeries, fitHolt, forecast, seasonalMove, MIN_POINTS } from './marketForecast.js';

function series(start: string, values: number[]): Map<string, number> {
  return new Map(values.map((v, i) => [addDays(start, i), v]));
}

describe('dailySeries', () => {
  it('fills short gaps with straight lines', () => {
    const s = dailySeries(new Map([['2026-01-01', 10], ['2026-01-05', 14]]));
    expect(s.map((p) => p.v)).toEqual([10, 11, 12, 13, 14]);
  });

  it('restarts after a long gap instead of drawing a fake line', () => {
    const s = dailySeries(new Map([['2026-01-01', 10], ['2026-03-01', 20], ['2026-03-02', 21]]));
    expect(s.map((p) => p.day)).toEqual(['2026-03-01', '2026-03-02']);
  });
});

describe('forecast', () => {
  it('needs enough history', () => {
    expect(forecast(series('2026-01-01', Array(MIN_POINTS - 1).fill(30)), 7)).toBeNull();
  });

  it('keeps a flat market flat with a tight range', () => {
    const f = forecast(series('2026-01-01', Array(60).fill(30)), 14)!;
    expect(f.path).toHaveLength(14);
    expect(f.path[13].predicted).toBeCloseTo(30, 3);
    expect(f.path[13].upper - f.path[13].lower).toBeLessThan(0.01);
  });

  it('follows a steady rise but damps it', () => {
    const f = forecast(series('2026-01-01', Array.from({ length: 60 }, (_, i) => 30 + i * 0.1)), 30)!;
    const last = 30 + 59 * 0.1;
    expect(f.path[0].predicted).toBeGreaterThan(last);
    // Damped: 30 days of a 0.1/day trend adds well under 3.0.
    expect(f.path[29].predicted - last).toBeLessThan(3);
    expect(f.path[29].predicted - last).toBeGreaterThan(0.3);
  });

  it('blends in last year\'s same-weeks move', () => {
    // Last year: flat at 30 then +20% over the next 30 days. This year: flat at 30.
    const prices = new Map<string, number>();
    for (let i = 0; i < 90; i++) prices.set(addDays('2025-10-01', i), i < 60 ? 30 : 30 + ((i - 59) / 30) * 6);
    for (let i = 0; i < 60; i++) prices.set(addDays('2026-10-01', i), 30);
    const season = seasonalMove(prices, '2026-11-29', 30);
    expect(season?.years).toBe(1);
    const f = forecast(prices, 30)!;
    expect(f.seasonalYears).toBe(1);
    expect(f.path[29].predicted).toBeGreaterThan(30.5); // pulled up by last year
  });

  it('widens the range to real scored errors when they are larger', () => {
    const prices = series('2026-01-01', Array(60).fill(30));
    const f = forecast(prices, 7, () => 5)!; // past forecasts were off by ±5%
    expect(f.path[6].upper).toBeCloseTo(31.5, 2);
  });

  it('fits sensible smoothing weights', () => {
    const fit = fitHolt(Array.from({ length: 40 }, (_, i) => 30 + Math.sin(i / 3)));
    expect(fit.alpha).toBeGreaterThan(0);
    expect(fit.sigma).toBeGreaterThan(0);
  });
});

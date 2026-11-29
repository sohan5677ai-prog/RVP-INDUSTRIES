import { describe, it, expect } from 'vitest';
import { addMonths, askedFor, buildSchedule, dueThrough, monthsBetween, quotaOf, scheduledMonthCount } from './saleContract.js';

// 600 t over 100 t a month = 6 months, Dec 2026 .. May 2027.
const T = 600_000;
const M = 100_000;

describe('month keys', () => {
  it('adds months across a year end', () => {
    expect(addMonths('2026-12', 1)).toBe('2027-01');
    expect(addMonths('2026-12', 13)).toBe('2028-01');
    expect(addMonths('2027-01', -1)).toBe('2026-12');
    expect(monthsBetween('2026-11', '2027-02')).toBe(3);
  });
});

describe('quotas', () => {
  it('splits the total, the last month taking the remainder', () => {
    expect(scheduledMonthCount(550_000, M)).toBe(6);
    expect(quotaOf(5, 550_000, M)).toBe(50_000);
    expect(quotaOf(6, 550_000, M)).toBe(0);
    expect(dueThrough(9, 550_000, M)).toBe(550_000);
  });

  it('carries a shortfall forward', () => {
    // Month 0 lifted only 70 t → month 1 asks 130 t.
    expect(askedFor(1, T, M, 70_000)).toBe(130_000);
  });

  it('counts an excess ahead', () => {
    // Month 0 lifted 160 t → month 1 asks only 40 t; 210 t → month 1 asks nothing.
    expect(askedFor(1, T, M, 160_000)).toBe(40_000);
    expect(askedFor(1, T, M, 210_000)).toBe(0);
  });
});

describe('buildSchedule', () => {
  it('tracks short, ahead and current months', () => {
    const rows = buildSchedule({
      startMonth: '2026-12',
      totalKg: T,
      monthlyKg: M,
      liftedByMonth: { '2026-12': 70_000, '2027-01': 180_000 },
      currentMonth: '2027-02',
    });
    expect(rows).toHaveLength(6);
    expect(rows[0]).toMatchObject({ month: '2026-12', targetKg: 100_000, liftedKg: 70_000, closingKg: 30_000, state: 'SHORT' });
    expect(rows[1]).toMatchObject({ month: '2027-01', carriedInKg: 30_000, targetKg: 130_000, closingKg: -50_000, state: 'AHEAD' });
    expect(rows[2]).toMatchObject({ month: '2027-02', carriedInKg: -50_000, targetKg: 50_000, state: 'CURRENT' });
    expect(rows[3].state).toBe('UPCOMING');
  });

  it('does not project a shortfall into months that have not started', () => {
    const rows = buildSchedule({
      startMonth: '2026-11',
      totalKg: 1_200_000,
      monthlyKg: M,
      liftedByMonth: { '2026-11': 53_290 },
      currentMonth: '2026-11',
    });
    expect(rows).toHaveLength(12);
    expect(rows[0]).toMatchObject({ carriedInKg: 0, targetKg: 100_000, liftedKg: 53_290, state: 'CURRENT' });
    for (const r of rows.slice(1)) expect(r).toMatchObject({ carriedInKg: 0, targetKg: 100_000, state: 'UPCOMING' });
  });

  it('carries a shortfall only into the month after it ended', () => {
    const rows = buildSchedule({
      startMonth: '2026-11',
      totalKg: 1_200_000,
      monthlyKg: M,
      liftedByMonth: { '2026-11': 80_000 },
      currentMonth: '2026-12',
    });
    expect(rows[1]).toMatchObject({ carriedInKg: 20_000, targetKg: 120_000, state: 'CURRENT' });
    expect(rows[2]).toMatchObject({ carriedInKg: 0, targetKg: 100_000, state: 'UPCOMING' });
  });

  it('shortens the tail when lifted ahead', () => {
    const rows = buildSchedule({
      startMonth: '2026-11',
      totalKg: 300_000,
      monthlyKg: M,
      liftedByMonth: { '2026-11': 250_000 },
      currentMonth: '2026-11',
    });
    expect(rows.map((r) => r.targetKg)).toEqual([100_000, 50_000, 0]);
  });

  it('keeps carrying an unlifted balance past the last scheduled month', () => {
    const rows = buildSchedule({
      startMonth: '2026-12',
      totalKg: 200_000,
      monthlyKg: M,
      liftedByMonth: { '2026-12': 100_000, '2027-01': 60_000 },
      currentMonth: '2027-03',
    });
    expect(rows.map((r) => r.month)).toEqual(['2026-12', '2027-01', '2027-02', '2027-03']);
    expect(rows[2]).toMatchObject({ quotaKg: 0, targetKg: 40_000, state: 'SHORT' });
    expect(rows[3]).toMatchObject({ targetKg: 40_000, state: 'CURRENT' });
  });

  it('stops at the schedule end once everything is lifted', () => {
    const rows = buildSchedule({
      startMonth: '2026-12',
      totalKg: 200_000,
      monthlyKg: M,
      liftedByMonth: { '2026-12': 200_000 },
      currentMonth: '2027-05',
    });
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ targetKg: 0, closingKg: 0 });
  });
});

import { describe, expect, it } from 'vitest';
import { summariseSupplier } from './qualitySuppliers.service.js';

const p = (score: number, day: number, bags: [number | null, number | null, number | null] = [100, 2, 1], ded: [number | null, number | null] = [null, null]) => ({
  score, createdAt: new Date(Date.UTC(2026, 10, day)), totalBags: bags[0], damagedBags: bags[1], wetBags: bags[2],
  deductionKg: ded[0], deductionAmount: ded[1],
});

describe('summariseSupplier', () => {
  it('is null with no lorries', () => {
    expect(summariseSupplier([])).toBeNull();
  });

  it('averages, grades, and lists recent grades newest first', () => {
    const s = summariseSupplier([p(90, 1), p(60, 3), p(40, 2)])!;
    expect(s.lorries).toBe(3);
    expect(s.avgScore).toBe(63);
    expect(s.grade).toBe('C');
    expect(s.recentGrades).toEqual(['C', 'D', 'A']);
    expect(s.trend).toBeNull();
  });

  it('averages damaged bags over lorries where they were recorded', () => {
    const s = summariseSupplier([p(80, 1, [null, 10, null]), p(80, 2, [null, 5, null]), p(80, 3, [null, null, null])])!;
    expect(s.avgDamagedBags).toBe(7.5);
    expect(summariseSupplier([p(80, 1, [null, null, null])])!.avgDamagedBags).toBeNull();
  });

  it('reports a trend with six or more lorries and totals deductions', () => {
    const pts = [p(50, 1), p(50, 2), p(50, 3), p(80, 4, undefined, [100, 3000]), p(80, 5), p(80, 6, undefined, [50, 1500.4])];
    const s = summariseSupplier(pts)!;
    expect(s.trend).toBe(30);
    expect(s.deductionKg).toBe(150);
    expect(s.deductionAmount).toBe(4500);
  });
});

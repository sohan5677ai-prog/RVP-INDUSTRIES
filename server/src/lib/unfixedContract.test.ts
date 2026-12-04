import { describe, it, expect } from 'vitest';
import { advanceCap, autoFixBlocker, effectiveAdvancePct, computeFixing, istDay, daysUntil, exposureAt, finalRateFor, onAccountContractId, type UnfixedLorry } from './unfixedContract.js';

// The example deal: 500 t at 27.0405, lorries billed at the PO's 2-decimal 27.04.
const lorries: UnfixedLorry[] = Array.from({ length: 20 }, (_, i) => ({
  purchaseId: `p${i}`,
  netKg: 25_000,
  billedRatePerKg: 27.04,
  billedAmount: 25_000 * 27.04,
  hasGst: i < 12, // 300 t with GST, 200 t without
}));

describe('unfixed contract maths', () => {
  it('never fixes below the base rate', () => {
    expect(finalRateFor(27.0405, 25)).toBe(27.0405);
    expect(finalRateFor(27.0405, 31)).toBe(31);
  });

  it('re-prices the WHOLE arrived quantity at the fixed rate', () => {
    const f = computeFixing(lorries, 27.0405, 31);
    expect(f.netKg).toBe(500_000);
    // 500 t x 31 = 1,55,00,000; billed 500 t x 27.04 = 1,35,20,000.
    expect(f.billedValue).toBe(13_520_000);
    expect(f.upliftAmount).toBe(1_980_000);
    expect(f.billedValue + f.upliftAmount).toBe(15_500_000);
    // GST only on the 300 t that came with GST: 300,000 x 3.96 x 5%.
    expect(f.suggestedGst).toBe(59_400);
    expect(f.floorApplied).toBe(false);
  });

  it('a falling market still pays the base rate (and collects the 4th-decimal half-paisa)', () => {
    const f = computeFixing(lorries, 27.0405, 25);
    expect(f.finalRate).toBe(27.0405);
    expect(f.floorApplied).toBe(true);
    expect(f.upliftAmount).toBe(250); // 500,000 x 0.0005
  });

  it('exposure is never negative', () => {
    expect(exposureAt(lorries, 27.04, 20)).toBe(0);
    expect(exposureAt(lorries, 27.04, 28)).toBe(480_000);
  });

  it('advance cap uses the larger of the deal value and what was billed', () => {
    expect(advanceCap({ advancePct: 80, agreedQtyKg: 500_000, baseRate: 27.0405, billedValue: 0 })).toBe(10_816_200);
    expect(advanceCap({ advancePct: 80, agreedQtyKg: 100_000, baseRate: 27, billedValue: 5_000_000 })).toBe(4_000_000);
  });

  it('a fixed advance amount replaces the percentage', () => {
    // 500 t at 27.0405 = 1,35,20,250; pay only 1 Cr before fixing.
    expect(advanceCap({ advancePct: 80, advanceAmount: 10_000_000, agreedQtyKg: 500_000, baseRate: 27.0405, billedValue: 14_000_000 })).toBe(10_000_000);
    expect(advanceCap({ advancePct: 80, advanceAmount: null, agreedQtyKg: 500_000, baseRate: 27.0405, billedValue: 0 })).toBe(10_816_200);
    expect(effectiveAdvancePct({ advancePct: 80, advanceAmount: 10_000_000, agreedQtyKg: 500_000, baseRate: 27.0405 })).toBe(73.96);
    expect(effectiveAdvancePct({ advancePct: 80, advanceAmount: null, agreedQtyKg: 500_000, baseRate: 27.0405 })).toBe(80);
  });

  it('counts days by IST calendar date', () => {
    const deadline = new Date('2028-01-30T00:00:00+05:30');
    expect(daysUntil(deadline, new Date('2028-01-29T23:00:00+05:30'))).toBe(1);
    expect(daysUntil(deadline, new Date('2028-01-30T18:00:00+05:30'))).toBe(0);
  });

  describe('deadline auto-fix', () => {
    const deadline = new Date('2028-01-30T00:00:00+05:30');
    const ready = { status: 'DELIVERY_COMPLETE', fixDeadline: deadline };
    const nextMorning = new Date('2028-01-31T00:20:00+05:30');

    it('waits until the deadline day is over', () => {
      expect(autoFixBlocker(ready, null, new Date('2028-01-30T23:50:00+05:30'))).toBeNull();
    });
    it('fixes once the deadline day has a rate', () => {
      expect(autoFixBlocker(ready, 29.5, nextMorning)).toBeNull();
    });
    it('waits for the deadline-day rate', () => {
      expect(autoFixBlocker(ready, null, nextMorning)).toMatch(/2028-01-30/);
    });
    it('needs delivery marked complete first', () => {
      expect(autoFixBlocker({ ...ready, status: 'OPEN' }, 29.5, nextMorning)).toMatch(/delivery complete/);
    });
    it('names the IST day', () => {
      expect(istDay(new Date('2028-03-31T20:00:00Z'))).toBe('2028-04-01');
    });
  });
});

describe('on-account payment → contract', () => {
  const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
  const deal = { id: 'c1', dealDate: d('2026-11-28'), settled: false };
  const pick = (over: Partial<Parameters<typeof onAccountContractId>[0]> = {}) =>
    onAccountContractId({ paymentDate: d('2026-12-02'), contracts: [deal], regularPoDates: [], ...over });

  it('counts towards the one running contract', () => {
    expect(pick()).toBe('c1');
    expect(pick({ paymentDate: d('2026-11-28') })).toBe('c1');
    expect(pick({ regularPoDates: [d('2026-10-01')] })).toBe('c1');
  });

  it('stays on the party account when it could belong elsewhere', () => {
    expect(pick({ paymentDate: d('2026-11-27') })).toBeNull();
    expect(pick({ contracts: [] })).toBeNull();
    expect(pick({ contracts: [deal, { ...deal, id: 'c2' }] })).toBeNull();
    expect(pick({ contracts: [{ ...deal, settled: true }] })).toBeNull();
    expect(pick({ regularPoDates: [d('2026-11-30')] })).toBeNull();
  });
});

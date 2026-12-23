import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/prisma.js', () => ({ prisma: {} }));

const { buildPortalMonths, periodFromArn } = await import('./gstPortalSummary.service.js');

const h = (igst: number, cgst = 0, sgst = 0) => ({ igst, cgst, sgst });
const tx = (o: { desc: string; type: 'Cr' | 'Dr'; refNo?: string | null; period?: string | null; amount: ReturnType<typeof h>; date?: string }) => ({
  date: o.date ?? '2026-05-17T18:30:00.000Z',
  desc: o.desc,
  type: o.type,
  refNo: o.refNo ?? null,
  period: o.period ?? null,
  amount: o.amount,
});

describe('gst portal summary', () => {
  it('reads the return period from an ARN', () => {
    expect(periodFromArn('AA370426390439P')).toBe('042026');
    expect(periodFromArn('AA3711265337709')).toBe('112026');
    expect(periodFromArn('DI3705260069365')).toBeNull();
  });

  it('builds each filed month from the three ledgers (real Oct/Nov 2026 shape)', () => {
    const itc = {
      opening: h(0),
      closing: h(0),
      txns: [
        tx({ desc: 'ITC accrued through - Inputs', type: 'Cr', refNo: 'AA3710264925705', period: '102026', amount: h(3186, 63634, 63634) }),
        tx({ desc: 'Other than reverse charge', type: 'Dr', refNo: 'DI3711260105140', period: '102026', amount: h(3186, 63634, 26056) }),
        tx({ desc: 'ITC accrued through - Inputs', type: 'Cr', refNo: 'AA3711265337709', period: '112026', amount: h(210591, 16390, 16390) }),
        tx({ desc: 'Other than reverse charge', type: 'Dr', refNo: 'DI3712260121348', period: '112026', amount: h(210591, 16390, 53968) }),
      ],
    };
    const tax = {
      opening: null,
      closing: h(0),
      txns: [
        // The liability ledger leaves the period empty: tied by ARN.
        tx({ desc: 'Other than reverse charge', type: 'Dr', refNo: 'AA3710264925705', amount: h(77276, 7800, 7800) }),
        tx({ desc: 'Reverse charge and supplies made u/s 9(5)', type: 'Dr', refNo: 'AA3710264925705', amount: h(0) }),
        tx({ desc: 'Other than reverse charge', type: 'Cr', refNo: 'DI3711260105140', amount: h(77276, 7800, 7800) }),
        tx({ desc: 'Other than reverse charge', type: 'Dr', refNo: 'AA3711265337709', amount: h(1365377, 26187, 26187) }),
      ],
    };
    const cash = {
      opening: h(0),
      closing: h(0),
      txns: [
        tx({ desc: 'Amount deposited', type: 'Cr', amount: h(1127005, 9797, 0), date: null as any }),
        tx({ desc: 'Other than reverse charge', type: 'Dr', period: '112026', amount: h(1127005, 9797, 0) }),
      ],
    };
    const [oct, nov] = buildPortalMonths(itc, tax, cash);
    expect(oct.period).toBe('102026');
    expect(oct.arn).toBe('AA3710264925705');
    expect(oct.liability).toEqual(h(77276, 7800, 7800));
    expect(oct.closingItc).toEqual(h(0, 0, 37578));
    expect(nov.openingItc).toEqual(h(0, 0, 37578));
    expect(nov.cashPaid).toEqual(h(1127005, 9797, 0));
    // Tax = credit used + cash, to the rupee.
    const t = (x: { igst: number; cgst: number; sgst: number }) => x.igst + x.cgst + x.sgst;
    expect(t(nov.liability)).toBe(t(nov.itcUsed) + t(nov.cashPaid));
    expect(nov.closingItc).toEqual(h(0));
  });
});

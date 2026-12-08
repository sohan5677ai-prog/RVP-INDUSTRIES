import { describe, it, expect, vi } from 'vitest';

vi.mock('../lib/prisma.js', () => ({ prisma: {} }));
vi.mock('../controllers/settings.controller.js', () => ({ getCompanyProfileRow: vi.fn() }));
vi.mock('../controllers/report.controller.js', () => ({ getGstReport: vi.fn() }));
vi.mock('../lib/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const { smartSetOff, parse3b, parseLedgerBalance, periodsBetween, gstr3bDueDate, periodRange } = await import('./gst3b.service.js');

const H = (igst: number, cgst: number, sgst: number) => ({ igst, cgst, sgst });

describe('smart set-off (sections 49, 49A, 49B; rule 88A)', () => {
  it('uses IGST credit against IGST first and pays the rest in cash', () => {
    const r = smartSetOff(H(1000, 0, 0), H(300, 0, 0));
    expect(r.cash).toEqual(H(700, 0, 0));
    expect(r.leftover).toEqual(H(0, 0, 0));
  });

  it('uses CGST and SGST credit against IGST liability (inter-state sales, local purchases)', () => {
    // RVP's usual month: sells out of state (IGST), buys in AP (CGST + SGST).
    const r = smartSetOff(H(1000, 0, 0), H(0, 300, 300));
    expect(r.cash).toEqual(H(400, 0, 0));
    expect(r.used).toEqual([
      { from: 'cgst', against: 'igst', amount: 300 },
      { from: 'sgst', against: 'igst', amount: 300 },
    ]);
  });

  it('never uses CGST credit against SGST or the reverse', () => {
    const r = smartSetOff(H(0, 0, 500), H(0, 500, 0));
    expect(r.cash).toEqual(H(0, 0, 500));
    expect(r.leftover).toEqual(H(0, 500, 0));
  });

  it('splits spare IGST credit to where CGST/SGST credit falls short - least cash', () => {
    // Naive "IGST against CGST first" would leave SGST short and CGST credit idle.
    const r = smartSetOff(H(0, 100, 100), H(100, 100, 0));
    expect(r.cash).toEqual(H(0, 0, 0));
    expect(r.used).toContainEqual({ from: 'igst', against: 'sgst', amount: 100 });
    expect(r.leftover).toEqual(H(0, 0, 0));
  });

  it('uses up IGST credit before any CGST/SGST credit, as rule 88A requires', () => {
    const r = smartSetOff(H(0, 200, 200), H(150, 200, 200));
    expect(r.cash).toEqual(H(0, 0, 0));
    expect(r.leftover.igst).toBe(0);
    expect(r.leftover.cgst + r.leftover.sgst).toBe(150);
  });

  it('carries unused credit forward', () => {
    const r = smartSetOff(H(77275.75, 7800, 7800), H(214501.01, 0, 0));
    expect(r.cash).toEqual(H(0, 0, 0));
    expect(r.leftover.igst).toBeCloseTo(121625.26, 2);
  });
});

describe('portal parsers', () => {
  it('reads table 3.1(a) and net credit from a GSTR-3B summary', () => {
    const p = parse3b({
      gstin: '37ABJFR4630H1Z1',
      ret_period: '112026',
      sup_details: { osup_det: { txval: 1000000, iamt: 50000, camt: 500, samt: 500, csamt: 0 } },
      itc_elg: { itc_avl: [{ ty: 'OTH', iamt: 10000, camt: 2000, samt: 2000 }], itc_net: { iamt: 9000, camt: 2000, samt: 2000 } },
    });
    expect(p).toEqual({ liability: H(50000, 500, 500), taxable: 1000000, itc: H(9000, 2000, 2000) });
  });

  it('finds the same tables inside the auto-calculated wrapper, and sums itc_avl when there is no net', () => {
    const p = parse3b({ r3bautopop: { liabitc: { sup_details: { osup_det: { txval: 10, iamt: 1 } }, elgitc: { itc_avl: [{ iamt: 2 }, { camt: 3, samt: 3 }] } } } });
    expect(p.liability).toEqual(H(1, 0, 0));
    expect(p.itc).toEqual(H(2, 3, 3));
    expect(parse3b(null)).toEqual({ liability: null, taxable: null, itc: null });
  });

  it('reads the ledger balance the TaxPro sandbox sends (cash tax head only)', () => {
    const cash = (n: number) => ({ intr: 9, oth: 9, tx: n, fee: 9, pen: 9 });
    const b = parseLedgerBalance({
      cash_bal: { igst: cash(100), cgst: cash(20), sgst: cash(30), cess: cash(0), igst_tot_bal: 136 },
      itc_bal: { igst_bal: 5, cgst_bal: 6, sgst_bal: 7, cess_bal: 0 },
      itc_blck_bal: { igst_blck_bal: 1, cgst_blck_bal: 0, sgst_blck_bal: 0 },
    });
    expect(b).toEqual({ cash: H(100, 20, 30), itc: H(5, 6, 7), blocked: H(1, 0, 0) });
    expect(parseLedgerBalance({})).toBeNull();
  });
});

describe('3B periods', () => {
  it('lists months across a year end and puts the deadline on the 20th', () => {
    expect(periodsBetween('112026', '022027')).toEqual(['112026', '122026', '012027', '022027']);
    expect(gstr3bDueDate('122026').toISOString()).toBe('2027-01-20T18:29:59.999Z');
    const r = periodRange('112026');
    expect(r.from.toISOString()).toBe('2026-10-31T18:30:00.000Z'); // 1 Nov 00:00 IST
    expect(r.to.toISOString()).toBe('2026-11-30T18:29:59.999Z'); // 30 Nov 23:59 IST
  });
});

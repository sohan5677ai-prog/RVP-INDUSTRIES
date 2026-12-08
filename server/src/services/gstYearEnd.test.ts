import { describe, it, expect, vi } from 'vitest';

vi.mock('../lib/prisma.js', () => ({ prisma: {} }));
vi.mock('../controllers/settings.controller.js', () => ({ getCompanyProfileRow: vi.fn() }));
vi.mock('../controllers/report.controller.js', () => ({ getGstReport: vi.fn() }));
vi.mock('../lib/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const { claimDeadline, gstr9DueDate, gstr9Period, fyMonthsDone, claimRows, urgencyOf, creditLossBySupplier, table4, table9, table17, parseGstr9 } = await import('./gstYearEnd.service.js');

const GSTIN_AP = '37ABJFR4630H1Z1'; // valid shape, Andhra Pradesh

const bill = (o: Record<string, unknown>) =>
  ({
    stockInId: 's1',
    partyId: 'p1',
    partyName: 'Supplier',
    partyGstin: GSTIN_AP,
    partyPhone: null,
    poNumber: null,
    invoiceNumber: 'INV1',
    invoiceDate: '2026-06-10T00:00:00.000Z',
    period: '062026',
    gstr1Due: '',
    taxable: 1000,
    gst: 50,
    total: 1050,
    status: 'FILED',
    flags: [],
    held: false,
    unpaid: 0,
    paidStatus: 'PAID',
    ageDays: 0,
    itcAtRisk: 0,
    ageStatus: null,
    reminders: 0,
    lastReminderAt: null,
    ...o,
  }) as any;

describe('year-end dates', () => {
  it('puts the claim deadline on 30 Nov and GSTR-9 on 31 Dec after the year', () => {
    expect(claimDeadline('2026-27').toISOString()).toBe('2027-11-30T18:29:59.999Z');
    expect(gstr9DueDate('2026-27').toISOString()).toBe('2027-12-31T18:29:59.999Z');
    expect(gstr9Period('2026-27')).toBe('032027');
  });

  it('lists only the finished months of the year, from April 2026', () => {
    expect(fyMonthsDone('2026-27', new Date('2026-12-08T06:00:00Z'))).toEqual(['042026', '052026', '062026', '072026', '082026', '092026', '102026', '112026']);
    expect(fyMonthsDone('2027-28', new Date('2026-12-08T06:00:00Z'))).toEqual([]);
    expect(fyMonthsDone('2026-27', new Date('2027-06-01T06:00:00Z'))).toHaveLength(12);
  });
});

describe('last date to claim', () => {
  it('lists bills not yet in 2B, and 2B invoices not in the books, by days left', () => {
    const now = new Date('2027-11-10T06:00:00Z');
    const rows = claimRows(
      [bill({ status: 'FILED' }), bill({ stockInId: 's2', status: 'MISSING', gst: 900 }), bill({ stockInId: 's3', status: 'NO_GSTIN', partyGstin: null }), bill({ stockInId: 's4', status: 'FILED', flags: ['ITC_NOT_AVAILABLE'] })],
      [{ id: 'd1', supplierName: 'X', gstin: GSTIN_AP, invoiceNumber: 'Z9', invoiceDate: '2027-05-01T00:00:00.000Z', gst: 70 }],
      now,
    );
    expect(rows.map((r) => [r.key, r.status, r.urgency])).toEqual([
      ['s2', 'MISSING', 'URGENT'],
      ['s3', 'NO_GSTIN', 'URGENT'],
      ['s4', 'ITC_NOT_AVAILABLE', 'URGENT'],
      ['2B-d1', 'UNBOOKED', 'OK'],
    ]);
    expect(rows[0].daysLeft).toBe(21);
    expect(urgencyOf(-1)).toBe('LOST');
    expect(urgencyOf(60)).toBe('SOON');
  });
});

describe('credit lost', () => {
  it('counts unfiled credit as at risk before the deadline and lost after it', () => {
    const bills = [
      bill({ status: 'FILED', gst: 100 }),
      bill({ stockInId: 'b', status: 'MISSING', gst: 40 }),
      bill({ stockInId: 'c', status: 'NO_GSTIN', gst: 10 }),
      bill({ stockInId: 'd', status: 'FILED', gst: 5, flags: ['ITC_NOT_AVAILABLE'] }),
      bill({ stockInId: 'e', status: 'FILED', gst: 20, ageStatus: 'OVER_180', itcAtRisk: 20 }),
      bill({ stockInId: 'f', status: 'MISSING', gst: 999, invoiceDate: '2027-05-01T00:00:00.000Z' }), // next FY
    ];
    const before = creditLossBySupplier(bills, '2026-27', new Date('2027-03-01T00:00:00Z'))[0];
    expect(before).toMatchObject({ bills: 5, booked: 175, claimable: 120, lost: 5, atRisk: 50, noGstin: 10, over180: 20 });
    const after = creditLossBySupplier(bills, '2026-27', new Date('2027-12-15T00:00:00Z'))[0];
    expect(after).toMatchObject({ lost: 55, atRisk: 0 });
  });
});

describe('GSTR-9 tables', () => {
  const s = (gstin: string | null, txval: number, igst: number, extra: Record<string, unknown> = {}) => ({ date: '2026-06-01', gstin, taxableValue: txval, igst, cgst: 0, sgst: 0, ...extra });

  it('splits sales into B2B and B2C and nets the notes (table 4)', () => {
    const t = table4([s(GSTIN_AP, 1000, 50), s(null, 200, 10), s('BADGSTIN', 100, 5)], [s(GSTIN_AP, 100, 5)], [s(GSTIN_AP, 40, 2)]);
    const by = Object.fromEntries(t.map((r) => [r.code, r]));
    expect(by['4A']).toMatchObject({ txval: 300, igst: 15 });
    expect(by['4B']).toMatchObject({ txval: 1000, igst: 50 });
    expect(by['4G']).toMatchObject({ txval: 1300, igst: 65 });
    expect(by['4N']).toMatchObject({ txval: 1240, igst: 62 });
  });

  it('adds up the year\'s set-off: tax paid in cash and through each credit (table 9)', () => {
    const H = (igst: number, cgst = 0, sgst = 0) => ({ igst, cgst, sgst });
    const t = table9([{ liability: H(1000), itc: H(0, 300, 300) }, { liability: H(500), itc: H(100) }], H(50));
    const igst = t.rows.find((r) => r.head === 'igst')!;
    expect(igst.payable).toBe(1500);
    expect(igst.itc).toEqual({ igst: 150, cgst: 300, sgst: 300 });
    expect(igst.cash).toBe(750);
    expect(t.closing).toEqual(H(0));
  });

  it('groups sales by HSN and rate (table 17)', () => {
    const t = table17(
      [s(null, 100, 5, { product: 'PAPPU', weightKg: 10, gstRate: 5 }), s(null, 300, 15, { product: 'PAPPU', weightKg: 30, gstRate: 5 }), s(null, 50, 0, { product: 'HUSK', weightKg: 5, gstRate: 0 })],
      (p) => (p === 'PAPPU' ? { hsn: '12079990', description: 'Tamarind kernel' } : { hsn: null, description: null }),
    );
    expect(t[0]).toMatchObject({ hsn: '12079990', qty: 40, txval: 400, igst: 20, uqc: 'KGS' });
    expect(t[1]).toMatchObject({ hsn: '', product: 'HUSK' });
  });

  it('reads the portal\'s auto-calculated GSTR-9 layout', () => {
    const p = parseGstr9({
      table4: { b2b: { txval: 1000, iamt: 50, camt: 0, samt: 0 }, cr_nt: { txval: 10, iamt: 1 } },
      table6: { itc_3b: { iamt: 30, camt: 2, samt: 2 } },
      table9: { iamt: { txpyble: 50, txpaid_cash: 20, tax_paid_itc_iamt: 30, tax_paid_itc_camt: 0, tax_paid_itc_samt: 0 } },
    });
    expect(p?.t4['4B']).toEqual({ txval: 1000, igst: 50, cgst: 0, sgst: 0 });
    expect(p?.t6['6A']).toEqual({ txval: null, igst: 30, cgst: 2, sgst: 2 });
    expect(p?.t9.igst).toEqual({ payable: 50, cash: 20, itc: { igst: 30, cgst: 0, sgst: 0 } });
    expect(parseGstr9({ foo: 1 })).toBeNull();
  });
});

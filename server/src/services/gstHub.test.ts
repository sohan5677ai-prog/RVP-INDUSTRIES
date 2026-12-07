import { describe, it, expect, vi } from 'vitest';

vi.mock('../lib/prisma.js', () => ({ prisma: {} }));
vi.mock('../controllers/settings.controller.js', () => ({ getCompanyProfileRow: vi.fn() }));
vi.mock('../lib/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const { gstr1DueDate, parseGstr2aB2b, periodKey, periodOf, previousPeriod, validPeriod, chaserText } = await import('./gstHub.service.js');
const { Gstr2bReconciliationService } = await import('./gstr2bReconciliation.service.js');

describe('GST Hub period helpers', () => {
  it('derives the IST return period of a bill', () => {
    // 30 Nov 2026 22:00 IST is still November even though UTC is 16:30 the same day
    expect(periodOf(new Date('2026-11-30T16:30:00.000Z'))).toBe('112026');
    // 1 Dec 2026 00:30 IST is December although UTC is still 30 Nov
    expect(periodOf(new Date('2026-11-30T19:00:00.000Z'))).toBe('122026');
  });

  it('puts the supplier GSTR-1 deadline on the 11th of the next month, end of day IST', () => {
    const due = gstr1DueDate(new Date('2026-11-12T06:00:00.000Z'));
    expect(due.toISOString()).toBe('2026-12-11T18:29:59.999Z');
    // December bills roll into January of the next year
    expect(gstr1DueDate(new Date('2026-12-20T06:00:00.000Z')).toISOString()).toBe('2027-01-11T18:29:59.999Z');
  });

  it('orders periods across years and finds the previous month', () => {
    expect(periodKey('012027')).toBeGreaterThan(periodKey('122026'));
    expect(previousPeriod(new Date('2027-01-05T06:00:00.000Z'))).toBe('122026');
    expect(previousPeriod(new Date('2026-12-07T06:00:00.000Z'))).toBe('112026');
  });

  it('rejects a malformed period', () => {
    expect(validPeriod('11/2026')).toBe('112026');
    expect(() => validPeriod('132026')).toThrow(/MMYYYY/);
    expect(() => validPeriod('2026')).toThrow(/MMYYYY/);
  });
});

describe('GSTR-2A B2B parser', () => {
  it('reads itm_det amounts and the supplier filing flag', () => {
    const entries = parseGstr2aB2b({
      b2b: [
        {
          ctin: '29aabcv1234f1z5',
          cfs: 'N',
          inv: [{ inum: '140', idt: '12-11-2026', val: 1029294, itms: [{ num: 1, itm_det: { rt: 5, txval: 980280, iamt: 49014, camt: 0, samt: 0, csamt: 0 } }] }],
        },
        { ctin: '37AAAAA0000A1Z5', cfs: 'Y', fldtr1: '10-12-2026', inv: [{ inum: '7', idt: '01-11-2026', itms: [{ itm_det: { txval: 100, camt: 2.5, samt: 2.5 } }] }] },
      ],
    });
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ supplierGstin: '29AABCV1234F1Z5', invoiceNumber: '140', taxableValue: 980280, igst: 49014, supplierFiled: false });
    expect(entries[1]).toMatchObject({ cgst: 2.5, sgst: 2.5, totalAmount: 105, supplierFiled: true });
    expect(entries[1].filingDate?.toISOString()).toBe('2026-12-10T00:00:00.000Z');
  });
});

describe('GSTR-2B parser, portal GET2B shape', () => {
  it('reads dt as the invoice date, supfildt as the filing date and invoice-level amounts', () => {
    const { period, entries } = Gstr2bReconciliationService.parseGstr2bJson({
      data: {
        rtnprd: '112026',
        docdata: {
          b2b: [
            {
              ctin: '29AABCV1234F1Z5',
              trdnm: 'Vrushabh Traders',
              supfildt: '11-12-2026',
              inv: [{ inum: '140', dt: '12-11-2026', val: 1029294, txval: 980280, igst: 49014, cgst: 0, sgst: 0, cess: 0, itcavl: 'Y' }],
            },
          ],
          cdnr: [{ ctin: '29AABCV1234F1Z5', nt: [{ ntnum: 'CN1', typ: 'C', dt: '20-11-2026', txval: 1000, igst: 50 }] }],
        },
      },
    });
    expect(period).toBe('112026');
    expect(entries[0]).toMatchObject({ invoiceNumber: '140', taxableValue: 980280, igst: 49014, docType: 'INV' });
    expect(entries[0].invoiceDate.toISOString()).toBe('2026-11-12T00:00:00.000Z');
    expect(entries[0].filingDate?.toISOString()).toBe('2026-12-11T00:00:00.000Z');
    expect(entries[1]).toMatchObject({ docType: 'CRN', invoiceNumber: 'CN1', taxableValue: 1000, igst: 50 });
  });
});

describe('Supplier chaser message', () => {
  it('lists each missing bill with its GST and RVP GSTIN', () => {
    const text = chaserText(
      {
        partyId: 'p1',
        partyName: 'Vrushabh Traders',
        phone: '9999999999',
        gstin: '29AABCV1234F1Z5',
        gst: 49014,
        lastReminderAt: null,
        reminders: 0,
        bills: [{ invoiceNumber: '140', invoiceDate: '2026-11-12T06:00:00.000Z', gst: 49014 } as any],
      },
      '37ABJFR4630H1Z1',
    );
    expect(text).toContain('Dear Vrushabh Traders');
    expect(text).toContain('140 dt 12-11-2026 (GST ₹49,014)');
    expect(text).toContain('37ABJFR4630H1Z1');
  });
});

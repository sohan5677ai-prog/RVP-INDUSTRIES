import { describe, it, expect, vi } from 'vitest';

vi.mock('../lib/prisma.js', () => ({ prisma: {} }));
vi.mock('../controllers/settings.controller.js', () => ({ getCompanyProfileRow: vi.fn() }));
vi.mock('../controllers/report.controller.js', () => ({ getGstReport: vi.fn() }));
vi.mock('../lib/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const { fyPeriods, validFy, gstr1DueFor, lateFee, lateInterest, portalDate, cellFor, noticeGap, noticeRisks, parseLedger } = await import('./gstCompliance.service.js');

describe('filing calendar', () => {
  it('lists the 12 return periods of a FY and puts GSTR-1 on the 11th', () => {
    expect(fyPeriods('2026-27')).toEqual(['042026', '052026', '062026', '072026', '082026', '092026', '102026', '112026', '122026', '012027', '022027', '032027']);
    expect(gstr1DueFor('122026').toISOString()).toBe('2027-01-11T18:29:59.999Z'); // 11 Jan 23:59 IST
    expect(validFy('2026-27')).toBe('2026-27');
    expect(() => validFy('2026-28')).toThrow();
  });

  it('caps the late fee by turnover and charges less for a nil return', () => {
    expect(lateFee(10, { nil: false, turnover: 20e7 })).toBe(500);
    expect(lateFee(400, { nil: false, turnover: 20e7 })).toBe(10000);
    expect(lateFee(400, { nil: false, turnover: 1e7 })).toBe(2000);
    expect(lateFee(400, { nil: false, turnover: 4e7 })).toBe(5000);
    expect(lateFee(10, { nil: true, turnover: 20e7 })).toBe(200);
    expect(lateFee(0, { nil: false, turnover: 20e7 })).toBe(0);
    expect(lateInterest(1_00_000, 365)).toBe(18000);
  });

  it('marks a return filed, filed late, not due or unconfirmed', () => {
    const fee = { nil: false, turnover: 20e7 };
    const now = new Date('2026-12-30T06:00:00Z');
    const onTime = cellFor('GSTR3B', '112026', { filedOn: new Date('2026-12-18T06:00:00Z'), arn: 'AA1', source: 'MANUAL' }, now, fee);
    expect(onTime).toMatchObject({ state: 'FILED', daysLate: 0, lateFee: 0, arn: 'AA1' });
    const late = cellFor('GSTR3B', '112026', { filedOn: new Date('2026-12-25T06:00:00Z'), arn: null, source: 'PORTAL' }, now, fee);
    expect(late).toMatchObject({ state: 'FILED_LATE', daysLate: 5, lateFee: 250 });
    expect(cellFor('GSTR3B', '122026', undefined, now, fee).state).toBe('NOT_DUE');
    expect(cellFor('GSTR1', '112026', undefined, now, fee)).toMatchObject({ state: 'UNCONFIRMED', daysLate: 19, lateFee: 950 });
  });

  it('reads the portal date style', () => {
    expect(portalDate('18-12-2026')?.toISOString()).toBe('2026-12-17T18:30:00.000Z');
    expect(portalDate('01/04/2026')?.toISOString()).toBe('2026-03-31T18:30:00.000Z');
    expect(portalDate('2026-12-18')).toBeNull();
  });
});

describe('notice alarms', () => {
  it('fires the rule 88C/88D notice only above ₹25 lakh AND 20%', () => {
    expect(noticeGap(1_00_00_000, 70_00_000)).toMatchObject({ gap: 30_00_000, triggers: true });
    expect(noticeGap(5_00_00_000, 4_70_00_000).triggers).toBe(false); // ₹30 lakh but only 6%
    expect(noticeGap(10_00_000, 5_00_000).triggers).toBe(false); // 50% but only ₹5 lakh
    expect(noticeGap(1000, 950)).toMatchObject({ triggers: false, worthNoting: false });
  });

  it('reminds before a notice reply date, once per step, and skips closed notices', () => {
    const now = new Date('2026-12-08T04:00:00Z'); // 8 Dec IST
    const n = (id: string, replyBy: string | null, status = 'OPEN') => ({ id, formType: 'ASMT-10', refNo: null, replyBy: replyBy ? new Date(replyBy) : null, status, description: 'x' });
    const risks = noticeRisks(
      [n('a', '2026-12-10T00:00:00+05:30'), n('b', '2026-12-14T00:00:00+05:30'), n('c', '2027-01-30T00:00:00+05:30'), n('d', '2026-12-01T00:00:00+05:30'), n('e', null), n('f', '2026-12-09T00:00:00+05:30', 'CLOSED')],
      now,
    );
    expect(risks.map((r) => [r.key, r.severity])).toEqual([
      ['NOTICE:a:d3', 'HIGH'],
      ['NOTICE:b:d7', 'MEDIUM'],
      ['NOTICE:d:over', 'HIGH'],
      ['NOTICE:e:nodate', 'LOW'],
    ]);
  });
});

describe('portal ledgers', () => {
  it('reads the cash ledger the TaxPro sandbox sends (tax head only)', () => {
    const bal = (n: number) => ({ intr: 1, oth: 1, tx: n, fee: 1, pen: 1, tot: n + 4 });
    const p = parseLedger({
      fr_dt: '01/04/2026',
      op_bal: { igstbal: bal(10), cgstbal: bal(2), sgstbal: bal(3), desc: 'Opening Balance' },
      cl_bal: { igstbal: bal(5), cgstbal: bal(0), sgstbal: bal(0), desc: 'Closing Balance' },
      tr: [
        { dt: '18-12-2026', desc: 'Deposit', ref_no: 'CPIN1', tr_typ: 'Cr', igst: { tx: 1000, intr: 0 }, cgst: { tx: 100 }, sgst: { tx: 100 } },
        { dt: '20-12-2026', desc: 'Set off', ret_period: '112026', tr_typ: 'Dr', igst: { tx: 1000 }, cgst: { tx: 100 }, sgst: { tx: 100 } },
      ],
    });
    expect(p?.opening).toEqual({ igst: 10, cgst: 2, sgst: 3 });
    expect(p?.closing).toEqual({ igst: 5, cgst: 0, sgst: 0 });
    expect(p?.txns[1]).toMatchObject({ period: '112026', type: 'Dr', amount: { igst: 1000, cgst: 100, sgst: 100 } });
    expect(p?.txns[0].period).toBeNull();
  });

  it('reads the GSTN credit-ledger layout', () => {
    const p = parseLedger({
      itcLdgDtls: {
        op_bal: { igstTaxBal: 50, cgstTaxBal: 0, sgstTaxBal: 0 },
        tr: [{ dt: '20-12-2026', desc: 'Credit from GSTR-3B', ret_period: '112026', tr_typ: 'Cr', igstTaxAmt: 2000, cgstTaxAmt: 300, sgstTaxAmt: 300 }],
        cl_bal: { igstTaxBal: 2050, cgstTaxBal: 300, sgstTaxBal: 300 },
      },
    });
    expect(p?.txns[0].amount).toEqual({ igst: 2000, cgst: 300, sgst: 300 });
    expect(p?.closing).toEqual({ igst: 2050, cgst: 300, sgst: 300 });
    expect(parseLedger({ foo: 1 })).toBeNull();
    expect(parseLedger(null)).toBeNull();
  });
});

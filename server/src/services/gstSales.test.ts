import { describe, it, expect, vi, beforeEach } from 'vitest';

const db: Record<string, any> = {};
vi.mock('../lib/prisma.js', () => ({
  prisma: new Proxy({}, { get: (_t, k: string) => db[k] }),
}));
vi.mock('../controllers/settings.controller.js', () => ({ getCompanyProfileRow: vi.fn() }));
vi.mock('../lib/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('./gstPortal.service.js', async (orig) => ({
  ...(await orig<any>()),
  getGstHubConfig: vi.fn(async () => ({ buyerRecheckDays: 30, buyerGuardEnabled: true })),
}));

const { checkGstin } = await import('../lib/gstin.js');
const { parseGstr1, computeSalesCheck, salesSummary, buyerGuard } = await import('./gstSales.service.js');
const APR = new Date('2026-03-31T18:30:00.000Z');

const BUYER = '37ABJFR4630H1Z1'; // a real, checksum-valid GSTIN (RVP's own)

describe('GSTIN check digit', () => {
  it('accepts valid GSTINs and catches a one-character typo', () => {
    expect(checkGstin(BUYER)).toMatchObject({ shapeOk: true, checksumOk: true, problem: null });
    expect(checkGstin('33AANCS2882A1ZG').checksumOk).toBe(true);
    const typo = checkGstin('37ABJFR4630H1Z2');
    expect(typo.shapeOk).toBe(true);
    expect(typo.checksumOk).toBe(false);
    expect(checkGstin('').problem).toBe('No GSTIN saved');
    expect(checkGstin('37ABJFR4630').shapeOk).toBe(false);
  });
});

describe('GSTR-1 parser', () => {
  it('reads B2B invoices and credit notes in the GSTN shape', () => {
    const b2b = parseGstr1(
      'B2B',
      {
        data: {
          b2b: [
            {
              ctin: BUYER.toLowerCase(),
              inv: [
                {
                  inum: 'RVP/90/26-27',
                  idt: '05-11-2026',
                  val: 105000,
                  srctyp: 'e-Invoice',
                  irn: 'abc',
                  itms: [{ num: 1, itm_det: { rt: 5, txval: 100000, iamt: 5000 } }],
                },
              ],
            },
          ],
        },
      },
      '112026',
    );
    expect(b2b).toEqual([
      expect.objectContaining({ kind: 'INV', ctin: BUYER, number: 'RVP/90/26-27', taxable: 100000, tax: 5000, source: 'e-Invoice', period: '112026' }),
    ]);
    const notes = parseGstr1(
      'CDNR',
      { cdnr: [{ ctin: BUYER, nt: [{ ntty: 'C', nt_num: 'RVP/CN/3/26-27', nt_dt: '20-11-2026', val: 2100, itms: [{ itm_det: { txval: 2000, iamt: 100 } }] }] }] },
      '112026',
    );
    expect(notes[0]).toMatchObject({ kind: 'CN', number: 'RVP/CN/3/26-27', taxable: 2000, tax: 100 });
  });
});

function dispatch(o: Partial<any> & { seq: number }) {
  return {
    id: `d${o.seq}`,
    invoiceNumber: `${o.series ?? 'RVP'}/${String(o.seq).padStart(2, '0')}/26-27`,
    invoiceSeq: o.seq,
    invoiceFy: '2026-27',
    invoiceSeries: o.series ?? 'RVP',
    invoiceDate: new Date(o.date ?? '2026-11-10T06:00:00.000Z'),
    weightKg: 10000,
    gstAmount: o.gst ?? 5000,
    irn: o.irn === undefined ? 'irn' : o.irn,
    irnStatus: o.irnStatus === undefined ? 'GENERATED' : o.irnStatus,
    saleOrder: { ratePerKg: 10, product: 'PAPPU', gstExempt: o.exempt ?? false, buyerId: o.buyerId ?? 'b1', buyer: { name: 'Buyer One', gstin: o.gstin ?? BUYER } },
  };
}

describe('sales check against the portal', () => {
  beforeEach(() => {
    db.creditNote = { findMany: vi.fn(async () => []) };
    db.debitNote = { findMany: vi.fn(async () => []) };
    db.voidInvoiceNumber = { findMany: vi.fn(async () => [{ invoiceSeries: 'RVP', invoiceFy: '2026-27', invoiceSeq: 4, invoiceNumber: 'RVP/04/26-27' }]) };
    db.gstSupplierHealth = { findMany: vi.fn(async () => []), findUnique: vi.fn(async () => null) };
    db.saleDispatch = {
      aggregate: vi.fn(async () => ({ _min: { irnAckDate: new Date('2026-08-01T00:00:00.000Z') } })),
      groupBy: vi.fn(async () => []),
      findMany: vi.fn(async () => [
        dispatch({ seq: 1 }), // on the portal, same
        dispatch({ seq: 2, gst: 5200 }), // GST differs from the portal
        dispatch({ seq: 3, irn: null, irnStatus: null }), // no e-invoice, not on portal
        dispatch({ seq: 5, gstin: '37ABJFR4630H1Z2' }), // GSTIN typo
        dispatch({ seq: 6, gst: 0, exempt: true, irn: null, irnStatus: null }), // husk: NIL table
        dispatch({ seq: 7, date: '2026-12-02T06:00:00.000Z', irn: null, irnStatus: null }), // December, not pulled
      ]),
    };
    const portalInv = (seq: number, tax = 5000) => ({ kind: 'INV', ctin: BUYER, number: `RVP/${seq}/26-27`, date: '2026-11-10T00:00:00.000Z', period: '112026', value: 100000 + tax, taxable: 100000, tax, irn: 'x', source: 'e-Invoice' });
    db.gstReturnPull = {
      findMany: vi.fn(async () => [
        { period: '112026', section: 'B2B', createdAt: new Date('2026-12-10T05:00:00.000Z'), payload: [portalInv(1), portalInv(2), portalInv(4), portalInv(5)] },
        { period: '112026', section: 'CDNR', createdAt: new Date('2026-12-10T05:00:00.000Z'), payload: [] },
      ]),
    };
  });

  it('classifies every invoice and finds what is only on the portal', async () => {
    const r = await computeSalesCheck(new Date('2026-12-07T06:00:00.000Z'), { from: APR });
    const by = (seq: number) => r.docs.find((d) => d.id === `d${seq}`)!;
    expect(by(1)).toMatchObject({ section: 'B2B', status: 'ON_PORTAL', flags: [] });
    expect(by(2).flags).toEqual(['GST_RATE', 'TAX_DIFFERS']); // 5.2% is no GST slab
    expect(by(3)).toMatchObject({ status: 'NOT_ON_PORTAL', flags: ['NO_IRN'] });
    expect(by(5).flags).toContain('GSTIN_TYPO');
    expect(by(5).flags).toContain('GSTIN_DIFFERS');
    expect(by(6)).toMatchObject({ section: 'NIL', status: 'OTHER_TABLE' });
    expect(by(7)).toMatchObject({ period: '122026', status: 'MANUAL_ENTRY', flags: ['NO_IRN'] });
    // RVP/4 was voided in the ERP but still sits in GSTR-1
    expect(r.extraOnPortal).toHaveLength(1);
    expect(r.extraOnPortal[0].reason).toMatch(/voided/i);
    // 1..7 issued, 4 voided, nothing missing
    expect(r.numbering[0]).toMatchObject({ series: 'RVP', to: 7, voided: [4], gaps: [] });

    const sum = salesSummary(r, '112026');
    expect(sum).toMatchObject({ notOnPortal: 1, extra: 1, badGstin: 1, noIrn: 1 });
    expect(sum.issues).toBe(4); // RVP/2, /3, /5 and the voided /4 on the portal
  });

  it('matches a zero-GST e-invoice (husk) that the portal auto-filled into B2B', async () => {
    db.saleDispatch.findMany = vi.fn(async () => [dispatch({ seq: 6, gst: 0, exempt: true }), dispatch({ seq: 8, gst: 0, exempt: true })]);
    db.gstReturnPull.findMany = vi.fn(async () => [
      {
        period: '112026',
        section: 'B2B',
        createdAt: new Date('2026-12-10T05:00:00.000Z'),
        payload: [{ kind: 'INV', ctin: BUYER, number: 'RVP/06/26-27', date: '2026-11-10T00:00:00.000Z', period: '112026', value: 100000, taxable: 100000, tax: 0, irn: 'x', source: 'e-Invoice' }],
      },
    ]);
    const r = await computeSalesCheck(new Date('2026-12-07T06:00:00.000Z'), { from: APR });
    expect(r.extraOnPortal).toEqual([]);
    expect(r.docs.find((d) => d.id === 'd6')).toMatchObject({ section: 'NIL', status: 'ON_PORTAL', flags: [] });
    // Not listed there: reported as a total, so never "missing on the portal".
    expect(r.docs.find((d) => d.id === 'd8')).toMatchObject({ section: 'NIL', status: 'OTHER_TABLE' });
  });

  it('watches from the start month: older invoices, pulls and numbers drop out', async () => {
    db.saleDispatch.findMany = vi.fn(async (q: any) => [dispatch({ seq: 7, date: '2026-12-02T06:00:00.000Z' }), dispatch({ seq: 9, date: '2026-12-03T06:00:00.000Z' })].filter((d) => d.invoiceDate >= q.where.invoiceDate.gte));
    db.saleDispatch.groupBy = vi.fn(async () => [{ invoiceSeries: 'RVP', invoiceFy: '2026-27', _max: { invoiceSeq: 6 } }]);
    const r = await computeSalesCheck(new Date('2026-12-07T06:00:00.000Z'), { from: new Date('2026-11-30T18:30:00.000Z') });
    expect(r.extraOnPortal).toEqual([]); // the pull before the start month is ignored
    expect(r.numbering[0]).toMatchObject({ from: 7, to: 9, voided: [], gaps: [8] }); // void #4 is before the start
  });

  it('reports numbering gaps', async () => {
    db.voidInvoiceNumber.findMany = vi.fn(async () => []);
    const r = await computeSalesCheck(new Date('2026-12-07T06:00:00.000Z'), { from: APR });
    expect(r.numbering[0].gaps).toEqual([4]);
  });
});

describe('buyer GSTIN guard', () => {
  beforeEach(() => {
    db.party = { findUnique: vi.fn(async () => ({ id: 'b1', name: 'Buyer One', gstin: BUYER })) };
  });
  const now = new Date('2026-12-07T06:00:00.000Z');

  it('asks for a portal check when the GSTIN was never checked', async () => {
    db.gstSupplierHealth = { findUnique: vi.fn(async () => null) };
    expect((await buyerGuard('b1', now)).verdict).toBe('UNKNOWN');
  });

  it('blocks a cancelled GSTIN and a mistyped one', async () => {
    db.gstSupplierHealth = {
      findUnique: vi.fn(async () => ({ gstin: BUYER, registration: 'Cancelled', cancelledOn: '01/10/2026', checkedAt: new Date('2026-12-01T00:00:00.000Z'), periodsChecked: 0 })),
    };
    expect((await buyerGuard('b1', now)).verdict).toBe('BLOCK');
    db.party.findUnique = vi.fn(async () => ({ id: 'b1', name: 'Buyer One', gstin: '37ABJFR4630H1Z2' }));
    expect((await buyerGuard('b1', now)).verdict).toBe('BLOCK');
  });

  it('passes an active, recently checked buyer and warns on missed 3B returns', async () => {
    const h = { gstin: BUYER, registration: 'Active', checkedAt: new Date('2026-12-01T00:00:00.000Z'), periodsChecked: 7, gstr3bFiled12: 7, gstr1Filed12: 7 };
    db.gstSupplierHealth = { findUnique: vi.fn(async () => h) };
    expect((await buyerGuard('b1', now)).verdict).toBe('OK');
    db.gstSupplierHealth.findUnique = vi.fn(async () => ({ ...h, gstr3bFiled12: 4 }));
    expect((await buyerGuard('b1', now)).verdict).toBe('WARN');
  });

  it('suggests URS when the buyer has no GSTIN', async () => {
    db.party.findUnique = vi.fn(async () => ({ id: 'b1', name: 'Walk-in', gstin: null }));
    db.gstSupplierHealth = { findUnique: vi.fn(async () => null) };
    const g = await buyerGuard('b1', now);
    expect(g.verdict).toBe('WARN');
    expect(g.notes[0]).toMatch(/URS/);
  });
});

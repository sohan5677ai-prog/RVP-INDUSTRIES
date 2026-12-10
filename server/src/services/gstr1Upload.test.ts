import { describe, it, expect, vi } from 'vitest';

vi.mock('../lib/prisma.js', () => ({ prisma: {} }));
vi.mock('../controllers/settings.controller.js', () => ({ getCompanyProfileRow: vi.fn() }));
vi.mock('./gstPortal.service.js', () => ({ GstPortal: {}, GstPortalError: class extends Error {} }));
vi.mock('./gstSales.service.js', () => ({ computeSalesCheck: vi.fn() }));

const { buildFromDocs, gstDate, snapRate, summarizeErrorReport } = await import('./gstr1Upload.service.js');

const HOME = '37';
const AP_BUYER = '37AAACR5055K1Z7';
const TN_BUYER = '33AAACT2727Q1ZS';

let n = 0;
function doc(over: Record<string, unknown>) {
  n++;
  return {
    id: `d${n}`,
    kind: 'INV',
    number: `RVP/${String(n).padStart(2, '0')}/26-27`,
    date: '2026-11-15T06:00:00.000Z',
    period: '112026',
    gstr1Due: '',
    series: 'RVP',
    partyId: 'p',
    partyName: 'Buyer',
    gstin: AP_BUYER,
    product: 'SEED',
    taxable: 1000,
    gst: 50,
    total: 1050,
    irnStatus: null,
    irnLive: false,
    exempt: false,
    qtyKg: 100,
    section: 'B2B',
    status: 'MANUAL_ENTRY',
    flags: [],
    portal: null,
    ...over,
  } as any;
}
const ctx = { homeState: HOME, hsnOf: (p: string | null) => (p ? { hsn: '12099990', desc: 'Tamarind seed' } : { hsn: null, desc: '' }) };

describe('buildFromDocs', () => {
  it('leaves e-invoiced B2B to the portal but still counts it in HSN', () => {
    const b = buildFromDocs('112026', '37ABJFR4630H1Z1', [doc({ irnLive: true, irnStatus: 'GENERATED' }), doc({})], ctx);
    expect(b.counts.eInvoiced).toBe(1);
    expect(b.counts.b2b).toBe(1);
    expect((b.payload.b2b as any[])[0].inv).toHaveLength(1);
    expect(b.hsnB2b[0]).toMatchObject({ hsn_sc: '12099990', qty: 200, txval: 2000, camt: 50, samt: 50, rt: 5 });
    expect(b.blockers).toEqual([]);
  });

  it('splits tax by place of supply: same state CGST+SGST, other state IGST', () => {
    const b = buildFromDocs('112026', 'X', [doc({}), doc({ gstin: TN_BUYER })], ctx);
    const [ap, tn] = (b.payload.b2b as any[]).map((x) => x.inv[0]);
    expect(ap.itms[0].itm_det).toMatchObject({ camt: 25, samt: 25 });
    expect(ap.pos).toBe('37');
    expect(tn.itms[0].itm_det).toMatchObject({ iamt: 50 });
    expect(tn.pos).toBe('33');
  });

  it('puts unregistered sales in B2CS and in HSN B2C, net of B2C credit notes', () => {
    const b = buildFromDocs(
      '112026',
      'X',
      [doc({ gstin: null, section: 'B2C', series: 'URS' }), doc({ kind: 'CN', gstin: null, section: 'B2C', taxable: 200, gst: 10, qtyKg: 20 })],
      ctx,
    );
    expect(b.payload.b2cs).toEqual([{ sply_ty: 'INTRA', pos: '37', typ: 'OE', rt: 5, txval: 800, iamt: 0, camt: 20, samt: 20, csamt: 0 }]);
    expect(b.hsnB2c[0]).toMatchObject({ qty: 80, txval: 800 });
    expect(b.hsnB2b).toEqual([]);
  });

  it('keeps cancelled e-invoices out of the return but counts them in table 13', () => {
    const b = buildFromDocs('112026', 'X', [doc({ number: 'RVP/01/26-27' }), doc({ number: 'RVP/02/26-27', irnStatus: 'CANCELLED' })], ctx);
    expect(b.counts.b2b).toBe(1);
    expect(b.docTable[0]).toMatchObject({ doc_num: 1 });
    expect(b.docTable[0].docs[0]).toMatchObject({ from: 'RVP/01/26-27', to: 'RVP/02/26-27', totnum: 2, canc: 1, net_issue: 1 });
  });

  it('counts withdrawn numbers inside the range as cancelled in table 13', () => {
    const b = buildFromDocs('112026', 'X', [doc({ number: 'RVP/10/26-27' }), doc({ number: 'RVP/14/26-27' })], { ...ctx, voided: { 'RVP|26-27': [9, 11, 12, 15] } });
    expect(b.docTable[0].docs[0]).toMatchObject({ from: 'RVP/10/26-27', to: 'RVP/14/26-27', totnum: 4, canc: 2, net_issue: 2 });
  });

  it('blocks the upload when a document has no HSN code', () => {
    const b = buildFromDocs('112026', 'X', [doc({ kind: 'CN', product: null, section: 'CDNR' })], ctx);
    expect(b.blockers.join(' ')).toMatch(/no HSN code/);
  });

  it('blocks an empty month and ignores other months', () => {
    const b = buildFromDocs('112026', 'X', [doc({ period: '102026' })], ctx);
    expect(b.blockers.join(' ')).toMatch(/No sale invoices/);
    expect(b.payload).toEqual({ gstin: 'X', fp: '112026' });
  });

  it('reports exempt sales in table 8', () => {
    const b = buildFromDocs('112026', 'X', [doc({ section: 'NIL', gst: 0, exempt: true })], ctx);
    expect(b.payload.nil).toEqual({ inv: [{ sply_ty: 'INTRAB2B', expt_amt: 1000, nil_amt: 0, ngsup_amt: 0 }] });
    expect(b.hsnB2b[0].rt).toBe(0);
  });
});

describe('helpers', () => {
  it('formats dates in IST as dd-mm-yyyy', () => {
    expect(gstDate('2026-11-30T20:00:00.000Z')).toBe('01-12-2026');
  });
  it('snaps odd rates to the nearest GST slab', () => {
    expect(snapRate(1000, 49.99)).toBe(5);
    expect(snapRate(0, 0)).toBe(0);
  });
  it('turns a portal error report into readable rows', () => {
    const text = summarizeErrorReport({ b2b: [{ ctin: 'X', inv: [{ inum: 'RVP/9', error_msg: 'Invoice already exists' }] }] });
    expect(text).toContain('RVP/9: Invoice already exists');
  });
});

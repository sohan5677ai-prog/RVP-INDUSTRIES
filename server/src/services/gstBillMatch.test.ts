import { describe, it, expect, vi } from 'vitest';

vi.mock('../lib/prisma.js', () => ({ prisma: {} }));
vi.mock('../lib/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const { matchBills, monthsChecked } = await import('./gstBillMatch.js');
const { Gstr2bReconciliationService: Recon } = await import('./gstr2bReconciliation.service.js');

const G = '33AJXPA1129Q2ZU';
const bill = (id: string, invoiceNumber: string, date: string, taxable: number, o: any = {}) => ({ id, gstin: G, validGstin: true, invoiceNumber, date: new Date(date), taxable, gst: taxable * 0.05, ...o });
const doc = (invoiceNumber: string, date: string, taxable: number, o: any = {}) => ({ id: `${o.source ?? '2B'}:${invoiceNumber}`, source: '2B' as const, period: '052026', gstin: G, invoiceNumber, invoiceDate: new Date(date), taxable, gst: taxable * 0.05, ...o });
const run = (b: any[], d: any[]) => {
  const { matches } = matchBills(b, d);
  return Object.fromEntries(b.map((x) => [x.id, matches.has(x.id) ? [matches.get(x.id)!.docs.map((y: any) => y.invoiceNumber).join('+'), ...matches.get(x.id)!.flags] : null]));
};

describe('supplier invoice numbers', () => {
  it('drops only a real financial year', () => {
    expect(Recon.bareInvoiceNumber('425/2026/2027')).toBe('425');
    expect(Recon.bareInvoiceNumber('68/2026-27')).toBe('68');
    expect(Recon.bareInvoiceNumber('25/26-27')).toBe('25');
    expect(Recon.bareInvoiceNumber('2026-27/B2B/0001')).toBe('B2B1');
    expect(Recon.bareInvoiceNumber('25 & 26')).toBe('2526');
    expect(Recon.bareInvoiceNumber('12/14/19')).toBe('121419');
  });
});

describe('matching bills to GSTR-2B', () => {
  it('matches a number printed with the financial year, or with a letter in front', () => {
    expect(run([bill('a', '58', '2026-05-12', 903840), bill('b', '87', '2026-05-21', 519750)], [doc('58/2026/2027', '2026-05-09', 903840), doc('T87', '2026-05-19', 520020)])).toEqual({
      a: ['58/2026/2027'],
      b: ['T87', 'INVOICE_NO_DIFFERS'],
    });
  });

  it('adds up two invoices sent with one lorry', () => {
    expect(run([bill('a', '144 and 146', '2026-05-29', 735700)], [doc('144', '2026-05-28', 247100), doc('146', '2026-05-29', 488600)])).toEqual({ a: ['144+146', 'SPLIT_INVOICE'] });
  });

  it('gives a repeated number to the bill with the right amount and finds the other by amount', () => {
    expect(run([bill('wrong', 'T53', '2026-05-12', 505620), bill('right', 'T53', '2026-05-14', 511715)], [doc('T53', '2026-05-12', 511715), doc('T44', '2026-05-11', 505620)])).toEqual({
      wrong: ['T44', 'INVOICE_NO_DIFFERS'],
      right: ['T53'],
    });
  });

  it('does not guess', () => {
    // two invoices of the same amount, and another far away in time
    expect(run([bill('a', '9', '2026-05-12', 500000)], [doc('31', '2026-05-10', 500000), doc('32', '2026-05-11', 500000)])).toEqual({ a: null });
    expect(run([bill('a', '9', '2026-05-12', 500000)], [doc('31', '2026-03-10', 500000)])).toEqual({ a: null });
    // same digits but a different deal
    expect(run([bill('a', '1', '2026-05-12', 500000)], [doc('A-01', '2026-05-10', 300000)])).toEqual({ a: null });
  });

  it('prefers the 2B copy and does not leave the 2A copy free for another bill', () => {
    const docs = [doc('7', '2026-05-10', 400000, { source: '2A' }), doc('7', '2026-05-10', 400000)];
    const { matches } = matchBills([bill('a', '7', '2026-05-12', 400000), bill('b', '8', '2026-05-12', 400000)], docs);
    expect(matches.get('a')!.docs[0].source).toBe('2B');
    expect(matches.has('b')).toBe(false);
  });
});

describe('what counts as checked', () => {
  it('needs the bill month and every month after it', () => {
    expect(monthsChecked('042026', new Set(['112026']))).toBe(false); // only November pulled
    expect(monthsChecked('102026', new Set(['102026', '112026']))).toBe(true);
    expect(monthsChecked('092026', new Set(['092026', '112026']))).toBe(false); // may sit in October
    expect(monthsChecked('122026', new Set(['112026']))).toBe(false);
    expect(monthsChecked('122026', new Set(['122026', '012027']))).toBe(true);
  });
});

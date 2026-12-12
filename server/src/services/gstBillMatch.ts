import { Gstr2bReconciliationService as Recon } from './gstr2bReconciliation.service.js';

/**
 * Pairs RVP's purchase bills with the invoices suppliers reported (GSTR-2B/2A).
 * The two rarely carry the same text: suppliers print "425/2026/2027" or "T87"
 * where the ERP has "425" or "87", and one lorry is often billed as two
 * invoices but booked as a single stock-in. Passes run strictest first over ALL
 * bills, so a loose match can never take an invoice another bill matches exactly.
 */

export interface MatchBill {
  id: string;
  gstin: string;
  validGstin: boolean;
  invoiceNumber: string;
  date: Date; // arrival
  taxable: number;
  gst: number;
}

export interface MatchDoc {
  id: string;
  source: '2B' | '2A';
  period: string; // MMYYYY
  gstin: string;
  invoiceNumber: string;
  invoiceDate: Date;
  taxable: number;
  gst: number;
}

export type MatchFlag = 'INVOICE_NO_DIFFERS' | 'GSTIN_DIFFERS' | 'SPLIT_INVOICE';

const TOLERANCE = 2;
const DAY = 86_400_000;
/** Number-only matches with a decorated number must still be about the same size. */
const LOOSE_VALUE_RATIO = 0.1;

const key = (p: string) => Number(p.slice(2)) * 100 + Number(p.slice(0, 2));
const digits = (s: string) => s.replace(/\D/g, '').replace(/^0+/, '');
const digitsOf = (inv: string) => digits(Recon.bareInvoiceNumber(inv));

export function matchBills<D extends MatchDoc>(bills: MatchBill[], allDocs: D[]) {
  // The same invoice sits in 2A and later in 2B: the 2B copy is the one that counts.
  const id = (d: D) => `${d.gstin}|${Recon.normalizeInvoiceNumber(d.invoiceNumber)}|${Math.round(d.gst)}`;
  const in2b = new Set(allDocs.filter((d) => d.source === '2B').map(id));
  const docs = allDocs
    .filter((d) => d.source === '2B' || !in2b.has(id(d)))
    .sort((a, b) => (a.source === b.source ? key(a.period) - key(b.period) : a.source === '2B' ? -1 : 1))
    .map((d) => ({ d, norm: Recon.normalizeInvoiceNumber(d.invoiceNumber), bare: Recon.bareInvoiceNumber(d.invoiceNumber), dig: digitsOf(d.invoiceNumber) }));
  type Cand = (typeof docs)[number];
  const byGstin = new Map<string, Cand[]>();
  const byNorm = new Map<string, Cand[]>();
  for (const c of docs) {
    byGstin.set(c.d.gstin, [...(byGstin.get(c.d.gstin) ?? []), c]);
    byNorm.set(c.norm, [...(byNorm.get(c.norm) ?? []), c]);
  }

  const used = new Set<string>();
  const result = new Map<string, { docs: D[]; flags: MatchFlag[] }>();
  const sameGst = (b: MatchBill, gst: number) => Math.abs(gst - b.gst) <= TOLERANCE;
  // The lorry arrives a few days after the invoice (a day or two of slack for a date typed late).
  const near = (b: MatchBill, c: Cand) => {
    const days = (b.date.getTime() - c.d.invoiceDate.getTime()) / DAY;
    return days >= -3 && days <= 21;
  };
  const pass = (find: (b: MatchBill, free: Cand[]) => Cand[] | undefined, ...flags: MatchFlag[]) => {
    for (const b of bills) {
      if (result.has(b.id)) continue;
      const free = b.validGstin ? (byGstin.get(b.gstin) ?? []).filter((c) => !used.has(c.d.id)) : [];
      const hit = find(b, free);
      if (!hit?.length) continue;
      hit.forEach((c) => used.add(c.d.id));
      result.set(b.id, { docs: hit.map((c) => c.d), flags });
    }
  };
  const one = (c: Cand | undefined) => (c ? [c] : undefined);
  const norm = (b: MatchBill) => Recon.normalizeInvoiceNumber(b.invoiceNumber);
  const bare = (b: MatchBill) => Recon.bareInvoiceNumber(b.invoiceNumber);

  // 1. Same number, same tax. Then the number without its financial year, then digits only.
  pass((b, free) => one(free.find((c) => c.norm === norm(b) && sameGst(b, c.d.gst))));
  pass((b, free) => one(free.find((c) => c.bare === bare(b) && sameGst(b, c.d.gst))));
  pass((b, free) => {
    const n = digitsOf(b.invoiceNumber);
    return one(n ? free.find((c) => c.dig === n && sameGst(b, c.d.gst)) : undefined);
  }, 'INVOICE_NO_DIFFERS');

  // 2. Number typed wrongly: the only invoice of that supplier for that amount around that date.
  pass((b, free) => {
    const c = free.filter((x) => near(b, x) && b.gst > 0 && sameGst(b, x.d.gst));
    return c.length === 1 ? c : undefined;
  }, 'INVOICE_NO_DIFFERS');

  // 3. One lorry, two or three invoices: they add up to the bill exactly.
  pass((b, free) => {
    if (!(b.gst > 0)) return undefined;
    const c = free.filter((x) => near(b, x) && x.d.gst > 0 && x.d.gst < b.gst);
    const close = (...xs: Cand[]) => {
      const t = xs.map((x) => x.d.invoiceDate.getTime());
      return Math.max(...t) - Math.min(...t) <= 3 * DAY;
    };
    const adds = (...xs: Cand[]) => sameGst(b, xs.reduce((s, x) => s + x.d.gst, 0)) && close(...xs);
    const pairs: Cand[][] = [];
    const triples: Cand[][] = [];
    for (let i = 0; i < c.length; i++)
      for (let j = i + 1; j < c.length; j++) {
        if (adds(c[i], c[j])) pairs.push([c[i], c[j]]);
        for (let k = j + 1; k < c.length; k++) if (adds(c[i], c[j], c[k])) triples.push([c[i], c[j], c[k]]);
      }
    const sets = pairs.length ? pairs : triples;
    if (sets.length === 1) return sets[0];
    // Several ways to reach the amount: only trust the one that carries the bill's own number.
    const n = digitsOf(b.invoiceNumber);
    const named = sets.filter((s) => s.some((x) => x.dig === n));
    return named.length === 1 ? named[0] : undefined;
  }, 'SPLIT_INVOICE');

  // 4. Same number and tax under another GSTIN: the party master is probably wrong (or empty).
  pass((b) => one((byNorm.get(norm(b)) ?? []).find((c) => !used.has(c.d.id) && c.d.gstin !== b.gstin && sameGst(b, c.d.gst))), 'GSTIN_DIFFERS');

  // 5. Same number, different value: found, and flagged as a mismatch by the caller.
  pass((b, free) => one(free.find((c) => c.norm === norm(b))));
  const roughly = (b: MatchBill, c: Cand) => near(b, c) && Math.abs(c.d.taxable - b.taxable) <= LOOSE_VALUE_RATIO * b.taxable;
  pass((b, free) => one(free.find((c) => c.bare === bare(b) && roughly(b, c))));
  pass((b, free) => {
    const n = digitsOf(b.invoiceNumber);
    return one(n ? free.find((c) => c.dig === n && roughly(b, c)) : undefined);
  }, 'INVOICE_NO_DIFFERS');

  for (const c of allDocs) if (c.source === '2A' && in2b.has(id(c))) used.add(c.id);
  return { matches: result, used };
}

/**
 * A bill can only be called missing when its own month AND every later month up
 * to the newest pull were checked: an on-time supplier is in the first, a late
 * one in any of the others. Pulling November says nothing about April.
 */
export function monthsChecked(period: string, pulled: Set<string>): boolean {
  if (!pulled.has(period)) return false;
  const last = Math.max(...[...pulled].map(key));
  let m = Number(period.slice(0, 2));
  let y = Number(period.slice(2));
  while (y * 100 + m <= last) {
    if (!pulled.has(`${String(m).padStart(2, '0')}${y}`)) return false;
    if (++m > 12) {
      m = 1;
      y++;
    }
  }
  return true;
}

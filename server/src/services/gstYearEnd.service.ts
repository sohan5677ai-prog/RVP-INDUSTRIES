import { prisma } from '../lib/prisma.js';
import { istEndOfDay, istMidnight } from '../lib/istDate.js';
import { checkGstin } from '../lib/gstin.js';
import { getGstReport } from '../controllers/report.controller.js';
import { GstPortal, GstPortalError } from './gstPortal.service.js';
import { computeBills, fyOf, periodKey, periodOf, previousPeriod, type GstBill } from './gstHub.service.js';
import { GST_START_PERIOD, erpRange, itcFrom2b, latestPull, periodsBetween, smartSetOff, type Heads } from './gst3b.service.js';

/**
 * GST Hub, phase E: the year end.
 *
 *  - GSTR-9 draft: the annual return's main tables (4 sales, 6 credit
 *    claimed, 8 credit in 2B vs claimed, 9 tax paid, 17 HSN) built from the
 *    ERP's twelve months, next to the portal's own auto-calculated GSTR-9 once
 *    the year's returns are all filed (the portal refuses it before that).
 *  - Credit lost: per supplier, GST on bills that never reached RVP's GSTR-2B
 *    and so can't be claimed - lost after the claim deadline, at risk before.
 *  - Last date to claim: section 16(4) - a year's purchase credit must be
 *    claimed by 30 November of the next year; every bill not yet claimable,
 *    with the days left and what is holding it up.
 */

const r2 = (n: number) => Math.round(n * 100) / 100;
const zero = (): Heads => ({ igst: 0, cgst: 0, sgst: 0 });
const add = (a: Heads, b: Heads, sign = 1): Heads => ({ igst: r2(a.igst + sign * b.igst), cgst: r2(a.cgst + sign * b.cgst), sgst: r2(a.sgst + sign * b.sgst) });
const DAY = 86_400_000;
const HEADS = ['igst', 'cgst', 'sgst'] as const;

// ── Dates ───────────────────────────────────────────────────────────────────

const fyStartYear = (fy: string) => Number(fy.slice(0, 4));

/** Section 16(4): a FY's credit must be claimed by 30 November of the next FY. */
export function claimDeadline(fy: string): Date {
  return istEndOfDay(fyStartYear(fy) + 1, 11, 30);
}

/** GSTR-9 for a FY is due on 31 December after it ends. */
export function gstr9DueDate(fy: string): Date {
  return istEndOfDay(fyStartYear(fy) + 1, 12, 31);
}

/** The GSTR-9 return period the portal uses: March of the FY's last year. */
export const gstr9Period = (fy: string) => `03${fyStartYear(fy) + 1}`;

/** The FY's months that are over, from April 2026 (when GST tracking starts). */
export function fyMonthsDone(fy: string, now: Date): string[] {
  const start = fyStartYear(fy);
  const last = periodKey(`03${start + 1}`) < periodKey(previousPeriod(now)) ? `03${start + 1}` : previousPeriod(now);
  const first = periodKey(`04${start}`) < periodKey(GST_START_PERIOD) ? GST_START_PERIOD : `04${start}`;
  return periodKey(last) < periodKey(first) ? [] : periodsBetween(first, last);
}

const daysUntil = (d: Date, now: Date) => Math.ceil((d.getTime() - now.getTime()) / DAY);

// ── #21 Last date to claim ──────────────────────────────────────────────────

/** Bills whose credit is not yet in RVP's GSTR-2B, so it can't be claimed yet. */
const NOT_CLAIMABLE = new Set<GstBill['status']>(['MISSING', 'IN_2A_NOT_FILED', 'NOT_DUE', 'NOT_CHECKED', 'NO_GSTIN', 'FILED_2A']);

export const HOLDUP: Record<string, string> = {
  MISSING: 'Supplier has not uploaded it: chase them',
  IN_2A_NOT_FILED: 'Supplier saved it but has not filed their GSTR-1',
  NOT_DUE: "Supplier's GSTR-1 is not due yet",
  NOT_CHECKED: 'GSTR-2B for this month is not downloaded: download it to check',
  NO_GSTIN: 'No GSTIN in Parties: add it so the ERP can match the bill',
  FILED_2A: 'Supplier has filed: it arrives in the next GSTR-2B',
  ITC_NOT_AVAILABLE: 'In 2B but marked "credit not available" by the portal',
  UNBOOKED: 'In your GSTR-2B but not in the books: book the bill to claim it',
};

export interface ClaimRow {
  key: string;
  fy: string;
  deadline: string;
  daysLeft: number;
  urgency: 'LOST' | 'URGENT' | 'SOON' | 'OK';
  partyName: string;
  gstin: string | null;
  invoiceNumber: string;
  invoiceDate: string;
  gst: number;
  status: string;
  holdup: string;
}

export function urgencyOf(daysLeft: number): ClaimRow['urgency'] {
  return daysLeft < 0 ? 'LOST' : daysLeft <= 30 ? 'URGENT' : daysLeft <= 90 ? 'SOON' : 'OK';
}

/** Pure: bills (and 2B invoices not in the books) → what still has to be claimed, and by when. */
export function claimRows(bills: GstBill[], unbooked: { id: string; supplierName: string | null; gstin: string; invoiceNumber: string; invoiceDate: string; gst: number; tag?: { category: string } | null }[], now: Date): ClaimRow[] {
  const row = (key: string, date: string, partyName: string, gstin: string | null, invoiceNumber: string, gst: number, status: string): ClaimRow => {
    const fy = fyOf(new Date(date));
    const deadline = claimDeadline(fy);
    const daysLeft = daysUntil(deadline, now);
    return { key, fy, deadline: deadline.toISOString(), daysLeft, urgency: urgencyOf(daysLeft), partyName, gstin, invoiceNumber, invoiceDate: date, gst: r2(gst), status, holdup: HOLDUP[status] ?? status };
  };
  const out: ClaimRow[] = [];
  for (const b of bills) {
    if (b.gst <= 0) continue;
    if (NOT_CLAIMABLE.has(b.status)) out.push(row(b.stockInId, b.invoiceDate, b.partyName, b.partyGstin, b.invoiceNumber, b.gst, b.status));
    else if (b.flags.includes('ITC_NOT_AVAILABLE')) out.push(row(b.stockInId, b.invoiceDate, b.partyName, b.partyGstin, b.invoiceNumber, b.gst, 'ITC_NOT_AVAILABLE'));
  }
  for (const u of unbooked) {
    if (u.gst <= 0) continue;
    // Tagged machinery/expense/blocked: claimed (or barred) through 3B, nothing to book.
    if (u.tag && u.tag.category !== 'TRADE') continue;
    out.push(row(`2B-${u.id}`, u.invoiceDate, u.supplierName ?? u.gstin, u.gstin, u.invoiceNumber, u.gst, 'UNBOOKED'));
  }
  return out.sort((a, b) => a.daysLeft - b.daysLeft || b.gst - a.gst);
}

export async function lastDateToClaim(now = new Date()) {
  const res = await computeBills(now);
  const rows = claimRows(res.bills, res.unbooked, now);
  const byFy = new Map<string, { fy: string; deadline: string; daysLeft: number; gst: number; count: number; urgency: ClaimRow['urgency'] }>();
  for (const r of rows) {
    const cur = byFy.get(r.fy) ?? { fy: r.fy, deadline: r.deadline, daysLeft: r.daysLeft, gst: 0, count: 0, urgency: r.urgency };
    cur.gst = r2(cur.gst + r.gst);
    cur.count += 1;
    byFy.set(r.fy, cur);
  }
  return { rows, byFy: [...byFy.values()].sort((a, b) => a.daysLeft - b.daysLeft), periods2b: res.periods2b };
}

// ── #20 Credit lost ─────────────────────────────────────────────────────────

export interface SupplierLoss {
  partyId: string | null;
  partyName: string;
  gstin: string | null;
  bills: number;
  booked: number; // GST on the FY's bills in the books
  claimable: number; // in GSTR-2B
  lost: number; // not in 2B and the claim deadline has passed, or 2B says not available
  atRisk: number; // not in 2B yet, deadline still ahead
  noGstin: number; // part of atRisk/lost that can't be checked: no GSTIN in Parties
  over180: number; // credit to reverse until the bill is paid (rule 37) - comes back on payment
}

/** Pure: one FY's bills grouped by supplier. */
export function creditLossBySupplier(bills: GstBill[], fy: string, now: Date): SupplierLoss[] {
  const passed = claimDeadline(fy) < now;
  const map = new Map<string, SupplierLoss>();
  for (const b of bills) {
    if (b.gst <= 0 || fyOf(new Date(b.invoiceDate)) !== fy) continue;
    const s = map.get(b.partyId) ?? { partyId: b.partyId, partyName: b.partyName, gstin: b.partyGstin, bills: 0, booked: 0, claimable: 0, lost: 0, atRisk: 0, noGstin: 0, over180: 0 };
    s.bills += 1;
    s.booked = r2(s.booked + b.gst);
    const notAvailable = b.status === 'FILED' && b.flags.includes('ITC_NOT_AVAILABLE');
    if (b.status === 'FILED' && !notAvailable) s.claimable = r2(s.claimable + b.gst);
    else if (notAvailable || passed) s.lost = r2(s.lost + b.gst);
    else s.atRisk = r2(s.atRisk + b.gst);
    if (b.status === 'NO_GSTIN') s.noGstin = r2(s.noGstin + b.gst);
    if (b.ageStatus === 'OVER_180') s.over180 = r2(s.over180 + b.itcAtRisk);
    map.set(b.partyId, s);
  }
  return [...map.values()].sort((a, b) => b.lost + b.atRisk - (a.lost + a.atRisk));
}

export async function creditLost(fy: string, now = new Date()) {
  const res = await computeBills(now);
  const suppliers = creditLossBySupplier(res.bills, fy, now);
  const sum = (k: keyof SupplierLoss) => r2(suppliers.reduce((s, x) => s + Number(x[k] || 0), 0));
  return {
    fy,
    deadline: claimDeadline(fy).toISOString(),
    deadlinePassed: claimDeadline(fy) < now,
    suppliers,
    totals: { booked: sum('booked'), claimable: sum('claimable'), lost: sum('lost'), atRisk: sum('atRisk'), noGstin: sum('noGstin'), over180: sum('over180'), bills: suppliers.reduce((s, x) => s + x.bills, 0) },
  };
}

// ── #19 GSTR-9 draft ────────────────────────────────────────────────────────

export interface TaxRow {
  code: string;
  label: string;
  txval: number | null;
  igst: number;
  cgst: number;
  sgst: number;
  portal?: { txval: number | null; igst: number; cgst: number; sgst: number } | null;
}

type Line = { date: string; gstin: string | null; taxableValue: number; igst: number; cgst: number; sgst: number; product?: string; weightKg?: number; gstRate?: number };

const lineHeads = (l: Line): Heads => ({ igst: Number(l.igst || 0), cgst: Number(l.cgst || 0), sgst: Number(l.sgst || 0) });
const isRegistered = (gstin: string | null | undefined) => {
  const c = checkGstin(gstin);
  return c.shapeOk;
};

function sumLines(lines: Line[], label: string, code: string): TaxRow {
  const h = lines.reduce((a, l) => add(a, lineHeads(l)), zero());
  return { code, label, txval: r2(lines.reduce((s, l) => s + Number(l.taxableValue || 0), 0)), ...h };
}

/** Pure: GSTR-9 table 4 from the year's sale invoices and notes. */
export function table4(sales: Line[], creditNotes: Line[], debitNotes: Line[]): TaxRow[] {
  const b2c = sumLines(sales.filter((l) => !isRegistered(l.gstin)), 'Sales to unregistered buyers (B2C)', '4A');
  const b2b = sumLines(sales.filter((l) => isRegistered(l.gstin)), 'Sales to registered buyers (B2B)', '4B');
  const g: TaxRow = { code: '4G', label: 'Total sales (4A to 4F)', txval: r2((b2c.txval ?? 0) + (b2b.txval ?? 0)), ...add(b2c, b2b) };
  const cn = sumLines(creditNotes, 'Credit notes issued (minus)', '4I');
  const dn = sumLines(debitNotes, 'Debit notes issued (plus)', '4J');
  const n: TaxRow = {
    code: '4N',
    label: 'Supplies and advances on which tax is payable',
    txval: r2((g.txval ?? 0) - (cn.txval ?? 0) + (dn.txval ?? 0)),
    ...add(add(g, cn, -1), dn),
  };
  return [b2c, b2b, g, cn, dn, n];
}

/** Pure: table 17 - outward supplies by HSN (sales invoices only; notes adjust value, not HSN totals). */
export function table17(sales: Line[], hsnOf: (product: string) => { hsn: string | null; description: string | null }) {
  const map = new Map<string, { hsn: string; product: string; description: string | null; uqc: string; qty: number; txval: number; rate: number; igst: number; cgst: number; sgst: number }>();
  for (const l of sales) {
    const product = String(l.product ?? 'UNKNOWN');
    const info = hsnOf(product);
    const rate = Number(l.gstRate || 0);
    const key = `${info.hsn ?? product}|${rate}`;
    const cur = map.get(key) ?? { hsn: info.hsn ?? '', product, description: info.description, uqc: 'KGS', qty: 0, txval: 0, rate, igst: 0, cgst: 0, sgst: 0 };
    cur.qty = r2(cur.qty + Number(l.weightKg || 0));
    cur.txval = r2(cur.txval + Number(l.taxableValue || 0));
    for (const h of HEADS) cur[h] = r2(cur[h] + Number(l[h] || 0));
    map.set(key, cur);
  }
  return [...map.values()].sort((a, b) => b.txval - a.txval);
}

export interface PaidRow {
  head: 'igst' | 'cgst' | 'sgst';
  payable: number;
  cash: number;
  itc: Heads; // paid through credit of each head
}

/** Pure: table 9 - the year's tax paid, by running every month's set-off with the credit carried in. */
export function table9(months: { liability: Heads; itc: Heads }[], opening: Heads) {
  let carry = opening;
  const rows: Record<'igst' | 'cgst' | 'sgst', PaidRow> = {
    igst: { head: 'igst', payable: 0, cash: 0, itc: zero() },
    cgst: { head: 'cgst', payable: 0, cash: 0, itc: zero() },
    sgst: { head: 'sgst', payable: 0, cash: 0, itc: zero() },
  };
  for (const m of months) {
    const so = smartSetOff(m.liability, add(carry, m.itc));
    for (const h of HEADS) {
      rows[h].payable = r2(rows[h].payable + m.liability[h]);
      rows[h].cash = r2(rows[h].cash + so.cash[h]);
    }
    for (const u of so.used) rows[u.against].itc[u.from] = r2(rows[u.against].itc[u.from] + u.amount);
    carry = so.leftover;
  }
  return { rows: HEADS.map((h) => rows[h]), closing: carry };
}

/** Portal GSTR-9 auto-calculated figures (CALRCDS). GSTN layout; read tolerantly, unverified on live data. */
export function parseGstr9(data: any) {
  if (!data || typeof data !== 'object') return null;
  const find = (obj: any, key: string, depth = 0): any => {
    if (!obj || typeof obj !== 'object' || depth > 6) return undefined;
    if (key in obj) return obj[key];
    for (const v of Object.values(obj)) {
      const f = find(v, key, depth + 1);
      if (f !== undefined) return f;
    }
    return undefined;
  };
  const amt = (o: any) => (o && typeof o === 'object' ? { txval: o.txval !== undefined ? r2(Number(o.txval)) : null, igst: r2(Number(o.iamt || 0)), cgst: r2(Number(o.camt || 0)), sgst: r2(Number(o.samt || 0)) } : null);
  const t4 = find(data, 'table4');
  const t6 = find(data, 'table6');
  const t8 = find(data, 'table8');
  const t9 = find(data, 'table9');
  if (!t4 && !t6 && !t8 && !t9) return null;
  const paid = (h: string) => {
    const r = t9?.[h];
    if (!r) return null;
    return { payable: r2(Number(r.txpyble || 0)), cash: r2(Number(r.txpaid_cash || 0)), itc: { igst: r2(Number(r.tax_paid_itc_iamt || 0)), cgst: r2(Number(r.tax_paid_itc_camt || 0)), sgst: r2(Number(r.tax_paid_itc_samt || 0)) } };
  };
  return {
    t4: { '4A': amt(t4?.b2c), '4B': amt(t4?.b2b), '4I': amt(t4?.cr_nt), '4J': amt(t4?.dr_nt), '4N': amt(t4?.sup_adv ?? t4?.total_tax) },
    t6: { '6A': amt(t6?.itc_3b) },
    t8: { '8A': amt(t8?.itc_2b ?? t8?.itc_2a) },
    t9: { igst: paid('iamt'), cgst: paid('camt'), sgst: paid('samt') },
  };
}

/** The portal's auto-calculated GSTR-9 (1 credit). Only answers once all the year's GSTR-1 and 3B are filed. */
export async function syncGstr9(fy: string, userName?: string | null) {
  const period = gstr9Period(fy);
  const r = await GstPortal.getGstr9(period, userName);
  const parsed = parseGstr9(r.data);
  if (r.mode === 'LIVE' && parsed) {
    await prisma.gstReturnPull.create({ data: { returnType: 'GSTR9', section: 'CALRCDS', period, docCount: 0, payload: { parsed, raw: r.data ?? null } as any, pulledBy: userName ?? null } });
  }
  return { mode: r.mode, saved: r.mode === 'LIVE' && !!parsed, fy, parsed, unknownShape: !parsed };
}

async function fyReport(fy: string, now: Date) {
  const start = fyStartYear(fy);
  const gstStart = istMidnight(Number(GST_START_PERIOD.slice(2)), Number(GST_START_PERIOD.slice(0, 2)), 1);
  const fyStart = istMidnight(start, 4, 1);
  const from = fyStart < gstStart ? gstStart : fyStart;
  const fyEnd = istEndOfDay(start + 1, 3, 31);
  const to = fyEnd < now ? fyEnd : now;
  let out: any;
  await getGstReport({ query: { from: from.toISOString(), to: to.toISOString() } } as any, { json: (x: any) => (out = x) } as any);
  return out;
}

export async function gstr9Draft(fy: string, now = new Date()) {
  const due = gstr9DueDate(fy);
  const months = fyMonthsDone(fy, now);
  const complete = months.length > 0 && months[months.length - 1] === gstr9Period(fy);
  const base = { fy, due: due.toISOString(), claimDeadline: claimDeadline(fy).toISOString(), complete, months };
  if (months.length === 0) {
    return { ...base, empty: true, table4: [] as TaxRow[], table6: [] as TaxRow[], table8: [] as TaxRow[], table9: [] as (PaidRow & { portal: unknown })[], table17: [] as ReturnType<typeof table17>, warnings: ['GST tracking in the ERP starts with April 2026: nothing to draft for this year.'], portal: null, filed: null };
  }

  const [report, range, itc2b, products, pull, filed] = await Promise.all([
    fyReport(fy, now),
    erpRange(months[months.length - 1]),
    Promise.all(periodsBetween(GST_START_PERIOD, months[months.length - 1]).map(async (m) => [m, await itcFrom2b(m)] as const)),
    prisma.productTaxInfo.findMany(),
    latestPull('GSTR9', 'CALRCDS', gstr9Period(fy)),
    prisma.gstFilingStatus.findUnique({ where: { returnType_period: { returnType: 'GSTR9', period: gstr9Period(fy) } } }),
  ]);
  const portal = (pull?.payload as any)?.parsed as ReturnType<typeof parseGstr9> | undefined;
  const inMonths = (l: { date: string }) => months.includes(periodOf(new Date(l.date)));
  const sales: Line[] = report.output.sales.filter(inMonths);
  const cns: Line[] = report.output.creditNotes.filter(inMonths);
  const dns: Line[] = report.output.debitNotes.filter(inMonths);
  const purchases: Line[] = report.input.purchases.filter(inMonths);

  // Table 4 with the portal's figures beside it.
  const t4 = table4(sales, cns, dns).map((r) => ({ ...r, portal: (portal?.t4 as any)?.[r.code] ?? null }));

  // Table 6 / 8: credit claimed (each month's 2B where downloaded, else the
  // books - the same rule the 3B tab uses) vs what 2B offered.
  const itc2bMap = new Map(itc2b);
  const claimedBy = months.map((m) => itc2bMap.get(m) ?? range.get(m).bookItc);
  const claimed = claimedBy.reduce((a, h) => add(a, h), zero());
  const booksRegistered = sumLines(purchases.filter((l) => isRegistered(l.gstin)), 'Inputs from registered suppliers (books)', '6B');
  const booksNoGstin = sumLines(purchases.filter((l) => !isRegistered(l.gstin)), 'Bills from suppliers with no GSTIN in Parties (books)', '6B*');
  const in2b = months.map((m) => itc2bMap.get(m)).filter(Boolean) as Heads[];
  const months2b = in2b.length;
  const total2b = in2b.reduce((a, h) => add(a, h), zero());
  const t6: TaxRow[] = [
    { code: '6A', label: 'Credit claimed in the year\'s GSTR-3B', txval: null, ...claimed, portal: portal?.t6['6A'] ?? null },
    booksRegistered,
    ...(booksNoGstin.igst + booksNoGstin.cgst + booksNoGstin.sgst > 0 ? [booksNoGstin] : []),
    { code: '6J', label: 'Difference 6A minus 6B (should be zero)', txval: null, ...add(claimed, booksRegistered, -1) },
  ];
  // Table 8 compares like with like: only the months whose 2B is downloaded.
  const with2b = new Set(months.filter((m) => itc2bMap.get(m)));
  const booksIn2bMonths = sumLines(purchases.filter((l) => isRegistered(l.gstin) && with2b.has(periodOf(new Date(l.date)))), '', '');
  const t8: TaxRow[] = [
    { code: '8A', label: `Credit in GSTR-2B (${months2b} of ${months.length} month(s) downloaded)`, txval: null, ...total2b, portal: portal?.t8['8A'] ?? null },
    { code: '8B', label: 'Credit claimed from registered suppliers, same months', txval: null, igst: booksIn2bMonths.igst, cgst: booksIn2bMonths.cgst, sgst: booksIn2bMonths.sgst },
    { code: '8D', label: 'In 2B but not claimed (lapses after the deadline) - minus means claimed without 2B', txval: null, ...add(total2b, booksIn2bMonths, -1) },
  ];

  // Table 9: chain from April 2026 so this year opens with the right credit.
  const allMonths = periodsBetween(GST_START_PERIOD, months[months.length - 1]);
  const chain = allMonths.map((m) => ({ m, liability: range.get(m).liability, itc: itc2bMap.get(m) ?? range.get(m).bookItc }));
  const before = table9(chain.filter((c) => !months.includes(c.m)), { igst: range.opening, cgst: 0, sgst: 0 });
  const t9 = table9(chain.filter((c) => months.includes(c.m)), before.closing);
  const t9rows = t9.rows.map((r) => ({ ...r, portal: (portal?.t9 as any)?.[r.head] ?? null }));

  const hsn = new Map(products.map((p) => [String(p.product), { hsn: p.hsn, description: p.description }]));
  const t17 = table17(sales, (p) => hsn.get(p) ?? { hsn: null, description: null });

  const warnings: string[] = [];
  if (!complete) warnings.push(`The year is not over: this draft covers ${months.length} month(s) so far. The final GSTR-9 is due ${due.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}.`);
  if (months2b < months.length) warnings.push(`GSTR-2B is downloaded for ${months2b} of ${months.length} month(s): for the rest, credit claimed is the ERP's book figure and table 8 is incomplete.`);
  if (booksNoGstin.igst + booksNoGstin.cgst + booksNoGstin.sgst > 0) {
    warnings.push(`₹${Math.round(booksNoGstin.igst + booksNoGstin.cgst + booksNoGstin.sgst).toLocaleString('en-IN')} of purchase GST is on bills from suppliers with no GSTIN in Parties. GSTR-9 only counts credit from registered suppliers; add their GSTINs.`);
  }
  const noHsn = t17.filter((r) => !r.hsn);
  if (noHsn.length) warnings.push(`No HSN code set for ${noHsn.map((r) => r.product).join(', ')}: set it in Settings → Product tax info.`);
  if (!portal) warnings.push(complete ? 'The portal\'s own GSTR-9 figures are not downloaded yet.' : 'The portal\'s GSTR-9 figures can be downloaded only after every GSTR-1 and 3B of the year is filed.');

  return {
    ...base,
    empty: false,
    table4: t4,
    table6: t6,
    table8: t8,
    table9: t9rows,
    table17: t17,
    warnings,
    portal: pull ? { at: pull.createdAt.toISOString() } : null,
    filed: filed ? { filedOn: filed.filedOn.toISOString(), arn: filed.arn } : null,
  };
}

export type Gstr9Draft = Awaited<ReturnType<typeof gstr9Draft>>;

// ── Alarms for the daily compliance check ───────────────────────────────────

type YearEndRisk = { key: string; severity: 'HIGH' | 'MEDIUM' | 'LOW'; form: string; period: string | null; title: string; detail: string; action: string };

/**
 * GSTR-9 due (31 Dec) for a finished year not marked filed, and unclaimed
 * credit in the three months before a 30 November claim deadline. The bill
 * check is only run inside that window: it is the expensive part.
 */
export async function yearEndRisks(now = new Date()): Promise<YearEndRisk[]> {
  const out: YearEndRisk[] = [];
  const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
  const current = fyStartYear(fyOf(now));
  const first = Number(GST_START_PERIOD.slice(2));
  for (let y = first; y < current; y++) {
    const fy = `${y}-${String((y + 1) % 100).padStart(2, '0')}`;
    const due = gstr9DueDate(fy);
    const days = daysUntil(due, now);
    if (days > 45) continue;
    const filed = await prisma.gstFilingStatus.findUnique({ where: { returnType_period: { returnType: 'GSTR9', period: gstr9Period(fy) } } });
    if (filed) continue;
    out.push({
      key: `GSTR9:${fy}:${days < 0 ? 'over' : days <= 15 ? 'd15' : 'd45'}`,
      severity: days <= 15 ? 'HIGH' : 'MEDIUM',
      form: 'GSTR-9',
      period: gstr9Period(fy),
      title: days < 0 ? `GSTR-9 for ${fy} is ${-days} day(s) late` : `GSTR-9 for ${fy} is due in ${days} day(s)`,
      detail: 'The annual return. Late fee ₹200 a day (₹100 CGST + ₹100 SGST), capped at 0.5% of turnover. The draft is in GST Hub → GSTR-9 Draft.',
      action: 'Send the draft to your CA, file it, then mark it filed on the GSTR-9 Draft tab.',
    });
  }
  const deadline = claimDeadline(`${current - 1}-${String(current % 100).padStart(2, '0')}`);
  const left = daysUntil(deadline, now);
  if (left >= 0 && left <= 90) {
    const { rows } = await lastDateToClaim(now);
    const due = rows.filter((r) => r.deadline === deadline.toISOString());
    const gst = due.reduce((s, r) => s + r.gst, 0);
    if (due.length) {
      out.push({
        key: `CLAIM:${deadline.toISOString().slice(0, 10)}:${left <= 15 ? 'd15' : left <= 45 ? 'd45' : 'd90'}`,
        severity: left <= 30 ? 'HIGH' : 'MEDIUM',
        form: 'Sec 16(4)',
        period: null,
        title: `${inr(gst)} of last year's purchase credit is still unclaimed, ${left} day(s) to the 30 Nov deadline`,
        detail: `${due.length} bill(s) are not in your GSTR-2B yet. After ${deadline.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })} that credit is lost for good.`,
        action: 'Open GST Hub → Last Date to Claim and chase those suppliers now.',
      });
    }
  }
  return out;
}


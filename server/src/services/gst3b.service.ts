import { prisma } from '../lib/prisma.js';
import { istCalendar, istEndOfDay, istMidnight } from '../lib/istDate.js';
import { getGstReport } from '../controllers/report.controller.js';
import { GstPortal, GstPortalError, getGstHubConfig, sessionState } from './gstPortal.service.js';
import { computeBills, periodKey, periodOf } from './gstHub.service.js';
import { computeSalesCheck } from './gstSales.service.js';
import { isSettledTag, loadTags, tagKey } from './gstr2bTag.service.js';

/**
 * GST Hub, phase C: the monthly GSTR-3B and the tax payment.
 *
 *  - 3B pre-check: the ERP's own liability and credit for a month next to
 *    what the portal auto-calculates (from RVP's GSTR-1) and the GSTR-2B
 *    credit, head by head, with the invoices behind any gap over ₹100.
 *  - Smart set-off: credit is used in the order the law fixes (IGST first;
 *    CGST never against SGST or the other way round), choosing the split that
 *    leaves the least cash to pay.
 *  - Cash forecast: liability − credit − what already sits in the cash ledger
 *    = what must be deposited by the 20th, per head.
 *  - Approval: the prepared figures are frozen and an owner signs them off
 *    before anyone files on the portal (filing itself stays on the portal).
 */

const DIFF_THRESHOLD = 100;
const r2 = (n: number) => Math.round(n * 100) / 100;

export interface Heads {
  igst: number;
  cgst: number;
  sgst: number;
}
const zero = (): Heads => ({ igst: 0, cgst: 0, sgst: 0 });
const add = (a: Heads, b: Heads, sign = 1): Heads => ({ igst: r2(a.igst + sign * b.igst), cgst: r2(a.cgst + sign * b.cgst), sgst: r2(a.sgst + sign * b.sgst) });
export const total = (h: Heads) => r2(h.igst + h.cgst + h.sgst);

export function periodRange(period: string) {
  const m = Number(period.slice(0, 2));
  const y = Number(period.slice(2));
  return { from: istMidnight(y, m, 1), to: istEndOfDay(y, m + 1, 0) };
}

/** 20th of the month after the period, end of day IST: the 3B and payment deadline. */
export function gstr3bDueDate(period: string): Date {
  const m = Number(period.slice(0, 2));
  const y = Number(period.slice(2));
  return istEndOfDay(y, m + 1, 20);
}

// ── Set-off ─────────────────────────────────────────────────────────────────

export interface SetOff {
  /** credit used: from-head -> against-head */
  used: { from: keyof Heads; against: keyof Heads; amount: number }[];
  cash: Heads; // liability left for cash
  leftover: Heads; // credit carried forward
}

/**
 * Section 49 / 49A / 49B and rule 88A: IGST credit is used up first, against
 * IGST, then against CGST and SGST in any proportion; CGST credit goes
 * against CGST, then IGST; SGST credit against SGST, then IGST; never CGST
 * credit against SGST or the reverse. Within those rules this picks the split
 * of IGST credit that leaves the least cash (greedy is optimal here).
 */
export function smartSetOff(liability: Heads, credit: Heads): SetOff {
  const L = { ...liability };
  const C = { ...credit };
  const used: SetOff['used'] = [];
  const use = (from: keyof Heads, against: keyof Heads, want: number) => {
    const amt = r2(Math.max(0, Math.min(C[from], L[against], want)));
    if (amt <= 0) return;
    C[from] = r2(C[from] - amt);
    L[against] = r2(L[against] - amt);
    used.push({ from, against, amount: amt });
  };
  // 1. IGST credit against IGST.
  use('igst', 'igst', Infinity);
  // 2. IGST credit must be used up before any CGST/SGST credit (rule 88A).
  //    First against the CGST/SGST shortfall their own credit can't cover -
  //    that split is what saves cash - then against whatever is left.
  use('igst', 'cgst', Math.max(0, L.cgst - C.cgst));
  use('igst', 'sgst', Math.max(0, L.sgst - C.sgst));
  use('igst', 'cgst', Infinity);
  use('igst', 'sgst', Infinity);
  // 3. Own-head credit.
  use('cgst', 'cgst', Infinity);
  use('sgst', 'sgst', Infinity);
  // 4. CGST / SGST credit against remaining IGST liability.
  use('cgst', 'igst', Infinity);
  use('sgst', 'igst', Infinity);
  return { used, cash: L, leftover: C };
}

// ── Portal 3B parsing ───────────────────────────────────────────────────────

function findKey(obj: any, key: string, depth = 0): any {
  if (!obj || typeof obj !== 'object' || depth > 8) return undefined;
  if (key in obj) return obj[key];
  for (const v of Object.values(obj)) {
    const hit = findKey(v, key, depth + 1);
    if (hit !== undefined) return hit;
  }
  return undefined;
}
const headsOf = (o: any): Heads => ({ igst: r2(Number(o?.iamt || 0)), cgst: r2(Number(o?.camt || 0)), sgst: r2(Number(o?.samt || 0)) });

/** GSTR-3B (RETSUM or the auto-calculated AUTOLIAB) -> table 3.1(a) liability and table 4 net credit. */
export function parse3b(data: any): { liability: Heads | null; taxable: number | null; itc: Heads | null } {
  if (!data) return { liability: null, taxable: null, itc: null };
  const osup = findKey(data, 'osup_det');
  const itcNet = findKey(data, 'itc_net');
  const itcAvl = findKey(data, 'itc_avl');
  let itc: Heads | null = null;
  if (itcNet && typeof itcNet === 'object') itc = headsOf(itcNet);
  else if (Array.isArray(itcAvl)) itc = itcAvl.reduce((a: Heads, x: any) => add(a, headsOf(x)), zero());
  return { liability: osup ? headsOf(osup) : null, taxable: osup ? r2(Number(osup.txval || 0)) : null, itc };
}

/** Electronic ledger balance (ledgers?action=BAL). */
export function parseLedgerBalance(data: any): { cash: Heads; itc: Heads; blocked: Heads } | null {
  if (!data?.cash_bal && !data?.itc_bal) return null;
  const cb = data.cash_bal ?? {};
  // Only the "tax" minor head can pay tax; interest/fee/penalty balances can't.
  const cashTax = (h: string) => r2(Number(cb[h]?.tx ?? 0));
  const ib = data.itc_bal ?? {};
  const bb = data.itc_blck_bal ?? {};
  return {
    cash: { igst: cashTax('igst'), cgst: cashTax('cgst'), sgst: cashTax('sgst') },
    itc: { igst: r2(Number(ib.igst_bal || 0)), cgst: r2(Number(ib.cgst_bal || 0)), sgst: r2(Number(ib.sgst_bal || 0)) },
    blocked: { igst: r2(Number(bb.igst_blck_bal || 0)), cgst: r2(Number(bb.cgst_blck_bal || 0)), sgst: r2(Number(bb.sgst_blck_bal || 0)) },
  };
}

// ── Pulls ───────────────────────────────────────────────────────────────────

/** Pull the portal's GSTR-3B views for a month (RETSUM + AUTOLIAB, ~2 credits). LIVE pulls are stored. */
export async function sync3b(period: string, userName?: string | null) {
  const out: Record<string, ReturnType<typeof parse3b> & { error?: string }> = {};
  let mode = 'SANDBOX';
  for (const action of ['AUTOLIAB', 'RETSUM'] as const) {
    try {
      const r = await GstPortal.getGstr3b(action, period, userName);
      mode = r.mode;
      out[action] = parse3b(r.data);
      if (r.mode === 'LIVE') {
        await prisma.gstReturnPull.create({
          data: { returnType: 'GSTR3B', section: action, period, docCount: 0, payload: { parsed: out[action], raw: r.data ?? null } as any, pulledBy: userName ?? null },
        });
      }
    } catch (e) {
      if (!(e instanceof GstPortalError) || e.code === 'NO_SESSION' || e.code === 'CAP' || e.code === 'RATE') throw e;
      // e.g. "You have not filed GSTR-1 of the selected tax period": a real answer, keep going.
      out[action] = { liability: null, taxable: null, itc: null, error: e.message };
    }
  }
  return { mode, saved: mode === 'LIVE', period, autoliab: out.AUTOLIAB, retsum: out.RETSUM };
}

/** Cash and credit ledger balance now (1 credit). */
export async function syncLedger(period: string, userName?: string | null) {
  const r = await GstPortal.getLedgerBalance(period, userName);
  const parsed = parseLedgerBalance(r.data);
  if (!parsed) throw new GstPortalError('GST portal sent a ledger balance in an unknown shape.', 'SHAPE', 502);
  if (r.mode === 'LIVE') {
    await prisma.gstReturnPull.create({ data: { returnType: 'LEDGER', section: 'BAL', period, docCount: 0, payload: parsed as any, pulledBy: userName ?? null } });
  }
  return { mode: r.mode, saved: r.mode === 'LIVE', period, ...parsed };
}

export async function latestPull(returnType: string, section: string, period?: string) {
  return prisma.gstReturnPull.findFirst({
    where: { returnType, section, ...(period ? { period } : {}) },
    orderBy: { createdAt: 'desc' },
  });
}

// ── ERP side ────────────────────────────────────────────────────────────────

/** Statutory GST tracking in the ERP starts with April 2026 (see the GST report). */
export const GST_START_PERIOD = '042026';

export function periodsBetween(first: string, last: string): string[] {
  const out: string[] = [];
  let m = Number(first.slice(0, 2));
  let y = Number(first.slice(2));
  const p = () => `${String(m).padStart(2, '0')}${y}`;
  while (periodKey(p()) <= periodKey(last)) {
    out.push(p());
    m += 1;
    if (m === 13) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

type ErpMonth = { liability: Heads; bookItc: Heads; taxable: number; nilInter: number; nilIntra: number };

/**
 * The ERP's GST report from April 2026 to the end of `last`, reused as-is
 * (same numbers as Reports → Taxes) and split into months by each line's tax
 * date: one report call, not one per month. `opening` is the report's credit
 * brought into April 2026 (the FY 2025-26 closing credit).
 */
export async function erpRange(last: string) {
  const { from } = periodRange(GST_START_PERIOD);
  const { to } = periodRange(last);
  let out: any;
  await getGstReport({ query: { from: from.toISOString(), to: to.toISOString() } } as any, { json: (x: any) => (out = x) } as any);
  const byPeriod = new Map<string, ErpMonth>();
  const month = (l: any) => {
    const p = periodOf(new Date(l.date));
    let m = byPeriod.get(p);
    if (!m) byPeriod.set(p, (m = { liability: zero(), bookItc: zero(), taxable: 0, nilInter: 0, nilIntra: 0 }));
    return m;
  };
  const h = (l: any): Heads => ({ igst: Number(l.igst || 0), cgst: Number(l.cgst || 0), sgst: Number(l.sgst || 0) });
  for (const l of out.output.sales) {
    const m = month(l);
    m.liability = add(m.liability, h(l));
    m.taxable = r2(m.taxable + Number(l.taxableValue || 0));
  }
  for (const l of out.output.debitNotes ?? []) month(l).liability = add(month(l).liability, h(l));
  for (const l of out.output.creditNotes ?? []) month(l).liability = add(month(l).liability, h(l), -1);
  for (const l of out.input.purchases) month(l).bookItc = add(month(l).bookItc, h(l));
  // Table 5: nil-rated inward (Cut Bills to farmers).
  for (const l of out.input.nilRated?.lines ?? []) {
    const m = month(l);
    if (l.interState) m.nilInter = r2(m.nilInter + l.value);
    else m.nilIntra = r2(m.nilIntra + l.value);
  }
  const empty: ErpMonth = { liability: zero(), bookItc: zero(), taxable: 0, nilInter: 0, nilIntra: 0 };
  return { opening: r2(Number(out.input.openingItc || 0)), get: (p: string) => byPeriod.get(p) ?? empty };
}

/** GSTR-2B credit for one month (API import preferred over an uploaded JSON). */
export async function itcFrom2b(period: string): Promise<Heads | null> {
  return (await itcFrom2bDetail(period))?.claim ?? null;
}

export type BlockedRow = { supplierGstin: string; supplierName: string | null; invoiceNumber: string; invoiceDate: string; gst: number; note: string | null };

/**
 * 2B credit for one month, split: `claim` = what 3B claims (table 4(C)),
 * `blocked` = bills tagged Sec 17(5), to reverse in table 4(B)(1). The portal
 * pre-fills 4(A) with all of 2B, so `claim + blocked` = the portal's 4(A).
 */
export async function itcFrom2bDetail(period: string): Promise<{ claim: Heads; blocked: Heads; blockedRows: BlockedRow[] } | null> {
  const imports = await prisma.gstr2bImport.findMany({ where: { financialPeriod: period, importSource: { in: ['TAXPRO_API', 'JSON_UPLOAD'] } }, orderBy: { uploadedAt: 'desc' } });
  const pick = imports.find((i) => i.importSource === 'TAXPRO_API') ?? imports[0];
  if (!pick) return null;
  const rows = await prisma.gstr2bEntry.findMany({ where: { importId: pick.id, itcAvailable: true } });
  if (rows.length === 0) return null;
  const tags = await loadTags(rows.map((e) => e.supplierGstin));
  let claim = zero();
  let blocked = zero();
  const blockedRows: BlockedRow[] = [];
  for (const e of rows) {
    const h = { igst: Number(e.igst), cgst: Number(e.cgst), sgst: Number(e.sgst) };
    const sign = e.docType === 'CRN' ? -1 : 1;
    const tag = tags.get(tagKey(e.supplierGstin, e.invoiceNumber));
    if (tag?.category === 'BLOCKED') {
      blocked = add(blocked, h, sign);
      blockedRows.push({
        supplierGstin: e.supplierGstin,
        supplierName: e.supplierName,
        invoiceNumber: e.invoiceNumber,
        invoiceDate: e.invoiceDate.toISOString(),
        gst: r2(sign * (h.igst + h.cgst + h.sgst)),
        note: tag.note,
      });
    } else claim = add(claim, h, sign);
  }
  return { claim, blocked, blockedRows };
}

// ── Table 5 ─────────────────────────────────────────────────────────────────

type Table5ManualRow = { interState: unknown; intraState: unknown; note: string | null; updatedBy: string | null; updatedAt: Date } | null;

function table5Of(erp: ErpMonth, manual: Table5ManualRow) {
  const m = manual
    ? { interState: r2(Number(manual.interState)), intraState: r2(Number(manual.intraState)), note: manual.note, updatedBy: manual.updatedBy, updatedAt: manual.updatedAt.toISOString() }
    : null;
  return {
    books: { interState: erp.nilInter, intraState: erp.nilIntra },
    manual: m,
    interState: r2(erp.nilInter + (m?.interState ?? 0)),
    intraState: r2(erp.nilIntra + (m?.intraState ?? 0)),
  };
}

/**
 * Save the hand-typed table 5 amounts for a month (nil-rated purchases billed
 * outside the ERP). Both zero and no note = remove the entry.
 */
export async function saveTable5Manual(period: string, input: { interState?: unknown; intraState?: unknown; note?: unknown }, userName?: string | null) {
  const amt = (v: unknown, label: string) => {
    const n = v === undefined || v === null || v === '' ? 0 : Number(v);
    if (!Number.isFinite(n) || n < 0) throw new GstPortalError(`${label} must be a number of 0 or more.`);
    if (n > 1e11) throw new GstPortalError(`${label} is too large.`);
    return r2(n);
  };
  const interState = amt(input.interState, 'Inter-state value');
  const intraState = amt(input.intraState, 'Intra-state value');
  const note = typeof input.note === 'string' && input.note.trim() ? input.note.trim().slice(0, 500) : null;
  if (interState === 0 && intraState === 0 && !note) {
    await prisma.gstr3bTable5Manual.deleteMany({ where: { period } });
    return null;
  }
  return prisma.gstr3bTable5Manual.upsert({
    where: { period },
    create: { period, interState, intraState, note, updatedBy: userName ?? null },
    update: { interState, intraState, note, updatedBy: userName ?? null },
  });
}

// ── The month ───────────────────────────────────────────────────────────────

type ErpRange = Awaited<ReturnType<typeof erpRange>>;

/**
 * `opts.range`: an erpRange already read (it may run past `period`).
 * `opts.lite`: skip the invoice lists behind the pre-check (the filing
 * calendar only needs the money).
 */
export async function compute3b(period: string, now = new Date(), opts: { range?: Promise<ErpRange>; lite?: boolean } = {}) {
  const months = periodsBetween(GST_START_PERIOD, period);
  const noBills = { bills: [], unbooked: [] } as unknown as Awaited<ReturnType<typeof computeBills>>;
  const noSales = { docs: [] } as unknown as Awaited<ReturnType<typeof computeSalesCheck>>;
  const [cfg, range, itc2bByMonth, autoliabPull, retsumPull, ledgerPull, bills, sales, table5Manual] = await Promise.all([
    getGstHubConfig(),
    opts.range ?? erpRange(period),
    Promise.all(months.map((m) => itcFrom2bDetail(m))),
    latestPull('GSTR3B', 'AUTOLIAB', period),
    latestPull('GSTR3B', 'RETSUM', period),
    latestPull('LEDGER', 'BAL'),
    opts.lite ? noBills : computeBills(now),
    opts.lite ? noSales : computeSalesCheck(now),
    prisma.gstr3bTable5Manual.findUnique({ where: { period } }),
  ]);
  const portalAuto = (autoliabPull?.payload as any)?.parsed as ReturnType<typeof parse3b> | undefined;
  const portalSaved = (retsumPull?.payload as any)?.parsed as ReturnType<typeof parse3b> | undefined;
  const portalLiability = portalAuto?.liability ?? portalSaved?.liability ?? null;
  const portalItc = portalAuto?.itc ?? portalSaved?.itc ?? null;
  const ledger = ledgerPull ? (ledgerPull.payload as unknown as NonNullable<ReturnType<typeof parseLedgerBalance>>) : null;
  const erp = range.get(period);
  const detail2b = itc2bByMonth[itc2bByMonth.length - 1];
  const itc2b = detail2b?.claim ?? null;

  // Credit carried into this month, estimated from the books: start from the
  // credit brought into April 2026 (one lump, treated as IGST - the head that
  // can pay anything) and run every earlier month's return through the same
  // set-off, carrying what is left. Each month claims its 2B credit when a 2B
  // was downloaded, else its book credit.
  let carry: Heads = { igst: range.opening, cgst: 0, sgst: 0 };
  const history: { period: string; liability: number; itc: number; itcFrom: '2B' | 'BOOKS'; cash: number; carriedOut: number }[] = [];
  months.slice(0, -1).forEach((m, i) => {
    const em = range.get(m);
    const itc = itc2bByMonth[i]?.claim ?? em.bookItc;
    const so = smartSetOff(em.liability, add(carry, itc));
    carry = so.leftover;
    history.push({ period: m, liability: total(em.liability), itc: total(itc), itcFrom: itc2bByMonth[i] ? '2B' : 'BOOKS', cash: total(so.cash), carriedOut: total(carry) });
  });

  // ── Pre-check rows: three views of the same two numbers.
  const diffs = (a: Heads | null, b: Heads | null) =>
    a && b ? (['igst', 'cgst', 'sgst'] as const).filter((h) => Math.abs(a[h] - b[h]) > DIFF_THRESHOLD) : [];
  const liabilityDiff = diffs(erp.liability, portalLiability);
  const itcDiff = diffs(erp.bookItc, itc2b);

  // The invoices behind the gaps.
  const salesBehind = sales.docs
    .filter((d) => d.period === period && (d.status === 'NOT_ON_PORTAL' || d.status === 'MANUAL_ENTRY' || d.flags.some((f) => f !== 'BUYER_NOT_ACTIVE')))
    .map((d) => ({ number: d.number, partyName: d.partyName, gst: d.kind === 'CN' ? -d.gst : d.gst, why: d.flags.length ? d.flags.join(', ') : d.status }));
  const billsBehind = bills.bills
    .filter((b) => b.period === period && b.status !== 'FILED')
    .map((b) => ({ invoiceNumber: b.invoiceNumber, partyName: b.partyName, gst: b.gst, why: b.status }));
  const unbookedBehind = bills.unbooked
    .filter((u) => u.period === period && !isSettledTag(u.tag))
    .map((u) => ({ invoiceNumber: u.invoiceNumber, partyName: u.supplierName ?? u.gstin, gst: u.gst }));

  // ── What 3B will claim and pay.
  // Credit claimable this month = what is in 2B (the portal fills table 4 from
  // it); without a 2B the books are the only estimate.
  const itcThisMonth = itc2b ?? erp.bookItc;
  const liability = portalLiability ?? erp.liability;
  // Credit already in the ledger: the portal's figure when it was read for this
  // return (before filing), else the month-by-month estimate above.
  const ledgerFresh = !!ledgerPull && ledgerPull.period === period;
  const opening: Heads = ledgerFresh && ledger ? ledger.itc : carry;
  const credit = add(opening, itcThisMonth);
  const setoff = smartSetOff(liability, credit);
  const cashInLedger: Heads = ledgerFresh && ledger ? ledger.cash : zero();
  const deposit: Heads = {
    igst: r2(Math.max(0, setoff.cash.igst - cashInLedger.igst)),
    cgst: r2(Math.max(0, setoff.cash.cgst - cashInLedger.cgst)),
    sgst: r2(Math.max(0, setoff.cash.sgst - cashInLedger.sgst)),
  };
  const due = gstr3bDueDate(period);
  const cashTotal = total(setoff.cash);
  const daysLeft = Math.ceil((due.getTime() - now.getTime()) / 86_400_000);

  const warnings: string[] = [];
  if (!itc2b) warnings.push('GSTR-2B for this month is not downloaded: credit is the ERP\'s book figure, which can be more than the portal allows.');
  if (!portalLiability) warnings.push('The portal\'s own 3B figures are not downloaded: liability is the ERP\'s figure.');
  if (!ledgerFresh) warnings.push('The portal cash/credit balance was not read for this return: the credit carried in is the ERP\'s month-by-month estimate.');
  const noGstinBills = bills.bills.filter((b) => b.period === period && b.status === 'NO_GSTIN');
  if (noGstinBills.length) {
    warnings.push(
      `${noGstinBills.length} purchase bill(s) are from suppliers with no GSTIN in Parties, so the books count their credit as IGST. A supplier in Andhra Pradesh charges CGST + SGST instead, which changes the set-off. Add the GSTINs.`,
    );
  }
  if (itc2b && total(erp.bookItc) - total(itc2b) > DIFF_THRESHOLD) {
    warnings.push(`₹${Math.round(total(erp.bookItc) - total(itc2b)).toLocaleString('en-IN')} of credit in the books is not in 2B yet and can't be claimed this month.`);
  }

  return {
    period,
    due: due.toISOString(),
    daysLeft,
    session: sessionState(cfg),
    sources: {
      autoliab: autoliabPull?.createdAt.toISOString() ?? null,
      retsum: retsumPull?.createdAt.toISOString() ?? null,
      ledger: ledgerPull ? { at: ledgerPull.createdAt.toISOString(), period: ledgerPull.period, fresh: ledgerFresh } : null,
      has2b: !!itc2b,
    },
    precheck: {
      liability: { erp: erp.liability, portal: portalLiability, diff: liabilityDiff, taxableErp: erp.taxable, taxablePortal: portalAuto?.taxable ?? portalSaved?.taxable ?? null },
      itc: { erp: erp.bookItc, gstr2b: itc2b, portal: portalItc, diff: itcDiff },
      salesBehind,
      billsBehind,
      unbookedBehind,
    },
    forecast: {
      liability,
      opening,
      itcThisMonth,
      credit,
      setoff,
      cashNeeded: setoff.cash,
      cashInLedger,
      deposit,
      depositTotal: total(deposit),
      cashTotal,
      // Paying late: 18% a year on the cash part, plus ₹50 a day late fee (₹25 CGST + ₹25 SGST).
      lateCostPerDay: r2((cashTotal * 0.18) / 365 + 50),
    },
    // GSTR-3B table 5 "exempt, nil-rated and non-GST inward supplies":
    // Cut Bills from the books + amounts typed in by hand (old Tally bills).
    // interState/intraState are the totals to type on the portal.
    table5: table5Of(erp, table5Manual),
    // Table 4(B)(1): Sec 17(5) blocked credit, from 2B bills tagged BLOCKED.
    // Already left out of itcThisMonth; type this on the portal as a reversal.
    table4b1: { blocked: detail2b?.blocked ?? zero(), total: r2(total(detail2b?.blocked ?? zero())), rows: detail2b?.blockedRows ?? [] },
    warnings,
    history,
    openingApril: range.opening,
    approval: await prisma.gstr3bApproval.findFirst({ where: { period }, orderBy: { preparedAt: 'desc' } }),
    // Filed already (portal tracker, approval, or marked by hand)? Then the
    // cash above was paid with the return and nothing is late.
    filed: await prisma.gstFilingStatus
      .findUnique({ where: { returnType_period: { returnType: 'GSTR3B', period } } })
      .then((f) => (f ? { filedOn: f.filedOn.toISOString(), arn: f.arn, source: f.source, markedBy: f.markedBy } : null)),
  };
}

export type ThreeB = Awaited<ReturnType<typeof compute3b>>;

export function cashDigestText(x: ThreeB) {
  const label = `${x.period.slice(0, 2)}/${x.period.slice(2)}`;
  const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
  const parts = [`GSTR-3B ${label} due ${istCalendar(new Date(x.due)).day}th`];
  if (x.forecast.depositTotal > 0) {
    parts.push(
      `Deposit ${inr(x.forecast.depositTotal)} in cash (IGST ${inr(x.forecast.deposit.igst)}, CGST ${inr(x.forecast.deposit.cgst)}, SGST ${inr(x.forecast.deposit.sgst)})`,
    );
  } else parts.push('No cash to pay: credit covers the tax');
  parts.push(`Tax ${inr(total(x.forecast.liability))}, credit used ${inr(total(x.forecast.liability) - x.forecast.cashTotal)}`);
  if (x.warnings.length) parts.push(`Estimate: ${x.warnings.length} figure(s) from the books, not the portal`);
  return parts.join('. ') + '.';
}

// ── Approval ────────────────────────────────────────────────────────────────

export async function prepare3b(period: string, userName?: string | null) {
  const x = await compute3b(period);
  const figures = {
    liability: x.forecast.liability,
    itcThisMonth: x.forecast.itcThisMonth,
    opening: x.forecast.opening,
    setoff: x.forecast.setoff,
    cashNeeded: x.forecast.cashNeeded,
    deposit: x.forecast.deposit,
    depositTotal: x.forecast.depositTotal,
    table5: x.table5,
    sources: x.sources,
    warnings: x.warnings,
  };
  // A fresh preparation replaces any earlier one still waiting.
  await prisma.gstr3bApproval.updateMany({ where: { period, status: 'PREPARED' }, data: { status: 'REJECTED', note: 'Replaced by a newer preparation', decidedAt: new Date() } });
  return prisma.gstr3bApproval.create({ data: { period, figures: figures as any, preparedBy: userName ?? null } });
}

const OWNER_ROLES = new Set(['ADMIN', 'OWNER', 'DEVELOPER']);

export async function decide3b(id: string, decision: 'APPROVED' | 'REJECTED' | 'FILED', user: { name: string | null; role?: string | null }, extra: { note?: string; arn?: string } = {}) {
  const row = await prisma.gstr3bApproval.findUnique({ where: { id } });
  if (!row) throw new GstPortalError('Approval not found', undefined, 404);
  if (decision === 'FILED') {
    if (row.status !== 'APPROVED') throw new GstPortalError('Only an approved 3B can be marked as filed.');
    const filedAt = new Date();
    const arn = extra.arn?.trim() || null;
    // The filing calendar (phase D) reads this mark; a portal mark, if any, wins.
    const mark = { filedOn: filedAt, arn, source: 'APPROVAL', markedBy: user.name };
    const existing = await prisma.gstFilingStatus.findUnique({ where: { returnType_period: { returnType: 'GSTR3B', period: row.period } } });
    if (!existing) await prisma.gstFilingStatus.create({ data: { returnType: 'GSTR3B', period: row.period, ...mark } });
    else if (existing.source !== 'PORTAL') await prisma.gstFilingStatus.update({ where: { id: existing.id }, data: mark });
    return prisma.gstr3bApproval.update({ where: { id }, data: { status: 'FILED', filedAt, arn } });
  }
  if (row.status !== 'PREPARED') throw new GstPortalError(`This preparation is already ${row.status.toLowerCase()}.`);
  if (!OWNER_ROLES.has(String(user.role ?? ''))) throw new GstPortalError('Only an owner or admin can approve or reject the 3B.', 'FORBIDDEN', 403);
  return prisma.gstr3bApproval.update({
    where: { id },
    data: { status: decision, decidedBy: user.name, decidedAt: new Date(), note: extra.note?.trim() || null },
  });
}

export const _test = { total, add };

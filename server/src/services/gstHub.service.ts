import { prisma } from '../lib/prisma.js';
import { isSettledTag, loadTags, tagKey } from './gstr2bTag.service.js';
import { cached, isNow } from '../lib/computeCache.js';
import { logger } from '../lib/logger.js';
import { purchaseGst } from '../lib/calc.js';
import { istCalendar, istEndOfDay } from '../lib/istDate.js';
import { getCompanyProfileRow } from '../controllers/settings.controller.js';
import { computeSupplierBillLedger } from './purchaseDues.service.js';
import { Gstr2bReconciliationService as Recon, type ParsedGstr2bEntry } from './gstr2bReconciliation.service.js';
import { GstPortal, GstPortalError, getGstHubConfig } from './gstPortal.service.js';
import { matchBills, monthsChecked } from './gstBillMatch.js';
import { sendWhatsAppTemplate, resolveOwnerRecipients, fmtDateTime } from './whatsapp.service.js';

/**
 * GST Hub, phase A: protect the input tax credit RVP pays on purchases.
 *
 *  - every GST purchase bill (stock-in on a hasGst PO) gets a filing status
 *    from the GSTR-2B / 2A pulls, matched across ALL periods (a supplier who
 *    files late shows up in a later month's 2B);
 *  - unfiled bills drive the supplier WhatsApp chaser and the GST hold-back on
 *    Payments; the 180-day payment rule is watched from the FIFO dues ledger.
 *
 * Statutory purchase GST tracking in the ERP starts 1 Apr 2026 (see the GST
 * report), so bills before that are out of scope.
 */

export const GST_BILLS_START = new Date('2026-03-31T18:30:00.000Z'); // 1 Apr 2026 00:00 IST

/**
 * What the Hub *watches* (bill lists, chaser, hold-back, GSTR-1 check, filing
 * calendar, alarms) starts with November 2026: the owner settled the months
 * before that outside the ERP (decision 22-Dec-2026; November kept because
 * December's GSTR-1 needs November's 3B filed first). The money chains (3B
 * credit carry, GSTR-9 draft) still run from April 2026 so the figures are right.
 */
export const GST_WATCH_PERIOD = '112026';
export const GST_WATCH_FROM = new Date('2026-10-31T18:30:00.000Z'); // 1 Nov 2026 00:00 IST
const MONEY_TOLERANCE = 2;
const ITC_PAYMENT_LIMIT_DAYS = 180;

export type BillStatus =
  | 'FILED' // in a GSTR-2B
  | 'FILED_2A' // in GSTR-2A and the supplier has filed; will reach the next 2B
  | 'IN_2A_NOT_FILED' // supplier saved it on the portal but has not filed
  | 'MISSING' // checked, not found, and the supplier's GSTR-1 due date has passed
  | 'NOT_DUE' // not found yet, but the supplier still has time
  | 'NOT_CHECKED' // this month, or one after it, has not been pulled yet
  | 'NO_GSTIN'; // the party has no valid GSTIN in the ERP, so nothing can match

export type BillFlag = 'VALUE_MISMATCH' | 'TAX_MISMATCH' | 'INVOICE_NO_DIFFERS' | 'SPLIT_INVOICE' | 'GSTIN_DIFFERS' | 'LATER_PERIOD' | 'ITC_NOT_AVAILABLE';

export interface GstBill {
  stockInId: string;
  partyId: string;
  partyName: string;
  partyGstin: string | null;
  partyPhone: string | null;
  poNumber: string | null;
  invoiceNumber: string;
  invoiceDate: string; // arrival date - the ERP has no separate invoice date
  period: string; // MMYYYY
  gstr1Due: string;
  taxable: number;
  gst: number;
  total: number;
  status: BillStatus;
  flags: BillFlag[];
  matched?: {
    source: '2B' | '2A';
    period: string;
    invoiceNumber: string;
    gstin: string;
    taxable: number;
    gst: number;
    filingDate: string | null;
  };
  held: boolean;
  // 180-day payment rule
  unpaid: number;
  paidStatus: 'PAID' | 'PART' | 'UNPAID' | 'NOT_VERIFIED';
  ageDays: number;
  itcAtRisk: number; // GST share of the unpaid part
  ageStatus: 'OK' | 'WARN' | 'OVER_180' | null;
  // chaser
  reminders: number;
  lastReminderAt: string | null;
}

const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const r2 = (n: number) => Math.round(n * 100) / 100;

export function periodOf(d: Date): string {
  const { year, month } = istCalendar(d);
  return `${String(month).padStart(2, '0')}${year}`;
}

/** MMYYYY -> sortable YYYYMM number. */
export function periodKey(p: string): number {
  return Number(p.slice(2)) * 100 + Number(p.slice(0, 2));
}

/** The 11th of the month after the bill: when the supplier's GSTR-1 is due. */
export function gstr1DueDate(d: Date): Date {
  const { year, month } = istCalendar(d);
  return istEndOfDay(year, month + 1, 11);
}

export function previousPeriod(now = new Date()): string {
  const { year, month } = istCalendar(now);
  const m = month === 1 ? 12 : month - 1;
  const y = month === 1 ? year - 1 : year;
  return `${String(m).padStart(2, '0')}${y}`;
}

export function validPeriod(raw: unknown): string {
  const p = String(raw ?? '').replace(/\D/g, '');
  if (p.length !== 6 || Number(p.slice(0, 2)) < 1 || Number(p.slice(0, 2)) > 12) {
    throw new GstPortalError('Return period must be MMYYYY, e.g. 112026 for November 2026.');
  }
  return p;
}

/** GSTR-2A B2B as the Taxpayer API returns it (`itms[].itm_det` with iamt/camt/samt). */
export function parseGstr2aB2b(payload: any): ParsedGstr2bEntry[] {
  const raw = payload?.data ?? payload;
  const list = Array.isArray(raw?.b2b) ? raw.b2b : [];
  const out: ParsedGstr2bEntry[] = [];
  for (const sup of list) {
    const ctin = Recon.normalizeGstin(sup.ctin || '');
    const filed = String(sup.cfs ?? '').toUpperCase() === 'Y';
    const filingDate = sup.fldtr1 ? Recon.parseGstDate(sup.fldtr1) : null;
    for (const inv of Array.isArray(sup.inv) ? sup.inv : []) {
      const inum = String(inv.inum || '').trim();
      if (!ctin || !inum) continue;
      let taxableValue = 0, igst = 0, cgst = 0, sgst = 0, cess = 0;
      for (const it of Array.isArray(inv.itms) ? inv.itms : []) {
        const d = it.itm_det ?? it;
        taxableValue += Number(d.txval || 0);
        igst += Number(d.iamt ?? d.igst ?? 0);
        cgst += Number(d.camt ?? d.cgst ?? 0);
        sgst += Number(d.samt ?? d.sgst ?? 0);
        cess += Number(d.csamt ?? d.cess ?? 0);
      }
      out.push({
        supplierGstin: ctin,
        supplierName: String(sup.trdnm || ctin),
        docType: 'INV',
        invoiceNumber: inum,
        invoiceDate: Recon.parseGstDate(inv.idt),
        taxableValue: r2(taxableValue),
        igst: r2(igst),
        cgst: r2(cgst),
        sgst: r2(sgst),
        cess: r2(cess),
        totalAmount: Number(inv.val) || r2(taxableValue + igst + cgst + sgst + cess),
        itcAvailable: true,
        filingDate,
        sourceSection: 'B2B',
        supplierFiled: filed,
      });
    }
  }
  return out;
}

interface PortalDoc {
  id: string;
  source: '2B' | '2A';
  period: string;
  gstin: string;
  invoiceNumber: string;
  taxable: number;
  gst: number;
  itcAvailable: boolean;
  supplierFiled: boolean | null;
  filingDate: Date | null;
  supplierName: string | null;
  invoiceDate: Date;
}

async function loadPortalDocs() {
  const rows = await prisma.gstr2bEntry.findMany({
    where: { docType: 'INV', import: { importSource: { in: ['TAXPRO_API', 'JSON_UPLOAD', 'TAXPRO_2A'] } } },
    include: { import: { select: { financialPeriod: true, importSource: true } } },
  });
  // Per period keep one 2B import (API over JSON), as the reconciliation does.
  const apiPeriods = new Set(rows.filter((r) => r.import.importSource === 'TAXPRO_API').map((r) => r.import.financialPeriod));
  const docs: PortalDoc[] = [];
  for (const r of rows) {
    const src = r.import.importSource;
    if (src === 'JSON_UPLOAD' && apiPeriods.has(r.import.financialPeriod)) continue;
    docs.push({
      id: r.id,
      source: src === 'TAXPRO_2A' ? '2A' : '2B',
      period: r.import.financialPeriod,
      gstin: Recon.normalizeGstin(r.supplierGstin),
      invoiceNumber: r.invoiceNumber,
      taxable: Number(r.taxableValue),
      gst: r2(Number(r.igst) + Number(r.cgst) + Number(r.sgst)),
      itcAvailable: r.itcAvailable,
      supplierFiled: r.supplierFiled,
      filingDate: r.filingDate,
      supplierName: r.supplierName,
      invoiceDate: r.invoiceDate,
    });
  }
  const periods2b = new Set(docs.filter((d) => d.source === '2B').map((d) => d.period));
  const periods2a = new Set(docs.filter((d) => d.source === '2A').map((d) => d.period));
  // A month only counts as "checked" when its pull actually returned invoices:
  // the pre-Hub TaxPro sync stored empty 2B imports when the call silently
  // failed, and treating those as checked would flag every bill as missing.
  return { docs, periods2b, periods2a };
}

/** One bill can be two or three supplier invoices: show them as one, as good as the weakest. */
function combineDocs(docs: PortalDoc[]) {
  const last = [...docs].sort((a, b) => periodKey(b.period) - periodKey(a.period))[0];
  return {
    ...last,
    source: docs.some((d) => d.source === '2A') ? ('2A' as const) : ('2B' as const),
    invoiceNumber: docs.map((d) => d.invoiceNumber).join(' + '),
    taxable: r2(docs.reduce((a, d) => a + d.taxable, 0)),
    gst: r2(docs.reduce((a, d) => a + d.gst, 0)),
    itcAvailable: docs.every((d) => d.itcAvailable),
    supplierFiled: docs.some((d) => d.supplierFiled === false) ? false : last.supplierFiled,
  };
}

/** Cached for a minute (cleared by any write; see lib/computeCache.ts) when asked about the present. */
export function computeBills(now?: Date): ReturnType<typeof computeBillsFresh> {
  return isNow(now) ? cached('gst:bills', () => computeBillsFresh(new Date())) : computeBillsFresh(now);
}

async function computeBillsFresh(now = new Date()) {
  const [cfg, stockIns, portal, ledger, reminders] = await Promise.all([
    getGstHubConfig(),
    prisma.stockIn.findMany({
      where: { arrivalDate: { gte: GST_WATCH_FROM }, purchaseOrder: { hasGst: true } },
      select: {
        id: true,
        arrivalDate: true,
        invoiceNumber: true,
        billingWeightKg: true,
        billingRatePerKg: true,
        purchase: { select: { verification: { select: { id: true } } } },
        purchaseOrder: {
          select: {
            poNumber: true,
            pricePerKg: true,
            party: { select: { id: true, name: true, gstin: true, phone: true, phone2: true } },
          },
        },
      },
      orderBy: { arrivalDate: 'asc' },
    }),
    loadPortalDocs(),
    computeSupplierBillLedger(),
    prisma.gstSupplierReminder.findMany({
      where: { status: { in: ['SENT', 'MANUAL'] } },
      select: { stockInId: true, createdAt: true },
    }),
  ]);

  const remindersBy = new Map<string, { n: number; last: Date }>();
  for (const r of reminders) {
    const cur = remindersBy.get(r.stockInId);
    if (!cur) remindersBy.set(r.stockInId, { n: 1, last: r.createdAt });
    else {
      cur.n += 1;
      if (r.createdAt > cur.last) cur.last = r.createdAt;
    }
  }

  const pulled = new Set([...portal.periods2b, ...portal.periods2a]);
  const gstOf = (s: (typeof stockIns)[number]) =>
    purchaseGst({
      hasGst: true,
      billingWeightKg: s.billingWeightKg,
      pricePerKg: s.purchaseOrder.pricePerKg,
      billingRatePerKg: s.billingRatePerKg,
    });
  const { matches, used } = matchBills(
    stockIns.map((s) => {
      const { taxableValue, amount } = gstOf(s);
      const gstin = Recon.normalizeGstin(s.purchaseOrder.party.gstin || '');
      return { id: s.id, gstin, validGstin: GSTIN_RE.test(gstin), invoiceNumber: s.invoiceNumber, date: s.arrivalDate, taxable: taxableValue, gst: amount };
    }),
    portal.docs,
  );

  const bills: GstBill[] = [];
  for (const s of stockIns) {
    const party = s.purchaseOrder.party;
    const { taxableValue, amount: gst } = gstOf(s);
    const gstin = Recon.normalizeGstin(party.gstin || '');
    const validGstin = GSTIN_RE.test(gstin);
    const period = periodOf(s.arrivalDate);
    const due = gstr1DueDate(s.arrivalDate);
    const found = matches.get(s.id);
    const flags: BillFlag[] = [...(found?.flags ?? [])];
    let status: BillStatus;
    const match = found ? combineDocs(found.docs) : undefined;

    if (match) {
      if (match.source === '2B') status = 'FILED';
      else status = match.supplierFiled === false ? 'IN_2A_NOT_FILED' : 'FILED_2A';
      if (Math.abs(match.taxable - taxableValue) > MONEY_TOLERANCE) flags.push('VALUE_MISMATCH');
      else if (Math.abs(match.gst - gst) > MONEY_TOLERANCE) flags.push('TAX_MISMATCH');
      if (match.source === '2B' && periodKey(match.period) > periodKey(period)) flags.push('LATER_PERIOD');
      if (!match.itcAvailable) flags.push('ITC_NOT_AVAILABLE');
    } else if (!validGstin) {
      status = 'NO_GSTIN';
    } else if (monthsChecked(period, pulled)) {
      status = now > due ? 'MISSING' : 'NOT_DUE';
    } else {
      status = now > due ? 'NOT_CHECKED' : 'NOT_DUE';
    }

    const held =
      cfg.holdbackEnabled &&
      (status === 'MISSING' || status === 'IN_2A_NOT_FILED' || (cfg.holdbackMode === 'ALL' && status === 'NOT_DUE'));

    const total = r2(taxableValue + gst);
    const verified = !!s.purchase?.verification;
    const led = ledger.bills.get(s.id);
    const unpaid = verified && led ? led.remaining : total;
    const paidStatus: GstBill['paidStatus'] = !verified
      ? 'NOT_VERIFIED'
      : unpaid <= 1
      ? 'PAID'
      : led && unpaid < led.amount - 1
      ? 'PART'
      : 'UNPAID';
    const ageDays = Math.floor((now.getTime() - s.arrivalDate.getTime()) / 86_400_000);
    const billAmount = verified && led ? led.amount : total;
    const itcAtRisk = unpaid > 1 && billAmount > 0 ? r2(gst * Math.min(1, unpaid / billAmount)) : 0;
    const ageStatus: GstBill['ageStatus'] =
      unpaid <= 1 ? null : ageDays > ITC_PAYMENT_LIMIT_DAYS ? 'OVER_180' : ageDays >= cfg.itcAgeWarnDays ? 'WARN' : 'OK';

    const rem = remindersBy.get(s.id);
    bills.push({
      stockInId: s.id,
      partyId: party.id,
      partyName: party.name,
      partyGstin: party.gstin || null,
      partyPhone: party.phone || party.phone2 || null,
      poNumber: s.purchaseOrder.poNumber,
      invoiceNumber: s.invoiceNumber,
      invoiceDate: s.arrivalDate.toISOString(),
      period,
      gstr1Due: due.toISOString(),
      taxable: taxableValue,
      gst,
      total,
      status,
      flags,
      matched: match
        ? {
            source: match.source,
            period: match.period,
            invoiceNumber: match.invoiceNumber,
            gstin: match.gstin,
            taxable: match.taxable,
            gst: match.gst,
            filingDate: match.filingDate?.toISOString() ?? null,
          }
        : undefined,
      held,
      unpaid: Math.round(unpaid),
      paidStatus,
      ageDays,
      itcAtRisk,
      ageStatus,
      reminders: rem?.n ?? 0,
      lastReminderAt: rem?.last.toISOString() ?? null,
    });
  }

  // 2B invoices with no bill in the ERP: credit RVP could claim but hasn't booked.
  // Only from the watch window on: months before November 2026 were settled
  // outside the ERP, so their 2B lines are noise here.
  const watchKey = periodKey(GST_WATCH_PERIOD);
  const unbookedDocs = portal.docs.filter((d) => d.source === '2B' && !used.has(d.id) && periodKey(d.period) >= watchKey);
  // Machinery, travel, services...: tagged so they stop reading as "to book".
  const tags = await loadTags(unbookedDocs.map((d) => d.gstin));
  const unbooked = unbookedDocs
    .map((d) => ({
      tag: tags.get(tagKey(d.gstin, d.invoiceNumber)) ?? null,
      id: d.id,
      period: d.period,
      gstin: d.gstin,
      supplierName: d.supplierName,
      invoiceNumber: d.invoiceNumber,
      invoiceDate: d.invoiceDate.toISOString(),
      taxable: d.taxable,
      gst: d.gst,
    }));

  return {
    bills,
    unbooked,
    outstandingByParty: ledger.outstandingByParty,
    periods2b: [...portal.periods2b].sort((a, b) => periodKey(b) - periodKey(a)),
    periods2a: [...portal.periods2a].sort((a, b) => periodKey(b) - periodKey(a)),
    config: cfg,
  };
}

export type BillsResult = Awaited<ReturnType<typeof computeBills>>;

/** GST hold-back per supplier: GST on unfiled bills, capped at what RVP still owes them. */
export function holdbackByParty(res: BillsResult) {
  const map = new Map<string, { partyId: string; partyName: string; heldGst: number; outstanding: number; hold: number; bills: GstBill[] }>();
  for (const b of res.bills) {
    if (!b.held) continue;
    const cur =
      map.get(b.partyId) ??
      { partyId: b.partyId, partyName: b.partyName, heldGst: 0, outstanding: res.outstandingByParty.get(b.partyId) ?? 0, hold: 0, bills: [] };
    cur.heldGst = r2(cur.heldGst + b.gst);
    cur.bills.push(b);
    map.set(b.partyId, cur);
  }
  for (const v of map.values()) v.hold = Math.round(Math.min(v.heldGst, Math.max(0, v.outstanding)));
  return [...map.values()].sort((a, b) => b.heldGst - a.heldGst);
}

export function summarize(res: BillsResult) {
  const count = (pred: (b: GstBill) => boolean) => res.bills.filter(pred);
  const sum = (bs: GstBill[], f: (b: GstBill) => number) => r2(bs.reduce((a, b) => a + f(b), 0));
  const filed = count((b) => b.status === 'FILED' || b.status === 'FILED_2A');
  const missing = count((b) => b.status === 'MISSING' || b.status === 'IN_2A_NOT_FILED');
  const notDue = count((b) => b.status === 'NOT_DUE');
  const notChecked = count((b) => b.status === 'NOT_CHECKED');
  const noGstin = count((b) => b.status === 'NO_GSTIN');
  const flagged = count((b) => b.flags.length > 0);
  const warn = count((b) => b.ageStatus === 'WARN');
  const over = count((b) => b.ageStatus === 'OVER_180');
  const holds = holdbackByParty(res);
  const openUnbooked = res.unbooked.filter((u) => !isSettledTag(u.tag)).length;
  return {
    totalBills: res.bills.length,
    totalGst: sum(res.bills, (b) => b.gst),
    filed: { count: filed.length, gst: sum(filed, (b) => b.gst) },
    missing: { count: missing.length, gst: sum(missing, (b) => b.gst) },
    notDue: { count: notDue.length, gst: sum(notDue, (b) => b.gst) },
    notChecked: { count: notChecked.length, gst: sum(notChecked, (b) => b.gst) },
    noGstin: { count: noGstin.length, gst: sum(noGstin, (b) => b.gst), parties: [...new Set(noGstin.map((b) => b.partyName))] },
    mismatches: { count: flagged.length + openUnbooked, unbooked: openUnbooked, tagged: res.unbooked.length - openUnbooked },
    holdback: { parties: holds.length, amount: holds.reduce((a, h) => a + h.hold, 0) },
    itcAge: { warn: warn.length, over180: over.length, atRisk: sum([...warn, ...over], (b) => b.itcAtRisk) },
    periods2b: res.periods2b,
    periods2a: res.periods2a,
  };
}

// ── Pulls ────────────────────────────────────────────────────────────────────

export async function sync2b(period: string, userName?: string | null) {
  const { mode, pages } = await GstPortal.getGstr2b(period, userName);
  const entries = pages.flatMap((p) => Recon.parseGstr2bJson(p).entries);
  const itc = r2(entries.reduce((a, e) => a + (e.docType === 'CRN' ? -1 : 1) * (e.igst + e.cgst + e.sgst), 0));
  if (mode === 'SANDBOX') {
    // Sandbox data belongs to TaxPro's test GSTIN - never mix it into RVP's books.
    return { mode, saved: false, period, invoices: entries.length, itc, sample: entries.slice(0, 15) };
  }
  await Recon.saveGstr2bImport(period, 'TAXPRO_API', entries);
  return { mode, saved: true, period, invoices: entries.length, itc };
}

export async function sync2a(period: string, userName?: string | null) {
  const { mode, data } = await GstPortal.getGstr2aB2b(period, userName);
  const entries = parseGstr2aB2b(data);
  const itc = r2(entries.reduce((a, e) => a + e.igst + e.cgst + e.sgst, 0));
  const notFiled = entries.filter((e) => e.supplierFiled === false).length;
  if (mode === 'SANDBOX') {
    return { mode, saved: false, period, invoices: entries.length, itc, notFiled, sample: entries.slice(0, 15) };
  }
  await Recon.saveGstr2bImport(period, 'TAXPRO_2A', entries);
  return { mode, saved: true, period, invoices: entries.length, itc, notFiled };
}

// ── Supplier chaser ──────────────────────────────────────────────────────────

const fmtInr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
const fmtD = (iso: string) => {
  const { year, month, day } = istCalendar(new Date(iso));
  return `${String(day).padStart(2, '0')}-${String(month).padStart(2, '0')}-${year}`;
};

export function chaserGroups(res: BillsResult) {
  const groups = new Map<string, { partyId: string; partyName: string; phone: string | null; gstin: string | null; bills: GstBill[] }>();
  for (const b of res.bills) {
    if (b.status !== 'MISSING' && b.status !== 'IN_2A_NOT_FILED') continue;
    const g = groups.get(b.partyId) ?? { partyId: b.partyId, partyName: b.partyName, phone: b.partyPhone, gstin: b.partyGstin, bills: [] };
    g.bills.push(b);
    groups.set(b.partyId, g);
  }
  return [...groups.values()].map((g) => {
    const lastAt = g.bills.reduce<string | null>((m, b) => (b.lastReminderAt && (!m || b.lastReminderAt > m) ? b.lastReminderAt : m), null);
    return { ...g, gst: r2(g.bills.reduce((a, b) => a + b.gst, 0)), lastReminderAt: lastAt, reminders: Math.max(0, ...g.bills.map((b) => b.reminders)) };
  });
}

export function chaserVariables(g: ReturnType<typeof chaserGroups>[number], companyGstin: string) {
  const list = g.bills.map((b) => `${b.invoiceNumber} dt ${fmtD(b.invoiceDate)} (GST ${fmtInr(b.gst)})`).join('; ');
  return [g.partyName, String(g.bills.length), list, fmtInr(g.gst), companyGstin];
}

export function chaserText(g: ReturnType<typeof chaserGroups>[number], companyGstin: string) {
  const [name, n, list, gst, ours] = chaserVariables(g, companyGstin);
  return (
    `Dear ${name},\n\n` +
    `Our GST check shows ${n} of your invoice(s) to RVP Industries are not in our GSTR-2B yet:\n${list.split('; ').map((l) => `• ${l}`).join('\n')}\n\n` +
    `GST involved: ${gst}. Please file or correct your GSTR-1 against our GSTIN ${ours} so the credit reaches us. ` +
    `The GST part of your payment is held until the invoice appears.\n\nThank you,\nAccounts - RVP Industries`
  );
}

export async function runChaser(opts: { partyIds?: string[]; force?: boolean; userName?: string | null } = {}) {
  const res = await computeBills();
  const cfg = res.config;
  const company = await getCompanyProfileRow();
  const ours = company.gstin || '';
  const cutoff = Date.now() - cfg.chaserIntervalDays * 86_400_000;
  const results: Array<{ partyName: string; bills: number; status: string; error?: string }> = [];
  for (const g of chaserGroups(res)) {
    if (opts.partyIds && !opts.partyIds.includes(g.partyId)) continue;
    if (!opts.force && g.lastReminderAt && new Date(g.lastReminderAt).getTime() > cutoff) continue;
    if (!g.phone) {
      results.push({ partyName: g.partyName, bills: g.bills.length, status: 'NO_PHONE' });
      continue;
    }
    const sent = await sendWhatsAppTemplate({
      templateKey: 'GST_ITC_REMINDER',
      to: g.phone,
      variables: chaserVariables(g, ours),
      relatedType: 'GST_ITC_REMINDER',
      relatedId: g.partyId,
    });
    const status = sent.ok ? 'SENT' : sent.skipped ? 'SKIPPED' : 'FAILED';
    await prisma.gstSupplierReminder.createMany({
      data: g.bills.map((b) => ({
        stockInId: b.stockInId,
        partyId: g.partyId,
        invoiceNumber: b.invoiceNumber,
        gstAmount: b.gst,
        channel: 'AUTO',
        status,
        error: sent.error?.slice(0, 300) ?? null,
        sentByName: opts.userName ?? null,
      })),
    });
    results.push({ partyName: g.partyName, bills: g.bills.length, status, error: sent.error });
  }
  return results;
}

export async function recordManualReminder(partyId: string, userName?: string | null) {
  const res = await computeBills();
  const g = chaserGroups(res).find((x) => x.partyId === partyId);
  if (!g) throw new GstPortalError('This supplier has no missing GST bills to chase.');
  await prisma.gstSupplierReminder.createMany({
    data: g.bills.map((b) => ({
      stockInId: b.stockInId,
      partyId,
      invoiceNumber: b.invoiceNumber,
      gstAmount: b.gst,
      channel: 'MANUAL',
      status: 'MANUAL',
      sentByName: userName ?? null,
    })),
  });
  return { ok: true, bills: g.bills.length };
}

// ── Supplier health ──────────────────────────────────────────────────────────

export function fyOf(d: Date): string {
  const { year, month } = istCalendar(d);
  const s = month >= 4 ? year : year - 1;
  return `${s}-${String((s + 1) % 100).padStart(2, '0')}`;
}

/** Return periods of the FY whose GSTR-1 (11th) and 3B (20th) are already due. */
export function duePeriods(fy: string, now: Date): string[] {
  const start = Number(fy.slice(0, 4));
  const out: string[] = [];
  for (let i = 0; i < 12; i++) {
    const m = ((3 + i) % 12) + 1;
    const y = m >= 4 ? start : start + 1;
    if (istEndOfDay(y, m + 1, 20) < now) out.push(`${String(m).padStart(2, '0')}${y}`);
  }
  return out;
}

/**
 * Portal check of any party's GSTIN (supplier or buyer): registration status
 * (1 call) and, unless statusOnly, this FY's return filings (1 more call).
 * Cached per party in GstSupplierHealth.
 */
export async function checkSupplier(partyId: string, userName?: string | null, opts: { statusOnly?: boolean } = {}) {
  const party = await prisma.party.findUnique({ where: { id: partyId }, select: { id: true, gstin: true, name: true } });
  if (!party) throw new GstPortalError('Party not found', undefined, 404);
  const gstin = Recon.normalizeGstin(party.gstin || '');
  if (!GSTIN_RE.test(gstin)) throw new GstPortalError(`${party.name} has no valid GSTIN in Parties. Add it first.`);
  const now = new Date();
  const fy = fyOf(now);
  const tp = await GstPortal.searchTaxpayer(gstin, userName);
  if (opts.statusOnly) {
    const reg = {
      gstin,
      legalName: tp?.lgnm ?? null,
      tradeName: tp?.tradeNam ?? null,
      registration: tp?.sts ?? null,
      cancelledOn: tp?.cxdt || null,
      checkedAt: now,
    };
    return prisma.gstSupplierHealth.upsert({ where: { partyId }, create: { partyId, ...reg }, update: reg });
  }
  const track = await GstPortal.trackReturns(gstin, fy, userName);
  const list: any[] = Array.isArray(track?.EFiledlist) ? track.EFiledlist : Array.isArray(track?.efiledlist) ? track.efiledlist : [];
  const filings = list.map((f) => ({
    type: String(f.rtntype || f.ret_typ || '').toUpperCase(),
    period: String(f.ret_prd || ''),
    filedOn: f.dof || null,
    status: f.status || null,
  }));
  const due = duePeriods(fy, now);
  const filedSet = (t: string) => new Set(filings.filter((f) => f.type === t && /filed/i.test(String(f.status ?? 'Filed'))).map((f) => f.period));
  const g1 = filedSet('GSTR1');
  const g3 = filedSet('GSTR3B');
  const last = (s: Set<string>) => [...s].sort((a, b) => periodKey(b) - periodKey(a))[0] ?? null;
  const data = {
    gstin,
    legalName: tp?.lgnm ?? null,
    tradeName: tp?.tradeNam ?? null,
    registration: tp?.sts ?? null,
    cancelledOn: tp?.cxdt || null,
    lastGstr1Period: last(g1),
    lastGstr3bPeriod: last(g3),
    gstr1Filed12: due.filter((p) => g1.has(p)).length,
    gstr3bFiled12: due.filter((p) => g3.has(p)).length,
    periodsChecked: due.length,
    filings: filings as any,
    checkedAt: now,
  };
  return prisma.gstSupplierHealth.upsert({ where: { partyId }, create: { partyId, ...data }, update: data });
}

export async function supplierHealthList() {
  const res = await computeBills();
  const cache = await prisma.gstSupplierHealth.findMany();
  const byParty = new Map(cache.map((c) => [c.partyId, c]));
  const agg = new Map<string, { partyId: string; partyName: string; gstin: string | null; phone: string | null; bills: number; gst: number; filed: number; late: number; missing: number; flagged: number }>();
  for (const b of res.bills) {
    const a = agg.get(b.partyId) ?? { partyId: b.partyId, partyName: b.partyName, gstin: b.partyGstin, phone: b.partyPhone, bills: 0, gst: 0, filed: 0, late: 0, missing: 0, flagged: 0 };
    a.bills += 1;
    a.gst = r2(a.gst + b.gst);
    if (b.status === 'FILED' || b.status === 'FILED_2A') a.filed += 1;
    if (b.flags.includes('LATER_PERIOD')) a.late += 1;
    if (b.status === 'MISSING' || b.status === 'IN_2A_NOT_FILED') a.missing += 1;
    if (b.flags.some((f) => f !== 'LATER_PERIOD')) a.flagged += 1;
    agg.set(b.partyId, a);
  }
  return [...agg.values()]
    .map((a) => {
      const h = byParty.get(a.partyId);
      const validGstin = GSTIN_RE.test(Recon.normalizeGstin(a.gstin || ''));
      let score: number | null = null;
      const reasons: string[] = [];
      if (validGstin) {
        score = 100;
        if (h?.registration && !/^active/i.test(h.registration)) {
          score -= 50;
          reasons.push(`GST registration ${h.registration}`);
        }
        if (a.missing) {
          score -= Math.min(30, a.missing * 10);
          reasons.push(`${a.missing} bill(s) missing in 2B`);
        }
        if (a.late) {
          score -= Math.min(15, a.late * 5);
          reasons.push(`${a.late} bill(s) filed late`);
        }
        if (h && h.periodsChecked > 0) {
          const gap3b = h.periodsChecked - h.gstr3bFiled12;
          if (gap3b > 0) {
            score -= Math.min(25, gap3b * 5);
            reasons.push(`${gap3b} GSTR-3B not filed this year`);
          }
        }
        score = Math.max(0, score);
      } else reasons.push('No GSTIN in Parties');
      const grade = score == null ? null : score >= 85 ? 'A' : score >= 65 ? 'B' : score >= 40 ? 'C' : 'D';
      return { ...a, validGstin, score, grade, reasons, health: h ?? null };
    })
    // Worst first; among equals (e.g. all the no-GSTIN suppliers) the most GST first.
    .sort((x, y) => (x.score ?? -1) - (y.score ?? -1) || y.gst - x.gst);
}

// ── Owner alerts ─────────────────────────────────────────────────────────────

/** Internal alert to the owners on the approved inbound_erp_alert template (title, time, body). */
export async function notifyOwners(title: string, body: string) {
  try {
    const owners = await resolveOwnerRecipients();
    for (const o of owners) {
      await sendWhatsAppTemplate({
        templateKey: 'INBOUND_MESSAGE',
        to: o.phone,
        variables: [title, fmtDateTime(new Date()), body],
        relatedType: 'GST_HUB',
      });
    }
  } catch (err) {
    logger.error('[gst-hub] owner alert failed', err);
  }
}

export function digestText(sum: ReturnType<typeof summarize>) {
  const parts = [
    `Bills missing in GSTR-2B: ${sum.missing.count} (GST ${fmtInr(sum.missing.gst)})`,
    `GST on hold from suppliers: ${fmtInr(sum.holdback.amount)}`,
  ];
  if (sum.itcAge.over180) parts.push(`${sum.itcAge.over180} bill(s) unpaid over 180 days - credit must be reversed`);
  if (sum.itcAge.warn) parts.push(`${sum.itcAge.warn} bill(s) near the 180-day payment limit`);
  if (sum.noGstin.count) parts.push(`${sum.noGstin.count} bill(s) from suppliers with no GSTIN in Parties`);
  return parts.join('. ');
}


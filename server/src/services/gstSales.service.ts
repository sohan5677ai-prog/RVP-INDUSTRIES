import { prisma } from '../lib/prisma.js';
import { cached, isNow } from '../lib/computeCache.js';
import { checkGstin, normalizeGstin } from '../lib/gstin.js';
import { Gstr2bReconciliationService as Recon } from './gstr2bReconciliation.service.js';
import { GstPortal, GstPortalError, getGstHubConfig } from './gstPortal.service.js';
import { GST_WATCH_FROM, gstr1DueDate, periodKey, periodOf } from './gstHub.service.js';

/**
 * GST Hub, phase B: the sales side.
 *
 *  - GSTR-1 check: every sale invoice and credit/debit note since 1 Apr 2026
 *    gets the checks that can be done for free from the books (no e-invoice,
 *    e-invoice cancelled, bad buyer GSTIN, odd GST rate, numbering gaps) and,
 *    once a month's GSTR-1 has been pulled from the portal, a line-by-line
 *    comparison with what the portal holds (e-invoices land there by
 *    themselves; invoices without an IRN have to be typed in).
 *  - Buyer GSTIN guard and buyer filing check, from the same party-level
 *    portal cache the supplier health score uses (GstSupplierHealth).
 */

const MONEY_TOLERANCE = 2;
const r2 = (n: number) => Math.round(n * 100) / 100;
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);

export type SaleDocKind = 'INV' | 'CN' | 'DN';
/** The GSTR-1 table a document belongs in. Only B2B and CDNR can be compared line by line. */
export type Gstr1Section = 'B2B' | 'CDNR' | 'B2C' | 'NIL';
export type SaleDocStatus =
  | 'ON_PORTAL' // found in the pulled GSTR-1
  | 'NOT_ON_PORTAL' // the month was pulled and this document isn't there
  | 'AUTO_EXPECTED' // has an e-invoice, should be on the portal by itself; month not pulled yet
  | 'MANUAL_ENTRY' // no e-invoice: someone has to type it into GSTR-1
  | 'OTHER_TABLE'; // exempt / unregistered: reported as a total, not invoice by invoice
export type SaleFlag =
  | 'NO_IRN'
  | 'IRN_CANCELLED'
  | 'BAD_GSTIN'
  | 'GSTIN_TYPO'
  | 'GST_RATE'
  | 'VALUE_DIFFERS'
  | 'TAX_DIFFERS'
  | 'GSTIN_DIFFERS'
  | 'DATE_DIFFERS'
  | 'BUYER_NOT_ACTIVE';

export interface PortalSaleDoc {
  kind: SaleDocKind;
  ctin: string;
  number: string;
  date: string | null;
  period: string;
  value: number;
  taxable: number;
  tax: number;
  irn: string | null;
  source: string | null; // 'e-Invoice' when auto-populated from the IRP
}

export interface SaleDoc {
  id: string;
  kind: SaleDocKind;
  number: string;
  date: string;
  period: string;
  gstr1Due: string;
  series: string;
  partyId: string;
  partyName: string;
  gstin: string | null;
  product: string | null;
  taxable: number;
  gst: number;
  total: number;
  irnStatus: string | null;
  /** Has a live (not cancelled) e-invoice: the portal fills it into GSTR-1 by itself. */
  irnLive: boolean;
  /** Sold without GST (gstExempt order, or a zero-tax note). */
  exempt: boolean;
  /** Kilograms, for the HSN summary (0 when a note carries no quantity). */
  qtyKg: number;
  section: Gstr1Section;
  status: SaleDocStatus;
  flags: SaleFlag[];
  portal: (PortalSaleDoc & { pulledAt: string }) | null;
}

export interface NumberingRow {
  series: string;
  fy: string;
  from: number;
  to: number;
  issued: number;
  voided: number[];
  gaps: number[];
}

const invNorm = (n: string) => Recon.normalizeInvoiceNumber(n);

function sumItems(doc: any) {
  let taxable = 0;
  let tax = 0;
  for (const it of arr(doc?.itms)) {
    const d = it?.itm_det ?? it ?? {};
    taxable += Number(d.txval || 0);
    tax += Number(d.iamt || 0) + Number(d.camt || 0) + Number(d.samt || 0) + Number(d.csamt || 0);
  }
  return { taxable: r2(taxable), tax: r2(tax) };
}

function parseDate(raw: unknown): Date | null {
  if (!raw) return null;
  const d = Recon.parseGstDate(String(raw));
  return isNaN(d.getTime()) ? null : d;
}

/** RVP's GSTR-1 B2B or CDNR section as the Taxpayer API returns it (GSTN v2.x shape). */
export function parseGstr1(section: 'B2B' | 'CDNR', payload: any, period: string): PortalSaleDoc[] {
  let raw = payload;
  if (raw && !raw.b2b && !raw.cdnr && raw.data) raw = raw.data;
  const out: PortalSaleDoc[] = [];
  if (section === 'B2B') {
    for (const c of arr(raw?.b2b)) {
      for (const inv of arr(c?.inv)) {
        const d = parseDate(inv.idt);
        const { taxable, tax } = sumItems(inv);
        out.push({
          kind: 'INV',
          ctin: normalizeGstin(c.ctin),
          number: String(inv.inum ?? ''),
          date: d?.toISOString() ?? null,
          period,
          value: r2(Number(inv.val || 0)),
          taxable,
          tax,
          irn: inv.irn ? String(inv.irn) : null,
          source: inv.srctyp ? String(inv.srctyp) : null,
        });
      }
    }
  } else {
    for (const c of arr(raw?.cdnr)) {
      for (const nt of arr(c?.nt)) {
        const d = parseDate(nt.nt_dt ?? nt.idt);
        const { taxable, tax } = sumItems(nt);
        out.push({
          kind: String(nt.ntty || 'C').toUpperCase() === 'D' ? 'DN' : 'CN',
          ctin: normalizeGstin(c.ctin),
          number: String(nt.nt_num ?? nt.inum ?? ''),
          date: d?.toISOString() ?? null,
          period,
          value: r2(Number(nt.val || 0)),
          taxable,
          tax,
          irn: nt.irn ? String(nt.irn) : null,
          source: nt.srctyp ? String(nt.srctyp) : null,
        });
      }
    }
  }
  return out.filter((d) => d.number);
}

/** Nearest standard GST slab; a rate that is off it means the GST was typed or rounded wrongly. */
function offSlab(rate: number): boolean {
  const slabs = [0, 0.1, 0.25, 1.5, 3, 5, 12, 18, 28];
  return Math.min(...slabs.map((s) => Math.abs(s - rate))) > 0.1;
}

/** Latest LIVE pull per (period, section). */
async function loadPulls(from: Date) {
  const rows = await prisma.gstReturnPull.findMany({ where: { returnType: 'GSTR1' }, orderBy: { createdAt: 'desc' } });
  const latest = new Map<string, (typeof rows)[number]>();
  const first = periodKey(periodOf(from));
  for (const r of rows) {
    if (periodKey(r.period) < first) continue; // months before the watch start are out of scope
    const k = `${r.period}|${r.section}`;
    if (!latest.has(k)) latest.set(k, r);
  }
  return [...latest.values()];
}

/** Cached for a minute (cleared by any write; see lib/computeCache.ts) when asked about the present. */
export function computeSalesCheck(now?: Date, opts: { from?: Date } = {}): ReturnType<typeof computeSalesCheckFresh> {
  return isNow(now) && !opts.from ? cached('gst:sales', () => computeSalesCheckFresh(new Date())) : computeSalesCheckFresh(now, opts.from);
}

async function computeSalesCheckFresh(now = new Date(), from: Date = GST_WATCH_FROM) {
  const [cfg, dispatches, creditNotes, debitNotes, voids, health, pulls, firstIrn, before] = await Promise.all([
    getGstHubConfig(),
    prisma.saleDispatch.findMany({
      where: { invoiceNumber: { not: null }, invoiceDate: { gte: from } },
      select: {
        id: true,
        invoiceNumber: true,
        invoiceSeq: true,
        invoiceFy: true,
        invoiceSeries: true,
        invoiceDate: true,
        weightKg: true,
        gstAmount: true,
        irn: true,
        irnStatus: true,
        saleOrder: { select: { ratePerKg: true, product: true, gstExempt: true, buyerId: true, buyer: { select: { name: true, gstin: true } } } },
      },
    }),
    prisma.creditNote.findMany({
      where: { status: 'ISSUED', noteDate: { gte: from } },
      include: { party: { select: { name: true, gstin: true } }, saleDispatch: { select: { saleOrder: { select: { product: true } } } } },
    }),
    prisma.debitNote.findMany({
      where: { status: 'ISSUED', noteDate: { gte: from } },
      include: { party: { select: { name: true, gstin: true } }, saleDispatch: { select: { saleOrder: { select: { product: true } } } } },
    }),
    prisma.voidInvoiceNumber.findMany(),
    prisma.gstSupplierHealth.findMany(),
    loadPulls(from),
    prisma.saleDispatch.aggregate({ _min: { irnAckDate: true } }),
    // Last number issued before the watch start, per series/FY: numbering is checked from the next one.
    prisma.saleDispatch.groupBy({
      by: ['invoiceSeries', 'invoiceFy'],
      where: { invoiceSeq: { not: null }, invoiceDate: { lt: from } },
      _max: { invoiceSeq: true },
    }),
  ]);

  // E-invoicing started on RVP's first IRN; earlier invoices were always typed in.
  const eInvoiceFrom = firstIrn._min.irnAckDate ?? null;
  const healthByParty = new Map(health.map((h) => [h.partyId, h]));

  const pulledSections = new Map<string, Date>(); // `${period}|${section}` -> pulledAt
  const portalDocs: (PortalSaleDoc & { pulledAt: string })[] = [];
  for (const p of pulls) {
    pulledSections.set(`${p.period}|${p.section}`, p.createdAt);
    for (const d of arr(p.payload)) portalDocs.push({ ...(d as PortalSaleDoc), pulledAt: p.createdAt.toISOString() });
  }
  const portalByNorm = new Map<string, (typeof portalDocs)[number][]>();
  for (const d of portalDocs) {
    const k = `${d.kind === 'INV' ? 'INV' : 'NOTE'}|${invNorm(d.number)}`;
    portalByNorm.set(k, [...(portalByNorm.get(k) ?? []), d]);
  }
  const matchedPortal = new Set<(typeof portalDocs)[number]>();

  const docs: SaleDoc[] = [];
  const push = (base: Omit<SaleDoc, 'status' | 'flags' | 'portal' | 'period' | 'gstr1Due' | 'section' | 'irnLive'> & { irnPresent: boolean }) => {
    const date = new Date(base.date);
    const period = periodOf(date);
    const gc = checkGstin(base.gstin);
    const registered = gc.shapeOk;
    const flags: SaleFlag[] = [];
    let section: Gstr1Section;
    if (base.kind === 'INV') {
      section = base.exempt || base.gst === 0 ? 'NIL' : registered || base.series !== 'URS' ? 'B2B' : 'B2C';
    } else {
      section = registered && base.gst > 0 ? 'CDNR' : base.gst > 0 ? 'B2C' : 'NIL';
    }
    if (section === 'B2B' || section === 'CDNR') {
      if (!gc.shapeOk) flags.push('BAD_GSTIN');
      else if (!gc.checksumOk) flags.push('GSTIN_TYPO');
      if (!base.irnPresent && eInvoiceFrom && date >= eInvoiceFrom) flags.push('NO_IRN');
    }
    if (base.irnStatus === 'CANCELLED') flags.push('IRN_CANCELLED');
    if (base.taxable > 0 && base.gst > 0 && offSlab((base.gst / base.taxable) * 100)) flags.push('GST_RATE');
    const h = healthByParty.get(base.partyId);
    if (h?.registration && !/^active/i.test(h.registration) && section !== 'NIL') flags.push('BUYER_NOT_ACTIVE');

    let status: SaleDocStatus;
    let portal: SaleDoc['portal'] = null;
    // Zero-GST sales (husk) with an e-invoice are auto-filled into B2B too, so
    // every document is looked up; only B2B/CDNR ones are expected to be there.
    const totalOnly = section === 'NIL' || section === 'B2C';
    const pullKey = `${period}|${section}`;
    const candidates = (portalByNorm.get(`${base.kind === 'INV' ? 'INV' : 'NOTE'}|${invNorm(base.number)}`) ?? []).filter(
      (d) => base.kind === 'INV' || d.kind === base.kind,
    );
    // Same month first, then any other pulled month (filed in the wrong month).
    const hit = candidates.find((d) => d.period === period) ?? candidates[0];
    if (hit) {
      matchedPortal.add(hit);
      portal = hit;
      status = 'ON_PORTAL';
      if (gc.gstin && hit.ctin && hit.ctin !== gc.gstin) flags.push('GSTIN_DIFFERS');
      if (Math.abs(hit.taxable - base.taxable) > MONEY_TOLERANCE) flags.push('VALUE_DIFFERS');
      if (Math.abs(hit.tax - base.gst) > MONEY_TOLERANCE) flags.push('TAX_DIFFERS');
      if (hit.period !== period || (hit.date && periodOf(new Date(hit.date)) !== period)) flags.push('DATE_DIFFERS');
    } else if (totalOnly) status = 'OTHER_TABLE';
    else if (pulledSections.has(pullKey)) status = 'NOT_ON_PORTAL';
    else status = base.irnPresent ? 'AUTO_EXPECTED' : 'MANUAL_ENTRY';
    const { irnPresent, ...rest } = base;
    docs.push({ ...rest, irnLive: irnPresent, period, gstr1Due: gstr1DueDate(date).toISOString(), section, status, flags, portal });
  };

  for (const d of dispatches) {
    const taxable = r2(d.weightKg * Number(d.saleOrder.ratePerKg));
    const gst = r2(Number(d.gstAmount));
    push({
      id: d.id,
      kind: 'INV',
      number: d.invoiceNumber!,
      date: d.invoiceDate!.toISOString(),
      series: d.invoiceSeries,
      partyId: d.saleOrder.buyerId,
      partyName: d.saleOrder.buyer.name,
      gstin: d.saleOrder.buyer.gstin,
      product: d.saleOrder.product,
      qtyKg: r2(Number(d.weightKg) || 0),
      taxable,
      gst,
      total: r2(taxable + gst),
      irnStatus: d.irnStatus,
      irnPresent: !!d.irn && d.irnStatus !== 'CANCELLED',
      exempt: d.saleOrder.gstExempt,
    });
  }
  for (const [kind, list] of [
    ['CN', creditNotes],
    ['DN', debitNotes],
  ] as const) {
    for (const n of list) {
      push({
        id: n.id,
        kind,
        number: n.noteNumber,
        date: n.noteDate.toISOString(),
        series: kind,
        partyId: n.partyId,
        partyName: n.party.name,
        gstin: n.party.gstin,
        product: n.saleDispatch?.saleOrder.product ?? null,
        qtyKg: r2(Number(n.quantity ?? 0)),
        taxable: r2(Number(n.taxableValue)),
        gst: r2(Number(n.gstAmount)),
        total: r2(Number(n.totalAmount)),
        irnStatus: n.irnStatus,
        irnPresent: !!n.irn && n.irnStatus !== 'CANCELLED',
        exempt: Number(n.gstAmount) === 0,
      });
    }
  }
  docs.sort((a, b) => b.date.localeCompare(a.date));

  // On the portal but not in the books: usually an invoice voided or an IRN
  // cancelled in the ERP that still sits in GSTR-1, or a typing mistake there.
  const voidNorms = new Map(voids.map((v) => [invNorm(v.invoiceNumber), v]));
  const cancelledIrn = new Set(docs.filter((d) => d.irnStatus === 'CANCELLED').map((d) => invNorm(d.number)));
  const extraOnPortal = portalDocs
    .filter((d) => !matchedPortal.has(d))
    .map((d) => {
      const n = invNorm(d.number);
      const reason = voidNorms.has(n)
        ? 'Withdrawn (voided) in the ERP but still in GSTR-1: delete it on the portal or cancel its e-invoice'
        : cancelledIrn.has(n)
          ? 'E-invoice cancelled in the ERP but still in GSTR-1'
          : 'Not in the ERP sales register: check the number, or whether it was entered twice';
      return { ...d, reason };
    })
    .sort((a, b) => periodKey(b.period) - periodKey(a.period));

  // Invoice numbering per series and FY: the Documents Issued table (13) wants
  // the range, how many were cancelled, and every gap needs an explanation.
  const numbering: NumberingRow[] = [];
  const seqs = new Map<string, Set<number>>();
  const voided = new Map<string, number[]>();
  for (const d of dispatches) {
    if (!d.invoiceSeq || !d.invoiceFy) continue;
    const k = `${d.invoiceSeries}|${d.invoiceFy}`;
    seqs.set(k, (seqs.get(k) ?? new Set()).add(d.invoiceSeq));
  }
  const startAfter = new Map(before.map((b) => [`${b.invoiceSeries}|${b.invoiceFy}`, b._max.invoiceSeq ?? 0]));
  for (const v of voids) {
    const k = `${v.invoiceSeries}|${v.invoiceFy}`;
    if (v.invoiceSeq <= (startAfter.get(k) ?? 0)) continue; // withdrawn before the watch start
    voided.set(k, [...(voided.get(k) ?? []), v.invoiceSeq]);
    seqs.set(k, (seqs.get(k) ?? new Set()).add(v.invoiceSeq));
  }
  for (const [k, set] of seqs) {
    const [series, fy] = k.split('|');
    const nums = [...set].sort((a, b) => a - b);
    const to = nums[nums.length - 1];
    const start = (startAfter.get(k) ?? 0) + 1;
    const gaps: number[] = [];
    for (let i = start; i <= to; i++) if (!set.has(i)) gaps.push(i);
    numbering.push({ series, fy, from: start, to, issued: to - start + 1, voided: (voided.get(k) ?? []).sort((a, b) => a - b), gaps });
  }
  numbering.sort((a, b) => b.fy.localeCompare(a.fy) || a.series.localeCompare(b.series));

  const periods = [...new Set(docs.map((d) => d.period))].sort((a, b) => periodKey(b) - periodKey(a));
  const periodRows = periods.map((p) => {
    const inP = docs.filter((d) => d.period === p);
    const compared = inP.filter((d) => d.section === 'B2B' || d.section === 'CDNR');
    return {
      period: p,
      due: gstr1DueDate(new Date(inP[0].date)).toISOString(),
      pulled: {
        B2B: pulledSections.get(`${p}|B2B`)?.toISOString() ?? null,
        CDNR: pulledSections.get(`${p}|CDNR`)?.toISOString() ?? null,
      },
      docs: inP.length,
      b2b: compared.length,
      onPortal: compared.filter((d) => d.status === 'ON_PORTAL').length,
      notOnPortal: compared.filter((d) => d.status === 'NOT_ON_PORTAL').length,
      manual: compared.filter((d) => d.status === 'MANUAL_ENTRY').length,
      flagged: inP.filter((d) => d.flags.length > 0).length,
      extra: extraOnPortal.filter((d) => d.period === p).length,
      taxable: r2(inP.reduce((a, d) => a + (d.kind === 'CN' ? -d.taxable : d.taxable), 0)),
      gst: r2(inP.reduce((a, d) => a + (d.kind === 'CN' ? -d.gst : d.gst), 0)),
    };
  });

  return { config: cfg, eInvoiceFrom: eInvoiceFrom?.toISOString() ?? null, docs, extraOnPortal, numbering, periods: periodRows, now };
}

export type SalesCheckResult = Awaited<ReturnType<typeof computeSalesCheck>>;

/** Headline numbers for one GSTR-1 month (the one due next, by default). */
export function salesSummary(res: SalesCheckResult, period?: string) {
  const p = period ?? res.periods[0]?.period ?? null;
  const inP = res.docs.filter((d) => d.period === p);
  const count = (f: (d: SaleDoc) => boolean) => inP.filter(f).length;
  const fixable = inP.filter((d) => d.status === 'NOT_ON_PORTAL' || d.flags.some((f) => f !== 'BUYER_NOT_ACTIVE'));
  return {
    period: p,
    row: res.periods.find((r) => r.period === p) ?? null,
    issues: fixable.length + res.extraOnPortal.filter((d) => d.period === p).length,
    noIrn: count((d) => d.flags.includes('NO_IRN')),
    irnCancelled: count((d) => d.flags.includes('IRN_CANCELLED')),
    badGstin: count((d) => d.flags.includes('BAD_GSTIN') || d.flags.includes('GSTIN_TYPO')),
    notOnPortal: count((d) => d.status === 'NOT_ON_PORTAL'),
    manual: count((d) => d.status === 'MANUAL_ENTRY'),
    mismatched: count((d) => d.flags.some((f) => ['VALUE_DIFFERS', 'TAX_DIFFERS', 'GSTIN_DIFFERS', 'DATE_DIFFERS'].includes(f))),
    extra: res.extraOnPortal.filter((d) => d.period === p).length,
    gaps: res.numbering.reduce((a, n) => a + n.gaps.length, 0),
  };
}

export function gstr1DigestText(sum: ReturnType<typeof salesSummary>) {
  if (!sum.period) return 'No sale invoices to report.';
  const label = `${sum.period.slice(0, 2)}/${sum.period.slice(2)}`;
  const parts = [`GSTR-1 for ${label}: ${sum.row?.docs ?? 0} documents`];
  if (sum.manual) parts.push(`${sum.manual} without an e-invoice must be typed into GSTR-1`);
  if (sum.noIrn) parts.push(`${sum.noIrn} should have had an e-invoice`);
  if (sum.irnCancelled) parts.push(`${sum.irnCancelled} with a cancelled e-invoice`);
  if (sum.badGstin) parts.push(`${sum.badGstin} with a wrong buyer GSTIN`);
  if (sum.notOnPortal) parts.push(`${sum.notOnPortal} missing on the portal`);
  if (sum.mismatched) parts.push(`${sum.mismatched} differ from the portal`);
  if (sum.extra) parts.push(`${sum.extra} on the portal but not in the ERP`);
  if (sum.gaps) parts.push(`${sum.gaps} gap(s) in invoice numbering`);
  if (parts.length === 1) parts.push('no problems found');
  return parts.join('. ') + '.';
}

/** Pull RVP's GSTR-1 (B2B invoices + credit/debit notes) for a month. ~2 credits. */
export async function syncGstr1(period: string, userName?: string | null) {
  const out: Record<string, number> = {};
  let mode: string = 'SANDBOX';
  const parsed: Record<string, PortalSaleDoc[]> = {};
  for (const section of ['B2B', 'CDNR'] as const) {
    const r = await GstPortal.getGstr1(section, period, userName);
    mode = r.mode;
    parsed[section] = r.empty ? [] : parseGstr1(section, r.data, period);
    out[section] = parsed[section].length;
  }
  if (mode === 'SANDBOX') {
    // TaxPro's test GSTIN, not RVP's: show what came back, store nothing.
    return { mode, saved: false, period, invoices: out.B2B, notes: out.CDNR, sample: [...parsed.B2B, ...parsed.CDNR].slice(0, 15) };
  }
  for (const section of ['B2B', 'CDNR'] as const) {
    await prisma.gstReturnPull.create({
      data: { returnType: 'GSTR1', section, period, docCount: parsed[section].length, payload: parsed[section] as any, pulledBy: userName ?? null },
    });
  }
  return { mode, saved: true, period, invoices: out.B2B, notes: out.CDNR };
}

// ── Buyers: GSTIN guard and filing check ────────────────────────────────────

function staleDays(checkedAt: Date | null | undefined, now: Date) {
  return checkedAt ? Math.floor((now.getTime() - checkedAt.getTime()) / 86_400_000) : null;
}

type Health = Awaited<ReturnType<typeof prisma.gstSupplierHealth.findMany>>[number];

/** Score a buyer from its GSTIN and the cached portal check. Null = can't score (no GSTIN). */
function scoreBuyer(gstin: string | null, h: Health | undefined, recheckDays: number, now: Date) {
  const gc = checkGstin(gstin);
  const reasons: string[] = [];
  if (!gc.shapeOk) return { score: null as number | null, grade: null as string | null, reasons: [gc.problem!], gstinCheck: gc };
  let score = 100;
  if (!gc.checksumOk) {
    reasons.push(gc.problem!);
    score = 0;
  }
  if (h && h.gstin !== gc.gstin) reasons.push('GSTIN changed since the last portal check');
  else if (h) {
    if (h.registration && !/^active/i.test(h.registration)) {
      score -= 60;
      reasons.push(`GST registration ${h.registration}${h.cancelledOn ? ` (from ${h.cancelledOn})` : ''}: their GST credit on your invoices fails`);
    }
    if (h.periodsChecked > 0) {
      const gap3b = h.periodsChecked - h.gstr3bFiled12;
      const gap1 = h.periodsChecked - h.gstr1Filed12;
      if (gap3b > 0) {
        score -= Math.min(30, gap3b * 6);
        reasons.push(`${gap3b} of ${h.periodsChecked} GSTR-3B not filed this year`);
      }
      if (gap1 > 0) {
        score -= Math.min(15, gap1 * 3);
        reasons.push(`${gap1} of ${h.periodsChecked} GSTR-1 not filed this year`);
      }
    }
  }
  const age = staleDays(h?.checkedAt, now);
  if (age == null) reasons.push('Not checked on the GST portal yet');
  else if (age > recheckDays) reasons.push(`Portal check is ${age} days old`);
  score = Math.max(0, score);
  // Nothing known yet beyond a well-formed GSTIN: no grade until it is checked.
  const grade = age == null && gc.checksumOk ? null : score >= 85 ? 'A' : score >= 65 ? 'B' : score >= 40 ? 'C' : 'D';
  return { score, grade, reasons, gstinCheck: gc };
}

export async function buyerHealthList(now = new Date()) {
  const [cfg, res, cache] = await Promise.all([getGstHubConfig(), computeSalesCheck(now), prisma.gstSupplierHealth.findMany()]);
  const byParty = new Map(cache.map((c) => [c.partyId, c]));
  const agg = new Map<string, { partyId: string; partyName: string; gstin: string | null; invoices: number; urs: number; taxable: number; gst: number; lastInvoice: string; flagged: number }>();
  for (const d of res.docs) {
    if (d.kind !== 'INV') continue;
    const a = agg.get(d.partyId) ?? { partyId: d.partyId, partyName: d.partyName, gstin: d.gstin, invoices: 0, urs: 0, taxable: 0, gst: 0, lastInvoice: d.date, flagged: 0 };
    a.invoices += 1;
    if (d.series === 'URS') a.urs += 1;
    a.taxable = r2(a.taxable + d.taxable);
    a.gst = r2(a.gst + d.gst);
    if (d.date > a.lastInvoice) a.lastInvoice = d.date;
    if (d.flags.length) a.flagged += 1;
    agg.set(d.partyId, a);
  }
  return [...agg.values()]
    .map((a) => {
      const h = byParty.get(a.partyId);
      const s = scoreBuyer(a.gstin, h, cfg.buyerRecheckDays, now);
      const unregistered = !s.gstinCheck.shapeOk && a.urs === a.invoices;
      return {
        ...a,
        unregistered,
        score: s.score,
        grade: s.grade,
        reasons: unregistered ? ['Unregistered buyer: URS invoices only'] : s.reasons,
        checkedDaysAgo: staleDays(h?.checkedAt, now),
        health: h ?? null,
      };
    })
    .sort((x, y) => Number(x.unregistered) - Number(y.unregistered) || (x.score ?? -1) - (y.score ?? -1) || y.taxable - x.taxable);
}

export type GuardVerdict = 'OK' | 'WARN' | 'BLOCK' | 'UNKNOWN';

/** Free check for the Raise Invoice dialog: books + cached portal status only, no portal call. */
export async function buyerGuard(partyId: string, now = new Date()) {
  const [cfg, party, h] = await Promise.all([
    getGstHubConfig(),
    prisma.party.findUnique({ where: { id: partyId }, select: { id: true, name: true, gstin: true } }),
    prisma.gstSupplierHealth.findUnique({ where: { partyId } }),
  ]);
  if (!party) throw new GstPortalError('Party not found', undefined, 404);
  const s = scoreBuyer(party.gstin, h ?? undefined, cfg.buyerRecheckDays, now);
  const age = staleDays(h?.checkedAt, now);
  const fresh = age != null && age <= cfg.buyerRecheckDays && h?.gstin === s.gstinCheck.gstin;
  let verdict: GuardVerdict;
  const notes: string[] = [];
  if (!s.gstinCheck.shapeOk) {
    verdict = 'WARN';
    notes.push(`${s.gstinCheck.problem}. Raise it as an Un-Registered Sale (URS), or add the GSTIN in Parties first.`);
  } else if (!s.gstinCheck.checksumOk) {
    verdict = 'BLOCK';
    notes.push(`${s.gstinCheck.problem}. Correct it in Parties before invoicing, or the buyer can't claim the GST.`);
  } else if (h && fresh && h.registration && !/^active/i.test(h.registration)) {
    verdict = 'BLOCK';
    notes.push(`GST portal says this GSTIN is ${h.registration}${h.cancelledOn ? ` since ${h.cancelledOn}` : ''}. The buyer can't claim the GST on this invoice and may refuse to pay it.`);
  } else if (!fresh) {
    verdict = 'UNKNOWN';
    notes.push(age == null ? 'Not yet checked on the GST portal.' : `Last checked on the portal ${age} days ago.`);
  } else {
    verdict = 'OK';
    if (h?.periodsChecked) {
      const gap3b = h.periodsChecked - h.gstr3bFiled12;
      if (gap3b >= 2) {
        verdict = 'WARN';
        notes.push(`Active, but ${gap3b} GSTR-3B returns not filed this year: a slow payer risk.`);
      }
    }
  }
  return {
    enabled: cfg.buyerGuardEnabled,
    partyId,
    partyName: party.name,
    gstin: s.gstinCheck.gstin || null,
    verdict,
    notes,
    registration: h?.registration ?? null,
    legalName: h?.legalName ?? null,
    checkedAt: h?.checkedAt?.toISOString() ?? null,
    recheckDays: cfg.buyerRecheckDays,
  };
}


import { prisma } from '../lib/prisma.js';
import { istCalendar } from '../lib/istDate.js';
import { checkGstin } from '../lib/gstin.js';
import { getCompanyProfileRow } from '../controllers/settings.controller.js';
import { GstPortal, GstPortalError } from './gstPortal.service.js';
import { computeSalesCheck, type SaleDoc } from './gstSales.service.js';

/**
 * Live GSTR-1: build RVP's return for a month from the books and save it on
 * the GST portal as a draft (RETSAVE). Filing stays on the portal with the
 * EVC OTP, by an owner.
 *
 * What goes up:
 *  - B2B invoices and CDNR notes WITHOUT a live e-invoice. E-invoices are
 *    copied into GSTR-1 by the portal itself, so they are left alone.
 *  - B2CS (unregistered sales), netted per place of supply and rate.
 *  - Nil / exempt sales (table 8).
 *  - HSN summary (table 12), split into B2B and B2C as the portal requires
 *    since 2025, over ALL sales including e-invoiced ones, net of notes.
 *  - Documents issued (table 13), per series, cancelled e-invoices counted.
 */

const r2 = (n: number) => Math.round(n * 100) / 100;
const SLABS = [0, 0.1, 0.25, 1, 1.5, 3, 5, 6, 7.5, 12, 18, 28, 40];

export function snapRate(taxable: number, gst: number): number {
  if (!(taxable > 0) || !(gst > 0)) return 0;
  const raw = (gst / taxable) * 100;
  return SLABS.reduce((best, s) => (Math.abs(s - raw) < Math.abs(best - raw) ? s : best), SLABS[0]);
}

/** GSTN dates are dd-mm-yyyy, in IST. */
export function gstDate(iso: string): string {
  const { year, month, day } = istCalendar(new Date(iso));
  return `${String(day).padStart(2, '0')}-${String(month).padStart(2, '0')}-${year}`;
}

type Taxes = { iamt: number; camt: number; samt: number };
function split(gst: number, intra: boolean): Taxes {
  if (intra) {
    const camt = r2(gst / 2);
    return { iamt: 0, camt, samt: r2(gst - camt) };
  }
  return { iamt: r2(gst), camt: 0, samt: 0 };
}

export interface HsnRow {
  num: number;
  hsn_sc: string;
  desc: string;
  uqc: string;
  qty: number;
  rt: number;
  txval: number;
  iamt: number;
  camt: number;
  samt: number;
  csamt: number;
}

export interface Gstr1Build {
  period: string;
  gstin: string;
  payload: Record<string, unknown>;
  counts: { b2b: number; cdnr: number; b2cs: number; nil: number; hsnB2b: number; hsnB2c: number; docs: number; eInvoiced: number; cancelled: number };
  totals: { taxable: number; tax: number };
  hsnB2b: HsnRow[];
  hsnB2c: HsnRow[];
  b2bManual: { number: string; date: string; party: string; gstin: string; taxable: number; tax: number }[];
  docTable: { doc_num: number; doc_typ: string; docs: { num: number; from: string; to: string; totnum: number; canc: number; net_issue: number }[] }[];
  /** Must be fixed before the upload is allowed. */
  blockers: string[];
  warnings: string[];
}

interface Ctx {
  homeState: string;
  /** Withdrawn invoice numbers per `${series}|${yy-yy}`: cancelled in table 13. */
  voided?: Record<string, number[]>;
  hsnOf: (product: string | null, exempt: boolean) => { hsn: string | null; desc: string };
}

function posOf(gstin: string | null, home: string): string {
  const g = checkGstin(gstin);
  return g.shapeOk ? g.gstin!.slice(0, 2) : home;
}

/** Pure: turn one month's sale documents into the RETSAVE payload. Exported for tests. */
export function buildFromDocs(period: string, gstin: string, all: SaleDoc[], ctx: Ctx): Gstr1Build {
  const docs = all.filter((d) => d.period === period);
  const blockers: string[] = [];
  const warnings: string[] = [];
  const live = docs.filter((d) => d.irnStatus !== 'CANCELLED');
  const cancelled = docs.filter((d) => d.irnStatus === 'CANCELLED');

  const b2bMap = new Map<string, any[]>();
  const cdnrMap = new Map<string, any[]>();
  const b2csMap = new Map<string, any>();
  const nilMap = new Map<string, { sply_ty: string; expt_amt: number; nil_amt: number; ngsup_amt: number }>();
  const hsnMaps = { b2b: new Map<string, HsnRow>(), b2c: new Map<string, HsnRow>() };
  const b2bManual: Gstr1Build['b2bManual'] = [];
  let eInvoiced = 0;
  let taxable = 0;
  let tax = 0;

  for (const d of live) {
    const sign = d.kind === 'CN' ? -1 : 1;
    const registered = checkGstin(d.gstin).shapeOk;
    const pos = posOf(d.gstin, ctx.homeState);
    const intra = pos === ctx.homeState;
    const rt = snapRate(d.taxable, d.gst);
    const t = split(d.gst, intra);
    taxable += sign * d.taxable;
    tax += sign * d.gst;

    // HSN table 12: every live document, by B2B / B2C.
    const { hsn, desc } = ctx.hsnOf(d.product, d.exempt);
    if (!hsn) {
      blockers.push(`${d.number} (${d.partyName}): no HSN code for ${d.product ?? 'this note (not linked to an invoice)'}. Set it in Settings → Product tax info.`);
    } else {
      const map = registered ? hsnMaps.b2b : hsnMaps.b2c;
      const key = `${hsn}|${rt}`;
      const row = map.get(key) ?? { num: 0, hsn_sc: hsn, desc, uqc: 'KGS', qty: 0, rt, txval: 0, iamt: 0, camt: 0, samt: 0, csamt: 0 };
      row.qty = r2(row.qty + sign * d.qtyKg);
      row.txval = r2(row.txval + sign * d.taxable);
      row.iamt = r2(row.iamt + sign * t.iamt);
      row.camt = r2(row.camt + sign * t.camt);
      row.samt = r2(row.samt + sign * t.samt);
      map.set(key, row);
    }

    if (d.section === 'NIL') {
      const sply_ty = `${intra ? 'INTRA' : 'INTR'}${registered ? 'B2B' : 'B2C'}`;
      const row = nilMap.get(sply_ty) ?? { sply_ty, expt_amt: 0, nil_amt: 0, ngsup_amt: 0 };
      row.expt_amt = r2(row.expt_amt + sign * d.taxable);
      nilMap.set(sply_ty, row);
      continue;
    }
    if (d.section === 'B2C') {
      const key = `${intra ? 'INTRA' : 'INTER'}|${pos}|${rt}`;
      const row = b2csMap.get(key) ?? { sply_ty: intra ? 'INTRA' : 'INTER', pos, typ: 'OE', rt, txval: 0, iamt: 0, camt: 0, samt: 0, csamt: 0 };
      row.txval = r2(row.txval + sign * d.taxable);
      row.iamt = r2(row.iamt + sign * t.iamt);
      row.camt = r2(row.camt + sign * t.camt);
      row.samt = r2(row.samt + sign * t.samt);
      b2csMap.set(key, row);
      continue;
    }
    // B2B / CDNR: the e-invoiced ones are already on the portal.
    if (d.irnLive) {
      eInvoiced++;
      continue;
    }
    if (d.flags.includes('BAD_GSTIN') || d.flags.includes('GSTIN_TYPO')) {
      blockers.push(`${d.number} (${d.partyName}): buyer GSTIN "${d.gstin ?? ''}" is not valid. Fix it in Parties.`);
      continue;
    }
    const ctin = checkGstin(d.gstin).gstin!;
    const itm = { num: 1, itm_det: { rt, txval: d.taxable, ...(intra ? { camt: t.camt, samt: t.samt } : { iamt: t.iamt }), csamt: 0 } };
    if (d.kind === 'INV') {
      const list = b2bMap.get(ctin) ?? [];
      list.push({ inum: d.number, idt: gstDate(d.date), val: d.total, pos, rchrg: 'N', inv_typ: 'R', itms: [itm] });
      b2bMap.set(ctin, list);
      b2bManual.push({ number: d.number, date: d.date, party: d.partyName, gstin: ctin, taxable: d.taxable, tax: d.gst });
    } else {
      const list = cdnrMap.get(ctin) ?? [];
      list.push({ ntty: d.kind === 'CN' ? 'C' : 'D', nt_num: d.number, nt_dt: gstDate(d.date), val: d.total, pos, rchrg: 'N', inv_typ: 'R', itms: [itm] });
      cdnrMap.set(ctin, list);
    }
    if (d.flags.includes('NO_IRN')) warnings.push(`${d.number} (${d.partyName}) has no e-invoice although e-invoicing applies; it is uploaded by hand.`);
  }

  const finish = (m: Map<string, HsnRow>) =>
    [...m.values()].filter((r) => r.txval !== 0 || r.qty !== 0).sort((a, b) => a.hsn_sc.localeCompare(b.hsn_sc) || a.rt - b.rt).map((r, i) => ({ ...r, num: i + 1 }));
  const hsnB2b = finish(hsnMaps.b2b);
  const hsnB2c = finish(hsnMaps.b2c);

  // Table 13: one range per invoice series; notes as their own types.
  const DOC_TYPE: Record<string, { doc_num: number; doc_typ: string }> = {
    INV: { doc_num: 1, doc_typ: 'Invoices for outward supply' },
    DN: { doc_num: 4, doc_typ: 'Debit Note' },
    CN: { doc_num: 5, doc_typ: 'Credit Note' },
  };
  const groups = new Map<string, SaleDoc[]>();
  for (const d of docs) {
    const k = `${d.kind}|${d.kind === 'INV' ? d.series : d.kind}`;
    groups.set(k, [...(groups.get(k) ?? []), d]);
  }
  const byType = new Map<number, Gstr1Build['docTable'][number]>();
  for (const [k, list] of [...groups.entries()].sort()) {
    const kind = k.split('|')[0];
    const t = DOC_TYPE[kind];
    const sorted = [...list].sort((a, b) => a.number.localeCompare(b.number, 'en', { numeric: true }));
    let canc = list.filter((d) => d.irnStatus === 'CANCELLED').length;
    let totnum = list.length;
    // Withdrawn numbers inside this month's range were issued and cancelled.
    const m0 = /^(.+)\/(\d+)\/(\d{2}-\d{2})$/.exec(sorted[0].number);
    const m1 = /^(.+)\/(\d+)\/(\d{2}-\d{2})$/.exec(sorted[sorted.length - 1].number);
    if (kind === 'INV' && m0 && m1 && m0[1] === m1[1] && m0[3] === m1[3]) {
      const lo = Number(m0[2]);
      const hi = Number(m1[2]);
      const v = (ctx.voided?.[`${m0[1]}|${m0[3]}`] ?? []).filter((x) => x > lo && x < hi).length;
      totnum += v;
      canc += v;
    }
    const entry = byType.get(t.doc_num) ?? { ...t, docs: [] };
    entry.docs.push({ num: entry.docs.length + 1, from: sorted[0].number, to: sorted[sorted.length - 1].number, totnum, canc, net_issue: totnum - canc });
    byType.set(t.doc_num, entry);
  }
  const docTable = [...byType.values()].sort((a, b) => a.doc_num - b.doc_num);

  const b2b = [...b2bMap.entries()].map(([ctin, inv]) => ({ ctin, inv }));
  const cdnr = [...cdnrMap.entries()].map(([ctin, nt]) => ({ ctin, nt }));
  const b2cs = [...b2csMap.values()].filter((r) => r.txval !== 0);
  const nil = [...nilMap.values()].filter((r) => r.expt_amt !== 0);
  if (b2cs.some((r) => r.txval < 0)) blockers.push('Credit notes on unregistered sales exceed those sales for a rate and state this month (B2CS would go negative).');

  const payload: Record<string, unknown> = { gstin, fp: period };
  if (b2b.length) payload.b2b = b2b;
  if (cdnr.length) payload.cdnr = cdnr;
  if (b2cs.length) payload.b2cs = b2cs;
  if (nil.length) payload.nil = { inv: nil };
  if (hsnB2b.length || hsnB2c.length) payload.hsn = { ...(hsnB2b.length ? { hsn_b2b: hsnB2b } : {}), ...(hsnB2c.length ? { hsn_b2c: hsnB2c } : {}) };
  if (docTable.length) payload.doc_issue = { doc_det: docTable };
  if (!docs.length) blockers.push('No sale invoices or notes in the books for this month.');

  return {
    period,
    gstin,
    payload,
    counts: {
      b2b: b2bManual.length,
      cdnr: cdnr.reduce((n, c) => n + c.nt.length, 0),
      b2cs: b2cs.length,
      nil: nil.length,
      hsnB2b: hsnB2b.length,
      hsnB2c: hsnB2c.length,
      docs: docTable.reduce((n, t) => n + t.docs.length, 0),
      eInvoiced,
      cancelled: cancelled.length,
    },
    totals: { taxable: r2(taxable), tax: r2(tax) },
    hsnB2b,
    hsnB2c,
    b2bManual,
    docTable,
    blockers: [...new Set(blockers)],
    warnings: [...new Set(warnings)],
  };
}

export async function buildGstr1(period: string): Promise<Gstr1Build> {
  if (!/^(0[1-9]|1[0-2])\d{4}$/.test(period)) throw new GstPortalError('Month must look like 112026 (MMYYYY).');
  const [company, taxRows, check] = await Promise.all([getCompanyProfileRow(), prisma.productTaxInfo.findMany(), computeSalesCheck()]);
  const gstin = (company.gstin || '').trim().toUpperCase();
  const homeState = (company.stateCode ? String(company.stateCode) : gstin.slice(0, 2)).padStart(2, '0');
  const tax = new Map(taxRows.map((t) => [t.product as string, t]));
  const voided: Record<string, number[]> = {};
  for (const n of check.numbering) voided[`${n.series}|${n.fy.slice(2)}`] = n.voided;
  const build = buildFromDocs(period, gstin, check.docs, {
    homeState,
    voided,
    hsnOf: (product, exempt) => {
      const t = product ? tax.get(product) : undefined;
      const raw = (exempt ? t?.hsnExempt || t?.hsn : t?.hsn) || '';
      const hsn = raw.replace(/\D/g, '');
      return { hsn: hsn.length >= 4 ? hsn : null, desc: t?.description || product || '' };
    },
  });
  if (!gstin) build.blockers.unshift('Company GSTIN is missing in Settings.');
  return build;
}

// ── Upload history (kept in GstApiCall: action GSTR1_SAVE, target = reference id) ──

export async function lastUpload(period: string) {
  const save = await prisma.gstApiCall.findFirst({
    where: { action: 'GSTR1_SAVE', period, ok: true, target: { not: null } },
    orderBy: { createdAt: 'desc' },
  });
  if (!save) return null;
  const status = await prisma.gstApiCall.findFirst({
    where: { action: 'RETSTATUS', period, target: save.target, ok: true },
    orderBy: { createdAt: 'desc' },
  });
  const failed = await prisma.gstApiCall.findFirst({
    where: { action: 'GSTR1_SAVE', period, ok: false, createdAt: { gt: save.createdAt } },
    orderBy: { createdAt: 'desc' },
  });
  return {
    refId: save.target!,
    uploadedAt: save.createdAt.toISOString(),
    by: save.userName,
    mode: save.mode,
    lastStatus: status ? { at: status.createdAt.toISOString(), ...(JSON.parse(status.error || '{}') as { status?: string; errors?: string }) } : null,
    laterFailure: failed ? { at: failed.createdAt.toISOString(), error: failed.error } : null,
  };
}

/** Readable list of the rows the portal rejected. */
export function summarizeErrorReport(report: unknown): string {
  if (!report) return '';
  const out: string[] = [];
  const walk = (v: any, where: string) => {
    if (!v || typeof v !== 'object') return;
    if (Array.isArray(v)) return v.forEach((x) => walk(x, where));
    const msg = v.error_msg || v.error_message || v.message;
    if (msg) out.push(`${where}${v.inum || v.nt_num || v.hsn_sc || v.ctin ? ` ${v.inum || v.nt_num || v.hsn_sc || v.ctin}` : ''}: ${msg}`);
    for (const [k, x] of Object.entries(v)) if (x && typeof x === 'object') walk(x, k.toUpperCase());
  };
  walk(report, 'GSTR-1');
  return (out.length ? [...new Set(out)].join('; ') : JSON.stringify(report)).slice(0, 900);
}

export async function uploadGstr1(period: string, userName?: string | null) {
  const build = await buildGstr1(period);
  if (build.blockers.length) {
    throw new GstPortalError(`Not uploaded. Fix first: ${build.blockers.slice(0, 3).join(' ')}${build.blockers.length > 3 ? ` (+${build.blockers.length - 3} more)` : ''}`, 'BLOCKED');
  }
  const r = await GstPortal.saveGstr1(period, build.payload, userName);
  return { ...r, counts: build.counts };
}

/** Ask the portal how the last upload went, and remember the answer. */
export async function checkGstr1Upload(period: string, userName?: string | null) {
  const up = await lastUpload(period);
  if (!up) throw new GstPortalError('No GSTR-1 upload for this month yet.', 'NO_UPLOAD');
  const s = await GstPortal.gstr1Status(period, up.refId, userName);
  const errors = s.errorReport ? summarizeErrorReport(s.errorReport) : '';
  // The call log has no JSON column; the status rides in its error field as JSON.
  await prisma.gstApiCall
    .updateMany({
      where: { action: 'RETSTATUS', period, target: up.refId, ok: true, error: null, createdAt: { gte: new Date(Date.now() - 120_000) } },
      data: { error: JSON.stringify({ status: s.status, errors }).slice(0, 500) },
    })
    .catch(() => undefined);
  return { refId: up.refId, status: s.status, errors, mode: s.mode };
}

export const STATUS_TEXT: Record<string, string> = {
  P: 'Saved on the portal',
  PE: 'Saved, but the portal rejected some rows',
  ER: 'Rejected by the portal',
  IP: 'Still processing on the portal',
  REC: 'Received, waiting to be processed',
};

import type { Request, Response } from 'express';
import { prisma } from '../lib/prisma.js';
import { computeFY } from '../lib/poNumber.js';
import { istFinancialYearStart } from '../lib/istDate.js';
import { PURCHASE_GST_PCT, purchaseGst } from '../lib/calc.js';
import { gstStateName } from '../lib/gstStates.js';

// ─────────────────────────────────────────────────────────────────────────────
// Statutory reports: GST (input/output for GSTR filing) and TDS (194Q credit
// deducted by buyers on our sales, for the income-tax return / Form 26AS match).
//
// Both are read-only aggregates over the existing sale/purchase/receipt data -
// nothing is persisted. They accept a ?from&to ISO date window (default: the
// current Indian financial year, Apr–Mar) and are reported on the tax-point
// date: invoice date for GST, deduction date for TDS.
// ─────────────────────────────────────────────────────────────────────────────

const r2 = (n: number) => Math.round(n * 100) / 100;

/** Resolve the ?from&to window, defaulting to the running financial year. */
function resolvePeriod(req: Request): { from: Date; to: Date } {
  const now = new Date();
  const fyStartYear = istFinancialYearStart(now); // FY starts 1 Apr, IST
  const defaultFrom = new Date(Date.UTC(fyStartYear, 3, 1, 0, 0, 0));
  const defaultTo = new Date(Date.UTC(fyStartYear + 1, 2, 31, 23, 59, 59, 999));

  const fromRaw = typeof req.query.from === 'string' ? new Date(req.query.from) : null;
  const toRaw = typeof req.query.to === 'string' ? new Date(req.query.to) : null;

  const from = fromRaw && !isNaN(fromRaw.getTime()) ? fromRaw : defaultFrom;
  const to = toRaw && !isNaN(toRaw.getTime()) ? toRaw : defaultTo;
  // If only a date string (YYYY-MM-DD) was passed, make the end inclusive of the day.
  if (typeof req.query.to === 'string' && req.query.to.length <= 10) {
    to.setHours(23, 59, 59, 999);
  }
  return { from, to };
}

/** PAN embedded in a GSTIN (chars 3–12). Null when the GSTIN is missing/short. */
function panFromGstin(gstin: string | null | undefined): string | null {
  if (!gstin || gstin.length < 12) return null;
  return gstin.slice(2, 12).toUpperCase();
}

/** State code embedded in a GSTIN (first 2 chars). */
function stateCodeFromGstin(gstin: string | null | undefined): string | null {
  if (!gstin || gstin.length < 2) return null;
  return gstin.slice(0, 2);
}

// ── GST report ───────────────────────────────────────────────────────────────
export async function getGstReport(req: Request, res: Response) {
  const { from, to } = resolvePeriod(req);
  const GST_PURCHASES_START = new Date('2026-04-01T00:00:00.000Z');

  // Every read below is independent; run them together (one round trip each
  // to the database instead of a dozen in a row).
  const [companyRow, dispatchRows, creditNoteRows, debitNoteRows, stockInRows, fixedContractRows, cutBillRows, nilCutBillRows, priorStockInRows, priorDispatchRows, priorCreditNoteRows, priorDebitNoteRows, priorCutBillRows] = await Promise.all([
    prisma.companyProfile.findUnique({ where: { id: 'default' } }),
    prisma.saleDispatch.findMany({
      where: {
        gstAmount: { gt: 0 },
        OR: [
          { invoiceDate: { gte: from, lte: to } },
          { AND: [{ invoiceDate: null }, { dispatchDate: { gte: from, lte: to } }] },
        ],
      },
      include: { saleOrder: { include: { buyer: true } } },
      orderBy: { dispatchDate: 'asc' },
    }),
    prisma.creditNote.findMany({
      where: { status: 'ISSUED', noteDate: { gte: from, lte: to } },
      include: { party: true },
      orderBy: { noteDate: 'asc' },
    }),
    prisma.debitNote.findMany({
      where: { status: 'ISSUED', noteDate: { gte: from, lte: to } },
      include: { party: true },
      orderBy: { noteDate: 'asc' },
    }),
    prisma.stockIn.findMany({
            where: {
              arrivalDate: { gte: from < GST_PURCHASES_START ? GST_PURCHASES_START : from, lte: to },
              purchaseOrder: { hasGst: true },
            },
            include: { purchaseOrder: { include: { party: true } } },
            orderBy: { arrivalDate: 'asc' },
          }),
    prisma.unfixedContract.findMany({
      where: { status: 'FIXED', upliftGst: { gt: 0 } },
      select: {
        id: true, contractNo: true, fixDate: true, suppInvoiceDate: true, suppInvoiceNo: true,
        fixedNetKg: true, finalRate: true, upliftGst: true,
        party: { select: { name: true, gstin: true, state: true } },
      },
    }),
    prisma.cutBill.findMany({
            where: {
              status: 'ACTIVE',
              gstAmount: { gt: 0 },
              billDate: { gte: from < GST_PURCHASES_START ? GST_PURCHASES_START : from, lte: to },
            },
            orderBy: { billDate: 'asc' },
          }),
    prisma.cutBill.findMany({
      where: { status: 'ACTIVE', gstAmount: 0, billDate: { gte: from, lte: to } },
      orderBy: [{ billDate: 'asc' }, { billSerial: 'asc' }],
    }),
    prisma.stockIn.findMany({
            where: {
              arrivalDate: { gte: GST_PURCHASES_START, lt: from },
              purchaseOrder: { hasGst: true },
            },
            // Everything before the period, read only to total the GST on it.
            select: {
              billingWeightKg: true,
              billingRatePerKg: true,
              purchaseOrder: { select: { pricePerKg: true } },
            },
          }),
    prisma.saleDispatch.findMany({
      where: {
        gstAmount: { gt: 0 },
        OR: [
          { invoiceDate: { lt: from } },
          { AND: [{ invoiceDate: null }, { dispatchDate: { lt: from } }] },
        ],
      },
      select: { gstAmount: true },
    }),
    prisma.creditNote.findMany({
      where: { status: 'ISSUED', noteDate: { lt: from } },
      select: { gstAmount: true },
    }),
    prisma.debitNote.findMany({
      where: { status: 'ISSUED', noteDate: { lt: from } },
      select: { gstAmount: true },
    }),
    prisma.cutBill.findMany({
            where: { status: 'ACTIVE', gstAmount: { gt: 0 }, billDate: { gte: GST_PURCHASES_START, lt: from } },
            select: { gstAmount: true },
          }),
  ]);

  const company = companyRow;
  const homeStateCode = company?.stateCode ?? null;

  // Whether a supply is intra-state (CGST+SGST) or inter-state (IGST). We bill
  // IGST by default (most buyers are out-of-state); a supply is intra-state only
  // when the counterparty's GSTIN clearly sits in our home state.
  const isIntraState = (partyGstin: string | null | undefined): boolean => {
    const partyCode = stateCodeFromGstin(partyGstin);
    return !!homeStateCode && !!partyCode && partyCode === homeStateCode;
  };

  const splitTax = (gst: number, intra: boolean) => ({
    igst: intra ? 0 : r2(gst),
    cgst: intra ? r2(gst / 2) : 0,
    sgst: intra ? r2(gst / 2) : 0,
  });

  // ── Output tax: GST charged on our sale invoices. Reported on the invoice
  //    date (falls back to dispatch date for not-yet-invoiced shipments). ──────
  const dispatches = dispatchRows;

  const salesLines = dispatches.map((d) => {
    const rate = Number(d.saleOrder.ratePerKg);
    const taxable = r2(d.weightKg * rate);
    const gst = r2(Number(d.gstAmount));
    const intra = isIntraState(d.saleOrder.buyer.gstin);
    const taxDate = d.invoiceDate ?? d.dispatchDate;
    return {
      id: d.id,
      date: taxDate.toISOString(),
      invoiceNumber:
        d.invoiceNumber ?? (d.invoiceSeq && d.invoiceFy ? `${d.invoiceSeq}/${d.invoiceFy}` : null),
      partyName: d.saleOrder.buyer.name,
      gstin: d.saleOrder.buyer.gstin,
      stateName: d.saleOrder.buyer.state,
      product: d.saleOrder.product,
      weightKg: d.weightKg,
      taxableValue: taxable,
      gstRate: taxable > 0 ? r2((gst / taxable) * 100) : 0,
      gstAmount: gst,
      ...splitTax(gst, intra),
      invoiceTotal: r2(taxable + gst),
    };
  });

  // Credit/Debit notes adjust output tax already reported: CN reduces, DN raises.
  const creditNotes = creditNoteRows;
  const debitNotes = debitNoteRows;

  const mapNote = (n: (typeof creditNotes)[number]) => {
    const gst = r2(Number(n.gstAmount));
    const taxable = r2(Number(n.taxableValue));
    const intra = isIntraState(n.party.gstin);
    return {
      id: n.id,
      date: n.noteDate.toISOString(),
      noteNumber: n.noteNumber,
      partyName: n.party.name,
      gstin: n.party.gstin,
      reason: n.reason,
      taxableValue: taxable,
      gstRate: Number(n.gstRate),
      gstAmount: gst,
      ...splitTax(gst, intra),
      total: r2(Number(n.totalAmount)),
    };
  };
  const cnLines = creditNotes.map(mapNote);
  const dnLines = debitNotes.map(mapNote);

  // ── Input tax: GST paid on purchase (supplier) invoices - the ITC we can
  //    claim. Computed on the actual stocked-in billing weight × the rate the
  //    party billed (their base rate when it differs from the PO's delivery
  //    price), the same basis the purchase statement / verification uses.
  //    Statutory purchase GST tracking in ERP starts from FY 2026-27 (1 Apr 2026);
  //    FY 2025-26 carries forward the fixed closing ITC of 11,01,878 via openingItc. ──

  const stockIns =
    to < GST_PURCHASES_START
      ? []
      : stockInRows;

  const purchaseLines = stockIns.map((s) => {
    // Claiming ITC on the PO price when the invoice was raised at a lower base
    // rate would overstate the credit and break GSTR-2B matching.
    const { ratePerKg: rate, taxableValue: taxable, amount: gst } = purchaseGst({
      hasGst: true,
      billingWeightKg: s.billingWeightKg,
      pricePerKg: s.purchaseOrder.pricePerKg,
      billingRatePerKg: s.billingRatePerKg,
    });
    const intra = isIntraState(s.purchaseOrder.party.gstin);
    return {
      id: s.id,
      date: s.arrivalDate.toISOString(),
      invoiceNumber: s.invoiceNumber,
      poNumber: s.purchaseOrder.poNumber,
      partyName: s.purchaseOrder.party.name,
      gstin: s.purchaseOrder.party.gstin,
      stateName: s.purchaseOrder.party.state,
      weightKg: s.billingWeightKg,
      // The rate the ITC is claimed on - a base-billed invoice sits below the PO price.
      ratePerKg: rate,
      taxableValue: taxable,
      gstRate: PURCHASE_GST_PCT,
      gstAmount: gst,
      ...splitTax(gst, intra),
      invoiceTotal: r2(taxable + gst),
      supplementary: false,
      cutBill: false,
    };
  });

  // ── Supplementary invoices on fixed unfixed-price contracts: the GST on the
  //    price difference is ITC too (booked Dr 12040 at fixing). Tax point = the
  //    party's supplementary invoice date, else the fix date. The taxable value
  //    is backed out of the GST at 5% because the GST can be edited at fixing. ──
  const suppTaxDate = (c: { suppInvoiceDate: Date | null; fixDate: Date | null }) => c.suppInvoiceDate ?? c.fixDate;
  const fixedWithGst = fixedContractRows;
  const suppLines = fixedWithGst
    .filter((c) => {
      const d = suppTaxDate(c);
      return !!d && d >= from && d <= to && d >= GST_PURCHASES_START;
    })
    .sort((a, b) => suppTaxDate(a)!.getTime() - suppTaxDate(b)!.getTime())
    .map((c) => {
      const gst = r2(Number(c.upliftGst));
      const taxable = r2((gst * 100) / PURCHASE_GST_PCT);
      const intra = isIntraState(c.party.gstin);
      return {
        id: `UFX-${c.id}`,
        date: suppTaxDate(c)!.toISOString(),
        invoiceNumber: c.suppInvoiceNo ?? `${c.contractNo} (supplementary)`,
        poNumber: c.contractNo,
        partyName: c.party.name,
        gstin: c.party.gstin,
        stateName: c.party.state,
        weightKg: c.fixedNetKg ?? 0,
        ratePerKg: Number(c.finalRate ?? 0),
        taxableValue: taxable,
        gstRate: PURCHASE_GST_PCT,
        gstAmount: gst,
        ...splitTax(gst, intra),
        invoiceTotal: r2(taxable + gst),
        supplementary: true,
        cutBill: false,
      };
    });
  purchaseLines.push(...suppLines);

  // ── Cut Bills: RVP's own purchase invoices to farmers (URP), on the weight and
  //    price printed on the bill - independent of stock-in. Intra/inter-state is
  //    read from the farmer's state code since a farmer has no GSTIN. ──────────
  const cutBills =
    to < GST_PURCHASES_START
      ? []
      : cutBillRows;
  for (const b of cutBills) {
    const gst = r2(Number(b.gstAmount));
    const intra = !!homeStateCode && String(b.farmerStateCode).padStart(2, '0') === homeStateCode;
    purchaseLines.push({
      id: `CB-${b.id}`,
      date: b.billDate.toISOString(),
      invoiceNumber: b.billNumber,
      poNumber: b.billNumber,
      partyName: b.farmerName,
      gstin: b.farmerGstin,
      stateName: gstStateName(b.farmerStateCode) || null,
      weightKg: b.weightKg,
      ratePerKg: Number(b.ratePerKg),
      taxableValue: r2(Number(b.taxableValue)),
      gstRate: Number(b.gstRate),
      gstAmount: gst,
      ...splitTax(gst, intra),
      invoiceTotal: r2(Number(b.totalValue)),
      supplementary: false,
      cutBill: true,
    });
  }
  purchaseLines.sort((a, b) => a.date.localeCompare(b.date));

  const sum = <T,>(rows: T[], pick: (r: T) => number) => r2(rows.reduce((a, r) => a + pick(r), 0));

  // ── Nil-rated inward supplies: Cut Bills on farmer produce carry no GST, so
  //    they add no credit - but GSTR-3B table 5 asks for their value, split by
  //    inter-state / intra-state. ─────────────────────────────────────────────
  const nilCutBills = nilCutBillRows;
  const nilLines = nilCutBills.map((b) => ({
    id: b.id,
    date: b.billDate.toISOString(),
    invoiceNumber: b.billNumber,
    partyName: b.farmerName,
    stateName: gstStateName(b.farmerStateCode) || null,
    weightKg: b.weightKg,
    ratePerKg: Number(b.ratePerKg),
    value: r2(Number(b.totalValue)),
    interState: !homeStateCode || String(b.farmerStateCode).padStart(2, '0') !== homeStateCode,
  }));

  const priorSuppGst = sum(
    fixedWithGst.filter((c) => {
      const d = suppTaxDate(c);
      return !!d && d < from && d >= GST_PURCHASES_START;
    }),
    (c) => Number(c.upliftGst)
  );

  // ── Prior-period ITC & Output Tax: calculate opening ITC brought forward ───
  const priorStockIns =
    from <= GST_PURCHASES_START
      ? []
      : priorStockInRows;
  const priorPurchasesGst = sum(priorStockIns, (s) => {
    const { amount: gst } = purchaseGst({
      hasGst: true,
      billingWeightKg: s.billingWeightKg,
      pricePerKg: s.purchaseOrder.pricePerKg,
      billingRatePerKg: s.billingRatePerKg,
    });
    return gst;
  });

  // Every dispatch ever invoiced before the period - an unbounded sweep that
  // grows with the business, and whose rows are read for one column. Select it
  // alone rather than hydrating the whole SaleDispatch each time a GST return
  // is opened. (A DB-side _sum would change the float accumulation order, and
  // `sum` below rounds once at the end, so the reduce stays.)
  const priorDispatches = priorDispatchRows;
  const priorDispatchesGst = sum(priorDispatches, (d) => Number(d.gstAmount));

  const priorCreditNotes = priorCreditNoteRows;
  const priorCnGst = sum(priorCreditNotes, (n) => Number(n.gstAmount));

  const priorDebitNotes = priorDebitNoteRows;
  const priorDnGst = sum(priorDebitNotes, (n) => Number(n.gstAmount));

  // The business operations and opening ITC start from FY 2025-26 (Apr 2025 onwards).
  // Prior financial years (FY 2024-25 and earlier) carry zero opening balance.
  const fyStartYear = istFinancialYearStart(from);
  const baseOpeningItc = fyStartYear >= 2025 && company?.openingItc ? Number(company.openingItc) : 0;
  const priorCutBills =
    from <= GST_PURCHASES_START
      ? []
      : priorCutBillRows;
  const priorCutBillGst = sum(priorCutBills, (b) => Number(b.gstAmount));
  const priorTotalItc = r2(baseOpeningItc + priorPurchasesGst + priorSuppGst + priorCutBillGst);
  const priorNetOutput = r2(priorDispatchesGst + priorDnGst - priorCnGst);
  const openingItc = Math.max(0, r2(priorTotalItc - priorNetOutput));

  const outputGst = sum(salesLines, (l) => l.gstAmount);
  const dnGst = sum(dnLines, (l) => l.gstAmount);
  const cnGst = sum(cnLines, (l) => l.gstAmount);
  const currentInputGst = sum(purchaseLines, (l) => l.gstAmount);
  const totalInputTaxCredit = r2(openingItc + currentInputGst);
  const netOutputTax = r2(outputGst + dnGst - cnGst);
  const netPayable = r2(netOutputTax - totalInputTaxCredit);

  res.json({
    period: { from: from.toISOString(), to: to.toISOString(), fy: computeFY(from) },
    company: company
      ? { name: company.name, gstin: company.gstin, stateName: company.stateName, stateCode: company.stateCode }
      : null,
    output: {
      sales: salesLines,
      creditNotes: cnLines,
      debitNotes: dnLines,
      taxableTotal: sum(salesLines, (l) => l.taxableValue),
      igstTotal: sum(salesLines, (l) => l.igst),
      cgstTotal: sum(salesLines, (l) => l.cgst),
      sgstTotal: sum(salesLines, (l) => l.sgst),
      gstTotal: outputGst,
      cnGstTotal: cnGst,
      dnGstTotal: dnGst,
      netOutputTax,
    },
    input: {
      purchases: purchaseLines,
      openingItc,
      taxableTotal: sum(purchaseLines, (l) => l.taxableValue),
      igstTotal: sum(purchaseLines, (l) => l.igst),
      cgstTotal: sum(purchaseLines, (l) => l.cgst),
      sgstTotal: sum(purchaseLines, (l) => l.sgst),
      gstTotal: currentInputGst,
      totalItcAvailable: totalInputTaxCredit,
      nilRated: {
        lines: nilLines,
        interState: sum(nilLines.filter((l) => l.interState), (l) => l.value),
        intraState: sum(nilLines.filter((l) => !l.interState), (l) => l.value),
        total: sum(nilLines, (l) => l.value),
      },
    },
    summary: {
      outputTax: outputGst,
      creditNoteTax: cnGst,
      debitNoteTax: dnGst,
      netOutputTax,
      openingItc,
      currentInputTaxCredit: currentInputGst,
      inputTaxCredit: totalInputTaxCredit,
      netPayable, // > 0 → pay to govt; < 0 → carried-forward ITC
    },
  });
}

// ── TDS report ───────────────────────────────────────────────────────────────
// TDS deducted BY buyers on our sales under Section 194Q (0.1% of the taxable
// sale value). This is a credit in our Form 26AS, claimed against income tax.
// A deduction is captured either on the collection receipt or, when a shipment
// was marked paid directly, on the dispatch - we count each exactly once, with
// the receipt taking precedence (mirrors the party-ledger dedup).
export async function getTdsReport(req: Request, res: Response) {
  const { from, to } = resolvePeriod(req);

  const receipts = await prisma.receipt.findMany({
    // A cancelled receipt's TDS was reversed too - it must not appear on a
    // statutory return.
    where: { tdsAmount: { gt: 0 }, date: { gte: from, lte: to }, cancelledAt: null },
    include: {
      party: true,
      saleDispatch: { include: { saleOrder: { include: { buyer: true } } } },
    },
    orderBy: { date: 'asc' },
  });

  // Dispatches whose TDS is already represented by a receipt row - suppress the
  // dispatch-level line so the same rupees aren't counted twice.
  const receiptCoveredDispatchIds = new Set(
    receipts.map((r) => r.saleDispatchId).filter((id): id is string => !!id)
  );

  const dispatches = await prisma.saleDispatch.findMany({
    where: {
      tdsAmount: { gt: 0 },
      OR: [
        { receivedDate: { gte: from, lte: to } },
        { deliveredDate: { gte: from, lte: to } },
        { AND: [{ receivedDate: null }, { deliveredDate: null }, { dispatchDate: { gte: from, lte: to } }] },
      ],
    },
    include: { saleOrder: { include: { buyer: true } } },
    orderBy: { dispatchDate: 'asc' },
  });

  type Entry = {
    id: string;
    date: string;
    deductorName: string;
    gstin: string | null;
    pan: string | null;
    invoiceNumber: string | null;
    section: string;
    saleValue: number;
    tdsRate: number;
    tdsAmount: number;
    source: 'RECEIPT' | 'DISPATCH';
  };

  const invoiceLabel = (d: {
    invoiceNumber: string | null;
    invoiceSeq: number | null;
    invoiceFy: string | null;
  } | null | undefined) =>
    d?.invoiceNumber ?? (d?.invoiceSeq && d?.invoiceFy ? `${d.invoiceSeq}/${d.invoiceFy}` : null);

  const entries: Entry[] = [];

  for (const rec of receipts) {
    const tds = r2(Number(rec.tdsAmount));
    const d = rec.saleDispatch;
    const buyer = d?.saleOrder.buyer ?? rec.party;
    const saleValue = d ? r2(d.weightKg * Number(d.saleOrder.ratePerKg)) : 0;
    entries.push({
      id: `REC-${rec.id}`,
      date: rec.date.toISOString(),
      deductorName: buyer?.name ?? 'Unknown',
      gstin: buyer?.gstin ?? null,
      pan: panFromGstin(buyer?.gstin),
      invoiceNumber: invoiceLabel(d),
      section: '194Q',
      saleValue,
      tdsRate: saleValue > 0 ? r2((tds / saleValue) * 100) : 0.1,
      tdsAmount: tds,
      source: 'RECEIPT',
    });
  }

  for (const d of dispatches) {
    if (receiptCoveredDispatchIds.has(d.id)) continue;
    const tds = r2(Number(d.tdsAmount));
    const buyer = d.saleOrder.buyer;
    const saleValue = r2(d.weightKg * Number(d.saleOrder.ratePerKg));
    entries.push({
      id: `DISP-${d.id}`,
      date: (d.receivedDate ?? d.deliveredDate ?? d.dispatchDate).toISOString(),
      deductorName: buyer.name,
      gstin: buyer.gstin,
      pan: panFromGstin(buyer.gstin),
      invoiceNumber: invoiceLabel(d),
      section: '194Q',
      saleValue,
      tdsRate: saleValue > 0 ? r2((tds / saleValue) * 100) : 0.1,
      tdsAmount: tds,
      source: 'DISPATCH',
    });
  }

  entries.sort((a, b) => a.date.localeCompare(b.date));

  // Roll up by deductor (buyer) for the 26AS-style reconciliation summary.
  const byDeductorMap = new Map<
    string,
    { deductorName: string; gstin: string | null; pan: string | null; entryCount: number; saleValue: number; tdsAmount: number }
  >();
  for (const e of entries) {
    const key = e.gstin ?? e.deductorName;
    const row = byDeductorMap.get(key) ?? {
      deductorName: e.deductorName,
      gstin: e.gstin,
      pan: e.pan,
      entryCount: 0,
      saleValue: 0,
      tdsAmount: 0,
    };
    row.entryCount += 1;
    row.saleValue = r2(row.saleValue + e.saleValue);
    row.tdsAmount = r2(row.tdsAmount + e.tdsAmount);
    byDeductorMap.set(key, row);
  }
  const byDeductor = [...byDeductorMap.values()].sort((a, b) => b.tdsAmount - a.tdsAmount);

  const totalSaleValue = r2(entries.reduce((a, e) => a + e.saleValue, 0));
  const totalTds = r2(entries.reduce((a, e) => a + e.tdsAmount, 0));

  res.json({
    period: { from: from.toISOString(), to: to.toISOString(), fy: computeFY(from) },
    entries,
    byDeductor,
    summary: {
      totalSaleValue,
      totalTds,
      entryCount: entries.length,
      deductorCount: byDeductor.length,
    },
  });
}

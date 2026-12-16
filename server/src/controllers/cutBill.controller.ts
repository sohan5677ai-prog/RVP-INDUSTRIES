import type { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { HttpError } from '../lib/httpError.js';
import { clean10DigitPhone } from '../lib/calc.js';
import { computeFY, reservePoSerials } from '../lib/poNumber.js';
import { getCompanyProfileRow } from './settings.controller.js';
import { TaxproService } from '../services/taxpro.service.js';
import { renderCutBillPdf } from '../lib/cutBillPdf.js';
import { renderEwbPdf } from '../lib/ewbPdf.js';
import { qrPngBuffer } from '../lib/qrcode.js';
import { gstStateName } from '../lib/gstStates.js';
import { logger } from '../lib/logger.js';
import { resolveCutBillDistance } from '../services/ewbDistance.service.js';
import { whatsappService } from '../services/whatsapp.service.js';
import { uploadBufferToStorage } from '../lib/upload.js';
import { mergePdfs } from '../lib/pdfMerge.js';
import { readStoredFile } from '../lib/storageRead.js';

// ─────────────────────────────────────────────────────────────────────────────
// Cut Bills: the purchase invoice + inward E-Way Bill RVP raises for a farmer
// (URP) purchase, on the approximate weight/price known when the lorry leaves.
// Standalone - never touches StockIn. The difference to the real weighbridge
// figures is squared up later with a credit/debit note. Active bills feed the
// GST report's input side (report.controller getGstReport).
// ─────────────────────────────────────────────────────────────────────────────

/** Series key in PoSerialCounter. Not a valid party nickname, so it can't collide. */
const SERIES_KEY = 'CUT-BILL';

/** File name the farmer and driver see: "Purchase-Bill-1-26-27". */
const pdfName = (b: { billNumber: string; billFy: string }) => `Purchase-Bill-${b.billNumber}-${b.billFy}`;

const r2 = (n: number) => Math.round(n * 100) / 100;

const billSchema = z.object({
  billDate: z.coerce.date(),
  /** Invoice number to use; blank = next in the FY. Lets the series carry on from the old Tally bills. */
  invoiceNo: z.coerce.number().int().positive().optional().nullable(),
  /** Raise the E-Way Bill straight after the invoice (the "Invoice + E-Way Bill" button). */
  withEwb: z.boolean().optional(),
  /** The APMC permit follows straight after, so the farmer's copy waits for it. */
  withApmc: z.boolean().optional(),
  /** The form's switch: send the party a WhatsApp copy too. Off unless asked for. */
  whatsappParty: z.boolean().optional(),
  partyId: z.string().optional().nullable(),
  farmerName: z.string().trim().min(1, 'Farmer name is required'),
  farmerGstin: z.string().trim().optional().nullable(),
  farmerPhone: z.string().trim().optional().nullable(),
  farmerAddress: z.string().trim().min(1, 'Address / village is required'),
  farmerPlace: z.string().trim().min(1, 'Place is required'),
  farmerPincode: z.coerce.number().int().min(100000, 'Invalid 6-digit pincode').max(999999, 'Invalid 6-digit pincode'),
  farmerStateCode: z.coerce.number().int().min(1).max(99).default(37),
  productName: z.string().trim().min(1).default('Tamarind Seed'),
  hsnCode: z.string().trim().regex(/^\d{4,8}$/, 'HSN must be 4-8 digits').default('1207'),
  weightKg: z.coerce.number().int().positive('Weight must be more than 0'),
  ratePerKg: z.coerce.number().positive('Rate must be more than 0'),
  gstRate: z.coerce.number().min(0).max(28).default(0),
  vehicleNumber: z.string().trim().optional().nullable(),
  transMode: z.string().default('1'),
  vehicleType: z.string().default('R'),
  distanceKm: z.coerce.number().int().min(0).default(0),
  transDocNo: z.string().trim().optional().nullable(),
  transDocDate: z.coerce.date().optional().nullable(),
  transporterId: z.string().trim().optional().nullable(),
  transporterName: z.string().trim().optional().nullable(),
  driverName: z.string().trim().optional().nullable(),
  driverPhone: z.string().trim().optional().nullable(),
  remarks: z.string().trim().optional().nullable(),
});

function amounts(weightKg: number, ratePerKg: number, gstRate: number) {
  const taxableValue = r2(weightKg * ratePerKg);
  const gstAmount = r2((taxableValue * gstRate) / 100);
  return { taxableValue, gstAmount, totalValue: r2(taxableValue + gstAmount) };
}

function toData(p: z.infer<typeof billSchema>) {
  const { taxableValue, gstAmount, totalValue } = amounts(p.weightKg, p.ratePerKg, p.gstRate);
  return {
    billDate: p.billDate,
    partyId: p.partyId || null,
    farmerName: p.farmerName,
    farmerGstin: p.farmerGstin ? p.farmerGstin.toUpperCase() : null,
    farmerPhone: p.farmerPhone || null,
    farmerAddress: p.farmerAddress,
    farmerPlace: p.farmerPlace,
    farmerPincode: p.farmerPincode,
    farmerStateCode: p.farmerStateCode,
    productName: p.productName,
    hsnCode: p.hsnCode,
    weightKg: p.weightKg,
    ratePerKg: p.ratePerKg,
    gstRate: p.gstRate,
    taxableValue,
    gstAmount,
    totalValue,
    vehicleNumber: p.vehicleNumber ? p.vehicleNumber.toUpperCase().replace(/\s+/g, '') : null,
    transMode: p.transMode,
    vehicleType: p.vehicleType,
    distanceKm: p.distanceKm,
    transDocNo: p.transDocNo || null,
    transDocDate: p.transDocDate || null,
    transporterId: p.transporterId || null,
    transporterName: p.transporterName || null,
    driverName: p.driverName || null,
    driverPhone: p.driverPhone || null,
    remarks: p.remarks || null,
    ...(p.whatsappParty !== undefined ? { whatsappParty: p.whatsappParty } : {}),
  };
}

const ewbActive = (b: { ewbNumber: string | null; ewbStatus: string | null }) => !!b.ewbNumber && b.ewbStatus !== 'CANCELLED';

export async function listCutBills(req: Request, res: Response) {
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
  const status = typeof req.query.status === 'string' && req.query.status ? req.query.status : undefined;
  const from = typeof req.query.from === 'string' && req.query.from ? new Date(req.query.from) : null;
  const to = typeof req.query.to === 'string' && req.query.to ? new Date(req.query.to) : null;
  if (to && typeof req.query.to === 'string' && req.query.to.length <= 10) to.setUTCHours(23, 59, 59, 999);

  const where: Record<string, unknown> = {};
  if (status) where.status = status;
  if (from || to) where.billDate = { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) };
  if (search) {
    where.OR = [
      { billNumber: { contains: search, mode: 'insensitive' } },
      { farmerName: { contains: search, mode: 'insensitive' } },
      { farmerPlace: { contains: search, mode: 'insensitive' } },
      { vehicleNumber: { contains: search, mode: 'insensitive' } },
      { ewbNumber: { contains: search } },
    ];
  }
  const rows = await prisma.cutBill.findMany({
    where,
    orderBy: [{ billDate: 'desc' }, { billSerial: 'desc' }],
  });
  // The APMC permit made from each bill: a finished one, else the latest try.
  const permits = await prisma.apmcPermit.findMany({
    where: { kind: 'PERMIT', cutBillId: { not: null } },
    orderBy: { createdAt: 'desc' },
    select: { id: true, cutBillId: true, status: true, portalPermitId: true, validUntil: true, pdfUrl: true },
  });
  const permitOf = new Map<string, (typeof permits)[number]>();
  for (const p of permits) {
    const kept = permitOf.get(p.cutBillId!);
    if (!kept || (!kept.portalPermitId && p.portalPermitId)) permitOf.set(p.cutBillId!, p);
  }
  res.json(
    rows.map((r) => {
      const p = permitOf.get(r.id);
      return {
        ...r,
        apmc: p
          ? { id: p.id, status: p.status, portalPermitId: p.portalPermitId, validUntil: p.validUntil, hasPdf: !!p.pdfUrl }
          : null,
      };
    }),
  );
}

export async function getCutBill(req: Request, res: Response) {
  const row = await prisma.cutBill.findUnique({ where: { id: req.params.id } });
  if (!row) throw new HttpError(404, 'Cut bill not found');
  res.json(row);
}

/** Next free invoice number in the FY of `date` (the counter, or past the highest used). */
async function nextSerial(fy: string) {
  const [counter, top] = await Promise.all([
    prisma.poSerialCounter.findUnique({ where: { seriesKey_fy: { seriesKey: SERIES_KEY, fy } } }),
    prisma.cutBill.aggregate({ where: { billFy: fy }, _max: { billSerial: true } }),
  ]);
  return Math.max(counter?.lastSerial ?? 0, top._max.billSerial ?? 0) + 1;
}

/** Approx distance from a farmer's PIN code to RVP, for the form to prefill. */
export async function getCutBillDistance(req: Request, res: Response) {
  const pin = typeof req.query.pincode === 'string' ? req.query.pincode : '';
  const d = await resolveCutBillDistance(pin);
  res.json({ km: d?.km ?? null, source: d?.source ?? null, detail: d?.detail ?? null });
}

/**
 * The distance an E-Way Bill goes out with: typed, else on the bill, else
 * worked out. 0 when it can't be: NIC then calculates it from the two PINs.
 */
async function ewbDistanceFor(bill: { id: string; farmerPincode: number; distanceKm: number }, typed?: unknown) {
  const manual = Number(typed) > 0 ? Number(typed) : bill.distanceKm > 0 ? bill.distanceKm : null;
  const d = await resolveCutBillDistance(bill.farmerPincode, manual, bill.id);
  return d?.km ?? 0;
}

export async function getNextCutBillNumber(req: Request, res: Response) {
  const date = typeof req.query.date === 'string' && req.query.date ? new Date(req.query.date) : new Date();
  const fy = computeFY(isNaN(date.getTime()) ? new Date() : date);
  res.json({ fy, next: await nextSerial(fy) });
}

/**
 * Take the copy that was waiting for this bill's E-Way Bill. True once only, so
 * it can never go twice.
 */
async function claimHeldCopy(id: string): Promise<boolean> {
  const { count } = await prisma.cutBill.updateMany({ where: { id, whatsappHeld: true }, data: { whatsappHeld: false } });
  return count > 0;
}

/** Automatic copy, in the background: a failed send is in WhatsAppLog, not an error on the save. */
function sendCopyLater(bill: { id: string; billNumber: string }) {
  void sendCutBillWhatsapp(bill.id, {}, true).catch((err) =>
    logger.warn(`[cut-bill] WhatsApp send failed for ${bill.billNumber}: ${err instanceof Error ? err.message : err}`)
  );
}

export async function createCutBill(req: Request, res: Response) {
  const parsed = billSchema.parse(req.body);
  const fy = computeFY(parsed.billDate);
  const hasPhone = !!((parsed.whatsappParty && parsed.farmerPhone) || parsed.driverPhone);
  const row = await prisma.$transaction(async (tx) => {
    let serial: number;
    if (parsed.invoiceNo) {
      serial = parsed.invoiceNo;
      const clash = await tx.cutBill.findFirst({ where: { billFy: fy, billSerial: serial }, select: { id: true } });
      if (clash) throw new HttpError(409, `Invoice No. ${serial} is already used in FY ${fy}`);
      // Keep the counter at or past the highest number handed out.
      await tx.poSerialCounter.upsert({
        where: { seriesKey_fy: { seriesKey: SERIES_KEY, fy } },
        create: { seriesKey: SERIES_KEY, fy, lastSerial: serial },
        update: {},
      });
      await tx.poSerialCounter.updateMany({
        where: { seriesKey: SERIES_KEY, fy, lastSerial: { lt: serial } },
        data: { lastSerial: serial },
      });
    } else {
      serial = await reservePoSerials(tx, SERIES_KEY, fy, 1);
      while (await tx.cutBill.findFirst({ where: { billFy: fy, billSerial: serial }, select: { id: true } })) {
        serial = await reservePoSerials(tx, SERIES_KEY, fy, 1);
      }
    }
    return tx.cutBill.create({
      data: {
        ...toData(parsed),
        billNumber: String(serial),
        billSerial: serial,
        billFy: fy,
        // With an E-Way Bill asked for, no copy goes out until it exists.
        whatsappHeld: !!parsed.withEwb && hasPhone,
        createdBy: req.user?.name ?? null,
      },
    });
  });

  // "Invoice + E-Way Bill": the invoice is saved either way; an E-Way Bill
  // failure is reported back so it can be retried from the row.
  // The WhatsApp copy waits for it: a lorry paper without its E-Way Bill must
  // not go out. It stays held on the bill and goes when the retry succeeds.
  if (parsed.withEwb) {
    let ewb;
    try {
      ewb = await TaxproService.generateCutBillEwb(row.id, { transDistance: await ewbDistanceFor(row) });
    } catch (err: any) {
      res.status(201).json({ bill: row, ewbError: err?.message || 'E-Way Bill generation failed', whatsappQueued: false, whatsappHeld: hasPhone });
      return;
    }
    const claimed = await claimHeldCopy(row.id).catch(() => false);
    // With APMC it goes with the permit instead: sendCutBillAfterPermit
    const send = claimed && !parsed.withApmc;
    res.status(201).json({ bill: { ...ewb.cutBill, whatsappHeld: false }, ewbNumber: ewb.ewbNumber, ewbMessage: ewb.message, whatsappQueued: send });
    if (send) sendCopyLater(row);
    return;
  }
  res.status(201).json({ bill: row, whatsappQueued: hasPhone });
  if (hasPhone) sendCopyLater(row);
}

export async function updateCutBill(req: Request, res: Response) {
  const existing = await prisma.cutBill.findUnique({ where: { id: req.params.id } });
  if (!existing) throw new HttpError(404, 'Cut bill not found');
  if (existing.status === 'CANCELLED') throw new HttpError(400, 'A cancelled cut bill cannot be edited');
  if (ewbActive(existing)) {
    throw new HttpError(400, `E-Way Bill ${existing.ewbNumber} is active on this bill. Cancel the E-Way Bill first, then edit.`);
  }
  const parsed = billSchema.parse(req.body);
  if (computeFY(parsed.billDate) !== existing.billFy) {
    throw new HttpError(400, `The bill date must stay in FY ${existing.billFy} (the number ${existing.billNumber} belongs to it).`);
  }
  const serial = parsed.invoiceNo ?? existing.billSerial;
  if (serial !== existing.billSerial) {
    const clash = await prisma.cutBill.findFirst({ where: { billFy: existing.billFy, billSerial: serial, id: { not: existing.id } } });
    if (clash) throw new HttpError(409, `Invoice No. ${serial} is already used in FY ${existing.billFy}`);
  }
  const row = await prisma.cutBill.update({
    where: { id: existing.id },
    data: { ...toData(parsed), billSerial: serial, billNumber: String(serial) },
  });
  res.json({ bill: row });
}

/** Cancels the bill itself. Its number is kept (never reused), and it drops out of GST. */
export async function cancelCutBill(req: Request, res: Response) {
  const existing = await prisma.cutBill.findUnique({ where: { id: req.params.id } });
  if (!existing) throw new HttpError(404, 'Cut bill not found');
  if (existing.status === 'CANCELLED') throw new HttpError(400, 'Already cancelled');
  if (ewbActive(existing)) {
    throw new HttpError(400, `Cancel E-Way Bill ${existing.ewbNumber} first, then cancel the bill.`);
  }
  const row = await prisma.cutBill.update({
    where: { id: existing.id },
    data: { status: 'CANCELLED', cancelledAt: new Date() },
  });
  res.json(row);
}

export async function generateCutBillEwb(req: Request, res: Response) {
  let bill;
  let result;
  try {
    bill = await prisma.cutBill.findUnique({ where: { id: req.params.id } });
    if (!bill) throw new Error('Cut bill not found');
    const body = req.body || {};
    result = await TaxproService.generateCutBillEwb(bill.id, { ...body, transDistance: await ewbDistanceFor(bill, body.transDistance) });
  } catch (err: any) {
    throw new HttpError(400, err?.message || 'E-Way Bill generation failed');
  }
  // The copy that was held when the first try failed.
  const send = await claimHeldCopy(bill.id).catch(() => false);
  res.json({ ...result, whatsappQueued: send });
  if (send) sendCopyLater(bill);
}

export async function cancelCutBillEwb(req: Request, res: Response) {
  const { cancelReason, cancelRemarks } = req.body || {};
  try {
    res.json(await TaxproService.cancelCutBillEwb(req.params.id, cancelReason || '3', cancelRemarks || 'Cancelled from ERP'));
  } catch (err: any) {
    throw new HttpError(400, err?.message || 'E-Way Bill cancel failed');
  }
}

type CutBillRow = NonNullable<Awaited<ReturnType<typeof prisma.cutBill.findUnique>>>;

/** Purchase invoice PDF (plain invoice, not an e-invoice), in the old Tally layout. */
async function buildInvoicePdf(bill: CutBillRow): Promise<Buffer> {
  const company = await getCompanyProfileRow();
  return renderCutBillPdf({
    company: {
      name: company.name,
      address: company.address,
      gstin: company.gstin,
      stateName: company.stateName,
      stateCode: company.stateCode,
      contact: company.contact,
    },
    farmer: {
      name: bill.farmerName,
      address: bill.farmerAddress,
      place: bill.farmerPlace,
      stateName: gstStateName(bill.farmerStateCode),
      pincode: String(bill.farmerPincode),
    },
    invoiceNumber: bill.billNumber,
    invoiceDate: bill.billDate,
    vehicleNumber: bill.vehicleNumber,
    destination: company.dispatchFromPlace || 'Punganur',
    line: { description: bill.productName, hsn: bill.hsnCode, quantityKg: bill.weightKg, ratePerKg: Number(bill.ratePerKg) },
    amount: Number(bill.totalValue),
    cancelled: bill.status === 'CANCELLED',
  });
}

export async function getCutBillInvoicePdf(req: Request, res: Response) {
  const bill = await prisma.cutBill.findUnique({ where: { id: req.params.id } });
  if (!bill) throw new HttpError(404, 'Cut bill not found');
  const buffer = await buildInvoicePdf(bill);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${pdfName(bill)}.pdf"`);
  res.send(buffer);
}

/** E-Way Bill print: TaxPro's official detailed print, else the in-house replica. */
async function buildEwbPdf(bill: CutBillRow & { ewbNumber: string; ewbDate: Date; ewbValidUpto: Date }): Promise<Buffer> {
  let buffer: Buffer;
  try {
    buffer = await TaxproService.printCutBillEwbPdf(bill.id);
  } catch (err) {
    logger.warn(`[cut-bill] official EWB print failed for ${bill.ewbNumber}, using replica: ${err instanceof Error ? err.message : err}`);
    const company = await getCompanyProfileRow();
    const companyStateCode = Number(company.gstin?.slice(0, 2)) || 37;
    buffer = await renderEwbPdf({
      // Inward: the farmer is "From", RVP is "To".
      company: {
        name: bill.farmerName,
        address: bill.farmerAddress,
        gstin: bill.farmerGstin || 'URP',
        stateName: gstStateName(bill.farmerStateCode),
        pincode: String(bill.farmerPincode),
      },
      buyer: {
        name: company.name,
        address: company.dispatchFromAddress1 || company.address,
        gstin: company.gstin,
        stateName: company.stateName,
        pincode: company.dispatchFromPincode || company.pincode,
      },
      dispatchFrom: { place: bill.farmerPlace, address1: bill.farmerAddress, pincode: String(bill.farmerPincode) },
      shipToPlace: company.dispatchFromPlace,
      transport: { transMode: bill.transMode, transDocNo: bill.transDocNo, transDocDate: bill.transDocDate },
      invoiceNumber: bill.billNumber,
      invoiceDate: bill.billDate,
      vehicleNumber: bill.vehicleNumber,
      line: { description: bill.productName, hsn: bill.hsnCode, quantityKg: bill.weightKg, ratePerKg: Number(bill.ratePerKg) },
      gstRate: Number(bill.gstRate) / 100,
      ewbNumber: bill.ewbNumber,
      ewbDate: bill.ewbDate,
      ewbValidUpto: bill.ewbValidUpto,
      ewbDistance: bill.distanceKm,
      dispatchDate: bill.billDate,
      qrPngBuffer: await qrPngBuffer(bill.ewbNumber),
      typeLabel: 'Inward - Supply',
      docTypeLabel: 'Bill of Supply',
      nilRatedNE: true,
      generatedBy: company.gstin,
      sameState: bill.farmerStateCode === companyStateCode,
    });
  }
  return buffer;
}

const hasEwbPrint = (b: CutBillRow): b is CutBillRow & { ewbNumber: string; ewbDate: Date; ewbValidUpto: Date } =>
  !!b.ewbNumber && !!b.ewbDate && !!b.ewbValidUpto;

export async function getCutBillEwbPdf(req: Request, res: Response) {
  const bill = await prisma.cutBill.findUnique({ where: { id: req.params.id } });
  if (!bill || !hasEwbPrint(bill)) throw new HttpError(404, 'No E-Way Bill on this cut bill');
  const buffer = await buildEwbPdf(bill);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="EWB-${bill.ewbNumber}.pdf"`);
  res.send(buffer);
}

/**
 * Everything raised for the lorry as one PDF: invoice, then the active E-Way
 * Bill, then the APMC permit. `failed` names what exists but could not be added.
 */
async function buildPackPdf(bill: CutBillRow): Promise<{ buffer: Buffer; failed: string[] }> {
  let buffer = await buildInvoicePdf(bill);
  const failed: string[] = [];
  const add = async (name: string, build: () => Promise<Buffer>) => {
    try {
      buffer = await mergePdfs([buffer, await build()]);
    } catch (err) {
      failed.push(name);
      logger.warn(`[cut-bill] ${name} left out of the PDF for ${bill.billNumber}: ${err instanceof Error ? err.message : err}`);
    }
  };
  if (hasEwbPrint(bill) && bill.ewbStatus !== 'CANCELLED') await add('E-Way Bill', () => buildEwbPdf(bill));
  const permit = await prisma.apmcPermit.findFirst({
    where: { cutBillId: bill.id, portalPermitId: { not: null }, pdfUrl: { not: null } },
    orderBy: { createdAt: 'desc' },
    select: { pdfUrl: true },
  });
  if (permit) {
    await add('APMC permit', async () => {
      const pdf = await readStoredFile(permit.pdfUrl);
      if (!pdf) throw new Error('stored file could not be read');
      return pdf;
    });
  }
  return { buffer, failed };
}

/** GET /cut-bills/:id/pack/pdf - invoice + E-Way Bill + APMC permit, one file to print. */
export async function getCutBillPackPdf(req: Request, res: Response) {
  const bill = await prisma.cutBill.findUnique({ where: { id: req.params.id } });
  if (!bill) throw new HttpError(404, 'Cut bill not found');
  const { buffer, failed } = await buildPackPdf(bill);
  // A lorry must not leave with a page quietly missing.
  if (failed.length) throw new HttpError(502, `Could not add the ${failed.join(' and the ')} to the PDF. Try again, or print it separately.`);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${pdfName(bill)}-all.pdf"`);
  res.send(buffer);
}

/**
 * The permit's PDF has arrived: send the farmer the copy that was held back for
 * it. Claims the flag first, so fetching the PDF again never sends twice.
 */
export async function sendCutBillAfterPermit(permitId: string) {
  const claimed = await prisma.apmcPermit.updateMany({ where: { id: permitId, whatsappBill: true }, data: { whatsappBill: false } });
  if (!claimed.count) return;
  const p = await prisma.apmcPermit.findUnique({ where: { id: permitId }, select: { cutBillId: true } });
  if (p?.cutBillId) await sendCutBillWhatsapp(p.cutBillId, {}, true);
}

/**
 * The cut bill PDF (with the active E-Way Bill and the APMC permit appended) to
 * the party and the driver, on the cut_bill template. Numbers given here replace
 * the ones on the bill (null = leave that person out) and are saved on it.
 * `auto` = not sent by hand: the party is left out unless the bill's switch is on.
 * Office copy rides along as usual.
 */
async function sendCutBillWhatsapp(id: string, to: { phone?: string | null; driverPhone?: string | null } = {}, auto = false) {
  let bill = await prisma.cutBill.findUnique({ where: { id } });
  if (!bill) throw new HttpError(404, 'Cut bill not found');
  if (bill.status === 'CANCELLED') throw new HttpError(400, 'This cut bill is cancelled');
  if (to.phone !== undefined || to.driverPhone !== undefined) {
    bill = await prisma.cutBill.update({
      where: { id },
      data: {
        ...(to.phone !== undefined ? { farmerPhone: to.phone?.trim() || null } : {}),
        ...(to.driverPhone !== undefined ? { driverPhone: to.driverPhone?.trim() || null } : {}),
      },
    });
  }
  // One number entered in both places gets one copy.
  const seen = new Set<string>();
  const phones = [auto && !bill.whatsappParty ? null : bill.farmerPhone, bill.driverPhone].filter((p): p is string => {
    const key = clean10DigitPhone(p);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (!phones.length) throw new HttpError(400, 'No phone number on this cut bill');

  const withEwb = hasEwbPrint(bill) && bill.ewbStatus !== 'CANCELLED';
  const { buffer } = await buildPackPdf(bill);
  const url = await uploadBufferToStorage(buffer, 'application/pdf', '.pdf');
  return whatsappService.sendCutBill({
    farmerName: bill.farmerName,
    phones,
    billNumber: bill.billNumber,
    billDate: bill.billDate,
    weightKg: bill.weightKg,
    ratePerKg: Number(bill.ratePerKg),
    totalValue: Number(bill.totalValue),
    vehicleNumber: bill.vehicleNumber,
    ewbNumber: withEwb ? bill.ewbNumber : null,
    billId: bill.id,
    document: { url, filename: `${pdfName(bill)}.pdf` },
  });
}

/** POST /cut-bills/:id/whatsapp { phone?, driverPhone? } - (re)send the document. */
export async function whatsappCutBill(req: Request, res: Response) {
  const to = z
    .object({ phone: z.string().trim().optional().nullable(), driverPhone: z.string().trim().optional().nullable() })
    .parse(req.body ?? {});
  const result = await sendCutBillWhatsapp(req.params.id, to);
  if (!result.ok && !result.skipped) throw new HttpError(502, result.error ?? 'WhatsApp send failed');
  res.json(result);
}

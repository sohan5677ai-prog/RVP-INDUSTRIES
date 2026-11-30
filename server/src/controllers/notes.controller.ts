import type { Request, Response } from 'express';
import { prisma } from '../lib/prisma.js';
import { HttpError } from '../lib/httpError.js';
import { createNoteSchema } from '../schemas/note.schema.js';
import { reserveNoteSerial, formatNoteNumber } from '../lib/noteNumber.js';
import { indianFinancialYear } from '../lib/invoice.js';
import { renderNotePdf, type NotePdfData } from '../lib/notePdf.js';
import { getCompanyProfileRow } from './settings.controller.js';
import { emailService } from '../services/email.service.js';
import { resolveProductHsn } from '../lib/calc.js';
import { creditNoteEmailHtml, debitNoteEmailHtml } from '../lib/emailTemplates.js';
import { TaxproService } from '../services/taxpro.service.js';
import { qrPngBuffer } from '../lib/qrcode.js';
import { z } from 'zod';
import { whatsappService } from '../services/whatsapp.service.js';
import { uploadBufferToStorage } from '../lib/upload.js';

async function runTaxpro<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof HttpError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    throw new HttpError(502, message);
  }
}

const cancelNoteSchema = z.object({
  cancelReason: z.string().default('1'),
  cancelRemarks: z.string().optional().default('Cancelled from ERP'),
});

const PRODUCT_FALLBACK: Record<string, string> = {
  PAPPU: 'Tamarind Seed Kernel',
  HUSK: 'Tamarind Husk',
  WASTE: 'Tamarind Waste',
  TPS: 'Broken Seed',
  SHELL: 'Tamarind Shell',
  PRECLEANER_DUST: 'Precleaner Dust',
  NALLA_POKKULU: 'Nalla Pokkulu',
  NALLA_CHINTAPANDU: 'Nalla Chintapandu',
};

type Kind = 'CREDIT' | 'DEBIT';

/** Fallback GST % for a shortage credit note when Settings has no rate for the
 *  commodity. A shortage is never tax-free on a taxable sale. */
const DEFAULT_GST_RATE = 5;

function model(kind: Kind) {
  return kind === 'CREDIT' ? prisma.creditNote : prisma.debitNote;
}

export function listNotes(kind: Kind) {
  return async (req: Request, res: Response) => {
    const partyId = req.query.partyId as string | undefined;
    const rows = await (model(kind) as any).findMany({
      where: partyId ? { partyId } : undefined,
      include: { party: true, saleDispatch: true },
      orderBy: { createdAt: 'desc' },
    });
    res.json(rows);
  };
}

export function getNote(kind: Kind) {
  return async (req: Request, res: Response) => {
    const row = await (model(kind) as any).findUnique({
      where: { id: req.params.id },
      include: { party: true, saleDispatch: true },
    });
    if (!row) throw new HttpError(404, `${kind === 'CREDIT' ? 'Credit' : 'Debit'} note not found`);
    res.json(row);
  };
}

export function createNote(kind: Kind) {
  return async (req: Request, res: Response) => {
    const data = createNoteSchema.parse(req.body);
    const party = await prisma.party.findUnique({ where: { id: data.partyId } });
    if (!party) throw new HttpError(404, 'Party not found');

    if (data.saleDispatchId) {
      const dispatch = await prisma.saleDispatch.findUnique({ where: { id: data.saleDispatchId } });
      if (!dispatch) throw new HttpError(404, 'Sale dispatch not found');
    }

    const noteDate = data.noteDate ?? new Date();
    const fy = indianFinancialYear(noteDate);
    const seriesKey = kind === 'CREDIT' ? 'CN' : 'DN';
    const company = await getCompanyProfileRow();
    const prefix = company.invoicePrefix || 'RVP';

    const gstAmount = Math.round(data.taxableValue * (data.gstRate / 100) * 100) / 100;
    const totalAmount = data.taxableValue + gstAmount;

    const created = await prisma.$transaction(async (tx) => {
      const seq = await reserveNoteSerial(tx, seriesKey, fy);
      const noteNumber = formatNoteNumber(prefix, seriesKey, seq, fy);
      const createData = {
        noteNumber,
        noteSeq: seq,
        noteFy: fy,
        noteDate,
        partyId: data.partyId,
        saleDispatchId: data.saleDispatchId,
        reason: data.reason,
        quantity: data.quantity,
        rate: data.rate,
        taxableValue: data.taxableValue,
        gstRate: data.gstRate,
        gstAmount,
        totalAmount,
      };
      if (kind === 'CREDIT') return tx.creditNote.create({ data: createData, include: { party: true, saleDispatch: true } });
      return tx.debitNote.create({ data: createData, include: { party: true, saleDispatch: true } });
    });

    res.status(201).json(created);
  };
}

export function deleteNote(kind: Kind) {
  return async (req: Request, res: Response) => {
    const id = req.params.id;
    const row = await (model(kind) as any).findUnique({
      where: { id },
      include: { emailLogs: true },
    });
    if (!row) throw new HttpError(404, `${kind === 'CREDIT' ? 'Credit' : 'Debit'} note not found`);

    await prisma.$transaction(async (tx) => {
      if (row.emailLogs && row.emailLogs.length > 0) {
        if (kind === 'CREDIT') {
          await tx.emailLog.deleteMany({ where: { creditNoteId: id } });
        } else {
          await tx.emailLog.deleteMany({ where: { debitNoteId: id } });
        }
      }
      if (kind === 'CREDIT') {
        await tx.creditNote.delete({ where: { id } });
      } else {
        await tx.debitNote.delete({ where: { id } });
      }
    });

    res.json({ ok: true, message: `${kind === 'CREDIT' ? 'Credit' : 'Debit'} note deleted` });
  };
}

async function buildNotePdfData(kind: Kind, id: string) {
  const row = await (model(kind) as any).findUnique({
    where: { id },
    include: {
      party: true,
      saleDispatch: {
        include: {
          saleOrder: {
            include: {
              buyer: true,
              broker: true,
            },
          },
        },
      },
    },
  }) as any;
  if (!row) throw new HttpError(404, `${kind === 'CREDIT' ? 'Credit' : 'Debit'} note not found`);

  const [company, taxRows] = await Promise.all([
    getCompanyProfileRow(),
    prisma.productTaxInfo.findMany(),
  ]);

  const partyGstin = row.party.gstin ?? null;
  const partyStateCode = partyGstin && /^\d{2}/.test(partyGstin) ? partyGstin.slice(0, 2) : null;

  const dispatch = row.saleDispatch;
  const order = dispatch?.saleOrder;

  // Consignee and Buyer details
  const consignee = {
    name: order?.buyer?.name || row.party.name,
    address: order?.buyerAddress || row.party.address,
    gstin: order?.buyerGstin || partyGstin,
    stateName: order?.buyerState || row.party.state,
    stateCode: (order?.buyerGstin && /^\d{2}/.test(order.buyerGstin) ? order.buyerGstin.slice(0, 2) : partyStateCode),
  };

  const buyer = {
    name: row.party.name,
    address: row.party.address,
    gstin: partyGstin,
    stateName: row.party.state,
    stateCode: partyStateCode,
  };

  // Product & HSN resolution
  const tax = taxRows.find((t) => t.product === order?.product);
  const description = tax?.description || (order?.product ? PRODUCT_FALLBACK[order.product] : null) || row.reason;
  const hsn = resolveProductHsn(row.party, tax, order?.gstExempt, '1207');

  // Quantity and Rate calculation
  let ratePerKg = row.rate != null ? Number(row.rate) : (order?.ratePerKg != null && Number(order.ratePerKg) > 0 ? Number(order.ratePerKg) : null);
  let quantityKg: number | null = row.quantity != null ? Number(row.quantity) : null;
  if (quantityKg == null) {
    if (dispatch?.shortageKg && dispatch.shortageKg > 0) {
      quantityKg = dispatch.shortageKg;
    } else if (ratePerKg && ratePerKg > 0) {
      const derived = Math.round(Number(row.taxableValue) / ratePerKg);
      if (derived > 0) quantityKg = derived;
    } else if (dispatch?.weightKg && Math.abs(dispatch.weightKg * (ratePerKg ?? 0) - Number(row.taxableValue)) < 2) {
      quantityKg = dispatch.weightKg;
    }
  }

  // Original invoice details
  const origInvNo = dispatch?.invoiceNumber ?? null;
  const origInvDate = dispatch?.invoiceDate ?? dispatch?.dispatchDate ?? null;

  const pdfData: NotePdfData = {
    kind,
    company: {
      name: company.name,
      address: company.address,
      gstin: company.gstin,
      stateName: company.stateName,
      stateCode: company.stateCode,
      contact: company.contact,
      email: (company as any).email || 'rvpindustries2024@gmail.com',
      signatureHeight: company.signatureHeight ?? 55,
      stampSize: company.stampSize ?? 95,
      bankAccountName: company.bankAccountName,
      bankName: company.bankName,
      bankAccountNumber: company.bankAccountNumber,
      bankBranchIfsc: company.bankBranchIfsc,
    },
    consignee,
    buyer,
    noteNumber: row.noteNumber,
    noteDate: row.noteDate,
    ewbNumber: dispatch?.ewbNumber ?? null,
    originalInvoiceNumber: origInvNo,
    originalInvoiceDate: origInvDate,
    otherReferences: order?.broker?.name ?? null,
    poNumber: order?.poNumber ?? null,
    poDate: order?.poDate ?? null,
    dispatchedThrough: 'Road',
    destination: order?.destination || row.party.destination || row.party.state || null,
    motorVehicleNo: dispatch?.vehicleNumber ?? null,
    line: {
      description,
      hsn,
      quantityKg,
      ratePerKg: ratePerKg ?? (quantityKg && quantityKg > 0 ? Number(row.taxableValue) / quantityKg : null),
      unit: 'Kgs',
    },
    taxableValue: Number(row.taxableValue),
    gstRate: Number(row.gstRate),
    gstAmount: Number(row.gstAmount),
    totalAmount: Number(row.totalAmount),
    reason: row.reason,
    referenceInvoiceNumber: origInvNo,
    irn: row.irn ? {
      irn: row.irn,
      ackNo: row.irnAckNo,
      ackDate: row.irnAckDate,
      signedQr: row.irnSignedQr,
      qrPngBuffer: row.irnSignedQr ? await qrPngBuffer(row.irnSignedQr) : undefined,
    } : null,
  };

  return { row, company, pdfData };
}

export function getNotePdf(kind: Kind) {
  return async (req: Request, res: Response) => {
    const { row, pdfData } = await buildNotePdfData(kind, req.params.id);
    const buffer = await renderNotePdf(pdfData);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${row.noteNumber.replace(/\//g, '-')}.pdf"`);
    res.send(buffer);
  };
}

export async function sendNoteEmailById(kind: Kind, id: string) {
  const { row, company, pdfData } = await buildNotePdfData(kind, id);
  if (!row.party.email) throw new HttpError(400, `${row.party.name} has no email on file - add one in Parties first`);

  const buffer = await renderNotePdf(pdfData);
  const title = kind === 'CREDIT' ? 'Credit Note' : 'Debit Note';

  const noteEmailData = {
    partyName: row.party.name,
    [kind === 'CREDIT' ? 'creditNoteNumber' : 'debitNoteNumber']: row.noteNumber,
    [kind === 'CREDIT' ? 'creditNoteDate' : 'debitNoteDate']: row.noteDate,
    amount: Number(row.totalAmount),
    againstInvoice: pdfData.originalInvoiceNumber,
    reason: row.reason,
    companyName: company.name,
    companyAddress: company.address,
    companyGstin: company.gstin,
    companyContact: company.contact,
  };

  const html =
    kind === 'CREDIT'
      ? creditNoteEmailHtml(noteEmailData as any)
      : debitNoteEmailHtml(noteEmailData as any);

  const brokerEmail = row.saleDispatch?.saleOrder?.broker?.email?.trim() || undefined;
  const companyBcc = (company as any).companyBccEmail?.trim() || undefined;

  return emailService.sendDocumentEmail({
    party: { id: row.party.id, email: row.party.email, name: row.party.name },
    documentType: kind === 'CREDIT' ? 'CREDIT_NOTE' : 'DEBIT_NOTE',
    referenceLabel: row.noteNumber,
    creditNoteId: kind === 'CREDIT' ? row.id : undefined,
    debitNoteId: kind === 'DEBIT' ? row.id : undefined,
    subject: `${title} ${row.noteNumber} - ${company.name}`,
    html,
    attachments: [{ filename: `${row.noteNumber.replace(/\//g, '-')}.pdf`, content: buffer }],
    cc: brokerEmail ? [brokerEmail] : undefined,
    bcc: companyBcc ? [companyBcc] : undefined,
  });
}

/**
 * POST /credit-notes/:id/whatsapp (and debit) - the note PDF to the party on
 * the e_invoice template (document header). Office copy rides along as usual.
 */
export function whatsappNote(kind: Kind) {
  return async (req: Request, res: Response) => {
    const { row, pdfData } = await buildNotePdfData(kind, req.params.id);
    if (!row.party.phone && !row.party.phone2) throw new HttpError(400, `${row.party.name} has no phone number on file`);
    const buffer = await renderNotePdf(pdfData);
    const filename = `${row.noteNumber.replace(/\//g, '-')}.pdf`;
    const url = await uploadBufferToStorage(buffer, 'application/pdf', '.pdf');
    const result = await whatsappService.sendGstNote({
      partyName: row.party.name,
      phones: [row.party.phone, row.party.phone2],
      kind,
      noteNumber: row.noteNumber,
      noteDate: row.noteDate,
      againstInvoice: pdfData.originalInvoiceNumber ?? null,
      reason: row.reason,
      taxableValue: Number(row.taxableValue),
      gstAmount: Number(row.gstAmount),
      totalAmount: Number(row.totalAmount),
      noteId: row.id,
      language: row.party.waLanguage,
      document: { url, filename },
    });
    if (!result.ok && !result.skipped) throw new HttpError(502, result.error ?? 'WhatsApp send failed');
    res.json(result);
  };
}

export function emailNote(kind: Kind) {
  return async (req: Request, res: Response) => {
    const result = await sendNoteEmailById(kind, req.params.id);
    if (!result.ok) throw new HttpError(502, result.error || 'Failed to send email');
    res.json(result);
  };
}

/**
 * Shortages with no formal CreditNote document raised yet - either the expected
 * amount from a buyer-kata mismatch (SaleDispatch.creditNoteAmount, recorded at
 * Mark-as-Delivered) or the amount the buyer actually deducted at payment time
 * (Receipt.shortageAmount). The receipt-level figure wins where both exist, since
 * it is the settled one. Note that only the receipt-level figure has hit the party
 * ledger: a kata shortage is an expectation until the money lands, so a note listed
 * off the dispatch-level amount alone is raised ahead of the ledger, and its
 * quantity can still move when the buyer pays.
 *
 * A shortage credit note ALWAYS carries GST at the commodity's configured rate (5%
 * by default) - a credit note follows the tax treatment of the supply it reverses,
 * so a taxable sale cannot be reversed tax-free. Only a genuinely GST-exempt sale
 * yields a 0% note.
 *
 * The note is priced the same way as the invoice it reverses: taxable value is
 * shortageKg × ratePerKg at the GST-EXCLUSIVE sale rate, then GST is added on top.
 * It is deliberately NOT derived by dividing the rate back out of the stored
 * shortage amount - those amounts are GST-inclusive, so any that were keyed in
 * already-grossed-up carry 5% twice, and dividing once would leave the surplus
 * sitting in the taxable base. Pricing off the kata quantity keeps the note
 * internally consistent no matter what was stored.
 *
 * Only a shipment with no buyer kata slip at all falls back to the stored amount,
 * since there is no quantity to price from; there the rate is divided back out and
 * the quantity worked backwards, both flagged as approximate.
 */
export async function listPendingCreditNotes(_req: Request, res: Response) {
  const [dispatches, taxInfo] = await Promise.all([
    prisma.saleDispatch.findMany({
      where: {
        OR: [{ creditNoteAmount: { gt: 0 } }, { receipts: { some: { shortageAmount: { gt: 0 } } } }],
      },
      include: {
        saleOrder: { include: { buyer: true } },
        receipts: true,
        creditNotes: true,
      },
      orderBy: { dispatchDate: 'desc' },
    }),
    prisma.productTaxInfo.findMany({ select: { product: true, gstRate: true } }),
  ]);

  const rateByProduct = new Map(taxInfo.map((t) => [String(t.product), Number(t.gstRate)]));

  const pending = dispatches
    .filter((d) => d.creditNotes.length === 0)
    .map((d) => {
      const order = d.saleOrder;
      const rate = Number(order.ratePerKg);
      // 5% unless Settings says otherwise for this commodity; 0 only when the
      // underlying sale is genuinely exempt.
      const gstRate = order.gstExempt ? 0 : (rateByProduct.get(order.product) ?? DEFAULT_GST_RATE);

      const receiptShortage = d.receipts.find((r) => Number(r.shortageAmount ?? 0) > 0);
      // What actually came off the party ledger. GST-inclusive.
      const ledgerAmount = round2(
        receiptShortage ? Number(receiptShortage.shortageAmount) : Number(d.creditNoteAmount ?? 0),
      );

      const kataKg = Number(d.shortageKg ?? 0);
      // Price off the buyer's kata slip at the GST-exclusive sale rate whenever we
      // have one, so the note is built exactly like the invoice line it reverses.
      // Without a kata slip the stored amount is all we have, so divide the rate
      // back out of it and work the quantity backwards.
      const taxableValue = kataKg > 0
        ? round2(kataKg * rate)
        : round2(ledgerAmount / (1 + gstRate / 100));
      const gstAmount = round2(taxableValue * (gstRate / 100));
      const totalAmount = round2(taxableValue + gstAmount);
      const shortageKg = kataKg > 0 ? kataKg : rate > 0 ? Math.round(taxableValue / rate) : 0;

      return {
        saleDispatchId: d.id,
        invoiceNumber: d.invoiceNumber,
        date: receiptShortage ? receiptShortage.date : (d.receivedDate ?? d.deliveredDate ?? d.dispatchDate),
        partyId: order.buyerId,
        partyName: order.buyer.name,
        shortageKg,
        /** True when shortageKg was derived from the amount, not a buyer kata slip. */
        shortageKgDerived: !(kataKg > 0),
        taxableValue,
        gstRate,
        gstAmount,
        totalAmount,
        /** Deduction already posted to the ledger - shown when it disagrees with the
         *  note, which means the stored figure was keyed in wrong (usually GST twice). */
        ledgerAmount,
        source: receiptShortage ? ('RECEIPT' as const) : ('DISPATCH' as const),
      };
    })
    .filter((p) => p.totalAmount > 0);

  res.json(pending);
}

function round2(n: number) {
  return Math.round(n * 100) / 100;
}

export function generateNoteEinvoice(kind: Kind) {
  return async (req: Request, res: Response) => {
    const { id } = req.params;
    const note = await (model(kind) as any).findUnique({
      where: { id },
      include: { party: true },
    });
    if (!note) throw new HttpError(404, `${kind === 'CREDIT' ? 'Credit' : 'Debit'} note not found`);
    if (note.status === 'CANCELLED') throw new HttpError(400, 'Cannot generate e-Invoice for a cancelled note');
    if (note.irn && note.irnStatus !== 'CANCELLED') {
      throw new HttpError(400, 'Active E-Invoice IRN already generated for this note');
    }

    const result = await runTaxpro(() => TaxproService.generateNoteIRN(id, kind));

    const updated = await (model(kind) as any).update({
      where: { id },
      data: {
        irn: result.irn,
        irnAckNo: result.ackNo,
        irnAckDate: result.ackDate,
        irnSignedQr: result.signedQr,
        irnStatus: 'GENERATED',
      },
      include: { party: true, saleDispatch: true },
    });

    res.json({ updated, message: result.message });
  };
}

export function cancelNoteEinvoice(kind: Kind) {
  return async (req: Request, res: Response) => {
    const { id } = req.params;
    const { cancelReason, cancelRemarks } = cancelNoteSchema.parse(req.body);

    const note = await (model(kind) as any).findUnique({ where: { id } });
    if (!note) throw new HttpError(404, `${kind === 'CREDIT' ? 'Credit' : 'Debit'} note not found`);
    if (!note.irn) throw new HttpError(400, 'No E-Invoice found to cancel');
    if (note.irnStatus === 'CANCELLED') throw new HttpError(400, 'E-Invoice is already cancelled');

    const result = await runTaxpro(() => TaxproService.cancelNoteIRN(id, kind, cancelReason, cancelRemarks));

    const updated = await (model(kind) as any).update({
      where: { id },
      data: {
        irnStatus: 'CANCELLED',
        irnCancelledDate: result.cancelledDate,
      },
      include: { party: true, saleDispatch: true },
    });

    res.json({ updated, message: result.message });
  };
}

import { logger } from '../lib/logger.js';
import type { Request, Response } from 'express';
import type { Prisma, WaLanguage } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { HttpError } from '../lib/httpError.js';
import { resolvePaymentContract } from './unfixedContract.controller.js';
import { createPaymentSchema, listPaymentsSchema, updatePaymentSchema } from '../schemas/payment.schema.js';
import { LedgerService } from '../services/ledger.service.js';
import { extractTransactionData } from '../lib/gemini.js';
import { uploadFileToStorage } from '../lib/upload.js';
import { whatsappService, type LorryPaymentDetails, resolveKnmTransportRecipient } from '../services/whatsapp.service.js';
import { calcKataFee, calcHamali, pappuLoadingHamali, findCompanyVehicle, isVehicleExempt } from '../lib/calc.js';
import { cancelDocument } from '../services/reversal.service.js';

/**
 * Read an uploaded payment screenshot (bank/UPI/cheque) with Gemini and return
 * the fields it could extract, so the client can pre-fill the payment form. The
 * counterparty here is whoever WE PAID, so we offer suppliers + brokers as the
 * known-party candidates for matching. Nothing is persisted.
 */
export async function extractPaymentScreenshot(req: Request, res: Response) {
  if (!req.file) throw new HttpError(400, 'Screenshot file is required');
  const [parties, brokers] = await Promise.all([
    prisma.party.findMany({ where: { type: { notIn: ['BUYER', 'HAMALI_TEAM'] } }, select: { name: true } }),
    prisma.broker.findMany({ select: { name: true } }),
  ]);
  const candidates = [
    ...new Set([...parties.map((p) => p.name), ...brokers.map((b) => b.name)].filter(Boolean)),
  ];
  const data = await extractTransactionData(req.file.buffer, req.file.mimetype, 'payment', candidates);
  logger.info('[extract:payment]', JSON.stringify(data));
  res.json(data);
}

export async function listPayments(req: Request, res: Response) {
  const { skip, take, all, excludeSetOffs, search } = listPaymentsSchema.parse(req.query);
  const include = { party: true, broker: true };

  const conditions: Prisma.PaymentWhereInput[] = [];
  if (excludeSetOffs === 'true' || all !== 'true') {
    conditions.push({ setOffId: null });
  }

  if (search && search.trim()) {
    const q = search.trim();
    conditions.push({
      OR: [
        { party: { name: { contains: q, mode: 'insensitive' } } },
        { broker: { name: { contains: q, mode: 'insensitive' } } },
        { payee: { contains: q, mode: 'insensitive' } },
        { reference: { contains: q, mode: 'insensitive' } },
        { description: { contains: q, mode: 'insensitive' } },
        { lorryNumber: { contains: q, mode: 'insensitive' } },
        { type: { contains: q, mode: 'insensitive' } },
      ],
    });
  }

  // A cancelled payment stays in the table but must not count: the Purchase
  // Dues and Payment Planner pages sum this list client-side, so leaving them
  // in would overstate what a supplier has been paid. `includeCancelled=true`
  // is for the register, where seeing what was withdrawn is the point.
  if (req.query.includeCancelled !== 'true') {
    conditions.push({ cancelledAt: null });
  }

  const where: Prisma.PaymentWhereInput = conditions.length > 0 ? { AND: conditions } : {};

  // all=true → the whole history as a plain array. The Purchase Dues / Payment
  // Planner / ledger pages match payments to bills via FIFO across a supplier's
  // FULL payment history, so they must never be capped. This shape is unchanged.
  if (all === 'true') {
    const payments = await prisma.payment.findMany({ where, orderBy: { date: 'desc' }, include });
    res.json(payments);
    return;
  }

  // Otherwise a server-paginated page for the Payments register: return just the
  // requested slice plus the grand total, so the page renders a server-driven
  // pager instead of downloading every payment on first load.
  const [rows, total] = await Promise.all([
    prisma.payment.findMany({ where, skip, take, orderBy: { date: 'desc' }, include }),
    prisma.payment.count({ where }),
  ]);
  res.json({ rows, total });
}

async function resolveLorryPaymentDetails(data: {
  date: Date;
  amount: number;
  reference?: string | null;
  lorryNumber?: string | null;
  description?: string | null;
  purchaseId?: string | null;
  tripId?: string | null;
  driverPhone?: string | null;
  driverName?: string | null;
  screenshotUrl?: string | null;
}): Promise<{ details: LorryPaymentDetails; phone: string | null; phone2: string | null; name: string } | null> {
  const lorryNo = data.lorryNumber?.trim() || null;
  if (!lorryNo) return null;

  // Try extracting tripId from explicit field or fallback from description [tripId] or purchaseId
  let tripId: string | null = data.tripId || data.purchaseId || null;
  if (!tripId && data.description) {
    const m = data.description.match(/\[([a-zA-Z0-9_\-]+)\]/);
    if (m) tripId = m[1];
  }

  let grossFreight = 0;
  let kata = 0;
  let hamali = 0;
  let otherDeductions = 0;
  let netPayable = 0;
  let destination = '-';
  let phone: string | null = data.driverPhone?.trim() || null;
  /** A second contact to tell, set only when the payee is a two-contact agency. */
  let phone2: string | null = null;
  let name = data.driverName?.trim() ? `${data.driverName.trim()} (Lorry ${lorryNo})` : `Transporter (Lorry ${lorryNo})`;

  let foundTrip = false;

  // 1. Try SaleDispatch by ID
  if (tripId && !tripId.startsWith('husk-') && !tripId.startsWith('seed-') && !tripId.startsWith('dust-')) {
    const dispatch = await prisma.saleDispatch.findUnique({
      where: { id: tripId },
      include: { saleOrder: { include: { buyer: true } }, transport: true },
    }).catch(() => null);

    if (dispatch) {
      foundTrip = true;
      grossFreight = Number(dispatch.freightCharge || 0);
      const isCompany = false;
      const defaultKata = calcKataFee(dispatch.weightKg, isCompany);
      kata = dispatch.customKata != null ? Number(dispatch.customKata) : defaultKata;

      const isPappu = dispatch.saleOrder?.product === 'PAPPU';
      const defaultHamali = isPappu ? pappuLoadingHamali(dispatch.weightKg).lorry : calcHamali(dispatch.weightKg);
      hamali = dispatch.customHamali != null ? Number(dispatch.customHamali) : defaultHamali;

      const transportRet = dispatch.customRetention != null ? Number(dispatch.customRetention) : (dispatch.transportProvider === 'SURYA' ? 3000 : 0);
      const deductions = Array.isArray(dispatch.freightDeductions)
        ? (dispatch.freightDeductions as any[]).reduce((s, d) => s + (Number(d.amount) || 0), 0)
        : 0;
      const additions = Array.isArray(dispatch.freightAdditions)
        ? (dispatch.freightAdditions as any[]).reduce((s, a) => s + (Number(a.amount) || 0), 0)
        : 0;

      otherDeductions = Math.max(0, transportRet + deductions - additions);
      netPayable = Math.round((grossFreight + additions - (kata + hamali + transportRet + deductions)) * 100) / 100;
      destination = dispatch.saleOrder?.destination || dispatch.saleOrder?.buyer?.city || '-';
      if (!phone) {
        // A driver has one number; an agency can have two, and when the agency
        // is who we fall back to, both of its contacts are told.
        phone = dispatch.driverPhone || dispatch.transport?.phone || null;
        if (!dispatch.driverPhone && dispatch.transport?.phone) {
          phone2 = dispatch.transport.phone2?.trim() || null;
        }
      }
      if (dispatch.driverName && !data.driverName) name = `${dispatch.driverName} (Lorry ${lorryNo})`;
    }
  }

  // 2. Try Purchase by ID or if not found
  if (!foundTrip) {
    let purchase = tripId ? await prisma.purchase.findUnique({
      where: { id: tripId },
      include: { stockIn: { include: { purchaseOrder: { include: { party: true } } } }, verification: true },
    }).catch(() => null) : null;

    if (!purchase && lorryNo) {
      purchase = await prisma.purchase.findFirst({
        where: { stockIn: { lorryNumber: { equals: lorryNo, mode: 'insensitive' } } },
        include: { stockIn: { include: { purchaseOrder: { include: { party: true } } } }, verification: true },
        orderBy: { createdAt: 'desc' },
      });
    }

    if (purchase) {
      foundTrip = true;
      const rawFreight = Number(purchase.freightCharge ?? 0);
      const basis = Number(purchase.freightTonnageKg ?? purchase.stockIn?.freightTonnageKg ?? 0);
      const net = Number(purchase.netWeightKg ?? 0);
      grossFreight = basis > 0 && net > 0 ? (rawFreight * net) / basis : rawFreight;
      kata = purchase.customKata != null ? Number(purchase.customKata) : Number(purchase.kataFee || 0);
      hamali = purchase.customHamali != null ? Number(purchase.customHamali) : Number(purchase.hamaliCharge || 0);
      const ret = purchase.customRetention != null ? Number(purchase.customRetention) : 0;
      const deductions = Array.isArray(purchase.freightDeductions)
        ? (purchase.freightDeductions as any[]).reduce((s, d) => s + (Number(d.amount) || 0), 0)
        : 0;
      const additions = Array.isArray(purchase.freightAdditions)
        ? (purchase.freightAdditions as any[]).reduce((s, a) => s + (Number(a.amount) || 0), 0)
        : 0;
      otherDeductions = Math.max(0, ret + deductions - additions);
      netPayable = Math.round((grossFreight + additions - (kata + hamali + ret + deductions)) * 100) / 100;
      destination = purchase.stockIn?.loadingLocation || 'Punganur';
      if (!phone) phone = (purchase.stockIn as any)?.driverPhone || null;
    }
  }

  // 3. Try SaleDispatch latest if still not found
  if (!foundTrip && lorryNo) {
    const dispatch = await prisma.saleDispatch.findFirst({
      where: { vehicleNumber: { equals: lorryNo, mode: 'insensitive' } },
      include: { saleOrder: { include: { buyer: true } }, transport: true },
      orderBy: { dispatchDate: 'desc' },
    });
    if (dispatch) {
      foundTrip = true;
      grossFreight = Number(dispatch.freightCharge || 0);
      kata = dispatch.customKata != null ? Number(dispatch.customKata) : calcKataFee(dispatch.weightKg, false);
      const isPappu = dispatch.saleOrder?.product === 'PAPPU';
      hamali = dispatch.customHamali != null ? Number(dispatch.customHamali) : (isPappu ? pappuLoadingHamali(dispatch.weightKg).lorry : calcHamali(dispatch.weightKg));
      const transportRet = dispatch.customRetention != null ? Number(dispatch.customRetention) : (dispatch.transportProvider === 'SURYA' ? 3000 : 0);
      const deductions = Array.isArray(dispatch.freightDeductions)
        ? (dispatch.freightDeductions as any[]).reduce((s, d) => s + (Number(d.amount) || 0), 0)
        : 0;
      const additions = Array.isArray(dispatch.freightAdditions)
        ? (dispatch.freightAdditions as any[]).reduce((s, a) => s + (Number(a.amount) || 0), 0)
        : 0;
      otherDeductions = Math.max(0, transportRet + deductions - additions);
      netPayable = Math.round((grossFreight + additions - (kata + hamali + transportRet + deductions)) * 100) / 100;
      destination = dispatch.saleOrder?.destination || dispatch.saleOrder?.buyer?.city || '-';
      if (!phone) {
        // A driver has one number; an agency can have two, and when the agency
        // is who we fall back to, both of its contacts are told.
        phone = dispatch.driverPhone || dispatch.transport?.phone || null;
        if (!dispatch.driverPhone && dispatch.transport?.phone) {
          phone2 = dispatch.transport.phone2?.trim() || null;
        }
      }
      if (dispatch.driverName && !data.driverName) name = `${dispatch.driverName} (Lorry ${lorryNo})`;
    }
  }

  // 4. Fallback search for Driver Phone from TransportConfirmation / CompanyVehicles:
  if (!phone && lorryNo) {
    const cleanLorry = lorryNo.trim();
    const compactLorry = cleanLorry.replace(/\s+/g, '');
    const booking = await prisma.transportConfirmation.findFirst({
      where: {
        OR: [
          { lorryNumber: { equals: cleanLorry, mode: 'insensitive' } },
          { lorryNumber: { equals: compactLorry, mode: 'insensitive' } },
        ],
        NOT: { driverPhone: null },
      },
      orderBy: { createdAt: 'desc' },
    }).catch(() => null);

    if (booking?.driverPhone) {
      phone = booking.driverPhone;
      if (booking.driverName && !data.driverName) name = `${booking.driverName} (Lorry ${lorryNo})`;
    }
  }

  let isKnmLorry = false;
  if (lorryNo) {
    const company = await prisma.companyProfile.findFirst().catch(() => null);
    const cv = findCompanyVehicle(lorryNo, (company as any)?.companyVehicles);
    if (cv) {
      isKnmLorry = true;
      // Per business requirement: KNM Transport payments/receipts go to Reddy 9440416639, never drivers
      phone = '9440416639';
      name = `KNM Transport (Reddy) - Lorry ${lorryNo}`;
    }
  }

  // 5. If still no trip found, fallback cleanly
  if (!foundTrip) {
    grossFreight = data.amount;
    netPayable = data.amount;
    destination = '-';
  }

  // Sum all payments for this lorry / purchase
  const paymentWhere: any = {};
  if (data.purchaseId) {
    paymentWhere.purchaseId = data.purchaseId;
  } else if (lorryNo) {
    paymentWhere.lorryNumber = { equals: lorryNo, mode: 'insensitive' };
  }

  const paymentsForLorry = (lorryNo || data.purchaseId)
    ? await prisma.payment.findMany({
        // Cancelled payments are reversed in the ledger, so they must not
        // count towards what this lorry has been paid either.
        where: { ...paymentWhere, cancelledAt: null },
        select: { amount: true },
      })
    : [];
  const totalPaid = paymentsForLorry.reduce((s, p) => s + Number(p.amount || 0), 0);
  const effectivePaid = totalPaid > 0 ? totalPaid : data.amount;
  const balance = Math.max(0, Math.round((netPayable - effectivePaid) * 100) / 100);

  return {
    details: {
      date: data.date,
      lorryNumber: lorryNo,
      destination,
      grossFreight,
      kata,
      hamali,
      otherDeductions,
      netPayable,
      amountPaid: effectivePaid,
      reference: data.reference ?? null,
      balance,
      screenshotUrl: data.screenshotUrl,
      isKnm: isKnmLorry,
    },
    phone,
    phone2,
    name,
  };
}

export async function createPayment(req: Request, res: Response) {
  const data = createPaymentSchema.parse(req.body);

  const cleanDescription = data.description
    ? data.description.replace(/\s*\[[a-zA-Z0-9_\-]+\]\s*/g, ' ').trim() || null
    : null;

  // Optional proof-of-payment screenshot: upload before the transaction starts
  // (network I/O shouldn't hold a DB transaction open).
  const screenshotUrl = req.file ? await uploadFileToStorage(req.file) : null;

  // Double-submit guard: reject an identical payment (same counterparty, amount
  // and value date) created within the last 10 seconds. A fast double-click on
  // "Record Payment" fires two requests before the button disables; this stops
  // the second from becoming a phantom duplicate. Keyed on the full identity
  // (party/broker/lorry) so genuinely distinct payments that merely share an
  // amount - e.g. two lorries with the same freight - are never blocked.
  const recentDuplicate = await prisma.payment.findFirst({
    where: {
      type: data.type,
      amount: data.amount,
      date: data.date,
      partyId: data.partyId ?? null,
      brokerId: data.brokerId ?? null,
      lorryNumber: data.lorryNumber ?? null,
      transportId: data.transportId ?? null,
      purchaseId: data.purchaseId ?? null,
      createdAt: { gte: new Date(Date.now() - 10_000) },
    },
  });
  if (recentDuplicate) {
    throw new HttpError(409, 'An identical payment was just recorded a moment ago. Refresh to confirm before recording it again.');
  }

  // Unfixed-price contract: tie the payment to its contract (directly, via the
  // lorry it pays, or the party's one running contract) and warn before it goes past the advance share.
  const unfixedContractId =
    data.type === 'SUPPLIER'
      ? await resolvePaymentContract({
          unfixedContractId: data.unfixedContractId,
          purchaseId: data.purchaseId,
          partyId: data.partyId,
          amount: data.amount,
          date: data.date,
          confirmOverAdvance: data.confirmOverAdvance,
        })
      : null;

  const payment = await prisma.$transaction(async (tx) => {
    let partyName = undefined;
    if (data.partyId) {
      const party = await tx.party.findUnique({ where: { id: data.partyId } });
      if (!party) throw new HttpError(404, 'Party not found');
      partyName = party.name;
    }

    let brokerName = undefined;
    if (data.brokerId) {
      const broker = await tx.broker.findUnique({ where: { id: data.brokerId } });
      if (!broker) throw new HttpError(404, 'Broker not found');
      brokerName = broker.name;
    }

    // Agency-level freight payment: the agency stands in for the lorry, so its
    // name is what the journal's cost centre and the receipt are written
    // against. Resolved here (not trusted from the client) so a bad id fails
    // loudly instead of posting a payment to nobody.
    let transportName = undefined;
    if (data.transportId) {
      const transport = await tx.transport.findUnique({ where: { id: data.transportId } });
      if (!transport) throw new HttpError(404, 'Transport not found');
      transportName = transport.name;
    }

    const created = await tx.payment.create({
      data: {
        date: data.date,
        amount: data.amount,
        type: data.type,
        partyId: data.partyId ?? null,
        purchaseId: data.purchaseId ?? null,
        brokerId: data.brokerId ?? null,
        lorryNumber: data.lorryNumber ?? null,
        transportId: data.transportId ?? null,
        payee: data.payee ?? null,
        reference: data.reference ?? null,
        description: cleanDescription,
        hamaliVerificationId: data.hamaliVerificationId ?? null,
        unfixedContractId,
        screenshotUrl,
      },
    });

    // Tick the selected trips off as paid by this agency payment. Only the
    // agency's own trips may be tagged (older trips carry the agency only by
    // provider name, so an empty transportId is allowed too), so a stale id
    // can't mark another agency's lorry as settled.
    if (data.transportId && data.dispatchIds?.length) {
      await tx.saleDispatch.updateMany({
        where: {
          id: { in: data.dispatchIds },
          OR: [{ transportId: data.transportId }, { transportId: null }],
        },
        data: { agencyPaymentId: created.id },
      });
    }

    await LedgerService.postPayment(tx, created.id, {
      date: data.date,
      amount: data.amount,
      type: data.type,
      partyName,
      brokerName,
      transportName,
      lorryNumber: data.lorryNumber ?? undefined,
      payee: data.payee ?? undefined,
      reference: data.reference ?? undefined,
      description: cleanDescription ?? undefined,
    });

    const journalEntry = await tx.journalEntry.findFirst({
      where: { reference: `PAYMENT-${created.id}` },
    });

    if (journalEntry) {
      return tx.payment.update({
        where: { id: created.id },
        data: { journalEntryId: journalEntry.id },
        include: { party: true, broker: true },
      });
    }

    return created;
  });

  // WhatsApp the counterparty (amount + screenshot) when we have a phone on
  // file, and ALWAYS copy the internal alert-recipient members - every payment
  // (supplier, broker, Hamali, expense heads, everything) gets an office copy,
  // not just party-tied ones. Fire-and-forget.
  void (async () => {
    let name: string;
    let phone: string | null = null;
    let phone2: string | null | undefined = null;
    // English unless the counterparty has a language of their own on file. A
    // payee typed free-hand (expense heads) has no record, so no language.
    let waLanguage: WaLanguage | null = null;

    const profile = await prisma.companyProfile.findUnique({
      where: { id: 'default' },
      select: { companyVehicles: true, ownerWhatsappNumber: true, alertRecipients: true },
    }).catch(() => null);

    const lorryNo = data.lorryNumber?.trim() || null;
    const isKnmVehicle = lorryNo
      ? (isVehicleExempt(lorryNo, profile?.companyVehicles) || !!findCompanyVehicle(lorryNo, profile?.companyVehicles))
      : false;
    const isKnmText = Boolean(
      (data.payee && /knm/i.test(data.payee)) ||
      (cleanDescription && (/knm/i.test(cleanDescription) || /transfer transport/i.test(cleanDescription)))
    );
    let isKnmTrip = false;
    if (data.tripId) {
      const trip = await prisma.saleDispatch.findUnique({
        where: { id: data.tripId },
        select: { transportProvider: true, transport: { select: { code: true, name: true } } },
      }).catch(() => null);
      if (trip && (trip.transportProvider === 'KNM' || trip.transport?.code === 'KNM' || (trip.transport?.name && /knm/i.test(trip.transport.name)))) {
        isKnmTrip = true;
      }
    }
    let isKnmParty = false;
    if (data.partyId) {
      const p = await prisma.party.findUnique({ where: { id: data.partyId }, select: { name: true } }).catch(() => null);
      if (p && /knm/i.test(p.name)) isKnmParty = true;
    }
    const isKnm = isKnmVehicle || isKnmText || isKnmTrip || isKnmParty;
    const isLorryPayment = Boolean(
      lorryNo ||
      ['TRANSPORTER', 'TRANSPORTER_INWARD', 'TRANSPORTER_OUTWARD', 'TRANSPORT'].includes(data.type) ||
      isKnm ||
      (data.payee && /lorry|freight/i.test(data.payee)) ||
      (cleanDescription && /lorry|freight|transfer transport/i.test(cleanDescription))
    );

    // Agency-level payment: there is no driver to tell, because no single lorry
    // earned this money. The receipt goes to the agency's own number - the
    // owner's, for a single-owner fleet - and resolveLorryPaymentDetails is
    // skipped entirely, since it would otherwise look up the driver of some
    // unrelated recent trip.
    const agency = data.transportId
      ? await prisma.transport.findUnique({
          where: { id: data.transportId },
          select: { name: true, phone: true, phone2: true, contactPerson: true, payToOwner: true },
        }).catch(() => null)
      : null;

    if (agency) {
      const owner = agency.contactPerson?.trim();
      name = data.payee
        || (agency.payToOwner && owner ? `${owner} (${agency.name})` : agency.name);
      phone = agency.phone?.trim() || agency.phone2?.trim() || null;
      phone2 = agency.phone?.trim() ? agency.phone2?.trim() || null : null;
    } else if (isKnm) {
      // Per business requirement: For KNM Transport, do NOT send to driver! Send to Reddy 9440416639.
      name = data.payee || (lorryNo ? `KNM Transport - Lorry ${lorryNo}` : 'KNM Transport');
      phone = '9440416639';
      phone2 = null;
    } else if (isLorryPayment) {
      // Regular lorry payment: send to driver
      name = data.payee || (lorryNo ? `Freight payment - Lorry ${lorryNo}` : 'Freight payment');
      phone = data.driverPhone?.trim() || null;
      if (!phone) {
        const lorryRes = await resolveLorryPaymentDetails({
          date: data.date,
          amount: Number(data.amount),
          reference: data.reference ?? null,
          lorryNumber: data.lorryNumber ?? null,
          description: cleanDescription,
          purchaseId: data.purchaseId ?? null,
          tripId: data.tripId ?? null,
          driverPhone: data.driverPhone ?? null,
          driverName: data.driverName ?? null,
          screenshotUrl,
        });
        phone = lorryRes?.phone ?? null;
        phone2 = lorryRes?.phone2 ?? null;
      }
    } else if (data.partyId) {
      const party = await prisma.party.findUnique({ where: { id: data.partyId } });
      name = party?.name ?? 'Party';
      // Hamali Team is crew, not a WhatsApp-reachable party - still get the
      // internal office copy, just skip messaging their own phone.
      if (party && party.type !== 'HAMALI_TEAM') {
        phone = party.phone;
        phone2 = party.phone2;
        waLanguage = party.waLanguage;
      }
    } else if (data.brokerId) {
      const broker = await prisma.broker.findUnique({ where: { id: data.brokerId } });
      name = broker?.name ?? 'Broker';
      phone = broker?.phone ?? null;
      waLanguage = broker?.waLanguage ?? null;
    } else {
      name = data.payee || cleanDescription || `${data.type} payment`;
    }

    // Sree Madhupuri Transport only: the receipt's Ref line carries the lorries
    // this transfer paid, e.g. "UBINL263245 (GJ18BV3060, GJ18BV5741)", so the
    // owner can see which trips it settles. Message-only - the stored UTR on
    // the payment stays clean for bank matching.
    let waReference = data.reference ?? null;
    if (agency && /madhupuri/i.test(agency.name) && data.dispatchIds?.length) {
      const trips = await prisma.saleDispatch.findMany({
        where: { id: { in: data.dispatchIds }, agencyPaymentId: payment.id },
        select: { vehicleNumber: true, dispatchDate: true },
        orderBy: { dispatchDate: 'asc' },
      }).catch(() => []);
      const lorries = [...new Set(trips.map((t) => t.vehicleNumber?.trim().toUpperCase()).filter(Boolean))];
      if (lorries.length) {
        waReference = `${waReference ? `${waReference} ` : ''}(${lorries.join(', ')})`;
      }
    }

    await whatsappService.notifyPaymentSent(
      {
        id: payment.id,
        amount: Number(data.amount),
        date: data.date,
        reference: waReference,
        screenshotUrl,
      },
      { name, phone, phone2, waLanguage },
      { isLorryPayment, isKnm }
    );
  })().catch(() => {});

  res.status(201).json(payment);
}

// Payments auto-posted from a detail page (Gunny Bags / Electricity /
// Maintenance / Drawings). Their journal entry is keyed to that page's own
// reference (GUNNYBAG-<id> and friends), not PAYMENT-<id>, so re-posting one
// from here would orphan the source record. Correct them where they were made.
const MANAGED_ELSEWHERE: Record<string, string> = {
  GUNNY_BAGS: 'Gunny Bags',
  ELECTRICITY: 'Electricity',
  MAINTENANCE: 'Repairs & Maintenance',
  DRAWINGS: 'Drawings',
};

/**
 * Correct a payment already on the books: the row is updated in place and its
 * journal entry is re-posted from the new values, so the ledger, the party
 * balance and every dues page follow the correction. The proof screenshot and
 * the purchase / hamali-verification links are carried over untouched, except
 * when the counterparty itself changes - a payment re-pointed at a different
 * party can no longer belong to the old party's bill, so those links are cut.
 */
export async function updatePayment(req: Request, res: Response) {
  const existing = await prisma.payment.findUnique({ where: { id: req.params.id } });
  if (!existing) throw new HttpError(404, 'Payment not found');

  // Half of a two-legged knock-off. Editing it here would move the payable side
  // without the receivable side and re-open exactly the imbalance a set-off
  // exists to prevent - so corrections go through the set-off itself.
  if (existing.setOffId) {
    throw new HttpError(400, 'This is the payment side of a set-off. Reverse the set-off and record it again to change it.');
  }

  const managedIn = MANAGED_ELSEWHERE[existing.type];
  if (managedIn) {
    throw new HttpError(400, `This payment was recorded on the ${managedIn} page. Edit it there so both sides stay in sync.`);
  }

  const data = updatePaymentSchema.parse(req.body);
  if (MANAGED_ELSEWHERE[data.type]) {
    throw new HttpError(400, `${MANAGED_ELSEWHERE[data.type]} payments are recorded on their own page, not here.`);
  }

  const counterpartyChanged =
    data.type !== existing.type ||
    (data.partyId ?? null) !== existing.partyId ||
    (data.brokerId ?? null) !== existing.brokerId;

  const payment = await prisma.$transaction(async (tx) => {
    let partyName: string | undefined;
    if (data.partyId) {
      const party = await tx.party.findUnique({ where: { id: data.partyId } });
      if (!party) throw new HttpError(404, 'Party not found');
      partyName = party.name;
    }

    let brokerName: string | undefined;
    if (data.brokerId) {
      const broker = await tx.broker.findUnique({ where: { id: data.brokerId } });
      if (!broker) throw new HttpError(404, 'Broker not found');
      brokerName = broker.name;
    }

    // The agency link is never re-sent by the edit dialog, so it is carried
    // over from the row - and dropped when the counterparty changed, for the
    // same reason the purchase link is: money moved to somebody else can no
    // longer be the agency's settlement.
    const keptTransportId = counterpartyChanged ? null : existing.transportId;
    let transportName: string | undefined;
    if (keptTransportId) {
      const transport = await tx.transport.findUnique({ where: { id: keptTransportId } });
      transportName = transport?.name;
    }

    // Unlink BEFORE deleting: Payment.journalEntry cascades on delete, so
    // dropping the entry while it is still attached would take the payment
    // row down with it.
    if (existing.journalEntryId) {
      await tx.payment.update({ where: { id: existing.id }, data: { journalEntryId: null } });
      await tx.journalEntry.delete({ where: { id: existing.journalEntryId } });
    }

    const cleanDescription = data.description
      ? data.description.replace(/\s*\[[a-zA-Z0-9_\-]+\]\s*/g, ' ').trim() || null
      : null;

    await tx.payment.update({
      where: { id: existing.id },
      data: {
        date: data.date,
        amount: data.amount,
        type: data.type,
        partyId: data.partyId ?? null,
        brokerId: data.brokerId ?? null,
        lorryNumber: data.lorryNumber ?? null,
        payee: data.payee ?? null,
        reference: data.reference ?? null,
        description: cleanDescription,
        transportId: keptTransportId,
        ...(counterpartyChanged ? { purchaseId: null, hamaliVerificationId: null } : {}),
      },
    });

    await LedgerService.postPayment(tx, existing.id, {
      date: data.date,
      amount: data.amount,
      type: data.type,
      partyName,
      brokerName,
      transportName,
      lorryNumber: data.lorryNumber ?? undefined,
      payee: data.payee ?? undefined,
      reference: data.reference ?? undefined,
      description: cleanDescription ?? undefined,
    });

    const journalEntry = await tx.journalEntry.findFirst({
      where: { reference: `PAYMENT-${existing.id}` },
    });

    return tx.payment.update({
      where: { id: existing.id },
      data: { journalEntryId: journalEntry?.id ?? null },
      include: { party: true, broker: true },
    });
  });

  res.json(payment);
}

export async function deletePayment(req: Request, res: Response) {
  const payment = await prisma.payment.findUnique({ where: { id: req.params.id } });
  if (!payment) throw new HttpError(404, 'Payment not found');

  // Deleting one leg would leave the sale invoice cleared and the purchase bill
  // open again, against a contra entry that still stands. Both legs come out
  // together, via the set-off.
  if (payment.setOffId) {
    throw new HttpError(400, 'This is the payment side of a set-off. Reverse the set-off to remove both sides together.');
  }

  if (!req.user) throw new HttpError(401, 'Not authenticated');
  const reason =
    typeof req.body?.reason === 'string' && req.body.reason.trim().length >= 3
      ? req.body.reason.trim()
      : null;
  if (!reason) {
    throw new HttpError(400, 'Give a reason for cancelling this payment.');
  }

  const actor = await prisma.user.findUnique({
    where: { id: req.user.userId },
    select: { name: true },
  });

  // Plan item 4.4: cancelled, not deleted. The row stays and a reversing
  // journal entry is posted, so the ledger nets to zero while the fact that a
  // payment was recorded - and withdrawn, by whom and why - survives. Deleting
  // the journal entry took the payment with it and left no trace at all.
  await cancelDocument({
    model: 'payment',
    id: payment.id,
    reason,
    actor: { userId: req.user.userId, name: actor?.name ?? null },
  });

  // A cancelled agency payment no longer pays anything: its trips go back to unpaid.
  await prisma.saleDispatch.updateMany({
    where: { agencyPaymentId: payment.id },
    data: { agencyPaymentId: null },
  });

  res.json({ message: 'Payment cancelled and reversed' });
}

import type { Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { HttpError } from '../lib/httpError.js';
import { LedgerService } from '../services/ledger.service.js';
import { postReversal } from '../services/reversal.service.js';
import { whatsappService } from '../services/whatsapp.service.js';
import { logger } from '../lib/logger.js';
import { renderContractPdf } from '../lib/contractPdf.js';
import { getCompanyProfileRow } from './settings.controller.js';
import { fyLabelShort, istFinancialYearStart } from '../lib/istDate.js';
import {
  advanceCap,
  computeFixing,
  daysUntil,
  exposureAt,
  type UnfixedLorry,
} from '../lib/unfixedContract.js';
import {
  cancelFixSchema,
  createUnfixedContractSchema,
  fixContractSchema,
  linkPosSchema,
  marketRateSchema,
  updateUnfixedContractSchema,
} from '../schemas/unfixedContract.schema.js';

/** Days before the deadline on which the party and the office are reminded. */
export const UNFIXED_REMINDER_DAYS = [30, 7, 1, 0] as const;

const COUNTER_KEY = '__UFX__';
const r2 = (n: number) => Math.round(n * 100) / 100;

const contractInclude = {
  party: { select: { id: true, name: true, nickname: true, phone: true, phone2: true, waLanguage: true } },
  purchaseOrders: {
    orderBy: { poDate: 'asc' },
    select: {
      id: true,
      poNumber: true,
      poDate: true,
      pricePerKg: true,
      tonnageKg: true,
      hasGst: true,
      status: true,
      stockIns: {
        select: {
          id: true,
          arrivalDate: true,
          lorryNumber: true,
          invoiceNumber: true,
          rvpKataKg: true,
          purchase: {
            select: {
              id: true,
              verification: { select: { pricePerKg: true, totalAmount: true } },
            },
          },
        },
      },
    },
  },
  payments: {
    where: { cancelledAt: null },
    orderBy: { date: 'asc' },
    select: { id: true, date: true, amount: true, reference: true, purchaseId: true, description: true },
  },
} satisfies Prisma.UnfixedContractInclude;

type ContractRow = Prisma.UnfixedContractGetPayload<{ include: typeof contractInclude }>;

/** Only ADMIN (and the DEVELOPER account) may fix or cancel a fixing. */
function assertAdmin(req: Request) {
  const role = req.user?.role;
  if (role !== 'ADMIN' && role !== 'DEVELOPER') {
    throw new HttpError(403, 'Only an admin can fix or cancel the price of an unfixed contract.');
  }
}

async function actorName(req: Request): Promise<string | null> {
  if (!req.user?.userId) return null;
  const u = await prisma.user.findUnique({ where: { id: req.user.userId }, select: { name: true } });
  return u?.name ?? null;
}

/** Today's market rate: the one typed on the page, else the latest PO price. */
export async function currentMarketRate(): Promise<{ rate: number | null; at: Date | null; source: 'ENTERED' | 'LATEST_PO' | 'NONE' }> {
  const profile = await prisma.companyProfile.findFirst({ select: { unfixedMarketRate: true, unfixedMarketRateAt: true } });
  if (profile?.unfixedMarketRate != null) {
    return { rate: Number(profile.unfixedMarketRate), at: profile.unfixedMarketRateAt, source: 'ENTERED' };
  }
  const latest = await prisma.purchaseOrder.findFirst({
    where: { unfixedContractId: null, status: { not: 'CANCELLED' } },
    orderBy: { poDate: 'desc' },
    select: { pricePerKg: true, poDate: true },
  });
  return latest ? { rate: Number(latest.pricePerKg), at: latest.poDate, source: 'LATEST_PO' } : { rate: null, at: null, source: 'NONE' };
}

/** Flatten a contract into its verified lorries and the ones still in flight. */
function lorriesOf(c: ContractRow) {
  const verified: (UnfixedLorry & { poNumber: string | null; lorryNumber: string; arrivalDate: Date; invoiceNumber: string })[] = [];
  const awaitingVerification: { poNumber: string | null; lorryNumber: string; arrivalDate: Date }[] = [];
  const notArrived: { id: string; poNumber: string | null; tonnageKg: number }[] = [];
  for (const po of c.purchaseOrders) {
    if (po.status === 'CANCELLED') continue;
    if (po.stockIns.length === 0) {
      notArrived.push({ id: po.id, poNumber: po.poNumber, tonnageKg: po.tonnageKg });
      continue;
    }
    for (const si of po.stockIns) {
      const v = si.purchase?.verification;
      if (!si.purchase || !v) {
        awaitingVerification.push({ poNumber: po.poNumber, lorryNumber: si.lorryNumber, arrivalDate: si.arrivalDate });
        continue;
      }
      verified.push({
        purchaseId: si.purchase.id,
        netKg: si.rvpKataKg,
        billedRatePerKg: Number(v.pricePerKg),
        billedAmount: Number(v.totalAmount),
        hasGst: po.hasGst,
        poNumber: po.poNumber,
        lorryNumber: si.lorryNumber,
        arrivalDate: si.arrivalDate,
        invoiceNumber: si.invoiceNumber,
      });
    }
  }
  return { verified, awaitingVerification, notArrived };
}

/** Everything the page shows for one contract. */
function summarize(c: ContractRow, marketRate: number | null, now = new Date()) {
  const { verified, awaitingVerification, notArrived } = lorriesOf(c);
  const baseRate = Number(c.baseRate);
  const advancePct = Number(c.advancePct);
  const arrivedKg = verified.reduce((s, l) => s + l.netKg, 0);
  const billedValue = r2(verified.reduce((s, l) => s + l.billedAmount, 0));
  const paid = r2(c.payments.reduce((s, p) => s + Number(p.amount), 0));
  const cap = advanceCap({ advancePct, agreedQtyKg: c.agreedQtyKg, baseRate, billedValue });
  const daysLeft = daysUntil(c.fixDeadline, now);

  const fixed = c.status === 'FIXED';
  const uplift = fixed ? Number(c.upliftAmount ?? 0) : 0;
  const upliftGst = fixed ? Number(c.upliftGst ?? 0) : 0;
  const totalValue = r2(billedValue + uplift + upliftGst);
  const balance = r2(totalValue - paid);

  return {
    id: c.id,
    contractNo: c.contractNo,
    party: c.party,
    dealDate: c.dealDate,
    agreedQtyKg: c.agreedQtyKg,
    baseRate,
    priceType: c.priceType,
    advancePct,
    fixDeadline: c.fixDeadline,
    notes: c.notes,
    status: c.status,
    deliveryCompletedAt: c.deliveryCompletedAt,
    deliveryCompletedBy: c.deliveryCompletedBy,
    fixDate: c.fixDate,
    quotedRate: c.quotedRate != null ? Number(c.quotedRate) : null,
    finalRate: c.finalRate != null ? Number(c.finalRate) : null,
    fixedAtDeadline: c.fixedAtDeadline,
    fixedNetKg: c.fixedNetKg,
    upliftAmount: fixed ? uplift : null,
    upliftGst: fixed ? upliftGst : null,
    suppInvoiceNo: c.suppInvoiceNo,
    suppInvoiceDate: c.suppInvoiceDate,
    fixedBy: c.fixedBy,
    fixedAt: c.fixedAt,
    fixHistory: c.fixHistory ?? [],
    createdBy: c.createdBy,
    createdAt: c.createdAt,

    arrivedKg,
    lorryCount: verified.length,
    billedValue,
    paid,
    advanceCap: cap,
    overAdvance: !fixed && paid > cap + 0.5,
    /** Before fixing: what is still owed at base (the held-back share, roughly). */
    heldAtBase: fixed ? 0 : r2(billedValue - paid),
    totalValue,
    balance,
    daysLeft,
    deadlinePassed: !fixed && daysLeft < 0,
    exposure: !fixed && marketRate != null ? exposureAt(verified, baseRate, marketRate) : 0,
    worstCaseRate: !fixed && marketRate != null ? Math.max(baseRate, marketRate) : null,
    lorries: verified.map(({ purchaseId, netKg, billedRatePerKg, billedAmount, hasGst, poNumber, lorryNumber, arrivalDate, invoiceNumber }) => ({
      purchaseId, netKg, billedRatePerKg, billedAmount, hasGst, poNumber, lorryNumber, arrivalDate, invoiceNumber,
      // A lorry billed at a rate other than base (e.g. the PO was typed wrong) is worth flagging.
      rateMismatch: Math.abs(billedRatePerKg - baseRate) >= 0.01,
    })),
    awaitingVerification,
    notArrived,
    payments: c.payments.map((p) => ({ ...p, amount: Number(p.amount) })),
  };
}

async function loadContract(id: string): Promise<ContractRow> {
  const c = await prisma.unfixedContract.findUnique({ where: { id }, include: contractInclude });
  if (!c) throw new HttpError(404, 'Unfixed contract not found');
  return c;
}

// ── List / read ──────────────────────────────────────────────────────────────

export async function listUnfixedContracts(_req: Request, res: Response) {
  const [contracts, market] = await Promise.all([
    prisma.unfixedContract.findMany({ include: contractInclude, orderBy: { dealDate: 'desc' } }),
    currentMarketRate(),
  ]);
  const rows = contracts.map((c) => summarize(c, market.rate));
  const open = rows.filter((r) => r.status !== 'FIXED');
  res.json({
    contracts: rows,
    market,
    summary: {
      openCount: open.length,
      openArrivedKg: open.reduce((s, r) => s + r.arrivedKg, 0),
      openBilledValue: r2(open.reduce((s, r) => s + r.billedValue, 0)),
      totalExposure: r2(open.reduce((s, r) => s + r.exposure, 0)),
      deadlinePassedCount: open.filter((r) => r.deadlinePassed).length,
      dueSoonCount: open.filter((r) => r.daysLeft >= 0 && r.daysLeft <= 7).length,
      fixedUpliftTotal: r2(rows.filter((r) => r.status === 'FIXED').reduce((s, r) => s + (r.upliftAmount ?? 0), 0)),
    },
  });
}

export async function getUnfixedContract(req: Request, res: Response) {
  const [c, market] = await Promise.all([loadContract(req.params.id), currentMarketRate()]);
  res.json(summarize(c, market.rate));
}

/**
 * Lightweight lookups for other pages: purchaseId → contract, for the Order
 * Planner's "Unfixed" chip and Purchase Dues' "held" badge. Open contracts only.
 */
export async function unfixedFlags(_req: Request, res: Response) {
  const [contracts, market] = await Promise.all([
    prisma.unfixedContract.findMany({ where: { status: { not: 'FIXED' } }, include: contractInclude }),
    currentMarketRate(),
  ]);
  const byPurchaseId: Record<string, { contractId: string; contractNo: string; baseRate: number; fixDeadline: Date; extraPerKg: number }> = {};
  const byPoId: Record<string, { contractId: string; contractNo: string }> = {};
  for (const c of contracts) {
    const baseRate = Number(c.baseRate);
    const worst = market.rate != null ? Math.max(baseRate, market.rate) : baseRate;
    for (const po of c.purchaseOrders) {
      byPoId[po.id] = { contractId: c.id, contractNo: c.contractNo };
      for (const si of po.stockIns) {
        if (!si.purchase) continue;
        const billed = Number(si.purchase.verification?.pricePerKg ?? po.pricePerKg);
        byPurchaseId[si.purchase.id] = {
          contractId: c.id,
          contractNo: c.contractNo,
          baseRate,
          fixDeadline: c.fixDeadline,
          extraPerKg: r2(Math.max(0, worst - billed)),
        };
      }
    }
  }
  res.json({ market, byPurchaseId, byPoId });
}

/** This party's POs that can still be linked (not on any contract, not cancelled). */
export async function linkablePos(req: Request, res: Response) {
  const c = await prisma.unfixedContract.findUnique({ where: { id: req.params.id }, select: { partyId: true } });
  if (!c) throw new HttpError(404, 'Unfixed contract not found');
  const pos = await prisma.purchaseOrder.findMany({
    where: { partyId: c.partyId, unfixedContractId: null, status: { not: 'CANCELLED' } },
    orderBy: { poDate: 'desc' },
    take: 300,
    select: {
      id: true, poNumber: true, poDate: true, pricePerKg: true, tonnageKg: true, status: true, hasGst: true,
      stockIns: { select: { rvpKataKg: true, lorryNumber: true } },
    },
  });
  res.json(pos.map((p) => ({ ...p, pricePerKg: Number(p.pricePerKg) })));
}

// ── Create / edit / delete ───────────────────────────────────────────────────

export async function createUnfixedContract(req: Request, res: Response) {
  const data = createUnfixedContractSchema.parse(req.body);
  if (data.fixDeadline.getTime() < data.dealDate.getTime()) {
    throw new HttpError(400, 'The fix deadline cannot be before the deal date.');
  }
  const party = await prisma.party.findUnique({ where: { id: data.partyId }, select: { id: true, type: true } });
  if (!party) throw new HttpError(404, 'Party not found');
  if (party.type === 'BUYER' || party.type === 'HAMALI_TEAM') {
    throw new HttpError(400, 'Unfixed contracts are for suppliers only.');
  }
  const createdBy = await actorName(req);

  const created = await prisma.$transaction(async (tx) => {
    const fy = fyLabelShort(istFinancialYearStart(data.dealDate));
    const counter = await tx.poSerialCounter.upsert({
      where: { seriesKey_fy: { seriesKey: COUNTER_KEY, fy } },
      create: { seriesKey: COUNTER_KEY, fy, lastSerial: 1 },
      update: { lastSerial: { increment: 1 } },
    });
    return tx.unfixedContract.create({
      data: {
        contractNo: `UFX/${String(counter.lastSerial).padStart(2, '0')}/${fy}`,
        partyId: data.partyId,
        dealDate: data.dealDate,
        agreedQtyKg: data.agreedQtyKg,
        baseRate: data.baseRate,
        priceType: data.priceType,
        advancePct: data.advancePct,
        fixDeadline: data.fixDeadline,
        notes: data.notes ?? null,
        createdBy,
      },
    });
  });
  res.status(201).json(created);
}

export async function updateUnfixedContract(req: Request, res: Response) {
  const data = updateUnfixedContractSchema.parse(req.body);
  const c = await prisma.unfixedContract.findUnique({ where: { id: req.params.id } });
  if (!c) throw new HttpError(404, 'Unfixed contract not found');
  if (c.status === 'FIXED') throw new HttpError(400, 'This contract is already fixed. Cancel the fixing first to change its terms.');
  if (data.fixDeadline.getTime() < data.dealDate.getTime()) {
    throw new HttpError(400, 'The fix deadline cannot be before the deal date.');
  }
  const updated = await prisma.unfixedContract.update({
    where: { id: c.id },
    data: {
      dealDate: data.dealDate,
      agreedQtyKg: data.agreedQtyKg,
      baseRate: data.baseRate,
      priceType: data.priceType,
      advancePct: data.advancePct,
      fixDeadline: data.fixDeadline,
      notes: data.notes ?? null,
      lastReminderKey: null,
    },
  });
  res.json(updated);
}

export async function deleteUnfixedContract(req: Request, res: Response) {
  const c = await prisma.unfixedContract.findUnique({
    where: { id: req.params.id },
    include: { _count: { select: { payments: { where: { cancelledAt: null } } } } },
  });
  if (!c) throw new HttpError(404, 'Unfixed contract not found');
  if (c.status === 'FIXED') throw new HttpError(400, 'Cancel the fixing before deleting this contract.');
  if (c._count.payments > 0) {
    throw new HttpError(400, 'Payments are recorded against this contract. Cancel them first, or keep the contract.');
  }
  await prisma.$transaction(async (tx) => {
    await tx.purchaseOrder.updateMany({ where: { unfixedContractId: c.id }, data: { unfixedContractId: null } });
    await tx.payment.updateMany({ where: { unfixedContractId: c.id }, data: { unfixedContractId: null } });
    await tx.unfixedContract.delete({ where: { id: c.id } });
  });
  res.json({ message: 'Contract deleted' });
}

// ── Lorries ──────────────────────────────────────────────────────────────────

/** Attach existing POs (lorries already running) to the contract. */
export async function linkPurchaseOrders(req: Request, res: Response) {
  const { poIds } = linkPosSchema.parse(req.body);
  const c = await prisma.unfixedContract.findUnique({ where: { id: req.params.id } });
  if (!c) throw new HttpError(404, 'Unfixed contract not found');
  if (c.status !== 'OPEN') throw new HttpError(400, 'Delivery is already marked complete. Re-open delivery to add lorries.');

  const pos = await prisma.purchaseOrder.findMany({
    where: { id: { in: poIds } },
    select: { id: true, partyId: true, unfixedContractId: true, poNumber: true },
  });
  if (pos.length !== poIds.length) throw new HttpError(404, 'One or more purchase orders were not found.');
  const wrongParty = pos.filter((p) => p.partyId !== c.partyId);
  if (wrongParty.length) throw new HttpError(400, `Only this party's POs can be linked (${wrongParty.map((p) => p.poNumber).join(', ')}).`);
  const elsewhere = pos.filter((p) => p.unfixedContractId && p.unfixedContractId !== c.id);
  if (elsewhere.length) throw new HttpError(400, `Already on another unfixed contract: ${elsewhere.map((p) => p.poNumber).join(', ')}.`);

  await prisma.$transaction(async (tx) => {
    await tx.purchaseOrder.updateMany({ where: { id: { in: poIds } }, data: { unfixedContractId: c.id } });
    // Payments already made against those lorries now count towards the contract.
    const purchaseIds = (
      await tx.purchase.findMany({ where: { stockIn: { purchaseOrderId: { in: poIds } } }, select: { id: true } })
    ).map((p) => p.id);
    if (purchaseIds.length) {
      await tx.payment.updateMany({
        where: { purchaseId: { in: purchaseIds }, unfixedContractId: null, type: 'SUPPLIER' },
        data: { unfixedContractId: c.id },
      });
    }
  });
  res.json({ linked: poIds.length });
}

export async function unlinkPurchaseOrder(req: Request, res: Response) {
  const c = await prisma.unfixedContract.findUnique({ where: { id: req.params.id } });
  if (!c) throw new HttpError(404, 'Unfixed contract not found');
  if (c.status !== 'OPEN') throw new HttpError(400, 'Delivery is already marked complete. Re-open delivery to remove lorries.');
  const poId = req.params.poId;
  await prisma.$transaction(async (tx) => {
    const po = await tx.purchaseOrder.findFirst({ where: { id: poId, unfixedContractId: c.id } });
    if (!po) throw new HttpError(404, 'That PO is not on this contract.');
    await tx.purchaseOrder.update({ where: { id: po.id }, data: { unfixedContractId: null } });
    const purchaseIds = (
      await tx.purchase.findMany({ where: { stockIn: { purchaseOrderId: po.id } }, select: { id: true } })
    ).map((p) => p.id);
    if (purchaseIds.length) {
      await tx.payment.updateMany({ where: { purchaseId: { in: purchaseIds }, unfixedContractId: c.id }, data: { unfixedContractId: null } });
    }
  });
  res.json({ message: 'PO removed from the contract' });
}

export async function markDeliveryComplete(req: Request, res: Response) {
  const c = await loadContract(req.params.id);
  if (c.status !== 'OPEN') throw new HttpError(400, 'Delivery is already marked complete.');
  const { verified, awaitingVerification, notArrived } = lorriesOf(c);
  if (verified.length === 0) throw new HttpError(400, 'No verified lorry is linked to this contract yet.');
  if (awaitingVerification.length) {
    throw new HttpError(
      400,
      `${awaitingVerification.length} lorr${awaitingVerification.length === 1 ? 'y has' : 'ies have'} arrived but not been verified yet (${awaitingVerification
        .map((l) => l.lorryNumber)
        .join(', ')}). Verify them first.`
    );
  }
  if (notArrived.length) {
    throw new HttpError(
      400,
      `${notArrived.length} PO${notArrived.length === 1 ? '' : 's'} on this contract never arrived (${notArrived
        .map((p) => p.poNumber)
        .join(', ')}). Cancel or remove them first.`
    );
  }
  const by = await actorName(req);
  const updated = await prisma.unfixedContract.update({
    where: { id: c.id },
    data: { status: 'DELIVERY_COMPLETE', deliveryCompletedAt: new Date(), deliveryCompletedBy: by },
  });
  res.json(updated);
}

export async function reopenDelivery(req: Request, res: Response) {
  const c = await prisma.unfixedContract.findUnique({ where: { id: req.params.id } });
  if (!c) throw new HttpError(404, 'Unfixed contract not found');
  if (c.status !== 'DELIVERY_COMPLETE') throw new HttpError(400, 'Only a delivery-complete contract can be re-opened.');
  const updated = await prisma.unfixedContract.update({
    where: { id: c.id },
    data: { status: 'OPEN', deliveryCompletedAt: null, deliveryCompletedBy: null },
  });
  res.json(updated);
}

// ── Fixing ───────────────────────────────────────────────────────────────────

/** What fixing at ?rate= would book - for the dialog's live figures. */
export async function previewFixing(req: Request, res: Response) {
  const rate = Number(req.query.rate);
  if (!Number.isFinite(rate) || rate <= 0) throw new HttpError(400, 'Enter a valid rate.');
  const c = await loadContract(req.params.id);
  const { verified } = lorriesOf(c);
  const fig = computeFixing(verified, Number(c.baseRate), rate);
  const paid = r2(c.payments.reduce((s, p) => s + Number(p.amount), 0));
  const totalValue = r2(fig.billedValue + fig.upliftAmount + fig.suggestedGst);
  res.json({ ...fig, paid, totalValue, balance: r2(totalValue - paid) });
}

export async function fixContract(req: Request, res: Response) {
  assertAdmin(req);
  const data = fixContractSchema.parse(req.body);
  const c = await loadContract(req.params.id);
  if (c.status === 'FIXED') throw new HttpError(400, 'This contract is already fixed.');
  if (c.status !== 'DELIVERY_COMPLETE') {
    throw new HttpError(400, 'Mark delivery complete before fixing the price.');
  }
  const { verified } = lorriesOf(c);
  if (!verified.length) throw new HttpError(400, 'No verified lorries on this contract.');

  const deadlineDay = daysUntil(c.fixDeadline, data.fixDate ?? new Date());
  let fixDate = data.fixDate ?? new Date();
  if (data.atDeadline) {
    fixDate = c.fixDeadline;
  } else if (deadlineDay < 0) {
    throw new HttpError(
      400,
      'That date is after the fix deadline. The party can no longer choose - fix it at the market rate on the deadline instead.'
    );
  }

  const fig = computeFixing(verified, Number(c.baseRate), data.rate);
  const gst = r2(data.gstAmount ?? fig.suggestedGst);
  const fixedBy = await actorName(req);

  const updated = await prisma.$transaction(async (tx) => {
    const entry = await LedgerService.postUnfixedFixing(tx, c.id, {
      date: fixDate,
      uplift: fig.upliftAmount,
      gst,
      contractNo: c.contractNo,
      partyName: c.party.name,
      finalRate: fig.finalRate,
    });
    return tx.unfixedContract.update({
      where: { id: c.id },
      data: {
        status: 'FIXED',
        fixDate,
        quotedRate: data.rate,
        finalRate: fig.finalRate,
        fixedAtDeadline: data.atDeadline,
        fixedNetKg: fig.netKg,
        billedValue: fig.billedValue,
        upliftAmount: fig.upliftAmount,
        upliftGst: gst,
        suppInvoiceNo: data.suppInvoiceNo ?? null,
        suppInvoiceDate: data.suppInvoiceDate ?? null,
        fixJournalEntryId: entry?.id ?? null,
        fixedBy,
        fixedAt: new Date(),
      },
    });
  });

  if (!data.skipWhatsapp) {
    void sendFixedStatement(c.id).catch((e) => logger.error('[unfixed] WhatsApp statement failed', e));
  }
  res.json(updated);
}

export async function cancelFixing(req: Request, res: Response) {
  assertAdmin(req);
  const { reason } = cancelFixSchema.parse(req.body);
  const c = await prisma.unfixedContract.findUnique({ where: { id: req.params.id } });
  if (!c) throw new HttpError(404, 'Unfixed contract not found');
  if (c.status !== 'FIXED') throw new HttpError(400, 'This contract is not fixed.');
  const by = await actorName(req);

  const history = Array.isArray(c.fixHistory) ? (c.fixHistory as Prisma.JsonArray) : [];
  const updated = await prisma.$transaction(async (tx) => {
    if (c.fixJournalEntryId) {
      await postReversal(tx, c.fixJournalEntryId, `Unfixed contract ${c.contractNo} fixing cancelled: ${reason}`);
    }
    return tx.unfixedContract.update({
      where: { id: c.id },
      data: {
        status: 'DELIVERY_COMPLETE',
        fixHistory: [
          ...history,
          {
            fixDate: c.fixDate?.toISOString() ?? null,
            quotedRate: c.quotedRate != null ? Number(c.quotedRate) : null,
            finalRate: c.finalRate != null ? Number(c.finalRate) : null,
            upliftAmount: c.upliftAmount != null ? Number(c.upliftAmount) : null,
            upliftGst: c.upliftGst != null ? Number(c.upliftGst) : null,
            suppInvoiceNo: c.suppInvoiceNo,
            fixedBy: c.fixedBy,
            cancelledAt: new Date().toISOString(),
            cancelledBy: by,
            reason,
          },
        ],
        fixDate: null,
        quotedRate: null,
        finalRate: null,
        fixedAtDeadline: false,
        fixedNetKg: null,
        billedValue: null,
        upliftAmount: null,
        upliftGst: null,
        suppInvoiceNo: null,
        suppInvoiceDate: null,
        fixJournalEntryId: null,
        fixedBy: null,
        fixedAt: null,
      },
    });
  });
  res.json(updated);
}

// ── Market rate ──────────────────────────────────────────────────────────────

export async function setMarketRate(req: Request, res: Response) {
  const { rate } = marketRateSchema.parse(req.body);
  const profile = await prisma.companyProfile.findFirst({ select: { id: true } });
  if (!profile) throw new HttpError(400, 'Company profile is not set up yet.');
  await prisma.companyProfile.update({
    where: { id: profile.id },
    data: { unfixedMarketRate: rate, unfixedMarketRateAt: rate == null ? null : new Date() },
  });
  res.json(await currentMarketRate());
}

// ── WhatsApp ─────────────────────────────────────────────────────────────────

async function sendFixedStatement(contractId: string) {
  const c = await loadContract(contractId);
  if (c.status !== 'FIXED') throw new HttpError(400, 'The price is not fixed yet.');
  const s = summarize(c, null);
  return whatsappService.sendUnfixedPriceFixed({
    partyName: c.party.name,
    phones: [c.party.phone, c.party.phone2],
    contractNo: c.contractNo,
    finalRate: s.finalRate ?? 0,
    netKg: c.fixedNetKg ?? s.arrivedKg,
    totalValue: Math.round(s.totalValue),
    paid: Math.round(s.paid),
    balance: Math.round(s.balance),
    contractId: c.id,
    language: c.party.waLanguage,
  });
}

export async function sendStatement(req: Request, res: Response) {
  const result = await sendFixedStatement(req.params.id);
  if (!result.ok && !result.skipped) throw new HttpError(502, result.error ?? 'WhatsApp send failed');
  res.json(result);
}

/**
 * Daily sweep: remind the party (and the office copy) 30, 7 and 1 day(s)
 * before the deadline and on the day itself. De-duplicated per contract and
 * milestone, so a restart or a second run on the same day sends nothing new.
 */
export async function runUnfixedDeadlineReminders(now = new Date()): Promise<Record<string, unknown>> {
  const open = await prisma.unfixedContract.findMany({ where: { status: { not: 'FIXED' } }, include: contractInclude });
  let sent = 0;
  for (const c of open) {
    const daysLeft = daysUntil(c.fixDeadline, now);
    if (!(UNFIXED_REMINDER_DAYS as readonly number[]).includes(daysLeft)) continue;
    const key = `${daysLeft}:${c.fixDeadline.toISOString().slice(0, 10)}`;
    if (c.lastReminderKey === key) continue;
    const { verified } = lorriesOf(c);
    try {
      await whatsappService.sendUnfixedDeadlineReminder({
        partyName: c.party.name,
        phones: [c.party.phone, c.party.phone2],
        contractNo: c.contractNo,
        deadline: c.fixDeadline,
        daysLeft,
        netKg: verified.reduce((s, l) => s + l.netKg, 0),
        contractId: c.id,
        language: c.party.waLanguage,
      });
      await prisma.unfixedContract.update({ where: { id: c.id }, data: { lastReminderKey: key } });
      sent += 1;
    } catch (e) {
      logger.error(`[unfixed] deadline reminder failed for ${c.contractNo}`, e);
    }
  }
  return { checked: open.length, sent };
}

// ── Helpers for other modules ────────────────────────────────────────────────

/**
 * Over-advance guard for a new SUPPLIER payment. Returns the contract the
 * payment belongs to (explicitly, or through the lorry it pays), and throws a
 * 428 asking for confirmation when it would take the contract past its
 * advance share before the price is fixed.
 */
export async function resolvePaymentContract(args: {
  unfixedContractId?: string | null;
  purchaseId?: string | null;
  partyId?: string | null;
  amount: number;
  confirmOverAdvance?: boolean;
}): Promise<string | null> {
  let contractId = args.unfixedContractId ?? null;
  if (!contractId && args.purchaseId) {
    const p = await prisma.purchase.findUnique({
      where: { id: args.purchaseId },
      select: { stockIn: { select: { purchaseOrder: { select: { unfixedContractId: true } } } } },
    });
    contractId = p?.stockIn.purchaseOrder.unfixedContractId ?? null;
  }
  if (!contractId) return null;

  const c = await loadContract(contractId);
  if (args.partyId && args.partyId !== c.partyId) {
    throw new HttpError(400, 'That payment is for a different party than the unfixed contract.');
  }
  if (c.status === 'FIXED' || args.confirmOverAdvance) return c.id;

  const s = summarize(c, null);
  const after = r2(s.paid + args.amount);
  if (after > s.advanceCap + 0.5) {
    const fmt = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
    throw new HttpError(
      428,
      `This takes ${c.contractNo} to ${fmt(after)} paid - past its ${s.advancePct}% advance of ${fmt(s.advanceCap)} before the price is fixed. Pay anyway?`
    );
  }
  return c.id;
}

/** Fixed contracts' price differences, for the party ledger and dues. */
export async function loadUnfixedAdjustments(partyId?: string) {
  const rows = await prisma.unfixedContract.findMany({
    where: { status: 'FIXED', ...(partyId ? { partyId } : {}) },
    select: {
      id: true, partyId: true, contractNo: true, fixDate: true, finalRate: true, fixedNetKg: true,
      upliftAmount: true, upliftGst: true, suppInvoiceNo: true,
    },
  });
  return rows.map((r) => ({
    id: r.id,
    partyId: r.partyId,
    contractNo: r.contractNo,
    date: r.fixDate ?? new Date(),
    finalRate: Number(r.finalRate ?? 0),
    netKg: r.fixedNetKg ?? 0,
    amount: r2(Number(r.upliftAmount ?? 0) + Number(r.upliftGst ?? 0)),
    suppInvoiceNo: r.suppInvoiceNo,
  }));
}
export type UnfixedAdjustmentRow = Awaited<ReturnType<typeof loadUnfixedAdjustments>>[number];

// ── Contract PDF ─────────────────────────────────────────────────────────────

/** GET /unfixed-contracts/:id/pdf - the formal purchase contract, on letterhead. */
export async function contractPdf(req: Request, res: Response) {
  const c = await loadContract(req.params.id);
  const [profile, party] = await Promise.all([
    getCompanyProfileRow(),
    prisma.party.findUnique({
      where: { id: c.partyId },
      select: {
        name: true, address: true, city: true, state: true, pincode: true, gstin: true,
        phone: true, phone2: true, bankName: true, bankAccountNumber: true, bankIfsc: true,
      },
    }),
  ]);
  if (!party) throw new HttpError(404, 'Party not found');
  const s = summarize(c, null);
  const addr = `${profile.address ?? ''} ${profile.stateName ?? ''}`;
  const jurisdiction = /chittoor/i.test(addr)
    ? 'Chittoor, Andhra Pradesh'
    : profile.stateName ?? null;

  const buffer = await renderContractPdf(
    {
      name: profile.name || 'RVP Industries',
      address: profile.address,
      gstin: profile.gstin,
      contact: profile.contact,
      stateName: profile.stateName,
      stateCode: profile.stateCode,
      pincode: profile.pincode,
      signatureHeight: profile.signatureHeight,
      stampSize: profile.stampSize,
      jurisdiction,
    },
    party,
    {
      contractNo: c.contractNo,
      dealDate: c.dealDate,
      agreedQtyKg: c.agreedQtyKg,
      baseRate: Number(c.baseRate),
      priceType: c.priceType,
      advancePct: Number(c.advancePct),
      fixDeadline: c.fixDeadline,
      notes: c.notes,
      status: c.status,
      arrivedKg: s.arrivedKg,
      lorryCount: s.lorryCount,
      paid: s.paid,
      fixing:
        c.status === 'FIXED' && s.finalRate != null
          ? {
              fixDate: c.fixDate,
              quotedRate: s.quotedRate,
              finalRate: s.finalRate,
              fixedAtDeadline: c.fixedAtDeadline,
              netKg: c.fixedNetKg ?? s.arrivedKg,
              billedValue: s.billedValue,
              upliftAmount: s.upliftAmount ?? 0,
              upliftGst: s.upliftGst ?? 0,
              totalValue: s.totalValue,
              balance: s.balance,
              suppInvoiceNo: c.suppInvoiceNo,
            }
          : null,
    }
  );
  const file = `Purchase-Contract-${c.contractNo.replace(/\//g, '-')}.pdf`;
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${file}"`);
  res.send(buffer);
}

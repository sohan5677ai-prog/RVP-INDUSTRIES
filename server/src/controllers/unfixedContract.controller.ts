import type { Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { HttpError } from '../lib/httpError.js';
import { LedgerService } from '../services/ledger.service.js';
import { postReversal } from '../services/reversal.service.js';
import { whatsappService } from '../services/whatsapp.service.js';
import { uploadBufferToStorage } from '../lib/upload.js';
import { logger } from '../lib/logger.js';
import { mirrorUnfixedRateToMarketPrice } from '../services/marketPrice.service.js';
import { renderContractPdf } from '../lib/contractPdf.js';
import {
  CONTRACT_PLACEHOLDERS,
  DEFAULT_SCHEDULE,
  DEFAULT_TERMS,
  fillPlaceholders,
  parseSchedule,
  parseTerms,
  type ContractClause,
  type ContractSchedule,
  type TermsVars,
} from '../lib/contractTerms.js';
import { getCompanyProfileRow } from './settings.controller.js';
import { fyLabelShort, istCalendar, istEndOfDay, istFinancialYearStart } from '../lib/istDate.js';
import {
  advanceCap,
  autoFixBlocker,
  effectiveAdvancePct,
  computeFixing,
  istDay,
  daysUntil,
  exposureAt,
  onAccountContractId,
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
  const advanceAmount = c.advanceAmount != null ? Number(c.advanceAmount) : null;
  const cap = advanceCap({ advancePct, advanceAmount, agreedQtyKg: c.agreedQtyKg, baseRate, billedValue });
  const fixedAdvance = advanceAmount != null && advanceAmount > 0;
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
    advanceAmount: fixedAdvance ? advanceAmount : null,
    /** "80% advance limit" or "Fixed advance limit" - what the page and warnings call it. */
    advanceLabel: fixedAdvance ? 'Fixed advance limit' : `${advancePct}% advance limit`,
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
  const deadlineRates = await ratesForDays(contracts.filter((c) => c.status !== 'FIXED').map((c) => istDay(c.fixDeadline)));
  const rows = contracts.map((c) => ({
    ...summarize(c, market.rate),
    autoFixBlocker: autoFixBlocker(c, deadlineRates.get(istDay(c.fixDeadline)) ?? null),
  }));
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
  const deadlineRate = (await ratesForDays([istDay(c.fixDeadline)])).get(istDay(c.fixDeadline)) ?? null;
  res.json({ ...summarize(c, market.rate), autoFixBlocker: autoFixBlocker(c, deadlineRate) });
}

/**
 * Lightweight lookups for other pages: purchaseId → contract, for the Order
 * Planner's "Unfixed" chip and Purchase Dues' "held" badge. Open contracts only.
 */
export async function unfixedFlags(_req: Request, res: Response) {
  const [contracts, fixedContracts, market] = await Promise.all([
    prisma.unfixedContract.findMany({ where: { status: { not: 'FIXED' } }, include: contractInclude }),
    prisma.unfixedContract.findMany({
      where: { status: 'FIXED' },
      select: {
        id: true, contractNo: true, finalRate: true,
        purchaseOrders: {
          select: { stockIns: { select: { purchase: { select: { id: true, verification: { select: { pricePerKg: true } } } } } } },
        },
      },
    }),
    currentMarketRate(),
  ]);
  // Fixed contracts: the seed's real rate is now the final rate. The Order
  // Planner costs whatever is still unsold at it; nothing else re-prices.
  const fixedByPurchaseId: Record<string, { contractId: string; contractNo: string; finalRate: number; extraPerKg: number }> = {};
  for (const c of fixedContracts) {
    const finalRate = Number(c.finalRate ?? 0);
    for (const po of c.purchaseOrders) {
      for (const si of po.stockIns) {
        if (!si.purchase?.verification) continue;
        fixedByPurchaseId[si.purchase.id] = {
          contractId: c.id,
          contractNo: c.contractNo,
          finalRate,
          extraPerKg: Math.round((finalRate - Number(si.purchase.verification.pricePerKg)) * 10_000) / 10_000,
        };
      }
    }
  }
  const byPurchaseId: Record<string, { contractId: string; contractNo: string; baseRate: number; fixDeadline: Date; extraPerKg: number }> = {};
  const byPoId: Record<string, { contractId: string; contractNo: string; baseRate: number; extraPerKg: number }> = {};
  for (const c of contracts) {
    const baseRate = Number(c.baseRate);
    const worst = market.rate != null ? Math.max(baseRate, market.rate) : baseRate;
    for (const po of c.purchaseOrders) {
      byPoId[po.id] = {
        contractId: c.id,
        contractNo: c.contractNo,
        baseRate,
        // A lorry still to come will be billed at the PO price, then re-priced at the fix.
        extraPerKg: r2(Math.max(0, worst - Number(po.pricePerKg))),
      };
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
  res.json({ market, byPurchaseId, byPoId, fixedByPurchaseId });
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
  const customTerms = parseTerms((req.body as { terms?: unknown }).terms);
  const customSchedule = parseSchedule((req.body as { schedule?: unknown }).schedule);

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
        advanceAmount: data.advanceAmount ?? null,
        fixDeadline: data.fixDeadline,
        notes: data.notes ?? null,
        createdBy,
        // Wording edited in the dialog before the first save; null = house/standard terms.
        ...(customTerms ? { terms: customTerms as unknown as Prisma.InputJsonValue } : {}),
        ...(customSchedule ? { schedule: customSchedule as unknown as Prisma.InputJsonValue } : {}),
      },
    });
  });
  if (customTerms && (req.body as { saveAsDefault?: unknown }).saveAsDefault === true) {
    await saveHouseTemplate(customTerms, customSchedule);
  }
  // Booking confirmation to the supplier - fire-and-forget, never blocks the save.
  void sendBookedConfirmation(created.id).catch((e) => logger.error(`[unfixed] WhatsApp booking confirmation failed for ${created.contractNo}`, e));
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
      advanceAmount: data.advanceAmount ?? null,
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

  const updated = await applyFixing(c, verified, {
    rate: data.rate,
    fixDate,
    atDeadline: data.atDeadline,
    gstAmount: data.gstAmount ?? null,
    suppInvoiceNo: data.suppInvoiceNo ?? null,
    suppInvoiceDate: data.suppInvoiceDate ?? null,
    fixedBy: await actorName(req),
  });

  if (!data.skipWhatsapp) {
    void sendFixedStatement(c.id).catch((e) => logger.error('[unfixed] WhatsApp statement failed', e));
  }
  res.json(updated);
}

/**
 * Book a fixing: the price-difference journal and the contract's FIXED state,
 * in one transaction. The status guard inside the transaction makes a manual
 * fix and the deadline sweep racing each other book it only once.
 */
async function applyFixing(
  c: ContractRow,
  verified: UnfixedLorry[],
  args: {
    rate: number;
    fixDate: Date;
    atDeadline: boolean;
    gstAmount: number | null;
    suppInvoiceNo: string | null;
    suppInvoiceDate: Date | null;
    fixedBy: string | null;
  }
) {
  const fig = computeFixing(verified, Number(c.baseRate), args.rate);
  const gst = r2(args.gstAmount ?? fig.suggestedGst);
  return prisma.$transaction(async (tx) => {
    const claimed = await tx.unfixedContract.updateMany({
      where: { id: c.id, status: 'DELIVERY_COMPLETE' },
      data: { status: 'FIXED' },
    });
    if (claimed.count === 0) throw new HttpError(409, 'This contract was fixed (or re-opened) a moment ago. Refresh and check.');
    const entry = await LedgerService.postUnfixedFixing(tx, c.id, {
      date: args.fixDate,
      uplift: fig.upliftAmount,
      gst,
      contractNo: c.contractNo,
      partyName: c.party.name,
      finalRate: fig.finalRate,
    });
    return tx.unfixedContract.update({
      where: { id: c.id },
      data: {
        fixDate: args.fixDate,
        quotedRate: args.rate,
        finalRate: fig.finalRate,
        fixedAtDeadline: args.atDeadline,
        fixedNetKg: fig.netKg,
        billedValue: fig.billedValue,
        upliftAmount: fig.upliftAmount,
        upliftGst: gst,
        suppInvoiceNo: args.suppInvoiceNo,
        suppInvoiceDate: args.suppInvoiceDate,
        fixJournalEntryId: entry?.id ?? null,
        fixedBy: args.fixedBy,
        fixedAt: new Date(),
      },
    });
  });
}

export const AUTO_FIX_ACTOR = 'System (deadline auto-fix)';

/**
 * Deadline sweep: every contract whose deadline day is over, delivery is
 * complete and the party never fixed, is fixed at the deadline day's rate in
 * the market-rate history, dated the deadline. Idempotent (only DELIVERY_COMPLETE rows
 * move), so it runs nightly and again on boot to cover a server that slept
 * through the night.
 */
export async function runUnfixedDeadlineAutoFix(now = new Date()): Promise<{ checked: number; fixed: string[]; blocked: { contractNo: string; reason: string }[] }> {
  const due = await prisma.unfixedContract.findMany({
    where: { status: { not: 'FIXED' }, fixDeadline: { lt: now } },
    include: contractInclude,
  });
  const deadlineRates = await ratesForDays(due.map((c) => istDay(c.fixDeadline)));
  const fixed: string[] = [];
  const blocked: { contractNo: string; reason: string }[] = [];
  for (const c of due) {
    if (daysUntil(c.fixDeadline, now) >= 0) continue;
    const rate = deadlineRates.get(istDay(c.fixDeadline)) ?? null;
    const reason = autoFixBlocker(c, rate, now);
    if (reason) {
      blocked.push({ contractNo: c.contractNo, reason });
      continue;
    }
    const { verified } = lorriesOf(c);
    if (!verified.length) {
      blocked.push({ contractNo: c.contractNo, reason: 'No verified lorries on this contract.' });
      continue;
    }
    try {
      await applyFixing(c, verified, {
        rate: rate!,
        fixDate: c.fixDeadline,
        atDeadline: true,
        gstAmount: null,
        suppInvoiceNo: null,
        suppInvoiceDate: null,
        fixedBy: AUTO_FIX_ACTOR,
      });
      fixed.push(c.contractNo);
      void sendFixedStatement(c.id).catch((e) => logger.error(`[unfixed] WhatsApp statement failed for ${c.contractNo}`, e));
    } catch (e) {
      logger.error(`[unfixed] deadline auto-fix failed for ${c.contractNo}`, e);
      blocked.push({ contractNo: c.contractNo, reason: e instanceof Error ? e.message : 'Auto-fix failed' });
    }
  }
  return { checked: due.length, fixed, blocked };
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

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** day (yyyy-mm-dd IST) → rate, for the days asked. */
async function ratesForDays(days: string[]): Promise<Map<string, number>> {
  const unique = [...new Set(days)];
  if (!unique.length) return new Map();
  const rows = await prisma.unfixedMarketRate.findMany({ where: { day: { in: unique } } });
  return new Map(rows.map((r) => [r.day, Number(r.rate)]));
}

/** Write (or with null, clear) one day's rate; today's also drives the page's "current" rate. */
async function writeDayRate(day: string, rate: number | null, by: string | null) {
  const isToday = day === istDay(new Date());
  await prisma.$transaction(async (tx) => {
    if (rate == null) {
      await tx.unfixedMarketRate.deleteMany({ where: { day } });
    } else {
      await tx.unfixedMarketRate.upsert({
        where: { day },
        create: { day, rate, enteredBy: by },
        update: { rate, enteredBy: by },
      });
    }
    if (isToday) {
      const profile = await tx.companyProfile.findFirst({ select: { id: true } });
      if (!profile) throw new HttpError(400, 'Company profile is not set up yet.');
      await tx.companyProfile.update({
        where: { id: profile.id },
        data: { unfixedMarketRate: rate, unfixedMarketRateAt: rate == null ? null : new Date() },
      });
    }
  });
  // Same figure on the Market Prices page (kept for every year).
  await mirrorUnfixedRateToMarketPrice(day, rate, by);
}

/** PUT /unfixed-contracts/market-rate - today's rate (the page's quick box). */
export async function setMarketRate(req: Request, res: Response) {
  const { rate } = marketRateSchema.parse(req.body);
  await writeDayRate(istDay(new Date()), rate, await actorName(req));
  res.json(await currentMarketRate());
}

/** GET /unfixed-contracts/market-rates?days=180 - the history, oldest first. */
export async function listMarketRates(req: Request, res: Response) {
  const days = Math.min(1500, Math.max(7, Number(req.query.days) || 180));
  const from = istDay(new Date(Date.now() - days * 86_400_000));
  const rows = await prisma.unfixedMarketRate.findMany({ where: { day: { gte: from } }, orderBy: { day: 'asc' } });
  res.json(rows.map((r) => ({ day: r.day, rate: Number(r.rate), enteredBy: r.enteredBy, updatedAt: r.updatedAt })));
}

/**
 * PUT /unfixed-contracts/market-rates/:day { rate } - record a past day's rate
 * (a missed deadline day, 31 March). Null clears it. Never a future day.
 */
export async function saveMarketRateForDay(req: Request, res: Response) {
  const day = req.params.day;
  if (!DAY_RE.test(day) || Number.isNaN(new Date(`${day}T00:00:00+05:30`).getTime())) {
    throw new HttpError(400, 'Give the day as yyyy-mm-dd.');
  }
  if (day > istDay(new Date())) throw new HttpError(400, 'A market rate cannot be entered for a future day.');
  const { rate } = marketRateSchema.parse(req.body);
  await writeDayRate(day, rate, await actorName(req));
  res.json({ ok: true, day, rate });
}

// ── Year-end provision ───────────────────────────────────────────────────────

/** 31 March of the FY starting `fyStart`: the provision's date and its cut-off. */
function fyEndOf(fyStart: number) {
  return {
    day: `${fyStart + 1}-03-31`,
    cutoff: istEndOfDay(fyStart + 1, 3, 31),
    // Mid-day IST so the entries can never drift across midnight into the wrong year.
    entryDate: new Date(Date.UTC(fyStart + 1, 2, 31, 6, 30)),
    reversalDate: new Date(Date.UTC(fyStart + 1, 3, 1, 6, 30)),
    fy: fyLabelShort(fyStart),
  };
}

/**
 * What the provision for the year ending 31 March of `fyStart + 1` would be:
 * every contract open on that day (not yet fixed, or fixed only after it),
 * re-priced at `rate` over the lorries that had arrived by then. GST is left
 * out - it would be input credit, not cost.
 */
async function computeProvision(fyStart: number, rate: number) {
  const end = fyEndOf(fyStart);
  const contracts = await prisma.unfixedContract.findMany({
    where: {
      dealDate: { lte: end.cutoff },
      OR: [{ status: { not: 'FIXED' } }, { fixDate: { gt: end.cutoff } }],
    },
    include: contractInclude,
    orderBy: { dealDate: 'asc' },
  });
  const lines = contracts
    .map((c) => {
      const lorries = lorriesOf(c).verified.filter((l) => l.arrivalDate <= end.cutoff);
      const baseRate = Number(c.baseRate);
      return {
        contractId: c.id,
        contractNo: c.contractNo,
        partyName: c.party.name,
        netKg: lorries.reduce((s, l) => s + l.netKg, 0),
        baseRate,
        amount: exposureAt(lorries, baseRate, rate),
      };
    })
    .filter((l) => l.netKg > 0);
  return { ...end, rate, lines, amount: r2(lines.reduce((s, l) => s + l.amount, 0)) };
}

function parseFyStart(v: unknown): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 2020 || n > 2100) throw new HttpError(400, 'Pick a financial year.');
  return n;
}

/** GET /unfixed-contracts/provisions - every year's provision, newest first. */
export async function listProvisions(_req: Request, res: Response) {
  const rows = await prisma.unfixedProvision.findMany({ orderBy: { fyEnd: 'desc' } });
  res.json(rows.map((r) => ({ ...r, marketRate: Number(r.marketRate), amount: Number(r.amount) })));
}

/**
 * GET /unfixed-contracts/provisions/preview?fyStart=2026[&rate=] - the figures
 * before booking. The rate defaults to 31 March's row in the history.
 */
export async function previewProvision(req: Request, res: Response) {
  const fyStart = parseFyStart(req.query.fyStart);
  const end = fyEndOf(fyStart);
  const recorded = (await ratesForDays([end.day])).get(end.day) ?? null;
  const asked = req.query.rate != null && req.query.rate !== '' ? Number(req.query.rate) : null;
  const rate = asked != null && asked > 0 ? asked : recorded;
  const existing = await prisma.unfixedProvision.findUnique({ where: { fy: end.fy } });
  const yearOver = Date.now() > end.cutoff.getTime();
  if (rate == null) {
    return res.json({ fy: end.fy, fyEnd: end.day, yearOver, recordedRate: null, rate: null, lines: [], amount: 0, existing });
  }
  const p = await computeProvision(fyStart, rate);
  res.json({ fy: p.fy, fyEnd: p.day, yearOver, recordedRate: recorded, rate, lines: p.lines, amount: p.amount, existing });
}

/** POST /unfixed-contracts/provisions { fyStart, rate } - book it (admin). */
export async function bookProvision(req: Request, res: Response) {
  assertAdmin(req);
  const fyStart = parseFyStart(req.body?.fyStart);
  const end = fyEndOf(fyStart);
  if (Date.now() <= end.cutoff.getTime()) throw new HttpError(400, `The year ending ${end.day} is not over yet.`);
  const recorded = (await ratesForDays([end.day])).get(end.day) ?? null;
  const asked = Number(req.body?.rate);
  const rate = asked > 0 ? asked : recorded;
  if (rate == null) throw new HttpError(400, `Enter the market rate on ${end.day}.`);

  const existing = await prisma.unfixedProvision.findUnique({ where: { fy: end.fy } });
  if (existing && !existing.cancelledAt) {
    throw new HttpError(409, `The ${end.fy} provision is already booked. Cancel it first to re-book.`);
  }

  const p = await computeProvision(fyStart, rate);
  if (p.amount < 0.01) {
    throw new HttpError(400, `Nothing to provide: at ₹${rate}/kg no open contract costs more than it was billed.`);
  }
  const by = await actorName(req);

  const row = await prisma.$transaction(async (tx) => {
    if (existing) await tx.unfixedProvision.delete({ where: { id: existing.id } });
    const entry = await LedgerService.postJournalEntry(tx, {
      date: end.entryDate,
      reference: `UNFIXED-PROV-${end.fy}`,
      description: `Year-end provision for open unfixed contracts at ₹${rate}/kg (${end.fy})`,
      lines: [
        { accountCode: '50140', debit: p.amount, credit: 0 }, // Unfixed Contract Price Adjustment
        { accountCode: '20285', debit: 0, credit: p.amount }, // Provision - Unfixed Price Differences
      ],
    });
    // Reversed on the first day of the new year, so the real difference booked
    // at fixing is not counted twice.
    const reversal = await LedgerService.postJournalEntry(tx, {
      date: end.reversalDate,
      reference: `UNFIXED-PROV-REV-${end.fy}`,
      description: `Reversal (1 April) of the ${end.fy} year-end unfixed-contract provision`,
      lines: [
        { accountCode: '20285', debit: p.amount, credit: 0 },
        { accountCode: '50140', debit: 0, credit: p.amount },
      ],
    });
    return tx.unfixedProvision.create({
      data: {
        fy: end.fy,
        fyEnd: end.entryDate,
        marketRate: rate,
        amount: p.amount,
        lines: p.lines as unknown as Prisma.InputJsonValue,
        journalEntryId: entry?.id ?? null,
        reversalEntryId: reversal?.id ?? null,
        bookedBy: by,
      },
    });
  });
  res.status(201).json(row);
}

/** POST /unfixed-contracts/provisions/:id/cancel { reason } - reverse both entries (admin). */
export async function cancelProvision(req: Request, res: Response) {
  assertAdmin(req);
  const { reason } = cancelFixSchema.parse(req.body);
  const row = await prisma.unfixedProvision.findUnique({ where: { id: req.params.id } });
  if (!row) throw new HttpError(404, 'Provision not found');
  if (row.cancelledAt) throw new HttpError(400, 'This provision is already cancelled.');
  const by = await actorName(req);
  await prisma.$transaction(async (tx) => {
    const why = `Unfixed-contract provision ${row.fy} cancelled: ${reason}`;
    if (row.journalEntryId) await postReversal(tx, row.journalEntryId, why);
    if (row.reversalEntryId) await postReversal(tx, row.reversalEntryId, why);
    await tx.unfixedProvision.update({
      where: { id: row.id },
      data: { cancelledAt: new Date(), cancelledBy: by, cancelReason: reason },
    });
  });
  res.json({ ok: true });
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

async function sendBookedConfirmation(contractId: string) {
  const c = await loadContract(contractId);
  const pdf = await buildContractPdf(contractId);
  const url = await uploadBufferToStorage(pdf.buffer, 'application/pdf', '.pdf');
  return whatsappService.sendUnfixedContractBooked({
    document: { url, filename: pdf.filename },
    partyName: c.party.name,
    phones: [c.party.phone, c.party.phone2],
    contractNo: c.contractNo,
    dealDate: c.dealDate,
    agreedQtyKg: c.agreedQtyKg,
    baseRate: Number(c.baseRate),
    priceType: c.priceType,
    advancePct: Number(c.advancePct),
    advanceAmount: c.advanceAmount != null ? Number(c.advanceAmount) : null,
    fixDeadline: c.fixDeadline,
    contractId: c.id,
    language: c.party.waLanguage,
  });
}

/** POST /unfixed-contracts/:id/send-confirmation - (re)send the booking confirmation. */
export async function sendConfirmation(req: Request, res: Response) {
  const result = await sendBookedConfirmation(req.params.id);
  if (!result.ok && !result.skipped) throw new HttpError(502, result.error ?? 'WhatsApp send failed');
  res.json(result);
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
 * payment belongs to (explicitly, through the lorry it pays, or - for an
 * on-account payment - the party's one running contract), and throws a
 * 428 asking for confirmation when it would take the contract past its
 * advance share before the price is fixed.
 */
export async function resolvePaymentContract(args: {
  unfixedContractId?: string | null;
  purchaseId?: string | null;
  partyId?: string | null;
  amount: number;
  date: Date;
  confirmOverAdvance?: boolean;
}): Promise<string | null> {
  let contractId = args.unfixedContractId ?? null;
  if (!contractId && args.purchaseId) {
    const p = await prisma.purchase.findUnique({
      where: { id: args.purchaseId },
      select: { stockIn: { select: { purchaseOrder: { select: { unfixedContractId: true } } } } },
    });
    contractId = p?.stockIn.purchaseOrder.unfixedContractId ?? null;
  } else if (!contractId && args.partyId) {
    contractId = await onAccountContract(args.partyId, args.date);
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
      `This takes ${c.contractNo} to ${fmt(after)} paid - past its ${s.advanceAmount != null ? 'fixed advance limit' : `${s.advancePct}% advance`} of ${fmt(s.advanceCap)} before the price is fixed. Pay anyway?`
    );
  }
  return c.id;
}

async function onAccountContract(partyId: string, paymentDate: Date): Promise<string | null> {
  const contracts = await prisma.unfixedContract.findMany({ where: { partyId }, include: contractInclude });
  if (contracts.length === 0) return null;
  const regular = await prisma.purchaseOrder.findMany({
    where: { partyId, unfixedContractId: null, status: { not: 'CANCELLED' } },
    select: { poDate: true },
  });
  return onAccountContractId({
    paymentDate,
    // A fixed contract keeps taking payments until its balance is cleared.
    contracts: contracts.map((c) => ({
      id: c.id,
      dealDate: c.dealDate,
      settled: c.status === 'FIXED' && summarize(c, null).balance <= 0.5,
    })),
    regularPoDates: regular.map((p) => p.poDate),
  });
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
    uplift: r2(Number(r.upliftAmount ?? 0)),
    gst: r2(Number(r.upliftGst ?? 0)),
    /** Average price difference per kg (lorries can be billed at slightly different rates). */
    diffPerKg: r.fixedNetKg ? Math.round((Number(r.upliftAmount ?? 0) / r.fixedNetKg) * 10_000) / 10_000 : 0,
    amount: r2(Number(r.upliftAmount ?? 0) + Number(r.upliftGst ?? 0)),
    suppInvoiceNo: r.suppInvoiceNo,
  }));
}
export type UnfixedAdjustmentRow = Awaited<ReturnType<typeof loadUnfixedAdjustments>>[number];

// ── Contract PDF ─────────────────────────────────────────────────────────────

/** GET /unfixed-contracts/:id/pdf - the formal purchase contract, on letterhead. */
/** The contract PDF - shared by the download route and the WhatsApp confirmation. */
async function buildContractPdf(contractId: string): Promise<{ buffer: Buffer; filename: string }> {
  const c = await loadContract(contractId);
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
  const wording = resolveWording(c, profile);
  const vars: TermsVars = {
    party: party.name,
    company: profile.name || 'RVP Industries',
    qty: `${(c.agreedQtyKg / 1000).toLocaleString('en-IN', { minimumFractionDigits: 3, maximumFractionDigits: 3 })} MT`,
    rate: `₹ ${Number(c.baseRate).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`,
    priceType: c.priceType,
    dealDate: c.dealDate.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'long', year: 'numeric' }),
    deadline: c.fixDeadline.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'long', year: 'numeric' }),
    advancePct: effectiveAdvancePct({ advancePct: Number(c.advancePct), advanceAmount: c.advanceAmount != null ? Number(c.advanceAmount) : null, agreedQtyKg: c.agreedQtyKg, baseRate: Number(c.baseRate) }),
    advanceAmount: c.advanceAmount != null ? Number(c.advanceAmount) : null,
    jurisdiction: wording.schedule.jurisdiction,
  };
  const fill = (t: string) => fillPlaceholders(t, vars);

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
    },
    party,
    {
      contractNo: c.contractNo,
      dealDate: c.dealDate,
      agreedQtyKg: c.agreedQtyKg,
      baseRate: Number(c.baseRate),
      priceType: c.priceType,
      advancePct: Number(c.advancePct),
      advanceAmount: c.advanceAmount != null ? Number(c.advanceAmount) : null,
      fixDeadline: c.fixDeadline,
      notes: c.notes,
      terms: wording.terms.map((t) => ({ title: fill(t.title), body: fill(t.body) })),
      schedule: {
        commodity: fill(wording.schedule.commodity),
        weighment: fill(wording.schedule.weighment),
        gst: fill(wording.schedule.gst),
        brokerage: fill(wording.schedule.brokerage),
        jurisdiction: fill(wording.schedule.jurisdiction),
      },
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
  return { buffer, filename: `Purchase-Contract-${c.contractNo.replace(/\//g, '-')}.pdf` };
}

export async function contractPdf(req: Request, res: Response) {
  const { buffer, filename } = await buildContractPdf(req.params.id);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
  res.send(buffer);
}

// ── Contract wording (terms & schedule) ─────────────────────────────────────

type ProfileWording = { unfixedTermsTemplate: Prisma.JsonValue | null; unfixedScheduleTemplate: Prisma.JsonValue | null };

/** The contract's wording → the house template → the built-in standard terms. */
function resolveWording(
  c: { terms: Prisma.JsonValue | null; schedule: Prisma.JsonValue | null },
  profile: ProfileWording
): { terms: ContractClause[]; schedule: ContractSchedule; custom: boolean } {
  const terms = parseTerms(c.terms) ?? parseTerms(profile.unfixedTermsTemplate) ?? DEFAULT_TERMS;
  const schedule = parseSchedule(c.schedule) ?? parseSchedule(profile.unfixedScheduleTemplate) ?? DEFAULT_SCHEDULE;
  return { terms, schedule, custom: c.terms != null || c.schedule != null };
}

/** GET /unfixed-contracts/terms-template - the wording a new contract starts from. */
export async function getTermsTemplate(_req: Request, res: Response) {
  const profile = await getCompanyProfileRow();
  const houseTerms = parseTerms(profile.unfixedTermsTemplate);
  const houseSchedule = parseSchedule(profile.unfixedScheduleTemplate);
  res.json({
    terms: houseTerms ?? DEFAULT_TERMS,
    schedule: houseSchedule ?? DEFAULT_SCHEDULE,
    isHouseTemplate: !!(houseTerms || houseSchedule),
    standard: { terms: DEFAULT_TERMS, schedule: DEFAULT_SCHEDULE },
    placeholders: CONTRACT_PLACEHOLDERS,
  });
}

/** GET /unfixed-contracts/:id/terms - this contract's effective wording. */
export async function getContractTerms(req: Request, res: Response) {
  const [c, profile] = await Promise.all([
    prisma.unfixedContract.findUnique({ where: { id: req.params.id }, select: { terms: true, schedule: true } }),
    getCompanyProfileRow(),
  ]);
  if (!c) throw new HttpError(404, 'Unfixed contract not found');
  res.json(resolveWording(c, profile));
}

async function saveHouseTemplate(terms: ContractClause[] | null, schedule: ContractSchedule | null) {
  const profile = await prisma.companyProfile.findFirst({ select: { id: true } });
  if (!profile) return;
  await prisma.companyProfile.update({
    where: { id: profile.id },
    data: {
      ...(terms ? { unfixedTermsTemplate: terms as unknown as Prisma.InputJsonValue } : {}),
      ...(schedule ? { unfixedScheduleTemplate: schedule as unknown as Prisma.InputJsonValue } : {}),
    },
  });
}

/**
 * PUT /unfixed-contracts/:id/terms - save this contract's wording. Allowed in
 * any status: the terms are the document, not the money, so they can still be
 * corrected after fixing. `reset: true` drops back to the house/standard terms.
 */
export async function saveContractTerms(req: Request, res: Response) {
  const body = (req.body ?? {}) as { terms?: unknown; schedule?: unknown; saveAsDefault?: unknown; reset?: unknown };
  const c = await prisma.unfixedContract.findUnique({ where: { id: req.params.id }, select: { id: true } });
  if (!c) throw new HttpError(404, 'Unfixed contract not found');
  if (body.reset === true) {
    await prisma.unfixedContract.update({ where: { id: c.id }, data: { terms: Prisma.DbNull, schedule: Prisma.DbNull } });
    return res.json({ ok: true });
  }
  const terms = parseTerms(body.terms);
  const schedule = parseSchedule(body.schedule);
  if (!terms) throw new HttpError(400, 'Keep at least one clause in the terms.');
  await prisma.unfixedContract.update({
    where: { id: c.id },
    data: {
      terms: terms as unknown as Prisma.InputJsonValue,
      ...(schedule ? { schedule: schedule as unknown as Prisma.InputJsonValue } : {}),
    },
  });
  if (body.saveAsDefault === true) await saveHouseTemplate(terms, schedule);
  res.json({ ok: true });
}

/** PUT /unfixed-contracts/terms-template - set (or with reset, clear) the house template. */
export async function saveTermsTemplate(req: Request, res: Response) {
  const body = (req.body ?? {}) as { terms?: unknown; schedule?: unknown; reset?: unknown };
  if (body.reset === true) {
    const profile = await prisma.companyProfile.findFirst({ select: { id: true } });
    if (profile) {
      await prisma.companyProfile.update({
        where: { id: profile.id },
        data: { unfixedTermsTemplate: Prisma.DbNull, unfixedScheduleTemplate: Prisma.DbNull },
      });
    }
    return res.json({ ok: true });
  }
  const terms = parseTerms(body.terms);
  if (!terms) throw new HttpError(400, 'Keep at least one clause in the terms.');
  await saveHouseTemplate(terms, parseSchedule(body.schedule));
  res.json({ ok: true });
}

// ── Market Prices page ───────────────────────────────────────────────────────

/**
 * Open (unfixed) contracts with their verified lorries, for the Market Prices
 * page's exposure panel: it prices them at any black-seed rate with exposureAt.
 */
export async function openContractsForExposure() {
  const contracts = await prisma.unfixedContract.findMany({
    where: { status: { not: 'FIXED' } },
    include: contractInclude,
    orderBy: { fixDeadline: 'asc' },
  });
  return contracts.map((c) => {
    const verified = lorriesOf(c).verified;
    return {
      contractNo: c.contractNo,
      partyName: c.party.name,
      baseRate: Number(c.baseRate),
      fixDeadline: c.fixDeadline,
      daysLeft: daysUntil(c.fixDeadline, new Date()),
      netKg: verified.reduce((s, l) => s + l.netKg, 0),
      lorries: verified,
    };
  });
}

import type { Request, Response } from 'express';
import { Prisma, type Party } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { HttpError } from '../lib/httpError.js';
import { logger } from '../lib/logger.js';
import { clearCache } from '../lib/cache.js';
import { fyLabelShort, istFinancialYearStart, istMidnight } from '../lib/istDate.js';
import { allocateSaleOrderNumber, releaseSaleSerial } from '../lib/saleOrderNumber.js';
import { isSaleOrderFulfilled, orderFilledKg } from '../lib/calc.js';
import { closeTolerancePctFor } from '../services/delivery.service.js';
import { whatsappService } from '../services/whatsapp.service.js';
import { uploadBufferToStorage } from '../lib/upload.js';
import { getCompanyProfileRow } from './settings.controller.js';
import {
  calcGst,
  currentCostStamps,
  deriveDestinationFreight,
  gstFractionForProduct,
} from './sale.controller.js';
import {
  buildSchedule,
  dueThrough,
  monthKeyOf,
  monthLabel,
  monthsBetween,
  parseMonthKey,
  scheduledMonthCount,
  addMonths,
  type MonthKey,
} from '../lib/saleContract.js';
import { renderSaleContractPdf, DEFAULT_SALE_CONTRACT_TERMS, fillSaleTerms } from '../lib/saleContractPdf.js';
import {
  closeSaleContractSchema,
  contractTermsSchema,
  createSaleContractSchema,
  linkSaleOrdersSchema,
  updateSaleContractSchema,
} from '../schemas/saleContract.schema.js';

const COUNTER_KEY = '__HSC__';
const r2 = (n: number) => Math.round(n * 100) / 100;

export const PRODUCT_LABEL: Record<string, string> = {
  HUSK: 'Husk',
  PAPPU: 'Pappu',
  WASTE: 'Tamarind Waste',
  TPS: 'TPS (Brokens)',
  SHELL: 'Tamarind Shell',
  PRECLEANER_DUST: 'Pre Cleaner Dust',
  NALLA_POKKULU: 'Nalla Pokkulu',
  NALLA_CHINTAPANDU: 'Nalla Chintapandu',
};

const contractInclude = {
  buyer: { select: { id: true, name: true, nickname: true, phone: true, phone2: true, waLanguage: true } },
  broker: { select: { id: true, name: true } },
  saleOrders: {
    orderBy: { saleDate: 'asc' },
    select: {
      id: true,
      orderNumber: true,
      saleDate: true,
      contractMonth: true,
      tonnageKg: true,
      ratePerKg: true,
      status: true,
      closedAt: true,
      closeReason: true,
      qtyAdjustKg: true,
      qtyAdjustNote: true,
      dispatches: {
        orderBy: { dispatchDate: 'asc' },
        select: { id: true, dispatchDate: true, weightKg: true, vehicleNumber: true, invoiceNumber: true, status: true },
      },
    },
  },
} satisfies Prisma.SaleContractInclude;

type ContractRow = Prisma.SaleContractGetPayload<{ include: typeof contractInclude }>;
type ContractOrder = ContractRow['saleOrders'][number];

async function actorName(req: Request): Promise<string | null> {
  if (!req.user?.userId) return null;
  const u = await prisma.user.findUnique({ where: { id: req.user.userId }, select: { name: true } });
  return u?.name ?? null;
}

// Lifted against the contract: lorries plus any manual quantity adjustment.
const dispatchedOf = (o: { dispatches: { weightKg: number }[]; qtyAdjustKg?: number | null }) => orderFilledKg(o);
const isOpenOrder = (o: { closedAt: Date | null; status: string }) =>
  o.closedAt == null && (o.status === 'PENDING' || o.status === 'PARTIAL');

async function loadContract(id: string): Promise<ContractRow> {
  const c = await prisma.saleContract.findUnique({ where: { id }, include: contractInclude });
  if (!c) throw new HttpError(404, 'Sale contract not found');
  return c;
}

// ── Summary ──────────────────────────────────────────────────────────────────

function summarize(c: ContractRow, now = new Date()) {
  const currentMonth = monthKeyOf(now);
  const liftedByMonth: Record<MonthKey, number> = {};
  for (const o of c.saleOrders) {
    const key = o.contractMonth ?? monthKeyOf(o.saleDate);
    liftedByMonth[key] = (liftedByMonth[key] ?? 0) + dispatchedOf(o);
  }
  const liftedKg = Object.values(liftedByMonth).reduce((s, v) => s + v, 0);
  const rate = Number(c.ratePerKg);
  const schedule = buildSchedule({
    startMonth: c.startMonth,
    totalKg: c.totalQtyKg,
    monthlyKg: c.monthlyQtyKg,
    liftedByMonth,
    currentMonth,
  });
  const months = scheduledMonthCount(c.totalQtyKg, c.monthlyQtyKg);
  const endMonth = addMonths(c.startMonth, months - 1);
  const curIdx = monthsBetween(c.startMonth, currentMonth);
  const current = schedule.find((r) => r.month === currentMonth) ?? null;
  const dueToDateKg = curIdx < 0 ? 0 : dueThrough(curIdx, c.totalQtyKg, c.monthlyQtyKg);
  const liftedBeforeCurrent = c.saleOrders
    .filter((o) => (o.contractMonth ?? monthKeyOf(o.saleDate)) < currentMonth)
    .reduce((s, o) => s + dispatchedOf(o), 0);
  // Behind = what should already have gone by the end of LAST month and hasn't.
  const dueBeforeCurrent = curIdx <= 0 ? 0 : dueThrough(curIdx - 1, c.totalQtyKg, c.monthlyQtyKg);
  const currentOrder = c.saleOrders.find((o) => o.contractMonth === currentMonth) ?? null;

  return {
    id: c.id,
    contractNo: c.contractNo,
    buyer: c.buyer,
    broker: c.broker,
    product: c.product,
    productLabel: PRODUCT_LABEL[c.product] ?? c.product,
    dealDate: c.dealDate,
    startMonth: c.startMonth,
    endMonth,
    months,
    totalQtyKg: c.totalQtyKg,
    monthlyQtyKg: c.monthlyQtyKg,
    ratePerKg: rate,
    priceType: c.priceType,
    gstExempt: c.gstExempt,
    brokerageRatePerKg: Number(c.brokerageRatePerKg),
    dueDays: c.dueDays,
    buyerAddressId: c.buyerAddressId,
    notes: c.notes,
    status: c.status,
    closedAt: c.closedAt,
    closedBy: c.closedBy,
    closeReason: c.closeReason,
    createdBy: c.createdBy,
    createdAt: c.createdAt,
    hasCustomTerms: c.terms != null,

    contractValue: r2(c.totalQtyKg * rate),
    liftedKg,
    liftedValue: r2(liftedKg * rate),
    balanceKg: Math.max(0, c.totalQtyKg - liftedKg),
    excessKg: Math.max(0, liftedKg - c.totalQtyKg),
    progressPct: c.totalQtyKg > 0 ? Math.min(100, r2((liftedKg / c.totalQtyKg) * 100)) : 0,
    dueToDateKg,
    behindKg: Math.max(0, dueBeforeCurrent - liftedBeforeCurrent),
    aheadKg: Math.max(0, liftedKg - dueToDateKg),
    currentMonth,
    current: current
      ? {
          ...current,
          remainingKg: Math.max(0, current.targetKg - current.liftedKg),
          orderId: currentOrder?.id ?? null,
          orderNumber: currentOrder?.orderNumber ?? null,
        }
      : null,
    notStarted: curIdx < 0,
    schedule,
    orders: c.saleOrders.map((o) => ({
      id: o.id,
      orderNumber: o.orderNumber,
      saleDate: o.saleDate,
      contractMonth: o.contractMonth,
      tonnageKg: o.tonnageKg,
      ratePerKg: Number(o.ratePerKg),
      dispatchedKg: dispatchedOf(o),
      status: o.status,
      closedAt: o.closedAt,
      closeReason: o.closeReason,
      lorries: o.dispatches.map((d) => ({ ...d })),
    })),
  };
}
export type SaleContractSummary = ReturnType<typeof summarize>;

// ── Monthly orders ───────────────────────────────────────────────────────────

/** The delivery snapshot a new order copies from the buyer (as createSaleOrder does). */
async function buyerSnapshot(buyer: Party, addressId: string | null) {
  let addr = addressId ? await prisma.partyAddress.findUnique({ where: { id: addressId } }) : null;
  if (!addr) {
    const all = await prisma.partyAddress.findMany({ where: { partyId: buyer.id }, orderBy: { createdAt: 'asc' } });
    addr = all.find((a) => a.isDefault) ?? all[0] ?? null;
  }
  return {
    effectiveDestination: addr?.destination || buyer.destination || null,
    fields: {
      buyerAddressId: addr?.id ?? null,
      buyerAddress: addr?.address || buyer.address || null,
      buyerCity: addr?.city || buyer.city || null,
      buyerState: addr?.state || buyer.state || null,
      buyerPincode: addr?.pincode || buyer.pincode || null,
      buyerGstin: addr?.gstin || buyer.gstin || null,
      buyerPhone: addr?.phone || buyer.phone || null,
      buyerPhone2: addr?.phone2 || buyer.phone2 || null,
      buyerLocationLink: addr?.locationLink || buyer.locationLink || null,
    },
  };
}

/** Money fields for an order of `kg` under this contract. */
async function orderMoney(c: { product: string; ratePerKg: Prisma.Decimal | number; gstExempt: boolean; priceType: 'BASE' | 'DELIVERY' }, buyer: Party, kg: number, destination: string | null) {
  const rate = Number(c.ratePerKg);
  const fraction = await gstFractionForProduct(c.product);
  const { destination: dest, freightCharge } = await deriveDestinationFreight(buyer, kg, c.priceType, destination);
  return {
    gstAmount: c.gstExempt ? 0 : calcGst(kg, rate, fraction),
    destination: dest,
    freightCharge,
  };
}

/** Remove an order that never shipped, giving its number back to the series. */
async function deleteEmptyOrder(tx: Prisma.TransactionClient, orderId: string) {
  const o = await tx.saleOrder.findUnique({
    where: { id: orderId },
    select: { id: true, orderSeriesKey: true, orderFy: true, _count: { select: { dispatches: true, dispatchSlots: true } } },
  });
  if (!o || o._count.dispatches > 0) return false;
  if (o._count.dispatchSlots > 0) await tx.dispatchSlot.deleteMany({ where: { saleOrderId: o.id } });
  await tx.saleOrder.delete({ where: { id: o.id } });
  if (o.orderSeriesKey && o.orderFy) await releaseSaleSerial(tx, o.orderSeriesKey, o.orderFy);
  return true;
}

/** Short-close (or drop, when nothing shipped) an earlier month's order, its balance carrying forward. */
async function closeForCarry(tx: Prisma.TransactionClient, o: ContractOrder, intoMonth: MonthKey, contractNo: string) {
  if (o.dispatches.length === 0) {
    await deleteEmptyOrder(tx, o.id);
    return;
  }
  const short = Math.max(0, o.tonnageKg - dispatchedOf(o));
  const allDelivered = o.dispatches.every((d) => d.status === 'DELIVERED');
  await tx.saleOrder.update({
    where: { id: o.id },
    data: {
      status: allDelivered ? 'DELIVERED' : 'DISPATCHED',
      closedAt: new Date(),
      closeReason: short > 0
        ? `${contractNo}: ${short.toLocaleString('en-IN')} kg carried forward to ${monthLabel(intoMonth, true)}`
        : `${contractNo}: month closed`,
    },
  });
}

/**
 * Bring a contract's orders in line with the calendar. Idempotent, so it runs
 * on every list/read, nightly, and after any edit:
 *  - earlier months' open orders are short-closed (empty ones deleted) - their
 *    balance carries into this month;
 *  - this month gets one order for (due by month end − lifted so far);
 *  - an existing, still-open order for this month is re-sized to that figure;
 *  - a contract whose whole quantity has gone is marked COMPLETED.
 * Serialised per contract with a transaction-scoped advisory lock, so two
 * page loads at once cannot both book the month.
 */
export async function syncContractOrders(contractId: string, now = new Date(), opts: { forceBook?: boolean } = {}) {
  const cur = monthKeyOf(now);
  const touched = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'sale-contract:' + contractId}))`;
    const c = await tx.saleContract.findUnique({ where: { id: contractId }, include: { ...contractInclude, buyer: true } });
    if (!c || c.status !== 'ACTIVE') return false;
    const curIdx = monthsBetween(c.startMonth, cur);
    if (curIdx < 0) return false;
    let changed = false;

    for (const o of c.saleOrders) {
      const key = o.contractMonth ?? monthKeyOf(o.saleDate);
      if (key < cur && isOpenOrder(o)) {
        await closeForCarry(tx, o, cur, c.contractNo);
        changed = true;
      }
    }

    const lifted = c.saleOrders.reduce((s, o) => s + dispatchedOf(o), 0);
    const tolerancePct = await closeTolerancePctFor(c.product);
    if (isSaleOrderFulfilled(c.totalQtyKg, lifted, tolerancePct)) {
      const open = c.saleOrders.filter((o) => isOpenOrder(o) && (o.contractMonth ?? '') >= cur);
      for (const o of open) await closeForCarry(tx, o, cur, c.contractNo);
      await tx.saleContract.update({
        where: { id: c.id },
        data: { status: 'COMPLETED', closedAt: new Date(), closeReason: 'Whole contract quantity lifted' },
      });
      return true;
    }

    const existing = c.saleOrders.find((o) => o.contractMonth === cur) ?? null;
    const liftedOutside = c.saleOrders.filter((o) => o.id !== existing?.id).reduce((s, o) => s + dispatchedOf(o), 0);
    let target = Math.max(0, dueThrough(curIdx, c.totalQtyKg, c.monthlyQtyKg) - liftedOutside);
    // Ahead of schedule but the buyer wants a lorry anyway: book up to a month's quota.
    if (opts.forceBook && target <= 0) target = Math.min(c.monthlyQtyKg, c.totalQtyKg - lifted);

    if (existing) {
      if (!isOpenOrder(existing)) return changed;
      const shipped = dispatchedOf(existing);
      const want = Math.max(target, shipped);
      if (want <= 0 && shipped === 0) {
        await deleteEmptyOrder(tx, existing.id);
        return true;
      }
      const rateChanged = shipped === 0 && Number(existing.ratePerKg) !== Number(c.ratePerKg);
      if (want !== existing.tonnageKg || rateChanged) {
        const snap = await buyerSnapshot(c.buyer, c.buyerAddressId);
        const money = await orderMoney(c, c.buyer, want, snap.effectiveDestination);
        await tx.saleOrder.update({
          where: { id: existing.id },
          data: {
            tonnageKg: want,
            ...(rateChanged ? { ratePerKg: c.ratePerKg } : {}),
            gstAmount: money.gstAmount,
            freightCharge: money.freightCharge,
          },
        });
        changed = true;
      }
      return changed;
    }

    if (target <= 0) return changed; // lifted ahead - nothing asked of this month

    const { year, month } = parseMonthKey(cur);
    const monthStart = istMidnight(year, month, 1);
    const saleDate = c.dealDate > monthStart ? c.dealDate : monthStart;
    const snap = await buyerSnapshot(c.buyer, c.buyerAddressId);
    const money = await orderMoney(c, c.buyer, target, snap.effectiveDestination);
    const stamps = await currentCostStamps(money.destination ?? snap.effectiveDestination, c.priceType);
    const numbering = await allocateSaleOrderNumber(tx, c.buyer, saleDate);
    await tx.saleOrder.create({
      data: {
        ...numbering,
        saleDate,
        product: c.product,
        buyerId: c.buyerId,
        brokerId: c.brokerId,
        tonnageKg: target,
        ratePerKg: c.ratePerKg,
        dueDays: c.dueDays,
        poNumber: c.contractNo,
        poDate: c.dealDate,
        ...snap.fields,
        gstAmount: money.gstAmount,
        gstExempt: c.gstExempt,
        brokerageRatePerKg: c.brokerageRatePerKg,
        destination: money.destination,
        freightCharge: money.freightCharge,
        priceType: c.priceType,
        saleContractId: c.id,
        contractMonth: cur,
        ...stamps,
      },
    });
    return true;
  });
  if (touched) clearCache('sale-orders');
  return touched;
}

async function syncAllActive(now = new Date()) {
  const active = await prisma.saleContract.findMany({ where: { status: 'ACTIVE' }, select: { id: true, contractNo: true } });
  for (const c of active) {
    try {
      await syncContractOrders(c.id, now);
    } catch (e) {
      logger.error(`[sale-contract] sync failed for ${c.contractNo}`, e);
    }
  }
  return active.length;
}

/**
 * For the Sale Orders list: the month's contract orders must exist there even
 * when nobody opened the contracts page (the cron only runs with WhatsApp on).
 * Throttled to once per 10 minutes per server process.
 */
let lastThrottledSync = 0;
export async function syncSaleContractsThrottled() {
  if (Date.now() - lastThrottledSync < 10 * 60 * 1000) return;
  lastThrottledSync = Date.now();
  try {
    await syncAllActive();
  } catch (e) {
    logger.error('[sale-contract] throttled sync failed', e);
  }
}

// ── List / read ──────────────────────────────────────────────────────────────

export async function listSaleContracts(_req: Request, res: Response) {
  await syncAllActive();
  const contracts = await prisma.saleContract.findMany({ include: contractInclude, orderBy: { dealDate: 'desc' } });
  const rows = contracts.map((c) => summarize(c));
  const active = rows.filter((r) => r.status === 'ACTIVE');
  res.json({
    contracts: rows,
    summary: {
      activeCount: active.length,
      activeBalanceKg: active.reduce((s, r) => s + r.balanceKg, 0),
      activeBalanceValue: r2(active.reduce((s, r) => s + r.balanceKg * r.ratePerKg, 0)),
      thisMonthTargetKg: active.reduce((s, r) => s + (r.current?.targetKg ?? 0), 0),
      thisMonthLiftedKg: active.reduce((s, r) => s + (r.current?.liftedKg ?? 0), 0),
      behindCount: active.filter((r) => r.behindKg > 0).length,
      behindKg: active.reduce((s, r) => s + r.behindKg, 0),
    },
  });
}

export async function getSaleContract(req: Request, res: Response) {
  await syncContractOrders(req.params.id);
  res.json(summarize(await loadContract(req.params.id)));
}

/** orderId → contract, for the Sale Orders page's contract chip. */
export async function saleContractFlags(_req: Request, res: Response) {
  const orders = await prisma.saleOrder.findMany({
    where: { saleContractId: { not: null } },
    select: { id: true, contractMonth: true, saleContract: { select: { id: true, contractNo: true } } },
  });
  const byOrderId: Record<string, { contractId: string; contractNo: string; month: string | null }> = {};
  for (const o of orders) {
    if (o.saleContract) byOrderId[o.id] = { contractId: o.saleContract.id, contractNo: o.saleContract.contractNo, month: o.contractMonth };
  }
  res.json({ byOrderId });
}

// ── Create / edit / delete ───────────────────────────────────────────────────

function assertQty(total: number, monthly: number) {
  if (monthly > total) throw new HttpError(400, 'The monthly quantity cannot be more than the contract total.');
}

export async function createSaleContract(req: Request, res: Response) {
  const data = createSaleContractSchema.parse(req.body);
  assertQty(data.totalQtyKg, data.monthlyQtyKg);
  const buyer = await prisma.party.findUnique({ where: { id: data.buyerId }, select: { id: true, type: true } });
  if (!buyer) throw new HttpError(404, 'Buyer not found');
  if (buyer.type === 'SUPPLIER' || buyer.type === 'HAMALI_TEAM') throw new HttpError(400, 'Pick a buyer - this party is not one.');
  const createdBy = await actorName(req);

  const created = await prisma.$transaction(async (tx) => {
    const fy = fyLabelShort(istFinancialYearStart(data.dealDate));
    const counter = await tx.poSerialCounter.upsert({
      where: { seriesKey_fy: { seriesKey: COUNTER_KEY, fy } },
      create: { seriesKey: COUNTER_KEY, fy, lastSerial: 1 },
      update: { lastSerial: { increment: 1 } },
    });
    return tx.saleContract.create({
      data: {
        contractNo: `HSC/${String(counter.lastSerial).padStart(2, '0')}/${fy}`,
        buyerId: data.buyerId,
        product: data.product,
        dealDate: data.dealDate,
        startMonth: data.startMonth,
        totalQtyKg: data.totalQtyKg,
        monthlyQtyKg: data.monthlyQtyKg,
        ratePerKg: data.ratePerKg,
        priceType: data.priceType,
        gstExempt: data.gstExempt,
        brokerId: data.brokerId ?? null,
        brokerageRatePerKg: data.brokerageRatePerKg,
        dueDays: data.dueDays ?? null,
        buyerAddressId: data.buyerAddressId ?? null,
        notes: data.notes ?? null,
        createdBy,
      },
    });
  });
  await syncContractOrders(created.id);
  // Booking confirmation to the buyer - fire-and-forget, never blocks the save.
  void sendBookedConfirmation(created.id).catch((e) => logger.error(`[sale-contract] WhatsApp booking confirmation failed for ${created.contractNo}`, e));
  res.status(201).json(created);
}

export async function updateSaleContract(req: Request, res: Response) {
  const data = updateSaleContractSchema.parse(req.body);
  assertQty(data.totalQtyKg, data.monthlyQtyKg);
  const c = await loadContract(req.params.id);
  const lifted = c.saleOrders.reduce((s, o) => s + dispatchedOf(o), 0);
  // The price terms are what every billed lorry was struck at - once one has
  // gone they are fixed. Quantities, months and wording stay editable.
  if (lifted > 0) {
    const changed: string[] = [];
    if (Number(c.ratePerKg) !== data.ratePerKg) changed.push('rate');
    if (c.product !== data.product) changed.push('product');
    if (c.priceType !== data.priceType) changed.push('price basis');
    if (c.gstExempt !== data.gstExempt) changed.push('GST');
    if (c.startMonth !== data.startMonth) changed.push('start month');
    if (changed.length) {
      throw new HttpError(400, `Lorries have already been lifted on ${c.contractNo}, so its ${changed.join(', ')} can no longer change.`);
    }
  }
  if (data.totalQtyKg < lifted) {
    throw new HttpError(400, `${(lifted / 1000).toFixed(3)} t has already been lifted - the total cannot be less than that.`);
  }
  // A start month moved later must not orphan an order already booked earlier.
  const earlier = c.saleOrders.filter((o) => (o.contractMonth ?? '') < data.startMonth);
  if (earlier.length && earlier.some((o) => o.dispatches.length)) {
    throw new HttpError(400, 'Orders before that start month already have lorries - pick an earlier start month.');
  }
  await prisma.$transaction(async (tx) => {
    for (const o of earlier) await deleteEmptyOrder(tx, o.id);
    await tx.saleContract.update({
      where: { id: c.id },
      data: {
        product: data.product,
        dealDate: data.dealDate,
        startMonth: data.startMonth,
        totalQtyKg: data.totalQtyKg,
        monthlyQtyKg: data.monthlyQtyKg,
        ratePerKg: data.ratePerKg,
        priceType: data.priceType,
        gstExempt: data.gstExempt,
        brokerId: data.brokerId ?? null,
        brokerageRatePerKg: data.brokerageRatePerKg,
        dueDays: data.dueDays ?? null,
        buyerAddressId: data.buyerAddressId ?? null,
        notes: data.notes ?? null,
      },
    });
    // Orders still empty pick up the new price terms.
    for (const o of c.saleOrders) {
      if (isOpenOrder(o) && o.dispatches.length === 0) {
        await tx.saleOrder.update({
          where: { id: o.id },
          data: {
            product: data.product,
            priceType: data.priceType,
            gstExempt: data.gstExempt,
            brokerId: data.brokerId ?? null,
            brokerageRatePerKg: data.brokerageRatePerKg,
            dueDays: data.dueDays ?? null,
          },
        });
      }
    }
  });
  await syncContractOrders(c.id);
  res.json(summarize(await loadContract(c.id)));
}

export async function deleteSaleContract(req: Request, res: Response) {
  const c = await loadContract(req.params.id);
  if (c.saleOrders.some((o) => o.dispatches.length > 0)) {
    throw new HttpError(400, 'Lorries have been lifted on this contract. Close or cancel it instead - the history stays.');
  }
  await prisma.$transaction(async (tx) => {
    for (const o of c.saleOrders) {
      // Orders the contract booked go with it; orders that were linked in are only un-linked.
      if (o.contractMonth && (await deleteEmptyOrder(tx, o.id))) continue;
      await tx.saleOrder.update({ where: { id: o.id }, data: { saleContractId: null, contractMonth: null } }).catch(() => undefined);
    }
    await tx.saleContract.delete({ where: { id: c.id } });
  });
  clearCache('sale-orders');
  res.json({ message: 'Contract deleted' });
}

// ── Close / reopen / book ────────────────────────────────────────────────────

export async function closeSaleContract(req: Request, res: Response) {
  const { outcome, reason } = closeSaleContractSchema.parse(req.body ?? {});
  const c = await loadContract(req.params.id);
  if (c.status !== 'ACTIVE') throw new HttpError(400, 'This contract is already closed.');
  const by = await actorName(req);
  const s = summarize(c);
  await prisma.$transaction(async (tx) => {
    for (const o of c.saleOrders) {
      if (!isOpenOrder(o)) continue;
      if (o.dispatches.length === 0) await deleteEmptyOrder(tx, o.id);
      else {
        await tx.saleOrder.update({
          where: { id: o.id },
          data: {
            status: o.dispatches.every((d) => d.status === 'DELIVERED') ? 'DELIVERED' : 'DISPATCHED',
            closedAt: new Date(),
            closeReason: `${c.contractNo} ${outcome === 'CANCELLED' ? 'cancelled' : 'closed'}`,
          },
        });
      }
    }
    await tx.saleContract.update({
      where: { id: c.id },
      data: {
        status: outcome,
        closedAt: new Date(),
        closedBy: by,
        closeReason: reason?.trim() || (s.balanceKg > 0 ? `Closed with ${(s.balanceKg / 1000).toFixed(3)} t unlifted` : 'Closed'),
      },
    });
  });
  clearCache('sale-orders');
  res.json({ message: outcome === 'CANCELLED' ? 'Contract cancelled' : 'Contract closed' });
}

export async function reopenSaleContract(req: Request, res: Response) {
  const c = await prisma.saleContract.findUnique({ where: { id: req.params.id } });
  if (!c) throw new HttpError(404, 'Sale contract not found');
  if (c.status === 'ACTIVE') throw new HttpError(400, 'This contract is already active.');
  await prisma.saleContract.update({
    where: { id: c.id },
    data: { status: 'ACTIVE', closedAt: null, closedBy: null, closeReason: null },
  });
  await syncContractOrders(c.id);
  res.json({ message: 'Contract re-opened' });
}

/** Book this month's order even though the buyer is ahead (up to one month's quota). */
export async function bookCurrentMonth(req: Request, res: Response) {
  const c = await loadContract(req.params.id);
  if (c.status !== 'ACTIVE') throw new HttpError(400, 'Re-open the contract first.');
  if (monthsBetween(c.startMonth, monthKeyOf(new Date())) < 0) {
    throw new HttpError(400, `Supply starts in ${monthLabel(c.startMonth)}.`);
  }
  await syncContractOrders(c.id, new Date(), { forceBook: true });
  res.json(summarize(await loadContract(c.id)));
}

// ── Linking existing orders ──────────────────────────────────────────────────

export async function linkableSaleOrders(req: Request, res: Response) {
  const c = await prisma.saleContract.findUnique({ where: { id: req.params.id }, select: { buyerId: true, product: true } });
  if (!c) throw new HttpError(404, 'Sale contract not found');
  const orders = await prisma.saleOrder.findMany({
    where: { buyerId: c.buyerId, product: c.product, saleContractId: null },
    orderBy: { saleDate: 'desc' },
    take: 200,
    select: {
      id: true, orderNumber: true, saleDate: true, tonnageKg: true, ratePerKg: true, status: true, closedAt: true, qtyAdjustKg: true,
      dispatches: { select: { weightKg: true } },
    },
  });
  res.json(orders.map((o) => ({ ...o, ratePerKg: Number(o.ratePerKg), dispatchedKg: dispatchedOf(o), dispatches: undefined })));
}

/** Attach orders booked before the contract existed; each counts in the month of its sale date. */
export async function linkSaleOrders(req: Request, res: Response) {
  const { orderIds } = linkSaleOrdersSchema.parse(req.body);
  const c = await loadContract(req.params.id);
  const orders = await prisma.saleOrder.findMany({
    where: { id: { in: orderIds } },
    select: { id: true, orderNumber: true, buyerId: true, product: true, saleDate: true, saleContractId: true },
  });
  if (orders.length !== orderIds.length) throw new HttpError(404, 'One or more sale orders were not found.');
  const bad = orders.filter((o) => o.buyerId !== c.buyerId || o.product !== c.product);
  if (bad.length) throw new HttpError(400, `Only this buyer's ${PRODUCT_LABEL[c.product]} orders can be linked (${bad.map((o) => o.orderNumber ?? o.id).join(', ')}).`);
  const elsewhere = orders.filter((o) => o.saleContractId && o.saleContractId !== c.id);
  if (elsewhere.length) throw new HttpError(400, `Already on another contract: ${elsewhere.map((o) => o.orderNumber ?? o.id).join(', ')}.`);

  // One order per month: a linked order takes its sale month; if the contract
  // already booked an EMPTY order for that month, the linked one replaces it.
  const taken = new Map(c.saleOrders.map((o) => [o.contractMonth, o] as const));
  const months = new Set<string>();
  for (const o of orders) {
    const m = monthKeyOf(o.saleDate);
    if (months.has(m)) throw new HttpError(400, `Two of the picked orders fall in ${monthLabel(m)} - a contract takes one order per month.`);
    months.add(m);
    const holder = taken.get(m);
    if (holder && holder.dispatches.length > 0) {
      throw new HttpError(400, `${c.contractNo} already has ${holder.orderNumber ?? 'an order'} with lorries for ${monthLabel(m)}.`);
    }
  }
  await prisma.$transaction(async (tx) => {
    for (const o of orders) {
      const m = monthKeyOf(o.saleDate);
      const holder = taken.get(m);
      if (holder) await deleteEmptyOrder(tx, holder.id);
      await tx.saleOrder.update({ where: { id: o.id }, data: { saleContractId: c.id, contractMonth: m } });
    }
    // An order dated before the start month pulls the start back to it.
    const earliest = [...months].sort()[0];
    if (earliest && earliest < c.startMonth) {
      await tx.saleContract.update({ where: { id: c.id }, data: { startMonth: earliest } });
    }
  });
  await syncContractOrders(c.id);
  res.json({ linked: orders.length });
}

export async function unlinkSaleOrder(req: Request, res: Response) {
  const o = await prisma.saleOrder.findFirst({ where: { id: req.params.orderId, saleContractId: req.params.id } });
  if (!o) throw new HttpError(404, 'That order is not on this contract.');
  await prisma.saleOrder.update({ where: { id: o.id }, data: { saleContractId: null, contractMonth: null } });
  clearCache('sale-orders');
  res.json({ message: 'Order removed from the contract' });
}

// ── Terms & PDF ──────────────────────────────────────────────────────────────

function termsOf(c: { terms: Prisma.JsonValue | null }) {
  if (Array.isArray(c.terms) && c.terms.length) {
    return (c.terms as { title?: unknown; body?: unknown }[]).map((t) => ({ title: String(t.title ?? ''), body: String(t.body ?? '') }));
  }
  return DEFAULT_SALE_CONTRACT_TERMS;
}

/** Standard wording, for the New-contract dialog (no contract row yet). */
export async function getStandardSaleContractTerms(_req: Request, res: Response) {
  res.json({ terms: DEFAULT_SALE_CONTRACT_TERMS, custom: false, standard: DEFAULT_SALE_CONTRACT_TERMS });
}

export async function getSaleContractTerms(req: Request, res: Response) {
  const c = await prisma.saleContract.findUnique({ where: { id: req.params.id }, select: { terms: true } });
  if (!c) throw new HttpError(404, 'Sale contract not found');
  res.json({ terms: termsOf(c), custom: c.terms != null, standard: DEFAULT_SALE_CONTRACT_TERMS });
}

export async function saveSaleContractTerms(req: Request, res: Response) {
  const { terms } = contractTermsSchema.parse(req.body);
  const clean = terms?.map((t) => ({ title: t.title.trim(), body: t.body.trim() })).filter((t) => t.title || t.body) ?? null;
  await prisma.saleContract.update({
    where: { id: req.params.id },
    data: { terms: clean && clean.length ? (clean as unknown as Prisma.InputJsonValue) : Prisma.DbNull },
  });
  res.json({ ok: true });
}

/** The contract PDF - shared by the download route and the WhatsApp confirmation. */
async function buildSaleContractPdf(contractId: string): Promise<{ buffer: Buffer; filename: string }> {
  const c = await loadContract(contractId);
  const [profile, buyer, raw] = await Promise.all([
    getCompanyProfileRow(),
    prisma.party.findUnique({
      where: { id: c.buyerId },
      select: { name: true, address: true, city: true, state: true, pincode: true, gstin: true, phone: true, phone2: true },
    }),
    prisma.saleContract.findUnique({ where: { id: c.id }, select: { terms: true } }),
  ]);
  if (!buyer) throw new HttpError(404, 'Buyer not found');
  const s = summarize(c);
  const company = profile.name || 'RVP Industries';
  const terms = fillSaleTerms(termsOf(raw ?? { terms: null }), {
    buyer: buyer.name,
    company,
    product: s.productLabel,
    qty: `${(c.totalQtyKg / 1000).toLocaleString('en-IN', { minimumFractionDigits: 3, maximumFractionDigits: 3 })} MT`,
    monthly: `${(c.monthlyQtyKg / 1000).toLocaleString('en-IN', { minimumFractionDigits: 3, maximumFractionDigits: 3 })} MT`,
    rate: `₹ ${Number(c.ratePerKg).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
    start: monthLabel(c.startMonth),
    end: monthLabel(s.endMonth),
    months: String(s.months),
    priceType: c.priceType,
    gst: c.gstExempt ? 'without GST' : 'plus GST as applicable',
    dueDays: c.dueDays != null ? String(c.dueDays) : null,
  });
  const buffer = await renderSaleContractPdf(
    {
      name: company,
      address: profile.address,
      gstin: profile.gstin,
      contact: profile.contact,
      stateName: profile.stateName,
      stateCode: profile.stateCode,
      pincode: profile.pincode,
      signatureHeight: profile.signatureHeight,
      stampSize: profile.stampSize,
    },
    buyer,
    {
      contractNo: c.contractNo,
      dealDate: c.dealDate,
      productLabel: s.productLabel,
      totalQtyKg: c.totalQtyKg,
      monthlyQtyKg: c.monthlyQtyKg,
      ratePerKg: Number(c.ratePerKg),
      priceType: c.priceType,
      gstExempt: c.gstExempt,
      dueDays: c.dueDays,
      startMonth: monthLabel(c.startMonth),
      endMonth: monthLabel(s.endMonth),
      months: s.months,
      schedule: s.schedule
        .filter((r) => r.quotaKg > 0)
        .map((r) => ({ month: monthLabel(r.month, true), quotaKg: r.quotaKg, liftedKg: r.liftedKg, past: r.state !== 'UPCOMING' })),
      liftedKg: s.liftedKg,
      status: c.status,
      notes: c.notes,
      terms,
    }
  );
  return { buffer, filename: `Sale-Contract-${c.contractNo.replace(/\//g, '-')}.pdf` };
}

export async function saleContractPdf(req: Request, res: Response) {
  const { buffer, filename } = await buildSaleContractPdf(req.params.id);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
  res.send(buffer);
}

// ── WhatsApp ─────────────────────────────────────────────────────────────────

async function sendMonthly(c: ContractRow, now = new Date()) {
  const s = summarize(c, now);
  const due = s.current ? s.current.remainingKg : 0;
  return whatsappService.sendSaleContractMonthly({
    buyerName: c.buyer.name,
    phones: [c.buyer.phone, c.buyer.phone2],
    contractNo: c.contractNo,
    product: s.productLabel,
    monthLabel: monthLabel(s.currentMonth),
    dueThisMonthKg: due,
    liftedKg: s.liftedKg,
    balanceKg: s.balanceKg,
    contractId: c.id,
    language: c.buyer.waLanguage,
  });
}

async function sendBookedConfirmation(contractId: string) {
  const c = await loadContract(contractId);
  const pdf = await buildSaleContractPdf(contractId);
  const url = await uploadBufferToStorage(pdf.buffer, 'application/pdf', '.pdf');
  return whatsappService.sendSaleContractBooked({
    document: { url, filename: pdf.filename },
    buyerName: c.buyer.name,
    phones: [c.buyer.phone, c.buyer.phone2],
    contractNo: c.contractNo,
    dealDate: c.dealDate,
    product: PRODUCT_LABEL[c.product] ?? c.product,
    totalQtyKg: c.totalQtyKg,
    monthlyQtyKg: c.monthlyQtyKg,
    startMonthLabel: monthLabel(c.startMonth as MonthKey),
    ratePerKg: Number(c.ratePerKg),
    priceType: c.priceType,
    gstExempt: c.gstExempt,
    dueDays: c.dueDays,
    contractId: c.id,
    language: c.buyer.waLanguage,
  });
}

/** POST /sale-contracts/:id/send-confirmation - (re)send the booking confirmation. */
export async function sendConfirmationNow(req: Request, res: Response) {
  const result = await sendBookedConfirmation(req.params.id);
  if (!result.ok && !result.skipped) throw new HttpError(502, result.error ?? 'WhatsApp send failed');
  res.json(result);
}

export async function sendMonthlyNow(req: Request, res: Response) {
  await syncContractOrders(req.params.id);
  const c = await loadContract(req.params.id);
  const result = await sendMonthly(c);
  if (!result.ok && !result.skipped) throw new HttpError(502, result.error ?? 'WhatsApp send failed');
  res.json(result);
}

/**
 * Daily: book/close the month's orders for every active contract, then - once
 * per contract per month - send the buyer this month's quantity. The first run
 * of a new month does both, so the message always states the carried figure.
 */
export async function runSaleContractMonthly(now = new Date()): Promise<Record<string, unknown>> {
  const checked = await syncAllActive(now);
  const cur = monthKeyOf(now);
  const due = await prisma.saleContract.findMany({
    where: { status: 'ACTIVE', OR: [{ lastReminderMonth: null }, { lastReminderMonth: { not: cur } }] },
    include: contractInclude,
  });
  let sent = 0;
  for (const c of due) {
    if (monthsBetween(c.startMonth, cur) < 0) continue;
    try {
      await sendMonthly(c, now);
      await prisma.saleContract.update({ where: { id: c.id }, data: { lastReminderMonth: cur } });
      sent += 1;
    } catch (e) {
      logger.error(`[sale-contract] monthly WhatsApp failed for ${c.contractNo}`, e);
    }
  }
  return { checked, sent };
}

import type { Request, Response } from 'express';
import { prisma } from '../lib/prisma.js';
import { Prisma, type Party, type PriceType, type SaleStatus } from '@prisma/client';
import { HttpError } from '../lib/httpError.js';
import { assertNotDuplicateReceipt } from '../lib/receiptDuplicate.js';
import {
  createSaleOrderSchema,
  listSaleOrdersSchema,
  deliverSaleDispatchSchema,
  dispatchSaleOrderSchema,
  markPaidSchema,
  lorryReceiptSchema,
  closeSaleOrderSchema,
  updateFreightCostsSchema,
  updateInternalWeightSchema,
} from '../schemas/sale.schema.js';
import { InventoryService } from '../services/inventory.service.js';
import { computePappuOrderMargins } from './inventory.controller.js';
import { clearCache } from '../lib/cache.js';
import { LedgerService } from '../services/ledger.service.js';
import { confirmDelivery, closeTolerancePctFor } from '../services/delivery.service.js';

import {
  calcSaleFreight,
  calcHamali,
  calcKataFee,
  pappuLoadingHamali,
  customLoadingHamali,
  productLoadingHamali,
  isVehicleExempt,
  seedBackedDispatchedKg,
  isLooseLoadedProduct,
  isSaleOrderFulfilled,
  saleCloseToleranceKg,
  DEFAULT_SALE_CLOSE_TOLERANCE_PCT,
  DEFAULT_SALE_CLOSE_TOLERANCE_BYPRODUCT_PCT,
  orderFilledKg,
} from '../lib/calc.js';
import {
  flatTripFreight,
  associationFeePerTrip,
  withAssociationFee,
  readCostItems,
} from '../lib/transportFreight.js';
import {
  getFreightRateForDestination,
  getCompanyProfileRow,
  getHamaliRate,
  getHamaliRateFull,
  getCustomHamaliRates,
} from './settings.controller.js';
import { uploadFileToStorage } from '../lib/upload.js';
import { extractInvoiceData, type DocumentKind } from '../lib/gemini.js';
import { indianFinancialYear } from '../lib/invoice.js';
import { nextInvoiceSeq, formatInvoiceNumber } from '../lib/invoiceSeries.js';
import { allocateSaleOrderNumber, releaseSaleSerial } from '../lib/saleOrderNumber.js';
import { sendDriverLocationIfNotSent } from '../services/dispatchWhatsapp.service.js';
import { logger } from '../lib/logger.js';
import { markSlotLoaded, releaseSlotForDispatch } from '../services/dispatchSlot.service.js';
import { findWaitingConfirmation, markConfirmationUsed, releaseConfirmationForDispatch } from '../services/lorryConfirmation.service.js';
import { resolveOrderEffectiveDetails, resolveOrderBuyerAddress } from '../lib/orderAddress.js';
import { snapshotDispatchDestination } from '../services/dispatchDestination.service.js';

const GST_RATE = 0.05; // fallback IGST fraction (5%) when a commodity has no configured rate

/** GST on weight × rate at the given fraction (default 5%), rounded to paise. */
export function calcGst(weightKg: number, ratePerKg: number, fraction: number = GST_RATE): number {
  return Math.round(weightKg * ratePerKg * fraction * 100) / 100;
}

/** GST fraction (e.g. 0.05) configured for a commodity in Settings; defaults to 5%. */
export async function gstFractionForProduct(product: string): Promise<number> {
  const info = await prisma.productTaxInfo.findUnique({ where: { product: product as any } });
  const pct = info?.gstRate != null ? Number(info.gstRate) : 5;
  return pct / 100;
}

/**
 * How this order is priced when the client doesn't say.
 *
 * Pappu is always quoted landed at the buyer's place. Husk and the other
 * byproducts are normally lifted ex-works on the buyer's own lorry, so they
 * default to BASE - only the occasional delivered husk deal ticks the box.
 */
function resolvePriceType(priceType: PriceType | undefined, product: string): PriceType {
  if (priceType) return priceType;
  return product === 'PAPPU' ? 'DELIVERY' : 'BASE';
}

/**
 * Destination + outward freight, derived from the buyer's party + Settings rate.
 *
 * BASE-priced orders carry NO freight: the buyer's rate is ex-works and their own
 * lorry lifts the goods. The destination is still recorded (it's where the goods
 * are going, and the invoice/e-way bill wants it) but the freight is zero even
 * when the party has a destination on file - otherwise a husk buyer who also
 * takes delivered pappu would silently be charged freight on every ex-works
 * husk lorry, and the pool would be billed for a lorry we never hired.
 */
export async function deriveDestinationFreight(buyer: Party, weightKg: number, priceType: PriceType, overrideDestination?: string | null) {
  const destination = overrideDestination !== undefined ? overrideDestination : (buyer.destination ?? null);
  if (priceType === 'BASE') return { destination, freightCharge: 0 };
  const rate = await getFreightRateForDestination(destination);
  return { destination, freightCharge: calcSaleFreight(weightKg, rate) };
}

/**
 * Attach computed fulfilment fields. `dispatchedKg` is the sum of all dispatch
 * weights; `remainingKg` is the still-to-ship balance against the ordered weight.
 *
 * A closed order has NO balance left to ship whatever the arithmetic says - it
 * finished under its booked tonnage and was closed on that (see closedAt). The
 * gap is still reported as `shortKg` so the shortfall stays visible rather than
 * silently vanishing.
 */
function withFulfilment<
  T extends { tonnageKg: number; closedAt?: Date | null; dispatches?: { weightKg: number; status?: string }[]; status?: string; qtyAdjustKg?: number | null },
>(order: T) {
  // Includes any manual quantity adjustment (kg carried on another order's lorry).
  const dispatchedKg = orderFilledKg(order);
  const balanceKg = Math.max(0, order.tonnageKg - dispatchedKg);
  const closed = order.closedAt != null;
  const status = closed && (order.status === 'PARTIAL' || order.status === 'PENDING')
    ? (order.dispatches?.length && order.dispatches.every((d) => d.status === 'DELIVERED') ? 'DELIVERED' : 'DISPATCHED')
    : order.status;
  return {
    ...order,
    ...(status ? { status } : {}),
    dispatchedKg,
    remainingKg: closed ? 0 : balanceKg,
    shortKg: closed ? balanceKg : 0,
  };
}

export async function listSaleOrders(req: Request, res: Response) {
  const { status, product, skip, take, all } = listSaleOrdersSchema.parse(req.query);
  const isAll = all === 'true';
  const statusFilter = status
    ? status === 'PENDING'
      ? { in: ['PENDING', 'PARTIAL'] as SaleStatus[] }
      : status
    : undefined;
  // Sale contracts book one order per month; make sure this month's exist
  // before listing (dynamic import - the contract controller imports this file).
  await (await import('./saleContract.controller.js')).syncSaleContractsThrottled();
  const orders = await prisma.saleOrder.findMany({
    // The main listing is paginated (take 100). Aging reports bypass this by passing all=true.
    where: { ...(statusFilter ? { status: statusFilter } : {}), ...(product ? { product } : {}) },
    skip: isAll ? undefined : skip,
    take: isAll ? undefined : take,
    orderBy: { saleDate: 'desc' },
    include: {
      buyer: { include: { addresses: { orderBy: { createdAt: 'asc' } } } },
      broker: true,
      saleContract: { select: { id: true, contractNo: true } },
      dispatches: {
        orderBy: { dispatchDate: 'asc' },
        // Buyer receipts and credit notes let the sales page show a shipment as Paid once
        // cleared (settledByDispatch sums amount + TDS + shortage + credit notes).
        include: {
          transport: true,
          receipts: {
            where: { type: 'BUYER' },
            select: { id: true, saleDispatchId: true, type: true, amount: true, tdsAmount: true, shortageAmount: true },
          },
          creditNotes: {
            where: { status: 'ISSUED' },
            select: { id: true, saleDispatchId: true, totalAmount: true, reason: true, noteNumber: true, status: true },
          },
          emailLogs: {
            orderBy: { sentAt: 'desc' },
            take: 1,
            select: {
              id: true,
              status: true,
              sentAt: true,
              deliveredAt: true,
              openedAt: true,
              documentType: true,
              recipientEmail: true,
              errorMessage: true,
            },
          },
        },
      },
    },
  });
  res.json(orders.map(withFulfilment));
}

export async function getSaleOrder(req: Request, res: Response) {
  const order = await prisma.saleOrder.findUnique({
    where: { id: req.params.id },
    include: {
      buyer: { include: { addresses: { orderBy: { createdAt: 'asc' } } } },
      broker: true,
      dispatches: {
        orderBy: { dispatchDate: 'asc' },
        include: {
          transport: true,
          receipts: {
            where: { type: 'BUYER' },
            select: { id: true, saleDispatchId: true, type: true, amount: true, tdsAmount: true, shortageAmount: true },
          },
          creditNotes: {
            where: { status: 'ISSUED' },
            select: { id: true, saleDispatchId: true, totalAmount: true, reason: true, noteNumber: true, status: true },
          },
          emailLogs: {
            orderBy: { sentAt: 'desc' },
            take: 1,
            select: {
              id: true,
              status: true,
              sentAt: true,
              deliveredAt: true,
              openedAt: true,
              documentType: true,
              recipientEmail: true,
              errorMessage: true,
            },
          },
        },
      },
    },
  });
  if (!order) throw new HttpError(404, 'Sale order not found');
  res.json(withFulfilment(order));
}

/** Fetch a single dispatch (with its order + buyer + broker) for the invoice view. */
export async function getSaleDispatch(req: Request, res: Response) {
  const dispatch = await prisma.saleDispatch.findUnique({
    where: { id: req.params.id },
    include: { saleOrder: { include: { buyer: { include: { addresses: { orderBy: { createdAt: 'asc' } } } }, broker: true } } },
  });
  if (!dispatch) throw new HttpError(404, 'Dispatch not found');
  res.json(dispatch);
}

/** The dispatch shape the lorry-receipt endpoints return (drives the printed GC). */
const lorryReceiptInclude = { saleOrder: { include: { buyer: true, broker: true } } } as const;

/**
 * Next number in the GC book. The consignment note runs a single plain serial
 * (the book is not financial-year scoped), so the next one is simply the highest
 * issued number + 1. Hand-typed numbers that carry a prefix ("SRL-55") still
 * count - only their digits are read.
 */
async function nextGcNumber(tx: Prisma.TransactionClient): Promise<string> {
  const issued = await tx.saleDispatch.findMany({
    where: { lrNumber: { not: null } },
    select: { lrNumber: true },
  });
  const highest = issued.reduce((max, r) => {
    const digits = String(r.lrNumber).replace(/\D/g, '');
    const n = digits ? Number(digits) : 0;
    return n > max ? n : max;
  }, 0);
  return String(highest + 1);
}

/** Goods ship in 50 kg bags, so a lorry's packing follows from its weight. */
const DEFAULT_KG_PER_BAG = 50;

/**
 * Assign this shipment its GC number, if it has none. Idempotent - a receipt
 * that already carries a number (auto-assigned earlier, or typed off the
 * transporter's book) is returned untouched, so reprints never renumber. The GC
 * date defaults to the invoice date, falling back to the dispatch date, and the
 * packing to the dispatched weight in 50 kg bags (30 t = 600 bags).
 *
 * Only buyers whose party record has the lorry receipt switched on get one, so a
 * number is never burnt on a shipment that ships without a GC note. Shared by
 * the `/lorry-receipt/assign` route (opening the printable page) and the
 * WhatsApp dispatch bundle (dispatchWhatsapp.service.ts), which needs the same
 * number issued before it can render the GC page as the bundle's third PDF page.
 */
export async function ensureLorryReceiptAssigned(dispatchId: string) {
  return prisma.$transaction(async (tx) => {
    const dispatch = await tx.saleDispatch.findUnique({
      where: { id: dispatchId },
      include: { saleOrder: { select: { buyer: { select: { name: true, lorryReceiptEnabled: true } } } } },
    });
    if (!dispatch) throw new HttpError(404, 'Dispatch not found');
    if (dispatch.lrNumber) {
      return tx.saleDispatch.findUnique({ where: { id: dispatch.id }, include: lorryReceiptInclude });
    }
    const buyer = dispatch.saleOrder?.buyer;
    if (!buyer?.lorryReceiptEnabled) {
      throw new HttpError(
        400,
        `Lorry receipts are switched off for ${buyer?.name ?? 'this buyer'}. Turn on "Lorry receipt (GC)" on their party record to issue one.`
      );
    }
    const kgPerBag = dispatch.lrKgPerBag ?? DEFAULT_KG_PER_BAG;
    return tx.saleDispatch.update({
      where: { id: dispatch.id },
      data: {
        lrNumber: await nextGcNumber(tx),
        lrDate: dispatch.lrDate ?? dispatch.invoiceDate ?? dispatch.dispatchDate,
        lrKgPerBag: kgPerBag,
        lrBags: dispatch.lrBags ?? (kgPerBag > 0 ? Math.round(dispatch.weightKg / kgPerBag) : null),
      },
      include: lorryReceiptInclude,
    });
  });
}

export async function assignLorryReceiptNumber(req: Request, res: Response) {
  const updated = await ensureLorryReceiptAssigned(req.params.id);
  clearCache('sale-orders');
  res.json(updated);
}

/**
 * Save the Surya Road Lines lorry receipt (GC) details typed on the printable
 * copy. The GC number is assigned automatically (see assignLorryReceiptNumber)
 * but stays editable here, so a receipt written into the transporter's physical
 * book out of order can be corrected to match; persisting it keeps every reprint
 * identical to the copy that travelled with the lorry.
 */
export async function saveLorryReceipt(req: Request, res: Response) {
  const body = lorryReceiptSchema.parse(req.body);

  const dispatch = await prisma.saleDispatch.findUnique({ where: { id: req.params.id } });
  if (!dispatch) throw new HttpError(404, 'Dispatch not found');

  let transportIdUpdate: string | undefined | null = undefined;
  if (body.transportProvider !== undefined) {
    if (body.transportProvider) {
      const match = await prisma.transport.findFirst({
        where: {
          OR: [
            { code: body.transportProvider },
            { name: { contains: body.transportProvider, mode: 'insensitive' } },
          ],
        },
      });
      if (match) transportIdUpdate = match.id;
    } else {
      transportIdUpdate = null;
    }
  }

  const updated = await prisma.saleDispatch.update({
    where: { id: req.params.id },
    data: {
      lrNumber: body.lrNumber?.trim() || null,
      lrDate: body.lrDate ? new Date(body.lrDate) : null,
      lrBags: body.lrBags ?? null,
      lrKgPerBag: body.lrKgPerBag ?? null,
      ...(body.transportProvider !== undefined ? { transportProvider: body.transportProvider || null } : {}),
      ...(transportIdUpdate !== undefined ? { transportId: transportIdUpdate } : {}),
    },
    include: lorryReceiptInclude,
  });

  clearCache('sale-orders');
  res.json(updated);
}

/**
 * Delete / clear the Surya Road Lines lorry receipt (GC) details for a dispatch.
 */
export async function deleteLorryReceipt(req: Request, res: Response) {
  const dispatch = await prisma.saleDispatch.findUnique({ where: { id: req.params.id } });
  if (!dispatch) throw new HttpError(404, 'Dispatch not found');

  const updated = await prisma.saleDispatch.update({
    where: { id: req.params.id },
    data: {
      lrNumber: null,
      lrDate: null,
      lrBags: null,
      lrKgPerBag: null,
    },
    include: lorryReceiptInclude,
  });

  clearCache('sale-orders');
  res.json(updated);
}

/**
 * Update freight costs, custom deductions/additions, custom hamali, custom kata, custom retention on a dispatch.
 */
export async function updateDispatchFreightCosts(req: Request, res: Response) {
  const dispatch = await prisma.saleDispatch.findUnique({ where: { id: req.params.id } });
  if (!dispatch) throw new HttpError(404, 'Dispatch not found');

  const data = updateFreightCostsSchema.parse(req.body);

  // The association fee is re-asserted on every save, not just at dispatch.
  // This form sends the whole deduction list back, so without this a user who
  // deleted the ₹300 line - or who saved a form rendered before the fee was
  // configured - would quietly settle the trip without it. Clearing the list
  // entirely (null) is likewise not a way around the fee.
  const associationFee = await associationFeePerTrip(dispatch.transportId, dispatch.weightKg);
  const deductions =
    data.freightDeductions !== undefined
      ? withAssociationFee(readCostItems(data.freightDeductions ?? []), associationFee)
      : null;

  const updated = await prisma.saleDispatch.update({
    where: { id: req.params.id },
    data: {
      ...(data.freightCharge !== undefined ? { freightCharge: data.freightCharge } : {}),
      ...(data.customHamali !== undefined ? { customHamali: data.customHamali != null ? Number(data.customHamali) : null } : {}),
      ...(data.customKata !== undefined ? { customKata: data.customKata != null ? Number(data.customKata) : null } : {}),
      ...(data.customRetention !== undefined ? { customRetention: data.customRetention != null ? Number(data.customRetention) : null } : {}),
      ...(data.freightAdditions !== undefined ? { freightAdditions: data.freightAdditions === null ? Prisma.JsonNull : (data.freightAdditions as unknown as Prisma.InputJsonValue) } : {}),
      ...(deductions !== null
        ? {
            freightDeductions: deductions.length
              ? (deductions as unknown as Prisma.InputJsonValue)
              : Prisma.JsonNull,
          }
        : {}),
    },
  });

  clearCache('sale-orders');
  res.json(updated);
}

/**
 * Update the internal weight on a dispatch. Intentionally has NO status guard -
 * the user needs to edit this even after the lorry is delivered, because the
 * accurate internal weight is sometimes not known at dispatch time.
 */
export async function updateDispatchInternalWeight(req: Request, res: Response) {
  const dispatch = await prisma.saleDispatch.findUnique({
    where: { id: req.params.id },
    include: { saleOrder: { select: { product: true } } },
  });
  if (!dispatch) throw new HttpError(404, 'Dispatch not found');
  if (dispatch.saleOrder.product !== 'PAPPU') {
    throw new HttpError(400, 'Internal weight is only applicable to Pappu products.');
  }

  const data = updateInternalWeightSchema.parse(req.body);

  if (data.internalWeightKg > dispatch.weightKg) {
    throw new HttpError(400, 'Internal weight cannot be greater than the dispatched weight.');
  }

  const updated = await prisma.saleDispatch.update({
    where: { id: req.params.id },
    data: { internalWeightKg: data.internalWeightKg },
  });

  clearCache('sale-orders');
  res.json(updated);
}

/**
 * The 3% margin requirement only applies to Pappu (whose cost is derived from the
 * black-seed pool). Husk/Waste/TPS carry no black-seed cost, so no margin check.
 */
async function assertPappuMargin(product: string, ratePerKg: number, marginOverride: boolean) {
  if (product !== 'PAPPU') return;
  const pappuCost = await InventoryService.getBlackSeedPappuCostPerKg();
  const minRateRequired = pappuCost * 1.03;
  if (pappuCost > 0 && ratePerKg < minRateRequired && !marginOverride) {
    throw new HttpError(
      403,
      `Selling price (₹${ratePerKg.toFixed(2)}/kg) is below the minimum 3% profit margin over the live pappu cost (₹${pappuCost.toFixed(2)}/kg, black-seed cost ÷ 60%). Minimum: ₹${minRateRequired.toFixed(2)}/kg. Admin override required.`
    );
  }
}

/**
 * The cost rates as they stand RIGHT NOW, pinned onto a new sale order.
 *
 * Freight used to be read live on every margin calculation, so editing a
 * destination's rate in Settings silently re-costed every order ever sold to
 * that destination. Stamping at creation makes a rate change apply only from
 * that order onwards - Surat 2800 -> 3000 leaves earlier orders at 2800, which
 * is the rate the delivered sale price was quoted against.
 */
export async function currentCostStamps(destination: string | null, priceType: PriceType) {
  // BASE = ex-works, so there is no freight rate to pin - stamping the Settings
  // rate here would have the Order Planner and the margins deduct freight the
  // order never incurs.
  if (priceType === 'BASE') return { freightRatePerTonne: 0 };
  return { freightRatePerTonne: await getFreightRateForDestination(destination) };
}

/**
 * Pin a fully-shipped Pappu order's seed cost to what actually backed it.
 *
 * From here the Pappu P&L reads this snapshot instead of re-running the
 * allocator, so a later stock-in, PO verification, bank-loan re-rate or Settings
 * edit can no longer move this order's margin.
 *
 * MUST run outside the dispatch/delivery transaction: the allocator reads
 * through `prisma` (not `tx`) and is memoised, so it has to see the committed
 * row. Clearing the cache first is what makes it recompute with the new lorry
 * counted. Idempotent - already-frozen orders are left alone, so calling it
 * again (from delivery, or a re-run of the backfill) is safe.
 */
async function freezeOrderCost(orderId: string) {
  const so = await prisma.saleOrder.findUnique({
    where: { id: orderId },
    select: { product: true, costFrozenAt: true },
  });
  if (!so || so.product !== 'PAPPU' || so.costFrozenAt != null) return;

  clearCache('pappu_order_margins');
  const m = (await computePappuOrderMargins()).find((x) => x.orderId === orderId);
  if (!m) return;

  await prisma.saleOrder.update({
    where: { id: orderId },
    data: {
      seedCostSnapshot: { seedBands: m.seedBands, seedKg: m.seedKg, seedCost: m.seedCost },
      costFrozenAt: new Date(),
    },
  });
}

export async function createSaleOrder(req: Request, res: Response) {
  const data = createSaleOrderSchema.parse(req.body);

  const buyer = await prisma.party.findUnique({ where: { id: data.buyerId } });
  if (!buyer) throw new HttpError(400, 'Buyer not found');
  if (buyer.type === 'SUPPLIER') throw new HttpError(400, 'Selected party is a supplier, not a buyer');

  if (data.brokerId) {
    const broker = await prisma.broker.findUnique({ where: { id: data.brokerId } });
    if (!broker) throw new HttpError(400, 'Broker not found');
  }

  await assertPappuMargin(data.product, Number(data.ratePerKg), data.marginOverride);

  let selectedAddr: { id?: string | null; label?: string | null; address?: string | null; city?: string | null; state?: string | null; pincode?: string | null; gstin?: string | null; destination?: string | null; phone?: string | null; phone2?: string | null; locationLink?: string | null } | null = null;
  if (data.buyerAddressId) {
    selectedAddr = await prisma.partyAddress.findUnique({ where: { id: data.buyerAddressId } });
  }
  if (!selectedAddr) {
    const addrs = await prisma.partyAddress.findMany({ where: { partyId: buyer.id }, orderBy: { createdAt: 'asc' } });
    selectedAddr = (data.buyerAddress ? addrs.find((a) => a.address === data.buyerAddress || a.label === data.buyerAddress) : null)
      || addrs.find((a) => a.isDefault) || addrs[0] || null;
  }

  const effectiveDestination = selectedAddr?.destination || buyer.destination || null;
  const priceType = resolvePriceType(data.priceType, data.product);
  const { destination, freightCharge } = await deriveDestinationFreight(buyer, data.tonnageKg, priceType, effectiveDestination);
  const gstFraction = await gstFractionForProduct(data.product);
  const stamps = await currentCostStamps(destination ?? effectiveDestination, priceType);

  const buyerAddressId = selectedAddr?.id || data.buyerAddressId || null;
  const buyerAddress = selectedAddr?.address || data.buyerAddress || buyer.address || null;
  const buyerCity = selectedAddr?.city || data.buyerCity || buyer.city || null;
  const buyerState = selectedAddr?.state || data.buyerState || buyer.state || null;
  const buyerPincode = selectedAddr?.pincode || data.buyerPincode || buyer.pincode || null;
  const buyerGstin = selectedAddr?.gstin || data.buyerGstin || buyer.gstin || null;
  const buyerPhone = selectedAddr?.phone || data.buyerPhone || buyer.phone || null;
  const buyerPhone2 = selectedAddr?.phone2 || data.buyerPhone2 || buyer.phone2 || null;
  const buyerLocationLink = selectedAddr?.locationLink || data.buyerLocationLink || buyer.locationLink || null;

  // Counter and row in ONE transaction: a reserved serial that then fails to
  // write would burn a number out of the buyer's sequence for good.
  const order = await prisma.$transaction(async (tx) => {
    const numbering = await allocateSaleOrderNumber(tx, buyer, data.saleDate);
    return tx.saleOrder.create({
    data: {
      ...numbering,
      saleDate: data.saleDate,
      product: data.product,
      buyerId: data.buyerId,
      brokerId: data.brokerId ?? null,
      tonnageKg: data.tonnageKg,
      ratePerKg: data.ratePerKg,
      dueDays: data.dueDays ?? null,
      reminderDate: data.reminderDate ?? null,
      poNumber: data.poNumber ?? null,
      poDate: data.poDate ?? null,
      buyerAddressId,
      buyerAddress,
      buyerCity,
      buyerState,
      buyerPincode,
      buyerGstin,
      buyerPhone,
      buyerPhone2,
      buyerLocationLink,
      gstAmount: data.gstExempt ? 0 : calcGst(data.tonnageKg, Number(data.ratePerKg), gstFraction),
      gstExempt: data.gstExempt || false,
      brokerageRatePerKg: data.brokerageRatePerKg,
      destination,
      freightCharge,
      priceType,
      marginOverride: data.marginOverride || false,
      ...stamps,
    },
    include: { buyer: { include: { addresses: { orderBy: { createdAt: 'asc' } } } }, broker: true },
    });
  });

  // No WhatsApp here on purpose: the order confirmation is sent manually from
  // the Sale Orders row's WhatsApp button (POST /whatsapp/sale-orders/:id/confirmation),
  // so the office can check the order before the buyer sees it.

  res.status(201).json(order);
}

export async function bulkCreateSaleOrders(req: Request, res: Response) {
  const { orders } = req.body as {
    orders: Array<{
      saleDate: string;
      buyerId: string;
      product?: string;
      tonnageKg: number;
      ratePerKg: number;
      dueDays?: number;
      gstExempt?: boolean;
      marginOverride?: boolean;
      poNumber?: string;
      poDate?: string;
      buyerAddressId?: string;
    }>;
  };
  if (!Array.isArray(orders) || orders.length === 0) throw new HttpError(400, 'orders array is required');

  const results: Array<{ index: number; success: boolean; id?: string; error?: string }> = [];

  for (let i = 0; i < orders.length; i++) {
    try {
      const row = orders[i];
      const data = createSaleOrderSchema.parse({
        saleDate: row.saleDate,
        product: row.product ?? 'PAPPU',
        buyerId: row.buyerId,
        tonnageKg: row.tonnageKg,
        ratePerKg: row.ratePerKg,
        dueDays: row.dueDays,
        gstExempt: row.gstExempt ?? false,
        marginOverride: row.marginOverride ?? false,
        poNumber: row.poNumber,
        poDate: row.poDate,
        buyerAddressId: row.buyerAddressId,
        brokerageRatePerKg: 0,
      });

      const buyer = await prisma.party.findUnique({ where: { id: data.buyerId } });
      if (!buyer) throw new Error('Buyer not found');

      await assertPappuMargin(data.product, Number(data.ratePerKg), data.marginOverride);

      let selectedAddr: { label: string; address: string; city: string | null; state: string | null; pincode: string | null; gstin: string | null; destination?: string | null } | null = null;
      if (data.buyerAddressId) {
        selectedAddr = await prisma.partyAddress.findUnique({ where: { id: data.buyerAddressId } });
      }

      const effectiveDestination = selectedAddr?.destination || buyer.destination || null;
      const priceType = resolvePriceType(data.priceType, data.product);
      const { destination, freightCharge } = await deriveDestinationFreight(buyer, data.tonnageKg, priceType, effectiveDestination);
      const gstFraction = await gstFractionForProduct(data.product);
      const stamps = await currentCostStamps(destination ?? effectiveDestination, priceType);

      const order = await prisma.$transaction(async (tx) => {
        const numbering = await allocateSaleOrderNumber(tx, buyer, data.saleDate);
        return tx.saleOrder.create({
        data: {
          ...numbering,
          saleDate: data.saleDate,
          product: data.product,
          buyerId: data.buyerId,
          tonnageKg: data.tonnageKg,
          ratePerKg: data.ratePerKg,
          dueDays: data.dueDays ?? null,
          poNumber: data.poNumber ?? null,
          poDate: data.poDate ?? null,
          buyerAddressId: data.buyerAddressId ?? null,
          buyerAddress: data.buyerAddress || selectedAddr?.address || buyer.address || null,
          buyerCity: data.buyerCity || selectedAddr?.city || buyer.city || null,
          buyerState: data.buyerState || selectedAddr?.state || buyer.state || null,
          buyerPincode: data.buyerPincode || selectedAddr?.pincode || buyer.pincode || null,
          buyerGstin: data.buyerGstin || selectedAddr?.gstin || buyer.gstin || null,
          gstAmount: data.gstExempt ? 0 : calcGst(data.tonnageKg, Number(data.ratePerKg), gstFraction),
          gstExempt: data.gstExempt || false,
          brokerageRatePerKg: 0,
          destination,
          freightCharge,
          priceType,
          marginOverride: data.marginOverride || false,
          ...stamps,
        },
        });
      });

      results.push({ index: i, success: true, id: order.id });
    } catch (err: unknown) {
      results.push({ index: i, success: false, error: err instanceof Error ? err.message : 'Unknown error' });
    }
  }

  res.json({ results });
}

export async function updateSaleOrder(req: Request, res: Response) {
  const data = createSaleOrderSchema.parse(req.body);
  const order = await prisma.saleOrder.findUnique({ 
    where: { id: req.params.id },
    include: { dispatches: true }
  });
  if (!order) throw new HttpError(404, 'Sale order not found');

  const buyer = await prisma.party.findUnique({ where: { id: data.buyerId } });
  if (!buyer) throw new HttpError(400, 'Buyer not found');

  await assertPappuMargin(data.product, Number(data.ratePerKg), data.marginOverride);

  let selectedAddr: { id?: string | null; label?: string | null; address?: string | null; city?: string | null; state?: string | null; pincode?: string | null; gstin?: string | null; destination?: string | null; phone?: string | null; phone2?: string | null; locationLink?: string | null } | null = null;
  if (data.buyerAddressId) {
    selectedAddr = await prisma.partyAddress.findUnique({ where: { id: data.buyerAddressId } });
  }
  if (!selectedAddr) {
    const addrs = await prisma.partyAddress.findMany({ where: { partyId: buyer.id }, orderBy: { createdAt: 'asc' } });
    selectedAddr = (data.buyerAddress ? addrs.find((a) => a.address === data.buyerAddress || a.label === data.buyerAddress) : null)
      || (order.buyerAddress ? addrs.find((a) => a.address === order.buyerAddress || a.label === order.buyerAddress) : null)
      || addrs.find((a) => a.isDefault) || addrs[0] || null;
  }

  const effectiveDestination = selectedAddr?.destination || buyer.destination || null;
  const dispatchedKg = order.dispatches.reduce((s, d) => s + d.weightKg, 0);
  const priceType = dispatchedKg > 0 ? order.priceType : resolvePriceType(data.priceType, data.product);
  const { destination, freightCharge } = await deriveDestinationFreight(buyer, data.tonnageKg, priceType, effectiveDestination);
  const gstFraction = await gstFractionForProduct(data.product);

  const stamps = dispatchedKg > 0 ? {} : await currentCostStamps(destination ?? effectiveDestination, priceType);

  const tolerancePct = await closeTolerancePctFor(data.product);
  const isFulfilled = isSaleOrderFulfilled(data.tonnageKg, orderFilledKg(order), tolerancePct);
  const isClosed = order.closedAt != null || isFulfilled;
  const status = dispatchedKg === 0
    ? 'PENDING'
    : isClosed
      ? (order.dispatches.length > 0 && order.dispatches.every((d) => d.status === 'DELIVERED') ? 'DELIVERED' : 'DISPATCHED')
      : 'PARTIAL';

  const buyerAddressId = data.buyerAddressId !== undefined ? (selectedAddr?.id || data.buyerAddressId) : (selectedAddr?.id || order.buyerAddressId);
  const buyerAddress = data.buyerAddress !== undefined ? (selectedAddr?.address || data.buyerAddress) : (order.buyerAddress || selectedAddr?.address || buyer.address || null);
  const buyerCity = data.buyerCity !== undefined ? (selectedAddr?.city || data.buyerCity) : (order.buyerCity || selectedAddr?.city || buyer.city || null);
  const buyerState = data.buyerState !== undefined ? (selectedAddr?.state || data.buyerState) : (order.buyerState || selectedAddr?.state || buyer.state || null);
  const buyerPincode = data.buyerPincode !== undefined ? (selectedAddr?.pincode || data.buyerPincode) : (order.buyerPincode || selectedAddr?.pincode || buyer.pincode || null);
  const buyerGstin = data.buyerGstin !== undefined ? (selectedAddr?.gstin || data.buyerGstin) : (order.buyerGstin || selectedAddr?.gstin || buyer.gstin || null);
  const buyerPhone = selectedAddr?.phone || (data.buyerPhone !== undefined ? data.buyerPhone : order.buyerPhone) || buyer.phone || null;
  const buyerPhone2 = selectedAddr?.phone2 || (data.buyerPhone2 !== undefined ? data.buyerPhone2 : order.buyerPhone2) || buyer.phone2 || null;
  const buyerLocationLink = selectedAddr?.locationLink || (data.buyerLocationLink !== undefined ? data.buyerLocationLink : order.buyerLocationLink) || buyer.locationLink || null;

  const updated = await prisma.saleOrder.update({
    where: { id: req.params.id },
    data: {
      saleDate: data.saleDate,
      product: data.product,
      buyerId: data.buyerId,
      brokerId: data.brokerId ?? null,
      tonnageKg: data.tonnageKg,
      ratePerKg: data.ratePerKg,
      dueDays: data.dueDays ?? null,
      reminderDate: data.reminderDate ?? null,
      poNumber: data.poNumber !== undefined ? data.poNumber : order.poNumber,
      poDate: data.poDate !== undefined ? data.poDate : order.poDate,
      buyerAddressId,
      buyerAddress,
      buyerCity,
      buyerState,
      buyerPincode,
      buyerGstin,
      buyerPhone,
      buyerPhone2,
      buyerLocationLink,
      gstAmount: data.gstExempt ? 0 : calcGst(data.tonnageKg, Number(data.ratePerKg), gstFraction),
      gstExempt: data.gstExempt || false,
      brokerageRatePerKg: data.brokerageRatePerKg,
      destination,
      freightCharge,
      priceType,
      marginOverride: data.marginOverride || false,
      status,
      ...stamps,
    },
    include: { buyer: { include: { addresses: { orderBy: { createdAt: 'asc' } } } }, broker: true },
  });

  res.json(updated);
}

export async function deleteSaleOrder(req: Request, res: Response) {
  const order = await prisma.saleOrder.findUnique({ where: { id: req.params.id } });
  if (!order) throw new HttpError(404, 'Sale order not found');
  if (order.status !== 'PENDING') {
    throw new HttpError(400, 'Cannot delete a sale order that has dispatches. Please undo all dispatches first.');
  }
  await prisma.$transaction(async (tx) => {
    await tx.saleOrder.delete({ where: { id: req.params.id } });
    // Give the number back if this order held the tail of its series, so the
    // buyer's sequence stays gapless from the top.
    if (order.orderSeriesKey && order.orderFy) {
      await releaseSaleSerial(tx, order.orderSeriesKey, order.orderFy);
    }
  });
  res.json({ message: 'Sale order deleted' });
}

/**
 * Read a sale's invoice or kata slip and return the fields it can extract, so the
 * dispatch dialog can pre-fill. Does not persist - the file is held in memory.
 */
export async function extractSaleDoc(req: Request, res: Response) {
  if (!req.file) throw new HttpError(400, 'Document file is required');
  const kind = (req.body?.kind as string) ?? 'invoice';
  // The kata slip reuses the weighbridge-net prompt ('partyKata').
  const geminiKind: DocumentKind = kind === 'kata' ? 'partyKata' : 'invoice';

  const data = await extractInvoiceData(req.file.buffer, req.file.mimetype, geminiKind);

  res.json({
    invoiceNumber: data.invoiceNumber ?? null,
    vehicleNumber: data.lorryNumber ?? null,
    // Invoice billed weight or kata net weight, whichever the doc yielded.
    tonnageKg: data.partyKataKg ?? data.billingWeightKg ?? null,
  });
}

/**
 * Dispatch a (partial) quantity of a sale order: store the uploaded kata slip,
 * record the confirmed vehicle no / kata tonnage as one SaleDispatch, then bill
 * (revenue + GST + freight) and - for Pappu - deplete the pool with COGS. The tax
 * invoice is raised per dispatch separately afterwards. The order's ordered weight
 * is never overwritten; its status moves PENDING/PARTIAL -> PARTIAL/DISPATCHED as
 * the remaining balance shrinks to zero.
 */
export async function dispatchSaleOrder(req: Request, res: Response) {
  const data = dispatchSaleOrderSchema.parse(req.body);
  const files = req.files as Record<string, Express.Multer.File[]> | undefined;
  const kataFile = files?.kata?.[0];

  const order = await prisma.saleOrder.findUnique({
    where: { id: req.params.id },
    include: { buyer: true, dispatches: true },
  });
  if (!order) throw new HttpError(404, 'Sale order not found');
  if (order.closedAt) throw new HttpError(400, 'This sale order was closed - reopen it before dispatching another lorry.');
  if (order.status === 'DISPATCHED') throw new HttpError(400, 'Sale order is already fully dispatched');

  const alreadyDispatchedKg = order.dispatches.reduce((s, d) => s + d.weightKg, 0);
  const weightKg = data.tonnageKg;

  // ── XS Pappu gate ──────────────────────────────────────────────────────────
  // Available pappu is DERIVED (remaining black seed × 60%), never counted. When
  // the mill out-turns better than 60% the surplus is real but invisible here,
  // so an order can be physically dispatchable while the engine shows nothing
  // backing it. Rather than blocking on a number we know is an assumption, we
  // surface it and let the user assert excess-out explicitly.
  //
  // Without that assertion the tonnage stays in the allocation backlog and will
  // consume the next black seed to arrive at RVP - seed it does not need, since
  // the surplus was already paid for over the assumed 60%.
  // Only the tonnage BEYOND what seed actually backs needs declaring - a 25 t
  // lorry against a 30 t order that is 4 t short must still go out unchallenged.
  // A part-backed lorry declares only its surplus portion (30 t out against
  // 20 t of seed = 10 t XS), so the backed 20 t keeps drawing seed normally.
  let excessOutKg = 0;
  if (order.product === 'PAPPU') {
    const m = (await computePappuOrderMargins()).find((x) => x.orderId === order.id);
    const unbackedKg = m?.unbackedPappuKg ?? 0;
    if (unbackedKg > 0) {
      const backedKg = Math.max(0, (m?.committedPappuKg ?? order.tonnageKg) - unbackedKg);
      const headroomKg = Math.max(0, backedKg - seedBackedDispatchedKg(order.dispatches));
      const shortfallKg = Math.max(0, weightKg - headroomKg);
      if (shortfallKg > 0 && data.excessOutKg < shortfallKg) {
        throw new HttpError(
          400,
          `Only ${(headroomKg / 1000).toFixed(2)} t of this order has black seed behind it - ` +
            `this lorry is ${(weightKg / 1000).toFixed(2)} t. If the balance is going out of yield ` +
            `surplus, declare at least ${(shortfallKg / 1000).toFixed(2)} t as XS Pappu (excess out).`,
        );
      }
    }
    excessOutKg = Math.min(data.excessOutKg, weightKg); // never more excess than the lorry weighs
  }
  let internalWeightKg: number | null = null;
  let matchedInternalRecordId: string | null = null;
  if (order.product === 'PAPPU') {
    if (data.internalWeightKg) {
      internalWeightKg = data.internalWeightKg;
    }
    // Attempt to match an unused InternalWeightRecord recorded at the weighbridge (Kata)
    if (data.vehicleNumber) {
      const cleanVeh = data.vehicleNumber.toUpperCase().replace(/[^A-Z0-9]/g, '');
      const unusedRecords = await prisma.internalWeightRecord.findMany({
        where: { used: false },
        orderBy: { createdAt: 'desc' },
        take: 50,
      });
      const matchedRecord = unusedRecords.find(
        (r) => r.vehicleNumber.toUpperCase().replace(/[^A-Z0-9]/g, '') === cleanVeh,
      );
      if (matchedRecord) {
        matchedInternalRecordId = matchedRecord.id;
        if (!internalWeightKg) {
          internalWeightKg = matchedRecord.weightKg;
        }
      }
    }
    // Fall back to tiered moisture calculation only if no internal weight was recorded or provided
    if (!internalWeightKg) {
      if (weightKg >= 35000) internalWeightKg = weightKg - 250;
      else if (weightKg >= 30000) internalWeightKg = weightKg - 200;
      else if (weightKg >= 25000) internalWeightKg = weightKg - 150;
      else if (weightKg >= 15000) internalWeightKg = weightKg - 50;
      else internalWeightKg = weightKg;
    }
  }
  const baseAmount = weightKg * Number(order.ratePerKg);
  const gstAmount = order.gstExempt ? 0 : calcGst(weightKg, Number(order.ratePerKg), await gstFractionForProduct(order.product));
  const { freightCharge: computedFreightCharge } = await deriveDestinationFreight(order.buyer, weightKg, order.priceType);
  // If the transporter's WhatsApp booking for this lorry quoted a flat freight,
  // that told amount is what gets recorded - not the per-tonne formula re-applied
  // to the exact kata weight (a 25 t lorry landing at 25.04 t must not turn a
  // quoted ₹30,000 into ₹30,048). Falls back to the formula when there's no
  // matching booking or it carried no figure. BASE orders never carry freight.
  let freightCharge = computedFreightCharge;
  // Kept for the agreed-rate lookup further down, which wants the tonnage this
  // lorry was booked at rather than the kata it came back with.
  let matchedBookingForFreight: { tonnageKg: number | null } | null = null;
  if (order.priceType !== 'BASE') {
    const matchedBooking = await findWaitingConfirmation(data.vehicleNumber);
    matchedBookingForFreight = matchedBooking;
    const bookedFreight = matchedBooking?.freightAmount != null ? Number(matchedBooking.freightAmount) : null;
    if (bookedFreight != null && bookedFreight > 0) freightCharge = bookedFreight;
  }

  // Lorry freight split (paid by us): destination unloading hamali + kata are
  // auto-computed from the standard rates, a fixed retention is held back until
  // delivery (released to transport agency at REACHED), and the remainder is the
  // lorry owner's. Only when there is freight to split.
  const company = await getCompanyProfileRow();
  let transportRecord = null;
  if (data.transportId) {
    transportRecord = await prisma.transport.findUnique({ where: { id: data.transportId } });
  } else if (data.transportProvider) {
    transportRecord = await prisma.transport.findFirst({
      where: {
        OR: [
          { code: data.transportProvider },
          { name: data.transportProvider },
        ],
      },
    });
  }

  const transportProvider = transportRecord?.code || transportRecord?.name || data.transportProvider || 'SURYA';
  const isCompanyVehicle = transportProvider === 'KNM' || (transportRecord?.name?.toUpperCase().includes('KNM') ?? false);
  const retentionConfig = Number(company.freightRetentionPerTrip ?? 3000);

  // An agreed flat trip rate outranks both the per-tonne formula and whatever
  // figure the transporter typed into WhatsApp. Where we have settled a price
  // per lorry per destination with an agency - Punganur to Ausa, ₹63,000 - that
  // IS the freight: his fleet is all 35-tonners, the rate was agreed per lorry,
  // and re-deriving it from the kata weight would short-pay him by a few
  // hundred rupees on every load that came in light. See lib/transportFreight.
  const freightDestination = order.destination || order.buyer.destination || order.buyer.city || null;
  if (order.priceType !== 'BASE' && transportRecord) {
    // Paid on the tonnage the lorry was BOOKED at where the register has one,
    // and only on the kata otherwise. The rate card's tiers are a per-lorry
    // agreement - a 25 t lorry is a 25 t lorry even if the kata reads 24.86 -
    // so tiering off the weighbridge figure would drop a booking across a tier
    // boundary on nothing more than a few hundred kilos.
    const ratedKg = matchedBookingForFreight?.tonnageKg ?? weightKg;
    const agreed = await flatTripFreight(transportRecord.id, freightDestination, ratedKg);
    if (agreed != null) freightCharge = agreed;
  }

  // The agency's per-trip association fee, where it carries one. ₹300 a lorry
  // for Madhupuri, which was being typed onto every dispatch by hand and is
  // therefore the kind of charge that goes missing on a busy afternoon. It is
  // not offered as a choice: the line goes on here and is re-asserted on every
  // edit, so a saved freight-cost form cannot drop it.
  const associationFee = await associationFeePerTrip(transportRecord?.id ?? data.transportId ?? null, weightKg);
  const freightDeductionsIn = withAssociationFee(
    readCostItems(data.freightDeductions ?? []),
    associationFee,
  );

  const hasFreight = freightCharge > 0;
  const freightKata = calcKataFee(weightKg, isCompanyVehicle);
  let freightRetention = 0;
  if (hasFreight && !isCompanyVehicle) {
    if (data.customRetention != null) {
      freightRetention = Number(data.customRetention);
    } else if (transportRecord) {
      freightRetention = Number(transportRecord.defaultRetention ?? 0);
    } else if (transportProvider === 'SURYA') {
      freightRetention = retentionConfig;
    }
  }

  // Loading hamali split (all rates editable in Settings → Hamali Rates):
  //   - Pappu: ₹220/t - lorry funds ₹80/t (off its freight), we bear the rest,
  //     crew paid ₹210/t, ₹10/t company P/L.
  //   - Husk / Waste: 100% company-borne byproduct loading (buyer usually lifts
  //     ex-works), applied at every dispatch regardless of whether we carry freight.
  //   - TPS: ₹160/t off the lorry's freight (no company share or margin).
  //   - Shell: flat default rate off the lorry's freight.
  let freightUnloadingHamali = 0; // hamali amount deducted off the lorry's freight
  let hamaliCrewPayable = 0; // total hamali paid to the crew
  let hamaliCompanyExpense = 0; // our company-borne loading-hamali cost
  let hamaliMargin = 0; // company hamali profit → P/L
  // Waste and the three pre-cleaner byproducts (Pre Cleaner Dust, Nalla Pokkulu,
  // Nalla Chintapandu) all share the Tamarind Waste loading rate.
  const isPoolByproduct =
    order.product === 'WASTE' ||
    order.product === 'PRECLEANER_DUST' ||
    order.product === 'NALLA_POKKULU' ||
    order.product === 'NALLA_CHINTAPANDU';
  if (order.product === 'HUSK' || isPoolByproduct) {
    const rateKey = order.product === 'HUSK' ? 'HUSK_LOADING' : 'WASTE_LOADING';
    const pl = await getHamaliRateFull(rateKey);
    const lh = customLoadingHamali(weightKg, pl.total, pl.lorry, pl.margin, isCompanyVehicle);
    
    if (hasFreight) {
      freightUnloadingHamali = lh.lorry;
      hamaliCrewPayable = lh.crew;
      hamaliCompanyExpense = lh.company;
      hamaliMargin = lh.margin;
    } else {
      hamaliCompanyExpense = lh.company;
      hamaliCrewPayable = lh.company;
    }
  } else if (order.product === 'PAPPU') {
    const pl = await getHamaliRateFull('PAPPU_LOADING');
    const lh = pappuLoadingHamali(weightKg, isCompanyVehicle, pl.total, pl.lorry, pl.margin);
    
    freightUnloadingHamali = lh.lorry;
    hamaliCrewPayable = lh.crew;
    hamaliCompanyExpense = lh.company;
    hamaliMargin = lh.margin;

    // Any user-added custom costs (e.g. Roasting) are charged on top of the standard Pappu loading
    for (const c of await getCustomHamaliRates()) {
      const ch = customLoadingHamali(weightKg, c.total, c.lorry, c.margin, isCompanyVehicle);
      freightUnloadingHamali += ch.lorry;
      hamaliCrewPayable += ch.crew;
      hamaliCompanyExpense += ch.company;
      hamaliMargin += ch.margin;
    }
  } else if (order.product === 'TPS' || order.product === 'SHELL') {
    // Both TPS & Shell defaults are identical: ₹160/t deducted off the lorry's freight
    // and paid fully to the crew (no company share or margin), so both use TPS_LOADING.
    const pl = await getHamaliRateFull('TPS_LOADING');
    const lh = customLoadingHamali(weightKg, pl.total, pl.lorry, pl.margin, isCompanyVehicle);
    
    if (hasFreight) {
      freightUnloadingHamali = lh.lorry;
      hamaliCrewPayable = lh.crew;
      hamaliCompanyExpense = lh.company;
      hamaliMargin = lh.margin;
    } else {
      // Typically these aren't sold without freight, but just in case:
      hamaliCompanyExpense = lh.company;
      hamaliCrewPayable = lh.company;
    }
  } else if (hasFreight) {
      freightUnloadingHamali = calcHamali(weightKg);
      hamaliCrewPayable = freightUnloadingHamali;
  }

  // ── Order completion ───────────────────────────────────────────────────────
  // The order finishes when this lorry takes the balance to zero OR lands within
  // the configured tolerance of the booked tonnage - 24.87 t against a 25 t husk
  // order IS the whole order, and holding 130 kg open forever helps nobody. A
  // wider gap needs the user to say so, by ticking "final lorry for this order".
  const totalDispatchedKg = alreadyDispatchedKg + weightKg + (order.qtyAdjustKg ?? 0);
  const tolerancePct = await closeTolerancePctFor(order.product);
  const withinTolerance = isSaleOrderFulfilled(order.tonnageKg, totalDispatchedKg, tolerancePct);
  const fullyDispatched = withinTolerance || data.finalDispatch;
  // Finished with tonnage still unshipped on paper. Stamped so nothing re-opens
  // the order later and the gap stays auditable (tonnageKg is never rewritten).
  const shortKg = Math.max(0, order.tonnageKg - totalDispatchedKg);
  const closedShort = fullyDispatched && shortKg > 0;
  const closeReason = withinTolerance
    ? `Final lorry landed ${shortKg} kg under the booked tonnage - within the ${tolerancePct}% tolerance`
    : `Closed on the final lorry - ${shortKg} kg left unshipped`;

  // Upload before the transaction starts - network I/O shouldn't hold a DB
  // transaction open.
  const kataFileUrl = kataFile ? await uploadFileToStorage(kataFile) : null;

  const dispatch = await prisma.$transaction(async (tx) => {
    let cogsAmount = 0;
    const cogsInventoryAccount: string | undefined = undefined;
    const cogsCostCenter: string | undefined = undefined;
    if (order.product === 'PAPPU') {
      // XS tonnage relieves NO inventory: its seed was already fully expensed
      // over the assumed 60% out-turn, so relieving it again would book COGS for
      // seed that is not in the silo and put the GL at odds with the zero seed
      // cost the Pappu P&L reports for the same tonnage.
      cogsAmount = await InventoryService.consumeBlackSeedForSale(tx, weightKg - excessOutKg);
    }
    // Shell, Waste and the pre-cleaner byproducts carry no COGS silo relief - they
    // are revenue-only sales that draw down the shared 10% pool (tracked as a
    // derived figure, not a valued inventory).

    const created = await tx.saleDispatch.create({
      data: {
        saleOrderId: order.id,
        weightKg,
        internalWeightKg,
        ...(data.dispatchDate ? { dispatchDate: data.dispatchDate } : {}),
        gstAmount,
        freightCharge,
        status: 'DISPATCHED',
        vehicleNumber: data.vehicleNumber ?? null,
        driverName: data.driverName ?? null,
        driverPhone: data.driverPhone ?? null,
        kataFileUrl,
        transportId: transportRecord?.id ?? data.transportId ?? null,
        transportProvider,
        customRetention: freightRetention > 0 ? freightRetention : null,
        customHamali: data.customHamali != null ? Number(data.customHamali) : null,
        customKata: data.customKata != null ? Number(data.customKata) : null,
        freightAdditions: data.freightAdditions ? (data.freightAdditions as unknown as Prisma.InputJsonValue) : undefined,
        freightDeductions: freightDeductionsIn.length
          ? (freightDeductionsIn as unknown as Prisma.InputJsonValue)
          : undefined,
        excessOutKg,
        excessOutNote: excessOutKg > 0 ? (data.excessOutNote ?? null) : null,
        // Pappu can now be sold out of storage too (Stock → Pappu Stock); TPS cannot.
        fromTransfer: order.product !== 'TPS' ? data.fromTransfer : false,
        transferWeightKg:
          order.product !== 'TPS' && data.fromTransfer
            ? Math.min(weightKg, data.transferWeightKg != null ? Number(data.transferWeightKg) : weightKg)
            : null,
        transferLocation:
          order.product !== 'TPS' && data.fromTransfer
            ? (data.transferLocation ?? null)
            : null,
      },
    });

    // Ledger is keyed per dispatch so each lorry posts its own sale.
    await LedgerService.postSale(tx, created.id, {
      buyerName: order.buyer.name,
      product: order.product,
      baseAmount,
      gstAmount,
      cogsAmount,
      cogsInventoryAccount,
      cogsCostCenter,
      freightAmount: freightCharge,
      freightUnloadingHamali,
      freightKata,
      freightRetention,
      hamaliCrewPayable,
      hamaliCompanyExpense,
      hamaliMargin,
      weightKg,
      isCompanyVehicle,
    });

    await tx.saleOrder.update({
      where: { id: order.id },
      data: {
        status: fullyDispatched ? 'DISPATCHED' : 'PARTIAL',
        ...(closedShort ? { closedAt: new Date(), closeReason } : {}),
      },
    });

    if (matchedInternalRecordId) {
      await tx.internalWeightRecord.update({
        where: { id: matchedInternalRecordId },
        data: {
          used: true,
          usedAt: new Date(),
          saleDispatchId: created.id,
        },
      });
    }

    return created;
  });

  if (order.product === 'PAPPU' && fullyDispatched) await freezeOrderCost(order.id);

  // Retire the loading slot this lorry was booked on. Fire-and-forget: the
  // dispatch is the record that matters, and a calendar card left open is a
  // tidying job rather than a lost transaction. It is what takes the lorry off
  // the arrivals board now that it has actually loaded.
  void markSlotLoaded({
    saleOrderId: order.id,
    vehicleNumber: data.vehicleNumber,
    saleDispatchId: dispatch.id,
  }).catch((err) =>
    logger.warn(`[dispatch] could not close the loading slot for ${dispatch.id}: ${err?.message ?? err}`),
  );

  // Stamp where this lorry is going and how far, outside the transaction that
  // just committed: measuring a lane can mean a call to a routing provider, and
  // that must not be held open across a database transaction on the sale tables.
  // Losing it is harmless - the dispatch board resolves the pin live when a row
  // carries no snapshot.
  void snapshotDispatchDestination(dispatch.id);

  // The transporter's WhatsApp booking for this lorry has now been used - flip
  // it to USED and point it at this dispatch (its freightAmount, if any, was
  // already pulled into freightCharge above).
  await markConfirmationUsed(dispatch.vehicleNumber, dispatch.id);

  // Note: Driver location WhatsApp notification is deliberately deferred to invoice
  // raising (raiseSaleInvoice). Operators occasionally make kata or vehicle errors
  // at dispatch and undo/re-dispatch, so sending here risked double-sending location
  // messages to the driver.

  res.status(201).json(dispatch);
}

/**
 * Undo a dispatch made by mistake. Allowed while the shipment is DISPATCHED or
 * DELIVERED (delivery posts nothing new), but blocked once a payment, E-Invoice
 * (IRN), or E-Way Bill exists against it - those must be reversed first. The
 * reversal: restores the inventory consumed at dispatch (black-seed pool for
 * pappu, shell store for shell), deletes the sale's ledger posting, removes the
 * SaleDispatch, and recomputes the order status from the remaining shipments.
 */
export async function undoSaleDispatch(req: Request, res: Response) {
  const dispatch = await prisma.saleDispatch.findUnique({
    where: { id: req.params.id },
    include: { saleOrder: { include: { buyer: true } } },
  });
  if (!dispatch) throw new HttpError(404, 'Dispatch not found');

  // Delivery adds no inventory/GL postings of its own (those happened at dispatch),
  // so a delivered shipment can still be undone cleanly - unless a payment has been
  // recorded against it, in which case the receipt must be reversed first.
  const receiptCount = await prisma.receipt.count({ where: { saleDispatchId: dispatch.id } });
  if (receiptCount > 0) {
    throw new HttpError(400, 'A payment has been recorded against this shipment - reverse the receipt before undoing.');
  }

  if (dispatch.irn && dispatch.irnStatus !== 'CANCELLED') {
    throw new HttpError(400, 'Cancel the E-Invoice (IRN) before undoing this dispatch.');
  }
  if (dispatch.ewbNumber && dispatch.ewbStatus !== 'CANCELLED') {
    throw new HttpError(400, 'Cancel the E-Way Bill before undoing this dispatch.');
  }

  const order = dispatch.saleOrder;
  const tolerancePct = await closeTolerancePctFor(order.product);

  await prisma.$transaction(async (tx) => {
    // 1. Restore the inventory relieved at dispatch, valued at the exact cost the
    //    sale's COGS posting recorded (read off the black-seed inventory credit
    //    line). Only Pappu draws down a valued pool; Shell/Waste/byproducts are
    //    revenue-only (they only touched the derived 10% pool), so nothing to restore.
    if (order.product === 'PAPPU') {
      const saleEntry = await tx.journalEntry.findFirst({
        where: { reference: `SALE-${dispatch.id}` },
        include: { lines: { include: { account: true } } },
      });
      const invCreditAmount = saleEntry
        ? saleEntry.lines
            .filter((l) => l.account.code === '10010')
            .reduce((s, l) => s + Number(l.credit), 0)
        : 0;
      // Mirror the dispatch: XS tonnage relieved no inventory, so it restores none.
      await InventoryService.restoreBlackSeedForSale(
        tx,
        dispatch.weightKg - dispatch.excessOutKg,
        invCreditAmount,
      );
    }

    // 2. Delete the sale's ledger posting (journal lines cascade with the entry).
    await tx.journalEntry.deleteMany({ where: { reference: `SALE-${dispatch.id}` } });

    // 3. Reset any linked InternalWeightRecord so it can be reused
    await tx.internalWeightRecord.updateMany({
      where: { saleDispatchId: dispatch.id },
      data: {
        used: false,
        usedAt: null,
        saleDispatchId: null,
      },
    });

    // 4a. If a tax invoice had already been raised, burn its number before the
    //     row goes. A document number is spent the moment it is issued - GST does
    //     not allow it to be used again, and NIC refuses a second IRN on it with
    //     error 2278 - so it is parked as a permanent nil entry that the invoice
    //     allocator counts as consumed. Without this, deleting the shipment
    //     released the number and the next invoice walked straight back into it.
    if (dispatch.invoiceNumber && dispatch.invoiceSeq && dispatch.invoiceFy) {
      await tx.voidInvoiceNumber.upsert({
        where: {
          invoiceFy_invoiceSeq_invoiceSeries: {
            invoiceFy: dispatch.invoiceFy,
            invoiceSeq: dispatch.invoiceSeq,
            invoiceSeries: dispatch.invoiceSeries,
          },
        },
        create: {
          invoiceSeries: dispatch.invoiceSeries,
          invoiceFy: dispatch.invoiceFy,
          invoiceSeq: dispatch.invoiceSeq,
          invoiceNumber: dispatch.invoiceNumber,
          invoiceDate: dispatch.invoiceDate,
          buyerName: order.buyer?.name ?? null,
          reason: dispatch.irn ? 'Dispatch undone after IRN cancellation' : 'Dispatch undone after invoice was raised',
          voidedBy: req.user?.name ?? req.user?.userId ?? null,
        },
        update: {},
      });
    }

    // 4b. Remove the dispatch itself.
    await tx.saleDispatch.delete({ where: { id: dispatch.id } });

    // 4. Recompute the order's status from whatever shipments remain, on the
    //    same tolerance the dispatch used - a short-closed order that still has
    //    its final lorry stays closed, one that just lost it re-opens. Mirrors
    //    the rollup in deliverSaleDispatch: undoing a stray/duplicate dispatch
    //    must not downgrade an order whose real shipment was already delivered
    //    back to DISPATCHED.
    const remaining = await tx.saleDispatch.findMany({ where: { saleOrderId: order.id } });
    const dispatchedKg = remaining.reduce((s, d) => s + d.weightKg, 0);
    const fulfilled = isSaleOrderFulfilled(order.tonnageKg, dispatchedKg + (order.qtyAdjustKg ?? 0), tolerancePct);
    const status = dispatchedKg === 0
      ? 'PENDING'
      : !fulfilled
        ? 'PARTIAL'
        : remaining.every((d) => d.status === 'DELIVERED') ? 'DELIVERED' : 'DISPATCHED';
    // Undoing re-opens the order, so its frozen seed cost no longer describes
    // what shipped. Clear the freeze and let it go back to being computed live;
    // it re-freezes when the order is fully dispatched again. An explicit short
    // close is dropped too - the balance is genuinely back on the order.
    const reopened = !fulfilled;
    await tx.saleOrder.update({
      where: { id: order.id },
      data: {
        status,
        ...(reopened
          ? { seedCostSnapshot: Prisma.DbNull, costFrozenAt: null, closedAt: null, closeReason: null }
          : {}),
      },
    });
  });

  // The lorry was still booked - only the shipment was a mistake - so its
  // WhatsApp booking goes back on the waiting list for the next dispatch, and
  // its loading-calendar card comes off LOADED so it can be re-planned and
  // matched again.
  await releaseConfirmationForDispatch(dispatch.id);
  await releaseSlotForDispatch(dispatch.id);

  res.json({ message: 'Dispatch undone' });
}

/**
 * Short-close a sale order: mark it complete even though its shipped weight
 * never reached the booked tonnage.
 *
 * The tolerance on dispatch handles the everyday kata variance (a 25 t husk
 * order going out at 24.87 t closes itself). This is for the deliberate case -
 * the buyer took 22 t of a 25 t booking and is not sending another lorry - where
 * the gap is far too wide to auto-close but the order is nonetheless finished.
 *
 * The booked tonnage is NOT rewritten: the shortfall stays readable as
 * (tonnageKg - dispatchedKg) and is surfaced as `shortKg`. For Pappu the cost is
 * frozen exactly as a full dispatch would, so a closed order stops re-costing
 * itself against seed bought afterwards.
 */
export async function closeSaleOrder(req: Request, res: Response) {
  const { reason } = closeSaleOrderSchema.parse(req.body ?? {});

  const order = await prisma.saleOrder.findUnique({
    where: { id: req.params.id },
    include: { dispatches: true },
  });
  if (!order) throw new HttpError(404, 'Sale order not found');
  if (order.closedAt) throw new HttpError(400, 'This sale order is already closed');
  if (order.dispatches.length === 0) {
    throw new HttpError(400, 'Nothing has been dispatched against this order - delete it instead of closing it.');
  }

  const dispatchedKg = orderFilledKg(order);
  const shortKg = Math.max(0, order.tonnageKg - dispatchedKg);
  if (shortKg === 0) throw new HttpError(400, 'This sale order is already fully dispatched');

  const allDelivered = order.dispatches.length > 0 && order.dispatches.every((d) => d.status === 'DELIVERED');

  await prisma.saleOrder.update({
    where: { id: order.id },
    data: {
      status: allDelivered ? 'DELIVERED' : 'DISPATCHED',
      closedAt: new Date(),
      closeReason: reason?.trim() || `Closed short - ${shortKg} kg left unshipped`,
    },
  });

  if (order.product === 'PAPPU') await freezeOrderCost(order.id);

  res.json({ message: 'Sale order closed', shortKg });
}

/**
 * Undo a short close: put the unshipped balance back on the order and drop the
 * frozen cost, so it goes back to being computed live and can take another lorry.
 */
export async function reopenSaleOrder(req: Request, res: Response) {
  const order = await prisma.saleOrder.findUnique({
    where: { id: req.params.id },
    include: { dispatches: true },
  });
  if (!order) throw new HttpError(404, 'Sale order not found');
  if (!order.closedAt) throw new HttpError(400, 'This sale order is not closed');

  const dispatchedKg = order.dispatches.reduce((s, d) => s + d.weightKg, 0);

  await prisma.saleOrder.update({
    where: { id: order.id },
    data: {
      status: dispatchedKg === 0 ? 'PENDING' : 'PARTIAL',
      closedAt: null,
      closeReason: null,
      seedCostSnapshot: Prisma.DbNull,
      costFrozenAt: null,
    },
  });

  clearCache('pappu_order_margins');
  res.json({ message: 'Sale order reopened' });
}

/**
 * Raise the tax invoice for an already-dispatched shipment. Auto-assigns the next
 * invoice number (prefix/seq/FY, sequence resets each financial year) and stamps
 * the invoice date. The sale was already billed at dispatch, so no new ledger
 * entry is posted. Idempotent - re-raising keeps the existing number.
 */
export async function raiseSaleInvoice(req: Request, res: Response) {
  const dispatch = await prisma.saleDispatch.findUnique({
    where: { id: req.params.id },
    include: { saleOrder: { include: { buyer: true, broker: true } } },
  });
  if (!dispatch) throw new HttpError(404, 'Dispatch not found');
  if (dispatch.invoiceNumber) return res.json(dispatch);

  // Un-Registered Sales get their own "URS" numbering pool, kept separate from the
  // regular registered "RVP" tax-invoice sequence.
  const unregistered = req.body?.unregistered === true;
  const series = unregistered ? 'URS' : 'RVP';

  const company = await getCompanyProfileRow();
  const prefix = unregistered ? 'URS' : (company.invoicePrefix || 'RVP');
  const invoiceDate = new Date();
  const fy = indianFinancialYear(invoiceDate);

  const updated = await prisma.$transaction(async (tx) => {
    // Next sequence within this financial year, scoped to this series so RVP and
    // URS each run their own 01, 02, 03… independently. A number that was raised
    // and later withdrawn stays consumed (VoidInvoiceNumber), so the sequence only
    // ever moves forward - a cancelled number is never handed out a second time.
    const configuredFloor = series === 'URS' ? (company.nextUrsInvoiceSeq ?? 1) : (company.nextInvoiceSeq ?? 1);
    const seq = await nextInvoiceSeq(tx, series, fy, configuredFloor);
    // Displayed number uses the short financial-year form (e.g. "26-27"), while
    // invoiceFy keeps the full "2026-27" used for the sequence + unique key.
    const invoiceNumber = formatInvoiceNumber(prefix, seq, fy);

    return tx.saleDispatch.update({
      where: { id: dispatch.id },
      data: { invoiceSeq: seq, invoiceFy: fy, invoiceSeries: series, invoiceDate, invoiceNumber },
      include: { saleOrder: { include: { buyer: true, broker: true } } },
    });
  });

  // Send the location pin and delivery details to the driver on WhatsApp.
  // Sent once when the invoice is raised (and deduplicated so re-raising or
  // subsequent EWB generation never double-sends). Non-blocking to invoice creation.
  try {
    await sendDriverLocationIfNotSent(dispatch.id);
  } catch (err) {
    logger.warn(`[sale] driver location message failed on raise invoice for dispatch ${dispatch.id}: ${err}`);
  }

  res.json(updated);
}

/**
 * Peek at the invoice number this shipment WOULD get, without consuming it - used
 * by the Tally-style preview shown before the invoice is actually raised. Nothing
 * is written, so two people previewing at once both see the same next number; the
 * real number is only fixed when raiseSaleInvoice runs.
 */
export async function previewSaleInvoiceNumber(req: Request, res: Response) {
  const dispatch = await prisma.saleDispatch.findUnique({ where: { id: req.params.id } });
  if (!dispatch) throw new HttpError(404, 'Dispatch not found');

  // Already raised - the preview is simply the real thing.
  if (dispatch.invoiceNumber) {
    return res.json({
      invoiceNumber: dispatch.invoiceNumber,
      invoiceDate: dispatch.invoiceDate,
      series: dispatch.invoiceSeries ?? 'RVP',
      raised: true,
    });
  }

  const unregistered = req.query.unregistered === 'true' || req.query.unregistered === '1';
  const series = unregistered ? 'URS' : 'RVP';

  const company = await getCompanyProfileRow();
  const prefix = unregistered ? 'URS' : (company.invoicePrefix || 'RVP');
  const invoiceDate = new Date();
  const fy = indianFinancialYear(invoiceDate);

  const configuredFloor = series === 'URS' ? (company.nextUrsInvoiceSeq ?? 1) : (company.nextInvoiceSeq ?? 1);
  const seq = await nextInvoiceSeq(prisma, series, fy, configuredFloor);
  const invoiceNumber = formatInvoiceNumber(prefix, seq, fy);

  res.json({ invoiceNumber, invoiceDate, series, raised: false });
}

/**
 * Mark a dispatched shipment as delivered (DISPATCHED -> DELIVERED). Records the
 * deliveredDate (the payment-due-date anchor), captures the buyer's kata weight to
 * settle any shortage with a credit note, releases the freight retention held at
 * dispatch, and optionally stores the buyer's kata slip.
 */
export async function deliverSaleDispatch(req: Request, res: Response) {
  const data = deliverSaleDispatchSchema.parse(req.body);
  const files = req.files as Record<string, Express.Multer.File[]> | undefined;
  const kataFile = files?.kata?.[0];

  // Upload before calling confirmDelivery
  const buyerKataFileUrl = kataFile ? await uploadFileToStorage(kataFile) : null;

  const updated = await confirmDelivery({
    dispatchId: req.params.id,
    buyerKataKg: data.buyerKataKg,
    deliveredDate: data.deliveredDate,
    buyerKataFileUrl,
  });

  res.json(updated);
}

export async function markDispatchPaid(req: Request, res: Response) {
  const data = markPaidSchema.parse(req.body);
  const dispatch = await prisma.saleDispatch.findUnique({
    where: { id: req.params.id },
    include: { saleOrder: { include: { buyer: true } } },
  });
  if (!dispatch) throw new HttpError(404, 'Dispatch not found');

  const buyer = dispatch.saleOrder.buyer;

  const updated = await prisma.$transaction(async (tx) => {
    // 1. Create Receipt if amount > 0
    if (data.amount > 0) {
      await assertNotDuplicateReceipt(tx, {
        type: 'BUYER',
        date: data.date,
        amount: data.amount,
        partyId: buyer.id,
        saleDispatchId: dispatch.id,
        payer: null,
        reference: null,
      });
      const createdReceipt = await tx.receipt.create({
        data: {
          date: data.date,
          amount: data.amount,
          // Link the receipt to its shipment and record any buyer-side
          // deductions on it, so the dispatch reads as fully settled
          // (settledByDispatch sums amount + TDS + shortage) and flips to Paid.
          saleDispatchId: dispatch.id,
          tdsAmount: data.tdsAmount > 0 ? data.tdsAmount : null,
          shortageAmount: data.shortageAmount > 0 ? data.shortageAmount : null,
          type: 'BUYER',
          partyId: buyer.id,
          description: `Payment for Invoice ${dispatch.invoiceNumber ?? dispatch.id}`,
        },
      });

      await LedgerService.postReceipt(tx, createdReceipt.id, {
        date: data.date,
        amount: data.amount,
        type: 'BUYER',
        partyName: buyer.name,
        description: `Payment for Invoice ${dispatch.invoiceNumber ?? dispatch.id}`,
      });

      const journalEntry = await tx.journalEntry.findFirst({
        where: { reference: `RECEIPT-${createdReceipt.id}` },
      });
      
      if (journalEntry) {
        await tx.receipt.update({
          where: { id: createdReceipt.id },
          data: { journalEntryId: journalEntry.id },
        });
      }
    }

    // 2. Post TDS Deduction if any
    if (data.tdsAmount > 0) {
      await LedgerService.postSaleTdsDeduction(tx, dispatch.id, {
        date: data.date,
        buyerName: buyer.name,
        tdsAmount: data.tdsAmount,
      });
    }

    // 3. Post Shortage Deduction if any
    if (data.shortageAmount > 0) {
      await LedgerService.postSaleShortageDeduction(tx, dispatch.id, {
        date: data.date,
        buyerName: buyer.name,
        shortageAmount: data.shortageAmount,
      });
    }

    // 4. Update dispatch with tdsAmount and creditNoteAmount (shortage)
    return tx.saleDispatch.update({
      where: { id: dispatch.id },
      data: {
        tdsAmount: data.tdsAmount,
        creditNoteAmount: data.shortageAmount > 0 ? data.shortageAmount : dispatch.creditNoteAmount,
      },
      include: { saleOrder: { include: { buyer: true, broker: true } } },
    });
  });

  res.json(updated);
}

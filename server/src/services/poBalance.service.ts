import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { HttpError } from '../lib/httpError.js';
import { logger } from '../lib/logger.js';
import { formatPoNumber, reservePoSerials } from '../lib/poNumber.js';
import {
  ASK_BELOW_KG,
  FILLED_WITHIN_KG,
  ORDER_CLOSED,
  ORDER_FILLED,
  arrivalKg,
  estimateLorries,
  orderedTotalKg,
  planOrder,
  type PoSlot,
} from '../lib/poBalance.js';

/** POs the ERP makes up behind an arrival - nothing was ordered, so no balance. */
const SYNTHETIC = ['URP_DIRECT', 'KNM_BATCH'];

const memberSelect = {
  id: true,
  poGroupId: true,
  poDate: true,
  poSeriesKey: true,
  poSerial: true,
  poFy: true,
  partyId: true,
  pricePerKg: true,
  priceType: true,
  plannedLocation: true,
  hasGst: true,
  tonnageKg: true,
  lorryCount: true,
  status: true,
  createdBy: true,
  orderTotalKg: true,
  closedReason: true,
  unfixedContractId: true,
  unfixedContract: { select: { status: true } },
  stockIns: {
    select: {
      lorryNumber: true,
      rvpKataKg: true,
      partyKataKg: true,
      billingWeightKg: true,
      purchase: { select: { netWeightKg: true } },
    },
  },
  inboundBookings: { where: { status: 'WAITING' }, select: { lorryNumber: true } },
} satisfies Prisma.PurchaseOrderSelect;

type Member = Prisma.PurchaseOrderGetPayload<{ select: typeof memberSelect }>;
type Tx = Prisma.TransactionClient;

export interface OrderUpdate {
  orderedKg: number;
  arrivedKg: number;
  balanceKg: number;
  openSlots: number;
  closed: number;
  reopened: number;
  added: number;
  askClose: boolean;
  /** Any PO of the order - what the close-order call is made against. */
  purchaseOrderId: string;
}

const plate = (v: string | null) => (v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function toSlots(members: Member[]): PoSlot[] {
  // A booking filed on one PO whose lorry was then stocked in against another PO
  // of the same order is done with, however its own row still reads.
  const landed = new Set(members.flatMap((m) => m.stockIns.map((s) => plate(s.lorryNumber))));
  return members.map((m) => ({
    id: m.id,
    serial: m.poSerial ?? 0,
    cancelled: m.status === 'CANCELLED',
    closedReason: m.closedReason,
    tonnageKg: m.tonnageKg,
    arrivedKg: m.stockIns.length ? m.stockIns.reduce((sum, s) => sum + arrivalKg(s), 0) : null,
    booked: m.inboundBookings.some((b) => !landed.has(plate(b.lorryNumber))),
  }));
}

/** Only an ordinary order of several single-lorry POs has slots to balance. */
function isBalanced(members: Member[]): boolean {
  return (
    members.length > 1 &&
    members.every((m) => !SYNTHETIC.includes(m.createdBy) && (m.lorryCount ?? 1) === 1) &&
    new Set(members.map((m) => m.partyId)).size === 1
  );
}

const gstOf = (m: Member, tonnageKg: number) => (m.hasGst ? tonnageKg * Number(m.pricePerKg) * 0.05 : 0);

/** Load an order's POs under a lock, so two weighments at once can't both plan it. */
async function lockOrder(tx: Tx, groupId: string): Promise<Member[]> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'po-order:' + groupId}))`;
  return tx.purchaseOrder.findMany({
    where: { poGroupId: groupId },
    select: memberSelect,
    orderBy: [{ poSerial: 'asc' }, { createdAt: 'asc' }],
  });
}

async function rebalanceInTx(tx: Tx, groupId: string): Promise<OrderUpdate | null> {
  const members = await lockOrder(tx, groupId);
  if (!isBalanced(members)) return null;

  const stored = members.find((m) => m.orderTotalKg != null)?.orderTotalKg ?? null;
  const contract = members.find((m) => m.unfixedContract)?.unfixedContract;
  // Correcting a weight on an old, finished order must not raise new POs on it,
  // nor may a contract whose delivery is marked complete take more lorries.
  const canAdd = stored !== null && (!contract || contract.status === 'OPEN');
  const plan = planOrder(toSlots(members), stored, canAdd);
  if (!plan) return null;

  const byId = new Map(members.map((m) => [m.id, m]));
  if (members.some((m) => m.orderTotalKg !== plan.orderedKg)) {
    await tx.purchaseOrder.updateMany({ where: { poGroupId: groupId }, data: { orderTotalKg: plan.orderedKg } });
  }
  if (plan.close.length) {
    await tx.purchaseOrder.updateMany({
      where: { id: { in: plan.close } },
      data: { status: 'CANCELLED', closedReason: ORDER_FILLED },
    });
  }
  for (const r of plan.resize) {
    await tx.purchaseOrder.update({
      where: { id: r.id },
      data: { tonnageKg: r.tonnageKg, gstAmount: gstOf(byId.get(r.id)!, r.tonnageKg) },
    });
  }
  for (const r of plan.reopen) {
    await tx.purchaseOrder.update({
      where: { id: r.id },
      data: {
        status: 'PENDING',
        closedReason: null,
        tonnageKg: r.tonnageKg,
        gstAmount: gstOf(byId.get(r.id)!, r.tonnageKg),
      },
    });
  }

  // New POs copy the order's terms and continue the party's number series.
  const template = [...members].reverse().find((m) => m.status !== 'CANCELLED' && m.poSeriesKey && m.poFy);
  let added = 0;
  if (plan.add.length && template) {
    const { poSeriesKey, poFy } = template as { poSeriesKey: string; poFy: string };
    const start = await reservePoSerials(tx, poSeriesKey, poFy, plan.add.length);
    for (const [i, tonnageKg] of plan.add.entries()) {
      await tx.purchaseOrder.create({
        data: {
          poNumber: formatPoNumber(poSeriesKey, start + i, poFy),
          poSeriesKey,
          poSerial: start + i,
          poFy,
          poDate: template.poDate,
          partyId: template.partyId,
          pricePerKg: template.pricePerKg,
          priceType: template.priceType,
          plannedLocation: template.plannedLocation,
          hasGst: template.hasGst,
          tonnageKg,
          gstAmount: gstOf(template, tonnageKg),
          lorryCount: 1,
          poGroupId: groupId,
          orderTotalKg: plan.orderedKg,
          unfixedContractId: template.unfixedContractId,
          createdBy: template.createdBy,
        },
      });
      added++;
    }
  }

  return {
    orderedKg: plan.orderedKg,
    arrivedKg: plan.arrivedKg,
    balanceKg: plan.balanceKg,
    openSlots: plan.openSlots - plan.add.length + added,
    closed: plan.close.length,
    reopened: plan.reopen.length,
    added,
    askClose: plan.askClose,
    purchaseOrderId: members[0].id,
  };
}

// A 20-PO order is a couple of dozen small writes against a remote database.
const TX = { timeout: 30_000, maxWait: 10_000 };

/**
 * Refit an order's waiting POs to what is really left, after any of its lorries
 * was weighed, corrected or removed. Runs after the weight itself is committed
 * and never throws: the arrival must stand even if this fails, and the next
 * weighment puts the order right anyway.
 */
export async function rebalanceOrder(poGroupId: string | null | undefined): Promise<OrderUpdate | null> {
  if (!poGroupId) return null;
  try {
    return await prisma.$transaction((tx) => rebalanceInTx(tx as Tx, poGroupId), TX);
  } catch (err) {
    logger.error(`[po-balance] could not refit order ${poGroupId}`, err);
    return null;
  }
}

/**
 * The user changed how much is ordered by cancelling, deleting or resizing a
 * waiting PO. Orders with no stored total need nothing: theirs is summed live.
 */
export async function adjustOrderTotal(tx: Tx, poGroupId: string | null, deltaKg: number): Promise<void> {
  if (!poGroupId || deltaKg === 0) return;
  await tx.purchaseOrder.updateMany({
    where: { poGroupId, orderTotalKg: { not: null } },
    data: { orderTotalKg: { increment: deltaKg } },
  });
}

/** "Nothing more is coming": close every PO of the order still waiting. */
export async function closeOrder(poId: string): Promise<{ closed: number; balanceKg: number }> {
  const po = await prisma.purchaseOrder.findUnique({ where: { id: poId }, select: { poGroupId: true } });
  if (!po) throw new HttpError(404, 'Purchase order not found');
  if (!po.poGroupId) throw new HttpError(400, 'This is a single purchase order. Use Void instead.');
  const groupId = po.poGroupId;

  return prisma.$transaction(async (tx) => {
    const members = await lockOrder(tx as Tx, groupId);
    const waiting = members.filter((m) => m.status === 'PENDING' && m.stockIns.length === 0);
    if (waiting.length === 0) throw new HttpError(400, 'No lorries are pending on this order.');
    if (waiting.length === members.filter((m) => m.status !== 'CANCELLED').length) {
      throw new HttpError(400, 'No lorry of this order has arrived yet. Void the purchase orders instead.');
    }
    const slots = toSlots(members);
    const orderedKg = orderedTotalKg(slots, members.find((m) => m.orderTotalKg != null)?.orderTotalKg ?? null);
    const arrivedKg = slots.reduce((sum, s) => sum + (s.cancelled ? 0 : s.arrivedKg ?? 0), 0);
    const balanceKg = Math.max(0, orderedKg - arrivedKg);

    await tx.purchaseOrder.updateMany({ where: { poGroupId: groupId }, data: { orderTotalKg: orderedKg } });
    await tx.purchaseOrder.updateMany({
      where: { id: { in: waiting.map((m) => m.id) } },
      data: {
        status: 'CANCELLED',
        closedReason: balanceKg <= FILLED_WITHIN_KG ? ORDER_FILLED : ORDER_CLOSED,
      },
    });
    return { closed: waiting.length, balanceKg };
  }, TX);
}

/** Bring a cancelled PO back to PENDING, whichever way it was closed. */
export async function restorePo(poId: string): Promise<void> {
  const po = await prisma.purchaseOrder.findUnique({
    where: { id: poId },
    select: { status: true, poGroupId: true, closedReason: true, tonnageKg: true },
  });
  if (!po) throw new HttpError(404, 'Purchase order not found');
  if (po.status !== 'CANCELLED') throw new HttpError(400, 'Only cancelled purchase orders can be restored');

  await prisma.$transaction(async (tx) => {
    const groupId = po.poGroupId;
    if (po.closedReason === ORDER_CLOSED && groupId) {
      // Reopening a short-closed order: its balance is due again, so let the
      // balance decide how many of its POs come back and at what size.
      await tx.purchaseOrder.updateMany({
        where: { poGroupId: groupId, closedReason: ORDER_CLOSED },
        data: { closedReason: ORDER_FILLED },
      });
      await tx.purchaseOrder.update({ where: { id: poId }, data: { status: 'PENDING', closedReason: null } });
      await rebalanceInTx(tx as Tx, groupId);
      return;
    }
    await tx.purchaseOrder.update({ where: { id: poId }, data: { status: 'PENDING', closedReason: null } });
    if (po.closedReason === ORDER_FILLED && groupId) {
      // Asking for another lorry on a filled order: the order grows to fit it.
      const slots = toSlots(await lockOrder(tx as Tx, groupId));
      const total = slots.reduce((sum, s) => sum + (s.cancelled ? 0 : s.arrivedKg ?? s.tonnageKg), 0);
      await tx.purchaseOrder.updateMany({ where: { poGroupId: groupId }, data: { orderTotalKg: total } });
    } else {
      await adjustOrderTotal(tx as Tx, groupId, po.tonnageKg);
    }
  }, TX);
}

export interface OrderSummary {
  orderedKg: number;
  arrivedKg: number;
  balanceKg: number;
  arrivedLorries: number;
  openSlots: number;
  /** Lorries the balance should take, judged by the loads that came so far. */
  estimatedLorries: number;
  state: 'OPEN' | 'ASK' | 'FILLED' | 'CLOSED';
}

/**
 * Order-level totals per poGroupId. Reads the whole order whatever the caller
 * filtered by, so a list showing only PENDING POs still knows what arrived.
 */
export async function summariseOrders(groupIds: string[]): Promise<Map<string, OrderSummary>> {
  const out = new Map<string, OrderSummary>();
  if (groupIds.length === 0) return out;
  const rows = await prisma.purchaseOrder.findMany({
    where: { poGroupId: { in: groupIds } },
    select: memberSelect,
  });
  const groups = new Map<string, Member[]>();
  for (const r of rows) {
    const list = groups.get(r.poGroupId!) ?? [];
    list.push(r);
    groups.set(r.poGroupId!, list);
  }
  for (const [id, members] of groups) {
    if (!isBalanced(members)) continue;
    const slots = toSlots(members);
    const live = slots.filter((s) => !s.cancelled);
    const arrivals = live.filter((s) => s.arrivedKg !== null).map((s) => s.arrivedKg as number);
    const orderedKg = orderedTotalKg(slots, members.find((m) => m.orderTotalKg != null)?.orderTotalKg ?? null);
    const arrivedKg = arrivals.reduce((a, b) => a + b, 0);
    const balanceKg = Math.max(0, orderedKg - arrivedKg);
    const openSlots = live.length - arrivals.length;
    const state: OrderSummary['state'] =
      slots.some((s) => s.closedReason === ORDER_CLOSED) ? 'CLOSED'
      : balanceKg <= FILLED_WITHIN_KG ? 'FILLED'
      : arrivals.length > 0 && openSlots > 0 && balanceKg < ASK_BELOW_KG ? 'ASK'
      : 'OPEN';
    out.set(id, {
      orderedKg, arrivedKg, balanceKg, arrivedLorries: arrivals.length, openSlots,
      estimatedLorries: estimateLorries(balanceKg, arrivals), state,
    });
  }
  return out;
}

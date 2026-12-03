import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';
import { alreadyInspecting, isSeedArrival, isSeedMaterial, MAX_LINK_RENEWALS, pickPoForArrival, shouldRenewLink } from '../lib/qualityAuto.js';
import { normaliseLorryNo } from '../lib/qualityLorry.js';
import { newToken } from './qualityInspection.service.js';
import { sendUploadLink } from './qualityNotify.service.js';

/**
 * Hands-free quality inspection:
 *  1. AUTO-START - when the kata cabin records the FIRST weight of a loaded
 *     black-seed lorry for a supplier with an open PO, an inspection is
 *     opened and the hamali team gets the WhatsApp link. No office step.
 *  2. AUTO-RENEW - a link not used within 24 h is replaced and re-sent, up to
 *     MAX_LINK_RENEWALS times. Submitting closes it: a submitted inspection is
 *     never renewed and its page says "already submitted".
 *  (3. the unloading-bay QR lives in lib/qualityBay.ts.)
 * None of this ever throws into the weighbridge flow.
 */

const RECENT_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * How many of a party's lorries have already arrived (completed at the
 * weighbridge in the last 30 days, loaded with seed) but are not yet inspected
 * or stocked in. Each will claim an open PO, so a lorry now on the scale should
 * reserve this many and take the next one - that keeps PO assignment in arrival
 * order when the POs are entered after several lorries have come in.
 */
async function unprocessedArrivals(partyName: string): Promise<number> {
  if (!partyName) return 0;
  const tix = await prisma.weighbridgeTicket.findMany({
    where: {
      status: 'COMPLETED',
      isStorageTransfer: false,
      partyName,
      createdAt: { gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) },
    },
    select: { vehicleNumber: true, material: true, netWeightKg: true },
    take: 200,
  });
  const loaded = tix.filter((t) => isSeedMaterial(t.material) && (t.netWeightKg ?? 0) > 0);
  if (loaded.length === 0) return 0;
  const lorries = loaded.map((t) => t.vehicleNumber);
  const [insp, si] = await Promise.all([
    prisma.qualityInspection.findMany({ where: { status: { not: 'REJECTED' }, lorryNumber: { in: lorries } }, select: { lorryNumber: true } }),
    prisma.stockIn.findMany({ where: { lorryNumber: { in: lorries } }, select: { lorryNumber: true } }),
  ]);
  const taken = new Set([...insp, ...si].map((r) => normaliseLorryNo(r.lorryNumber)));
  return loaded.filter((t) => !taken.has(normaliseLorryNo(t.vehicleNumber))).length;
}

// ── 1. auto-start on first weight ───────────────────────────────────────────

export interface ArrivalTicket {
  id: string;
  status: string;
  loadType: string;
  material: string | null;
  partyName: string | null;
  isStorageTransfer: boolean;
  vehicleNumber: string;
}

/** Fire-and-forget from the weighbridge. Returns the new inspection id, or null with a logged reason. */
export async function autoStartFromTicket(ticket: ArrivalTicket): Promise<string | null> {
  try {
    if (process.env.QUALITY_AUTO_START === 'false') return null;
    if (!isSeedArrival(ticket)) return null;

    const recent = await prisma.qualityInspection.findMany({
      where: { createdAt: { gte: new Date(Date.now() - RECENT_MS) } },
      select: { lorryNumber: true, status: true },
    });
    if (alreadyInspecting(ticket.vehicleNumber, recent)) return null;

    const since = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000);
    const pos = await prisma.purchaseOrder.findMany({
      where: { status: { in: ['PENDING', 'ARRIVED'] }, poDate: { gte: since } },
      select: {
        id: true, poNumber: true, partyId: true, status: true, poDate: true, lorryCount: true,
        party: { select: { name: true } },
        _count: { select: { stockIns: true, qualityInspections: { where: { status: { not: 'REJECTED' } } } } },
      },
      take: 500,
    });
    const reserveForEarlier = await unprocessedArrivals(ticket.partyName ?? '');
    const pick = pickPoForArrival(ticket.partyName ?? '', pos.map((p) => ({
      id: p.id, partyName: p.party.name, status: p.status, poDate: p.poDate, lorryCount: p.lorryCount,
      inspections: p._count.qualityInspections, stockIns: p._count.stockIns,
    })), reserveForEarlier);
    if (!pick) {
      logger.info(`[quality-auto] no open PO for "${ticket.partyName}" (lorry ${ticket.vehicleNumber}) - not started`);
      return null;
    }
    const po = pos.find((p) => p.id === pick.id)!;

    const t = newToken();
    const row = await prisma.qualityInspection.create({
      data: {
        purchaseOrderId: po.id,
        partyId: po.partyId,
        lorryNumber: ticket.vehicleNumber.toUpperCase(),
        tokenHash: t.tokenHash,
        tokenExpiresAt: t.tokenExpiresAt,
        createdBy: 'Auto (first weight)',
        origin: 'FIRST_WEIGHT',
        weighbridgeTicketId: ticket.id,
      },
    });
    const sent = await sendUploadLink({ inspectionId: row.id, lorryNumber: row.lorryNumber, poNumber: po.poNumber, token: t.token });
    logger.info(`[quality-auto] started for ${row.lorryNumber} on ${po.poNumber ?? po.id}; link ${sent.ok ? 'sent' : `not sent (${sent.error})`}`);
    return row.id;
  } catch (err) {
    logger.error('[quality-auto] auto-start failed', err);
    return null;
  }
}

// ── 1b. catch-up for lorries weighed in before their PO existed ─────────────

/**
 * Lorries still on the scale (first weight done, second pending) whose PO was
 * created AFTER they weighed in: the first-weight auto-start found no open PO
 * and skipped them, and nothing re-opens them when the PO is entered later.
 * This sweep re-tries every such lorry of the last two days against the POs
 * that exist now, reusing autoStartFromTicket - so its isSeedArrival, duplicate
 * and PO-matching guards all apply, and a lorry that already has an inspection
 * is left alone.
 *
 * `isSeedArrival` requires PENDING_SECOND, so the window is naturally the
 * lorries that are being unloaded now; a lorry that has finished its second
 * weight and left is not re-opened. Never throws.
 */
const CATCHUP_WINDOW_MS = 2 * 24 * 60 * 60 * 1000;

export async function catchUpAutoStarts(now = new Date()): Promise<{ started: number }> {
  try {
    if (process.env.QUALITY_AUTO_START === 'false') return { started: 0 };
    const tickets = await prisma.weighbridgeTicket.findMany({
      where: {
        status: 'PENDING_SECOND',
        loadType: 'LOAD',
        isStorageTransfer: false,
        createdAt: { gte: new Date(now.getTime() - CATCHUP_WINDOW_MS) },
      },
      select: {
        id: true, status: true, loadType: true, material: true,
        partyName: true, isStorageTransfer: true, vehicleNumber: true,
      },
      // Oldest first, so the earliest lorry on the scale takes the lowest PO.
      orderBy: { createdAt: 'asc' },
      take: 100,
    });
    let started = 0;
    for (const t of tickets) {
      if (await autoStartFromTicket(t)) started++;
    }
    return { started };
  } catch (err) {
    logger.error('[quality-auto] catch-up failed', err);
    return { started: 0 };
  }
}

let lastCatchUp = 0;
let catchingUp = false;
/**
 * Throttled catch-up (at most every 10 min, one at a time). Called when a PO is
 * created, when the Quality page or weighbridge is used, and from the cron -
 * so a late-entered PO opens its lorries' inspections within minutes without
 * any single trigger being relied on. Never throws.
 */
export function maybeCatchUpAutoStarts(): void {
  if (catchingUp || Date.now() - lastCatchUp < 10 * 60 * 1000) return;
  catchingUp = true;
  lastCatchUp = Date.now();
  catchUpAutoStarts()
    .then((r) => { if (r.started) logger.info(`[quality-auto] catch-up opened ${r.started} inspection(s) for late-entered PO(s)`); })
    .catch((err) => logger.error('[quality-auto] catch-up failed', err))
    .finally(() => { catchingUp = false; });
}

// ── 2. auto-renew unused links ──────────────────────────────────────────────

export async function renewExpiredLinks(now = new Date()): Promise<{ renewed: number }> {
  const due = await prisma.qualityInspection.findMany({
    where: {
      status: { in: ['AWAITING_UPLOAD', 'RESHOOT'] },
      tokenExpiresAt: { lt: now },
      linkRenewals: { lt: MAX_LINK_RENEWALS },
    },
    select: {
      id: true, status: true, tokenExpiresAt: true, linkRenewals: true, lorryNumber: true,
      purchaseOrder: { select: { poNumber: true } },
    },
    take: 50,
  });
  let renewed = 0;
  for (const r of due) {
    if (!shouldRenewLink(r, now)) continue;
    const t = newToken();
    // Conditional update: two servers (or a cron and a catch-up) racing on the
    // same row renew it once, not twice.
    const updated = await prisma.qualityInspection.updateMany({
      where: { id: r.id, linkRenewals: r.linkRenewals, tokenExpiresAt: r.tokenExpiresAt },
      data: { tokenHash: t.tokenHash, tokenExpiresAt: t.tokenExpiresAt, linkRenewals: { increment: 1 } },
    });
    if (updated.count === 0) continue;
    renewed++;
    const sent = await sendUploadLink({ inspectionId: r.id, lorryNumber: r.lorryNumber, poNumber: r.purchaseOrder.poNumber, token: t.token });
    logger.info(`[quality-auto] link renewed for ${r.lorryNumber} (${r.linkRenewals + 1}/${MAX_LINK_RENEWALS}); ${sent.ok ? 'sent' : `not sent (${sent.error})`}`);
  }
  return { renewed };
}

let lastCheck = 0;
let checking = false;
/** Cheap catch-up for a free server that slept through the cron: at most every 10 min. Never throws. */
export function maybeRenewLinks(): void {
  if (checking || Date.now() - lastCheck < 10 * 60 * 1000) return;
  checking = true;
  lastCheck = Date.now();
  renewExpiredLinks()
    .catch((err) => logger.error('[quality-auto] renewal failed', err))
    .finally(() => { checking = false; });
}

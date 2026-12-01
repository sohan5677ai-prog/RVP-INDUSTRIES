import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';
import { alreadyInspecting, isSeedArrival, MAX_LINK_RENEWALS, pickPoForArrival, shouldRenewLink } from '../lib/qualityAuto.js';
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
    const pick = pickPoForArrival(ticket.partyName ?? '', pos.map((p) => ({
      id: p.id, partyName: p.party.name, status: p.status, poDate: p.poDate, lorryCount: p.lorryCount,
      inspections: p._count.qualityInspections, stockIns: p._count.stockIns,
    })));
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

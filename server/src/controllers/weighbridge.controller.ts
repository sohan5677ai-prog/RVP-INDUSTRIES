import { MILL_LOCATION } from '../lib/millLocation.js';
import { applyTargetNet, readTargetNet, TargetNetError } from '../lib/kataTargetNet.js';
import { markInwardEwbUsed } from '../services/inwardEwb.service.js';
import { Request, Response } from 'express';
import { prisma } from '../lib/prisma.js';
import { HttpError } from '../lib/httpError.js';
import { logger } from '../lib/logger.js';
import { autoStartFromTicket, maybeRenewLinks } from '../services/qualityAuto.service.js';
import { getCameraPreview } from '../lib/cctvPreview.js';
import { isTrustedCameraBridge } from '../lib/cameraBridgeKey.js';
import {
  markViewerInterest,
  getRelayDirective,
  noteScaleWeight,
  noteScaleOffline,
  markBridgeSeen,
  waitForRelayWanted,
  DEMAND_MAX_WAIT_MS,
} from '../lib/cctvRelayDemand.js';
import { loadPendingPrintJobs, markPrintQueueChanged } from '../lib/printQueue.js';
import { streamCameraMjpeg, getCameraSnapshotWithMeta, setCameraBroadcast, getCctvStatus } from '../lib/cctvService.js';
import { saveWeighbridgeSnapshot, getLocalSnapshotPath } from '../lib/weighbridgePhotoService.js';
import { calcKataFee, findCompanyVehicle, isVehicleExempt, clean10DigitPhone } from '../lib/calc.js';
import { renderWeighbridgeSlipPdf } from '../lib/weighbridgeSlipPdf.js';
import { generateWeighbridgeSlipJpeg } from '../lib/weighbridgeSlipImage.js';
import { uploadBufferToStorage } from '../lib/upload.js';
import { checkWeighbridgeSlipToken, weighbridgeSlipToken } from '../lib/weighbridgeSlipToken.js';
import {
  sendWeighbridgePaidSlip,
  sendWeighbridgeSecondWeightReminder,
  sendDriverSecondWeightReminder,
  sendHamaliSecondWeightReminder,
  sendWeighbridgeDriverUnloadedSlip,
  notifyInternalKataCompleted,
  type WaLanguage,
} from '../services/whatsapp.service.js';
import { recordAutomaticTransfer } from '../services/weighbridgeTransfer.service.js';

// Moved to lib/cameraBridgeKey.ts so route middleware can check the bridge key
// without importing this controller. Re-exported here because several call
// sites already import it from this module, and used below in this file.
export { isTrustedCameraBridge };

const STARTING_TICKET_NUMBER = 1;

async function calculateTicketFee(
  netWeightKg: number | null,
  vehicleNumber: string,
  billType: string,
  partyName?: string | null,
): Promise<number> {
  if (netWeightKg == null || netWeightKg <= 0 || billType.toUpperCase() === 'FREE') return 0;
  if (/knm/i.test(vehicleNumber) || (partyName && /knm/i.test(partyName))) return 0;
  const company = await prisma.companyProfile.findFirst({ select: { companyVehicles: true } });
  return calcKataFee(netWeightKg, isVehicleExempt(vehicleNumber, company?.companyVehicles));
}

function paymentStatusFor(amount: number, billType: string): string {
  if (amount <= 0 || billType.toUpperCase() === 'FREE') return 'NOT_REQUIRED';
  return billType.toUpperCase() === 'CREDIT' ? 'CREDIT' : 'PENDING';
}

function readWeight(value: unknown, field: string): number | null {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new HttpError(400, `${field} must be greater than 0 kg`);
  }
  if (parsed > MAX_WEIGHT_KG) {
    throw new HttpError(
      400,
      `${field} of ${Math.round(parsed).toLocaleString('en-IN')} kg is above the ${MAX_WEIGHT_KG.toLocaleString('en-IN')} kg limit - check the scale reading`,
    );
  }
  return Math.round(parsed);
}

/** A loaded lorry never legitimately reads above this on the plate. */
const MAX_WEIGHT_KG = 100_000;

/** Plate with spaces, dashes and case removed, so "ap 02-te 1234" == "AP02TE1234". */
function normalizePlate(value: string | null | undefined): string {
  return String(value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** True when two normalised plates differ by at most one character. */
function isCloseTo(a: string, b: string): boolean {
  if (!a || !b || Math.abs(a.length - b.length) > 1) return false;
  if (a === b) return true;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1); // one substitution
  const [long, short] = a.length > b.length ? [a, b] : [b, a];
  return long.slice(i + 1) === short.slice(i); // one missing / extra character
}

/**
 * Second weighment sanity: a lorry that arrived loaded must come back lighter,
 * one that arrived empty must come back heavier. A reading on the wrong side
 * means the wrong lorry, a stale first ticket or a mislabelled load condition,
 * and would otherwise be billed as a normal (wrong) net weight silently.
 *
 * Identical weights are never valid. The direction rule can be overridden
 * (`forceDirection`) once the operator has seen the warning and confirmed.
 */
function assertSecondWeightSane(
  firstKg: number,
  secondKg: number,
  firstLoadType: string | null | undefined,
  forceDirection: boolean,
) {
  if (firstKg === secondKg) {
    throw new HttpError(400, 'First and second weights are identical - the lorry has not been re-weighed');
  }
  if (forceDirection) return;
  const first = String(firstLoadType ?? '').toUpperCase();
  if (first === 'LOAD' && secondKg > firstKg) {
    throw new HttpError(
      409,
      `Weight direction: first weight was a LOADED lorry (${firstKg.toLocaleString('en-IN')} kg) but the second reading is heavier (${secondKg.toLocaleString('en-IN')} kg)`,
    );
  }
  if (first === 'EMPTY' && secondKg < firstKg) {
    throw new HttpError(
      409,
      `Weight direction: first weight was an EMPTY lorry (${firstKg.toLocaleString('en-IN')} kg) but the second reading is lighter (${secondKg.toLocaleString('en-IN')} kg)`,
    );
  }
}

/**
 * The slip/register must show a weight was typed rather than read off the
 * scale. A reason is optional. Returns the note to append to remarks, or null
 * for a weight that came off the scale.
 */
function manualWeightNote(weightSource: unknown, reason: unknown): string | null {
  if (String(weightSource ?? '').toUpperCase() !== 'MANUAL') return null;
  const why = String(reason ?? '').trim();
  return why ? `[MANUAL WEIGHT: ${why}]` : '[MANUAL WEIGHT]';
}

/**
 * Applies the ticket's target net (if any) to a second weighment. A target in
 * the request body overrides the one saved on the first weight; an explicit
 * empty value clears it.
 */
function resolveTargetNet(body: any, storedTarget: number | null | undefined, firstKg: number, actualSecondKg: number) {
  try {
    const target = Object.prototype.hasOwnProperty.call(body ?? {}, 'targetNetKg')
      ? readTargetNet(body.targetNetKg)
      : (storedTarget ?? null);
    return { target, ...applyTargetNet(firstKg, actualSecondKg, target) };
  } catch (err) {
    if (err instanceof TargetNetError) throw new HttpError(400, err.message);
    throw err;
  }
}

function joinRemarks(...parts: Array<string | null | undefined>): string | undefined {
  const joined = parts.map((p) => (p ?? '').trim()).filter(Boolean).join(' ');
  return joined || undefined;
}

/**
 * Create a ticket with the next ticket number, retrying when another cabin took
 * the same number between our read and our insert (ticketNo is unique). Only
 * that specific collision is retried; any other database error is thrown as is.
 */
async function createTicketWithNextNumber<T>(attempt: (ticketNo: number) => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    const latest = await prisma.weighbridgeTicket.findFirst({
      orderBy: { ticketNo: 'desc' },
      select: { ticketNo: true },
    });
    const ticketNo = latest ? latest.ticketNo + 1 : STARTING_TICKET_NUMBER;
    try {
      return await attempt(ticketNo);
    } catch (err: any) {
      const target = JSON.stringify(err?.meta?.target ?? '');
      const isNumberCollision = err?.code === 'P2002' && /ticketNo/i.test(target);
      if (!isNumberCollision || i >= 4) throw err;
    }
  }
}

const STORAGE_TRANSFER_LOCATIONS = new Set(['PGR COLD', 'Murugan', 'KNM Multi']);

function resolveStorageTransfer(
  rawEnabled: unknown,
  rawLocation: unknown,
  rawMaterial: unknown,
): { enabled: boolean; storageLocation: string | null; transferDirection: string | null } {
  const enabled = rawEnabled === true || String(rawEnabled).toLowerCase() === 'true';
  if (!enabled) {
    return { enabled: false, storageLocation: null, transferDirection: null };
  }

  const storageLocation = String(rawLocation ?? '').trim();
  if (!STORAGE_TRANSFER_LOCATIONS.has(storageLocation)) {
    throw new HttpError(400, 'Select a valid storage location for this internal transfer');
  }

  const material = String(rawMaterial ?? '').trim().toUpperCase();
  return {
    enabled: true,
    storageLocation,
    transferDirection: (material === 'TAMARIND SEED' || material === 'BLACK SEED') ? 'STORAGE_TO_RVP' : 'RVP_TO_STORAGE',
  };
}

/**
 * Get next sequential weighbridge ticket number.
 */
export async function getNextTicketNumberHandler(_req: Request, res: Response) {
  const latest = await prisma.weighbridgeTicket.findFirst({
    orderBy: { ticketNo: 'desc' },
    select: { ticketNo: true },
  });

  const nextNumber = latest ? latest.ticketNo + 1 : STARTING_TICKET_NUMBER;
  res.json({
    nextTicketNo: nextNumber,
    formattedTicketNo: String(nextNumber).padStart(2, '0'),
  });
}

/**
 * List weighbridge tickets with search & filters.
 */
export async function getTicketsHandler(req: Request, res: Response) {
  const { search, status, fromDate, toDate, material, movement, sort, limit, all } = req.query;

  const where: any = {};

  if (status && status !== 'ALL') {
    where.status = String(status);
  }

  if (movement === 'TRANSFER') where.isStorageTransfer = true;
  if (movement === 'REGULAR') where.isStorageTransfer = false;

  if (material && material !== 'ALL') {
    where.material = { equals: String(material), mode: 'insensitive' };
  }

  if (search) {
    const q = String(search).trim();
    where.OR = [
      { vehicleNumber: { contains: q, mode: 'insensitive' } },
      { partyName: { contains: q, mode: 'insensitive' } },
      { material: { contains: q, mode: 'insensitive' } },
      ...(isNaN(Number(q)) ? [] : [{ ticketNo: Number(q) }]),
    ];
  }

  if (fromDate || toDate) {
    where.createdAt = {};
    if (fromDate) {
      const from = new Date(`${String(fromDate)}T00:00:00+05:30`);
      if (Number.isNaN(from.getTime())) throw new HttpError(400, 'Invalid from date');
      where.createdAt.gte = from;
    }
    if (toDate) {
      const to = new Date(`${String(toDate)}T23:59:59.999+05:30`);
      if (Number.isNaN(to.getTime())) throw new HttpError(400, 'Invalid to date');
      where.createdAt.lte = to;
    }
  }

  const take = all === 'true' ? undefined : (limit ? Math.min(Number(limit), 200) : 100);

  const tickets = await prisma.weighbridgeTicket.findMany({
    where,
    orderBy: sort === 'OLDEST'
      ? [{ createdAt: 'asc' }, { ticketNo: 'asc' }]
      : sort === 'COMMODITY'
        ? [{ material: 'asc' }, { createdAt: 'desc' }]
        : [{ createdAt: 'desc' }, { ticketNo: 'desc' }],
    take,
  });

  res.json(tickets);
}

function normaliseMatchText(value: string): string {
  return value.toUpperCase().replace(/&/g, 'AND').replace(/[^A-Z0-9]/g, '');
}

/**
 * Core business function to resolve the physical Kata ticket for an ERP movement.
 * Flexible lookup: matches vehicle number within an operational date window
 * (around target date or recent days) and intelligently scores by party name,
 * date proximity, and material to match the exact inward/outward movement.
 */
export async function findMatchingTicket(params: {
  vehicleNumber: string;
  date?: Date | string | null;
  partyName?: string | null;
}): Promise<any | null> {
  const rawVehicle = String(params.vehicleNumber ?? '').trim();
  const vehicleNumber = normaliseMatchText(rawVehicle);
  const partyName = normaliseMatchText(String(params.partyName ?? ''));
  const rawDate = params.date instanceof Date
    ? params.date.toISOString().slice(0, 10)
    : String(params.date ?? '').trim();

  if (!vehicleNumber) {
    return null;
  }

  // Calculate search window: if date provided, search ±4 days around target date
  // to account for trucks weighed the previous evening, over weekends, or prior day.
  let windowStart: Date;
  let windowEnd: Date;
  let targetDate: Date | null = null;

  if (/^\d{4}-\d{2}-\d{2}/.test(rawDate)) {
    targetDate = new Date(`${rawDate.slice(0, 10)}T12:00:00+05:30`);
    windowStart = new Date(targetDate.getTime() - 4 * 24 * 60 * 60 * 1000);
    windowEnd = new Date(targetDate.getTime() + 2 * 24 * 60 * 60 * 1000);
  } else {
    // If no date provided, look back 14 days
    windowStart = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
    windowEnd = new Date(Date.now() + 1 * 24 * 60 * 60 * 1000);
  }

  const candidates = await prisma.weighbridgeTicket.findMany({
    where: {
      createdAt: { gte: windowStart, lte: windowEnd },
      status: { not: 'CANCELLED' },
    },
    orderBy: [{ updatedAt: 'desc' }, { ticketNo: 'desc' }],
    take: 100,
  });

  const vehCandidates = candidates.filter(
    (ticket) => normaliseMatchText(ticket.vehicleNumber) === vehicleNumber,
  );

  if (vehCandidates.length === 0) {
    return null;
  }

  function scoreTicket(t: typeof vehCandidates[0]): number {
    let score = 50; // base score for matching vehicle number

    const tParty = normaliseMatchText(t.partyName ?? '');
    if (partyName) {
      if (tParty === partyName) {
        score += 100; // exact party match
      } else if (tParty && (tParty.includes(partyName) || partyName.includes(tParty))) {
        score += 80; // partial party match (e.g. "Murugesh" vs "Murugesh Kurumbatti")
      } else if (!tParty) {
        score += 15; // ticket didn't specify party, acceptable fallback
      } else {
        score -= 40; // ticket belongs to another party
      }
    }

    if (targetDate) {
      const tTime = new Date(t.createdAt).getTime();
      const daysDiff = Math.abs(tTime - targetDate.getTime()) / (24 * 60 * 60 * 1000);
      if (daysDiff < 0.5) {
        score += 50; // same day
      } else {
        score += Math.max(0, 35 - Math.round(daysDiff * 8));
      }
    }

    // Material preference: raw tamarind materials get boost for inward spot buys
    const mat = (t.material ?? '').toUpperCase();
    if (mat.includes('SEED') || mat.includes('TAMARIND') || mat.includes('RAW') || mat.includes('CHINCH')) {
      score += 20;
    }

    // Internal storage transfer tickets have lower priority for purchase matching
    if (t.isStorageTransfer) {
      score -= 30;
    }

    // Completed tickets preferred
    if (t.status === 'COMPLETED') {
      score += 10;
    }

    return score;
  }

  const scored = vehCandidates
    .map((ticket) => ({ ticket, score: scoreTicket(ticket) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score);

  return scored[0]?.ticket ?? null;
}

export async function matchTicketHandler(req: Request, res: Response) {
  const date = String(req.query.date ?? '').trim();
  const rawVehicle = String(req.query.vehicleNumber ?? '').trim();
  if (!rawVehicle) {
    throw new HttpError(400, 'Vehicle number is required');
  }
  const partyName = String(req.query.partyName ?? '').trim();
  const ticket = await findMatchingTicket({ vehicleNumber: rawVehicle, date, partyName });
  res.json(ticket);
}

/**
 * Record live weight as an internal/original weight (without ticket, fee, or printing).
 * Used primarily for Pappu dispatches before moisture absorption.
 */
export async function recordInternalWeightHandler(req: Request, res: Response) {
  const { vehicleNumber, partyName, weightKg, netWeightKg, material } = req.body;

  if (!vehicleNumber?.trim()) {
    throw new HttpError(400, 'Vehicle number is required');
  }

  const cleanVehNo = vehicleNumber.trim().toUpperCase();
  const cleanParty = partyName?.trim() || null;

  // Compute or validate weight - prioritize explicit netWeightKg if passed
  let finalWeight = Number(netWeightKg ?? weightKg);

  // If netWeightKg was not explicitly provided, check if this vehicle has an active pending 1st weight
  if (netWeightKg == null) {
    const pending = await prisma.weighbridgeTicket.findFirst({
      where: { vehicleNumber: cleanVehNo, status: 'PENDING_SECOND' },
      orderBy: { createdAt: 'desc' },
    });
    if (pending && pending.firstWeightKg != null && pending.firstWeightKg > 0) {
      finalWeight = Math.abs(finalWeight - pending.firstWeightKg);
    }
  }

  if (!finalWeight || finalWeight <= 0) {
    throw new HttpError(400, 'A valid net weight greater than 0 kg is required');
  }

  let partyId: string | null = null;
  if (cleanParty) {
    const party = await prisma.party.findFirst({
      where: { name: { equals: cleanParty, mode: 'insensitive' } },
      select: { id: true },
    });
    if (party) partyId = party.id;
  }

  const record = await prisma.internalWeightRecord.create({
    data: {
      vehicleNumber: cleanVehNo,
      partyName: cleanParty,
      partyId,
      weightKg: Math.round(finalWeight),
      material: material?.trim() || 'PAPPU',
      weighedAt: new Date(),
    },
  });

  res.status(201).json(record);
}

/**
 * Match the latest unused internal weight record for a vehicle (and optional party).
 */
export async function matchInternalWeightHandler(req: Request, res: Response) {
  const rawVehicle = String(req.query.vehicleNumber ?? '').trim();
  const rawParty = String(req.query.partyName ?? '').trim();

  if (!rawVehicle) {
    throw new HttpError(400, 'Vehicle number is required');
  }

  const cleanVeh = normaliseMatchText(rawVehicle);
  const cleanParty = rawParty ? normaliseMatchText(rawParty) : null;

  const candidates = await prisma.internalWeightRecord.findMany({
    where: { used: false },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });

  // Match by vehicle number; if party name provided, prefer record matching both, else match vehicle
  let matched = candidates.find((r) => {
    const vMatch = normaliseMatchText(r.vehicleNumber) === cleanVeh;
    if (!vMatch) return false;
    if (cleanParty && r.partyName) {
      return normaliseMatchText(r.partyName) === cleanParty;
    }
    return true;
  });

  if (!matched) {
    matched = candidates.find((r) => normaliseMatchText(r.vehicleNumber) === cleanVeh);
  }

  res.json(matched ?? null);
}

/**
 * List internal weight records with optional unused filter and limit.
 */
export async function listInternalWeightsHandler(req: Request, res: Response) {
  const { unusedOnly, limit } = req.query;
  const take = limit ? Math.min(Number(limit), 100) : 50;

  const records = await prisma.internalWeightRecord.findMany({
    where: unusedOnly === 'true' ? { used: false } : undefined,
    orderBy: { createdAt: 'desc' },
    take,
  });

  res.json(records);
}

/**
 * List pending trucks (completed first weight, awaiting second weight).
 */
export async function getPendingSecondWeightHandler(_req: Request, res: Response) {
  const pending = await prisma.weighbridgeTicket.findMany({
    where: { status: 'PENDING_SECOND' },
    orderBy: { createdAt: 'desc' },
  });
  res.json(pending);
}

/**
 * Create a new weighbridge ticket.
 */
export async function createTicketHandler(req: Request, res: Response) {
  const {
    vehicleNumber,
    vehicleType = 'LORRY',
    tripType = 'SECOND',
    partyName,
    partyMobile,
    material,
    loadType = 'LOAD',
    billType = 'CASH',
    firstWeightKg,
    secondWeightKg,
    netWeightKg: providedNet,
    remarks,
    snapCam1,
    snapCam2,
    isStorageTransfer,
    storageLocation,
    weightSource,
    manualWeightReason,
    forceDirection,
    inwardEwbId,
  } = req.body;

  if (!vehicleNumber?.trim()) {
    throw new HttpError(400, 'Vehicle number is required');
  }

  const cleanVehNo = vehicleNumber.trim().toUpperCase();

  const firstWeight = readWeight(firstWeightKg ?? req.body.firstWeight, 'First weight');
  const secondWeight = readWeight(secondWeightKg ?? req.body.secondWeight, 'Second weight');
  const manualNote = manualWeightNote(weightSource, manualWeightReason);
  const remarksWithNote = joinRemarks(typeof remarks === 'string' ? remarks : '', manualNote);

  // If operator is submitting 2nd weight on an existing pending ticket
  if (tripType === 'SECOND') {
    // Match on the plate with spacing/dashes ignored, so "AP 02 TE 1234" finds
    // the ticket opened as "AP02TE1234" instead of silently opening a new one.
    const wanted = normalizePlate(cleanVehNo);
    const allPending = await prisma.weighbridgeTicket.findMany({
      where: { status: 'PENDING_SECOND' },
      orderBy: { createdAt: 'desc' },
    });
    const pendingForPlate = allPending.filter((t) => normalizePlate(t.vehicleNumber) === wanted);

    if (pendingForPlate.length > 1) {
      throw new HttpError(
        409,
        `${cleanVehNo} has ${pendingForPlate.length} open first-weight tickets (${pendingForPlate
          .map((t) => '#' + t.ticketNo)
          .join(', ')}). Pick the right one from the Pending tab.`,
      );
    }
    const existingPending = pendingForPlate[0] ?? null;

    if (!existingPending) {
      // This used to open a brand-new ticket whose first and second weight were
      // the same reading - a zero-net "completed" ticket. A second weight with
      // nothing to pair to is almost always a mistyped plate.
      const similar = allPending
        .filter((t) => isCloseTo(normalizePlate(t.vehicleNumber), wanted))
        .map((t) => `${t.vehicleNumber} (#${t.ticketNo})`);
      throw new HttpError(
        404,
        `No open first-weight ticket for ${cleanVehNo}.` +
          (similar.length ? ` Did you mean ${similar.join(' or ')}?` : ' Check the vehicle number, or weigh it as a First weight.'),
      );
    }

    {
      const secondWeightNum = Number(secondWeight ?? firstWeight ?? 0);
      const firstWeightExisting = existingPending.firstWeightKg ?? 0;
      assertSecondWeightSane(firstWeightExisting, secondWeightNum, existingPending.loadType, forceDirection === true);
      const tn = resolveTargetNet(req.body, existingPending.targetNetKg, firstWeightExisting, secondWeightNum);
      const netWeight = tn.netKg;
      const transfer = resolveStorageTransfer(
        Object.prototype.hasOwnProperty.call(req.body, 'isStorageTransfer')
          ? isStorageTransfer
          : existingPending.isStorageTransfer,
        storageLocation ?? existingPending.storageLocation,
        material ?? existingPending.material,
      );
      const finalParty = transfer.enabled ? null : (partyName?.trim() || existingPending.partyName);
      const company = await prisma.companyProfile.findFirst({ select: { companyVehicles: true } });
      const isExempt = isVehicleExempt(cleanVehNo, company?.companyVehicles) || /knm/i.test(cleanVehNo) || (finalParty && /knm/i.test(finalParty));
      const finalBillType = isExempt ? 'FREE' : String(billType || existingPending.billType || 'CASH').toUpperCase();
      const finalAmount = await calculateTicketFee(netWeight, cleanVehNo, finalBillType, finalParty);
      const secondWeighedAt = new Date();

      await recordAutomaticTransfer({
        ...existingPending,
        material: material ? String(material).trim() : existingPending.material,
        netWeightKg: netWeight,
        isStorageTransfer: transfer.enabled,
        storageLocation: transfer.storageLocation,
        secondWeighedAt,
      });

      const [secondCam1PhotoUrl, secondCam2PhotoUrl] = await Promise.all([
        saveWeighbridgeSnapshot(existingPending.ticketNo, 1, snapCam1, true),
        saveWeighbridgeSnapshot(existingPending.ticketNo, 2, snapCam2, true),
      ]);

      const updated = await prisma.weighbridgeTicket.update({
        where: { id: existingPending.id },
        data: {
          secondWeightKg: tn.secondKg,
          secondWeighedAt,
          netWeightKg: netWeight,
          targetNetKg: tn.target,
          actualSecondWeightKg: tn.actualSecondKg,
          actualNetWeightKg: tn.actualNetKg,
          status: 'COMPLETED',
          tripType: 'SECOND',
          billType: finalBillType,
          amount: finalAmount,
          paymentStatus: (isExempt || transfer.enabled) ? 'NOT_REQUIRED' : paymentStatusFor(finalAmount, finalBillType),
          paidAt: (isExempt || transfer.enabled) ? (existingPending.paidAt ?? secondWeighedAt) : existingPending.paidAt,
          paidAmount: (isExempt || transfer.enabled) ? 0 : existingPending.paidAmount,
          paymentReference: isExempt ? 'KNM_EXEMPT' : transfer.enabled ? 'INTERNAL_TRANSFER' : existingPending.paymentReference,
          paymentVerifiedBy: isExempt ? 'Auto-Exempt (KNM)' : transfer.enabled ? 'Auto-Exempt (Transfer)' : existingPending.paymentVerifiedBy,
          isStorageTransfer: transfer.enabled,
          storageLocation: transfer.storageLocation,
          transferDirection: transfer.transferDirection,
          partyName: transfer.enabled ? null : (partyName?.trim() || existingPending.partyName),
          ...(partyMobile ? { partyMobile: partyMobile.trim() } : {}),
          ...(material ? { material: material.trim() } : {}),
          ...(loadType ? { loadType: String(loadType).toUpperCase() } : {}),
          ...(remarksWithNote ? { remarks: remarksWithNote } : {}),
          secondCam1PhotoUrl,
          secondCam2PhotoUrl,
        },
      });
      notifyInternalKataCompleted(updated).catch((err: any) =>
        logger.warn('[weighbridge] Internal Kata WhatsApp alert failed:', err.message)
      );
      return res.status(200).json(updated);
    }
  }

  if (firstWeight != null && secondWeight != null && firstWeight === secondWeight) {
    throw new HttpError(400, 'First and second weights are identical - the lorry has not been re-weighed');
  }

  let netWeight: number | null = null;
  if (firstWeight != null && secondWeight != null) {
    netWeight = Math.abs(secondWeight - firstWeight);
  } else if (providedNet != null) {
    netWeight = Number(providedNet);
  } else if (firstWeight != null) {
    // For first weighment (or single weighment), net weight defaults to first weight
    netWeight = firstWeight;
  }

  const isPending = tripType === 'FIRST' && secondWeight == null;
  let targetNet: number | null = null;
  try {
    targetNet = readTargetNet(req.body.targetNetKg);
  } catch (err) {
    if (err instanceof TargetNetError) throw new HttpError(400, err.message);
    throw err;
  }
  // A Pappu first weight must carry the buyer's target net - the second weight
  // is recorded against it. Mill → storage transfers have no buyer, so exempt.
  const isTransferReq = isStorageTransfer === true || isStorageTransfer === 'true';
  if (isPending && String(material ?? '').trim().toUpperCase() === 'PAPPU' && !isTransferReq && targetNet == null) {
    throw new HttpError(400, 'Target net weight is required for a Pappu first weight');
  }
  const status = isPending ? 'PENDING_SECOND' : 'COMPLETED';
  const company = await prisma.companyProfile.findFirst({ select: { companyVehicles: true } });
  const isExempt = isVehicleExempt(cleanVehNo, company?.companyVehicles) || /knm/i.test(cleanVehNo) || (partyName && /knm/i.test(partyName));
  const effectiveBillType = isExempt ? 'FREE' : String(billType).toUpperCase();
  const computedAmount = status === 'COMPLETED'
    ? await calculateTicketFee(netWeight, cleanVehNo, effectiveBillType, partyName)
    : 0;

  const user = (req as any).user;
  const operatorName = user?.name || (user?.scope === 'KATA_CABIN' ? 'Kata Cabin' : 'ADMIN');
  const transfer = resolveStorageTransfer(isStorageTransfer, storageLocation, material);

  // Capture and persist CCTV snapshots taken during this kata weighment. They
  // are saved once, against the number we expect; if another cabin wins that
  // number the create below retries with the next one and keeps these photos.
  const expectedTicketNo =
    ((await prisma.weighbridgeTicket.findFirst({ orderBy: { ticketNo: 'desc' }, select: { ticketNo: true } }))?.ticketNo ??
      STARTING_TICKET_NUMBER - 1) + 1;
  const [cam1PhotoUrl, cam2PhotoUrl] = await Promise.all([
    saveWeighbridgeSnapshot(expectedTicketNo, 1, snapCam1, false),
    saveWeighbridgeSnapshot(expectedTicketNo, 2, snapCam2, false),
  ]);

  const ticket = await createTicketWithNextNumber((ticketNo) => prisma.weighbridgeTicket.create({
    data: {
      ticketNo,
      vehicleNumber: cleanVehNo,
      vehicleType: String(vehicleType).toUpperCase(),
      tripType: String(tripType).toUpperCase(),
      partyName: transfer.enabled ? null : (partyName?.trim() || null),
      partyMobile: partyMobile?.trim() || null,
      material: material?.trim() || null,
      loadType: String(loadType).toUpperCase(),
      billType: effectiveBillType,
      amount: computedAmount,
      paymentStatus: status === 'COMPLETED'
        ? (isExempt || transfer.enabled) ? 'NOT_REQUIRED' : paymentStatusFor(computedAmount, effectiveBillType)
        : 'NOT_REQUIRED',
      paidAt: (status === 'COMPLETED' && (isExempt || transfer.enabled)) ? new Date() : null,
      paidAmount: 0,
      paymentReference: (status === 'COMPLETED' && isExempt)
        ? 'KNM_EXEMPT'
        : (status === 'COMPLETED' && transfer.enabled)
          ? 'INTERNAL_TRANSFER'
          : null,
      paymentVerifiedBy: (status === 'COMPLETED' && isExempt)
        ? 'Auto-Exempt (KNM)'
        : (status === 'COMPLETED' && transfer.enabled)
          ? 'Auto-Exempt (Transfer)'
          : null,
      isStorageTransfer: transfer.enabled,
      storageLocation: transfer.storageLocation,
      transferDirection: transfer.transferDirection,
      firstWeightKg: firstWeight,
      secondWeightKg: secondWeight,
      netWeightKg: netWeight,
      targetNetKg: isPending ? targetNet : null,
      firstWeighedAt: firstWeight != null ? new Date() : null,
      secondWeighedAt: secondWeight != null ? new Date() : null,
      status,
      operatorName,
      remarks: remarksWithNote ?? null,
      cam1PhotoUrl,
      cam2PhotoUrl,
    },
  }));

  if (ticket.secondWeightKg != null) {
    await recordAutomaticTransfer(ticket);
    notifyInternalKataCompleted(ticket).catch((err: any) =>
      logger.warn('[weighbridge] Internal Kata WhatsApp alert failed:', err.message)
    );
  }

  // The inward e-way bill that filled this ticket is now used, so the same
  // lorry's next trip does not autofill from it again.
  if (typeof inwardEwbId === 'string' && inwardEwbId && !transfer.enabled) {
    await markInwardEwbUsed(inwardEwbId, ticket.id);
  }

  res.status(201).json(ticket);

  // Quality inspection: a loaded black-seed lorry just weighed in for a
  // supplier with an open PO -> open the inspection and WhatsApp the hamali
  // team the link. After the response; never affects the ticket. Also a
  // catch-up for expired links while the server is awake.
  if (ticket.status === 'PENDING_SECOND') {
    void autoStartFromTicket(ticket);
  }
  maybeRenewLinks();

  // Auto-queue print job for the cabin printer (fire-and-forget)
  prisma.printJob.create({
    data: {
      ticketId: ticket.id,
      ticketNo: ticket.ticketNo,
      requestedBy: 'AUTO',
      status: 'PENDING',
    },
  }).then(markPrintQueueChanged, (err: any) => logger.warn('[weighbridge] Auto-queue print job failed:', err.message));
}

/**
 * Complete second weight for an existing pending ticket.
 */
export async function completeSecondWeightHandler(req: Request, res: Response) {
  const { id } = req.params;
  const { secondWeightKg, secondWeight, partyName, partyMobile, material, loadType, billType, remarks, snapCam1, snapCam2, isStorageTransfer, storageLocation, weightSource, manualWeightReason, forceDirection } = req.body;
  const weightVal = secondWeightKg ?? secondWeight ?? req.body.weight ?? req.body.liveWeight;

  if (weightVal == null || isNaN(Number(weightVal))) {
    logger.warn(`Second weight missing or invalid in completeSecondWeightHandler (id=${id})`, req.body);
    throw new HttpError(400, 'Second weight (kg) is required');
  }
  const checkedSecond = readWeight(weightVal, 'Second weight') as number;
  const manualNote = manualWeightNote(weightSource, manualWeightReason);

  const existing = await prisma.weighbridgeTicket.findUnique({
    where: { id },
  });

  if (!existing) {
    throw new HttpError(404, 'Weighbridge ticket not found');
  }
  // Without this a double-click or a stale pending list re-completed a finished
  // ticket: net weight overwritten, the stock transfer posted a second time.
  if (existing.status !== 'PENDING_SECOND') {
    throw new HttpError(409, `Ticket #${existing.ticketNo} is already ${existing.status.toLowerCase().replace('_', ' ')} - it cannot take a second weight`);
  }
  if (existing.firstWeightKg == null) {
    throw new HttpError(409, `Ticket #${existing.ticketNo} has no first weight recorded`);
  }

  const secondWeightNum = checkedSecond;
  const firstWeight = existing.firstWeightKg;
  assertSecondWeightSane(firstWeight, secondWeightNum, existing.loadType, forceDirection === true);
  const tn = resolveTargetNet(req.body, existing.targetNetKg, firstWeight, secondWeightNum);
  const netWeight = tn.netKg;
  const finalParty = (partyName ? String(partyName).trim() : existing.partyName);
  const company = await prisma.companyProfile.findFirst({ select: { companyVehicles: true } });
  const isExempt = isVehicleExempt(existing.vehicleNumber, company?.companyVehicles) || /knm/i.test(existing.vehicleNumber) || (finalParty && /knm/i.test(finalParty));
  const finalBillType = isExempt ? 'FREE' : String(billType || existing.billType || 'CASH').toUpperCase();
  const finalAmount = await calculateTicketFee(netWeight, existing.vehicleNumber, finalBillType, finalParty);
  const transfer = resolveStorageTransfer(
    Object.prototype.hasOwnProperty.call(req.body, 'isStorageTransfer')
      ? isStorageTransfer
      : existing.isStorageTransfer,
    storageLocation ?? existing.storageLocation,
    material ?? existing.material,
  );
  const secondWeighedAt = new Date();

  await recordAutomaticTransfer({
    ...existing,
    material: material ? String(material).trim() : existing.material,
    netWeightKg: netWeight,
    isStorageTransfer: transfer.enabled,
    storageLocation: transfer.storageLocation,
    secondWeighedAt,
  });

  // Capture snapshots for the second weighment
  const [secondCam1PhotoUrl, secondCam2PhotoUrl] = await Promise.all([
    saveWeighbridgeSnapshot(existing.ticketNo, 1, snapCam1, true),
    saveWeighbridgeSnapshot(existing.ticketNo, 2, snapCam2, true),
  ]);

  const updated = await prisma.weighbridgeTicket.update({
    where: { id },
    data: {
      secondWeightKg: tn.secondKg,
      secondWeighedAt,
      netWeightKg: netWeight,
      targetNetKg: tn.target,
      actualSecondWeightKg: tn.actualSecondKg,
      actualNetWeightKg: tn.actualNetKg,
      status: 'COMPLETED',
      tripType: 'SECOND',
      billType: finalBillType,
      amount: finalAmount,
      paymentStatus: (isExempt || transfer.enabled) ? 'NOT_REQUIRED' : paymentStatusFor(finalAmount, finalBillType),
      paidAt: (isExempt || transfer.enabled) ? (existing.paidAt ?? secondWeighedAt) : existing.paidAt,
      paidAmount: (isExempt || transfer.enabled) ? 0 : existing.paidAmount,
      paymentReference: isExempt ? 'KNM_EXEMPT' : transfer.enabled ? 'INTERNAL_TRANSFER' : existing.paymentReference,
      paymentVerifiedBy: isExempt ? 'Auto-Exempt (KNM)' : transfer.enabled ? 'Auto-Exempt (Transfer)' : existing.paymentVerifiedBy,
      isStorageTransfer: transfer.enabled,
      storageLocation: transfer.storageLocation,
      transferDirection: transfer.transferDirection,
      partyName: transfer.enabled
        ? null
        : (partyName ? String(partyName).trim() : existing.partyName),
      ...(partyMobile ? { partyMobile: String(partyMobile).trim() } : {}),
      ...(material ? { material: String(material).trim() } : {}),
      ...(loadType ? { loadType: String(loadType).toUpperCase() } : {}),
      ...((remarks || manualNote)
        ? { remarks: joinRemarks(typeof remarks === 'string' ? remarks : existing.remarks, manualNote) }
        : {}),
      secondCam1PhotoUrl,
      secondCam2PhotoUrl,
    },
  });

  res.json(updated);

  // Auto-send WhatsApp Kata alert to internal members (fire-and-forget)
  notifyInternalKataCompleted(updated).catch((err: any) =>
    logger.warn('[weighbridge] Internal Kata WhatsApp alert failed:', err.message)
  );

  // Auto-queue print job for the completed ticket (fire-and-forget)
  prisma.printJob.create({
    data: {
      ticketId: updated.id,
      ticketNo: updated.ticketNo,
      requestedBy: 'AUTO',
      status: 'PENDING',
    },
  }).then(markPrintQueueChanged, (err: any) => logger.warn('[weighbridge] Auto-queue print job failed:', err.message));
}

/**
 * Correct a saved ticket from the Ticket Register. Weight corrections always
 * recompute net weight and the kata fee so the register, counter display and
 * printed slip cannot disagree.
 */
export async function updateTicketHandler(req: Request, res: Response) {
  const { id } = req.params;
  const existing = await prisma.weighbridgeTicket.findUnique({ where: { id } });
  if (!existing) throw new HttpError(404, 'Weighbridge ticket not found');

  const vehicleNumber = String(req.body.vehicleNumber ?? existing.vehicleNumber).trim().toUpperCase();
  if (!vehicleNumber) throw new HttpError(400, 'Vehicle number is required');

  const firstWeight = readWeight(
    Object.prototype.hasOwnProperty.call(req.body, 'firstWeightKg') ? req.body.firstWeightKg : existing.firstWeightKg,
    'First weight',
  );
  const secondWeight = readWeight(
    Object.prototype.hasOwnProperty.call(req.body, 'secondWeightKg') ? req.body.secondWeightKg : existing.secondWeightKg,
    'Second weight',
  );
  const tripType = String(req.body.tripType ?? existing.tripType).toUpperCase();
  const billType = String(req.body.billType ?? existing.billType).toUpperCase();
  const material = String(req.body.material ?? existing.material ?? '').trim();
  const transfer = resolveStorageTransfer(
    Object.prototype.hasOwnProperty.call(req.body, 'isStorageTransfer')
      ? req.body.isStorageTransfer
      : existing.isStorageTransfer,
    req.body.storageLocation ?? existing.storageLocation,
    material,
  );

  let netWeight: number | null = null;
  let status = existing.status;
  if (firstWeight != null && secondWeight != null) {
    netWeight = Math.abs(firstWeight - secondWeight);
    if (netWeight <= 0) throw new HttpError(400, 'First and second weights must be different');
    status = 'COMPLETED';
  } else if (tripType === 'SINGLE' && firstWeight != null) {
    netWeight = firstWeight;
    status = 'COMPLETED';
  } else {
    status = 'PENDING_SECOND';
  }

  const effectiveParty = transfer.enabled
    ? null
    : (String(req.body.partyName ?? existing.partyName ?? '').trim() || null);
  const company = await prisma.companyProfile.findFirst({ select: { companyVehicles: true } });
  const isExempt = isVehicleExempt(vehicleNumber, company?.companyVehicles) || /knm/i.test(vehicleNumber) || (effectiveParty && /knm/i.test(effectiveParty));
  const effectiveBillType = isExempt ? 'FREE' : billType;

  const amount = status === 'COMPLETED'
    ? await calculateTicketFee(netWeight, vehicleNumber, effectiveBillType, effectiveParty)
    : 0;

  const updated = await prisma.weighbridgeTicket.update({
    where: { id },
    data: {
      vehicleNumber,
      vehicleType: String(req.body.vehicleType ?? existing.vehicleType).toUpperCase(),
      tripType,
      partyName: effectiveParty,
      partyMobile: String(req.body.partyMobile ?? existing.partyMobile ?? '').trim() || null,
      material: material || null,
      loadType: String(req.body.loadType ?? existing.loadType).toUpperCase(),
      billType: effectiveBillType,
      isStorageTransfer: transfer.enabled,
      storageLocation: transfer.storageLocation,
      transferDirection: transfer.transferDirection,
      firstWeightKg: firstWeight,
      secondWeightKg: secondWeight,
      netWeightKg: netWeight,
      amount,
      paymentStatus: status !== 'COMPLETED'
        ? 'NOT_REQUIRED'
        : (isExempt || transfer.enabled)
          ? 'NOT_REQUIRED'
          : existing.paymentStatus === 'PAID' && amount > 0
            ? 'PAID'
            : paymentStatusFor(amount, effectiveBillType),
      paidAt: (status === 'COMPLETED' && (isExempt || transfer.enabled))
        ? (existing.paidAt ?? new Date())
        : existing.paidAt,
      paidAmount: (status === 'COMPLETED' && (isExempt || transfer.enabled))
        ? 0
        : existing.paidAmount,
      paymentReference: (status === 'COMPLETED' && isExempt)
        ? 'KNM_EXEMPT'
        : (status === 'COMPLETED' && transfer.enabled)
          ? 'INTERNAL_TRANSFER'
          : existing.paymentReference,
      paymentVerifiedBy: (status === 'COMPLETED' && isExempt)
        ? 'Auto-Exempt (KNM)'
        : (status === 'COMPLETED' && transfer.enabled)
          ? 'Auto-Exempt (Transfer)'
          : existing.paymentVerifiedBy,
      status,
      firstWeighedAt: firstWeight != null ? (existing.firstWeighedAt ?? new Date()) : null,
      secondWeighedAt: secondWeight != null ? (existing.secondWeighedAt ?? new Date()) : null,
      remarks: String(req.body.remarks ?? existing.remarks ?? '').trim() || null,
    },
  });

  if (updated.secondWeightKg != null) {
    // Auto-send updated WhatsApp Kata alert to internal members (fire-and-forget)
    notifyInternalKataCompleted(updated, { isUpdate: true }).catch((err: any) =>
      logger.warn('[weighbridge] Internal Kata WhatsApp alert (edit) failed:', err.message)
    );
  }

  res.json(updated);
}

/** Remind both the driver (Telugu template 2nd_weight_remainder) and Hamali Team (Hindi template hamali_remainder) that this vehicle is awaiting its second weight. */
export async function remindSecondWeightHandler(req: Request, res: Response) {
  const ticket = await prisma.weighbridgeTicket.findUnique({ where: { id: req.params.id } });
  if (!ticket) throw new HttpError(404, 'Weighbridge ticket not found');
  if (ticket.status !== 'PENDING_SECOND') throw new HttpError(400, 'This ticket is no longer awaiting second weight');

  const hamali = await prisma.party.findFirst({ where: { type: 'HAMALI_TEAM' }, select: { name: true, phone: true, phone2: true } });
  const company = await prisma.companyProfile.findFirst({ select: { companyVehicles: true } });
  const companyDriver = findCompanyVehicle(ticket.vehicleNumber, company?.companyVehicles);
  const driverName = companyDriver?.driverName || ticket.partyName || 'డ్రైవర్ గారు';
  const location = ticket.storageLocation || ticket.material || 'RVP ప్లాంట్';

  const sendPromises: Promise<{ ok: boolean; skipped?: boolean; error?: string }>[] = [];

  // 1. Driver reminder in Telugu (template 2nd_weight_remainder, ID 33509)
  if (ticket.partyMobile) {
    sendPromises.push(sendDriverSecondWeightReminder({
      to: ticket.partyMobile,
      driverName,
      vehicleNumber: ticket.vehicleNumber,
      location,
      ticketId: ticket.id,
    }));
  }

  // 2. Hamali reminder in Hindi (template hamali_remainder, ID 33510)
  const hamaliPhones = [hamali?.phone, hamali?.phone2].filter(Boolean) as string[];
  for (const phone of hamaliPhones) {
    sendPromises.push(sendHamaliSecondWeightReminder({
      to: phone,
      hamaliName: hamali?.name || 'हमाली टीम',
      vehicleNumber: ticket.vehicleNumber,
      ticketId: ticket.id,
    }));
  }

  if (sendPromises.length === 0) {
    throw new HttpError(400, 'Add the driver mobile or Hamali Team phone number before sending a reminder');
  }

  const results = await Promise.all(sendPromises);
  const sent = results.filter((result) => result.ok).length;
  if (sent > 0) {
    await prisma.weighbridgeTicket.update({ where: { id: ticket.id }, data: { secondWeightReminderSentAt: new Date() } });
  }
  res.json({ sent, attempted: sendPromises.length, results });
}

/** Verify counter payment, persist its audit trail, and WhatsApp the signed Kata slip to the driver with photo. */
export async function verifyTicketPaymentHandler(req: Request, res: Response) {
  const ticket = await prisma.weighbridgeTicket.findUnique({ where: { id: req.params.id } });
  if (!ticket) throw new HttpError(404, 'Weighbridge ticket not found');
  if (ticket.status !== 'COMPLETED') throw new HttpError(400, 'Complete the second weight before verifying payment');
  if (ticket.paymentStatus === 'PAID') throw new HttpError(400, 'Payment is already verified');

  const due = Number(ticket.amount || 0);
  const received = req.body.amount == null ? due : Number(req.body.amount);
  if (!Number.isFinite(received) || received < 0) throw new HttpError(400, 'Payment amount must be zero or greater');
  if (due > 0 && received !== due) throw new HttpError(400, `Payment must match the Kata charge of Rs. ${due}`);

  const paidAt = new Date();
  const user = (req as any).user;

  const rawMobile = req.body.driverMobile ?? req.body.partyMobile;
  const cleanedMobile = rawMobile ? clean10DigitPhone(rawMobile) : '';

  const company = await prisma.companyProfile.findFirst({ select: { companyVehicles: true } });
  const isKnm = isVehicleExempt(ticket.vehicleNumber, company?.companyVehicles) ||
    /knm/i.test(ticket.vehicleNumber) ||
    (ticket.partyName ? /knm/i.test(ticket.partyName) : false);

  const isTransfer = Boolean(
    ticket.isStorageTransfer ||
    ticket.storageLocation ||
    ticket.transferDirection ||
    (ticket.partyName && (ticket.partyName.includes('→') || ticket.partyName.includes('->') || /cold|storage|godown/i.test(ticket.partyName)))
  );

  // 1. KNM Company Vehicles: Automatically marked as EXEMPT, NO WhatsApp message sent
  if (isKnm) {
    const updated = await prisma.weighbridgeTicket.update({
      where: { id: ticket.id },
      data: {
        paymentStatus: 'NOT_REQUIRED',
        paidAmount: 0,
        paidAt,
        paymentVerifiedBy: user?.name || user?.email || 'Kata Operator',
        paymentReference: 'KNM_EXEMPT',
        ...(cleanedMobile ? { partyMobile: cleanedMobile } : {}),
      },
    });
    return res.json({
      ticket: updated,
      whatsapp: {
        ok: false,
        skipped: true,
        error: 'KNM company vehicle automatically marked as exempt; no WhatsApp release message sent.',
      },
    });
  }

  // 2. Storage Transfers: Automatically marked as EXEMPT, NO WhatsApp message sent
  if (isTransfer) {
    const updated = await prisma.weighbridgeTicket.update({
      where: { id: ticket.id },
      data: {
        paymentStatus: 'NOT_REQUIRED',
        paidAmount: 0,
        paidAt,
        paymentVerifiedBy: user?.name || user?.email || 'Kata Operator',
        paymentReference: 'INTERNAL_TRANSFER',
        ...(cleanedMobile ? { partyMobile: cleanedMobile } : {}),
      },
    });
    return res.json({
      ticket: updated,
      whatsapp: {
        ok: false,
        skipped: true,
        error: 'Storage transfer is exempt; no WhatsApp release message sent.',
      },
    });
  }

  // 3. Inward Purchases from outside suppliers
  let updated = await prisma.weighbridgeTicket.update({
    where: { id: ticket.id },
    data: {
      paymentStatus: due > 0 ? 'PAID' : 'NOT_REQUIRED',
      paidAmount: received,
      paidAt,
      paymentVerifiedBy: user?.name || user?.email || 'Kata Operator',
      paymentReference: String(req.body.reference || (due > 0 ? 'CASH' : 'FREE')).trim().slice(0, 100),
      ...(cleanedMobile ? { partyMobile: cleanedMobile } : {}),
    },
  });

  // Ensure release slip is only for purchases / inward items (not outward sales)
  let isBuyerParty = false;
  if (ticket.partyName) {
    const partyRow = await prisma.party.findFirst({ where: { name: ticket.partyName.trim() }, select: { type: true } });
    if (partyRow?.type === 'BUYER') isBuyerParty = true;
  }
  const isPurchase = !isBuyerParty;

  const shouldSendWhatsapp = req.body.sendWhatsapp !== false && isPurchase;
  const chosenLang = ((req.body.language || 'TE') as string).toUpperCase() as WaLanguage;

  let whatsapp: { ok: boolean; skipped?: boolean; error?: string } = {
    ok: false,
    skipped: true,
    error: !isPurchase ? 'Release slip is only for inward purchases; no WhatsApp sent.' : 'WhatsApp delivery not requested',
  };

  if (shouldSendWhatsapp) {
    const targetMobile = updated.partyMobile || cleanedMobile;
    if (!targetMobile) {
      whatsapp = { ok: false, skipped: true, error: 'Driver mobile is missing' };
    } else {
      const driver = findCompanyVehicle(updated.vehicleNumber, company?.companyVehicles);
      const token = weighbridgeSlipToken(updated.id, updated.paidAt, updated.createdAt) ?? '';
      const apiBase = (process.env.PUBLIC_API_BASE_URL || 'https://rvp-server.onrender.com/api').replace(/\/$/, '');
      const url = `${apiBase}/weighbridge/tickets/${updated.id}/slip.pdf?token=${token}&_t=${Date.now()}`;

      // Upload client-rendered slip image if provided
      let slipImageUrl = updated.slipImageUrl;
      if (req.body.slipImage && typeof req.body.slipImage === 'string' && req.body.slipImage.startsWith('data:image/')) {
        try {
          const base64Data = req.body.slipImage.split(',')[1];
          if (base64Data) {
            const buf = Buffer.from(base64Data, 'base64');
            slipImageUrl = await uploadBufferToStorage(buf, 'image/jpeg', '.jpg');
            updated = await prisma.weighbridgeTicket.update({ where: { id: updated.id }, data: { slipImageUrl } });
          }
        } catch (err) {
          logger.warn('[weighbridge] failed to upload client slipImage:', err);
        }
      }

      // Official Stamped Kata Slip image URL (NEVER raw CCTV photo)
      const photoUrl = slipImageUrl || `${apiBase}/weighbridge/tickets/${updated.id}/slip.jpg?token=${token}&_t=${Date.now()}`;

      whatsapp = await sendWeighbridgePaidSlip({
        to: targetMobile,
        driverName: driver?.driverName || updated.partyName || 'Driver ji',
        ticketId: updated.id,
        ticketNo: updated.ticketNo,
        vehicleNumber: updated.vehicleNumber,
        netWeightKg: updated.netWeightKg || 0,
        amount: received,
        slipUrl: url,
        firstWeightKg: updated.firstWeightKg,
        secondWeightKg: updated.secondWeightKg,
        location: updated.partyName || updated.storageLocation || MILL_LOCATION,
        imageUrl: photoUrl,
        language: chosenLang,
      });
      if (whatsapp.ok) {
        updated = await prisma.weighbridgeTicket.update({ where: { id: updated.id }, data: { slipWhatsappSentAt: new Date() } });
      }
    }
  }
  res.json({ ticket: updated, whatsapp });
}

/** Send or resend the completed signed Kata slip with photo to the driver via WhatsApp. */
export async function sendTicketSlipWhatsappHandler(req: Request, res: Response) {
  const ticket = await prisma.weighbridgeTicket.findUnique({ where: { id: req.params.id } });
  if (!ticket) throw new HttpError(404, 'Weighbridge ticket not found');
  if (ticket.status !== 'COMPLETED') throw new HttpError(400, 'Complete the weighment before sending the Kata slip');

  const company = await prisma.companyProfile.findFirst({ select: { companyVehicles: true } });
  const isKnm = isVehicleExempt(ticket.vehicleNumber, company?.companyVehicles) ||
    /knm/i.test(ticket.vehicleNumber) ||
    (ticket.partyName ? /knm/i.test(ticket.partyName) : false);

  const isTransfer = Boolean(
    ticket.isStorageTransfer ||
    ticket.storageLocation ||
    ticket.transferDirection ||
    (ticket.partyName && (ticket.partyName.includes('→') || ticket.partyName.includes('->') || /cold|storage|godown/i.test(ticket.partyName)))
  );

  if (isKnm) {
    throw new HttpError(400, 'KNM company vehicles are exempt; WhatsApp slip is not sent for company vehicles');
  }
  if (isTransfer) {
    throw new HttpError(400, 'Internal storage transfers are exempt; WhatsApp slip is only for inward purchases');
  }

  let isBuyerParty = false;
  if (ticket.partyName) {
    const partyRow = await prisma.party.findFirst({ where: { name: ticket.partyName.trim() }, select: { type: true } });
    if (partyRow?.type === 'BUYER') isBuyerParty = true;
  }
  if (isBuyerParty) {
    throw new HttpError(400, 'Release slip via WhatsApp is only for inward purchases (not outward sales)');
  }

  const rawMobile = req.body.driverMobile ?? req.body.partyMobile;
  const cleanedMobile = rawMobile ? clean10DigitPhone(rawMobile) : '';
  const targetMobile = cleanedMobile || ticket.partyMobile;

  if (!targetMobile) {
    throw new HttpError(400, 'Driver / party mobile number is missing on this ticket');
  }

  // If a new valid mobile was entered, persist it to the ticket
  if (cleanedMobile && cleanedMobile !== ticket.partyMobile) {
    await prisma.weighbridgeTicket.update({
      where: { id: ticket.id },
      data: { partyMobile: cleanedMobile },
    });
  }

  // Upload client-rendered slip image if provided
  let slipImageUrl = ticket.slipImageUrl;
  if (req.body.slipImage && typeof req.body.slipImage === 'string' && req.body.slipImage.startsWith('data:image/')) {
    try {
      const base64Data = req.body.slipImage.split(',')[1];
      if (base64Data) {
        const buf = Buffer.from(base64Data, 'base64');
        slipImageUrl = await uploadBufferToStorage(buf, 'image/jpeg', '.jpg');
        await prisma.weighbridgeTicket.update({ where: { id: ticket.id }, data: { slipImageUrl } });
      }
    } catch (err) {
      logger.warn('[weighbridge] failed to upload client slipImage:', err);
    }
  }

  const chosenLang = ((req.body.language || 'TE') as string).toUpperCase() as WaLanguage;
  const driver = findCompanyVehicle(ticket.vehicleNumber, company?.companyVehicles);
  const token = weighbridgeSlipToken(ticket.id, ticket.paidAt, ticket.createdAt) ?? '';
  const apiBase = (process.env.PUBLIC_API_BASE_URL || 'https://rvp-server.onrender.com/api').replace(/\/$/, '');
  const slipUrl = `${apiBase}/weighbridge/tickets/${ticket.id}/slip.pdf?token=${token}&_t=${Date.now()}`;
  
  // Official Stamped Kata Slip image URL (NEVER raw CCTV photo)
  const photoUrl = slipImageUrl || `${apiBase}/weighbridge/tickets/${ticket.id}/slip.jpg?token=${token}&_t=${Date.now()}`;

  const whatsapp = await sendWeighbridgePaidSlip({
    to: targetMobile,
    driverName: driver?.driverName || ticket.partyName || 'Driver ji',
    ticketId: ticket.id,
    ticketNo: ticket.ticketNo,
    vehicleNumber: ticket.vehicleNumber,
    netWeightKg: ticket.netWeightKg || 0,
    amount: Number(ticket.paidAmount || ticket.amount || 0),
    slipUrl,
    firstWeightKg: ticket.firstWeightKg,
    secondWeightKg: ticket.secondWeightKg,
    location: ticket.partyName || ticket.storageLocation || MILL_LOCATION,
    imageUrl: photoUrl,
    language: chosenLang,
  });

  if (whatsapp.ok) {
    await prisma.weighbridgeTicket.update({ where: { id: ticket.id }, data: { slipWhatsappSentAt: new Date() } });
  }

  res.json({ ok: whatsapp.ok, whatsapp });
}

function assertSlipLink(req: Request, ticket: { id: string; paidAt: Date | null; createdAt: Date }): void {
  const result = checkWeighbridgeSlipToken(req.query.token, ticket);
  if (result === 'expired') throw new HttpError(410, 'This slip link has expired. Ask RVP Industries for a new one.');
  if (result !== 'ok') throw new HttpError(403, 'Invalid slip link');
}

/** Public, unguessable document URL consumed by WhatsApp's media fetcher. */
export async function downloadSignedWeighbridgeSlipHandler(req: Request, res: Response) {
  const ticket = await prisma.weighbridgeTicket.findUnique({ where: { id: req.params.id } });
  if (!ticket || !ticket.paidAt) throw new HttpError(404, 'Signed Kata slip not found');
  assertSlipLink(req, ticket);
  const company = await prisma.companyProfile.findFirst({ select: { name: true, address: true, gstin: true, contact: true } });
  const pdf = await renderWeighbridgeSlipPdf(ticket, company || { name: 'RVP INDUSTRIES', address: null, gstin: null, contact: null });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="Kata-Slip-${String(ticket.ticketNo).padStart(2, '0')}.pdf"`);
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.send(pdf);
}

/** Public, unguessable JPEG image URL of the signed Kata certificate for WhatsApp image header. */
export async function downloadSignedWeighbridgeSlipImageHandler(req: Request, res: Response) {
  const ticket = await prisma.weighbridgeTicket.findUnique({ where: { id: req.params.id } });
  if (!ticket) throw new HttpError(404, 'Signed Kata slip not found');
  assertSlipLink(req, ticket);

  const jpegBuffer = await generateWeighbridgeSlipJpeg(ticket);
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Content-Disposition', `inline; filename="Kata-Slip-${String(ticket.ticketNo).padStart(2, '0')}.jpg"`);
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.send(jpegBuffer);
}

/**
 * Serve locally stored weighbridge snapshot files.
 */
export async function getStoredSnapshotHandler(req: Request, res: Response) {
  const { filename } = req.params;
  const filePath = getLocalSnapshotPath(filename);
  if (!filePath) {
    res.status(404).send('Snapshot not found');
    return;
  }
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.sendFile(filePath);
}

/**
 * Cancel a ticket.
 */
export async function cancelTicketHandler(req: Request, res: Response) {
  const { id } = req.params;

  const updated = await prisma.weighbridgeTicket.update({
    where: { id },
    data: { status: 'CANCELLED' },
  });

  res.json(updated);
}

/** Permanently remove a register entry and its queued print jobs. */
export async function deleteTicketHandler(req: Request, res: Response) {
  const { id } = req.params;
  const existing = await prisma.weighbridgeTicket.findUnique({ where: { id }, select: { id: true } });
  if (!existing) throw new HttpError(404, 'Weighbridge ticket not found');

  const [stockTransfer, huskTransfer, byproductTransfer] = await Promise.all([
    prisma.stockTransfer.findUnique({ where: { weighbridgeTicketId: id }, select: { id: true } }),
    prisma.huskTransfer.findUnique({ where: { weighbridgeTicketId: id }, select: { id: true } }),
    prisma.shellTransfer.findUnique({ where: { weighbridgeTicketId: id }, select: { id: true } }),
  ]);
  if (stockTransfer || huskTransfer || byproductTransfer) {
    throw new HttpError(409, 'Reverse the linked automatic transfer before deleting this Kata ticket');
  }

  await prisma.$transaction([
    prisma.printJob.deleteMany({ where: { ticketId: id } }),
    prisma.weighbridgeTicket.delete({ where: { id } }),
  ]);
  res.status(204).send();
}

/**
 * Stream live continuous MJPEG video from CP PLUS CCTV camera.
 */
export async function streamCctvHandler(req: Request, res: Response) {
  const camNum = req.query.cam === '2' ? 2 : 1;
  markViewerInterest(camNum);
  await streamCameraMjpeg(camNum, res);
}

/**
 * Capture single high-res JPEG snapshot from CP PLUS CCTV camera.
 */
export async function snapshotCctvHandler(req: Request, res: Response) {
  const camNum = req.query.cam === '2' ? 2 : 1;
  markViewerInterest(camNum);
  try {
    const frame = await getCameraSnapshotWithMeta(camNum);
    // `preview=lg` for the expanded dialog, `preview=sm` (or the older
    // `preview=1`) for the grid thumbnails. Anything else - ticket capture,
    // the slip modal - gets the untouched full-resolution frame.
    const previewParam = String(req.query.preview ?? '');
    const previewVariant =
      previewParam === 'lg' ? 'lg' : previewParam === 'sm' || previewParam === '1' ? 'sm' : null;
    const image = previewVariant
      ? await getCameraPreview(camNum, frame.buffer, previewVariant)
      : frame.buffer;
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', 'X-Frame-Timestamp, X-Frame-Source');
    res.setHeader('X-Frame-Timestamp', String(frame.timestamp));
    res.setHeader('X-Frame-Source', frame.source);
    res.send(image);
  } catch (err: any) {
    res.status(502).json({ error: err.message || 'Snapshot failed' });
  }
}

/**
 * Ingest live CCTV camera frame broadcast from Kata Cabin bridge.
 */
export async function broadcastCctvHandler(req: Request, res: Response) {
  if (!isTrustedCameraBridge(req)) {
    throw new HttpError(401, 'Untrusted CCTV bridge');
  }
  // A current bridge posts the JPEG as raw bytes (Content-Type: image/jpeg,
  // camera in `?cam=`), which this process holds exactly once. An older bridge
  // still posts base64 inside JSON, held as text, parsed object and decoded
  // bytes - accepted until every cabin PC runs the new bridge.
  let camNum: 1 | 2;
  let buf: Buffer;
  if (Buffer.isBuffer(req.body)) {
    camNum = String(req.query.cam) === '2' ? 2 : 1;
    buf = req.body;
  } else {
    const { cam, image } = req.body ?? {};
    camNum = cam === 2 || cam === '2' ? 2 : 1;
    if (!image || typeof image !== 'string') {
      throw new HttpError(400, 'Base64 image string is required');
    }
    buf = Buffer.from(image.replace(/^data:image\/\w+;base64,/, ''), 'base64');
  }
  if (buf.length < 200) {
    throw new HttpError(400, 'Invalid image buffer size');
  }

  setCameraBroadcast(camNum, buf);

  // Tell the bridge how fast to keep sending. This response is the only channel
  // we have back to it, so the directive rides along with every upload. It is
  // advisory: a bridge that ignores it just keeps its configured interval.
  const directive = getRelayDirective(camNum);

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.json({
    success: true,
    cam: camNum,
    size: buf.length,
    timestamp: Date.now(),
    relay: directive,
  });
}

/**
 * Diagnostic status endpoint for cameras & bridge health.
 */
export async function getCctvStatusHandler(_req: Request, res: Response) {
  // Deliberately NOT a viewer signal any more. The Weighbridge screen polls
  // this all day, and treating that as "watching" kept both cameras uploading
  // every second for as long as the screen was open. A lorry on the scale now
  // turns the relay on for ticket photos - see lib/cctvRelayDemand.ts.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.json(getCctvStatus());
}

/**
 * The bridge's "should I be sending pictures?" check.
 *
 * Asked by cctv-bridge.mjs while it is idle, in place of uploading a picture
 * just to hear the answer. With `?wait=<seconds>` the answer is held until a
 * lorry arrives or the wait runs out, so an idle day costs two small replies a
 * minute and the cameras still start at once. A bridge that does not send
 * `wait` is answered immediately, as before.
 */
export async function getCctvDemandHandler(req: Request, res: Response) {
  if (!isTrustedCameraBridge(req)) {
    throw new HttpError(401, 'Untrusted CCTV bridge');
  }
  markBridgeSeen();
  const waitMs = Math.min(Math.max(Number(req.query.wait) || 0, 0) * 1000, DEMAND_MAX_WAIT_MS);
  if (waitMs > 0) {
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    await waitForRelayWanted(waitMs, gone.signal);
    if (gone.signal.aborted) return;
    markBridgeSeen();
  }
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.json({ cams: { 1: getRelayDirective(1), 2: getRelayDirective(2) } });
}

/**
 * Get instant snapshot of current scale weight from COM port.
 */
export async function getLiveScaleHandler(_req: Request, res: Response) {
  const { getServerScaleService } = await import('../lib/serverScaleService.js');
  const service = getServerScaleService();
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.json(service.getReading());
}

/**
 * Server-Sent Events (SSE) stream for sub-50ms real-time live weight broadcasting.
 */
export async function streamLiveScaleHandler(req: Request, res: Response) {
  const { getServerScaleService } = await import('../lib/serverScaleService.js');
  const service = getServerScaleService();

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  });

  const unsubscribe = service.subscribe((reading) => {
    res.write(`data: ${JSON.stringify(reading)}\n\n`);
  });

  // Keep transport liveness separate from sensor freshness. An idle scale
  // should not cause every connected browser to fall back to HTTP polling.
  const heartbeat = setInterval(() => {
    res.write('event: heartbeat\ndata: {}\n\n');
  }, 2000);

  req.on('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
}

/**
 * List all available COM serial ports on Windows machine.
 */
export async function listScalePortsHandler(_req: Request, res: Response) {
  const { getServerScaleService } = await import('../lib/serverScaleService.js');
  const service = getServerScaleService();
  const ports = await service.listPorts();
  res.json({
    activePort: service.getPortName(),
    activeBaudRate: service.getBaudRate(),
    reading: service.getReading(),
    ports,
  });
}

/**
 * Dynamically reconfigure COM port or baud rate.
 */
export async function configScalePortHandler(req: Request, res: Response) {
  const { port, baudRate } = req.body;
  if (!port) {
    throw new HttpError(400, 'Port name is required (e.g. COM4)');
  }
  if (!/^(COM\d{1,3}|\/dev\/[\w./-]{1,60})$/i.test(String(port).trim())) {
    throw new HttpError(400, 'That is not a valid port name (e.g. COM4)');
  }
  if (baudRate && !(Number(baudRate) >= 110 && Number(baudRate) <= 921600)) {
    throw new HttpError(400, 'That is not a valid scale speed');
  }
  const { getServerScaleService } = await import('../lib/serverScaleService.js');
  const service = getServerScaleService();
  await service.setConfig(String(port).trim(), baudRate ? Number(baudRate) : undefined);
  res.json({ success: true, reading: service.getReading() });
}

const SCALE_FAULTS = ['NO DLC', 'NO DLS', 'OVERLOAD', 'SCALE ERROR'] as const;
function parseFault(value: unknown): (typeof SCALE_FAULTS)[number] | null {
  return SCALE_FAULTS.find((f) => f === value) ?? null;
}

/**
 * Broadcast live scale weight pushed from a terminal (e.g. Kata Cabin via Web Serial).
 */
export async function broadcastScaleReadingHandler(req: Request, res: Response) {
  const { liveWeight, isStable, rawText, port, isConnected, error, fault } = req.body;
  const { getServerScaleService } = await import('../lib/serverScaleService.js');
  const service = getServerScaleService();

  if (isConnected === false) {
    service.reportClientDisconnect(error);
    noteScaleOffline();
  } else {
    // A lorry driving onto the scale is what switches the cameras on.
    noteScaleWeight(Number(liveWeight));
    service.updateClientReading({
      liveWeight: Number(liveWeight),
      isStable: !!isStable,
      rawText: rawText ? String(rawText) : undefined,
      port: port ? String(port) : undefined,
      error: error ? String(error) : undefined,
      // Present (null or a label) from current terminals; absent from older ones.
      fault: 'fault' in (req.body ?? {}) ? parseFault(fault) : undefined,
    });
  }

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  // No reading echoed back: the cabin sent it, and this reply goes out all day.
  res.json({ success: true });
}

// =====================================================================
// Print Queue Handlers (for Remote Cabin Printing)
// =====================================================================

/**
 * Queue a ticket for printing on the cabin printer.
 */
export async function queuePrintJobHandler(req: Request, res: Response) {
  if (!isTrustedCameraBridge(req) && !(req as any).user) {
    throw new HttpError(401, 'Unauthorized');
  }

  const { ticketId, ticketNo } = req.body;
  if (!ticketId || !ticketNo) {
    throw new HttpError(400, 'ticketId and ticketNo are required');
  }

  const user = (req as any).user;
  const requestedBy = req.body.requestedBy || user?.name || (isTrustedCameraBridge(req) ? 'CABIN_BRIDGE' : 'REMOTE');

  const job = await prisma.printJob.create({
    data: {
      ticketId: String(ticketId),
      ticketNo: Number(ticketNo),
      requestedBy,
      status: 'PENDING',
    },
  });

  markPrintQueueChanged();

  res.status(201).json(job);
}

let lastPrintAgentPollAt: number | null = null;
let lastPrintAgentPrinter: string | null = null;
let lastPrintAgentReady: boolean | null = null;
let lastPrintAgentError: string | null = null;

function decodePrintAgentHeader(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return decodeURIComponent(value).slice(0, 500);
  } catch {
    return value.slice(0, 500);
  }
}

/**
 * Fetch pending print jobs for the cabin agent to process.
 * The agent polls this endpoint every few seconds.
 */
export async function getPendingPrintJobsHandler(req: Request, res: Response) {
  if (!isTrustedCameraBridge(req) && !(req as any).user) {
    throw new HttpError(401, 'Unauthorized print agent');
  }

  if (isTrustedCameraBridge(req)) {
    lastPrintAgentPollAt = Date.now();
    lastPrintAgentPrinter = decodePrintAgentHeader(req.get('X-Print-Agent-Printer'));
    const readyHeader = req.get('X-Print-Agent-Ready');
    lastPrintAgentReady = readyHeader == null ? null : readyHeader === 'true';
    lastPrintAgentError = decodePrintAgentHeader(req.get('X-Print-Agent-Error'));
  }

  const jobs = await loadPendingPrintJobs(() => prisma.printJob.findMany({
    where: { status: 'PENDING' },
    orderBy: { createdAt: 'asc' },
    take: 10,
  }));

  // For each job, also fetch the full ticket data so the agent can print it
  const enriched = await Promise.all(
    jobs.map(async (job) => {
      const ticket = await prisma.weighbridgeTicket.findUnique({
        where: { id: job.ticketId },
      });
      return { ...job, ticket };
    })
  );

  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.json(enriched);
}

/**
 * Cabin agent marks a print job as completed or failed.
 */
export async function completePrintJobHandler(req: Request, res: Response) {
  if (!isTrustedCameraBridge(req) && !(req as any).user) {
    throw new HttpError(401, 'Unauthorized print agent');
  }

  const { id } = req.params;
  const { status, error } = req.body;

  if (!['COMPLETED', 'FAILED'].includes(status)) {
    throw new HttpError(400, 'status must be COMPLETED or FAILED');
  }

  const updated = await prisma.printJob.update({
    where: { id },
    data: {
      status,
      completedAt: new Date(),
      error: error || null,
    },
  });
  markPrintQueueChanged();

  res.json(updated);
}

/**
 * Check cabin print agent health (has it polled recently?)
 */
export async function getPrintAgentStatusHandler(_req: Request, res: Response) {
  // Find the most recently completed print job
  const lastCompleted = await prisma.printJob.findFirst({
    where: { status: { in: ['COMPLETED', 'FAILED'] } },
    orderBy: { completedAt: 'desc' },
    select: { completedAt: true, status: true, ticketNo: true },
  });

  // Count pending jobs
  const pendingCount = await prisma.printJob.count({
    where: { status: 'PENDING' },
  });

  const isPollingRecently = lastPrintAgentPollAt != null && Date.now() - lastPrintAgentPollAt < 30_000;
  res.json({
    lastActivity: lastCompleted?.completedAt || (lastPrintAgentPollAt ? new Date(lastPrintAgentPollAt) : null),
    lastTicketNo: lastCompleted?.ticketNo || null,
    lastStatus: lastCompleted?.status || null,
    pendingCount,
    // A historical completion must not make a stopped agent look online.
    agentOnline: isPollingRecently,
    printerName: isPollingRecently ? lastPrintAgentPrinter : null,
    printerReady: isPollingRecently ? lastPrintAgentReady : false,
    printerError: isPollingRecently ? lastPrintAgentError : 'Cabin print agent is offline.',
  });
}

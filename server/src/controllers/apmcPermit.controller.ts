import type { Request, Response } from 'express';
import type { ApmcPermit } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { HttpError } from '../lib/httpError.js';
import { gstStateName } from '../lib/gstStates.js';
import { formatIstDateTime } from '../lib/istDate.js';
import { readStoredFile } from '../lib/storageRead.js';
import { uploadBufferToStorage } from '../lib/upload.js';
import { apmcHelperKey } from '../middleware/apmcHelperAuth.js';
import { recordAudit } from '../services/audit.service.js';
import { sendCutBillAfterPermit } from './cutBill.controller.js';
import { logger } from '../lib/logger.js';
import { whatsappService } from '../services/whatsapp.service.js';
import {
  ACTIVE_STATUSES,
  DUPLICATE_WINDOW_HOURS,
  SOURCE_STATES,
  VEHICLE_RE,
  VEHICLE_TYPES,
  appendLog,
  expireStaleJobs,
  helperStatus,
  mobile10,
  noteHelper,
  partyState,
  plainName,
  waitForJob,
  wakeHelper,
} from '../services/apmcPermit.service.js';

// ─────────────────────────────────────────────────────────────────────────────
// APMC Permit: the market committee's primary permit for a lorry of tamarind
// seed coming IN from outside Andhra Pradesh. The screen queues a job here;
// apmc-helper/ (in India, the only place the portal answers) makes the portal
// Purchase Order and permit and sends back the number and PDF.
//
// Suppliers inside AP are refused: the portal charges them a 1% market fee and
// that payment step has never been recorded, so it is not guessed at.
// ─────────────────────────────────────────────────────────────────────────────

const isActive = (p: { status: string }) => ACTIVE_STATUSES.includes(p.status);

/** A row as the screen sees it: no CAPTCHA answer, no storage link. */
function view(p: ApmcPermit) {
  const { captchaAnswer: _answer, captchaImage, pdfUrl, logs, ...rest } = p;
  return {
    ...rest,
    hasPdf: !!pdfUrl,
    ...(isActive(p) ? { logs, captchaImage: p.status === 'CAPTCHA' ? captchaImage : null } : {}),
  };
}

/** The signed-in person's name. Not every token carries it, so ask the database. */
async function who(req: Request): Promise<string> {
  if (req.user?.name) return req.user.name;
  const u = await prisma.user.findUnique({ where: { id: req.user!.userId }, select: { name: true } });
  return u?.name ?? 'Unknown';
}

async function findPermit(id: string) {
  const p = await prisma.apmcPermit.findUnique({ where: { id } });
  if (!p) throw new HttpError(404, 'Permit not found');
  return p;
}

function assertHelperReady() {
  if (!apmcHelperKey()) throw new HttpError(503, 'The APMC helper is not set up yet (APMC_HELPER_KEY is missing on the server).');
  if (!helperStatus().helperOnline) {
    throw new HttpError(409, 'The APMC helper on the India server is not running. Try again in a minute.');
  }
}

/* ---------------------------------------------------------- ERP screen --- */

export async function listPermits(_req: Request, res: Response) {
  const rows = await prisma.apmcPermit.findMany({
    where: { kind: 'PERMIT' },
    orderBy: { createdAt: 'desc' },
    take: 500,
    omit: { logs: true, captchaImage: true, captchaAnswer: true },
  });
  res.json(rows.map((p) => view({ ...p, logs: null, captchaImage: null, captchaAnswer: null })));
}

export async function permitStatus(_req: Request, res: Response) {
  await expireStaleJobs();
  const active = await prisma.apmcPermit.findMany({
    where: { status: { in: ACTIVE_STATUSES } },
    orderBy: { updatedAt: 'asc' },
    take: 20,
  });
  // The one being worked on comes first, then whatever is waiting behind it.
  active.sort((a, b) => Number(a.status === 'QUEUED') - Number(b.status === 'QUEUED'));
  const lastLogin = await prisma.apmcPermit.findFirst({
    where: { kind: 'LOGIN', createdAt: { gte: new Date(Date.now() - 15 * 60_000) } },
    orderBy: { createdAt: 'desc' },
    select: { status: true, error: true },
  });
  res.json({ ...helperStatus(), keySet: !!apmcHelperKey(), active: active.map(view), lastLogin });
}

/** Purchase orders still on the way, with whatever the ERP knows of their lorry. */
export async function permitSources(_req: Request, res: Response) {
  const [orders, last] = await Promise.all([
    prisma.purchaseOrder.findMany({
      where: { status: 'PENDING' },
      orderBy: { poDate: 'desc' },
      take: 300,
      select: {
        id: true,
        poNumber: true,
        poDate: true,
        tonnageKg: true,
        pricePerKg: true,
        party: { select: { name: true, city: true, state: true, gstin: true } },
        inboundBookings: {
          where: { direction: 'INBOUND', status: { in: ['WAITING', 'CONFIRMED'] } },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { lorryNumber: true, driverName: true, driverPhone: true, fromPlace: true, tonnageKg: true },
        },
      },
    }),
    prisma.apmcPermit.findFirst({
      where: { kind: 'PERMIT', transporterName: { not: null } },
      orderBy: { createdAt: 'desc' },
      select: { transporterName: true, transporterMobile: true, destinationVillage: true },
    }),
  ]);
  res.json({
    states: SOURCE_STATES,
    vehicleTypes: VEHICLE_TYPES,
    last,
    orders: orders.map((o) => {
      const b = o.inboundBookings[0];
      return {
        id: o.id,
        poNumber: o.poNumber,
        poDate: o.poDate,
        supplierName: plainName(o.party.name),
        town: b?.fromPlace || o.party.city || '',
        state: partyState(o.party),
        weightKg: b?.tonnageKg || o.tonnageKg,
        ratePerKg: Number(o.pricePerKg),
        vehicleNumber: (b?.lorryNumber ?? '').toUpperCase().replace(/[^A-Z0-9]/g, ''),
        driverName: b?.driverName ?? '',
        driverPhone: mobile10(b?.driverPhone),
      };
    }),
  });
}

const createSchema = z.object({
  purchaseOrderId: z.string().optional().nullable(),
  /** Made from a Cut Bill: the supplier, state, lorry, weight and rate are read off the bill. */
  cutBillId: z.string().optional().nullable(),
  /** With cutBillId: WhatsApp the farmer the bill, E-Way Bill and permit once the permit is in. */
  whatsappBill: z.boolean().optional(),
  supplierName: z.string(),
  sourceTown: z.string(),
  sourceState: z.string(),
  vehicleNumber: z.string(),
  vehicleType: z.string().default('HMV'),
  weightKg: z.coerce.number(),
  ratePerKg: z.coerce.number(),
  destinationVillage: z.enum(['MPL', 'RURAL']).default('MPL'),
  transporterName: z.string(),
  transporterMobile: z.string(),
  /** The person has seen the "already has a permit" warning and wants another. */
  confirmDuplicate: z.boolean().optional(),
});

export async function createPermit(req: Request, res: Response) {
  const b = createSchema.parse(req.body);
  if (b.cutBillId) {
    const bill = await prisma.cutBill.findUnique({ where: { id: b.cutBillId } });
    if (!bill) throw new HttpError(404, 'Cut bill not found');
    if (bill.status === 'CANCELLED') throw new HttpError(400, `Cut bill ${bill.billNumber} is cancelled`);
    if (!bill.ewbNumber || bill.ewbStatus === 'CANCELLED') {
      throw new HttpError(400, `Generate the E-Way Bill on cut bill ${bill.billNumber} first`);
    }
    // The permit has to say what the invoice and E-Way Bill in the lorry say.
    b.purchaseOrderId = null;
    b.supplierName = bill.farmerName;
    b.sourceState = gstStateName(bill.farmerStateCode);
    b.vehicleNumber = bill.vehicleNumber ?? '';
    b.weightKg = bill.weightKg;
    b.ratePerKg = Number(bill.ratePerKg);
  }
  const supplierName = plainName(b.supplierName);
  const sourceTown = plainName(b.sourceTown);
  const transporterName = plainName(b.transporterName);
  const transporterMobile = mobile10(b.transporterMobile);
  const vehicleNumber = b.vehicleNumber.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const type = VEHICLE_TYPES.find((t) => t.code === b.vehicleType);
  const weightKg = Math.round(b.weightKg);

  if (supplierName.length < 2) throw new HttpError(400, 'Enter the supplier name');
  if (sourceTown.length < 3) throw new HttpError(400, 'Enter the town the lorry is loading from');
  if (b.sourceState === 'Andhra Pradesh') {
    throw new HttpError(400, 'Suppliers inside Andhra Pradesh have a market fee to pay, so make that permit on the portal.');
  }
  if (!SOURCE_STATES.includes(b.sourceState)) throw new HttpError(400, 'Pick the state the lorry is loading from');
  if (!VEHICLE_RE.test(vehicleNumber)) throw new HttpError(400, 'Enter a valid vehicle number, like AP39UX9108');
  if (!type) throw new HttpError(400, 'Pick the vehicle type');
  if (!(weightKg > 0)) throw new HttpError(400, 'Enter the weight');
  if (weightKg > type.maxKg) {
    throw new HttpError(400, `The portal allows at most ${type.maxKg / 1000} tonnes on a ${type.label.toLowerCase()}`);
  }
  if (!(b.ratePerKg > 0)) throw new HttpError(400, 'Enter the rate per kg');
  if (transporterName.length < 2) throw new HttpError(400, 'Enter the driver or transporter name');
  if (!transporterMobile) throw new HttpError(400, 'Enter a 10-digit mobile number for the driver or transporter');

  assertHelperReady();
  await expireStaleJobs();

  const recent = await prisma.apmcPermit.findFirst({
    where: {
      kind: 'PERMIT',
      vehicleNumber,
      OR: [
        { status: { in: ACTIVE_STATUSES } },
        { status: 'DONE', createdAt: { gte: new Date(Date.now() - DUPLICATE_WINDOW_HOURS * 3_600_000) } },
        // A failed try that already saved an order on the portal should be
        // continued, not started over - starting over leaves a spare order.
        { status: { in: ['FAILED', 'CANCELLED'] }, portalPoId: { not: null }, createdAt: { gte: new Date(Date.now() - DUPLICATE_WINDOW_HOURS * 3_600_000) } },
      ],
    },
    orderBy: { createdAt: 'desc' },
  });
  if (recent && isActive(recent)) throw new HttpError(409, `A permit for ${vehicleNumber} is already being made.`);
  if (recent && !b.confirmDuplicate) {
    throw new HttpError(
      428,
      recent.status === 'DONE'
        ? `${vehicleNumber} already got permit ${recent.portalPermitId} in the last ${DUPLICATE_WINDOW_HOURS} hours. Make a second one?`
        : `An earlier try for ${vehicleNumber} already saved order ${recent.portalPoId} on the portal. "Try again" on that row continues it. Start a separate new permit instead?`,
    );
  }

  const po = b.purchaseOrderId
    ? await prisma.purchaseOrder.findUnique({ where: { id: b.purchaseOrderId }, select: { id: true, poNumber: true } })
    : null;

  const whatsappBill = !!b.cutBillId && !!b.whatsappBill;
  if (whatsappBill) {
    // This try takes over the send from any earlier one that failed.
    await prisma.apmcPermit.updateMany({ where: { cutBillId: b.cutBillId, whatsappBill: true }, data: { whatsappBill: false } });
  }

  const by = await who(req);
  const row = await prisma.apmcPermit.create({
    data: {
      status: 'QUEUED',
      step: 'Waiting for the helper',
      logs: appendLog([], `Started by ${by}`),
      purchaseOrderId: po?.id ?? null,
      erpPoNumber: po?.poNumber ?? null,
      cutBillId: b.cutBillId || null,
      whatsappBill,
      supplierName,
      sourceTown,
      sourceState: b.sourceState,
      vehicleNumber,
      vehicleType: type.code,
      weightKg,
      ratePerKg: Math.round(b.ratePerKg * 100) / 100,
      destinationVillage: b.destinationVillage,
      transporterName,
      transporterMobile,
      createdBy: by,
    },
  });
  wakeHelper();
  void recordAudit({
    action: 'apmcPermit.create',
    entity: 'ApmcPermit',
    entityId: row.id,
    entityLabel: vehicleNumber,
    newValues: { supplierName, sourceTown, sourceState: row.sourceState, vehicleNumber, weightKg, ratePerKg: Number(row.ratePerKg) },
  });
  res.status(201).json(view(row));
}

/** Sign in to the portal ahead of time, so the next permit does not stop for a CAPTCHA. */
export async function connectPortal(req: Request, res: Response) {
  assertHelperReady();
  await expireStaleJobs();
  const existing = await prisma.apmcPermit.findFirst({ where: { kind: 'LOGIN', status: { in: ACTIVE_STATUSES } } });
  if (existing) return res.json(view(existing));
  const by = await who(req);
  const row = await prisma.apmcPermit.create({
    data: { kind: 'LOGIN', step: 'Waiting for the helper', logs: appendLog([], `Sign-in asked for by ${by}`), createdBy: by },
  });
  wakeHelper();
  res.status(201).json(view(row));
}

/**
 * Run a failed or stopped permit again, or fetch a PDF that did not download.
 * The helper is told this is a later attempt, and looks for what the earlier
 * one already made before making anything.
 */
export async function retryPermit(req: Request, res: Response) {
  const p = await findPermit(req.params.id);
  if (p.kind !== 'PERMIT') throw new HttpError(400, 'Only permits can be tried again');
  if (isActive(p)) throw new HttpError(409, 'This permit is already being made');
  if (p.status === 'DONE' && p.pdfUrl) throw new HttpError(409, `Permit ${p.portalPermitId} is already made`);
  if (!p.portalPermitId && Date.now() - p.createdAt.getTime() > 24 * 3_600_000) {
    throw new HttpError(409, 'This is more than a day old. Start a new permit with today\'s details.');
  }
  assertHelperReady();
  const n = await prisma.apmcPermit.updateMany({
    where: { id: p.id, status: p.status },
    data: {
      status: 'QUEUED',
      step: 'Waiting for the helper',
      error: null,
      captchaImage: null,
      captchaAnswer: null,
      attempt: { increment: 1 },
      logs: appendLog(p.logs, `Tried again by ${await who(req)}`),
    },
  });
  if (!n.count) throw new HttpError(409, 'This permit is already being made');
  wakeHelper();
  res.json(view(await findPermit(p.id)));
}

export async function answerCaptcha(req: Request, res: Response) {
  const text = z.object({ text: z.string() }).parse(req.body).text.replace(/\s/g, '');
  if (!text || text.length > 12) throw new HttpError(400, 'Type the letters shown in the picture');
  const p = await findPermit(req.params.id);
  const n = await prisma.apmcPermit.updateMany({
    where: { id: p.id, status: 'CAPTCHA' },
    data: { status: 'RUNNING', step: 'Signing in', captchaAnswer: text, captchaImage: null, error: null },
  });
  if (!n.count) throw new HttpError(409, 'The portal is not waiting for a CAPTCHA now');
  res.json(view(await findPermit(p.id)));
}

/** Stop before the helper's next portal step. A step already sent cannot be recalled. */
export async function cancelPermit(req: Request, res: Response) {
  const p = await findPermit(req.params.id);
  await prisma.apmcPermit.updateMany({
    where: { id: p.id, status: { in: ACTIVE_STATUSES } },
    data: { status: 'CANCELLED', step: 'Stopped', captchaImage: null, captchaAnswer: null, logs: appendLog(p.logs, `Stopped by ${await who(req)}`) },
  });
  res.json(view(await findPermit(p.id)));
}

export async function permitPdf(req: Request, res: Response) {
  const p = await findPermit(req.params.id);
  const buf = await readStoredFile(p.pdfUrl);
  if (!buf) throw new HttpError(404, 'No PDF saved for this permit');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="APMC-Permit-${p.portalPermitId}.pdf"`);
  res.send(buf);
}

export async function whatsappPermit(req: Request, res: Response) {
  const typed = z.object({ phone: z.string().optional().nullable() }).parse(req.body ?? {}).phone;
  const p = await findPermit(req.params.id);
  if (!p.portalPermitId || !p.pdfUrl) throw new HttpError(400, 'This permit has no PDF to send');
  const phone = mobile10(typed || p.transporterMobile);
  if (!phone) throw new HttpError(400, 'Enter a 10-digit mobile number');
  const result = await whatsappService.sendApmcPermit({
    name: p.transporterName || 'Driver',
    phones: [phone],
    vehicleNumber: p.vehicleNumber ?? '-',
    permitNo: p.portalPermitId,
    fromTown: p.sourceTown ?? '-',
    validUntil: p.validUntil ? formatIstDateTime(p.validUntil) : '-',
    permitId: p.id,
    document: { url: p.pdfUrl, filename: `APMC-Permit-${p.portalPermitId}.pdf` },
  });
  if (!result.ok && !result.skipped) throw new HttpError(502, result.error ?? 'WhatsApp send failed');
  res.json(result);
}

/* ------------------------------------------------- apmc-helper (India) --- */

export async function helperPoll(req: Request, res: Response) {
  noteHelper(req.query.signedIn === '1', typeof req.query.firm === 'string' ? req.query.firm.slice(0, 80) : null);
  let gone = false;
  const job = await waitForJob(
    () => gone,
    (hangup) => res.on('close', () => { gone = true; hangup(); }),
  );
  if (!gone) res.json({ job });
}

export async function helperGetJob(req: Request, res: Response) {
  noteHelper();
  const p = await findPermit(req.params.id);
  res.json({ status: p.status, captchaAnswer: p.captchaAnswer });
}

const updateSchema = z.object({
  status: z.enum(['RUNNING', 'CAPTCHA', 'DONE', 'FAILED']).optional(),
  step: z.string().max(200).optional(),
  log: z.string().max(1000).optional(),
  error: z.string().max(1000).optional().nullable(),
  captchaImage: z.string().max(300_000).startsWith('data:image/').optional(),
  portalPoId: z.string().regex(/^\d{4,20}$/).optional(),
  portalPermitId: z.string().regex(/^\d{4,20}$/).optional(),
  distanceKm: z.number().nonnegative().optional(),
  validFrom: z.coerce.date().optional(),
  validUntil: z.coerce.date().optional(),
});

export async function helperUpdateJob(req: Request, res: Response) {
  const u = updateSchema.parse(req.body);
  noteHelper(u.status === 'DONE' ? true : undefined);
  const p = await findPermit(req.params.id);

  // What now exists on the portal is recorded whatever state the row is in: a
  // person pressing Stop does not un-make an order that was already saved.
  const facts = {
    ...(u.portalPoId ? { portalPoId: u.portalPoId } : {}),
    ...(u.portalPermitId ? { portalPermitId: u.portalPermitId } : {}),
    ...(u.distanceKm !== undefined ? { distanceKm: u.distanceKm } : {}),
    ...(u.validFrom ? { validFrom: u.validFrom } : {}),
    ...(u.validUntil ? { validUntil: u.validUntil } : {}),
    ...(u.log ? { logs: appendLog(p.logs, u.log) } : {}),
  };
  const made = !!(u.portalPermitId || p.portalPermitId);
  const finished = u.status === 'DONE' && (made || p.kind === 'LOGIN');

  if (!isActive(p) && !(finished && made)) {
    if (Object.keys(facts).length) await prisma.apmcPermit.update({ where: { id: p.id }, data: facts });
    return res.json({ status: p.status });
  }
  // Guarded on the status so a Stop pressed since the read above is not undone.
  await prisma.apmcPermit.updateMany({
    where: { id: p.id, ...(finished ? {} : { status: { in: ACTIVE_STATUSES } }) },
    data: {
      ...(u.step ? { step: u.step } : {}),
      ...(u.error !== undefined ? { error: u.error } : u.status === 'DONE' ? { error: null } : {}),
      ...(u.status
        ? { status: u.status, captchaAnswer: null, captchaImage: u.status === 'CAPTCHA' ? u.captchaImage ?? null : null }
        : {}),
    },
  });
  if (Object.keys(facts).length) await prisma.apmcPermit.update({ where: { id: p.id }, data: facts });
  const updated = await findPermit(p.id);
  if (finished && made && p.status !== 'DONE') {
    void recordAudit({
      action: 'apmcPermit.generated',
      entity: 'ApmcPermit',
      entityId: p.id,
      entityLabel: `${updated.portalPermitId} · ${p.vehicleNumber}`,
      newValues: { portalPermitId: updated.portalPermitId, portalPoId: updated.portalPoId, requestedBy: p.createdBy },
    });
  }
  res.json({ status: updated.status });
}

export async function helperSavePdf(req: Request, res: Response) {
  noteHelper();
  const p = await findPermit(req.params.id);
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || buf.subarray(0, 4).toString() !== '%PDF') throw new HttpError(400, 'Not a PDF');
  const pdfUrl = await uploadBufferToStorage(buf, 'application/pdf', '.pdf');
  await prisma.apmcPermit.update({ where: { id: p.id }, data: { pdfUrl } });
  res.json({ ok: true });
  void sendCutBillAfterPermit(p.id).catch((err) =>
    logger.warn(`[cut-bill] WhatsApp after permit failed: ${err instanceof Error ? err.message : err}`)
  );
}

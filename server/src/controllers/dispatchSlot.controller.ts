import type { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { HttpError } from '../lib/httpError.js';
import { whatsappService } from '../services/whatsapp.service.js';
import { uploadBufferToStorage } from '../lib/upload.js';
import { getCompanyProfileRow } from './settings.controller.js';
import { renderCodeSheetPdf, codeSheetTotals, type CodeSheetSlot } from '../lib/codeSheetPdf.js';
import {
  ACTIVE_SLOT_STATUSES,
  LOADING_POINTS,
  SLOT_INCLUDE,
  buildBacklog,
  buildIndentMessage,
  buildIndentVariables,
  createSlots,
  validateSlots,
  nextSeqForDate,
  parseSlotDate,
  slotCode,
  serializeSlot,
  validateSlot,
} from '../services/dispatchSlot.service.js';

/**
 * The loading calendar's API.
 *
 * Reads are a date range (the week on screen) plus the backlog of unplanned
 * tonnage; writes are the small set of things the office does to a plan -
 * create a lorry, move it to another day, confirm its number, cancel it - and
 * the day-indent that goes to the transporter.
 */

const dayString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD');

const listSchema = z.object({ from: dayString, to: dayString });

/** One lorry inside a create request. */
const lorrySchema = z.object({
  vehicleClassKg: z.coerce.number().int().positive().max(100_000),
  plannedKg: z.coerce.number().int().positive().max(100_000),
});

/**
 * Creating plans a day's fleet for one order: "two 25 t and a 40 t on the
 * 16th". Everything but the lorries themselves is shared by the whole batch,
 * which is also what the transporter's message is - one order, one day, one
 * transporter. Capped because this is a day's fleet, not a yard.
 */
const createSchema = z.object({
  saleOrderId: z.string().min(1),
  date: dayString,
  loadingPoint: z.enum(LOADING_POINTS as [string, ...string[]]).default('RVP'),
  transportId: z.string().min(1).nullable().optional(),
  notes: z.string().trim().max(500).nullable().optional(),
  lorries: z.array(lorrySchema).min(1).max(25),
});

/** Editing touches one lorry, so the per-lorry fields come back here. */
const updateSchema = z.object({
  saleOrderId: z.string().min(1).optional(),
  date: dayString.optional(),
  vehicleClassKg: z.coerce.number().int().positive().max(100_000).optional(),
  plannedKg: z.coerce.number().int().positive().max(100_000).optional(),
  loadingPoint: z.enum(LOADING_POINTS as [string, ...string[]]).optional(),
  transportId: z.string().min(1).nullable().optional(),
  notes: z.string().trim().max(500).nullable().optional(),
});

const confirmSchema = z.object({
  lorryNumber: z.string().trim().min(4).max(20),
  driverName: z.string().trim().max(80).nullable().optional(),
  driverPhone: z.string().trim().max(20).nullable().optional(),
});

const indentSchema = z.object({ date: dayString, transportId: z.string().min(1) });

/**
 * Sending adds a channel. TEMPLATE is the Indent button: the ERP sends it on
 * the approved template. MANUAL is the escape hatch the calendar only offers
 * after a TEMPLATE send has failed - the user takes the same text out of their
 * own WhatsApp, and says so, which is what lets the slots be marked asked-for.
 */
const indentSendSchema = indentSchema.extend({
  channel: z.enum(['TEMPLATE', 'MANUAL']).default('TEMPLATE'),
});

export async function listDispatchSlots(req: Request, res: Response) {
  const { from, to } = listSchema.parse(req.query);
  const fromDate = parseSlotDate(from);
  const toDate = parseSlotDate(to);
  if (toDate < fromDate) throw new HttpError(400, '"to" cannot be before "from"');

  const slots = await prisma.dispatchSlot.findMany({
    // The range is inclusive of `to`: both ends are IST midnights, and the
    // caller means "this week", not "up to but excluding Sunday".
    where: { date: { gte: fromDate, lte: toDate }, status: { not: 'CANCELLED' } },
    orderBy: [{ date: 'asc' }, { seq: 'asc' }],
    include: SLOT_INCLUDE,
  });
  res.json(slots.map(serializeSlot));
}

/** Orders with tonnage still to ship, split into shipped / planned / unplanned. */
export async function listDispatchBacklog(_req: Request, res: Response) {
  res.json(await buildBacklog());
}

/**
 * Plan a day's fleet for one order.
 *
 * The whole batch is validated before any of it is written, so a request for
 * more tonnage than the order has left is refused as a request rather than
 * half-granted. The response is always an array, one entry per lorry.
 */
export async function createDispatchSlot(req: Request, res: Response) {
  const body = createSchema.parse(req.body);
  const date = parseSlotDate(body.date);
  const inputs = body.lorries.map((lorry) => ({
    saleOrderId: body.saleOrderId,
    date,
    vehicleClassKg: lorry.vehicleClassKg,
    plannedKg: lorry.plannedKg,
    loadingPoint: body.loadingPoint,
    transportId: body.transportId ?? null,
    notes: body.notes ?? null,
  }));

  await validateSlots(inputs);
  const slots = await createSlots(inputs);
  res.status(201).json(slots.map(serializeSlot));
}

export async function updateDispatchSlot(req: Request, res: Response) {
  const body = updateSchema.parse(req.body);
  const existing = await prisma.dispatchSlot.findUnique({ where: { id: req.params.id } });
  if (!existing) throw new HttpError(404, 'Slot not found');
  if (existing.status === 'LOADED') throw new HttpError(400, 'That lorry has already loaded');
  if (existing.status === 'CANCELLED') throw new HttpError(400, 'That slot is cancelled');

  const next = {
    saleOrderId: body.saleOrderId ?? existing.saleOrderId,
    date: body.date ? parseSlotDate(body.date) : existing.date,
    vehicleClassKg: body.vehicleClassKg ?? existing.vehicleClassKg,
    plannedKg: body.plannedKg ?? existing.plannedKg,
    loadingPoint: body.loadingPoint ?? existing.loadingPoint,
    transportId: body.transportId === undefined ? existing.transportId : body.transportId,
    notes: body.notes === undefined ? existing.notes : body.notes,
  };
  await validateSlot(next, existing.id);

  // Moving a lorry to another day re-numbers it.
  //
  // The code carries its loading day, so a 12NOV-01 parked on the 13th would
  // be a lie to the one person the code exists for. It also has to move: the
  // sequence is unique per date, so keeping seq 1 while landing on a day that
  // already has a seq 1 is a constraint violation, not a cosmetic problem.
  // The old number is retired rather than reused - the transporter may already
  // have it on his phone - and a moved slot that had been asked for drops back
  // to PLANNED, so the day's indent is sent again and he learns of the change.
  const dateChanged = next.date.getTime() !== existing.date.getTime();

  const slot = await (async () => {
    if (!dateChanged) {
      return prisma.dispatchSlot.update({ where: { id: existing.id }, data: next, include: SLOT_INCLUDE });
    }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const seq = await nextSeqForDate(next.date);
      try {
        return await prisma.dispatchSlot.update({
          where: { id: existing.id },
          data: {
            ...next,
            seq,
            code: slotCode(next.date, seq),
            ...(existing.status === 'REQUESTED' ? { status: 'PLANNED' as const, requestedAt: null } : {}),
          },
          include: SLOT_INCLUDE,
        });
      } catch (err) {
        if (typeof err === 'object' && err !== null && (err as { code?: string }).code === 'P2002') continue;
        throw err;
      }
    }
    throw new HttpError(409, 'Could not allocate a slot number on that date - please try again');
  })();

  res.json(serializeSlot(slot));
}

/**
 * Cancel, not delete.
 *
 * A slot that was only ever planned here can go for good - nobody outside has
 * seen it. Once it has been sent to a transporter its number is public, so it
 * is marked CANCELLED and keeps its place in the day's sequence; the next
 * lorry gets a fresh number rather than inheriting one he already has against
 * different instructions.
 */
export async function deleteDispatchSlot(req: Request, res: Response) {
  const existing = await prisma.dispatchSlot.findUnique({ where: { id: req.params.id } });
  if (!existing) throw new HttpError(404, 'Slot not found');
  if (existing.status === 'LOADED') throw new HttpError(400, 'That lorry has already loaded');

  if (existing.status === 'PLANNED') {
    await prisma.dispatchSlot.delete({ where: { id: existing.id } });
    res.json({ ok: true, deleted: true });
    return;
  }
  await prisma.dispatchSlot.update({
    where: { id: existing.id },
    data: { status: 'CANCELLED', lorryNumber: null, driverName: null, driverPhone: null, confirmedAt: null },
  });
  res.json({ ok: true, deleted: false });
}

/** Record the lorry the transporter gave against this slot. */
export async function confirmDispatchSlot(req: Request, res: Response) {
  const body = confirmSchema.parse(req.body);
  const existing = await prisma.dispatchSlot.findUnique({ where: { id: req.params.id } });
  if (!existing) throw new HttpError(404, 'Slot not found');
  if (existing.status === 'LOADED') throw new HttpError(400, 'That lorry has already loaded');
  if (existing.status === 'CANCELLED') throw new HttpError(400, 'That slot is cancelled');

  // Normalised the same way the WhatsApp booking register stores lorry numbers,
  // so "AP 39 T 8217" and "AP39T8217" are the same lorry to both.
  const lorryNumber = body.lorryNumber.toUpperCase().replace(/[\s-]/g, '');

  // Look for any TransportConfirmation matching this slot code and lorry plate
  const matchingConf = await prisma.transportConfirmation.findFirst({
    where: { requirementCode: existing.code, lorryNumber },
    orderBy: { createdAt: 'desc' },
    select: { id: true },
  });

  // If there was an old confirmation pointing to this slot with a different plate, dismiss it
  if (existing.transportConfirmationId && existing.transportConfirmationId !== matchingConf?.id) {
    await prisma.transportConfirmation
      .updateMany({
        where: { id: existing.transportConfirmationId, dispatchSlotId: existing.id },
        data: { status: 'DISMISSED' },
      })
      .catch(() => {});
  }

  if (matchingConf) {
    await prisma.transportConfirmation
      .update({
        where: { id: matchingConf.id },
        data: { dispatchSlotId: existing.id, status: 'WAITING' },
      })
      .catch(() => {});
  }

  const slot = await prisma.dispatchSlot.update({
    where: { id: existing.id },
    data: {
      lorryNumber,
      driverName: body.driverName ?? null,
      driverPhone: body.driverPhone ?? null,
      status: 'CONFIRMED',
      confirmedAt: new Date(),
      transportConfirmationId: matchingConf?.id ?? null,
    },
    include: SLOT_INCLUDE,
  });

  void import('../services/locanix.service.js')
    .then((m) => m.invalidateActiveDispatchPlates())
    .catch(() => undefined);

  res.json(serializeSlot(slot));
}

/** Undo a confirmation - the lorry fell through, the slot is open again. */
export async function unconfirmDispatchSlot(req: Request, res: Response) {
  const existing = await prisma.dispatchSlot.findUnique({ where: { id: req.params.id } });
  if (!existing) throw new HttpError(404, 'Slot not found');
  if (existing.status === 'LOADED') throw new HttpError(400, 'That lorry has already loaded');

  if (existing.transportConfirmationId) {
    await prisma.transportConfirmation
      .updateMany({
        where: { id: existing.transportConfirmationId, dispatchSlotId: existing.id },
        data: { status: 'DISMISSED' },
      })
      .catch(() => {});
  }

  const slot = await prisma.dispatchSlot.update({
    where: { id: existing.id },
    data: {
      lorryNumber: null,
      driverName: null,
      driverPhone: null,
      confirmedAt: null,
      transportConfirmationId: null,
      status: existing.requestedAt ? 'REQUESTED' : 'PLANNED',
    },
    include: SLOT_INCLUDE,
  });

  void import('../services/locanix.service.js')
    .then((m) => m.invalidateActiveDispatchPlates())
    .catch(() => undefined);

  res.json(serializeSlot(slot));
}

async function indentContext(date: string, transportId: string) {
  const day = parseSlotDate(date);
  const transport = await prisma.transport.findUnique({ where: { id: transportId } });
  if (!transport) throw new HttpError(404, 'Transporter not found');

  const slots = await prisma.dispatchSlot.findMany({
    where: { date: day, transportId, status: { in: ACTIVE_SLOT_STATUSES } },
    orderBy: { seq: 'asc' },
    include: SLOT_INCLUDE,
  });
  return { day, transport, slots };
}

/**
 * Preview the message without touching anything - what the office reads before
 * pressing send.
 */
export async function previewDispatchIndent(req: Request, res: Response) {
  const { date, transportId } = indentSchema.parse(req.query);
  const { day, transport, slots } = await indentContext(date, transportId);
  if (slots.length === 0) throw new HttpError(400, `No lorries planned for ${transport.name} on that date`);

  const revision = slots.some((s) => s.requestedAt != null);
  res.json({
    transport: { id: transport.id, name: transport.name, phone: transport.phone, phone2: transport.phone2 },
    date,
    revision,
    slotCount: slots.length,
    totalKg: slots.reduce((s, x) => s + x.plannedKg, 0),
    message: buildIndentMessage({ transportName: transport.name, date: day, slots, revision }),
  });
}

/**
 * Send the day's requirement to the transporter and mark its slots as asked for.
 *
 * The message goes out on the approved `transport_sent` template (three
 * variables: transporter, loading date, the fleet on one line - see
 * docs/whatsapp-vehicle-indent-template.md). Where that cannot happen - no
 * number on file for the transporter, or Fast2SMS refuses the send - the
 * response comes back with `sent: false` and the Loading Calendar opens wa.me
 * with the same text pre-filled, which is how this went out before the template
 * was approved.
 *
 * The slots move to REQUESTED either way: "asked for but not yet confirmed" is
 * a state the calendar has to be able to show and chase whichever channel
 * carried the message.
 */
export async function sendDispatchIndent(req: Request, res: Response) {
  const { date, transportId, channel } = indentSendSchema.parse(req.body);
  const { day, transport, slots } = await indentContext(date, transportId);
  if (slots.length === 0) throw new HttpError(400, `No lorries planned for ${transport.name} on that date`);

  const revision = slots.some((s) => s.requestedAt != null);
  const message = buildIndentMessage({ transportName: transport.name, date: day, slots, revision });
  const transportDto = { id: transport.id, name: transport.name, phone: transport.phone, phone2: transport.phone2 };

  // The send happens BEFORE anything is marked asked-for, and is awaited.
  // `REQUESTED` means the transporter has the requirement on his phone; writing
  // it against a send that never left would make the calendar lie about the one
  // thing it exists to chase, and the lorry would be found missing on the
  // loading day rather than now.
  if (channel === 'TEMPLATE') {
    const variables = buildIndentVariables({ transportName: transport.name, date: day, slots, revision });
    const sendResult = await whatsappService.notifyVehicleIndent(
      { name: transport.name, phone: transport.phone, phone2: transport.phone2 },
      variables,
      `${date}:${transport.id}`
    );
    if (!sendResult.ok) {
      // 200, not an error status: the calendar needs the rendered message back
      // so the user can still take it out of their own WhatsApp, and nothing
      // has been changed that a retry would have to undo.
      return res.json({
        ok: false,
        sent: false,
        requestedCount: 0,
        message,
        sendError: sendResult.error ?? 'WhatsApp refused the send',
        transport: transportDto,
      });
    }
  }

  // Only the ones not yet asked for move to REQUESTED; a slot already
  // confirmed with a lorry number stays confirmed even though it appears in a
  // revised message for context.
  const now = new Date();
  await prisma.dispatchSlot.updateMany({
    where: { id: { in: slots.filter((s) => s.status === 'PLANNED').map((s) => s.id) } },
    data: { status: 'REQUESTED', requestedAt: now },
  });

  res.json({
    ok: true,
    sent: channel === 'TEMPLATE',
    requestedCount: slots.filter((s) => s.status === 'PLANNED').length,
    message,
    transport: transportDto,
  });
}

const codeSheetSchema = z.object({
  transportId: z.string().min(1),
  from: z.string(),
  to: z.string(),
  /** As shown on screen, e.g. "17 Nov onwards" or "17 Nov - 23 Nov". */
  rangeLabel: z.string().trim().min(1).max(60),
});

/**
 * POST /dispatch-slots/code-sheet/whatsapp - one transporter's live loading
 * codes for the range, rendered as the code sheet PDF and sent on the
 * rvp_transport_code_sheet template to both agency numbers.
 */
export async function sendCodeSheetWhatsapp(req: Request, res: Response) {
  const body = codeSheetSchema.parse(req.body);
  const fromDate = parseSlotDate(body.from);
  const toDate = parseSlotDate(body.to);
  if (toDate < fromDate) throw new HttpError(400, '"to" cannot be before "from"');
  const transport = await prisma.transport.findUnique({
    where: { id: body.transportId },
    select: { id: true, name: true, phone: true, phone2: true },
  });
  if (!transport) throw new HttpError(404, 'Transporter not found');
  if (!transport.phone && !transport.phone2) throw new HttpError(400, `${transport.name} has no phone number on file`);

  const slots = await prisma.dispatchSlot.findMany({
    where: {
      transportId: transport.id,
      date: { gte: fromDate, lte: toDate },
      status: { in: [...ACTIVE_SLOT_STATUSES] },
    },
    orderBy: [{ date: 'asc' }, { seq: 'asc' }],
    include: SLOT_INCLUDE,
  });
  if (slots.length === 0) throw new HttpError(400, `No live loading codes for ${transport.name} in this range`);

  const sheetSlots: CodeSheetSlot[] = slots.map((s) => ({
    code: s.code,
    date: s.date,
    vehicleClassKg: s.vehicleClassKg,
    loadingPoint: s.loadingPoint,
    destination: s.saleOrder.destination,
    product: s.saleOrder.product,
    lorryNumber: s.lorryNumber,
  }));
  const profile = await getCompanyProfileRow();
  const buffer = await renderCodeSheetPdf(
    { name: profile.name || 'RVP Industries', address: profile.address, contact: profile.contact, pincode: profile.pincode, gstin: profile.gstin },
    transport.name,
    body.rangeLabel,
    sheetSlots,
  );
  const filename = `Loading-Codes-${transport.name.replace(/[^\w]+/g, '-').replace(/^-|-$/g, '')}.pdf`;
  const url = await uploadBufferToStorage(buffer, 'application/pdf', '.pdf');
  const { lorries, totalKg } = codeSheetTotals(sheetSlots);
  const result = await whatsappService.sendTransportCodeSheet({
    transporterName: transport.name,
    phones: [transport.phone, transport.phone2],
    rangeLabel: body.rangeLabel,
    lorries,
    totalKg,
    transportId: transport.id,
    document: { url, filename },
  });
  if (!result.ok && !result.skipped) throw new HttpError(502, result.error ?? 'WhatsApp send failed');
  res.json(result);
}

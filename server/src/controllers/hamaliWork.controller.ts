import type { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { HttpError } from '../lib/httpError.js';
import { bayKeyMatches } from '../lib/qualityBay.js';
import { istCalendar } from '../lib/istDate.js';
import { recordManualHamaliCost } from './manualHamaliCost.controller.js';
import { getHamaliRate } from './settings.controller.js';

/**
 * Hamali work entries: the crew records the day's piece-work (bag cutting,
 * pappu net, packing, pappu transfer) on the unloading-bay QR page; an owner
 * reviews them - usually in the weekly sit-down with the crew - and approving
 * one books it as a ManualHamaliCost on the Hamali Report. The crew enters
 * counts only; the owner confirms the rate at approval.
 */

export const WORK_TYPES = [
  'BAG_CUTTING_NORMAL',
  'BAG_CUTTING_DISTANCE',
  'PAPPU_NET',
  'TPS_BROKENS_PACKING',
  'TAMARIND_PRECLEANER',
  'PRECLEANER_DUST',
  'PAPPU_TRANSFER',
] as const;
type WorkType = (typeof WORK_TYPES)[number];

/** Same three storages as Stock → Pappu Stock (client PAPPU_STORAGES). */
export const WORK_STORAGES = ['PGR COLD', 'Murugan', 'KNM Multi'] as const;

/** Standard per-bag rates; TPS packing has none - the owner sets it. */
const DEFAULT_BAG_RATE: Partial<Record<WorkType, number>> = {
  BAG_CUTTING_NORMAL: 3,
  BAG_CUTTING_DISTANCE: 6,
  PAPPU_NET: 3,
  TAMARIND_PRECLEANER: 20,
  PRECLEANER_DUST: 10,
};

const isTransfer = (t: string) => t === 'PAPPU_TRANSFER';

function istTodayYmd(): string {
  const { year, month, day } = istCalendar(new Date());
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Pick a date');

const submitSchema = z
  .object({
    date: ymd,
    type: z.enum(WORK_TYPES),
    bags: z.coerce.number().int().positive().max(100_000).optional().nullable(),
    weightKg: z.coerce.number().int().positive().max(100_000).optional().nullable(),
    toLocation: z.enum(WORK_STORAGES).optional().nullable(),
    lorryNumber: z.string().trim().max(20).optional().nullable(),
    note: z.string().trim().max(200).optional().nullable(),
    enteredBy: z.string().trim().max(40).optional().nullable(),
  })
  .refine((d) => (isTransfer(d.type) ? d.weightKg != null && d.toLocation != null : d.bags != null), {
    message: 'Enter the number of bags (Pappu transfer: weight and storage)',
  });

// ───────────────────────────── crew side (bay key) ─────────────────────────────

function checkKey(req: Request) {
  if (!bayKeyMatches(String(req.params.key))) throw new HttpError(404, 'This QR code is not valid any more.');
}

const publicDto = (r: {
  id: string; date: Date; type: string; bags: number | null; weightKg: number | null; toLocation: string | null;
  lorryNumber: string | null; note: string | null; enteredBy: string | null; status: string; rejectReason: string | null; createdAt: Date;
}) => ({
  id: r.id, date: r.date.toISOString().slice(0, 10), type: r.type, bags: r.bags, weightKg: r.weightKg,
  toLocation: r.toLocation, lorryNumber: r.lorryNumber, note: r.note, enteredBy: r.enteredBy,
  status: r.status, rejectReason: r.rejectReason, createdAt: r.createdAt,
});

/** GET /public/quality-bay/:key/work - the crew's last 21 days of entries. */
export async function listBayWork(req: Request, res: Response) {
  checkKey(req);
  const since = new Date(Date.now() - 21 * 24 * 60 * 60 * 1000);
  const rows = await prisma.hamaliWorkEntry.findMany({
    where: { OR: [{ date: { gte: since } }, { status: 'PENDING' }] },
    orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
    take: 200,
  });
  res.setHeader('Cache-Control', 'no-store');
  res.json({ today: istTodayYmd(), storages: WORK_STORAGES, entries: rows.map(publicDto) });
}

/** POST /public/quality-bay/:key/work - a new entry, waiting for the owner. */
export async function submitBayWork(req: Request, res: Response) {
  checkKey(req);
  const d = submitSchema.parse(req.body);
  const today = istTodayYmd();
  if (d.date > today) throw new HttpError(400, 'The date cannot be in the future.');
  const oldest = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  if (d.date < oldest) throw new HttpError(400, 'That date is too old - tell the office.');

  const transfer = isTransfer(d.type);
  const row = await prisma.hamaliWorkEntry.create({
    data: {
      date: new Date(`${d.date}T00:00:00.000Z`),
      type: d.type,
      bags: transfer ? null : d.bags!,
      weightKg: transfer ? d.weightKg! : null,
      toLocation: transfer ? d.toLocation! : null,
      lorryNumber: transfer && d.lorryNumber ? d.lorryNumber.toUpperCase() : null,
      note: d.note || null,
      enteredBy: d.enteredBy || null,
    },
  });
  res.status(201).json(publicDto(row));
}

/** DELETE /public/quality-bay/:key/work/:id - the crew can take back a still-pending entry. */
export async function deleteBayWork(req: Request, res: Response) {
  checkKey(req);
  const { count } = await prisma.hamaliWorkEntry.deleteMany({ where: { id: String(req.params.id), status: 'PENDING' } });
  if (!count) throw new HttpError(409, 'Already checked by the owner - it cannot be removed.');
  res.json({ ok: true });
}

// ──────────────────────────────── owner side ─────────────────────────────────

/** GET /hamali-work?status=PENDING|APPROVED|REJECTED|ALL - entries plus suggested rates. */
export async function listHamaliWork(req: Request, res: Response) {
  const status = String(req.query.status ?? 'PENDING').toUpperCase();
  const where = status === 'ALL' ? {} : { status: status as 'PENDING' | 'APPROVED' | 'REJECTED' };
  const rows = await prisma.hamaliWorkEntry.findMany({
    where,
    orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
    take: status === 'PENDING' ? 500 : 300,
  });

  // Suggested rate per type: the last rate the owner actually charged, else the standard one.
  const suggestedRates: Record<string, number | null> = {};
  for (const t of WORK_TYPES) {
    const last = await prisma.manualHamaliCost.findFirst({
      where: { type: t },
      orderBy: { createdAt: 'desc' },
      select: { ratePerBag: true, ratePerTonne: true },
    });
    const lastRate = isTransfer(t) ? last?.ratePerTonne : last?.ratePerBag;
    suggestedRates[t] = lastRate != null
      ? Number(lastRate)
      : isTransfer(t) ? await getHamaliRate('PAPPU_TRANSFER') : DEFAULT_BAG_RATE[t] ?? null;
  }

  res.json({ entries: rows, suggestedRates });
}

const approveItem = z.object({
  id: z.string().min(1),
  rate: z.coerce.number().positive(),
  // The owner may correct the crew's count during the sit-down.
  bags: z.coerce.number().int().positive().optional().nullable(),
  weightKg: z.coerce.number().int().positive().optional().nullable(),
});

async function approveOne(item: z.infer<typeof approveItem>, userId: string | null) {
  const entry = await prisma.hamaliWorkEntry.findUnique({ where: { id: item.id } });
  if (!entry) throw new HttpError(404, 'Entry not found');
  // Claim it first so a double-click or a second owner cannot book it twice.
  const claim = await prisma.hamaliWorkEntry.updateMany({
    where: { id: entry.id, status: 'PENDING' },
    data: { status: 'APPROVED', reviewedBy: userId, reviewedAt: new Date() },
  });
  if (!claim.count) throw new HttpError(409, 'This entry was already reviewed.');

  const transfer = isTransfer(entry.type);
  const bags = item.bags ?? entry.bags;
  const weightKg = item.weightKg ?? entry.weightKg;
  const note = [entry.note, `crew entry${entry.enteredBy ? ` by ${entry.enteredBy}` : ''}`].filter(Boolean).join(' · ');
  try {
    const cost = await recordManualHamaliCost(
      transfer
        ? { date: entry.date, type: entry.type, weightKg, ratePerTonne: item.rate, toLocation: entry.toLocation, lorryNumber: entry.lorryNumber, note }
        : { date: entry.date, type: entry.type, bags, ratePerBag: item.rate, note },
      userId,
    );
    return prisma.hamaliWorkEntry.update({
      where: { id: entry.id },
      data: { manualHamaliCostId: cost.id, bags: transfer ? null : bags, weightKg: transfer ? weightKg : null },
    });
  } catch (e) {
    await prisma.hamaliWorkEntry.update({ where: { id: entry.id }, data: { status: 'PENDING', reviewedBy: null, reviewedAt: null } });
    throw e;
  }
}

/** POST /hamali-work/approve - { items: [{ id, rate, bags?, weightKg? }] }; one or the whole week at once. */
export async function approveHamaliWork(req: Request, res: Response) {
  const { items } = z.object({ items: z.array(approveItem).min(1).max(500) }).parse(req.body);
  const userId = req.user?.userId ?? null;
  const approved: string[] = [];
  const failed: { id: string; error: string }[] = [];
  for (const item of items) {
    try {
      await approveOne(item, userId);
      approved.push(item.id);
    } catch (e) {
      failed.push({ id: item.id, error: e instanceof Error ? e.message : 'Failed' });
    }
  }
  if (!approved.length && failed.length) throw new HttpError(failed.length === 1 && failed[0].error.includes('already') ? 409 : 400, failed[0].error);
  res.json({ approved, failed });
}

/** POST /hamali-work/:id/reject - { reason } */
export async function rejectHamaliWork(req: Request, res: Response) {
  const { reason } = z.object({ reason: z.string().trim().max(200).optional().nullable() }).parse(req.body ?? {});
  const { count } = await prisma.hamaliWorkEntry.updateMany({
    where: { id: String(req.params.id), status: 'PENDING' },
    data: { status: 'REJECTED', rejectReason: reason || null, reviewedBy: req.user?.userId ?? null, reviewedAt: new Date() },
  });
  if (!count) throw new HttpError(409, 'This entry was already reviewed.');
  res.json({ ok: true });
}

/** POST /hamali-work/:id/reopen - a rejected entry goes back to pending. */
export async function reopenHamaliWork(req: Request, res: Response) {
  const { count } = await prisma.hamaliWorkEntry.updateMany({
    where: { id: String(req.params.id), status: 'REJECTED' },
    data: { status: 'PENDING', rejectReason: null, reviewedBy: null, reviewedAt: null },
  });
  if (!count) throw new HttpError(409, 'Only a rejected entry can be reopened.');
  res.json({ ok: true });
}

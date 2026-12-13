import type { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { HttpError } from '../lib/httpError.js';
import { bayKeyMatches } from '../lib/qualityBay.js';
import { istCalendar } from '../lib/istDate.js';
import { recordManualHamaliCost } from './manualHamaliCost.controller.js';
import { getHamaliRate } from './settings.controller.js';
import { verifyApproveToken } from '../lib/hamaliApproveToken.js';
import { noteHamaliWorkSubmitted } from '../services/hamaliWorkNotify.service.js';
import { PAPPU_BAG_KG, PAPPU_TRANSFER_DESTINATION } from '../schemas/manualHamaliCost.schema.js';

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

/** Pappu is only shifted to KNM Multi. */
export const WORK_STORAGES = [PAPPU_TRANSFER_DESTINATION] as const;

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

/** How far back the crew can fill or correct a day. */
const EDIT_DAYS = 45;

function oldestYmd(): string {
  const d = new Date(`${istTodayYmd()}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() - EDIT_DAYS);
  return d.toISOString().slice(0, 10);
}

function checkDate(date: string) {
  if (Number.isNaN(Date.parse(`${date}T00:00:00.000Z`))) throw new HttpError(400, 'Pick a date');
  if (date > istTodayYmd()) throw new HttpError(400, 'The date cannot be in the future.');
  if (date < oldestYmd()) throw new HttpError(400, 'That date is too old - tell the office.');
}

/** Bag count of an entry; older transfer entries were kg-only. */
const bagsOf = (r: { bags: number | null; weightKg: number | null }) =>
  r.bags ?? (r.weightKg ? Math.round(r.weightKg / PAPPU_BAG_KG) : 0);

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Pick a date');

const submitSchema = z
  .object({
    date: ymd,
    type: z.enum(WORK_TYPES),
    bags: z.coerce.number().int().positive().max(100_000).optional().nullable(),
    lorryNumber: z.string().trim().max(20).optional().nullable(),
    note: z.string().trim().max(200).optional().nullable(),
    enteredBy: z.string().trim().max(40).optional().nullable(),
  })
  .refine((d) => d.bags != null, { message: 'Enter the number of bags' });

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

/** GET /public/quality-bay/:key/work - every entry on a day the crew can still open. */
export async function listBayWork(req: Request, res: Response) {
  checkKey(req);
  const oldest = oldestYmd();
  const rows = await prisma.hamaliWorkEntry.findMany({
    where: { date: { gte: new Date(`${oldest}T00:00:00.000Z`) } },
    orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
  });
  res.setHeader('Cache-Control', 'no-store');
  res.json({ today: istTodayYmd(), oldest, storages: WORK_STORAGES, entries: rows.map(publicDto) });
}

/** POST /public/quality-bay/:key/work - one line; kept for phones still holding the old page. */
export async function submitBayWork(req: Request, res: Response) {
  checkKey(req);
  const d = submitSchema.parse(req.body);
  checkDate(d.date);

  const transfer = isTransfer(d.type);
  const row = await prisma.hamaliWorkEntry.create({
    data: {
      date: new Date(`${d.date}T00:00:00.000Z`),
      type: d.type,
      bags: d.bags!,
      weightKg: transfer ? d.bags! * PAPPU_BAG_KG : null,
      toLocation: transfer ? PAPPU_TRANSFER_DESTINATION : null,
      lorryNumber: transfer && d.lorryNumber ? d.lorryNumber.toUpperCase() : null,
      note: d.note || null,
      enteredBy: d.enteredBy || null,
    },
  });
  noteHamaliWorkSubmitted(row.id);
  res.status(201).json(publicDto(row));
}

const daySchema = z.object({
  date: ymd,
  // Only the works the crew changed. `bags` is the day's TOTAL for that work;
  // `was` is the total the phone was showing, so a stale page cannot overwrite.
  items: z
    .array(z.object({
      type: z.enum(WORK_TYPES),
      bags: z.number().int().min(0).max(100_000),
      was: z.number().int().min(0),
    }))
    .max(WORK_TYPES.length)
    .refine((a) => new Set(a.map((i) => i.type)).size === a.length, { message: 'Each work can appear only once' }),
  // Left out = unchanged.
  lorryNumber: z.string().trim().max(20).optional(),
  note: z.string().trim().max(200).optional(),
});

/**
 * PUT /public/quality-bay/:key/work/day - the crew's day sheet, first fill or
 * correction. Waiting bags are replaced. Approved bags are already in the
 * ledger and this page has no login, so they are never touched: a higher total
 * sends only the EXTRA to the owner, a lower one is refused.
 *
 * A changed line is deleted and created again rather than updated, so that an
 * Approve button already in the owner's WhatsApp (or an open review screen)
 * cannot book a number the owner has not seen.
 */
export async function saveBayDay(req: Request, res: Response) {
  checkKey(req);
  const d = daySchema.parse(req.body);
  checkDate(d.date);
  const date = new Date(`${d.date}T00:00:00.000Z`);
  const stale = () => new HttpError(409, 'This day was changed meanwhile. Check the numbers and send again.');

  const createdIds = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'hamali-work:' + d.date}))`;
    const rows = await tx.hamaliWorkEntry.findMany({
      where: { date, status: { in: ['PENDING', 'APPROVED'] } },
      orderBy: { createdAt: 'asc' },
    });
    const dayNote = d.note ?? rows.find((r) => r.status === 'PENDING' && r.note)?.note ?? null;
    const ids: string[] = [];

    for (const item of d.items) {
      const mine = rows.filter((r) => r.type === item.type);
      const pending = mine.filter((r) => r.status === 'PENDING');
      const approved = mine.filter((r) => r.status === 'APPROVED').reduce((s, r) => s + bagsOf(r), 0);
      const total = approved + pending.reduce((s, r) => s + bagsOf(r), 0);
      if (total !== item.was) throw stale();
      if (item.bags === total) continue;
      if (item.bags < approved) {
        throw new HttpError(409, `The owner already approved ${approved} bags - ask the office to reduce it.`);
      }
      if (pending.length) {
        const { count } = await tx.hamaliWorkEntry.deleteMany({
          where: { id: { in: pending.map((r) => r.id) }, status: 'PENDING' },
        });
        if (count !== pending.length) throw stale(); // approved while we were saving
      }
      const bags = item.bags - approved;
      if (bags === 0) continue;
      const transfer = isTransfer(item.type);
      const lorry = transfer ? (d.lorryNumber ?? pending.find((r) => r.lorryNumber)?.lorryNumber) : null;
      const row = await tx.hamaliWorkEntry.create({
        data: {
          date,
          type: item.type,
          bags,
          weightKg: transfer ? bags * PAPPU_BAG_KG : null,
          toLocation: transfer ? PAPPU_TRANSFER_DESTINATION : null,
          lorryNumber: lorry ? lorry.toUpperCase() : null,
          note: dayNote || null,
        },
      });
      ids.push(row.id);
    }

    if (d.note !== undefined) {
      await tx.hamaliWorkEntry.updateMany({ where: { date, status: 'PENDING' }, data: { note: d.note || null } });
    }
    if (d.lorryNumber !== undefined) {
      await tx.hamaliWorkEntry.updateMany({
        where: { date, status: 'PENDING', type: 'PAPPU_TRANSFER' },
        data: { lorryNumber: d.lorryNumber.toUpperCase() || null },
      });
    }
    return ids;
  }, { maxWait: 10_000, timeout: 20_000 });

  for (const id of createdIds) noteHamaliWorkSubmitted(id);
  res.json({ ok: true, sent: createdIds.length });
}

/** DELETE /public/quality-bay/:key/work/:id - the crew can take back a still-pending entry. */
export async function deleteBayWork(req: Request, res: Response) {
  checkKey(req);
  const { count } = await prisma.hamaliWorkEntry.deleteMany({ where: { id: String(req.params.id), status: 'PENDING' } });
  if (!count) throw new HttpError(409, 'Already checked by the owner - it cannot be removed.');
  res.json({ ok: true });
}

// ──────────────────────────────── owner side ─────────────────────────────────

/** Suggested rate per type: the last rate the owner actually charged, else the standard one. */
export async function getSuggestedRates(): Promise<Record<string, number | null>> {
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
  return suggestedRates;
}

/** GET /hamali-work?status=PENDING|APPROVED|REJECTED|ALL - entries plus suggested rates. */
export async function listHamaliWork(req: Request, res: Response) {
  const status = String(req.query.status ?? 'PENDING').toUpperCase();
  const where = status === 'ALL' ? {} : { status: status as 'PENDING' | 'APPROVED' | 'REJECTED' };
  const rows = await prisma.hamaliWorkEntry.findMany({
    where,
    orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
    take: status === 'PENDING' ? 500 : 300,
  });

  const suggestedRates = await getSuggestedRates();

  // Bags already approved for the same work on the same day: the crew raised its
  // count after approval, and this pending line is only the extra.
  const keyOf = (r: { date: Date; type: string }) => `${r.date.toISOString().slice(0, 10)}|${r.type}`;
  const approvedBags = new Map<string, number>();
  const pendingDates = [...new Set(rows.filter((r) => r.status === 'PENDING').map((r) => r.date.getTime()))];
  if (pendingDates.length) {
    const approved = await prisma.hamaliWorkEntry.findMany({
      where: { status: 'APPROVED', date: { in: pendingDates.map((t) => new Date(t)) } },
    });
    for (const r of approved) approvedBags.set(keyOf(r), (approvedBags.get(keyOf(r)) ?? 0) + bagsOf(r));
  }

  res.json({
    entries: rows.map((r) => ({ ...r, approvedBags: r.status === 'PENDING' ? approvedBags.get(keyOf(r)) ?? 0 : 0 })),
    suggestedRates,
  });
}

const approveItem = z.object({
  id: z.string().min(1),
  rate: z.coerce.number().positive(),
  // The owner may correct the crew's bag count before approving.
  bags: z.coerce.number().int().positive().optional().nullable(),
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
  // Older transfer entries were kg-only; everything else is bags.
  const bags = item.bags ?? entry.bags ?? (entry.weightKg ? Math.round(entry.weightKg / PAPPU_BAG_KG) : null);
  const note = [entry.note, `crew entry${entry.enteredBy ? ` by ${entry.enteredBy}` : ''}`].filter(Boolean).join(' · ');
  try {
    const cost = await recordManualHamaliCost(
      transfer
        ? { date: entry.date, type: entry.type, bags, ratePerTonne: item.rate, lorryNumber: entry.lorryNumber, note }
        : { date: entry.date, type: entry.type, bags, ratePerBag: item.rate, note },
      userId,
    );
    return prisma.hamaliWorkEntry.update({
      where: { id: entry.id },
      data: { manualHamaliCostId: cost.id, bags, weightKg: transfer ? cost.weightKg : null },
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
  const entry = await prisma.hamaliWorkEntry.findUnique({ where: { id: String(req.params.id) } });
  if (!entry) throw new HttpError(404, 'Entry not found');
  const resent = await prisma.hamaliWorkEntry.count({
    where: { date: entry.date, type: entry.type, status: { in: ['PENDING', 'APPROVED'] }, createdAt: { gt: entry.createdAt } },
  });
  if (resent) throw new HttpError(409, 'The crew has already sent a corrected count for this work.');
  const { count } = await prisma.hamaliWorkEntry.updateMany({
    where: { id: String(req.params.id), status: 'REJECTED' },
    data: { status: 'PENDING', rejectReason: null, reviewedBy: null, reviewedAt: null },
  });
  if (!count) throw new HttpError(409, 'Only a rejected entry can be reopened.');
  res.json({ ok: true });
}

// ───────────────── one-press approval from the owner's WhatsApp ─────────────────

/**
 * POST /public/hamali-approve/:token - the "Approve" button on the owner's
 * WhatsApp alert. The token (signed, see hamaliWorkNotify.service) names the
 * burst of entries that alert summarised; approving books each at the usual
 * rate (the last one charged). Entries with no usual rate, or already
 * reviewed / taken back by the crew, are left for the app. Idempotent.
 */
export async function approveFromWhatsapp(req: Request, res: Response) {
  const win = verifyApproveToken(String(req.params.token));
  if (!win) throw new HttpError(404, 'This approval link is not valid or has expired.');
  const rows = await prisma.hamaliWorkEntry.findMany({
    where: { createdAt: { gte: new Date(win.from * 1000), lte: new Date(win.to * 1000) } },
    orderBy: { createdAt: 'asc' },
  });
  const rates = await getSuggestedRates();
  let approved = 0;
  let needRate = 0;
  const already = rows.filter((r) => r.status !== 'PENDING').length;
  for (const r of rows.filter((x) => x.status === 'PENDING')) {
    const rate = rates[r.type];
    if (rate == null || rate <= 0) { needRate++; continue; }
    try {
      await approveOne({ id: r.id, rate }, null);
      approved++;
    } catch {
      needRate++;
    }
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json({ approved, needRate, already, total: rows.length });
}

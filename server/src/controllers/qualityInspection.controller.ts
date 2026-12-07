import type { Request, Response } from 'express';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Prisma, QualityInspectionStatus } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { waCopyPath } from '../lib/waVideo.js';
import { HttpError } from '../lib/httpError.js';
import {
  MAX_PHOTO_BYTES,
  MAX_THUMB_BYTES,
  MAX_VIDEO_BYTES,
  MAX_VIDEO_SECONDS,
  PHOTO_MIMES,
  SHOT_SLOTS,
  VIDEO_MIMES,
  baseMime,
  cleanRatings,
  extForMime,
  missingRequiredSlots,
  activeSlotByKey,
  ACTIVE_SLOTS,
  sniffMatches,
} from '../lib/qualityRules.js';
import {
  createUploadUrl,
  hashToken,
  headObject,
  inspectionForToken,
  inspectorLink,
  publicAppUrl,
  isEditable,
  linkStockIns,
  listParameters,
  newToken,
  normaliseLorry,
  removeObjects,
  scoreFor,
  signedUrls,
  sweepStaleUploads,
} from '../services/qualityInspection.service.js';
import {
  RELATED_TYPE,
  alertOwnersSubmitted,
  buildReportCard,
  buildReportPdf,
  sendReportToParty,
  sendVideosToOwners,
  sendUploadLink,
  type SendOutcome,
} from '../services/qualityNotify.service.js';
import { logger } from '../lib/logger.js';
import { lastRetentionRun, maybeRunQualityRetention, retentionDays, RETENTION_ENABLED } from '../services/qualityRetention.service.js';
import { supplierSummary, supplierTable } from '../services/qualitySuppliers.service.js';
import { flagCount, runAiCheck } from '../services/qualityAi.service.js';
import { lorryCandidates } from '../lib/qualityLorry.js';
import QRCode from 'qrcode';
import { bayKey, bayKeyMatches, mintBayToken } from '../lib/qualityBay.js';
import { maybeRenewLinks, maybeCatchUpAutoStarts } from '../services/qualityAuto.service.js';

async function actorName(req: Request): Promise<string | null> {
  if (!req.user?.userId) return null;
  const u = await prisma.user.findUnique({ where: { id: req.user.userId }, select: { name: true } });
  return u?.name ?? null;
}

/** Sends the hamali team the link unless the caller opted out ({ notify: false }). */
async function maybeNotify(req: Request, args: { inspectionId: string; lorryNumber: string; poNumber: string | null; token: string }): Promise<SendOutcome | null> {
  if (req.body && typeof req.body === 'object' && (req.body as { notify?: unknown }).notify === false) return null;
  return sendUploadLink(args);
}

async function poNumberOf(purchaseOrderId: string): Promise<string | null> {
  const po = await prisma.purchaseOrder.findUnique({ where: { id: purchaseOrderId }, select: { poNumber: true } });
  return po?.poNumber ?? null;
}

const STATUSES: QualityInspectionStatus[] = ['AWAITING_UPLOAD', 'RESHOOT', 'SUBMITTED', 'APPROVED', 'REJECTED', 'SENT_TO_PARTY'];

function paramDto(p: { key: string; label: string; labelHi: string | null; labelBho: string | null; hint: string | null; weight: number; active: boolean; higherIsBetter: boolean }) {
  return { key: p.key, label: p.label, labelHi: p.labelHi, labelBho: p.labelBho, hint: p.hint, weight: p.weight, active: p.active, higherIsBetter: p.higherIsBetter };
}

type MediaRow = {
  id: string; kind: 'PHOTO' | 'VIDEO'; slot: string; storagePath: string; thumbPath: string | null;
  mime: string; bytes: number; durationSec: number | null; includeInReport: boolean; capturedAt: Date | null;
  purgedAt?: Date | null;
};

/**
 * Signed URLs for display. A purged file (retention removed the full-size
 * photo/video) keeps its thumbnail: `url` is null and `purged` says why.
 */
async function mediaDtos(media: MediaRow[], opts: { full: boolean }) {
  const paths = media.flatMap((m) => m.purgedAt
    ? [m.thumbPath ?? '']
    : [m.thumbPath ?? '', opts.full ? m.storagePath : (m.thumbPath ? '' : m.storagePath)]);
  const urls = await signedUrls(paths);
  return media.map((m) => ({
    id: m.id,
    kind: m.kind,
    slot: m.slot,
    mime: m.mime,
    bytes: m.bytes,
    durationSec: m.durationSec,
    includeInReport: m.includeInReport,
    capturedAt: m.capturedAt,
    purged: !!m.purgedAt,
    thumbUrl: (m.thumbPath && urls.get(m.thumbPath)) || (m.kind === 'PHOTO' && !m.purgedAt ? urls.get(m.storagePath) ?? null : null),
    url: opts.full && !m.purgedAt ? urls.get(m.storagePath) ?? null : null,
  }));
}

// ═════════════════════════════ inspector (public, token) ═════════════════════

/** GET /public/quality/:token - what the inspector page needs to render. */
export async function getInspectorView(req: Request, res: Response) {
  const row = await inspectionForToken(String(req.params.token));
  const params = await listParameters({ activeOnly: true });
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    lorryNumber: row.lorryNumber,
    poNumber: row.purchaseOrder.poNumber,
    partyName: row.party.name,
    status: row.status,
    editable: isEditable(row.status),
    reshootReason: row.reshootReason,
    ratings: row.ratings,
    totalBags: row.totalBags,
    damagedBags: row.damagedBags,
    wetBags: row.wetBags,
    inspectorName: row.inspectorName,
    inspectorRemarks: row.inspectorRemarks,
    parameters: params.map(paramDto),
    slots: ACTIVE_SLOTS,
    limits: { photoBytes: MAX_PHOTO_BYTES, videoBytes: MAX_VIDEO_BYTES, videoSeconds: MAX_VIDEO_SECONDS },
    media: await mediaDtos(row.media, { full: false }),
  });
}

const uploadSchema = z.object({
  slot: z.string().min(1).max(40),
  mime: z.string().min(3).max(100),
  bytes: z.number().int().positive(),
  thumb: z.boolean().optional(),
});

/** POST /public/quality/:token/uploads - reserve a slot and hand back signed upload URLs. */
export async function createInspectorUpload(req: Request, res: Response) {
  const row = await inspectionForToken(String(req.params.token));
  if (!isEditable(row.status)) throw new HttpError(409, 'This inspection is already submitted.');
  const body = uploadSchema.parse(req.body);
  const slot = activeSlotByKey(body.slot);
  if (!slot) throw new HttpError(400, 'Unknown photo slot.');
  const mime = baseMime(body.mime);
  const allowed: readonly string[] = slot.kind === 'PHOTO' ? PHOTO_MIMES : VIDEO_MIMES;
  if (!allowed.includes(mime)) {
    throw new HttpError(400, slot.kind === 'PHOTO' ? 'Only JPEG/WebP photos.' : 'This video format is not supported. Record inside the page.');
  }
  const max = slot.kind === 'PHOTO' ? MAX_PHOTO_BYTES : MAX_VIDEO_BYTES;
  if (body.bytes > max) {
    throw new HttpError(413, slot.kind === 'PHOTO' ? 'Photo is too large.' : `Video is too large (max ${Math.round(max / 1048576)} MB). Record a shorter clip.`);
  }

  await sweepStaleUploads(row.id);
  // Only confirmed uploads count: a reservation left by a failed attempt must
  // not block the retry (the sweep removes it later).
  const inSlot = await prisma.qualityMedia.count({ where: { inspectionId: row.id, slot: slot.key, uploaded: true } });
  if (inSlot >= slot.max) throw new HttpError(409, `Only ${slot.max} allowed for "${slot.label}". Delete one first.`);

  const name = randomBytes(16).toString('hex');
  const storagePath = `${row.id}/${name}.${extForMime(mime)}`;
  const thumbPath = body.thumb ? `${row.id}/${name}_t.jpg` : null;
  const [uploadUrl, thumbUploadUrl] = await Promise.all([
    createUploadUrl(storagePath),
    thumbPath ? createUploadUrl(thumbPath) : Promise.resolve(null),
  ]);
  const media = await prisma.qualityMedia.create({
    data: { inspectionId: row.id, kind: slot.kind, slot: slot.key, storagePath, thumbPath, mime, bytes: body.bytes },
  });
  res.status(201).json({ mediaId: media.id, uploadUrl, thumbUploadUrl });
}

const completeSchema = z.object({
  durationSec: z.number().min(0).max(600).optional(),
  capturedAt: z.string().datetime().optional(),
});

/** POST /public/quality/:token/uploads/:mediaId/complete - verify the bytes and mark it uploaded. */
export async function completeInspectorUpload(req: Request, res: Response) {
  const row = await inspectionForToken(String(req.params.token));
  if (!isEditable(row.status)) throw new HttpError(409, 'This inspection is already submitted.');
  const body = completeSchema.parse(req.body ?? {});
  const media = await prisma.qualityMedia.findFirst({ where: { id: String(req.params.mediaId), inspectionId: row.id } });
  if (!media) throw new HttpError(404, 'Upload not found.');

  const reject = async (msg: string): Promise<never> => {
    await removeObjects([media.storagePath, media.thumbPath ?? '']);
    await prisma.qualityMedia.delete({ where: { id: media.id } });
    throw new HttpError(400, msg);
  };

  const main = await headObject(media.storagePath);
  if (!main) throw new HttpError(409, 'The file has not arrived yet. Try again.');
  if (!sniffMatches(main.head, media.mime)) await reject('That file is not a real photo/video.');
  const max = media.kind === 'PHOTO' ? MAX_PHOTO_BYTES : MAX_VIDEO_BYTES;
  if (main.size > max) await reject('File is too large.');
  if (media.kind === 'VIDEO' && body.durationSec && body.durationSec > MAX_VIDEO_SECONDS + 5) {
    await reject(`Video is longer than ${MAX_VIDEO_SECONDS} seconds.`);
  }

  let thumbPath = media.thumbPath;
  if (thumbPath) {
    const thumb = await headObject(thumbPath);
    // A missing or bad thumbnail is not worth failing the upload over: drop it.
    if (!thumb || !sniffMatches(thumb.head, 'image/jpeg') || thumb.size > MAX_THUMB_BYTES) {
      if (thumb) await removeObjects([thumbPath]);
      thumbPath = null;
    }
  }

  const updated = await prisma.qualityMedia.update({
    where: { id: media.id },
    data: {
      uploaded: true,
      bytes: main.size,
      thumbPath,
      durationSec: body.durationSec ?? null,
      capturedAt: body.capturedAt ? new Date(body.capturedAt) : new Date(),
    },
  });
  const [dto] = await mediaDtos([updated], { full: false });
  res.json(dto);
}

/** DELETE /public/quality/:token/uploads/:mediaId */
export async function deleteInspectorUpload(req: Request, res: Response) {
  const row = await inspectionForToken(String(req.params.token));
  if (!isEditable(row.status)) throw new HttpError(409, 'This inspection is already submitted.');
  const media = await prisma.qualityMedia.findFirst({ where: { id: String(req.params.mediaId), inspectionId: row.id } });
  if (!media) return void res.json({ ok: true });
  await removeObjects([media.storagePath, media.thumbPath ?? '']);
  await prisma.qualityMedia.delete({ where: { id: media.id } });
  res.json({ ok: true });
}

const submitSchema = z.object({
  ratings: z.record(z.string(), z.number()),
  totalBags: z.number().int().min(0).max(100000).nullable().optional(),
  damagedBags: z.number().int().min(0).max(100000).nullable().optional(),
  wetBags: z.number().int().min(0).max(100000).nullable().optional(),
  inspectorName: z.string().trim().max(80).optional(),
  remarks: z.string().trim().max(1000).optional(),
});

/** POST /public/quality/:token/submit */
export async function submitInspection(req: Request, res: Response) {
  const row = await inspectionForToken(String(req.params.token));
  if (!isEditable(row.status)) throw new HttpError(409, 'This inspection is already submitted.');
  const body = submitSchema.parse(req.body);
  const params = await listParameters({ activeOnly: true });
  const ratings = cleanRatings(body.ratings, params.map((p) => p.key));
  const unrated = params.filter((p) => ratings[p.key] === undefined);
  if (unrated.length) throw new HttpError(400, `Rate every item: ${unrated.map((p) => p.label).join(', ')}.`);

  const missing = missingRequiredSlots(row.media.map((m) => m.slot));
  if (missing.length) throw new HttpError(400, `Still needed: ${missing.map((s) => s.label).join(', ')}.`);
  const total = body.totalBags ?? null;
  if (total !== null && ((body.damagedBags ?? 0) > total || (body.wetBags ?? 0) > total)) {
    throw new HttpError(400, 'Damaged/wet bags cannot be more than total bags.');
  }

  const { score, grade } = scoreFor(ratings, params);
  await prisma.qualityInspection.update({
    where: { id: row.id },
    data: {
      ratings,
      inspectorRatings: ratings,
      totalBags: total,
      damagedBags: body.damagedBags ?? null,
      wetBags: body.wetBags ?? null,
      inspectorName: body.inspectorName || null,
      inspectorRemarks: body.remarks || null,
      score,
      grade,
      status: 'SUBMITTED',
      submittedAt: new Date(),
      reshootReason: null,
    },
  });
  await sweepStaleUploads(row.id);
  res.json({ ok: true, score, grade });
  // After the response: building the card downloads photos and renders, which
  // the inspector should not wait on. Logged, never thrown.
  // The Gemini pre-check is no longer run automatically: the owner dropped it
  // from the review page (7-Dec-2026). The /ai-check endpoint stays for now.
  void alertOwnersSubmitted(row.id).then((r) => {
    if (!r.ok && !r.skipped) logger.warn(`[quality] owner alert for ${row.id}: ${r.error}`);
  });
}

// ═════════════════════════════ owners (authenticated) ════════════════════════

/** GET /quality-inspections/options - POs a new inspection can be opened against, and the hamali team. */
export async function getQualityOptions(_req: Request, res: Response) {
  const since = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000);
  const [pos, hamali, pendingTickets] = await Promise.all([
    prisma.purchaseOrder.findMany({
      where: { status: { in: ['PENDING', 'ARRIVED'] }, poDate: { gte: since } },
      select: {
        id: true, poNumber: true, poDate: true, tonnageKg: true, party: { select: { id: true, name: true } },
        inboundBookings: { select: { lorryNumber: true, status: true, createdAt: true } },
        stockIns: { select: { lorryNumber: true, arrivalDate: true } },
      },
      orderBy: { poDate: 'desc' },
      take: 300,
    }),
    prisma.party.findMany({ where: { type: 'HAMALI_TEAM' }, select: { id: true, name: true, phone: true } }),
    // Loaded lorries weighed in and waiting for their second weight: the ones being unloaded now.
    prisma.weighbridgeTicket.findMany({
      where: { status: 'PENDING_SECOND', loadType: 'LOAD', createdAt: { gte: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000) } },
      select: { vehicleNumber: true, partyName: true, createdAt: true },
      take: 100,
    }),
  ]);
  const inspected = await prisma.qualityInspection.findMany({
    where: { purchaseOrderId: { in: pos.map((p) => p.id) } },
    select: { purchaseOrderId: true, lorryNumber: true },
  });
  res.json({
    purchaseOrders: pos.map(({ inboundBookings, stockIns, ...p }) => ({
      ...p,
      lorries: lorryCandidates({
        partyName: p.party.name,
        pendingTickets,
        bookings: inboundBookings,
        stockIns,
        inspected: inspected.filter((i) => i.purchaseOrderId === p.id).map((i) => i.lorryNumber),
      }),
    })),
    hamaliTeams: hamali,
  });
}

/** GET /quality-inspections?status=&take= */
export async function listQualityInspections(req: Request, res: Response) {
  const status = typeof req.query.status === 'string' && STATUSES.includes(req.query.status as QualityInspectionStatus)
    ? (req.query.status as QualityInspectionStatus)
    : undefined;
  const take = Math.min(Number(req.query.take) || 200, 500);
  const rows = await prisma.qualityInspection.findMany({
    where: status ? { status } : {},
    orderBy: { createdAt: 'desc' },
    take,
    include: {
      purchaseOrder: { select: { poNumber: true } },
      party: { select: { name: true } },
      media: {
        where: { uploaded: true },
        select: { kind: true, thumbPath: true, storagePath: true, slot: true, purgedAt: true },
        orderBy: { createdAt: 'asc' },
      },
    },
  });
  await linkStockIns(rows);

  // One cover thumbnail per row, signed in a single storage call.
  const covers = rows.map((r) => {
    const m = r.media.find((x) => x.slot === 'load_top') ?? r.media.find((x) => x.kind === 'PHOTO');
    return m ? (m.thumbPath ?? (m.purgedAt ? null : m.storagePath)) : null;
  });
  const urls = await signedUrls(covers.filter((c): c is string => !!c));

  res.json(rows.map((r, i) => ({
    id: r.id,
    lorryNumber: r.lorryNumber,
    poNumber: r.purchaseOrder.poNumber,
    purchaseOrderId: r.purchaseOrderId,
    partyName: r.party.name,
    stockInId: r.stockInId,
    status: r.status,
    score: r.score,
    grade: r.grade,
    totalBags: r.totalBags,
    damagedBags: r.damagedBags,
    wetBags: r.wetBags,
    photos: r.media.filter((m) => m.kind === 'PHOTO').length,
    videos: r.media.filter((m) => m.kind === 'VIDEO').length,
    coverUrl: covers[i] ? urls.get(covers[i]!) ?? null : null,
    origin: r.origin,
    linkRenewals: r.linkRenewals,
    aiFlags: flagCount(r.aiAssessment),
    aiChecked: !!r.aiAssessedAt,
    tokenExpiresAt: r.tokenExpiresAt,
    submittedAt: r.submittedAt,
    approvedAt: r.approvedAt,
    createdAt: r.createdAt,
  })));
}

/** GET /quality-inspections/summary - counts and storage use (from the DB, no storage API call). */
export async function getQualitySummary(_req: Request, res: Response) {
  const [byStatus, bytes, avg] = await Promise.all([
    prisma.qualityInspection.groupBy({ by: ['status'], _count: { _all: true } }),
    prisma.qualityMedia.groupBy({ by: ['kind'], where: { purgedAt: null, uploaded: true }, _sum: { bytes: true }, _count: { _all: true } }),
    prisma.qualityInspection.aggregate({
      where: { score: { not: null }, submittedAt: { gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) } },
      _avg: { score: true },
      _count: { _all: true },
    }),
  ]);
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<QualityInspectionStatus, number>;
  for (const r of byStatus) counts[r.status] = r._count._all;
  const storage = { photoBytes: 0, videoBytes: 0, photos: 0, videos: 0 };
  for (const b of bytes) {
    if (b.kind === 'PHOTO') { storage.photoBytes = b._sum.bytes ?? 0; storage.photos = b._count._all; }
    else { storage.videoBytes = b._sum.bytes ?? 0; storage.videos = b._count._all; }
  }
  // Free Render sleeps through the 03:55 cron; opening this page catches up (at most once per ~day).
  maybeRunQualityRetention();
  maybeRenewLinks();
  maybeCatchUpAutoStarts();
  const lastRun = await lastRetentionRun();
  res.json({
    counts,
    retention: { enabled: RETENTION_ENABLED, ...retentionDays(), lastRunAt: lastRun },
    storage: { ...storage, limitBytes: Number(process.env.QUALITY_STORAGE_BUDGET_BYTES) || 700 * 1024 * 1024 },
    avgScore30d: avg._avg.score === null ? null : Math.round(avg._avg.score),
    scored30d: avg._count._all,
  });
}

const createSchema = z.object({
  purchaseOrderId: z.string().min(1),
  lorryNumber: z.string().trim().min(4).max(20),
});

/** POST /quality-inspections - open an inspection and mint the inspector link. */
export async function createQualityInspection(req: Request, res: Response) {
  const body = createSchema.parse(req.body);
  const po = await prisma.purchaseOrder.findUnique({ where: { id: body.purchaseOrderId }, select: { id: true, partyId: true } });
  if (!po) throw new HttpError(404, 'Purchase order not found.');
  const lorryNumber = body.lorryNumber.toUpperCase().replace(/\s+/g, ' ');

  const open = await prisma.qualityInspection.findFirst({
    where: { purchaseOrderId: po.id, lorryNumber, status: { in: ['AWAITING_UPLOAD', 'RESHOOT', 'SUBMITTED'] } },
    select: { id: true },
  });
  if (open) throw new HttpError(409, 'An inspection for this lorry is already open. Use "New link" on it instead.');

  const t = newToken();
  const row = await prisma.qualityInspection.create({
    data: {
      purchaseOrderId: po.id,
      partyId: po.partyId,
      lorryNumber,
      tokenHash: t.tokenHash,
      tokenExpiresAt: t.tokenExpiresAt,
      createdBy: await actorName(req),
    },
  });
  const notified = await maybeNotify(req, { inspectionId: row.id, lorryNumber, poNumber: await poNumberOf(po.id), token: t.token });
  res.status(201).json({ id: row.id, token: t.token, link: inspectorLink(t.token), tokenExpiresAt: t.tokenExpiresAt, notified });
}

async function loadOwned(id: string) {
  const row = await prisma.qualityInspection.findUnique({ where: { id } });
  if (!row) throw new HttpError(404, 'Inspection not found.');
  return row;
}

/** GET /quality-inspections/:id - full detail with signed media URLs. */
export async function getQualityInspection(req: Request, res: Response) {
  const id = String(req.params.id);
  await sweepStaleUploads(id);
  const row = await prisma.qualityInspection.findUnique({
    where: { id },
    include: {
      purchaseOrder: { select: { poNumber: true, poDate: true, pricePerKg: true } },
      party: { select: { name: true, phone: true } },
      stockIn: { select: { id: true, arrivalDate: true, rvpKataKg: true } },
      media: { where: { uploaded: true }, orderBy: { createdAt: 'asc' } },
    },
  });
  if (!row) throw new HttpError(404, 'Inspection not found.');
  if (!row.stockInId) await linkStockIns([row]);
  const params = await listParameters();
  const { tokenHash: _tokenHash, reportTokenHash: _reportTokenHash, ...safe } = row;
  const [cardUrls, sends] = await Promise.all([
    row.reportCardPath ? signedUrls([row.reportCardPath]) : Promise.resolve(new Map<string, string>()),
    prisma.whatsAppLog.findMany({
      where: { relatedType: RELATED_TYPE, relatedId: row.id },
      orderBy: { createdAt: 'desc' },
      take: 30,
      select: { id: true, template: true, phone: true, status: true, errorMessage: true, createdAt: true },
    }),
  ]);
  res.json({
    ...safe,
    reportCardUrl: row.reportCardPath ? cardUrls.get(row.reportCardPath) ?? null : null,
    reportLinkActive: !!row.reportTokenExpiresAt && row.reportTokenExpiresAt.getTime() > Date.now(),
    sends,
    deductionAmount: row.deductionAmount === null ? null : Number(row.deductionAmount),
    purchaseOrder: { ...row.purchaseOrder, pricePerKg: Number(row.purchaseOrder.pricePerKg) },
    media: await mediaDtos(row.media, { full: true }),
    parameters: params.map(paramDto),
    slots: SHOT_SLOTS,
  });
}

const reviewSchema = z.object({
  ratings: z.record(z.string(), z.number()).optional(),
  totalBags: z.number().int().min(0).nullable().optional(),
  damagedBags: z.number().int().min(0).nullable().optional(),
  wetBags: z.number().int().min(0).nullable().optional(),
  ownerRemarks: z.string().trim().max(2000).nullable().optional(),
  deductionKg: z.number().int().min(0).nullable().optional(),
  deductionAmount: z.number().min(0).nullable().optional(),
  includeMediaIds: z.array(z.string()).optional(),
  // Move to another PO (e.g. auto-start picked the wrong one of a party's POs).
  purchaseOrderId: z.string().min(1).optional(),
});

/** PATCH /quality-inspections/:id - owner adjustments (ratings, counts, deduction, media selection). */
export async function reviewQualityInspection(req: Request, res: Response) {
  const row = await loadOwned(String(req.params.id));
  if (row.status === 'SENT_TO_PARTY') throw new HttpError(409, 'Already sent to the party; it can no longer be changed.');
  const body = reviewSchema.parse(req.body);
  const params = await listParameters();
  const data: Prisma.QualityInspectionUpdateInput = {};

  if (body.ratings) {
    const ratings = { ...(row.ratings as Record<string, number>), ...cleanRatings(body.ratings, params.map((p) => p.key)) };
    const { score, grade } = scoreFor(ratings, params);
    Object.assign(data, { ratings, score, grade });
  }
  for (const k of ['totalBags', 'damagedBags', 'wetBags', 'ownerRemarks', 'deductionKg', 'deductionAmount'] as const) {
    if (body[k] !== undefined) (data as Record<string, unknown>)[k] = body[k];
  }
  if (body.purchaseOrderId && body.purchaseOrderId !== row.purchaseOrderId) {
    const po = await prisma.purchaseOrder.findUnique({ where: { id: body.purchaseOrderId }, select: { id: true, partyId: true } });
    if (!po) throw new HttpError(404, 'Purchase order not found.');
    data.purchaseOrder = { connect: { id: po.id } };
    data.party = { connect: { id: po.partyId } };
    // Re-linked to the right stock-in lazily (by PO + lorry) on the next read.
    data.stockIn = { disconnect: true };
  }
  data.reviewedBy = await actorName(req);

  await prisma.$transaction(async (tx) => {
    await tx.qualityInspection.update({ where: { id: row.id }, data });
    if (body.includeMediaIds) {
      await tx.qualityMedia.updateMany({ where: { inspectionId: row.id }, data: { includeInReport: false } });
      await tx.qualityMedia.updateMany({
        where: { inspectionId: row.id, id: { in: body.includeMediaIds } },
        data: { includeInReport: true },
      });
    }
  });
  res.json({ ok: true });
}

/** POST /quality-inspections/:id/link - mint a fresh inspector link (old one stops working). */
export async function renewQualityLink(req: Request, res: Response) {
  const row = await loadOwned(String(req.params.id));
  if (!isEditable(row.status)) throw new HttpError(409, 'This inspection is already submitted. Use "Ask for re-shoot" to reopen it.');
  const t = newToken();
  await prisma.qualityInspection.update({ where: { id: row.id }, data: { tokenHash: t.tokenHash, tokenExpiresAt: t.tokenExpiresAt } });
  const notified = await maybeNotify(req, { inspectionId: row.id, lorryNumber: row.lorryNumber, poNumber: await poNumberOf(row.purchaseOrderId), token: t.token });
  res.json({ token: t.token, link: inspectorLink(t.token), tokenExpiresAt: t.tokenExpiresAt, notified });
}

const reasonSchema = z.object({ reason: z.string().trim().min(2).max(500) });

/** POST /quality-inspections/:id/reshoot - reopen for the inspector with a reason and a new link. */
export async function requestReshoot(req: Request, res: Response) {
  const row = await loadOwned(String(req.params.id));
  if (row.status === 'SENT_TO_PARTY') throw new HttpError(409, 'Already sent to the party.');
  const { reason } = reasonSchema.parse(req.body);
  const t = newToken();
  await prisma.qualityInspection.update({
    where: { id: row.id },
    data: { status: 'RESHOOT', reshootReason: reason, tokenHash: t.tokenHash, tokenExpiresAt: t.tokenExpiresAt, approvedAt: null },
  });
  const notified = await maybeNotify(req, { inspectionId: row.id, lorryNumber: row.lorryNumber, poNumber: await poNumberOf(row.purchaseOrderId), token: t.token });
  res.json({ token: t.token, link: inspectorLink(t.token), tokenExpiresAt: t.tokenExpiresAt, notified });
}

const keepSchema = z.object({ keep: z.boolean() });

/** POST /quality-inspections/:id/keep - dispute hold: retention leaves this inspection's media alone. */
export async function setKeepMedia(req: Request, res: Response) {
  const row = await loadOwned(String(req.params.id));
  const { keep } = keepSchema.parse(req.body);
  await prisma.qualityInspection.update({ where: { id: row.id }, data: { keepMedia: keep } });
  res.json({ ok: true, keepMedia: keep });
}

/** GET /quality-inspections/suppliers - every supplier's quality track record, worst first. */
export async function getSupplierQuality(_req: Request, res: Response) {
  res.json(await supplierTable());
}

/** GET /quality-inspections/suppliers/:partyId - one supplier (null when never inspected). */
export async function getSupplierQualityOne(req: Request, res: Response) {
  res.json(await supplierSummary(String(req.params.partyId)));
}

/** POST /quality-inspections/:id/ai-check - (re)run the Gemini pre-check now and return it. */
export async function rerunAiCheck(req: Request, res: Response) {
  const row = await loadOwned(String(req.params.id));
  if (row.status === 'AWAITING_UPLOAD' || row.status === 'RESHOOT') throw new HttpError(409, 'Wait for the inspector to submit first.');
  const result = await runAiCheck(row.id);
  if (!result) {
    const after = await prisma.qualityInspection.findUnique({ where: { id: row.id }, select: { aiError: true } });
    throw new HttpError(502, after?.aiError ?? 'The AI check failed.');
  }
  res.json(result);
}

/** POST /quality-inspections/:id/card - (re)build the report card and return it, to preview before sending. */
export async function previewReportCard(req: Request, res: Response) {
  const row = await loadOwned(String(req.params.id));
  if (row.score === null) throw new HttpError(400, 'Every parameter needs a rating first.');
  const draft = row.status !== 'APPROVED' && row.status !== 'SENT_TO_PARTY';
  const path = await buildReportCard(row.id, { draft });
  const urls = await signedUrls([path]);
  res.json({ url: urls.get(path) ?? null, draft });
}

/**
 * POST /quality-inspections/:id/report-pdf - build the party PDF and return a
 * signed URL so the owner can open the real report in-app (Quality page and the
 * Verification screen). Always written to the preview path, so it never
 * overwrites the PDF that was actually sent to the party.
 */
export async function previewReportPdf(req: Request, res: Response) {
  const row = await loadOwned(String(req.params.id));
  if (row.score === null) throw new HttpError(400, 'Every parameter needs a rating first.');
  const path = await buildReportPdf(row.id, null, { draft: true });
  const urls = await signedUrls([path]);
  res.json({ url: urls.get(path) ?? null });
}

/**
 * GET /quality-inspections/for-stockin/:stockInId - the latest non-rejected
 * inspection for a stocked-in lorry (null if none), so the Verification screen
 * can show its grade and offer to view/send the report. Links lazily by
 * PO + lorry when the inspection predates the stock-in row.
 */
export async function getInspectionForStockIn(req: Request, res: Response) {
  const stockInId = String(req.params.stockInId);
  let row = await prisma.qualityInspection.findFirst({
    where: { stockInId, status: { not: 'REJECTED' } },
    orderBy: { createdAt: 'desc' },
    select: { id: true, status: true, score: true, grade: true, sentToPartyAt: true, damagedBags: true, deductionKg: true, deductionAmount: true, party: { select: { name: true, phone: true } } },
  });
  if (!row) {
    // Unloading precedes the stock-in, so an inspection may not be linked yet:
    // match it by the stock-in's PO + normalised lorry number.
    const si = await prisma.stockIn.findUnique({ where: { id: stockInId }, select: { purchaseOrderId: true, lorryNumber: true } });
    if (si) {
      const cands = await prisma.qualityInspection.findMany({
        where: { purchaseOrderId: si.purchaseOrderId, status: { not: 'REJECTED' } },
        orderBy: { createdAt: 'desc' },
        select: { id: true, lorryNumber: true, stockInId: true, status: true, score: true, grade: true, sentToPartyAt: true, damagedBags: true, deductionKg: true, deductionAmount: true, party: { select: { name: true, phone: true } } },
      });
      const hit = cands.find((c) => normaliseLorry(c.lorryNumber) === normaliseLorry(si.lorryNumber));
      if (hit) {
        if (!hit.stockInId) await prisma.qualityInspection.update({ where: { id: hit.id }, data: { stockInId } }).catch(() => {});
        const { lorryNumber: _l, stockInId: _s, ...rest } = hit;
        row = rest;
      }
    }
  }
  if (!row) return void res.json(null);
  res.json({
    id: row.id,
    status: row.status,
    score: row.score,
    grade: row.grade,
    sentToPartyAt: row.sentToPartyAt,
    damagedBags: row.damagedBags,
    deductionKg: row.deductionKg,
    deductionAmount: row.deductionAmount === null ? null : Number(row.deductionAmount),
    partyName: row.party.name,
    partyPhone: row.party.phone,
  });
}

/** POST /quality-inspections/:id/send-to-party - report card + gallery link, then the video. */
export async function sendToParty(req: Request, res: Response) {
  const result = await sendReportToParty(String(req.params.id), await actorName(req));
  res.json(result);
}

/** POST /quality-inspections/:id/send-videos-to-owners - re-send the unloading videos to the owners. */
export async function sendOwnerVideos(req: Request, res: Response) {
  const row = await loadOwned(String(req.params.id));
  if (row.status === 'AWAITING_UPLOAD') throw new HttpError(409, 'Nothing uploaded yet.');
  res.json(await sendVideosToOwners(row.id));
}

/** POST /quality-inspections/:id/approve */
export async function approveQualityInspection(req: Request, res: Response) {
  const row = await loadOwned(String(req.params.id));
  if (row.status !== 'SUBMITTED' && row.status !== 'REJECTED') {
    throw new HttpError(409, row.status === 'APPROVED' || row.status === 'SENT_TO_PARTY' ? 'Already approved.' : 'Wait for the inspector to submit first.');
  }
  if (row.score === null) throw new HttpError(400, 'Every parameter needs a rating before approval.');
  const included = await prisma.qualityMedia.count({ where: { inspectionId: row.id, uploaded: true, includeInReport: true, purgedAt: null } });
  if (included === 0) throw new HttpError(400, 'Select at least one photo or video for the party report.');
  await prisma.qualityInspection.update({
    where: { id: row.id },
    // The link is retired on approval: nothing more should be uploaded.
    data: { status: 'APPROVED', approvedAt: new Date(), reviewedBy: await actorName(req), rejectReason: null, tokenHash: null, tokenExpiresAt: null },
  });
  res.json({ ok: true });
}

/** POST /quality-inspections/:id/reject - not sent to the party (e.g. wrong lorry). */
export async function rejectQualityInspection(req: Request, res: Response) {
  const row = await loadOwned(String(req.params.id));
  if (row.status === 'SENT_TO_PARTY') throw new HttpError(409, 'Already sent to the party.');
  const { reason } = reasonSchema.parse(req.body);
  await prisma.qualityInspection.update({
    where: { id: row.id },
    data: { status: 'REJECTED', rejectReason: reason, reviewedBy: await actorName(req), approvedAt: null, tokenHash: null, tokenExpiresAt: null },
  });
  res.json({ ok: true });
}

/** DELETE /quality-inspections/:id - removes the inspection and its stored media. */
export async function deleteQualityInspection(req: Request, res: Response) {
  const row = await loadOwned(String(req.params.id));
  if (row.status === 'SENT_TO_PARTY') throw new HttpError(409, 'Already sent to the party; keep it as the record.');
  const media = await prisma.qualityMedia.findMany({ where: { inspectionId: row.id }, select: { storagePath: true, thumbPath: true } });
  await removeObjects(media.flatMap((m) => [m.storagePath, waCopyPath(m.storagePath), m.thumbPath ?? '']));
  await prisma.qualityInspection.delete({ where: { id: row.id } });
  res.json({ ok: true });
}

// ── parameters ──────────────────────────────────────────────────────────────

/** GET /quality-parameters */
export async function getQualityParameters(_req: Request, res: Response) {
  res.json((await listParameters()).map((p) => ({ id: p.id, sortOrder: p.sortOrder, ...paramDto(p) })));
}

const paramsSchema = z.array(z.object({
  key: z.string().trim().regex(/^[a-z0-9_]{2,40}$/, 'Key: lowercase letters, digits, underscore'),
  label: z.string().trim().min(2).max(60),
  labelHi: z.string().trim().max(60).nullable().optional(),
  labelBho: z.string().trim().max(60).nullable().optional(),
  higherIsBetter: z.boolean().optional(),
  hint: z.string().trim().max(160).nullable().optional(),
  weight: z.number().int().min(0).max(10),
  active: z.boolean(),
})).min(1).max(30);

/**
 * PUT /quality-parameters - save the whole list in order. Parameters are
 * deactivated rather than deleted, so old inspections' ratings keep a label.
 */
export async function saveQualityParameters(req: Request, res: Response) {
  const list = paramsSchema.parse(req.body);
  if (new Set(list.map((p) => p.key)).size !== list.length) throw new HttpError(400, 'Two parameters share a key.');
  if (!list.some((p) => p.active && p.weight > 0)) throw new HttpError(400, 'Keep at least one active parameter with weight.');
  await prisma.$transaction(
    list.map((p, i) => prisma.qualityParameter.upsert({
      where: { key: p.key },
      create: { ...p, labelHi: p.labelHi || null, labelBho: p.labelBho || null, hint: p.hint || null, higherIsBetter: p.higherIsBetter ?? true, sortOrder: i },
      update: { label: p.label, labelHi: p.labelHi || null, labelBho: p.labelBho || null, hint: p.hint || null, weight: p.weight, active: p.active, ...(p.higherIsBetter === undefined ? {} : { higherIsBetter: p.higherIsBetter }), sortOrder: i },
    })),
  );
  await prisma.qualityParameter.updateMany({ where: { key: { notIn: list.map((p) => p.key) } }, data: { active: false } });
  res.json({ ok: true });
}

// ═════════════════════════════ party gallery (public, token) ═════════════════

/**
 * GET /public/quality-report/:token - what the party sees from the WhatsApp
 * button: the grade, ratings, bags, deduction, remarks and only the photos and
 * videos the owner ticked. Read-only; the link lasts 30 days and a re-send
 * replaces it.
 */
export async function getPartyReport(req: Request, res: Response) {
  const token = String(req.params.token);
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) throw new HttpError(404, 'This link is not valid.');
  const row = await prisma.qualityInspection.findFirst({
    where: { reportTokenHash: hashToken(token), status: 'SENT_TO_PARTY' },
    include: {
      party: { select: { name: true } },
      purchaseOrder: { select: { poNumber: true } },
      media: { where: { uploaded: true, includeInReport: true }, orderBy: { createdAt: 'asc' } },
    },
  });
  if (!row) throw new HttpError(404, 'This link is not valid.');
  if (!row.reportTokenExpiresAt || row.reportTokenExpiresAt.getTime() < Date.now()) {
    throw new HttpError(410, 'This report link has expired. Ask RVP Industries for a new one.');
  }
  const [params, company, cardUrls] = await Promise.all([
    listParameters(),
    prisma.companyProfile.findUnique({ where: { id: 'default' }, select: { name: true } }),
    row.reportCardPath ? signedUrls([row.reportCardPath]) : Promise.resolve(new Map<string, string>()),
  ]);
  const ratings = row.ratings as Record<string, number>;
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    companyName: company?.name ?? 'RVP INDUSTRIES',
    partyName: row.party.name,
    lorryNumber: row.lorryNumber,
    poNumber: row.purchaseOrder.poNumber,
    inspectedAt: row.submittedAt ?? row.createdAt,
    grade: row.grade,
    score: row.score,
    ratings: params.filter((p) => ratings[p.key] !== undefined).map((p) => ({ label: p.label, value: ratings[p.key], higherIsBetter: p.higherIsBetter })),
    totalBags: row.totalBags,
    damagedBags: row.damagedBags,
    wetBags: row.wetBags,
    deductionKg: row.deductionKg,
    deductionAmount: row.deductionAmount === null ? null : Number(row.deductionAmount),
    remarks: row.ownerRemarks,
    cardUrl: row.reportCardPath ? cardUrls.get(row.reportCardPath) ?? null : null,
    slots: SHOT_SLOTS.map((s) => ({ key: s.key, label: s.label })),
    media: await mediaDtos(row.media, { full: true }),
    expiresAt: row.reportTokenExpiresAt,
  });
}

// ═════════════════════════════ unloading-bay QR ══════════════════════════════

/**
 * GET /public/quality-bay/:key - the page behind the printed bay QR: lorries
 * waiting to be checked (last 3 days), plus the last 12 h of submitted ones so
 * the team can see their work landed. Lorry, party and time only.
 */
export async function getBayList(req: Request, res: Response) {
  if (!bayKeyMatches(String(req.params.key))) throw new HttpError(404, 'This QR code is not valid any more.');
  maybeRenewLinks();
  const now = Date.now();
  const rows = await prisma.qualityInspection.findMany({
    where: {
      OR: [
        { status: { in: ['AWAITING_UPLOAD', 'RESHOOT'] }, createdAt: { gte: new Date(now - 3 * 24 * 60 * 60 * 1000) } },
        { status: { in: ['SUBMITTED', 'APPROVED', 'SENT_TO_PARTY'] }, submittedAt: { gte: new Date(now - 12 * 60 * 60 * 1000) } },
      ],
    },
    orderBy: { createdAt: 'desc' },
    take: 30,
    select: {
      id: true, lorryNumber: true, status: true, createdAt: true, submittedAt: true, reshootReason: true,
      party: { select: { name: true } },
      _count: { select: { media: { where: { uploaded: true } } } },
    },
  });
  res.setHeader('Cache-Control', 'no-store');
  res.json(rows.map((r) => ({
    id: r.id,
    lorryNumber: r.lorryNumber,
    partyName: r.party.name,
    status: r.status,
    open: r.status === 'AWAITING_UPLOAD' || r.status === 'RESHOOT',
    reshootReason: r.reshootReason,
    media: r._count.media,
    createdAt: r.createdAt,
    submittedAt: r.submittedAt,
  })));
}

/** POST /public/quality-bay/:key/open/:id - a 12 h link for one waiting lorry. */
export async function openFromBay(req: Request, res: Response) {
  if (!bayKeyMatches(String(req.params.key))) throw new HttpError(404, 'This QR code is not valid any more.');
  const row = await prisma.qualityInspection.findUnique({ where: { id: String(req.params.id) }, select: { id: true, status: true } });
  if (!row) throw new HttpError(404, 'Lorry not found.');
  if (!isEditable(row.status)) throw new HttpError(409, 'This lorry is already submitted.');
  res.json({ token: mintBayToken(row.id) });
}

/** GET /quality-inspections/bay-qr - the printable QR for the unloading bay (owners only). */
export async function getBayQr(_req: Request, res: Response) {
  const key = bayKey();
  const url = `${publicAppUrl()}/qc/bay/${key}`;
  const svg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
  res.json({ key, url, svg, rotatable: !process.env.QUALITY_BAY_KEY });
}

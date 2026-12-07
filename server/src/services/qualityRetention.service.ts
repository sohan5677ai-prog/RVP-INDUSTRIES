import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';
import { recordAudit } from './audit.service.js';
import { removeObjects, sweepStaleUploads } from './qualityInspection.service.js';
import { waCopyPath } from '../lib/waVideo.js';

/**
 * Quality-inspection media retention (phase 3): what keeps the free 1 GB
 * Supabase bucket from filling up.
 *
 *  - Videos: the file goes after QUALITY_VIDEO_RETENTION_DAYS (default 30),
 *    which is also how long the party's gallery link lives.
 *  - Full photos: after QUALITY_PHOTO_RETENTION_DAYS (default 90).
 *  - Kept for ever: the row (slot, size, time), the ~25 KB thumbnail, the
 *    report card, every rating and count - the evidence stays readable.
 *  - Never touched: an inspection still in progress (nobody has reviewed it
 *    yet), or one an owner put on "Keep media" because of a dispute.
 *
 * Same house rules as the invoice-bucket prune (jobs/storagePruneJob.ts):
 * every run is audited (`quality.retention`), it can be switched off with
 * QUALITY_RETENTION_ENABLED=false, and it says at boot whether it is on.
 * Render's free instance sleeps when idle, so besides the 03:55 IST cron the
 * Quality page triggers a run when the last audited one is over 20 h old -
 * keyed on the audit trail, so a redeploy cannot make it run repeatedly.
 */

export const RETENTION_ENABLED = process.env.QUALITY_RETENTION_ENABLED !== 'false';

function days(envName: string, fallback: number): number {
  const v = Number(process.env[envName]);
  return Number.isFinite(v) && v >= 7 ? Math.floor(v) : fallback;
}

export function retentionDays() {
  return {
    videoDays: days('QUALITY_VIDEO_RETENTION_DAYS', 30),
    photoDays: days('QUALITY_PHOTO_RETENTION_DAYS', 90),
  };
}

/** Statuses whose media may be purged: the inspection is finished. */
export const PURGEABLE_STATUSES = ['APPROVED', 'REJECTED', 'SENT_TO_PARTY'] as const;

export interface RetentionCandidate {
  kind: 'PHOTO' | 'VIDEO';
  createdAt: Date;
  purgedAt: Date | null;
  uploaded: boolean;
  inspection: { status: string; keepMedia: boolean };
}

/** Pure rule, unit-tested: should this file go now? */
export function isPurgeable(m: RetentionCandidate, now: Date, cfg = retentionDays()): boolean {
  if (m.purgedAt || !m.uploaded) return false;
  if (m.inspection.keepMedia) return false;
  if (!(PURGEABLE_STATUSES as readonly string[]).includes(m.inspection.status)) return false;
  const ageDays = (now.getTime() - m.createdAt.getTime()) / 86_400_000;
  return ageDays >= (m.kind === 'VIDEO' ? cfg.videoDays : cfg.photoDays);
}

const BATCH = 100;

export interface RetentionResult {
  videos: number;
  photos: number;
  bytes: number;
  skipped?: string;
}

export async function runQualityRetention(now = new Date()): Promise<RetentionResult> {
  if (!RETENTION_ENABLED) return { videos: 0, photos: 0, bytes: 0, skipped: 'disabled' };
  const cfg = retentionDays();
  await sweepStaleUploads();

  const oldest = new Date(now.getTime() - Math.min(cfg.videoDays, cfg.photoDays) * 86_400_000);
  const rows = await prisma.qualityMedia.findMany({
    where: {
      purgedAt: null,
      uploaded: true,
      createdAt: { lt: oldest },
      inspection: { keepMedia: false, status: { in: [...PURGEABLE_STATUSES] } },
    },
    select: {
      id: true, kind: true, createdAt: true, purgedAt: true, uploaded: true, storagePath: true, bytes: true,
      inspection: { select: { status: true, keepMedia: true } },
    },
    take: 1000,
  });
  const due = rows.filter((r) => isPurgeable(r, now, cfg));

  let videos = 0;
  let photos = 0;
  let bytes = 0;
  for (let i = 0; i < due.length; i += BATCH) {
    const batch = due.slice(i, i + BATCH);
    // The WhatsApp re-mux of a video (<name>_wa.mp4) goes with it.
    await removeObjects(batch.flatMap((m) => (m.kind === 'VIDEO' ? [m.storagePath, waCopyPath(m.storagePath)] : [m.storagePath])));
    // The row, its thumbnail and its byte count stay: only the big file goes.
    await prisma.qualityMedia.updateMany({ where: { id: { in: batch.map((m) => m.id) } }, data: { purgedAt: now } });
    for (const m of batch) {
      if (m.kind === 'VIDEO') videos++; else photos++;
      bytes += m.bytes;
    }
  }

  // The party PDF ("<id>/report.pdf", ~100 KB) and the owner's preview copy
  // ("<id>/report_draft.pdf") are rebuilt on demand, so they go with the
  // videos. Only a recent window is swept: removing an already-gone object is
  // a no-op, and older ones were swept on earlier nights. Keyed on whichever of
  // sent/created is set so a previewed-but-never-sent inspection is cleaned too.
  const pdfCutoff = new Date(now.getTime() - cfg.videoDays * 86_400_000);
  const pdfWindowStart = new Date(pdfCutoff.getTime() - 14 * 86_400_000);
  const oldPdfs = await prisma.qualityInspection.findMany({
    where: {
      keepMedia: false,
      OR: [
        { sentToPartyAt: { lt: pdfCutoff, gte: pdfWindowStart } },
        { status: { in: [...PURGEABLE_STATUSES] }, createdAt: { lt: pdfCutoff, gte: pdfWindowStart } },
      ],
    },
    select: { id: true },
    take: 500,
  });
  if (oldPdfs.length) await removeObjects(oldPdfs.flatMap((r) => [`${r.id}/report.pdf`, `${r.id}/report_draft.pdf`]));

  await recordAudit({
    action: 'quality.retention',
    entity: 'QualityMedia',
    entityLabel: due.length ? `removed ${videos} video(s), ${photos} photo(s), ${(bytes / 1048576).toFixed(1)} MB` : 'nothing to remove',
    newValues: { videos, photos, freedBytes: bytes, videoDays: cfg.videoDays, photoDays: cfg.photoDays },
  });
  if (due.length) logger.info(`[quality-retention] removed ${videos} video(s), ${photos} photo(s), ${(bytes / 1048576).toFixed(1)} MB`);
  return { videos, photos, bytes };
}

/** When the last audited run happened (null if never). */
export async function lastRetentionRun(): Promise<Date | null> {
  const row = await prisma.auditLog.findFirst({
    where: { action: 'quality.retention' },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  return row?.createdAt ?? null;
}

let running: Promise<RetentionResult> | null = null;

/**
 * Run if the last audited run is over 20 h old. Fire-and-forget from the
 * Quality page; one run at a time per process. Never throws.
 */
export function maybeRunQualityRetention(): void {
  if (!RETENTION_ENABLED || running) return;
  running = (async () => {
    const last = await lastRetentionRun();
    if (last && Date.now() - last.getTime() < 20 * 60 * 60 * 1000) return { videos: 0, photos: 0, bytes: 0, skipped: 'recent' };
    return runQualityRetention();
  })()
    .catch((err) => {
      logger.error('[quality-retention] run failed:', err);
      return { videos: 0, photos: 0, bytes: 0, skipped: 'error' };
    })
    .finally(() => { running = null; });
}

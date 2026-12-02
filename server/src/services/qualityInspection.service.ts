import { createHash, randomBytes } from 'node:crypto';
import type { Prisma, QualityInspection, QualityParameter } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { getSupabase } from '../lib/supabase.js';
import { HttpError } from '../lib/httpError.js';
import { logger } from '../lib/logger.js';
import { verifyBayToken } from '../lib/qualityBay.js';
import {
  DEFAULT_PARAMETERS,
  MAX_VIDEO_BYTES,
  PHOTO_MIMES,
  VIDEO_MIMES,
  computeScore,
  gradeFor,
} from '../lib/qualityRules.js';

/**
 * Black-seed quality inspection: links, storage and scoring glue.
 *
 * Free-tier rules this file is built around:
 *  - Media bytes NEVER pass through Render. The phone gets a signed upload URL
 *    and PUTs straight to Supabase; viewers get short-lived signed read URLs.
 *    The only bytes Render itself touches are the first 16 of each upload,
 *    fetched once to check the file really is the type it claims.
 *  - The bucket is private and separate from the invoice bucket, so it can be
 *    sized, purged (phase 3) or moved to R2 without touching anything else.
 */

/** How long an inspector link stays usable. One unloading shift, with slack. */
export const LINK_TTL_MS = 24 * 60 * 60 * 1000;
/** Signed read URLs handed to the owner page / inspector page. */
export const VIEW_URL_TTL_SECONDS = 60 * 60;
/** An upload slot nobody confirmed within this long is abandoned. */
const STALE_UPLOAD_MS = 60 * 60 * 1000;

export const EDITABLE_STATUSES = ['AWAITING_UPLOAD', 'RESHOOT'] as const;

export function qualityBucket(): string {
  return process.env.SUPABASE_QUALITY_BUCKET ?? 'quality-media';
}

/** Where the inspector page is served (the Vercel client), for links sent from the server. */
export function publicAppUrl(): string {
  return (process.env.PUBLIC_APP_URL || 'https://www.rvpindustries.co.in').replace(/\/+$/, '');
}

export function inspectorLink(token: string, base = publicAppUrl()): string {
  return `${base}/qc/${token}`;
}

// ── tokens ──────────────────────────────────────────────────────────────────

export function newToken(ttlMs = LINK_TTL_MS): { token: string; tokenHash: string; tokenExpiresAt: Date } {
  const token = randomBytes(24).toString('base64url');
  return { token, tokenHash: hashToken(token), tokenExpiresAt: new Date(Date.now() + ttlMs) };
}

/** The party gallery link lives longer: a supplier may open it days later to argue a deduction. */
export const REPORT_LINK_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Where the party gallery is served. */
export function reportLink(token: string, base = publicAppUrl()): string {
  return `${base}/qr/${token}`;
}

export function hashToken(token: string): string {
  return createHash('sha256').update(`qc:${token}`).digest('hex');
}

/** Resolve an inspector link. 404 for unknown, 410 for expired. */
export async function inspectionForToken(token: string) {
  const include = {
    purchaseOrder: { select: { poNumber: true } },
    party: { select: { name: true } },
    media: { where: { uploaded: true, purgedAt: null }, orderBy: { createdAt: 'asc' as const } },
  };

  // A link opened from the unloading-bay QR: signed, carries its own 12 h
  // expiry, and works alongside the WhatsApp link (which it does not replace).
  if (token.startsWith('b.')) {
    const v = verifyBayToken(token);
    if (!v.ok) {
      throw v.reason === 'expired'
        ? new HttpError(410, 'This link has expired. Scan the QR at the unloading bay again.')
        : new HttpError(404, 'This link is not valid.');
    }
    const row = await prisma.qualityInspection.findUnique({ where: { id: v.inspectionId }, include });
    if (!row) throw new HttpError(404, 'This link is not valid.');
    return row;
  }

  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) throw new HttpError(404, 'This link is not valid.');
  const row = await prisma.qualityInspection.findUnique({ where: { tokenHash: hashToken(token) }, include });
  if (!row) throw new HttpError(404, 'This link is not valid. Ask the office for a new one.');
  if (row.tokenExpiresAt && row.tokenExpiresAt.getTime() < Date.now()) {
    throw new HttpError(410, 'This link has expired. A new one is sent automatically, or scan the QR at the unloading bay.');
  }
  return row;
}

export function isEditable(status: QualityInspection['status']): boolean {
  return (EDITABLE_STATUSES as readonly string[]).includes(status);
}

// ── storage ─────────────────────────────────────────────────────────────────

let bucketReady: Promise<void> | null = null;

/**
 * Create the private bucket on first use. Size and type limits are set on the
 * bucket itself, so Supabase refuses an oversized or wrong-type PUT before a
 * byte is stored - the phone cannot bypass them by lying to our API.
 */
export function ensureQualityBucket(): Promise<void> {
  if (!bucketReady) {
    bucketReady = (async () => {
      const storage = getSupabase().storage;
      const name = qualityBucket();
      // Photos, videos and the party's PDF report. Phone uploads are still
      // limited to photo/video types by the API; PDFs are written by the server.
      const allowed = [...PHOTO_MIMES, ...VIDEO_MIMES, 'application/pdf'];
      const { data } = await storage.getBucket(name);
      if (data) {
        // A bucket made before the PDF report existed: widen its type list once.
        const have = (data as { allowed_mime_types?: string[] | null }).allowed_mime_types ?? [];
        if (have.length && !have.includes('application/pdf')) {
          const { error } = await storage.updateBucket(name, { public: false, fileSizeLimit: MAX_VIDEO_BYTES, allowedMimeTypes: allowed });
          if (error) throw error;
        }
        return;
      }
      const { error } = await storage.createBucket(name, {
        public: false,
        fileSizeLimit: MAX_VIDEO_BYTES,
        allowedMimeTypes: allowed,
      });
      if (error && !/already exists/i.test(error.message)) throw error;
    })().catch((err) => {
      bucketReady = null;
      throw err;
    });
  }
  return bucketReady;
}

export async function createUploadUrl(path: string): Promise<string> {
  await ensureQualityBucket();
  const { data, error } = await getSupabase().storage.from(qualityBucket()).createSignedUploadUrl(path);
  if (error || !data) {
    logger.warn('[quality] could not create upload url', error ?? undefined);
    throw new HttpError(502, 'Storage is not reachable right now. Try again in a minute.');
  }
  return data.signedUrl;
}

/**
 * First bytes and total size of a stored object, via a Range request on a
 * 60-second signed URL - 16 bytes cross Render, not the file.
 */
export async function headObject(path: string): Promise<{ head: Buffer; size: number } | null> {
  const { data, error } = await getSupabase().storage.from(qualityBucket()).createSignedUrl(path, 60);
  if (error || !data?.signedUrl) return null;
  const res = await fetch(data.signedUrl, { headers: { Range: 'bytes=0-15' } });
  if (!res.ok) return null;
  const head = Buffer.from(await res.arrayBuffer()).subarray(0, 16);
  const range = res.headers.get('content-range'); // "bytes 0-15/123456"
  const total = range ? Number(range.split('/')[1]) : Number(res.headers.get('content-length'));
  return { head, size: Number.isFinite(total) ? total : head.length };
}

/** Signed read URLs for many paths in one storage call. */
export async function signedUrls(paths: string[], ttl = VIEW_URL_TTL_SECONDS): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const unique = [...new Set(paths.filter(Boolean))];
  if (unique.length === 0) return out;
  const { data, error } = await getSupabase().storage.from(qualityBucket()).createSignedUrls(unique, ttl);
  if (error || !data) {
    logger.warn('[quality] could not sign read urls', error ?? undefined);
    return out;
  }
  for (const d of data) if (d.path && d.signedUrl) out.set(d.path, d.signedUrl);
  return out;
}

/** Server-side upload (the report card). */
export async function uploadObject(path: string, body: Buffer, contentType: string): Promise<void> {
  await ensureQualityBucket();
  const { error } = await getSupabase().storage.from(qualityBucket()).upload(path, body, { contentType, upsert: true });
  if (error) throw new HttpError(502, `Could not store ${path}: ${error.message}`);
}

/** Read a stored object (photos for the report card; ~250 KB each, inbound to Render). */
export async function downloadObject(path: string): Promise<Buffer | null> {
  const { data, error } = await getSupabase().storage.from(qualityBucket()).download(path);
  if (error || !data) return null;
  return Buffer.from(await data.arrayBuffer());
}

export async function removeObjects(paths: string[]): Promise<void> {
  const list = paths.filter(Boolean);
  if (list.length === 0) return;
  const { error } = await getSupabase().storage.from(qualityBucket()).remove(list);
  if (error) logger.warn('[quality] could not remove objects', error);
}

/** Drop upload slots that were reserved but never confirmed (phone closed mid-upload). */
export async function sweepStaleUploads(inspectionId?: string): Promise<void> {
  const stale = await prisma.qualityMedia.findMany({
    where: {
      uploaded: false,
      createdAt: { lt: new Date(Date.now() - STALE_UPLOAD_MS) },
      ...(inspectionId ? { inspectionId } : {}),
    },
    select: { id: true, storagePath: true, thumbPath: true },
    take: 200,
  });
  if (stale.length === 0) return;
  await removeObjects(stale.flatMap((m) => [m.storagePath, m.thumbPath ?? '']));
  await prisma.qualityMedia.deleteMany({ where: { id: { in: stale.map((m) => m.id) } } });
}

// ── parameters & scoring ────────────────────────────────────────────────────

export async function listParameters(opts: { activeOnly?: boolean } = {}): Promise<QualityParameter[]> {
  let rows = await prisma.qualityParameter.findMany({ orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] });
  if (rows.length === 0) {
    await prisma.qualityParameter.createMany({
      data: DEFAULT_PARAMETERS.map((p, i) => ({ ...p, sortOrder: i })),
      skipDuplicates: true,
    });
    rows = await prisma.qualityParameter.findMany({ orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] });
  }
  return opts.activeOnly ? rows.filter((r) => r.active) : rows;
}

export function scoreFor(ratings: Prisma.JsonValue, params: QualityParameter[]) {
  const r = (ratings && typeof ratings === 'object' && !Array.isArray(ratings) ? ratings : {}) as Record<string, unknown>;
  const score = computeScore(
    r,
    params.filter((p) => p.active).map((p) => ({ key: p.key, weight: p.weight, higherIsBetter: p.higherIsBetter })),
  );
  return { score, grade: gradeFor(score) };
}

// ── stock-in linking ────────────────────────────────────────────────────────

export function normaliseLorry(v: string): string {
  return v.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/**
 * Unloading happens before the stock-in row exists, so inspections are linked
 * to their stock-in afterwards by PO + lorry number. Cheap: one query for the
 * handful of unlinked rows a list page shows.
 */
export async function linkStockIns(rows: Array<{ id: string; purchaseOrderId: string; lorryNumber: string; stockInId: string | null }>) {
  const unlinked = rows.filter((r) => !r.stockInId);
  if (unlinked.length === 0) return;
  const stockIns = await prisma.stockIn.findMany({
    where: { purchaseOrderId: { in: [...new Set(unlinked.map((r) => r.purchaseOrderId))] } },
    select: { id: true, purchaseOrderId: true, lorryNumber: true },
  });
  for (const row of unlinked) {
    const hit = stockIns.find(
      (s) => s.purchaseOrderId === row.purchaseOrderId && normaliseLorry(s.lorryNumber) === normaliseLorry(row.lorryNumber),
    );
    if (hit) {
      await prisma.qualityInspection.update({ where: { id: row.id }, data: { stockInId: hit.id } });
      row.stockInId = hit.id;
    }
  }
}

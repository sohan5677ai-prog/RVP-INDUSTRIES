import { randomBytes } from 'node:crypto';
import { prisma } from '../lib/prisma.js';
import { HttpError } from '../lib/httpError.js';
import { logger } from '../lib/logger.js';
import { formatIstDateTime } from '../lib/istDate.js';
import { mintQualityMediaUrl } from '../lib/fileAccessToken.js';
import { deductionLabel, renderQualityCard } from '../lib/qualityReportCard.js';
import { renderQualityReportPdf } from '../lib/qualityReportPdf.js';
import { SHOT_SLOTS, qualityOf } from '../lib/qualityRules.js';
import { isFragmentedMp4, remuxToProgressiveMp4, waCopyPath } from '../lib/waVideo.js';
import { resolveAlertRecipients, sendWhatsAppTemplate } from './whatsapp.service.js';
import {
  REPORT_LINK_TTL_MS,
  downloadObject,
  headObject,
  listParameters,
  newToken,
  removeObjects,
  reportLink,
  signedUrls,
  uploadObject,
} from './qualityInspection.service.js';

/**
 * Phase 2 of quality inspection: the report card image and the four WhatsApp
 * templates (docs/whatsapp-quality-inspection-templates.md).
 *
 *  QC_UPLOAD_LINK   -> hamali team, when a link is minted (create / new link / re-shoot)
 *  QC_OWNER_REVIEW  -> owners (Settings alert list), when the inspector submits:
 *                      the photo card + each parameter rating (image header)
 *  QC_OWNER_VIDEO   -> owners, right after, carrying each unloading video for review
 *  QC_REPORT_PHOTO  -> party, on the owner's "Send to party": qc_doc_party,
 *                      a DOCUMENT header carrying the PDF report (every photo) + gallery link
 *  QC_REPORT_VIDEO  -> party, right after, carrying the unloading video
 *
 * sendWhatsAppTemplate never throws and logs every attempt to WhatsAppLog with
 * relatedType 'QualityInspection', so the owner page can show what went out.
 * Until a template's id is configured (FAST2SMS_TMPL_QC_*), its sends are
 * SKIPPED, not errors - the in-app flow keeps working.
 */

export const RELATED_TYPE = 'QualityInspection';

/** WhatsApp fetches media hours or days after the send, so these URLs live a week. */
const MEDIA_URL_TTL_SECONDS = 7 * 24 * 60 * 60;
/** WhatsApp's ceiling for a video header. */
const WA_VIDEO_MAX_BYTES = 16 * 1024 * 1024;

/** Which photos lead the card: the ones that best show the load's condition. */
const CARD_SLOT_PRIORITY = ['photos', 'load_top', 'damaged', 'bags_closeup', 'wet', 'seed_closeup', 'plate', 'floor_after'];

export type SendOutcome = { ok: boolean; skipped?: boolean; error?: string };

function slotLabel(key: string): string {
  return SHOT_SLOTS.find((s) => s.key === key)?.label ?? key;
}

async function companyName(): Promise<string> {
  const p = await prisma.companyProfile.findUnique({ where: { id: 'default' }, select: { name: true } }).catch(() => null);
  return p?.name || 'RVP INDUSTRIES';
}

/**
 * Render and store the report card. `draft` = the owners' review copy (all
 * uploaded photos, inspector's ratings); otherwise only the photos the owner
 * ticked for the party, with the owner's final ratings and deduction.
 * Replaces the previous card. Returns the storage path.
 */
export async function buildReportCard(inspectionId: string, opts: { draft: boolean }): Promise<string> {
  const row = await prisma.qualityInspection.findUnique({
    where: { id: inspectionId },
    include: {
      party: { select: { name: true, phone: true } },
      purchaseOrder: { select: { poNumber: true } },
      media: {
        where: { uploaded: true, ...(opts.draft ? {} : { includeInReport: true }) },
        orderBy: { createdAt: 'asc' },
      },
    },
  });
  if (!row) throw new HttpError(404, 'Inspection not found.');

  const rank = (slot: string) => {
    const i = CARD_SLOT_PRIORITY.indexOf(slot);
    return i < 0 ? 99 : i;
  };
  // One photo per slot first (variety), then fill up with the rest.
  const photoRows = row.media.filter((m) => m.kind === 'PHOTO');
  const sorted = [...photoRows].sort((a, b) => rank(a.slot) - rank(b.slot));
  const picked: Array<(typeof row.media)[number]> = [];
  for (const m of sorted) if (picked.length < 4 && !picked.some((p) => p.slot === m.slot)) picked.push(m);
  for (const m of sorted) if (picked.length < 4 && !picked.includes(m)) picked.push(m);
  // Photos only: the videos go out as their own WhatsApp messages right after.

  const photos = (
    await Promise.all(picked.map(async (m) => {
      // Full-size photo for a sharp card; past retention only the thumbnail is left.
      const path = m.purgedAt ? m.thumbPath : m.storagePath;
      const buffer = path ? await downloadObject(path) : null;
      return buffer ? { buffer, label: slotLabel(m.slot) } : null;
    }))
  ).filter((p): p is { buffer: Buffer; label: string } => !!p);

  const profile = await prisma.companyProfile.findUnique({
    where: { id: 'default' },
    select: { name: true, address: true, pincode: true, gstin: true, contact: true },
  }).catch(() => null);

  const params = (await listParameters()).filter((p) => p.active);
  const ratings = row.ratings as Record<string, number>;

  const jpeg = await renderQualityCard({
    companyName: profile?.name || (await companyName()),
    company: {
      address: [profile?.address, profile?.pincode].filter(Boolean).join(' - ') || null,
      gstin: profile?.gstin ?? null,
      contact: profile?.contact ?? null,
    },
    partyName: row.party.name,
    partyPhone: row.party.phone,
    lorryNumber: row.lorryNumber,
    poNumber: row.purchaseOrder.poNumber,
    dateLabel: formatIstDateTime(row.submittedAt ?? row.createdAt),
    approvedLabel: !opts.draft && row.approvedAt ? formatIstDateTime(row.approvedAt) : null,
    deductionKg: row.deductionKg,
    deductionAmount: row.deductionAmount === null ? null : Number(row.deductionAmount),
    grade: row.grade,
    score: row.score,
    ratings: params.map((p) => ({ label: p.label, value: ratings[p.key] ?? null, higherIsBetter: p.higherIsBetter })),
    totalBags: row.totalBags,
    damagedBags: row.damagedBags,
    wetBags: row.wetBags,
    deductionLabel: deductionLabel(row.deductionKg, row.deductionAmount === null ? null : Number(row.deductionAmount)),
    photos,
    draft: opts.draft,
  });

  // Not a bare 32-hex name: the global /api/files rewrite would otherwise
  // mistake this for an invoice-bucket object (see middleware/fileUrlRewrite.ts).
  const path = `${row.id}/card_${randomBytes(12).toString('hex')}.jpg`;
  await uploadObject(path, jpeg, 'image/jpeg');
  await prisma.qualityInspection.update({ where: { id: row.id }, data: { reportCardPath: path } });
  if (row.reportCardPath && row.reportCardPath !== path) await removeObjects([row.reportCardPath]);
  return path;
}

/**
 * The media link handed to WhatsApp: a short /api/files/qm link on our domain,
 * not the raw Supabase signed URL - that ~460-char URL reached Meta with its
 * token broken and every QC message failed with error 131053 (Supabase 400).
 * Falls back to the signed URL only for a path the short link cannot carry.
 */
async function signedMediaUrl(path: string): Promise<string | null> {
  const short = mintQualityMediaUrl(path, MEDIA_URL_TTL_SECONDS);
  if (short) return short.url;
  return (await signedUrls([path], MEDIA_URL_TTL_SECONDS)).get(path) ?? null;
}

/**
 * The stored path WhatsApp should get for a video. Browser recordings are
 * fragmented MP4s, which Meta rejects (131053 "media file scrutiny failed"),
 * so they are re-muxed once into `<name>_wa.mp4` and that copy is sent from
 * then on. Falls back to the original if the conversion fails, so a broken
 * ffmpeg never blocks the send - it just behaves as before.
 */
async function whatsappVideoPath(storagePath: string): Promise<{ path: string; bytes: number } | null> {
  const copy = waCopyPath(storagePath);
  if (copy !== storagePath) {
    const existing = await headObject(copy);
    if (existing) return { path: copy, bytes: existing.size };
  }
  const original = await downloadObject(storagePath);
  if (!original) return null;
  if (copy === storagePath || !isFragmentedMp4(original)) return { path: storagePath, bytes: original.length };
  try {
    const progressive = await remuxToProgressiveMp4(original);
    await uploadObject(copy, progressive, 'video/mp4');
    return { path: copy, bytes: progressive.length };
  } catch (err) {
    logger.warn(`[quality] could not re-mux ${storagePath} for WhatsApp; sending the original`, err);
    return { path: storagePath, bytes: original.length };
  }
}

/** A WhatsApp-ready link for a stored video (re-muxed copy when needed). */
async function whatsappVideoUrl(storagePath: string): Promise<string | null> {
  const v = await whatsappVideoPath(storagePath);
  return v ? signedMediaUrl(v.path) : null;
}

async function hamaliNumbers(): Promise<string[]> {
  const teams = await prisma.party.findMany({ where: { type: 'HAMALI_TEAM' }, select: { phone: true, phone2: true } });
  return teams.flatMap((t) => [t.phone, t.phone2]).filter((p): p is string => !!p && p.trim() !== '');
}

/** Hamali team: the inspector link. Must be called with the RAW token (only the hash is stored). */
export async function sendUploadLink(args: { inspectionId: string; lorryNumber: string; poNumber: string | null; token: string }): Promise<SendOutcome> {
  const to = await hamaliNumbers();
  if (to.length === 0) return { ok: false, error: 'No phone number on the Hamali Team party.' };
  return sendWhatsAppTemplate({
    templateKey: 'QC_UPLOAD_LINK',
    to,
    variables: [args.lorryNumber, args.poNumber ?? '-', args.token],
    relatedType: RELATED_TYPE,
    relatedId: args.inspectionId,
  });
}

/**
 * Owners: "submitted, please review" - the photo card with the three parameter
 * ratings in the body (image header), then each unloading video as its own
 * message for the owner to watch before approving. Never throws; returns the
 * review-image outcome (the videos are best-effort and logged).
 */
export async function alertOwnersSubmitted(inspectionId: string): Promise<SendOutcome> {
  try {
    const path = await buildReportCard(inspectionId, { draft: true });
    const row = await prisma.qualityInspection.findUnique({
      where: { id: inspectionId },
      include: {
        party: { select: { name: true } },
      },
    });
    if (!row) return { ok: false, error: 'Inspection not found.' };
    const to = await resolveAlertRecipients();
    if (to.length === 0) return { ok: false, error: 'No owner numbers in Settings (alert recipients).' };
    const mediaUrl = await signedMediaUrl(path);
    if (!mediaUrl) return { ok: false, error: 'Could not sign the report card URL.' };

    // Per-parameter quality (0-100, higher is better) for the three parameters
    // the template names. qualityOf flips the "lower is better" ones (100-reading).
    const ratings = (row.ratings as Record<string, number>) ?? {};
    const q = (key: string, higherIsBetter: boolean) =>
      typeof ratings[key] === 'number' ? String(qualityOf(ratings[key], higherIsBetter)) : '-';

    const review = await sendWhatsAppTemplate({
      templateKey: 'QC_OWNER_REVIEW',
      to,
      mediaUrl,
      variables: [
        // qc_owner_check: lorry, party, neatness, holes/damage, dust, grade, score, damaged bags.
        row.lorryNumber, row.party.name,
        q('neatness', true), q('holes_damage', false), q('dust', false),
        row.grade ?? '-', row.score ?? '-', row.damagedBags ?? 0,
        row.id, // button: /quality-inspections?open={{1}}
      ],
      relatedType: RELATED_TYPE,
      relatedId: row.id,
    });

    await sendVideosToOwners(row.id, to);

    return review;
  } catch (err) {
    logger.error(`[quality] owner alert failed for ${inspectionId}`, err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export interface OwnerVideoResult {
  /** One per MP4 video sent (max 2). */
  videos: SendOutcome[];
  note?: string;
}

/**
 * Owners: each unloading video as its own QC_OWNER_VIDEO message (MP4 <= 16 MB,
 * max 2; anything else stays in-app). Runs after submit, and again whenever the
 * owner presses "Send videos to owners" on the review page. `to` defaults to
 * the Settings alert list.
 */
export async function sendVideosToOwners(inspectionId: string, to?: string[]): Promise<OwnerVideoResult> {
  const row = await prisma.qualityInspection.findUnique({
    where: { id: inspectionId },
    include: {
      party: { select: { name: true } },
      purchaseOrder: { select: { poNumber: true } },
      media: { where: { uploaded: true, purgedAt: null, kind: 'VIDEO' }, orderBy: { createdAt: 'asc' } },
    },
  });
  if (!row) throw new HttpError(404, 'Inspection not found.');
  const recipients = to ?? (await resolveAlertRecipients());
  if (recipients.length === 0) throw new HttpError(400, 'No owner numbers in Settings (alert recipients).');
  if (row.media.length === 0) return { videos: [], note: 'This inspection has no video (or it is past retention).' };

  const po = row.purchaseOrder.poNumber ?? '-';
  const date = formatIstDateTime(row.submittedAt ?? row.createdAt).split(' ')[0]; // dd-mm-yyyy
  const sendable = row.media.filter((m) => m.mime === 'video/mp4' && m.bytes <= WA_VIDEO_MAX_BYTES).slice(0, 2);
  const videos: SendOutcome[] = [];
  for (const v of sendable) {
    const url = await whatsappVideoUrl(v.storagePath);
    videos.push(url
      ? await sendWhatsAppTemplate({
          templateKey: 'QC_OWNER_VIDEO',
          to: recipients,
          mediaUrl: url,
          variables: [row.party.name, row.lorryNumber, po, date],
          relatedType: RELATED_TYPE,
          relatedId: row.id,
        })
      : { ok: false, error: 'Could not sign the video URL.' });
  }
  const skipped = row.media.length - sendable.length;
  return {
    videos,
    note: skipped > 0 ? `${skipped} video(s) are not MP4, are over 16 MB, or are beyond the first two; watch them in the app.` : undefined,
  };
}

/** Where an inspection's party PDF lives: one file per inspection, replaced on every send. */
export function reportPdfPath(inspectionId: string): string {
  return `${inspectionId}/report.pdf`;
}

/**
 * Where the owner's PREVIEW PDF lives. Kept apart from report.pdf so previewing
 * (before or after a send) never overwrites the file that actually went out.
 * Retention clears it alongside report.pdf.
 */
export function reportDraftPdfPath(inspectionId: string): string {
  return `${inspectionId}/report_draft.pdf`;
}

/**
 * Render and store the party's PDF report: summary page + every photo the
 * owner ticked (thumbnail if the full photo is past retention). `draft` only
 * changes where it is stored (report_draft.pdf vs report.pdf) - the content is
 * the same, so the owner's preview is exactly what the party receives.
 */
export async function buildReportPdf(inspectionId: string, galleryUrl: string | null, opts: { draft?: boolean } = {}): Promise<string> {
  const row = await prisma.qualityInspection.findUnique({
    where: { id: inspectionId },
    include: {
      party: { select: { name: true, address: true, city: true, state: true, phone: true } },
      purchaseOrder: { select: { poNumber: true } },
      media: { where: { uploaded: true, includeInReport: true }, orderBy: { createdAt: 'asc' } },
    },
  });
  if (!row) throw new HttpError(404, 'Inspection not found.');
  const photoRows = row.media.filter((m) => m.kind === 'PHOTO');
  const photos = (await Promise.all(photoRows.map(async (m) => {
    const path = m.purgedAt ? m.thumbPath : m.storagePath;
    const buffer = path ? await downloadObject(path) : null;
    return buffer ? {
      buffer,
      label: slotLabel(m.slot),
      takenAt: m.capturedAt ? formatIstDateTime(m.capturedAt) : null,
    } : null;
  }))).filter((p): p is { buffer: Buffer; label: string; takenAt: string | null } => !!p);
  const params = (await listParameters()).filter((p) => p.active);
  const ratings = row.ratings as Record<string, number>;
  const profile = await prisma.companyProfile.findUnique({
    where: { id: 'default' },
    select: { name: true, address: true, pincode: true, gstin: true, stateName: true, stateCode: true, contact: true },
  }).catch(() => null);
  const partyAddr = [row.party.address, row.party.city, row.party.state].filter(Boolean).join(', ');
  const pdf = await renderQualityReportPdf({
    company: { name: profile?.name || 'RVP INDUSTRIES', ...(profile ?? {}) },
    party: { name: row.party.name, address: partyAddr || null, phone: row.party.phone },
    lorryNumber: row.lorryNumber,
    poNumber: row.purchaseOrder.poNumber,
    unloadedLabel: formatIstDateTime(row.submittedAt ?? row.createdAt),
    approvedLabel: row.approvedAt ? formatIstDateTime(row.approvedAt) : null,
    grade: row.grade,
    score: row.score,
    ratings: params.map((p) => ({ label: p.label, value: ratings[p.key] ?? null, higherIsBetter: p.higherIsBetter })),
    damagedBags: row.damagedBags,
    deductionKg: row.deductionKg,
    deductionAmount: row.deductionAmount === null ? null : Number(row.deductionAmount),
    remarks: row.ownerRemarks,
    photos,
    videoCount: row.media.filter((m) => m.kind === 'VIDEO').length,
    galleryUrl,
  });

  const path = opts.draft ? reportDraftPdfPath(row.id) : reportPdfPath(row.id);
  await uploadObject(path, pdf, 'application/pdf');
  return path;
}

export interface PartySendResult {
  /** The PDF report (document message). */
  report: SendOutcome;
  /** One per approved MP4 video (max 2). */
  videos: SendOutcome[];
  videoNote?: string;
  link: string;
  /** The owners' copy of the PDF report message; absent when not attempted. */
  ownerCopy?: SendOutcome;
}

/**
 * Party: the PDF report (all approved photos + details + gallery link), then
 * each approved unloading video as its own message. Mints a fresh 30-day
 * gallery link each time (a re-send retires the old one). Marks the
 * inspection SENT_TO_PARTY only if the report message went out.
 */
export async function sendReportToParty(inspectionId: string, actor: string | null): Promise<PartySendResult> {
  const row = await prisma.qualityInspection.findUnique({
    where: { id: inspectionId },
    include: {
      party: { select: { name: true, phone: true, phone2: true, waLanguage: true } },
      purchaseOrder: { select: { poNumber: true } },
      media: { where: { uploaded: true, purgedAt: null, includeInReport: true, kind: 'VIDEO' }, orderBy: { createdAt: 'asc' } },
    },
  });
  if (!row) throw new HttpError(404, 'Inspection not found.');
  if (row.status !== 'APPROVED' && row.status !== 'SENT_TO_PARTY') throw new HttpError(409, 'Approve the inspection before sending it to the party.');
  const to = [row.party.phone, row.party.phone2].filter((p): p is string => !!p && p.trim() !== '');
  if (to.length === 0) throw new HttpError(400, `${row.party.name} has no phone number. Add one on the party first.`);

  // Final (non-draft) card too: it is what the gallery offers for download.
  await buildReportCard(row.id, { draft: false });

  const t = newToken(REPORT_LINK_TTL_MS);
  await prisma.qualityInspection.update({ where: { id: row.id }, data: { reportTokenHash: t.tokenHash, reportTokenExpiresAt: t.tokenExpiresAt } });
  const gallery = reportLink(t.token);

  const pdfPath = await buildReportPdf(row.id, gallery);
  const pdfUrl = await signedMediaUrl(pdfPath);
  if (!pdfUrl) throw new HttpError(502, 'Could not sign the report PDF URL.');

  const po = row.purchaseOrder.poNumber ?? '-';
  const date = formatIstDateTime(row.submittedAt ?? row.createdAt).split(' ')[0]; // dd-mm-yyyy
  const deduction = deductionLabel(row.deductionKg, row.deductionAmount === null ? null : Number(row.deductionAmount));
  const safeName = row.lorryNumber.replace(/[^A-Za-z0-9]+/g, '');

  // rvp_qc_report_doc: party, lorry, PO, date, grade, score, bags with
  // damage/holes, deduction, remarks; button = gallery token.
  const report = await sendWhatsAppTemplate({
    templateKey: 'QC_REPORT_PHOTO',
    to,
    language: row.party.waLanguage,
    mediaUrl: pdfUrl,
    documentFilename: `Quality-Report-${safeName}.pdf`,
    variables: [
      row.party.name, row.lorryNumber, po, date, row.grade ?? '-', row.score ?? '-',
      row.damagedBags ?? 0, deduction,
      (row.ownerRemarks ?? '').replace(/\s+/g, ' ').trim() || '-',
      t.token, // button: /qr/{{1}}
    ],
    relatedType: RELATED_TYPE,
    relatedId: row.id,
  });

  // WhatsApp's video header takes MP4 (H.264) up to 16 MB only. A WebM
  // recording (older Android) stays in the gallery link instead.
  const sendable = row.media.filter((m) => m.mime === 'video/mp4' && m.bytes <= WA_VIDEO_MAX_BYTES).slice(0, 2);
  const videos: SendOutcome[] = [];
  let videoNote: string | undefined;
  if (!report.ok) {
    videoNote = row.media.length ? 'Videos not sent because the report message failed.' : undefined;
  } else {
    for (const v of sendable) {
      const url = await whatsappVideoUrl(v.storagePath);
      videos.push(url
        ? await sendWhatsAppTemplate({
            templateKey: 'QC_REPORT_VIDEO',
            to,
            language: row.party.waLanguage,
            mediaUrl: url,
            variables: [row.party.name, row.lorryNumber, po, date],
            relatedType: RELATED_TYPE,
            relatedId: row.id,
          })
        : { ok: false, error: 'Could not sign the video URL.' });
    }
    const skipped = row.media.length - sendable.length;
    if (row.media.length === 0) videoNote = 'No video was selected for the party.';
    else if (skipped > 0) videoNote = `${skipped} video(s) are not MP4 or are over 16 MB; the party can watch them from the gallery link.`;
  }

  // Owners get an exact copy of what the party got (same PDF message, same
  // videos), so they can see what went out. Only once the party's report
  // went through; an owner number that is also the party's is skipped.
  let ownerCopy: SendOutcome | undefined;
  if (report.ok) {
    const last10 = (p: string) => p.replace(/\D/g, '').slice(-10);
    const partyNums = new Set(to.map(last10));
    const owners = (await resolveAlertRecipients()).filter((p) => !partyNums.has(last10(p)));
    if (owners.length > 0) {
      ownerCopy = await sendWhatsAppTemplate({
        templateKey: 'QC_REPORT_PHOTO',
        to: owners,
        language: row.party.waLanguage,
        mediaUrl: pdfUrl,
        documentFilename: `Quality-Report-${safeName}.pdf`,
        variables: [
          row.party.name, row.lorryNumber, po, date, row.grade ?? '-', row.score ?? '-',
          row.damagedBags ?? 0, deduction,
          (row.ownerRemarks ?? '').replace(/\s+/g, ' ').trim() || '-',
          t.token,
        ],
        relatedType: RELATED_TYPE,
        relatedId: row.id,
      });
      for (const v of sendable) {
        const url = await whatsappVideoUrl(v.storagePath); // re-mux is cached, so this is cheap
        if (!url) continue;
        await sendWhatsAppTemplate({
          templateKey: 'QC_REPORT_VIDEO',
          to: owners,
          language: row.party.waLanguage,
          mediaUrl: url,
          variables: [row.party.name, row.lorryNumber, po, date],
          relatedType: RELATED_TYPE,
          relatedId: row.id,
        });
      }
    }
  }

  if (report.ok) {
    await prisma.qualityInspection.update({
      where: { id: row.id },
      data: { status: 'SENT_TO_PARTY', sentToPartyAt: new Date(), sentBy: actor },
    });
  }
  return { report, videos, videoNote, link: gallery, ownerCopy };
}

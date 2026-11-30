/**
 * Pure rules for black-seed quality inspection: the default rating
 * parameters, the guided shot list, scoring, and the byte-level checks run on
 * every uploaded file. No database or network here, so it is unit-tested.
 */
import { sniffFileType } from './fileSignature.js';

export interface DefaultParameter {
  key: string;
  label: string;
  labelHi: string;
  labelBn: string;
  hint: string;
  weight: number;
}

/**
 * Seeded the first time the parameter table is empty. Owners can rename,
 * re-weight, disable or add more from the Quality page afterwards. Higher
 * weight = more influence on the score (damage and moisture cost money).
 */
export const DEFAULT_PARAMETERS: DefaultParameter[] = [
  { key: 'neatness', label: 'Neatness', labelHi: 'साफ़-सफ़ाई', labelBn: 'পরিচ্ছন্নতা', hint: 'Load tidy, bags stacked properly', weight: 2 },
  { key: 'holes_damage', label: 'Holes / Damage', labelHi: 'छेद / नुकसान', labelBn: 'ফুটো / ক্ষতি', hint: 'Torn or holed bags, spillage', weight: 3 },
  { key: 'moisture', label: 'Moisture / Wetness', labelHi: 'नमी / गीलापन', labelBn: 'আর্দ্রতা / ভেজা', hint: 'Wet or damp bags', weight: 3 },
  { key: 'dust', label: 'Dust / Foreign matter', labelHi: 'धूल / कचरा', labelBn: 'ধুলো / ময়লা', hint: 'Stones, sticks, dust in the seed', weight: 2 },
  { key: 'stitching', label: 'Bag stitching', labelHi: 'बोरी सिलाई', labelBn: 'বস্তার সেলাই', hint: 'Mouths properly stitched', weight: 1 },
  { key: 'insects', label: 'Insects / Weevil', labelHi: 'कीड़े / घुन', labelBn: 'পোকা', hint: 'Live or dead insects', weight: 2 },
  { key: 'colour', label: 'Colour uniformity', labelHi: 'रंग एक जैसा', labelBn: 'রঙের সমতা', hint: 'Even black colour, no mixing', weight: 1 },
];

export type MediaKind = 'PHOTO' | 'VIDEO';

export interface ShotSlot {
  key: string;
  kind: MediaKind;
  label: string;
  labelHi: string;
  labelBn: string;
  required: boolean;
  max: number;
}

/**
 * The guided shot list. Fixed slots rather than a free upload box, so every
 * inspection has the same evidence and a party dispute can be answered with
 * "here is the number plate, here is the load, here are the torn bags".
 */
export const SHOT_SLOTS: ShotSlot[] = [
  { key: 'plate', kind: 'PHOTO', label: 'Number plate', labelHi: 'नंबर प्लेट', labelBn: 'নম্বর প্লেট', required: true, max: 1 },
  { key: 'load_top', kind: 'PHOTO', label: 'Top of the load', labelHi: 'लोड ऊपर से', labelBn: 'লোডের উপর থেকে', required: true, max: 2 },
  { key: 'bags_closeup', kind: 'PHOTO', label: 'Bags close-up', labelHi: 'बोरी पास से', labelBn: 'বস্তা কাছ থেকে', required: true, max: 3 },
  { key: 'seed_closeup', kind: 'PHOTO', label: 'Seed in hand', labelHi: 'हाथ में बीज', labelBn: 'হাতে বীজ', required: false, max: 2 },
  { key: 'damaged', kind: 'PHOTO', label: 'Damaged / holed bags', labelHi: 'फटी / छेद वाली बोरी', labelBn: 'ছেঁড়া / ফুটো বস্তা', required: false, max: 6 },
  { key: 'wet', kind: 'PHOTO', label: 'Wet bags', labelHi: 'गीली बोरी', labelBn: 'ভেজা বস্তা', required: false, max: 4 },
  { key: 'floor_after', kind: 'PHOTO', label: 'Lorry floor after unloading', labelHi: 'खाली गाड़ी का फर्श', labelBn: 'খালি লরির মেঝে', required: false, max: 2 },
  { key: 'video_unload', kind: 'VIDEO', label: 'Unloading video', labelHi: 'उतराई वीडियो', labelBn: 'আনলোডিং ভিডিও', required: true, max: 1 },
  { key: 'video_damage', kind: 'VIDEO', label: 'Damage video', labelHi: 'नुकसान वीडियो', labelBn: 'ক্ষতির ভিডিও', required: false, max: 1 },
];

export function slotByKey(key: string): ShotSlot | undefined {
  return SHOT_SLOTS.find((s) => s.key === key);
}

/** Phone-compressed sizes are ~250 KB / ~6 MB; these caps leave headroom. */
export const MAX_PHOTO_BYTES = 3 * 1024 * 1024;
export const MAX_THUMB_BYTES = 300 * 1024;
/** WhatsApp's video-header ceiling is 16 MB, so anything bigger is useless to send. */
export const MAX_VIDEO_BYTES = 16 * 1024 * 1024;
export const MAX_VIDEO_SECONDS = 45;

export const PHOTO_MIMES = ['image/jpeg', 'image/webp'] as const;
export const VIDEO_MIMES = ['video/mp4', 'video/webm', 'video/quicktime'] as const;

export function extForMime(mime: string): string {
  switch (mime) {
    case 'image/jpeg': return 'jpg';
    case 'image/webp': return 'webp';
    case 'video/mp4': return 'mp4';
    case 'video/webm': return 'webm';
    case 'video/quicktime': return 'mov';
    default: throw new Error(`Unsupported type ${mime}`);
  }
}

/** Strips codec parameters: "video/mp4;codecs=avc1" -> "video/mp4". */
export function baseMime(mime: string): string {
  return mime.split(';')[0].trim().toLowerCase();
}

/**
 * Check the first bytes of an uploaded object against the type it claimed.
 * The bucket is private, but a viewer still renders these, so a file that is
 * not really a JPEG/MP4 must not survive.
 */
export function sniffMatches(buf: Buffer, mime: string): boolean {
  const m = baseMime(mime);
  if (m === 'image/jpeg') return sniffFileType(buf) === 'jpeg';
  if (m === 'image/webp') return sniffFileType(buf) === 'webp';
  if (m === 'video/mp4' || m === 'video/quicktime') {
    // ISO-BMFF: [size:4]["ftyp"]
    return buf.length >= 8 && buf.toString('latin1', 4, 8) === 'ftyp';
  }
  if (m === 'video/webm') {
    // EBML header
    return buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3;
  }
  return false;
}

export interface WeightedParam {
  key: string;
  weight: number;
}

/**
 * Weighted score 0-100: each 1-5 rating maps to 0-100% and is averaged by
 * weight. Unrated active parameters make the score null (incomplete), so a
 * half-filled form never shows a misleadingly high grade.
 */
export function computeScore(ratings: Record<string, unknown>, params: WeightedParam[]): number | null {
  const active = params.filter((p) => p.weight > 0);
  if (active.length === 0) return null;
  let total = 0;
  let weights = 0;
  for (const p of active) {
    const r = Number(ratings[p.key]);
    if (!Number.isInteger(r) || r < 1 || r > 5) return null;
    total += ((r - 1) / 4) * p.weight;
    weights += p.weight;
  }
  return Math.round((total / weights) * 100);
}

export function gradeFor(score: number | null): string | null {
  if (score === null) return null;
  if (score >= 85) return 'A';
  if (score >= 70) return 'B';
  if (score >= 50) return 'C';
  return 'D';
}

/** Which required slots still have no uploaded media. */
export function missingRequiredSlots(uploadedSlots: string[]): ShotSlot[] {
  const have = new Set(uploadedSlots);
  return SHOT_SLOTS.filter((s) => s.required && !have.has(s.key));
}

/** Keep only keys of known parameters with integer 1-5 values. */
export function cleanRatings(raw: unknown, allowedKeys: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== 'object') return out;
  const allowed = new Set(allowedKeys);
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const n = Number(v);
    if (allowed.has(k) && Number.isInteger(n) && n >= 1 && n <= 5) out[k] = n;
  }
  return out;
}

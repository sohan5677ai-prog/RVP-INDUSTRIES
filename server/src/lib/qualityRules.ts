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
  /** Bhojpuri (Devanagari): the hamali team is from Bihar. */
  labelBho: string;
  hint: string;
  weight: number;
  active: boolean;
  /**
   * true  = a HIGHER reading is better (neatness 90 % = very neat);
   * false = a LOWER reading is better (holes/damage 10 % = little damage).
   * The slider always records the plain reading; the score turns a
   * lower-is-better reading into quality as 100 - reading.
   */
  higherIsBetter: boolean;
}

/**
 * Seeded the first time the parameter table is empty. Owners can rename,
 * re-weight, disable, flip direction or add more from the Quality page.
 * Higher weight = more influence on the score.
 *
 * Only the three the owner asked for are on by default; the rest are kept,
 * switched off, so they can be turned back on from the Parameters dialog.
 */
export const DEFAULT_PARAMETERS: DefaultParameter[] = [
  { key: 'neatness', label: 'Neatness', labelHi: 'साफ़-सफ़ाई', labelBho: 'साफ-सफाई', hint: '100% = tidy load, bags stacked properly', weight: 2, active: true, higherIsBetter: true },
  { key: 'holes_damage', label: 'Holes / Damage', labelHi: 'छेद / नुकसान', labelBho: 'छेद / नुकसान', hint: '0% = no torn or holed bags; 100% = badly damaged', weight: 3, active: true, higherIsBetter: false },
  { key: 'dust', label: 'Dust / Foreign matter', labelHi: 'धूल / कचरा', labelBho: 'धूरा / कचरा', hint: '0% = clean seed; 100% = full of stones, sticks or dust', weight: 2, active: true, higherIsBetter: false },
  { key: 'moisture', label: 'Moisture / Wetness', labelHi: 'नमी / गीलापन', labelBho: 'नमी / भींजल', hint: '0% = completely dry; 100% = soaked', weight: 3, active: false, higherIsBetter: false },
  { key: 'stitching', label: 'Bag stitching', labelHi: 'बोरी सिलाई', labelBho: 'बोरा के सिलाई', hint: '100% = all mouths properly stitched', weight: 1, active: false, higherIsBetter: true },
  { key: 'insects', label: 'Insects / Weevil', labelHi: 'कीड़े / घुन', labelBho: 'कीड़ा / घुन', hint: '0% = no insects; 100% = heavily infested', weight: 2, active: false, higherIsBetter: false },
  { key: 'colour', label: 'Colour uniformity', labelHi: 'रंग एक जैसा', labelBho: 'रंग एक जइसन', hint: '100% = even black colour, no mixing', weight: 1, active: false, higherIsBetter: true },
];

/** Keys switched on by default (also applied once to the live table). */
export const DEFAULT_ACTIVE_KEYS = DEFAULT_PARAMETERS.filter((p) => p.active).map((p) => p.key);

export type MediaKind = 'PHOTO' | 'VIDEO';

export interface ShotSlot {
  key: string;
  kind: MediaKind;
  label: string;
  labelHi: string;
  labelBho: string;
  /** At least this many must be uploaded before submitting (0 = optional). */
  min: number;
  max: number;
  /** = min > 0; kept for older clients. */
  required: boolean;
  /** An old slot: still labels old media, never offered for new uploads. */
  legacy?: boolean;
}

/**
 * What the hamali team shoots: up to 4 photos (2 required) and up to 2 videos
 * (optional). Deliberately just two boxes - fewer taps at the unloading bay.
 * The number plate is no longer a separate shot; the AI pre-check reads it
 * from whichever photo shows it.
 */
export const SHOT_SLOTS: ShotSlot[] = [
  { key: 'photos', kind: 'PHOTO', label: 'Photos of the load', labelHi: 'माल की फ़ोटो', labelBho: 'माल के फोटो', min: 2, max: 4, required: true },
  { key: 'videos', kind: 'VIDEO', label: 'Unloading videos', labelHi: 'उतराई वीडियो', labelBho: 'उतराई के वीडियो', min: 0, max: 2, required: false },
  // Legacy guided slots - labels for media uploaded before the simplification.
  ...([
    ['plate', 'PHOTO', 'Number plate'], ['load_top', 'PHOTO', 'Top of the load'], ['bags_closeup', 'PHOTO', 'Bags close-up'],
    ['seed_closeup', 'PHOTO', 'Seed in hand'], ['damaged', 'PHOTO', 'Damaged / holed bags'], ['wet', 'PHOTO', 'Wet bags'],
    ['floor_after', 'PHOTO', 'Lorry floor after unloading'], ['video_unload', 'VIDEO', 'Unloading video'], ['video_damage', 'VIDEO', 'Damage video'],
  ] as const).map(([key, kind, label]) => ({ key, kind, label, labelHi: label, labelBho: label, min: 0, max: 0, required: false, legacy: true })),
];

/** The slots shown to the inspector. */
export const ACTIVE_SLOTS = SHOT_SLOTS.filter((s) => !s.legacy);

export function slotByKey(key: string): ShotSlot | undefined {
  return SHOT_SLOTS.find((s) => s.key === key);
}

/** A slot new media may be uploaded into (never a legacy one). */
export function activeSlotByKey(key: string): ShotSlot | undefined {
  return ACTIVE_SLOTS.find((s) => s.key === key);
}

export function slotLabel(key: string): string {
  return slotByKey(key)?.label ?? key;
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
  /** Default true. false = lower reading is better (damage, dust). */
  higherIsBetter?: boolean;
}

/** A reading as quality (higher = better): lower-is-better readings are flipped. */
export function qualityOf(reading: number, higherIsBetter = true): number {
  return higherIsBetter ? reading : 100 - reading;
}

/** Ratings are whole percentages, 0-100, higher is better. */
export const RATING_MIN = 0;
export const RATING_MAX = 100;

function isRating(n: number): boolean {
  return Number.isInteger(n) && n >= RATING_MIN && n <= RATING_MAX;
}

/**
 * Weighted score 0-100: the weighted mean of each reading AS QUALITY (a
 * lower-is-better reading counts as 100 - reading).
 * Unrated active parameters make the score null (incomplete), so a
 * half-filled form never shows a misleadingly high grade.
 */
export function computeScore(ratings: Record<string, unknown>, params: WeightedParam[]): number | null {
  const active = params.filter((p) => p.weight > 0);
  if (active.length === 0) return null;
  let total = 0;
  let weights = 0;
  for (const p of active) {
    const v = ratings[p.key];
    if (v === undefined || v === null || v === '') return null;
    const r = Number(v);
    if (!isRating(r)) return null;
    total += qualityOf(r, p.higherIsBetter !== false) * p.weight;
    weights += p.weight;
  }
  return Math.round(total / weights);
}

export function gradeFor(score: number | null): string | null {
  if (score === null) return null;
  if (score >= 85) return 'A';
  if (score >= 70) return 'B';
  if (score >= 50) return 'C';
  return 'D';
}

/** Active slots that have fewer uploads than their minimum. */
export function missingRequiredSlots(uploadedSlots: string[]): ShotSlot[] {
  const count = new Map<string, number>();
  for (const k of uploadedSlots) count.set(k, (count.get(k) ?? 0) + 1);
  return ACTIVE_SLOTS.filter((s) => (count.get(s.key) ?? 0) < s.min);
}

/** Keep only keys of known parameters with whole-number 0-100 values. */
export function cleanRatings(raw: unknown, allowedKeys: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== 'object') return out;
  const allowed = new Set(allowedKeys);
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v === null || v === undefined || v === '') continue;
    const n = Number(v);
    if (allowed.has(k) && isRating(n)) out[k] = n;
  }
  return out;
}

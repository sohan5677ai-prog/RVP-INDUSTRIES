/**
 * Pure rules for the Gemini pre-check (phase 4): turning what the model saw
 * into flags an owner should look at. No network here, so it is unit-tested.
 * Everything is advisory - nothing in the app changes a rating on its own.
 */

export interface AiRating {
  key: string;
  rating: number | null; // 0-100 %, higher is better; null = cannot judge from the photos
  reason: string;
}

export interface AiAssessment {
  ratings: AiRating[];
  plateText: string | null;
  damagedBagsVisible: number | null;
  wetBagsVisible: number | null;
  issues: string[];
  photoProblems: string | null;
  summary: string;
  confidence: 'LOW' | 'MEDIUM' | 'HIGH';
  photosUsed: number;
  model: string;
}

export type AiFlag =
  | { type: 'RATING_GAP'; key: string; inspector: number; ai: number; reason: string }
  | { type: 'PLATE_MISMATCH'; photo: string; expected: string }
  | { type: 'PHOTO_PROBLEM'; detail: string };

/** A gap this large (percentage points) between the inspector and the model is worth a second look. */
export const GAP_THRESHOLD = 25;

/** "AP 03 TX-1234" -> "AP03TX1234". */
export function normalisePlate(v: string | null | undefined): string {
  return (v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/**
 * Do two plate readings agree? Exact after normalising, or one contains the
 * other (a photo often catches only part of the plate, e.g. "TX1234").
 * Confusable characters (O/0, I/1, B/8, S/5, Z/2) are treated as equal,
 * because that is the model misreading, not a different lorry.
 */
export function platesMatch(seen: string | null | undefined, expected: string): boolean {
  const fold = (s: string) => normalisePlate(s).replace(/O/g, '0').replace(/[IL]/g, '1').replace(/B/g, '8').replace(/S/g, '5').replace(/Z/g, '2');
  const a = fold(seen ?? '');
  const b = fold(expected);
  if (a.length < 4 || b.length < 4) return true; // too little read to accuse anyone
  return a === b || a.includes(b) || b.includes(a);
}

export function computeFlags(
  ai: Pick<AiAssessment, 'ratings' | 'plateText' | 'photoProblems'>,
  inspectorRatings: Record<string, number> | null | undefined,
  lorryNumber: string,
): AiFlag[] {
  const flags: AiFlag[] = [];
  for (const r of ai.ratings) {
    const insp = inspectorRatings?.[r.key];
    if (r.rating === null || insp === undefined) continue;
    if (Math.abs(insp - r.rating) >= GAP_THRESHOLD) {
      flags.push({ type: 'RATING_GAP', key: r.key, inspector: insp, ai: r.rating, reason: r.reason });
    }
  }
  if (ai.plateText && !platesMatch(ai.plateText, lorryNumber)) {
    flags.push({ type: 'PLATE_MISMATCH', photo: ai.plateText, expected: lorryNumber });
  }
  if (ai.photoProblems && ai.photoProblems.trim()) {
    flags.push({ type: 'PHOTO_PROBLEM', detail: ai.photoProblems.trim() });
  }
  return flags;
}

/** Keep only known keys with 0-100 (or null) ratings, rounded; tolerate model noise. */
export function cleanAiRatings(raw: unknown, allowedKeys: string[]): AiRating[] {
  if (!Array.isArray(raw)) return [];
  const allowed = new Set(allowedKeys);
  const seen = new Set<string>();
  const out: AiRating[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const { key, rating, reason } = item as Record<string, unknown>;
    if (typeof key !== 'string' || !allowed.has(key) || seen.has(key)) continue;
    const n = Number(rating);
    seen.add(key);
    out.push({
      key,
      rating: rating !== null && rating !== undefined && Number.isFinite(n) && n >= 0 && n <= 100 ? Math.round(n) : null,
      reason: typeof reason === 'string' ? reason.slice(0, 300) : '',
    });
  }
  return out;
}

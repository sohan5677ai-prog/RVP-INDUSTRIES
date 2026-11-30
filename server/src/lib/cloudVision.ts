/**
 * Google Cloud Vision as a second, independent reader of buyer kata slips.
 *
 * Gemini reads the slip and fills fields itself. Cloud Vision only returns the
 * raw printed text; the fields are then picked out here by plain rules, so the
 * two readings fail in different ways. When they agree on the lorry and the
 * net weight the slip is trustworthy; when they don't, the owner is told to
 * look at the photo before approving.
 *
 * Off unless GOOGLE_VISION_API_KEY is set (a key from a Google Cloud project
 * with the Cloud Vision API enabled). Never throws - a failed call just means
 * no cross-check.
 */
import { logger } from './logger.js';

const VISION_URL = 'https://vision.googleapis.com/v1/images:annotate';

export interface VisionKataReading {
  /** Full text as Vision read it (kept for the audit trail). */
  text: string;
  lorryNumber?: string;
  grossWeightKg?: number;
  tareWeightKg?: number;
  netWeightKg?: number;
}

export function isVisionConfigured(): boolean {
  return !!process.env.GOOGLE_VISION_API_KEY;
}

/** Raw OCR text of an image, or null when not configured / the call failed. */
export async function visionReadText(buffer: Buffer, mimeType = 'image/jpeg'): Promise<string | null> {
  const key = process.env.GOOGLE_VISION_API_KEY;
  if (!key) return null;
  // images:annotate takes images only; a PDF slip is left to Gemini alone.
  if (!mimeType.startsWith('image/')) return null;
  try {
    const res = await fetch(`${VISION_URL}?key=${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requests: [
          {
            image: { content: buffer.toString('base64') },
            features: [{ type: 'DOCUMENT_TEXT_DETECTION' }],
            imageContext: { languageHints: ['en'] },
          },
        ],
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      logger.warn(`[vision] annotate failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      return null;
    }
    const json: any = await res.json();
    const r = json?.responses?.[0];
    if (r?.error) {
      logger.warn(`[vision] annotate error: ${r.error.message ?? JSON.stringify(r.error)}`);
      return null;
    }
    return (r?.fullTextAnnotation?.text ?? r?.textAnnotations?.[0]?.description ?? '') as string;
  } catch (err) {
    logger.warn(`[vision] annotate threw: ${(err as Error)?.message}`);
    return null;
  }
}

// Indian registration: state (2 letters) + RTO (1-2 digits) + series (0-3
// letters) + number (4 digits). Spaces/dashes optional. Bharat series too.
const REG_RE = /\b([A-Z]{2})[\s.-]*(\d{1,2})[\s.-]*([A-Z]{0,3})[\s.-]*(\d{4})\b/g;
const BH_RE = /\b(\d{2})[\s.-]*BH[\s.-]*(\d{4})[\s.-]*([A-Z]{1,2})\b/g;
const STATE_CODES = new Set(
  'AN AP AR AS BR CG CH DD DL GA GJ HP HR JH JK KA KL LA LD MH ML MN MP MZ NL OD OR PB PY RJ SK TN TR TS UK UP WB'.split(' ')
);

/** Vehicle number on the slip: prefer one on a "Vehicle" line, else the first plausible plate. */
export function findLorryNumber(text: string): string | undefined {
  const up = text.toUpperCase();
  const plates = (s: string): string[] => {
    const out: string[] = [];
    for (const m of s.matchAll(REG_RE)) {
      if (STATE_CODES.has(m[1])) out.push(`${m[1]}${m[2]}${m[3]}${m[4]}`);
    }
    for (const m of s.matchAll(BH_RE)) out.push(`${m[1]}BH${m[2]}${m[3]}`);
    return out;
  };
  for (const line of up.split('\n')) {
    if (/VEH|VECH|TRUCK|LORRY|V\.?\s*NO/.test(line)) {
      const p = plates(line);
      if (p.length) return p[0];
    }
  }
  return plates(up)[0];
}

/**
 * The three weights. Vision often prints the labels in one block and the
 * values in another, so labels can't be trusted to sit next to their numbers.
 * Instead: take every weight-sized number on the slip and find the triple
 * where one minus another equals a third (gross − tare = net). That identity
 * is what makes a weighbridge slip one, and a random triple almost never
 * satisfies it exactly.
 */
export function findWeights(text: string): { gross: number; tare: number; net: number } | undefined {
  const cleaned = text
    // dates and times are not weights
    .replace(/\b\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b/g, ' ')
    .replace(/\b\d{1,2}:\d{2}(:\d{2})?\b/g, ' ')
    // "48,730" -> "48730"
    .replace(/(\d),(\d{3})\b/g, '$1$2');
  // number -> position of its first appearance
  const firstAt = new Map<number, number>();
  for (const m of cleaned.matchAll(/(?<![\d.])(\d{3,5})(?![\d.])/g)) {
    const n = Number(m[1]);
    if (n >= 500 && n <= 80_000 && !firstAt.has(n)) firstAt.set(n, m.index ?? 0);
  }
  const list = [...firstAt.keys()].sort((a, b) => b - a);

  // A number printed right after a TARE label (same line), if any.
  const labelledTare = (() => {
    const m = cleaned.match(/TARE[^\d\n]{0,20}(\d{3,5})(?!\d)/i);
    return m ? Number(m[1]) : undefined;
  })();

  // gross = a + b: the largest such gross wins.
  for (const g of list) {
    for (const a of list) {
      const b = g - a;
      if (a >= g || b >= a || b < 500 || !firstAt.has(b)) continue;
      // a and b are tare and net in some order. gross − tare = net holds both
      // ways, so the arithmetic can't tell them apart: use the TARE label when
      // it sits next to its number, else print order (slips print gross,
      // tare, net, top to bottom).
      let tare: number;
      if (labelledTare === a || labelledTare === b) tare = labelledTare;
      else tare = firstAt.get(a)! < firstAt.get(b)! ? a : b;
      return { gross: g, tare, net: g - tare };
    }
  }
  return undefined;
}

export function parseKataText(text: string): VisionKataReading {
  const out: VisionKataReading = { text };
  const lorry = findLorryNumber(text);
  if (lorry) out.lorryNumber = lorry;
  const w = findWeights(text);
  if (w) {
    out.grossWeightKg = w.gross;
    out.tareWeightKg = w.tare;
    out.netWeightKg = w.net;
  }
  return out;
}

/** Read a slip with Cloud Vision. Null when not configured or the call failed. */
export async function visionReadKata(buffer: Buffer, mimeType = 'image/jpeg'): Promise<VisionKataReading | null> {
  const text = await visionReadText(buffer, mimeType);
  if (text == null) return null;
  return parseKataText(text);
}

import { GoogleGenAI, Type } from '@google/genai';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { createGeminiClient } from '../lib/geminiClient.js';
import { logger } from '../lib/logger.js';
import sharp from '../lib/sharpInstance.js';
import { SHOT_SLOTS } from '../lib/qualityRules.js';
import { cleanAiRatings, computeFlags, type AiAssessment, type AiFlag } from '../lib/qualityAiRules.js';
import { downloadObject, listParameters } from './qualityInspection.service.js';

/**
 * Gemini pre-check (phase 4). When the inspector submits, the model looks at
 * up to six photos and gives its own 0-100 % rating for every parameter it can
 * judge, reads the number plate, and counts clearly damaged / wet bags. The
 * owner page shows where it disagrees with the inspector (25+ points), a
 * plate that does not match the lorry, or unusable photos.
 *
 * Advisory only: it never changes a rating, a score or a status. Runs after
 * the inspector's response (they never wait on it), costs one Gemini call per
 * inspection, and photos are shrunk to ~1024 px first so it stays inside the
 * free tier. Without GEMINI_API_KEY it records why and does nothing else.
 */

const MODEL = 'gemini-2.5-flash';
const MAX_PHOTOS = 6;
/** Plate first (for the plate read), then what shows the load's condition. */
const SLOT_ORDER = ['photos', 'plate', 'load_top', 'damaged', 'bags_closeup', 'wet', 'seed_closeup', 'floor_after'];

export interface StoredAssessment extends AiAssessment {
  flags: AiFlag[];
}

let client: GoogleGenAI | null = null;
function gemini(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;
  if (!client) client = createGeminiClient(apiKey);
  return client;
}

const SCHEMA = {
  type: Type.OBJECT,
  properties: {
    ratings: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          key: { type: Type.STRING },
          rating: { type: Type.INTEGER, nullable: true },
          reason: { type: Type.STRING },
        },
        required: ['key', 'reason'],
      },
    },
    plateText: { type: Type.STRING, nullable: true },
    damagedBagsVisible: { type: Type.INTEGER, nullable: true },
    wetBagsVisible: { type: Type.INTEGER, nullable: true },
    issues: { type: Type.ARRAY, items: { type: Type.STRING } },
    photoProblems: { type: Type.STRING, nullable: true },
    summary: { type: Type.STRING },
    confidence: { type: Type.STRING, enum: ['LOW', 'MEDIUM', 'HIGH'] },
  },
  required: ['ratings', 'issues', 'summary', 'confidence'],
};

function prompt(params: Array<{ key: string; label: string; hint: string | null; higherIsBetter: boolean }>, lorryNumber: string, captions: string[]): string {
  return `You are a quality inspector at a tamarind seed (black seed) processing mill in India.
A lorry of bagged tamarind seed is being unloaded. The photos below were taken by the unloading
team. Each photo is preceded by a caption saying what it is meant to show. Lorry: ${lorryNumber}.

Give each parameter a whole-number PERCENTAGE reading from 0 to 100 using ONLY what is visible in
the photos. Each parameter below says which way is better:
- [higher is better]: 100 = perfect, 75 = good, 50 = acceptable, 25 = bad, 0 = very bad.
- [lower is better]: the reading is HOW MUCH of the problem you see - 0 = none at all (perfect),
  25 = a little, 50 = noticeable, 75 = a lot, 100 = very bad.
If a parameter cannot be judged from these photos, return rating null and say why in "reason".
Give a short, concrete reason for every rating (what you saw, which photo).

Parameters (use these exact keys):
${params.map((p) => `- ${p.key}: ${p.label} [${p.higherIsBetter ? 'higher is better' : 'lower is better'}]${p.hint ? ` (${p.hint})` : ''}`).join('\n')}

Also return:
- plateText: the vehicle registration number exactly as readable in the photos, or null if no plate is readable.
- damagedBagsVisible / wetBagsVisible: how many clearly torn/holed or wet bags you can actually see
  across all photos (a lower bound, not an estimate of the whole lorry); null if you cannot tell.
- issues: up to 5 short notes on quality problems you see (torn bags, spillage, mould, foreign matter...).
- photoProblems: one sentence if photos are blurry, too dark, do not show what the caption says,
  look like screenshots, or look like the same photo repeated; otherwise null.
- summary: at most two plain sentences for the mill owner.
- confidence: LOW, MEDIUM or HIGH in your overall assessment.

Photos: ${captions.map((c, i) => `${i + 1}. ${c}`).join('; ')}.`;
}

const inFlight = new Map<string, Promise<StoredAssessment | null>>();

/**
 * Assess one inspection and store the result (aiAssessment / aiAssessedAt, or
 * aiError on failure - the previous assessment is kept). Never throws.
 */
export function runAiCheck(inspectionId: string): Promise<StoredAssessment | null> {
  const existing = inFlight.get(inspectionId);
  if (existing) return existing;
  const p = assess(inspectionId).finally(() => inFlight.delete(inspectionId));
  inFlight.set(inspectionId, p);
  return p;
}

async function fail(inspectionId: string, message: string): Promise<null> {
  await prisma.qualityInspection
    .update({ where: { id: inspectionId }, data: { aiError: message.slice(0, 500) } })
    .catch(() => undefined);
  return null;
}

async function assess(inspectionId: string): Promise<StoredAssessment | null> {
  try {
    const ai = gemini();
    if (!ai) return await fail(inspectionId, 'Gemini is not configured (GEMINI_API_KEY).');

    const row = await prisma.qualityInspection.findUnique({
      where: { id: inspectionId },
      select: {
        id: true, lorryNumber: true, inspectorRatings: true, ratings: true,
        media: { where: { uploaded: true, purgedAt: null, kind: 'PHOTO' }, orderBy: { createdAt: 'asc' }, select: { slot: true, storagePath: true } },
      },
    });
    if (!row) return null;
    if (row.media.length === 0) return await fail(inspectionId, 'No photos to check.');

    const rank = (s: string) => { const i = SLOT_ORDER.indexOf(s); return i < 0 ? 99 : i; };
    const sorted = [...row.media].sort((a, b) => rank(a.slot) - rank(b.slot));
    const picked: typeof sorted = [];
    for (const m of sorted) if (picked.length < MAX_PHOTOS && !picked.some((p) => p.slot === m.slot)) picked.push(m);
    for (const m of sorted) if (picked.length < MAX_PHOTOS && !picked.includes(m)) picked.push(m);

    const images = (await Promise.all(picked.map(async (m) => {
      const buf = await downloadObject(m.storagePath);
      if (!buf) return null;
      const small = await sharp(buf).rotate().resize(1024, 1024, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 75 }).toBuffer();
      return { caption: SHOT_SLOTS.find((s) => s.key === m.slot)?.label ?? m.slot, data: small.toString('base64') };
    }))).filter((x): x is { caption: string; data: string } => !!x);
    if (images.length === 0) return await fail(inspectionId, 'Could not read the photos from storage.');

    const params = (await listParameters({ activeOnly: true })).map((p) => ({ key: p.key, label: p.label, hint: p.hint, higherIsBetter: p.higherIsBetter }));
    const parts = [
      { text: prompt(params, row.lorryNumber, images.map((i) => i.caption)) },
      ...images.flatMap((img, i) => [
        { text: `Photo ${i + 1}: ${img.caption}` },
        { inlineData: { mimeType: 'image/jpeg', data: img.data } },
      ]),
    ];

    let text: string | undefined;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await ai.models.generateContent({
          model: MODEL,
          contents: [{ role: 'user', parts }],
          config: { responseMimeType: 'application/json', responseSchema: SCHEMA, temperature: 0.2 },
        });
        text = res.text;
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (attempt < 3 && /429|503|Too Many Requests|overloaded/i.test(msg)) {
          await new Promise((r) => setTimeout(r, attempt * 3000));
          continue;
        }
        return await fail(inspectionId, `Gemini error: ${msg}`);
      }
    }
    if (!text) return await fail(inspectionId, 'Gemini returned an empty response.');

    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(text);
    } catch {
      return await fail(inspectionId, 'Gemini returned an unreadable response.');
    }

    const int = (v: unknown) => (Number.isInteger(Number(v)) && Number(v) >= 0 ? Number(v) : null);
    const conf = raw.confidence === 'HIGH' || raw.confidence === 'MEDIUM' ? raw.confidence : 'LOW';
    const assessment: AiAssessment = {
      ratings: cleanAiRatings(raw.ratings, params.map((p) => p.key)),
      plateText: typeof raw.plateText === 'string' && raw.plateText.trim() ? raw.plateText.trim().slice(0, 20) : null,
      damagedBagsVisible: raw.damagedBagsVisible === null ? null : int(raw.damagedBagsVisible),
      wetBagsVisible: raw.wetBagsVisible === null ? null : int(raw.wetBagsVisible),
      issues: Array.isArray(raw.issues) ? raw.issues.filter((s): s is string => typeof s === 'string').slice(0, 5).map((s) => s.slice(0, 200)) : [],
      photoProblems: typeof raw.photoProblems === 'string' && raw.photoProblems.trim() ? raw.photoProblems.trim().slice(0, 300) : null,
      summary: typeof raw.summary === 'string' ? raw.summary.slice(0, 500) : '',
      confidence: conf,
      photosUsed: images.length,
      model: MODEL,
    };
    const inspector = (row.inspectorRatings ?? row.ratings) as Record<string, number> | null;
    const stored: StoredAssessment = { ...assessment, flags: computeFlags(assessment, inspector, row.lorryNumber) };

    await prisma.qualityInspection.update({
      where: { id: inspectionId },
      data: { aiAssessment: stored as unknown as Prisma.InputJsonValue, aiAssessedAt: new Date(), aiError: null },
    });
    return stored;
  } catch (err) {
    logger.error(`[quality-ai] check failed for ${inspectionId}`, err);
    return fail(inspectionId, err instanceof Error ? err.message : String(err));
  }
}

/** How many flags a stored assessment carries (for the list badge). */
export function flagCount(stored: Prisma.JsonValue | null): number {
  const f = (stored as { flags?: unknown } | null)?.flags;
  return Array.isArray(f) ? f.length : 0;
}

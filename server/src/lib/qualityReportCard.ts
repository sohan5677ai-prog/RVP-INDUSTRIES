import sharp from './sharpInstance.js';
import { brandLogo } from './brandAssets.js';
import { pngSize } from './signatureAssets.js';

/**
 * The Quality Report Card: one 1080x1350 JPEG (WhatsApp's portrait image
 * shape). It is the image header of the owners' review alert (and the image
 * the party gallery offers), so a template that can hold only ONE image still
 * shows the whole inspection.
 *
 * Laid out in the same house style as the party's PDF report
 * (qualityReportPdf.ts): white letterhead with the RVP logo, "QUALITY
 * INSPECTION REPORT" + lorry/PO/date on the right, a brand rule, the
 * Report-for / Consignment / Result panels, the dark-banded assessment table,
 * the bag / deduction boxes, then the photos - large and whole, never cropped
 * (each carries the lorry/time stamp taken at unloading).
 *
 * Photos only: videos go out as their own WhatsApp messages right after, so no
 * video frame is drawn here.
 *
 * Drawn as SVG over a sharp canvas - the same approach as the weighbridge slip,
 * which renders on Render with its system fonts. No ₹ glyph (the system font
 * may lack it): amounts read "Rs".
 */

export const CARD_W = 1080;
export const CARD_H = 1350;

export interface CardRating {
  label: string;
  value: number | null; // the reading, 0-100 %
  /** false = a lower reading is better (holes/damage, dust). Default true. */
  higherIsBetter?: boolean;
}

export interface CardCompany {
  address?: string | null;
  gstin?: string | null;
  contact?: string | null;
}

export interface CardInput {
  companyName: string;
  company?: CardCompany;
  partyName: string;
  partyPhone?: string | null;
  lorryNumber: string;
  poNumber: string | null;
  dateLabel: string; // already IST-formatted (unloaded / submitted)
  approvedLabel?: string | null;
  grade: string | null;
  score: number | null;
  ratings: CardRating[];
  totalBags?: number | null; // no longer shown (tonnage-based buying)
  damagedBags: number | null;
  wetBags?: number | null; // no longer shown
  deductionLabel: string;
  deductionKg?: number | null;
  deductionAmount?: number | null;
  photos: Array<{ buffer: Buffer; label: string }>; // up to 4, photos only
  draft?: boolean; // owner-review copy, before approval
}

// Palette shared with qualityReportPdf.ts / statementPdf.ts.
const INK = '#111827';
const SUB = '#374151';
const MUTED = '#6b7280';
const HAIR = '#d1d5db';
const BRAND = '#ad4f0a';
const BAND = '#1f2937';
const ZEBRA = '#fafafa';
const TRACK = '#e5e7eb';

const GRADE_COLOR: Record<string, string> = { A: '#047857', B: '#4d7c0f', C: '#b45309', D: '#b91c1c' };
const GRADE_WORD: Record<string, string> = { A: 'Excellent', B: 'Good', C: 'Fair', D: 'Poor' };

/** Colour for a 0-100 quality (higher = better), banded like the grade. */
export function ratingColor(q: number | null): string {
  if (q === null) return '#9ca3af';
  if (q >= 85) return '#047857';
  if (q >= 70) return '#4d7c0f';
  if (q >= 50) return '#b45309';
  if (q >= 30) return '#c2410c';
  return '#b91c1c';
}

const FONT = `Arial, 'Helvetica Neue', Helvetica, 'DejaVu Sans', sans-serif`;

export function escapeXml(s: string): string {
  return s.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]!));
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Greedy word wrap by character count (SVG has none), at most `lines` lines. */
function wrap(s: string, max: number, lines: number): string[] {
  const out: string[] = [];
  let cur = '';
  for (const word of s.split(/\s+/).filter(Boolean)) {
    if (!cur) cur = word;
    else if ((cur + ' ' + word).length <= max) cur += ' ' + word;
    else { out.push(cur); cur = word; }
  }
  if (cur) out.push(cur);
  if (out.length > lines) {
    const kept = out.slice(0, lines);
    kept[lines - 1] = clip(`${kept[lines - 1]} ${out.slice(lines).join(' ')}`, max);
    return kept;
  }
  return out;
}

const M = 44; // side margin
const RIGHT = CARD_W - M;
const W = RIGHT - M;

interface Rect { left: number; top: number; w: number; h: number }

/** Photos run from below the "Photographic Evidence" title down to the footer. */
const PHOTO_BOTTOM = CARD_H - 66;
const PHOTO_GAP = 16;

/**
 * Lay photos side by side at one common height, each at its own aspect ratio
 * (no grey bars around portrait shots), as tall as the space allows, centred.
 */
export function photoRects(aspects: number[], top: number, bottom = PHOTO_BOTTOM): Rect[] {
  if (aspects.length === 0) return [];
  const maxH = bottom - top;
  const gaps = PHOTO_GAP * (aspects.length - 1);
  const sum = aspects.reduce((a, b) => a + b, 0);
  const h = Math.floor(Math.min(maxH, (W - gaps) / sum));
  const widths = aspects.map((a) => Math.floor(a * h));
  const total = widths.reduce((a, b) => a + b, 0) + gaps;
  let x = M + Math.floor((W - total) / 2);
  return widths.map((w) => { const r = { left: x, top, w, h }; x += w + PHOTO_GAP; return r; });
}

/** Upright photo (EXIF applied) and its width/height ratio. */
async function upright(buf: Buffer): Promise<{ data: Buffer; aspect: number }> {
  const { data, info } = await sharp(buf).rotate().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 95 }).toBuffer({ resolveWithObject: true });
  return { data, aspect: info.width / info.height };
}

/** The whole photo (stamp intact), resized sharply into its rect. */
async function tile(data: Buffer, rect: Rect) {
  const input = await sharp(data).resize(rect.w, rect.h, { fit: 'fill', kernel: 'lanczos3' })
    .sharpen({ sigma: 0.6 }).jpeg({ quality: 92 }).toBuffer();
  return { input, left: rect.left, top: rect.top };
}

/** The logo scaled to `height`, or null when the artwork is missing. */
async function logoLayer(height: number): Promise<{ input: Buffer; width: number } | null> {
  const buf = brandLogo();
  const size = buf ? pngSize(buf) : null;
  if (!buf || !size) return null;
  const width = Math.round((size.width * height) / size.height);
  return { input: await sharp(buf).resize(width, height).png().toBuffer(), width };
}

const t = (x: number, y: number, size: number, weight: number, fill: string, s: string, extra = '') =>
  `<text x="${x}" y="${y}" font-family="${FONT}" font-size="${size}" font-weight="${weight}" fill="${fill}"${extra}>${escapeXml(s)}</text>`;

export async function renderQualityCard(input: CardInput): Promise<Buffer> {
  const photos = input.photos.slice(0, 4);
  const [prepared, logo] = await Promise.all([
    Promise.all(photos.map((p) => upright(p.buffer))),
    logoLayer(84),
  ]);

  const parts: string[] = [];

  /* -- letterhead -------------------------------------------------------- */
  let ly = 36;
  if (logo) ly += 84 + 10;
  else { parts.push(t(M, 76, 40, 800, INK, clip(input.companyName, 26))); ly = 96; }
  const co = input.company ?? {};
  const addr = co.address ? wrap(co.address.replace(/\n/g, ', '), 54, 3) : [];
  for (const line of addr) { parts.push(t(M, ly + 16, 17, 400, SUB, line)); ly += 22; }
  const idLine = [co.gstin ? `GSTIN: ${co.gstin}` : null, co.contact ? `Phone: ${co.contact}` : null].filter(Boolean).join('  ·  ');
  if (idLine) { parts.push(t(M, ly + 16, 17, 400, SUB, idLine)); ly += 22; }

  parts.push(t(RIGHT, 66, 27, 800, INK, 'QUALITY INSPECTION REPORT', ' text-anchor="end" letter-spacing="2"'));
  parts.push(`<rect x="${RIGHT - 470}" y="80" width="470" height="3" fill="${BAND}"/>`);
  let ry = 112;
  const meta: [string, string][] = [['Lorry', input.lorryNumber], ['PO', input.poNumber ?? '-'], ['Unloaded', input.dateLabel]];
  if (input.approvedLabel) meta.push(['Approved', input.approvedLabel]);
  for (const [k, v] of meta) {
    parts.push(t(RIGHT, ry, 19, 700, INK, clip(v, 26), ' text-anchor="end"'));
    parts.push(t(RIGHT - 290, ry, 19, 400, MUTED, k, ' text-anchor="end"'));
    ry += 28;
  }
  if (input.draft) {
    parts.push(t(RIGHT, ry + 4, 16, 800, '#b91c1c', 'DRAFT - AWAITING OWNER APPROVAL', ' text-anchor="end" letter-spacing="1"'));
    ry += 26;
  }

  let y = Math.max(ly, ry) + 10;
  parts.push(`<rect x="${M}" y="${y}" width="${W}" height="5" fill="${BRAND}"/>`);
  y += 24;

  /* -- panels: report for / consignment / result ------------------------- */
  const panelH = 168;
  const pw = [Math.round(W * 0.37), Math.round(W * 0.35)];
  pw.push(W - pw[0] - pw[1]);
  const px = [M, M + pw[0], M + pw[0] + pw[1]];
  pw.forEach((w, i) => parts.push(`<rect x="${px[i]}" y="${y}" width="${w}" height="${panelH}" fill="#ffffff" stroke="${HAIR}" stroke-width="1.5"/>`));
  const head = (s: string, x: number) => parts.push(t(x, y + 34, 16, 800, BRAND, s.toUpperCase(), ' letter-spacing="2"'));
  const ins = 20;

  head('Report for', px[0] + ins);
  const nameLines = wrap(input.partyName, 20, 2);
  nameLines.forEach((l, i) => parts.push(t(px[0] + ins, y + 72 + i * 32, 25, 800, INK, l)));
  if (input.partyPhone) parts.push(t(px[0] + ins, y + 72 + nameLines.length * 32 + 8, 18, 400, SUB, `Phone: ${input.partyPhone}`));

  head('Consignment', px[1] + ins);
  const kv: [string, string][] = [
    ['Lorry', input.lorryNumber],
    ['PO', input.poNumber ?? '-'],
    ['Commodity', 'Black seed'],
    ['Photos', String(photos.length)],
  ];
  kv.forEach(([k, v], i) => {
    parts.push(t(px[1] + ins, y + 70 + i * 26, 18, 400, MUTED, k));
    parts.push(t(px[1] + ins + 112, y + 70 + i * 26, 18, 700, INK, clip(v, 18)));
  });

  head('Result', px[2] + ins);
  const grade = input.grade ?? '-';
  const gColor = GRADE_COLOR[grade] ?? MUTED;
  const cx = px[2] + ins + 48;
  const cy = y + 104;
  parts.push(`<circle cx="${cx}" cy="${cy}" r="46" fill="${gColor}"/>`);
  parts.push(t(cx, cy + 18, 52, 800, '#ffffff', grade, ' text-anchor="middle"'));
  parts.push(`<text x="${cx + 64}" y="${cy + 2}" font-family="${FONT}"><tspan font-size="44" font-weight="800" fill="${INK}">${input.score === null ? '-' : input.score}</tspan><tspan font-size="20" fill="${MUTED}"> / 100</tspan></text>`);
  if (GRADE_WORD[grade]) parts.push(t(cx + 64, cy + 32, 20, 700, gColor, GRADE_WORD[grade]));
  y += panelH + 46;

  /* -- quality assessment table ------------------------------------------ */
  parts.push(t(M, y, 25, 800, INK, 'Quality Assessment'));
  y += 16;
  const bandH = 46;
  parts.push(`<rect x="${M}" y="${y}" width="${W}" height="${bandH}" fill="${BAND}"/>`);
  const colBetter = M + 420;
  const colBar = M + 640;
  parts.push(t(M + 18, y + 30, 16, 800, '#ffffff', 'PARAMETER', ' letter-spacing="2"'));
  parts.push(t(colBetter, y + 30, 16, 800, '#ffffff', 'BETTER WHEN', ' letter-spacing="2"'));
  parts.push(t(colBar, y + 30, 16, 800, '#ffffff', 'READING', ' letter-spacing="2"'));
  y += bandH;
  const ratings = input.ratings.slice(0, 6);
  const rowH = ratings.length <= 3 ? 56 : Math.floor(168 / Math.max(1, ratings.length));
  ratings.forEach((r, i) => {
    const ry2 = y + i * rowH;
    if (i % 2 === 1) parts.push(`<rect x="${M}" y="${ry2}" width="${W}" height="${rowH}" fill="${ZEBRA}"/>`);
    const v = r.value;
    const hib = r.higherIsBetter !== false;
    // Bar length = the reading; colour = the QUALITY (so 10 % damage is short and green).
    const quality = v === null ? null : hib ? v : 100 - v;
    const mid = ry2 + rowH / 2;
    const barW = 250;
    parts.push(t(M + 18, mid + 8, 22, 700, INK, clip(r.label, 30)));
    parts.push(t(colBetter, mid + 7, 19, 400, SUB, hib ? 'Higher' : 'Lower'));
    parts.push(`<rect x="${colBar}" y="${mid - 9}" width="${barW}" height="18" rx="9" fill="${TRACK}"/>`);
    if (v) parts.push(`<rect x="${colBar}" y="${mid - 9}" width="${Math.max(18, Math.round((barW * v) / 100))}" height="18" rx="9" fill="${ratingColor(quality)}"/>`);
    parts.push(t(RIGHT - 16, mid + 8, 22, 800, ratingColor(quality), v === null ? '-' : `${v}%`, ' text-anchor="end"'));
  });
  y += rowH * ratings.length;
  parts.push(`<rect x="${M}" y="${y}" width="${W}" height="1.5" fill="${HAIR}"/>`);
  y += 22;

  /* -- bags / deduction --------------------------------------------------- */
  const boxH = 108;
  const gap = 18;
  const bw = Math.floor((W - gap * 2) / 3);
  const kg = input.deductionKg;
  const amt = input.deductionAmount;
  const hasSplit = kg !== undefined || amt !== undefined;
  const stats: [string, string, string][] = [
    ['BAGS WITH DAMAGE / HOLES', input.damagedBags === null ? '-' : String(input.damagedBags), (input.damagedBags ?? 0) > 0 ? '#b91c1c' : INK],
    ['DEDUCTION (WEIGHT)', hasSplit ? (kg ? `${kg.toLocaleString('en-IN')} kg` : 'None') : clip(input.deductionLabel, 18), INK],
    ['DEDUCTION (AMOUNT)', hasSplit ? (amt ? `Rs ${Math.round(amt).toLocaleString('en-IN')}` : 'None') : '-', INK],
  ];
  stats.forEach(([label, value, color], i) => {
    const bx = M + i * (bw + gap);
    parts.push(`<rect x="${bx}" y="${y}" width="${bw}" height="${boxH}" fill="#f9fafb" stroke="${HAIR}" stroke-width="1.5"/>`);
    parts.push(t(bx + 20, y + 36, 15, 800, MUTED, label, ' letter-spacing="1.5"'));
    parts.push(t(bx + 20, y + 86, 40, 800, color, value));
  });
  y += boxH + 28;

  /* -- photos -------------------------------------------------------------- */
  parts.push(t(M, y + 4, 25, 800, INK, 'Photographic Evidence'));
  const photoTop = y + 22;
  const rects = photoRects(prepared.map((p) => p.aspect), photoTop);
  const tiles = await Promise.all(prepared.map((p, i) => tile(p.data, rects[i])));
  if (photos.length === 0) {
    parts.push(`<rect x="${M}" y="${photoTop}" width="${W}" height="${PHOTO_BOTTOM - photoTop}" fill="#f3f4f6"/>`);
    parts.push(t(CARD_W / 2, (photoTop + PHOTO_BOTTOM) / 2, 22, 600, MUTED, 'No photos uploaded', ' text-anchor="middle"'));
  }
  rects.forEach((r) => parts.push(`<rect x="${r.left}" y="${r.top}" width="${r.w}" height="${r.h}" fill="none" stroke="${HAIR}" stroke-width="1.5"/>`));

  /* -- footer ------------------------------------------------------------- */
  parts.push(`<rect x="${M}" y="${CARD_H - 50}" width="${W}" height="1" fill="${HAIR}"/>`);
  parts.push(t(M, CARD_H - 22, 16, 400, MUTED, 'Photos taken at unloading, each stamped with the lorry number and time. Unloading video sent separately.'));

  const svg = `<svg width="${CARD_W}" height="${CARD_H}" viewBox="0 0 ${CARD_W} ${CARD_H}" xmlns="http://www.w3.org/2000/svg">${parts.join('')}</svg>`;

  return sharp({ create: { width: CARD_W, height: CARD_H, channels: 3, background: '#ffffff' } })
    .composite([
      ...tiles,
      ...(logo ? [{ input: logo.input, left: M, top: 36 }] : []),
      { input: Buffer.from(svg), left: 0, top: 0 },
    ])
    .jpeg({ quality: 90, mozjpeg: true })
    .toBuffer();
}

/** "540 kg (Rs 48,600)" / "Rs 2,000" / "540 kg" / "None". */
export function deductionLabel(kg: number | null | undefined, amount: number | null | undefined): string {
  const parts: string[] = [];
  if (kg) parts.push(`${kg.toLocaleString('en-IN')} kg`);
  if (amount) parts.push(`Rs ${Math.round(amount).toLocaleString('en-IN')}`);
  if (parts.length === 2) return `${parts[0]} (${parts[1]})`;
  return parts[0] ?? 'None';
}

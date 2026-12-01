import sharp from './sharpInstance.js';

/**
 * The Quality Report Card: one 1080x1350 JPEG (WhatsApp's portrait image
 * shape) carrying the grade, a 2x2 grid of the best photos, a bar per rating
 * and the bag counts / deduction. It is the image header of the party's
 * WhatsApp message and the owners' review alert, so a template that can hold
 * only ONE image still shows the whole inspection at a glance.
 *
 * Drawn as SVG over a sharp canvas - the same approach as the weighbridge slip,
 * which already renders on Render's free instance with its system fonts.
 * ~150-250 KB out, so it is cheap to store and to send.
 */

export const CARD_W = 1080;
export const CARD_H = 1350;

export interface CardRating {
  label: string;
  value: number | null; // 1-5
}

export interface CardInput {
  companyName: string;
  partyName: string;
  lorryNumber: string;
  poNumber: string | null;
  dateLabel: string; // already IST-formatted
  grade: string | null;
  score: number | null;
  ratings: CardRating[];
  totalBags: number | null;
  damagedBags: number | null;
  wetBags: number | null;
  deductionLabel: string;
  photos: Array<{ buffer: Buffer; label: string }>; // up to 4
  draft?: boolean; // owner-review copy, before approval
}

const GRADE_COLOR: Record<string, string> = { A: '#059669', B: '#65a30d', C: '#d97706', D: '#dc2626' };
const RATING_COLOR = ['#94a3b8', '#dc2626', '#f97316', '#f59e0b', '#84cc16', '#059669'];
const FONT = `Arial, 'Helvetica Neue', Helvetica, sans-serif`;

export function escapeXml(s: string): string {
  return s.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]!));
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

const GRID = { x: 24, y: 300, w: 504, h: 268, gap: 24 };

function tilePos(i: number) {
  const col = i % 2;
  const row = Math.floor(i / 2);
  return { left: GRID.x + col * (GRID.w + GRID.gap), top: GRID.y + row * (GRID.h + GRID.gap) };
}

export async function renderQualityCard(input: CardInput): Promise<Buffer> {
  const gradeColor = (input.grade && GRADE_COLOR[input.grade]) || '#64748b';
  const photos = input.photos.slice(0, 4);

  const tiles = await Promise.all(
    photos.map(async (p, i) => ({
      input: await sharp(p.buffer).rotate().resize(GRID.w, GRID.h, { fit: 'cover' }).jpeg({ quality: 82 }).toBuffer(),
      ...tilePos(i),
    })),
  );

  const tileLabels = photos.map((p, i) => {
    const { left, top } = tilePos(i);
    return `<rect x="${left}" y="${top + GRID.h - 40}" width="${GRID.w}" height="40" fill="rgba(15,23,42,0.6)"/>
      <text x="${left + 14}" y="${top + GRID.h - 13}" font-family="${FONT}" font-size="20" font-weight="700" fill="#fff">${escapeXml(clip(p.label, 40))}</text>`;
  });
  // Empty tiles get a neutral placeholder rather than a hole in the layout.
  const placeholders = Array.from({ length: Math.max(0, 4 - photos.length) }, (_, k) => {
    const { left, top } = tilePos(photos.length + k);
    return `<rect x="${left}" y="${top}" width="${GRID.w}" height="${GRID.h}" rx="6" fill="#e2e8f0"/>`;
  });

  const ratings = input.ratings.slice(0, 8);
  // Ratings sit between the photo grid (ends y=860) and the bag strip (y=1160).
  const rowH = Math.min(40, Math.floor(270 / Math.max(1, ratings.length)));
  const ratingRows = ratings.map((r, i) => {
    const y = 880 + i * rowH;
    const v = r.value ?? 0;
    const barW = 470;
    return `<text x="40" y="${y + 22}" font-family="${FONT}" font-size="22" font-weight="600" fill="#1e293b">${escapeXml(clip(r.label, 26))}</text>
      <rect x="430" y="${y + 4}" width="${barW}" height="22" rx="11" fill="#e2e8f0"/>
      <rect x="430" y="${y + 4}" width="${Math.round((barW * v) / 5)}" height="22" rx="11" fill="${RATING_COLOR[v] ?? '#94a3b8'}"/>
      <text x="1040" y="${y + 23}" text-anchor="end" font-family="${FONT}" font-size="22" font-weight="800" fill="#0f172a">${v ? `${v}/5` : '-'}</text>`;
  });

  const bagsY = 1160;
  const stat = (x: number, label: string, value: string, color = '#0f172a') =>
    `<text x="${x}" y="${bagsY + 32}" font-family="${FONT}" font-size="18" font-weight="700" fill="#64748b" letter-spacing="1">${label}</text>
     <text x="${x}" y="${bagsY + 76}" font-family="${FONT}" font-size="38" font-weight="800" fill="${color}">${escapeXml(value)}</text>`;
  const n = (v: number | null) => (v === null || v === undefined ? '-' : String(v));

  const svg = `<svg width="${CARD_W}" height="${CARD_H}" viewBox="0 0 ${CARD_W} ${CARD_H}" xmlns="http://www.w3.org/2000/svg">
    <rect x="0" y="0" width="${CARD_W}" height="176" fill="#0f172a"/>
    <text x="40" y="70" font-family="${FONT}" font-size="40" font-weight="800" fill="#ffffff">${escapeXml(clip(input.companyName, 30))}</text>
    <text x="40" y="112" font-family="${FONT}" font-size="22" font-weight="700" fill="#fbbf24" letter-spacing="3">BLACK SEED QUALITY REPORT</text>
    ${input.draft ? `<text x="40" y="150" font-family="${FONT}" font-size="18" font-weight="700" fill="#f87171" letter-spacing="2">DRAFT - AWAITING OWNER APPROVAL</text>` : ''}
    <circle cx="960" cy="88" r="66" fill="${gradeColor}"/>
    <text x="960" y="112" text-anchor="middle" font-family="${FONT}" font-size="72" font-weight="900" fill="#ffffff">${escapeXml(input.grade ?? '-')}</text>
    <text x="840" y="${input.score === null ? 96 : 80}" text-anchor="end" font-family="${FONT}" font-size="18" font-weight="700" fill="#cbd5e1" letter-spacing="1">SCORE</text>
    <text x="840" y="${input.score === null ? 96 : 120}" text-anchor="end" font-family="${FONT}" font-size="40" font-weight="800" fill="#ffffff">${input.score === null ? '' : `${input.score}/100`}</text>

    <rect x="0" y="176" width="${CARD_W}" height="108" fill="#f1f5f9"/>
    <text x="40" y="214" font-family="${FONT}" font-size="18" font-weight="700" fill="#64748b" letter-spacing="1">PARTY</text>
    <text x="40" y="250" font-family="${FONT}" font-size="28" font-weight="800" fill="#0f172a">${escapeXml(clip(input.partyName, 30))}</text>
    <text x="560" y="214" font-family="${FONT}" font-size="18" font-weight="700" fill="#64748b" letter-spacing="1">LORRY · PO · DATE</text>
    <text x="560" y="250" font-family="${FONT}" font-size="24" font-weight="800" fill="#0f172a">${escapeXml(clip(`${input.lorryNumber} · ${input.poNumber ?? '-'}`, 34))}</text>
    <text x="560" y="276" font-family="${FONT}" font-size="18" font-weight="600" fill="#475569">${escapeXml(input.dateLabel)}</text>

    ${placeholders.join('')}
    ${tileLabels.join('')}

    ${ratingRows.join('')}

    <rect x="0" y="${bagsY}" width="${CARD_W}" height="120" fill="#f8fafc"/>
    ${stat(40, 'TOTAL BAGS', n(input.totalBags))}
    ${stat(270, 'DAMAGED', n(input.damagedBags), (input.damagedBags ?? 0) > 0 ? '#dc2626' : '#0f172a')}
    ${stat(470, 'WET', n(input.wetBags), (input.wetBags ?? 0) > 0 ? '#d97706' : '#0f172a')}
    ${stat(640, 'DEDUCTION', clip(input.deductionLabel, 20))}

    <rect x="0" y="${CARD_H - 70}" width="${CARD_W}" height="70" fill="#0f172a"/>
    <text x="40" y="${CARD_H - 28}" font-family="${FONT}" font-size="18" font-weight="600" fill="#cbd5e1">Photos and videos recorded at unloading. Timestamped on each photo.</text>
  </svg>`;

  return sharp({ create: { width: CARD_W, height: CARD_H, channels: 3, background: '#ffffff' } })
    .composite([...tiles, { input: Buffer.from(svg), left: 0, top: 0 }])
    .jpeg({ quality: 80, mozjpeg: true })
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

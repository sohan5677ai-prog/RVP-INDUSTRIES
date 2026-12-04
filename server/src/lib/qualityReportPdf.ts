import PDFDocument from 'pdfkit';
import sharp from './sharpInstance.js';
import { drawBrandLogo } from './brandAssets.js';
import { drawSignatureMark } from './signatureAssets.js';
import { useFonts } from './statementPdf.js';

/**
 * The party's QUALITY INSPECTION REPORT (WhatsApp document header), in the same
 * house style as the party ledger / purchase statement: white letterhead with
 * the RVP logo and identifiers, the document title and meta on the right, a
 * brand rule, bordered panels, a dark-banded table and a hairline footer.
 *
 *   Page 1 - who it is for, the lorry, the grade; every parameter with its
 *            reading, which direction is better and the resulting quality;
 *            damaged bags and the deduction; remarks; signature and seal.
 *   Page 2+ - every photo the owner approved, four to a page, whole (never
 *            cropped - each carries the lorry/time stamp taken at unloading).
 *
 * Videos cannot live in a PDF: page 1 says how many were sent and links to the
 * online gallery. Photos are re-encoded to ~1400 px, so 4 photos stay ~250 KB.
 */

export interface ReportPdfCompany {
  name: string;
  address?: string | null;
  pincode?: string | null;
  gstin?: string | null;
  stateName?: string | null;
  stateCode?: string | null;
  contact?: string | null;
}

export interface ReportPdfParty {
  name: string;
  address?: string | null;
  phone?: string | null;
}

export interface ReportPdfRating {
  label: string;
  /** The reading as recorded, 0-100 %. */
  value: number | null;
  /** false = a lower reading is better (holes/damage, dust). */
  higherIsBetter: boolean;
}

export interface ReportPdfInput {
  company: ReportPdfCompany;
  party: ReportPdfParty;
  lorryNumber: string;
  poNumber: string | null;
  unloadedLabel: string;
  approvedLabel: string | null;
  grade: string | null;
  score: number | null;
  ratings: ReportPdfRating[];
  damagedBags: number | null;
  deductionKg: number | null;
  deductionAmount: number | null;
  remarks: string | null;
  photos: Array<{ buffer: Buffer; label: string; takenAt: string | null }>;
  videoCount: number;
  galleryUrl: string | null;
}

// Palette shared with statementPdf.ts / purchaseStatementPdf.ts.
const INK = '#111827';
const SUB = '#374151';
const MUTED = '#6b7280';
const LINE = '#e5e7eb';
const HAIR = '#d1d5db';
const BRAND = '#ad4f0a';
const BRAND_SOFT = '#fdf6ee';
const BAND = '#1f2937';
const ZEBRA = '#fafafa';
const FAINT = '#9ca3af';

const GRADE_COLOR: Record<string, string> = { A: '#047857', B: '#4d7c0f', C: '#b45309', D: '#b91c1c' };
const GRADE_WORD: Record<string, string> = { A: 'Excellent', B: 'Good', C: 'Fair', D: 'Poor' };

function qualityColor(q: number): string {
  if (q >= 85) return '#047857';
  if (q >= 70) return '#4d7c0f';
  if (q >= 50) return '#b45309';
  if (q >= 30) return '#c2410c';
  return '#b91c1c';
}

const PAGE = { size: 'A4' as const, margin: 34 };

export async function renderQualityReportPdf(input: ReportPdfInput): Promise<Buffer> {
  const photos = await Promise.all(input.photos.map(async (p) => ({
    ...p,
    jpeg: await sharp(p.buffer).rotate().resize(1400, 1400, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer(),
  })));

  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: PAGE.size,
      margin: PAGE.margin,
      bufferPages: true, // footers are drawn on every page at the end
      info: { Title: `Quality Inspection Report - ${input.lorryNumber}`, Author: input.company.name },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const F = useFonts(doc);
    type Weight = 'body' | 'semi' | 'bold';
    const faceFor = (w: Weight, s: string) => (s.includes('₹') ? (w === 'body' ? F.rupee : F.rupeeBold) : F[w]);
    const use = (w: Weight, size: number, color: string, s = '') => doc.font(faceFor(w, s)).fontSize(size).fillColor(color);
    const fill = (x: number, y: number, w: number, h: number, c: string) => doc.rect(x, y, w, h).fill(c);
    const box = (x: number, y: number, w: number, h: number, c = HAIR) => doc.lineWidth(0.6).strokeColor(c).rect(x, y, w, h).stroke();
    const hline = (y: number, c = LINE, lw = 0.6, x1 = LEFT, x2 = RIGHT) => doc.lineWidth(lw).strokeColor(c).moveTo(x1, y).lineTo(x2, y).stroke();

    const LEFT = PAGE.margin;
    const RIGHT = doc.page.width - PAGE.margin;
    const W = RIGHT - LEFT;
    const BOTTOM = doc.page.height - PAGE.margin - 22; // room for the footer

    const c = input.company;
    const companyAddr = [c.address?.replace(/\n/g, ', '), c.pincode].filter(Boolean).join(' - ');
    const companyState = [c.stateName, c.stateCode ? `(${c.stateCode})` : null].filter(Boolean).join(' ');

    /* -- letterhead ------------------------------------------------------- */
    const headW = W * 0.56;
    let ly = drawBrandLogo(doc, { x: LEFT, y: PAGE.margin, height: 46, gap: 7 });
    if (ly === PAGE.margin) {
      // No logo asset: fall back to the name in type.
      use('bold', 16, INK).text(c.name, LEFT, PAGE.margin, { width: headW });
      ly = doc.y + 2;
    }
    use('body', 7.2, SUB);
    if (companyAddr) { doc.text(companyAddr, LEFT, ly, { width: headW }); ly = doc.y + 0.5; }
    const idLine = [c.gstin ? `GSTIN: ${c.gstin}` : null, companyState ? `State: ${companyState}` : null].filter(Boolean).join('  ·  ');
    if (idLine) { doc.text(idLine, LEFT, ly, { width: headW }); ly = doc.y + 0.5; }
    if (c.contact) { doc.text(`Phone: ${c.contact}`, LEFT, ly, { width: headW }); ly = doc.y; }

    const docX = LEFT + W * 0.52;
    const docW = RIGHT - docX;
    use('bold', 11, INK).text('QUALITY INSPECTION REPORT', docX, PAGE.margin, { width: docW, align: 'right', characterSpacing: 1.5 });
    let ry = doc.y + 3;
    fill(docX, ry, docW, 1.5, BAND);
    ry += 5.5;
    const meta: [string, string][] = [
      ['Lorry', input.lorryNumber],
      ['PO', input.poNumber ?? '-'],
      ['Unloaded', input.unloadedLabel],
    ];
    if (input.approvedLabel) meta.push(['Approved', input.approvedLabel]);
    for (const [label, value] of meta) {
      const vw = use('semi', 7.2, INK).widthOfString(value);
      doc.text(value, RIGHT - vw, ry, { lineBreak: false });
      use('body', 7.2, MUTED).text(label, docX, ry, { width: docW - vw - 6, align: 'right', lineBreak: false });
      ry += 10;
    }
    let y = Math.max(ly, ry) + 6;
    hline(y, BRAND, 1.9);
    y += 10;

    /* -- panels: for / consignment / result ------------------------------- */
    const panelH = 74;
    const pw = [W * 0.4, W * 0.32, W * 0.28];
    const px = [LEFT, LEFT + pw[0], LEFT + pw[0] + pw[1]];
    const inset = 8;
    const heading = (t: string, x: number, yy: number, w: number) => {
      use('bold', 6.4, BRAND).text(t.toUpperCase(), x, yy, { width: w, characterSpacing: 1 });
      return yy + 11;
    };
    pw.forEach((w, i) => box(px[i], y, w, panelH));

    let c1 = heading('Report for', px[0] + inset, y + 7, pw[0] - inset * 2);
    use('bold', 11, INK).text(input.party.name, px[0] + inset, c1, { width: pw[0] - inset * 2 });
    c1 = doc.y + 2;
    if (input.party.address) { use('body', 7.4, SUB).text(input.party.address, px[0] + inset, c1, { width: pw[0] - inset * 2, height: 22, ellipsis: true }); c1 = doc.y + 1; }
    if (input.party.phone) use('body', 7.4, SUB).text(`Phone: ${input.party.phone}`, px[0] + inset, c1, { width: pw[0] - inset * 2 });

    let c2 = heading('Consignment', px[1] + inset, y + 7, pw[1] - inset * 2);
    const kv = (k: string, v: string, x: number, yy: number, w: number) => {
      use('body', 7.4, MUTED).text(k, x, yy, { width: w, lineBreak: false });
      use('semi', 8.2, INK).text(v, x + 62, yy - 0.6, { width: w - 62, lineBreak: false });
      return yy + 12.5;
    };
    c2 = kv('Lorry', input.lorryNumber, px[1] + inset, c2, pw[1] - inset * 2);
    c2 = kv('PO', input.poNumber ?? '-', px[1] + inset, c2, pw[1] - inset * 2);
    c2 = kv('Commodity', 'Black seed', px[1] + inset, c2, pw[1] - inset * 2);
    kv('Photos', `${photos.length}${input.videoCount ? ` + ${input.videoCount} video${input.videoCount > 1 ? 's' : ''}` : ''}`, px[1] + inset, c2, pw[1] - inset * 2);

    heading('Result', px[2] + inset, y + 7, pw[2] - inset * 2);
    const grade = input.grade ?? '-';
    const gColor = GRADE_COLOR[grade] ?? MUTED;
    const cx = px[2] + inset + 22;
    const cy = y + 44;
    doc.circle(cx, cy, 20).fill(gColor);
    use('bold', 20, '#ffffff').text(grade, cx - 20, cy - 12, { width: 40, align: 'center', lineBreak: false });
    use('bold', 15, INK).text(input.score === null ? '-' : `${input.score}`, cx + 28, cy - 16, { lineBreak: false });
    const sw = use('bold', 15, INK).widthOfString(input.score === null ? '-' : `${input.score}`);
    use('body', 8, MUTED).text(' / 100', cx + 28 + sw, cy - 11, { lineBreak: false });
    use('semi', 8, gColor).text(GRADE_WORD[grade] ?? '', cx + 28, cy + 3, { lineBreak: false });
    y += panelH + 16;

    /* -- quality assessment table ----------------------------------------- */
    use('bold', 9.5, INK).text('Quality Assessment', LEFT, y);
    y = doc.y + 5;
    const col = { param: LEFT, better: LEFT + W * 0.42, reading: LEFT + W * 0.58 };
    const readW = RIGHT - col.reading;
    const rowH = 22;
    fill(LEFT, y, W, 18, BAND);
    const th = (t: string, x: number, w: number, align: 'left' | 'right' | 'center' = 'left') =>
      use('bold', 6.8, '#ffffff').text(t.toUpperCase(), x + 7, y + 6, { width: w - 14, align, characterSpacing: 0.8, lineBreak: false });
    th('Parameter', col.param, col.better - col.param);
    th('Better when', col.better, col.reading - col.better, 'center');
    th('Reading', col.reading, readW);
    y += 18;
    input.ratings.forEach((r, i) => {
      if (i % 2 === 1) fill(LEFT, y, W, rowH, ZEBRA);
      // The number and bar length show the ACTUAL reading measured at unloading
      // (e.g. 10% holes), so a clean load reads as a short bar. Quality (higher =
      // better) only decides the bar COLOUR, so good is always green.
      const q = r.value === null ? null : r.higherIsBetter ? r.value : 100 - r.value;
      const ty = y + 7;
      use('semi', 8.6, INK).text(r.label, col.param + 7, ty, { width: col.better - col.param - 14, lineBreak: false });
      use('body', 7.6, SUB).text(r.higherIsBetter ? 'Higher' : 'Lower', col.better + 7, ty + 0.6, { width: col.reading - col.better - 14, align: 'center', lineBreak: false });
      const barX = col.reading + 7;
      const barW = readW - 14 - 34;
      doc.roundedRect(barX, y + 8, barW, 6, 3).fill(LINE);
      if (r.value !== null && r.value > 0) doc.roundedRect(barX, y + 8, Math.max(6, (barW * r.value) / 100), 6, 3).fill(q === null ? MUTED : qualityColor(q));
      use('bold', 8.2, q === null ? MUTED : qualityColor(q)).text(r.value === null ? '-' : `${r.value}%`, barX + barW + 4, ty, { width: 30, align: 'right', lineBreak: false });
      y += rowH;
    });
    hline(y, HAIR, 0.6);
    y += 5;
    use('body', 6.8, MUTED).text(
      'Reading = what was actually measured at unloading (e.g. 10% holes, 15% dust). The bar is green when the load is good - a short bar is better where lower is better, a longer bar is better where higher is better. Score = weighted average of quality.',
      LEFT, y, { width: W },
    );
    y = doc.y + 12;

    /* -- damaged bags & deduction ----------------------------------------- */
    const n = (v: number | null) => (v === null || v === undefined ? '-' : v.toLocaleString('en-IN'));
    const bw = (W - 16) / 3;
    const stat = (i: number, label: string, value: string, color = INK) => {
      const x = LEFT + i * (bw + 8);
      fill(x, y, bw, 46, '#f9fafb');
      box(x, y, bw, 46, LINE);
      use('bold', 6.4, MUTED).text(label.toUpperCase(), x + 9, y + 9, { width: bw - 18, characterSpacing: 0.8 });
      use('bold', 14, color, value).text(value, x + 9, y + 21, { width: bw - 18, lineBreak: false });
    };
    stat(0, 'Bags with damage / holes', n(input.damagedBags), (input.damagedBags ?? 0) > 0 ? '#b91c1c' : INK);
    stat(1, 'Deduction (weight)', input.deductionKg ? `${n(input.deductionKg)} kg` : 'None');
    stat(2, 'Deduction (amount)', input.deductionAmount ? `₹${Math.round(input.deductionAmount).toLocaleString('en-IN')}` : 'None');
    y += 46 + 14;

    /* -- remarks ----------------------------------------------------------- */
    if (input.remarks && input.remarks.trim()) {
      use('body', 8.4, SUB);
      const h = doc.heightOfString(input.remarks.trim(), { width: W - 24 }) + 26;
      fill(LEFT, y, W, h, BRAND_SOFT);
      fill(LEFT, y, 2.5, h, BRAND);
      use('bold', 6.4, BRAND).text('REMARKS', LEFT + 12, y + 8, { characterSpacing: 1 });
      use('body', 8.4, SUB).text(input.remarks.trim(), LEFT + 12, y + 18, { width: W - 24 });
      y += h + 12;
    }

    /* -- evidence note ----------------------------------------------------- */
    use('bold', 9.5, INK).text('Photographic Evidence', LEFT, y);
    y = doc.y + 3;
    const evidence = `${photos.length} photograph${photos.length === 1 ? '' : 's'} on the following page${photos.length > 4 ? 's' : ''}, each stamped at unloading with the lorry number and time.`
      + (input.videoCount ? ` ${input.videoCount} unloading video${input.videoCount > 1 ? 's were' : ' was'} sent separately on WhatsApp.` : '');
    use('body', 8, SUB).text(evidence, LEFT, y, { width: W, continued: !!input.galleryUrl });
    if (input.galleryUrl) use('semi', 8, BRAND).text('  View all photos and videos online', { link: input.galleryUrl, underline: true });
    y = doc.y + 14;

    /* -- signature --------------------------------------------------------- */
    const sigW = 170;
    if (y + 100 < BOTTOM) {
      use('semi', 7.6, SUB).text(`For ${c.name}`, RIGHT - sigW, y, { width: sigW, align: 'right' });
      const sb = drawSignatureMark(doc, { x: RIGHT - sigW, width: sigW, y: doc.y + 2, signHeight: 38, stampSize: 62, align: 'right' });
      use('body', 7, MUTED).text('Authorised Signatory', RIGHT - sigW, sb + 2, { width: sigW, align: 'right' });
    }

    /* -- photo pages: 2 x 2, whole photo, caption strip -------------------- */
    const gap = 12;
    const cellW = (W - gap) / 2;
    for (let i = 0; i < photos.length; i++) {
      if (i % 4 === 0) {
        doc.addPage();
        use('bold', 9.5, INK).text(`Photographic Evidence  ·  ${input.lorryNumber}`, LEFT, PAGE.margin);
        hline(doc.y + 4, BRAND, 1.2);
      }
      const top0 = PAGE.margin + 24;
      const cellH = (BOTTOM - top0 - gap) / 2;
      const slot = i % 4;
      const x = LEFT + (slot % 2) * (cellW + gap);
      const yy = top0 + Math.floor(slot / 2) * (cellH + gap);
      const capH = 20;
      box(x, yy, cellW, cellH, HAIR);
      fill(x + 0.5, yy + 0.5, cellW - 1, cellH - capH - 1, '#f3f4f6');
      doc.image(photos[i].jpeg, x + 4, yy + 4, { fit: [cellW - 8, cellH - capH - 8], align: 'center', valign: 'center' });
      fill(x + 0.5, yy + cellH - capH, cellW - 1, capH - 0.5, '#ffffff');
      hline(yy + cellH - capH, LINE, 0.6, x, x + cellW);
      use('bold', 7.4, INK).text(`Photo ${i + 1}`, x + 7, yy + cellH - capH + 6.5, { lineBreak: false });
      const sub = [photos[i].label, photos[i].takenAt].filter(Boolean).join('  ·  ');
      use('body', 7.2, MUTED).text(sub, x + 44, yy + cellH - capH + 6.8, { width: cellW - 52, align: 'right', lineBreak: false });
    }

    /* -- footer on every page --------------------------------------------- */
    const range = doc.bufferedPageRange();
    for (let p = range.start; p < range.start + range.count; p++) {
      doc.switchToPage(p);
      const bottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0; // the footer sits below the margin; do not start a new page
      const fy = doc.page.height - PAGE.margin - 10;
      hline(fy - 5, LINE, 0.6);
      use('body', 6.6, FAINT).text('This is a computer-generated quality inspection report.', LEFT, fy, { width: W / 2, lineBreak: false });
      use('semi', 6.6, FAINT).text(`${c.name}  ·  ${input.lorryNumber}  ·  Page ${p + 1} of ${range.count}`, LEFT + W / 2, fy, { width: W / 2, align: 'right', lineBreak: false });
      doc.page.margins.bottom = bottom;
    }
    doc.end();
  });
}

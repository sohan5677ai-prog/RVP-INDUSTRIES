import PDFDocument from 'pdfkit';
import { istCalendar } from './istDate.js';
import { drawBrandLogo } from './brandAssets.js';
import { useFonts, type StatementCompany } from './statementPdf.js';

/**
 * The loading code sheet (vehicle indent) as a server-rendered PDF, so it can
 * ride a WhatsApp document header. Same content as the browser-printed sheet in
 * client/src/lib/vehicleIndent.ts: code, date, size, destination, load point,
 * and a blank for the vehicle number - never the buyer's name, since the
 * transport office's number is shared.
 */

export interface CodeSheetSlot {
  code: string;
  date: Date;
  vehicleClassKg: number;
  loadingPoint: string;
  destination: string | null;
  product: string | null;
  lorryNumber: string | null;
}

const M = 36;
const PAGE_W = 595.28;
const PAGE_H = 841.89;
const LEFT = M;
const RIGHT = PAGE_W - M;
const W = RIGHT - LEFT;
const BOTTOM = PAGE_H - M - 20;
const INK = '#0f172a';
const SUB = '#475569';
const MUTED = '#64748b';
const BRAND = '#1e3a8a';
const HAIR = '#cbd5e1';
const BAND = '#e2e8f0';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function dayKey(d: Date): string {
  const { year, month, day } = istCalendar(d);
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}
function dayLong(key: string): string {
  const [y, m, d] = key.split('-').map(Number);
  return `${DOW[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]}, ${String(d).padStart(2, '0')} ${MONTHS[m - 1]} ${y}`;
}
function dayShort(key: string): string {
  const [, m, d] = key.split('-').map(Number);
  return `${String(d).padStart(2, '0')} ${MONTHS[m - 1]}`;
}
const tons = (kg: number) => {
  const t = kg / 1000;
  return `${Number.isInteger(t) ? t : t.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')} T`;
};

export function codeSheetTotals(slots: CodeSheetSlot[]) {
  return { lorries: slots.length, totalKg: slots.reduce((s, x) => s + x.vehicleClassKg, 0) };
}

export function renderCodeSheetPdf(
  company: StatementCompany,
  transporterName: string,
  rangeLabel: string,
  slots: CodeSheetSlot[],
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: M, left: M, right: M, bottom: M },
      info: { Title: `Loading Code Sheet - ${transporterName}`, Author: company.name || 'RVP Industries' },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (ch) => chunks.push(ch));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const F = useFonts(doc);
    const use = (w: 'body' | 'semi' | 'bold', size: number, color: string) => doc.font(F[w]).fontSize(size).fillColor(color);
    const hline = (y: number, color = HAIR, lw = 0.6) => doc.lineWidth(lw).strokeColor(color).moveTo(LEFT, y).lineTo(RIGHT, y).stroke();

    // Letterhead
    let y = M;
    let ly = drawBrandLogo(doc, { x: LEFT, y, height: 40, gap: 6 });
    const addr = company.address?.replace(/\n/g, ', ') ?? '';
    use('body', 7.4, SUB);
    if (addr) { doc.text([addr, company.pincode].filter(Boolean).join(' - '), LEFT, ly, { width: W * 0.55 }); ly = doc.y + 0.5; }
    if (company.contact) { doc.text(`Phone: ${company.contact}`, LEFT, ly, { width: W * 0.55 }); ly = doc.y; }

    const rx = LEFT + W * 0.55;
    const rw = RIGHT - rx;
    use('bold', 12, INK).text('LOADING CODE SHEET', rx, y, { width: rw, align: 'right', characterSpacing: 1.2 });
    use('semi', 7.2, BRAND).text('VEHICLE INDENT', rx, doc.y + 1, { width: rw, align: 'right', characterSpacing: 1 });
    use('body', 8, SUB).text(`To: ${transporterName}`, rx, doc.y + 6, { width: rw, align: 'right' });
    doc.text(`Period: ${rangeLabel}`, rx, doc.y + 1, { width: rw, align: 'right' });
    const { lorries, totalKg } = codeSheetTotals(slots);
    doc.text(`${lorries} ${lorries === 1 ? 'vehicle' : 'vehicles'} · ${tons(totalKg)}`, rx, doc.y + 1, { width: rw, align: 'right' });
    y = Math.max(ly, doc.y) + 8;
    hline(y, BRAND, 1.8);
    y += 10;

    use('body', 8, SUB).text(
      'Every vehicle carries a loading code. The code never changes, even if the date moves. Quote the code - not the date - in every message.',
      LEFT, y, { width: W, lineGap: 1.5 },
    );
    y = doc.y + 10;

    // Columns: #, Code, Date, Size, Delivery To, Load At, Vehicle No.
    const cols = [
      { h: '#', w: 22 },
      { h: 'Loading Code', w: 82 },
      { h: 'Date', w: 46 },
      { h: 'Size', w: 40 },
      { h: 'Delivery To', w: 150 },
      { h: 'Load At', w: 46 },
      { h: 'Vehicle No. (to be filled)', w: W - (22 + 82 + 46 + 40 + 150 + 46) },
    ];
    const header = () => {
      doc.rect(LEFT, y, W, 18).fill(INK);
      let x = LEFT;
      for (const c of cols) {
        use('semi', 7.2, '#ffffff').text(c.h, x + 4, y + 5.5, { width: c.w - 8, lineBreak: false });
        x += c.w;
      }
      y += 18;
    };
    const ensure = (h: number) => {
      if (y + h > BOTTOM) { doc.addPage(); y = M; header(); }
    };
    header();

    const byDay = new Map<string, CodeSheetSlot[]>();
    for (const s of slots) {
      const k = dayKey(s.date);
      byDay.set(k, [...(byDay.get(k) ?? []), s]);
    }
    let n = 0;
    for (const [key, day] of byDay) {
      ensure(16 + 20);
      doc.rect(LEFT, y, W, 15).fill(BAND);
      use('bold', 7.6, INK).text(dayLong(key), LEFT + 4, y + 4, { lineBreak: false });
      const right = `${day.length} ${day.length === 1 ? 'vehicle' : 'vehicles'} · ${tons(day.reduce((t, x) => t + x.vehicleClassKg, 0))}`;
      use('body', 7.2, SUB).text(right, LEFT, y + 4, { width: W - 4, align: 'right', lineBreak: false });
      y += 15;
      for (const s of day) {
        ensure(20);
        n += 1;
        const cells = [
          String(n),
          s.code,
          dayShort(key),
          tons(s.vehicleClassKg),
          [s.destination || '-', s.product ? `(${s.product.replace(/_/g, ' ').toLowerCase()})` : ''].filter(Boolean).join(' '),
          s.loadingPoint,
          s.lorryNumber ?? '',
        ];
        let x = LEFT;
        cells.forEach((v, i) => {
          use(i === 1 ? 'bold' : 'body', 7.6, i === 0 ? MUTED : INK).text(v, x + 4, y + 6, { width: cols[i].w - 8, lineBreak: false, ellipsis: true });
          x += cols[i].w;
        });
        y += 20;
        hline(y);
      }
    }

    y += 14;
    ensure(80);
    use('bold', 8, INK).text('Instructions', LEFT, y);
    use('body', 7.6, SUB);
    for (const line of [
      'Confirm the vehicle number, driver name and driver mobile against each code before the loading date.',
      'Always quote the loading code in every call and message; dates may move, codes do not.',
      'Freight is payable as mutually agreed, against the signed lorry receipt and the delivery acknowledgement at destination.',
      'Any vehicle not placed must be intimated at least 24 hours in advance so the code can be re-allotted.',
    ]) {
      doc.text(`•  ${line}`, LEFT, doc.y + 3, { width: W });
    }

    use('body', 6.6, MUTED).text(`${company.name || 'RVP Industries'} · computer-generated sheet, no signature required`, LEFT, PAGE_H - M - 16, { width: W, align: 'center', lineBreak: false });
    doc.end();
  });
}

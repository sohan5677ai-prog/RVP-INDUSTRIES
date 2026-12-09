import PDFDocument from 'pdfkit';
import { inr, rupeesInWords } from './invoice.js';
import { IST_TZ } from './istDate.js';

/**
 * Cut Bill invoice: the plain (non-GST, not e-invoice) purchase invoice RVP
 * prints for a farmer purchase. Laid out like the Tally bill RVP issued before
 * the ERP had this page: RVP on top, RVP again as Consignee, the farmer as
 * "Supplier (Bill from)", one goods line, and the farmer's signatory block.
 */
export interface CutBillPdfData {
  company: {
    name: string;
    address?: string | null;
    gstin?: string | null;
    stateName?: string | null;
    stateCode?: string | null;
    contact?: string | null;
  };
  farmer: { name: string; address?: string | null; place?: string | null; stateName?: string | null; pincode?: string | null };
  invoiceNumber: string;
  invoiceDate: Date;
  vehicleNumber?: string | null;
  destination?: string | null;
  line: { description: string; hsn: string; quantityKg: number; ratePerKg: number };
  amount: number;
  cancelled?: boolean;
}

const PAGE = { margin: 40, width: 595.28 };
const LEFT = PAGE.margin;
const RIGHT = PAGE.width - PAGE.margin;
const W = RIGHT - LEFT;
const PAD = 4;
const FS = 8.5;

function fmtDate(d: Date): string {
  return d.toLocaleDateString('en-GB', { timeZone: IST_TZ, day: '2-digit', month: 'short', year: '2-digit' }).replace(/ /g, '-');
}

const qty = (kg: number) => `${inr(kg).replace(/\.00$/, '')} KGS`;

export function renderCutBillPdf(data: CutBillPdfData): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: PAGE.margin });
    const chunks: Buffer[] = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.lineWidth(0.6).strokeColor('#000').fillColor('#000');

    const hline = (y: number, x1 = LEFT, x2 = RIGHT) => doc.moveTo(x1, y).lineTo(x2, y).stroke();
    const vline = (x: number, y1: number, y2: number) => doc.moveTo(x, y1).lineTo(x, y2).stroke();
    const txt = (t: string, x: number, y: number, w: number, o: { bold?: boolean; size?: number; align?: 'left' | 'right' | 'center' } = {}) => {
      doc.font(o.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(o.size ?? FS).text(t, x, y, { width: w, align: o.align ?? 'left', lineGap: 0.5 });
      return doc.y;
    };

    // Title
    let y = PAGE.margin;
    txt(data.cancelled ? 'INVOICE (CANCELLED)' : 'INVOICE', LEFT, y, W, { bold: true, size: 13, align: 'center' });
    y += 22;

    // ── Header: left = RVP / Consignee / Supplier, right = meta grid ─────────
    const top = y;
    const split = LEFT + W * 0.5;
    const lw = split - LEFT - PAD * 2;
    const c = data.company;
    const addrLines = (c.address || '').split(/\n/).filter(Boolean).join('\n');

    let ly = top + PAD;
    ly = txt(c.name.toUpperCase(), LEFT + PAD, ly, lw, { bold: true, size: 9.5 });
    if (addrLines) ly = txt(addrLines, LEFT + PAD, ly, lw);
    if (c.gstin) ly = txt(`GSTIN/UIN: ${c.gstin}`, LEFT + PAD, ly, lw);
    if (c.stateName) ly = txt(`State Name : ${c.stateName}${c.stateCode ? `, Code : ${c.stateCode}` : ''}`, LEFT + PAD, ly, lw);
    if (c.contact) ly = txt(`Contact : ${c.contact}`, LEFT + PAD, ly, lw);
    const b1 = ly + PAD;

    ly = b1 + PAD;
    ly = txt('Consignee (Ship to)', LEFT + PAD, ly, lw);
    ly = txt(c.name.toUpperCase(), LEFT + PAD, ly, lw, { bold: true, size: 9.5 });
    if (addrLines) ly = txt(addrLines, LEFT + PAD, ly, lw, { size: 9 });
    if (c.gstin) ly = txt(`GSTIN/UIN         : ${c.gstin}`, LEFT + PAD, ly, lw, { size: 9 });
    const b2 = ly + PAD;

    ly = b2 + PAD;
    const f = data.farmer;
    const farmerName = /farmer/i.test(f.name) ? f.name : `${f.name} (Farmer)`;
    ly = txt('Supplier (Bill from)', LEFT + PAD, ly, lw);
    ly = txt(farmerName, LEFT + PAD, ly, lw, { bold: true, size: 9.5 });
    const place = [f.address, f.place].filter(Boolean).join(', ');
    if (place) ly = txt(place, LEFT + PAD, ly, lw, { size: 9 });
    ly = txt(`${[f.stateName, f.pincode].filter(Boolean).join(' - ')} - India`, LEFT + PAD, ly, lw, { size: 9 });
    const leftBottom = Math.max(ly + PAD * 6, b2 + 90);

    // Right grid: 6 rows + a tall "Terms of Delivery" box down to leftBottom.
    const rw = RIGHT - split;
    const half = rw * 0.5;
    const rowH = 30;
    const meta = (label: string, value: string, x: number, ry: number, w: number) => {
      txt(label, x + PAD, ry + 3, w - PAD * 2);
      if (value) txt(value, x + PAD, ry + 13, w - PAD * 2, { bold: true, size: 9.5 });
    };
    const rows: [string, string, string, string][] = [
      ['Invoice No.', data.invoiceNumber, 'Dated', fmtDate(data.invoiceDate)],
      ['', '', 'Mode/Terms of Payment', ''],
      ['Supplier Invoice No. & Date.', '', 'Other References', ''],
      ["Buyer's Order No.", '', 'Dated', ''],
      ['Receipt Doc No.', '', '', ''],
      ['Dispatched through', data.vehicleNumber ? `Road - ${data.vehicleNumber}` : 'Road', 'Destination', data.destination || ''],
    ];
    rows.forEach(([l1, v1, l2, v2], i) => {
      const ry = top + rowH * i;
      meta(l1, v1, split, ry, half);
      meta(l2, v2, split + half, ry, half);
    });
    const termsTop = top + rowH * rows.length;
    txt('Terms of Delivery', split + PAD, termsTop + 3, rw - PAD * 2);
    const headerBottom = Math.max(leftBottom, termsTop + 60);

    doc.rect(LEFT, top, W, headerBottom - top).stroke();
    vline(split, top, headerBottom);
    hline(b1, LEFT, split);
    hline(b2, LEFT, split);
    for (let i = 1; i <= rows.length; i++) hline(top + rowH * i, split, RIGHT);
    vline(split + half, top, termsTop);
    y = headerBottom;

    // ── Goods ───────────────────────────────────────────────────────────────
    const cols = [0.05, 0.43, 0.09, 0.12, 0.09, 0.06, 0.16].map((p) => p * W);
    const cx: number[] = [];
    let acc = LEFT;
    for (const w of cols) { cx.push(acc); acc += w; }
    cols[cols.length - 1] = RIGHT - cx[cx.length - 1];
    const cell = (t: string, i: number, ry: number, o: { bold?: boolean; align?: 'left' | 'right' | 'center'; size?: number } = {}) =>
      txt(t, cx[i] + PAD, ry + 4, cols[i] - PAD * 2, o);

    const thTop = y;
    ['Sl\nNo.', 'Description of Goods', 'HSN/SAC', 'Quantity', 'Rate', 'per', 'Amount'].forEach((h, i) =>
      cell(h, i, thTop, { align: i === 0 ? 'left' : 'center', size: 8 }),
    );
    const itemTop = thTop + 24;
    cell('1', 0, itemTop, { align: 'center' });
    cell(data.line.description, 1, itemTop, { bold: true, size: 9.5 });
    cell(data.line.hsn, 2, itemTop);
    cell(qty(data.line.quantityKg), 3, itemTop, { bold: true, align: 'right' });
    cell(data.line.ratePerKg.toFixed(2), 4, itemTop, { align: 'right' });
    cell('KGS', 5, itemTop, { align: 'center' });
    cell(inr(data.amount), 6, itemTop, { bold: true, align: 'right', size: 9.5 });

    const totTop = itemTop + 260;
    cell('Total', 1, totTop, { align: 'right' });
    cell(qty(data.line.quantityKg), 3, totTop, { bold: true, align: 'right' });
    cell(`Rs. ${inr(data.amount)}`, 6, totTop, { bold: true, align: 'right', size: 9.5 });
    const goodsBottom = totTop + 20;

    doc.rect(LEFT, thTop, W, goodsBottom - thTop).stroke();
    hline(itemTop);
    hline(totTop);
    for (let i = 1; i < cx.length; i++) vline(cx[i], thTop, goodsBottom);
    y = goodsBottom;

    // ── Words + signatory ───────────────────────────────────────────────────
    const wTop = y;
    txt('Amount Chargeable (in words)', LEFT + PAD, wTop + 3, W * 0.6);
    txt('E. & O.E', LEFT, wTop + 3, W - PAD, { align: 'right' });
    txt(rupeesInWords(data.amount), LEFT + PAD, wTop + 14, W - PAD * 2, { bold: true, size: 9.5 });
    txt("Company's GSTIN/UIN    :", LEFT + PAD, wTop + 60, W * 0.5);

    const sigTop = wTop + 76;
    const sigX = LEFT + W * 0.45;
    const sigBottom = sigTop + 56;
    txt(`for ${farmerName}`, sigX + PAD, sigTop + 4, RIGHT - sigX - PAD * 2, { bold: true, align: 'right' });
    txt('Authorised Signatory', sigX + PAD, sigBottom - 14, RIGHT - sigX - PAD * 2, { align: 'right' });
    doc.rect(sigX, sigTop, RIGHT - sigX, sigBottom - sigTop).stroke();
    doc.rect(LEFT, wTop, W, sigBottom - wTop).stroke();

    doc.end();
  });
}

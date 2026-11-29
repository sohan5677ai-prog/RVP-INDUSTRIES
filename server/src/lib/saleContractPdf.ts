import PDFDocument from 'pdfkit';
import { inr, rupeesInWords } from './invoice.js';
import { IST_TZ } from './istDate.js';
import { drawSignatureMark } from './signatureAssets.js';
import { drawBrandLogo } from './brandAssets.js';
import { useFonts, type StatementCompany } from './statementPdf.js';

/**
 * The formal Sale Contract for a fixed-price, monthly-quantity byproduct deal
 * (mostly husk), in the same house style as the unfixed Purchase Contract:
 * letterhead → parties → commercial schedule → monthly lifting schedule →
 * numbered terms → signatures, with a footer on every page.
 */

export interface SaleContractClause {
  title: string;
  body: string;
}

export const DEFAULT_SALE_CONTRACT_TERMS: SaleContractClause[] = [
  {
    title: 'Quantity and period',
    body:
      'The Seller agrees to sell and the Buyer agrees to lift {qty} of {product} in all, at {monthly} per calendar month, '
      + 'from {start} to {end} ({months} months).',
  },
  {
    title: 'Price',
    body:
      'The price is fixed at {rate} per kg, {gst}, for the entire contract quantity and the entire contract period. It '
      + 'shall not be revised for any change in the market rate.',
  },
  {
    title: 'Monthly lifting and carry-forward',
    body:
      'Any quantity not lifted in a month is carried forward and added to the following month. Any quantity lifted above '
      + 'a month’s figure is adjusted against the following months. The total contract quantity does not change.',
  },
  {
    title: 'Weighment',
    body:
      'The quantity for invoicing and settlement is the net weight on the Seller’s weighbridge (RVP Kata) at the time of '
      + 'loading. Each lorry is invoiced separately.',
  },
  { title: 'Delivery, freight and risk', body: '{freightTerms}' },
  {
    title: 'Payment',
    body: 'Each invoice is payable {payTerms}. The Seller may hold further loading while an invoice is overdue.',
  },
  {
    title: 'Quality',
    body:
      'The goods are sold as produced at the Seller’s factory. Any quality complaint must be raised before the lorry '
      + 'leaves the factory; no claim is entertained after loading.',
  },
  {
    title: 'Closure',
    body:
      'The contract ends when the total quantity has been lifted. Either party may end it earlier only by written '
      + 'agreement, settling all lorries already lifted at the contract price.',
  },
  {
    title: 'Force majeure',
    body:
      'Neither party is liable for delay caused by events beyond its reasonable control, including natural calamity, '
      + 'strike, plant breakdown, transport disruption or government order, provided the other party is told promptly.',
  },
  {
    title: 'Disputes and jurisdiction',
    body:
      'Any dispute shall first be settled amicably. Failing that, it is subject to the exclusive jurisdiction of the '
      + 'courts at Chittoor, Andhra Pradesh. This contract is governed by the laws of India.',
  },
];

export interface SaleTermsVars {
  buyer: string;
  company: string;
  product: string;
  qty: string;
  monthly: string;
  rate: string;
  start: string;
  end: string;
  months: string;
  priceType: 'BASE' | 'DELIVERY';
  gst: string;
  dueDays: string | null;
}

const FREIGHT = {
  BASE:
    'The price is ex-factory. The Buyer arranges and bears the lorry and freight; risk passes to the Buyer on loading.',
  DELIVERY:
    'The price is delivered at the Buyer’s place and includes freight. Risk passes to the Buyer on unloading.',
} as const;

export function fillSaleTerms(terms: SaleContractClause[], v: SaleTermsVars): SaleContractClause[] {
  const map: Record<string, string> = {
    buyer: v.buyer,
    company: v.company,
    product: v.product,
    qty: v.qty,
    monthly: v.monthly,
    rate: v.rate,
    start: v.start,
    end: v.end,
    months: v.months,
    gst: v.gst,
    freightTerms: FREIGHT[v.priceType],
    payTerms: v.dueDays && Number(v.dueDays) > 0 ? `within ${v.dueDays} days of the invoice` : 'on receipt of the invoice',
  };
  const fill = (t: string) => t.replace(/\{(\w+)\}/g, (m, k: string) => (k in map ? map[k] : m));
  return terms.map((t) => ({ title: fill(t.title), body: fill(t.body) }));
}

export interface SaleContractPdfParty {
  name: string;
  address?: string | null;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
  gstin?: string | null;
  phone?: string | null;
  phone2?: string | null;
}

export interface SaleContractPdfData {
  contractNo: string;
  dealDate: Date;
  productLabel: string;
  totalQtyKg: number;
  monthlyQtyKg: number;
  ratePerKg: number;
  priceType: 'BASE' | 'DELIVERY';
  gstExempt: boolean;
  dueDays: number | null;
  startMonth: string;
  endMonth: string;
  months: number;
  schedule: { month: string; quotaKg: number; liftedKg: number; past: boolean }[];
  liftedKg: number;
  status: 'ACTIVE' | 'COMPLETED' | 'CANCELLED';
  notes?: string | null;
  terms: SaleContractClause[];
}

const M = 42;
const PAGE = { width: 595.28, height: 841.89 };
const LEFT = M;
const RIGHT = PAGE.width - M;
const W = RIGHT - LEFT;
const FOOTER_H = 30;
const BOTTOM = PAGE.height - M - FOOTER_H;

const INK = '#111827';
const SUB = '#374151';
const MUTED = '#6b7280';
const LINE = '#e5e7eb';
const HAIR = '#d1d5db';
const BRAND = '#ad4f0a';
const BRAND_SOFT = '#fdf6ee';
const BAND = '#1f2937';
const FAINT = '#9ca3af';

type Weight = 'body' | 'semi' | 'bold';

const longDate = (d: Date) => d.toLocaleDateString('en-IN', { timeZone: IST_TZ, day: '2-digit', month: 'long', year: 'numeric' });
const mt = (kg: number) => (kg / 1000).toLocaleString('en-IN', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
const r2 = (n: number) => Math.round(n * 100) / 100;

export function renderSaleContractPdf(company: StatementCompany, buyer: SaleContractPdfParty, c: SaleContractPdfData): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: M, left: M, right: M, bottom: M + FOOTER_H },
      bufferPages: true,
      info: { Title: `Sale Contract ${c.contractNo}`, Author: company.name || 'RVP Industries' },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (ch) => chunks.push(ch));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const F = useFonts(doc);
    const face = (w: Weight, s: string) => (s.includes('₹') ? (w === 'body' ? F.rupee : F.rupeeBold) : F[w]);
    const use = (w: Weight, size: number, color: string, s = '') => doc.font(face(w, s)).fontSize(size).fillColor(color);
    const fill = (x: number, y: number, w: number, h: number, color: string) => doc.rect(x, y, w, h).fill(color);
    const box = (x: number, y: number, w: number, h: number) => doc.lineWidth(0.6).strokeColor(HAIR).rect(x, y, w, h).stroke();
    const hline = (y: number, color = LINE, lw = 0.6, x1 = LEFT, x2 = RIGHT) =>
      doc.lineWidth(lw).strokeColor(color).moveTo(x1, y).lineTo(x2, y).stroke();

    const companyName = company.name || 'RVP Industries';
    const rawAddr = company.address?.replace(/\n/g, ', ') ?? '';
    const companyAddr = company.pincode && !rawAddr.includes(company.pincode) ? [rawAddr, company.pincode].filter(Boolean).join(' - ') : rawAddr;
    const buyerAddr = [buyer.address, buyer.city, buyer.state, buyer.pincode].filter(Boolean).join(', ');
    const value = r2(c.totalQtyKg * c.ratePerKg);

    let y = M;
    const ensure = (h: number) => {
      if (y + h > BOTTOM) {
        doc.addPage();
        y = M;
      }
    };

    // Letterhead
    const headW = W * 0.58;
    let ly = drawBrandLogo(doc, { x: LEFT, y, height: 46, gap: 7 });
    use('body', 7.4, SUB);
    if (companyAddr) { doc.text(companyAddr, LEFT, ly, { width: headW }); ly = doc.y + 0.5; }
    if (company.gstin) { doc.text(`GSTIN: ${company.gstin}`, LEFT, ly, { width: headW }); ly = doc.y + 0.5; }
    if (company.contact) { doc.text(`Phone: ${company.contact}`, LEFT, ly, { width: headW }); ly = doc.y; }

    const docX = LEFT + W * 0.55;
    const docW = RIGHT - docX;
    use('bold', 12, INK).text('SALE CONTRACT', docX, y, { width: docW, align: 'right', characterSpacing: 1.5 });
    use('semi', 7.2, BRAND).text(`FIXED PRICE · ${c.productLabel.toUpperCase()}`, docX, doc.y + 1, { width: docW, align: 'right', characterSpacing: 1 });
    let ry = doc.y + 4;
    fill(docX, ry, docW, 1.5, BAND);
    ry += 6;
    const statusText = c.status === 'ACTIVE' ? 'In force' : c.status === 'COMPLETED' ? 'Completed' : 'Cancelled';
    for (const [label, val] of [
      ['Contract No.', c.contractNo],
      ['Contract date', longDate(c.dealDate)],
      ['Period', `${c.startMonth} - ${c.endMonth}`],
      ['Status', statusText],
    ] as [string, string][]) {
      const vw = use('semi', 7.4, INK, val).widthOfString(val);
      doc.text(val, RIGHT - vw, ry, { lineBreak: false });
      use('body', 7.4, MUTED).text(label, docX, ry, { width: docW - vw - 6, align: 'right', lineBreak: false });
      ry += 10;
    }
    y = Math.max(ly, ry) + 6;
    hline(y, BRAND, 1.9);
    y += 12;

    use('body', 8, SUB).text(
      `This Sale Contract is entered into on ${longDate(c.dealDate)} between the parties named below for the sale of `
        + `${c.productLabel.toLowerCase()} at a fixed price, lifted in monthly quantities, on the terms set out below.`,
      LEFT, y, { width: W, lineGap: 1.5, align: 'justify' },
    );
    y = doc.y + 10;

    // Parties
    const gap = 12;
    const pw = (W - gap) / 2;
    const panel = (x: number, heading: string, name: string, rows: [string, string | null | undefined][]) => {
      let py = y + 8;
      use('bold', 6, BRAND).text(heading.toUpperCase(), x + 9, py, { width: pw - 18, characterSpacing: 1.3 });
      py = doc.y + 3;
      use('bold', 10.5, INK).text(name, x + 9, py, { width: pw - 18 });
      py = doc.y + 3;
      for (const [label, v] of rows) {
        if (!v) continue;
        use('body', 7, MUTED).text(label, x + 9, py, { width: 52, lineBreak: false });
        use('semi', 7, INK, v).text(v, x + 63, py, { width: pw - 72 });
        py = doc.y + 2;
      }
      return py + 6;
    };
    const a = panel(LEFT, 'The Seller', companyName, [['Address', companyAddr], ['GSTIN', company.gstin], ['Phone', company.contact]]);
    const b = panel(LEFT + pw + gap, 'The Buyer', buyer.name, [
      ['Address', buyerAddr],
      ['GSTIN', buyer.gstin || 'Unregistered'],
      ['Phone', [buyer.phone, buyer.phone2].filter(Boolean).join(' / ')],
    ]);
    const pb = Math.max(a, b);
    fill(LEFT, y, 2, pb - y, BRAND);
    box(LEFT, y, pw, pb - y);
    box(LEFT + pw + gap, y, pw, pb - y);
    y = pb + 14;

    const section = (title: string) => {
      ensure(40);
      use('bold', 8, INK).text(title.toUpperCase(), LEFT, y, { characterSpacing: 1.4 });
      y = doc.y + 3;
      hline(y, BRAND, 0.9, LEFT, LEFT + 44);
      y += 7;
    };

    section('Schedule - Commercial Terms');
    const rows: [string, string][] = [
      ['Commodity', c.productLabel],
      ['Total contract quantity', `${mt(c.totalQtyKg)} MT`],
      ['Quantity per month', `${mt(c.monthlyQtyKg)} MT`],
      ['Supply period', `${c.startMonth} to ${c.endMonth} (${c.months} month${c.months === 1 ? '' : 's'})`],
      ['Fixed price per kg', `₹ ${inr(c.ratePerKg)}`],
      ['Price basis', c.priceType === 'BASE' ? 'Ex-factory (Base) - lifted on the Buyer’s lorry' : 'Delivered at the Buyer’s place - freight included'],
      ['GST', c.gstExempt ? 'Not applicable on this contract' : 'Extra, as applicable on each tax invoice'],
      ['Payment', c.dueDays && c.dueDays > 0 ? `Within ${c.dueDays} days of each invoice` : 'On receipt of each invoice'],
    ];
    const labelW = W * 0.34;
    rows.forEach(([label, v], i) => {
      const h = Math.max(16, use('semi', 7.8, INK, v).heightOfString(v, { width: W - labelW - 16 }) + 8);
      ensure(h);
      if (i % 2 === 0) fill(LEFT, y, W, h, BRAND_SOFT);
      use('body', 7.6, MUTED).text(label, LEFT + 8, y + 4.5, { width: labelW - 8 });
      use('semi', 7.8, INK, v).text(v, LEFT + labelW, y + 4, { width: W - labelW - 8 });
      y += h;
    });
    hline(y, HAIR);
    y += 8;
    ensure(52);
    fill(LEFT, y, W, 22, BAND);
    use('bold', 7.4, '#ffffff').text(`CONTRACT VALUE${c.gstExempt ? '' : ' (BEFORE GST)'}`, LEFT + 10, y + 7.5, { characterSpacing: 1.2, lineBreak: false });
    const dv = `₹ ${inr(value)}`;
    use('bold', 12.5, '#ffffff', dv);
    doc.text(dv, RIGHT - 10 - doc.widthOfString(dv), y + 4.5, { lineBreak: false });
    y += 22;
    const wl = rupeesInWords(value).replace(/^INR /, 'Rupees ');
    const wh = use('semi', 7.4, INK).heightOfString(wl, { width: W - 20 }) + 10;
    box(LEFT, y, W, wh);
    use('semi', 7.4, INK).text(wl, LEFT + 10, y + 5, { width: W - 20 });
    y += wh + 14;

    // Monthly schedule
    section('Monthly Lifting Schedule');
    const cols = [W * 0.08, W * 0.32, W * 0.3, W * 0.3];
    const head = ['#', 'Month', 'Quantity (MT)', 'Lifted (MT)'];
    const drawRow = (cells: string[], bold: boolean, shade: boolean) => {
      ensure(15);
      if (shade) fill(LEFT, y, W, 15, BRAND_SOFT);
      let x = LEFT;
      cells.forEach((t, i) => {
        use(bold ? 'bold' : 'body', 7.4, bold ? INK : SUB).text(t, x + 6, y + 4, { width: cols[i] - 12, align: i >= 2 ? 'right' : 'left', lineBreak: false });
        x += cols[i];
      });
      y += 15;
    };
    drawRow(head, true, true);
    c.schedule.forEach((r, i) => drawRow([String(i + 1), r.month, mt(r.quotaKg), r.past && r.liftedKg > 0 ? mt(r.liftedKg) : '-'], false, i % 2 === 1));
    hline(y, HAIR);
    drawRow(['', 'Total', mt(c.totalQtyKg), c.liftedKg > 0 ? mt(c.liftedKg) : '-'], true, false);
    y += 4;
    use('body', 7, MUTED).text('A shortfall in any month carries forward to the next; an excess is adjusted against the following months.', LEFT, y, { width: W });
    y = doc.y + 12;

    // Terms
    section('Terms and Conditions');
    const all = [...c.terms, ...(c.notes ? [{ title: 'Special conditions', body: c.notes }] : [])];
    all.forEach((t, i) => {
      const tw = W - 20;
      const bh = use('body', 7.6, SUB, t.body).heightOfString(t.body, { width: tw, lineGap: 1.4 });
      ensure(bh + 16);
      use('bold', 7.8, BRAND).text(`${i + 1}.`, LEFT, y, { width: 18, lineBreak: false });
      use('bold', 7.8, INK).text(t.title, LEFT + 20, y, { width: tw });
      y = doc.y + 1.5;
      use('body', 7.6, SUB, t.body).text(t.body, LEFT + 20, y, { width: tw, lineGap: 1.4, align: 'justify' });
      y = doc.y + 7;
    });
    y += 6;

    // Signatures
    ensure(150);
    use('body', 7.4, SUB).text('IN WITNESS WHEREOF the parties have agreed to the above terms on the date first written above.', LEFT, y, { width: W });
    y = doc.y + 10;
    const sTop = y;
    const sw = (W - gap) / 2;
    use('bold', 6, BRAND).text('FOR THE SELLER', LEFT + 9, sTop + 8, { characterSpacing: 1.3 });
    use('semi', 8, INK).text(companyName, LEFT + 9, doc.y + 2, { width: sw - 18 });
    const signBottom = drawSignatureMark(doc, {
      x: LEFT + 9, width: sw - 18, y: doc.y + 2, align: 'left',
      signHeight: company.signatureHeight || 40, stampSize: company.stampSize || 62,
    });
    hline(signBottom + 4, HAIR, 0.6, LEFT + 9, LEFT + sw - 9);
    use('body', 6.8, MUTED).text('Authorised Signatory', LEFT + 9, signBottom + 7);
    const sellerEnd = doc.y + 8;
    const sx = LEFT + sw + gap;
    use('bold', 6, BRAND).text('ACCEPTED BY THE BUYER', sx + 9, sTop + 8, { characterSpacing: 1.3 });
    use('semi', 8, INK).text(buyer.name, sx + 9, doc.y + 2, { width: sw - 18 });
    const by = Math.max(signBottom, doc.y + 48);
    hline(by + 4, HAIR, 0.6, sx + 9, sx + sw - 9);
    use('body', 6.8, MUTED).text('Signature, name and seal', sx + 9, by + 7);
    use('body', 6.8, MUTED).text('Date: ____________________', sx + 9, doc.y + 6);
    const buyerEnd = doc.y + 8;
    const sb = Math.max(sellerEnd, buyerEnd);
    box(LEFT, sTop, sw, sb - sTop);
    box(sx, sTop, sw, sb - sTop);

    // Footer
    const range = doc.bufferedPageRange();
    const stamp = new Date().toLocaleString('en-IN', { timeZone: IST_TZ, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      const bm = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      const fy = PAGE.height - M - 8;
      hline(fy - 6, LINE);
      use('body', 6.4, FAINT).text(`${companyName}  ·  Sale Contract ${c.contractNo}  ·  ${buyer.name}`, LEFT, fy, { width: W * 0.65, lineBreak: false });
      doc.text(`Page ${i - range.start + 1} of ${range.count}  ·  ${stamp}`, LEFT + W * 0.65, fy, { width: W * 0.35, align: 'right', lineBreak: false });
      doc.page.margins.bottom = bm;
    }
    doc.end();
  });
}

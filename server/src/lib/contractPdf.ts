import PDFDocument from 'pdfkit';
import { inr, rupeesInWords } from './invoice.js';
import { IST_TZ } from './istDate.js';
import { drawSignatureMark } from './signatureAssets.js';
import { drawBrandLogo } from './brandAssets.js';
import { useFonts, type StatementCompany } from './statementPdf.js';

/**
 * The formal Purchase Contract for an unfixed-price black-seed deal, on the same
 * letterhead, typefaces and signature block as the party Statement of Account,
 * so a supplier receiving both sees one house style.
 *
 * Structure: letterhead → title band → buyer/seller panels → commercial
 * schedule (with the deal value and advance in words) → numbered terms and
 * conditions → fixation record (filled once fixed, blank lines before) →
 * signatures for both sides → footer with page numbers on every page.
 */

export interface ContractPdfParty {
  name: string;
  address?: string | null;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
  gstin?: string | null;
  phone?: string | null;
  phone2?: string | null;
  bankName?: string | null;
  bankAccountNumber?: string | null;
  bankIfsc?: string | null;
}

export interface ContractPdfData {
  contractNo: string;
  dealDate: Date;
  agreedQtyKg: number;
  baseRate: number;
  priceType: 'BASE' | 'DELIVERY';
  advancePct: number;
  fixDeadline: Date;
  notes?: string | null;
  status: 'OPEN' | 'DELIVERY_COMPLETE' | 'FIXED';
  /** Present once lorries have arrived. */
  arrivedKg: number;
  lorryCount: number;
  paid: number;
  fixing?: {
    fixDate: Date | null;
    quotedRate: number | null;
    finalRate: number;
    fixedAtDeadline: boolean;
    netKg: number;
    billedValue: number;
    upliftAmount: number;
    upliftGst: number;
    totalValue: number;
    balance: number;
    suppInvoiceNo?: string | null;
  } | null;
}

/* ------------------------------------------------------------------ page */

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

const longDate = (d: Date | null | undefined): string =>
  d
    ? d.toLocaleDateString('en-IN', { timeZone: IST_TZ, day: '2-digit', month: 'long', year: 'numeric' })
    : '-';
const words = (n: number): string => rupeesInWords(Math.abs(n)).replace(/^INR /, 'Rupees ');
const mt = (kg: number): string =>
  (kg / 1000).toLocaleString('en-IN', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
const rate4 = (n: number): string =>
  n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
const r2 = (n: number) => Math.round(n * 100) / 100;

export function renderContractPdf(
  company: StatementCompany & { jurisdiction?: string | null },
  party: ContractPdfParty,
  c: ContractPdfData,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: M, left: M, right: M, bottom: M + FOOTER_H },
      bufferPages: true,
      info: { Title: `Purchase Contract ${c.contractNo}`, Author: company.name || 'RVP Industries' },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (ch) => chunks.push(ch));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const F = useFonts(doc);
    const face = (w: Weight, s: string) => (s.includes('₹') ? (w === 'body' ? F.rupee : F.rupeeBold) : F[w]);
    const use = (w: Weight, size: number, color: string, s = '') => doc.font(face(w, s)).fontSize(size).fillColor(color);
    const fill = (x: number, y: number, w: number, h: number, color: string) => doc.rect(x, y, w, h).fill(color);
    const box = (x: number, y: number, w: number, h: number, color = HAIR, lw = 0.6) =>
      doc.lineWidth(lw).strokeColor(color).rect(x, y, w, h).stroke();
    const hline = (y: number, color = LINE, lw = 0.6, x1 = LEFT, x2 = RIGHT) =>
      doc.lineWidth(lw).strokeColor(color).moveTo(x1, y).lineTo(x2, y).stroke();

    const companyName = company.name || 'RVP Industries';
    const rawAddr = company.address?.replace(/\n/g, ', ') ?? '';
    // Many profiles already end the address with the pincode - don't print it twice.
    const companyAddr = company.pincode && !rawAddr.includes(company.pincode)
      ? [rawAddr, company.pincode].filter(Boolean).join(' - ')
      : rawAddr;
    const companyState = [company.stateName, company.stateCode ? `(${company.stateCode})` : null].filter(Boolean).join(' ');
    const partyAddr = [party.address, party.city, party.state, party.pincode].filter(Boolean).join(', ');
    const partyPhones = [party.phone, party.phone2].filter(Boolean).join(' / ');
    const jurisdiction = company.jurisdiction || company.stateName || 'the Buyer’s place of business';

    const dealValue = r2(c.agreedQtyKg * c.baseRate);
    // The agreed rate is named after its basis: "base rate" or "delivery rate".
    const RL = c.priceType === 'BASE' ? 'Base rate' : 'Delivery rate';
    const rl = RL.toLowerCase();
    const advanceValue = r2((dealValue * c.advancePct) / 100);
    const heldPct = r2(100 - c.advancePct);
    const basisLabel =
      c.priceType === 'BASE'
        ? 'Ex-Seller’s premises (Base) - freight to the Buyer’s factory borne by the Buyer'
        : 'Delivered at the Buyer’s factory (Delivery) - freight included in the rate';

    let y = M;
    const ensure = (h: number) => {
      if (y + h > BOTTOM) {
        doc.addPage();
        y = M;
      }
    };

    /* -- letterhead ------------------------------------------------------- */

    const headW = W * 0.58;
    let ly = drawBrandLogo(doc, { x: LEFT, y, height: 46, gap: 7 });
    use('body', 7.4, SUB);
    if (companyAddr) { doc.text(companyAddr, LEFT, ly, { width: headW }); ly = doc.y + 0.5; }
    const idLine = [company.gstin ? `GSTIN: ${company.gstin}` : null, companyState ? `State: ${companyState}` : null]
      .filter(Boolean).join('  ·  ');
    if (idLine) { doc.text(idLine, LEFT, ly, { width: headW }); ly = doc.y + 0.5; }
    if (company.contact) { doc.text(`Phone: ${company.contact}`, LEFT, ly, { width: headW }); ly = doc.y; }

    const docX = LEFT + W * 0.55;
    const docW = RIGHT - docX;
    use('bold', 12, INK).text('PURCHASE CONTRACT', docX, y, { width: docW, align: 'right', characterSpacing: 1.5 });
    use('semi', 7.2, BRAND).text('UNFIXED PRICE · BLACK TAMARIND SEED', docX, doc.y + 1, {
      width: docW, align: 'right', characterSpacing: 1,
    });
    let ry = doc.y + 4;
    fill(docX, ry, docW, 1.5, BAND);
    ry += 6;
    const statusText = c.status === 'FIXED' ? 'Price fixed' : c.status === 'DELIVERY_COMPLETE' ? 'Delivery complete - price open' : 'In force - price open';
    for (const [label, value] of [
      ['Contract No.', c.contractNo],
      ['Contract date', longDate(c.dealDate)],
      ['Price-fix deadline', longDate(c.fixDeadline)],
      ['Status', statusText],
    ] as [string, string][]) {
      const vw = use('semi', 7.4, INK, value).widthOfString(value);
      doc.text(value, RIGHT - vw, ry, { lineBreak: false });
      use('body', 7.4, MUTED).text(label, docX, ry, { width: docW - vw - 6, align: 'right', lineBreak: false });
      ry += 10;
    }
    y = Math.max(ly, ry) + 6;
    hline(y, BRAND, 1.9);
    y += 12;

    /* -- parties ---------------------------------------------------------- */

    use('body', 8, SUB).text(
      `This Purchase Contract is entered into on ${longDate(c.dealDate)} between the parties named below, `
        + 'for the purchase and sale of black tamarind seed on an unfixed-price basis, on the commercial '
        + 'terms set out in the Schedule and the Terms and Conditions that follow.',
      LEFT, y, { width: W, lineGap: 1.5, align: 'justify' },
    );
    y = doc.y + 10;

    const colGap = 12;
    const pw = (W - colGap) / 2;
    const panel = (x: number, heading: string, name: string, rows: [string, string | null | undefined][]) => {
      let py = y + 8;
      use('bold', 6, BRAND).text(heading.toUpperCase(), x + 9, py, { width: pw - 18, characterSpacing: 1.3 });
      py = doc.y + 3;
      use('bold', 10.5, INK).text(name, x + 9, py, { width: pw - 18 });
      py = doc.y + 3;
      for (const [label, value] of rows) {
        if (!value) continue;
        use('body', 7, MUTED).text(label, x + 9, py, { width: 52, lineBreak: false });
        use('semi', 7, INK, value).text(value, x + 63, py, { width: pw - 72 });
        py = doc.y + 2;
      }
      return py + 6;
    };
    const buyerBottom = panel(LEFT, 'The Buyer', companyName, [
      ['Address', companyAddr],
      ['GSTIN', company.gstin],
      ['Phone', company.contact],
    ]);
    const sellerBottom = panel(LEFT + pw + colGap, 'The Seller', party.name, [
      ['Address', partyAddr],
      ['GSTIN', party.gstin || 'Unregistered'],
      ['Phone', partyPhones],
      ['Bank', [party.bankName, party.bankAccountNumber, party.bankIfsc].filter(Boolean).join(' · ') || null],
    ]);
    const panelBottom = Math.max(buyerBottom, sellerBottom);
    fill(LEFT, y, 2, panelBottom - y, BRAND);
    box(LEFT, y, pw, panelBottom - y);
    box(LEFT + pw + colGap, y, pw, panelBottom - y);
    y = panelBottom + 14;

    /* -- schedule --------------------------------------------------------- */

    const sectionTitle = (title: string) => {
      ensure(40);
      use('bold', 8, INK).text(title.toUpperCase(), LEFT, y, { characterSpacing: 1.4 });
      y = doc.y + 3;
      hline(y, BRAND, 0.9, LEFT, LEFT + 44);
      y += 7;
    };

    sectionTitle('Schedule - Commercial Terms');
    const rows: [string, string][] = [
      ['Commodity', 'Black tamarind seed - sound, dry, clean and of fair merchantable quality'],
      ['Agreed quantity', `${mt(c.agreedQtyKg)} MT (${c.agreedQtyKg.toLocaleString('en-IN')} kg)`],
      [`${RL} per kg (floor price)`, `₹ ${rate4(c.baseRate)}`],
      ['Price basis', basisLabel],
      [`Contract value at ${rl}`, `₹ ${inr(dealValue)}`],
      [`Advance before price fixation (${c.advancePct}%)`, `₹ ${inr(advanceValue)}`],
      [`Held back until price fixation (${heldPct}%)`, `₹ ${inr(r2(dealValue - advanceValue))}`],
      ['Price-fix deadline', longDate(c.fixDeadline)],
      ['Weighment', 'Net weight on the Buyer’s weighbridge (RVP Kata) at the factory'],
      ['GST', 'As applicable on each tax invoice (black tamarind seed @ 5% where the Seller is registered)'],
      ['Brokerage', 'Nil - no brokerage or commission is payable on this contract'],
    ];
    const labelW = W * 0.34;
    for (let i = 0; i < rows.length; i++) {
      const [label, value] = rows[i];
      const h = Math.max(16, use('semi', 7.8, INK, value).heightOfString(value, { width: W - labelW - 16 }) + 8);
      ensure(h);
      if (i % 2 === 0) fill(LEFT, y, W, h, BRAND_SOFT);
      use('body', 7.6, MUTED).text(label, LEFT + 8, y + 4.5, { width: labelW - 8 });
      use('semi', 7.8, INK, value).text(value, LEFT + labelW, y + 4, { width: W - labelW - 8 });
      y += h;
    }
    hline(y, HAIR, 0.6);
    y += 8;

    // Value in words - the figure a reader checks first.
    ensure(52);
    fill(LEFT, y, W, 22, BAND);
    use('bold', 7.4, '#ffffff').text(`CONTRACT VALUE AT ${RL.toUpperCase()}`, LEFT + 10, y + 7.5, { characterSpacing: 1.2, lineBreak: false });
    const dv = `₹ ${inr(dealValue)}`;
    use('bold', 12.5, '#ffffff', dv);
    doc.text(dv, RIGHT - 10 - doc.widthOfString(dv), y + 4.5, { lineBreak: false });
    y += 22;
    const wordsLine = `${words(dealValue)}  ·  final value is the delivered quantity at the fixed rate (clause 3)`;
    const wh = use('semi', 7.4, INK).heightOfString(wordsLine, { width: W - 20 }) + 10;
    box(LEFT, y, W, wh);
    use('semi', 7.4, INK).text(wordsLine, LEFT + 10, y + 5, { width: W - 20 });
    y += wh + 14;

    /* -- terms ------------------------------------------------------------ */

    sectionTitle('Terms and Conditions');
    const terms: [string, string][] = [
      ['Quality',
        'The Seller shall supply black tamarind seed that is sound, dry, clean, free from moisture damage, '
        + 'fungus, foreign matter and admixture, and of fair merchantable quality. Each lorry is inspected on '
        + 'arrival; quality deductions, if any, are made at the time of weight verification in accordance with the '
        + 'Buyer’s standard assessment and are final for that lorry.'],
      ['Quantity and weighment',
        'The quantity for invoicing, payment and price fixation is the net weight recorded on the Buyer’s '
        + 'weighbridge (RVP Kata) at the factory. Delivery of more or less than the agreed quantity is settled on the '
        + 'quantity actually received; there is no penalty for a short or excess delivery. The agreed quantity is '
        + 'indicative of the parties’ intent.'],
      [`Price - ${rl} and fixation`,
        `Each delivery is invoiced provisionally at the ${rl} of ₹ ${rate4(c.baseRate)} per kg. The final price `
        + 'shall be fixed by the Seller, by mutual agreement with the Buyer, on any working day up to and including '
        + `${longDate(c.fixDeadline)}, at the prevailing market rate on that day. The fixed price applies to the entire `
        + 'quantity delivered under this contract; fixation of a part of the quantity is not permitted.'],
      ['Floor price',
        `Under no circumstances shall the final price be lower than the ${rl}. Should the market rate on the `
        + `date of fixation be below the ${rl}, the contract shall be settled at the ${rl}.`],
      ['Price fixation procedure',
        'Fixation may be requested only after the Buyer has recorded the delivery under this contract as complete. '
        + 'The request shall be made in writing or on WhatsApp and becomes binding once confirmed by the Buyer. On '
        + 'confirmation the Buyer issues a statement of the fixed rate, quantity, total value, amount paid and balance.'],
      ['Fixation at the deadline',
        `If the price has not been fixed by ${longDate(c.fixDeadline)}, the contract shall stand fixed at the market `
        + 'rate prevailing on that date, as mutually agreed or, failing agreement, as determined in good faith by the '
        + 'Buyer with reference to prevailing market quotations - subject always to the floor price in clause 4.'],
      ['Payment',
        `Before fixation the Buyer may pay up to ${c.advancePct}% of the value at the ${rl}, as advances or against `
        + `individual deliveries, at its discretion. The remaining ${heldPct}% is held back until fixation. On fixation the `
        + 'balance - the delivered quantity at the fixed rate, plus applicable GST, less all payments made - becomes '
        + 'payable forthwith. Should payments made exceed the final value, the excess shall be refunded by the Seller.'],
      ['No interest',
        'This is a price arrangement only. No interest, carrying charge or compensation of any kind is payable by '
        + 'either party on the amount held back or on any advance paid.'],
      ['Taxes and invoicing',
        `The Seller shall issue a tax invoice for each delivery at the ${rl} and, on fixation, a supplementary `
        + 'invoice for the price difference on the quantity delivered, with GST as applicable. TDS / TCS shall be dealt '
        + 'with as required by law. Input tax credit is subject to the Seller filing the corresponding returns.'],
      ['Delivery, freight and risk',
        c.priceType === 'BASE'
          ? 'The rate is ex-Seller’s premises. The Buyer arranges and bears the freight from the Seller’s premises to '
            + 'the Buyer’s factory. Risk passes to the Buyer on loading, title on payment of the provisional invoice.'
          : 'The rate is delivered at the Buyer’s factory and includes freight. The Seller bears the risk of the goods '
            + 'in transit; risk passes to the Buyer on unloading and weighment at the factory.'],
      ['Brokerage',
        'No brokerage, commission or intermediary fee is payable by the Buyer in respect of this contract.'],
      ['Force majeure',
        'Neither party is liable for delay or failure caused by events beyond its reasonable control, including '
        + 'natural calamity, strike, transport disruption or government order, provided the other party is notified '
        + 'promptly. The price-fix deadline is not extended by such an event unless agreed in writing.'],
      ['Disputes and jurisdiction',
        'Any dispute arising out of this contract shall first be settled amicably between the parties. Failing that, '
        + `it shall be subject to the exclusive jurisdiction of the courts at ${jurisdiction}. This contract is governed `
        + 'by the laws of India.'],
      ['Entire agreement',
        'This document records the entire agreement between the parties for this transaction. Any change must be '
        + 'agreed in writing (including by WhatsApp from the registered numbers) and confirmed by the Buyer. A '
        + 'computer-generated copy of this contract bearing the Buyer’s seal is valid.'],
    ];
    terms.forEach(([title, body], i) => {
      const num = `${i + 1}.`;
      const tw = W - 20;
      const bodyH = use('body', 7.6, SUB, body).heightOfString(body, { width: tw, lineGap: 1.4 });
      ensure(bodyH + 16);
      use('bold', 7.8, BRAND).text(num, LEFT, y, { width: 18, lineBreak: false });
      use('bold', 7.8, INK).text(title, LEFT + 20, y, { width: tw });
      y = doc.y + 1.5;
      use('body', 7.6, SUB, body).text(body, LEFT + 20, y, { width: tw, lineGap: 1.4, align: 'justify' });
      y = doc.y + 7;
    });
    if (c.notes) {
      const body = c.notes;
      const h = use('body', 7.6, SUB).heightOfString(body, { width: W - 20 });
      ensure(h + 16);
      use('bold', 7.8, BRAND).text(`${terms.length + 1}.`, LEFT, y, { width: 18, lineBreak: false });
      use('bold', 7.8, INK).text('Special conditions', LEFT + 20, y);
      y = doc.y + 1.5;
      use('body', 7.6, SUB, body).text(body, LEFT + 20, y, { width: W - 20, lineGap: 1.4 });
      y = doc.y + 7;
    }
    y += 6;

    /* -- fixation record -------------------------------------------------- */

    sectionTitle('Price Fixation Record');
    const f = c.fixing;
    if (f) {
      const fixRows: [string, string][] = [
        ['Date of fixation', `${longDate(f.fixDate)}${f.fixedAtDeadline ? ' (deadline market rate)' : ''}`],
        ['Rate agreed per kg', f.quotedRate != null ? `₹ ${rate4(f.quotedRate)}` : '-'],
        ['Final rate per kg (after floor)', `₹ ${rate4(f.finalRate)}`],
        ['Quantity delivered (RVP net)', `${mt(f.netKg)} MT`],
        ['Value at final rate', `₹ ${inr(r2(f.billedValue + f.upliftAmount))}`],
        ['Supplementary price difference', `₹ ${inr(f.upliftAmount)}`],
        ...(f.suppInvoiceNo ? ([['Supplementary invoice no.', f.suppInvoiceNo]] as [string, string][]) : []),
        ['GST on price difference', `₹ ${inr(f.upliftGst)}`],
        ['Total contract value', `₹ ${inr(f.totalValue)}`],
        ['Paid to date', `₹ ${inr(c.paid)}`],
      ];
      for (let i = 0; i < fixRows.length; i++) {
        const [label, value] = fixRows[i];
        ensure(16);
        if (i % 2 === 0) fill(LEFT, y, W, 16, BRAND_SOFT);
        use('body', 7.6, MUTED).text(label, LEFT + 8, y + 4.5, { width: labelW - 8 });
        use('semi', 7.8, INK, value).text(value, LEFT + labelW, y + 4, { width: W - labelW - 8 });
        y += 16;
      }
      ensure(50);
      const balLabel = f.balance >= 0 ? 'BALANCE PAYABLE TO THE SELLER' : 'EXCESS PAID - REFUNDABLE BY THE SELLER';
      fill(LEFT, y, W, 22, BAND);
      use('bold', 7.4, '#ffffff').text(balLabel, LEFT + 10, y + 7.5, { characterSpacing: 1.2, lineBreak: false });
      const bt = `₹ ${inr(Math.abs(f.balance))}`;
      use('bold', 12.5, '#ffffff', bt);
      doc.text(bt, RIGHT - 10 - doc.widthOfString(bt), y + 4.5, { lineBreak: false });
      y += 22;
      const bw = Math.abs(f.balance) < 0.5 ? 'Nil - contract fully settled' : words(f.balance);
      box(LEFT, y, W, 18);
      use('semi', 7.4, INK).text(bw, LEFT + 10, y + 5, { width: W - 20 });
      y += 30;
    } else {
      // Left blank to be completed on fixation - also usable as a hand-filled record.
      const blanks = ['Date of fixation', 'Rate agreed (Rs per kg)', 'Final rate after floor (Rs per kg)', 'Quantity delivered (MT, RVP net)', 'Total contract value (Rs)', 'Paid to date (Rs)', 'Balance payable (Rs)'];
      ensure(blanks.length * 17 + 20);
      const soFar = `${c.lorryCount} lorr${c.lorryCount === 1 ? 'y' : 'ies'} received so far, ${mt(c.arrivedKg)} MT net; ₹ ${inr(c.paid)} paid to date. `
        + 'To be completed when the price is fixed.';
      use('body', 7.2, MUTED, soFar).text(soFar, LEFT, y, { width: W });
      y = doc.y + 6;
      for (const label of blanks) {
        use('body', 7.6, SUB, label).text(label, LEFT + 8, y, { width: labelW - 8 });
        doc.lineWidth(0.5).strokeColor(HAIR).dash(1.2, { space: 2 }).moveTo(LEFT + labelW, y + 9).lineTo(RIGHT - 8, y + 9).stroke();
        doc.undash();
        y += 17;
      }
      y += 10;
    }

    /* -- signatures ------------------------------------------------------- */

    ensure(150);
    use('body', 7.4, SUB).text(
      'IN WITNESS WHEREOF the parties have agreed to the above terms on the date first written above.',
      LEFT, y, { width: W },
    );
    y = doc.y + 10;
    const sTop = y;
    const sw = (W - colGap) / 2;
    // Buyer
    use('bold', 6, BRAND).text('FOR THE BUYER', LEFT + 9, sTop + 8, { characterSpacing: 1.3 });
    use('semi', 8, INK).text(companyName, LEFT + 9, doc.y + 2, { width: sw - 18 });
    const signBottom = drawSignatureMark(doc, {
      x: LEFT + 9, width: sw - 18, y: doc.y + 2, align: 'left',
      signHeight: company.signatureHeight || 40, stampSize: company.stampSize || 62,
    });
    hline(signBottom + 4, HAIR, 0.6, LEFT + 9, LEFT + sw - 9);
    use('body', 6.8, MUTED).text('Authorised Signatory', LEFT + 9, signBottom + 7);
    const buyerEnd = doc.y + 8;
    // Seller
    const sx = LEFT + sw + colGap;
    use('bold', 6, BRAND).text('ACCEPTED BY THE SELLER', sx + 9, sTop + 8, { characterSpacing: 1.3 });
    use('semi', 8, INK).text(party.name, sx + 9, doc.y + 2, { width: sw - 18 });
    const sellerSignY = Math.max(signBottom, doc.y + 48);
    hline(sellerSignY + 4, HAIR, 0.6, sx + 9, sx + sw - 9);
    use('body', 6.8, MUTED).text('Signature, name and seal', sx + 9, sellerSignY + 7);
    use('body', 6.8, MUTED).text('Date: ____________________', sx + 9, doc.y + 6);
    const sellerEnd = doc.y + 8;
    const sBottom = Math.max(buyerEnd, sellerEnd);
    box(LEFT, sTop, sw, sBottom - sTop);
    box(sx, sTop, sw, sBottom - sTop);
    y = sBottom + 8;

    /* -- footer on every page --------------------------------------------- */

    const range = doc.bufferedPageRange();
    const stamp = new Date().toLocaleString('en-IN', { timeZone: IST_TZ, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      const bottomMargin = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      const fy = PAGE.height - M - 8;
      hline(fy - 6, LINE, 0.6);
      use('body', 6.4, FAINT).text(`${companyName}  ·  Purchase Contract ${c.contractNo}  ·  ${party.name}`, LEFT, fy, {
        width: W * 0.65, lineBreak: false,
      });
      doc.text(`Page ${i - range.start + 1} of ${range.count}  ·  ${stamp}`, LEFT + W * 0.65, fy, {
        width: W * 0.35, align: 'right', lineBreak: false,
      });
      doc.page.margins.bottom = bottomMargin;
    }

    doc.end();
  });
}

import { GoogleGenAI, Type } from '@google/genai';
import { createGeminiClient } from './geminiClient.js';
import { HttpError } from './httpError.js';
import { logger } from './logger.js';

/**
 * Fields that can come back from reading a stock-in document. Every field is
 * optional - Gemini fills in whatever it can confidently read. Which fields are
 * requested depends on the document `kind` being read.
 */
export interface ExtractedInvoice {
  invoiceNumber?: string;
  lorryNumber?: string;
  arrivalDate?: string; // ISO yyyy-mm-dd
  billingWeightKg?: number;
  partyKataKg?: number;
  rvpFirstWeightKg?: number;
  rvpSecondWeightKg?: number; // empty/tare lorry weight (RVP second kata)
  partyName?: string; // supplier/seller name printed on the invoice
  pricePerKg?: number; // rate per kg quoted on the invoice
  matchedPartyName?: string; // exact known-supplier name this invoice maps to, if any
}

/** Which stock-in document is being read. */
export type DocumentKind = 'invoice' | 'partyKata' | 'rvpWeight' | 'rvpSecondWeight';

const PROMPTS: Record<DocumentKind, string> = {
  invoice: `You are reading a supplier's lorry INVOICE for a tamarind/agro trading business.
Extract these fields and return them as JSON:
- invoiceNumber: the invoice / bill number printed on the document (string).
- lorryNumber: the lorry / vehicle registration number (e.g. "AP02AB1234"). Remove spaces.
- arrivalDate: the invoice date in ISO format yyyy-mm-dd.
- billingWeightKg: the billed net weight/quantity, CONVERTED TO KILOGRAMS. Invoices often
  state weight in tonnes ("MT") or quintals - convert: 1 tonne = 1000 kg, 1 quintal = 100 kg.
  Return a whole number of kilograms.
- partyName: the SUPPLIER / SELLER / consignor name printed on the invoice - the business
  that issued the bill (usually at the top, near "From" / "Seller" / GSTIN). NOT the buyer
  ("RVP" / "M/s RVP" is the buyer - do not return that).
- pricePerKg: the unit RATE per KILOGRAM. If the rate is quoted per tonne or per quintal,
  convert it to a per-kg rate (1 tonne = 1000 kg, 1 quintal = 100 kg). A plain number.
Only include a field you can read with reasonable confidence. Do not guess.`,

  partyKata: `You are reading a supplier's WEIGHBRIDGE SLIP ("party kata") for a tamarind/agro business.
A weighbridge slip records a GROSS (loaded lorry) weight, a TARE (empty lorry) weight, and a
NET weight of the goods, where NET = GROSS − TARE. We want the NET weight, in kilograms.

CRITICAL: on these printed slips the LABELS are often shifted and DO NOT line up with the number
beside them (e.g. the gross value may be printed next to "Rupees" or "Tare Wt."). So do NOT trust
the label next to a number. Work out the weights from arithmetic instead:
- Look only at the numbers that are WEIGHTS in kg. Ignore date, time, serial/vehicle number, and
  any rupee/amount value.
- The GROSS weight is the LARGEST of those weight numbers.
- The NET weight you must return = GROSS − TARE, where TARE is the empty-lorry weight. NET must be
  POSITIVE and smaller than the gross.
- If THREE weight numbers are present and one of them equals (largest − one of the others), then
  that value IS the net - return it. (Example: weights 42870, 11350, 31520 → gross 42870, and
  42870 − 11350 = 31520, so the net is 31520.)
- If only TWO weight numbers are present, NET = larger − smaller.
- Never return a negative, zero, or the largest (gross) value as the net.

Return these fields as JSON:
- partyKataKg: the NET weight as worked out above. Convert tonnes/quintals to kg (1 tonne = 1000 kg,
  1 quintal = 100 kg) and return a whole number. Always return this if any weights are legible.
- lorryNumber: the lorry / vehicle registration number if shown (e.g. "TN28BA4946"). Remove spaces.`,

  rvpWeight: `You are reading OUR OWN weighbridge slip ("RVP Kata") for a loaded lorry of tamarind seed.
Extract these fields and return them as JSON:
- rvpFirstWeightKg: the FIRST / GROSS weight (the loaded lorry weight) in KILOGRAMS.
  Convert tonnes/quintals to kg (1 tonne = 1000 kg, 1 quintal = 100 kg). Whole number.
- lorryNumber: the lorry / vehicle registration number if shown (e.g. "AP02AB1234"). Remove spaces.
If the slip shows multiple weights, pick the larger (loaded) one as the first weight.
Only include a field you can read with reasonable confidence. Do not guess.`,

  rvpSecondWeight: `You are reading OUR OWN weighbridge slip ("RVP Kata") for a lorry of tamarind seed
AFTER it has been UNLOADED - this is the SECOND / TARE weighing of the now-empty lorry.
Extract these fields and return them as JSON:
- rvpSecondWeightKg: the SECOND / TARE / EMPTY-lorry weight in KILOGRAMS.
  Convert tonnes/quintals to kg (1 tonne = 1000 kg, 1 quintal = 100 kg). Whole number.
- lorryNumber: the lorry / vehicle registration number if shown (e.g. "AP02AB1234"). Remove spaces.
If the slip shows multiple weights, pick the SMALLER (empty) one as the second/tare weight.
Only include a field you can read with reasonable confidence. Do not guess.`,
};

/**
 * Extra instructions appended to the invoice prompt when we know the list of
 * suppliers an invoice could belong to, asking Gemini to pick the matching one
 * (handling abbreviations, initials, "M/s", punctuation and minor spelling).
 */
function invoiceMatchPrompt(candidates: string[]): string {
  return `
Below is a list of KNOWN SUPPLIERS in our system. Decide which one (if any) issued this
invoice - the SELLER, not the buyer. Match by meaning, allowing for abbreviations, initials,
extra words like "M/s", dots and punctuation, and minor spelling differences. For example a
list entry "DCS" could appear on the invoice as "D.C.S." or "Devi Cotton Syndicate", and
"K.N.M. Traders" could be listed as "KNM Traders".
- matchedPartyName: copy the matching entry EXACTLY as written in the list below. If none of
  them clearly corresponds to the seller, omit this field entirely. Never invent a name.
Known suppliers: ${JSON.stringify(candidates)}`;
}

const SCHEMAS: Record<DocumentKind, object> = {
  invoice: {
    type: Type.OBJECT,
    properties: {
      invoiceNumber: { type: Type.STRING },
      lorryNumber: { type: Type.STRING },
      arrivalDate: { type: Type.STRING },
      billingWeightKg: { type: Type.NUMBER },
      partyName: { type: Type.STRING },
      pricePerKg: { type: Type.NUMBER },
      matchedPartyName: { type: Type.STRING },
    },
  },
  partyKata: {
    type: Type.OBJECT,
    properties: {
      partyKataKg: { type: Type.NUMBER },
      lorryNumber: { type: Type.STRING },
    },
  },
  rvpWeight: {
    type: Type.OBJECT,
    properties: {
      rvpFirstWeightKg: { type: Type.NUMBER },
      lorryNumber: { type: Type.STRING },
    },
  },
  rvpSecondWeight: {
    type: Type.OBJECT,
    properties: {
      rvpSecondWeightKg: { type: Type.NUMBER },
      lorryNumber: { type: Type.STRING },
    },
  },
};

let client: GoogleGenAI | null = null;
function getClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new HttpError(
      503,
      'Invoice reading is not configured. Set GEMINI_API_KEY in the server environment.'
    );
  }
  if (!client) client = createGeminiClient(apiKey);
  return client;
}

/**
 * Send a stock-in document (image or PDF) to Gemini and extract the fields
 * relevant to its `kind`. Throws HttpError on configuration or upstream failure.
 */
export async function extractInvoiceData(
  buffer: Buffer,
  mimeType: string,
  kind: DocumentKind = 'invoice',
  candidates: string[] = []
): Promise<ExtractedInvoice> {
  const ai = getClient();

  // For invoices, append the known-supplier list so Gemini can map the seller
  // to one of our master parties despite abbreviations/spelling differences.
  const prompt =
    kind === 'invoice' && candidates.length > 0
      ? PROMPTS.invoice + '\n' + invoiceMatchPrompt(candidates)
      : PROMPTS[kind];

  let response;
  let lastErr: Error | unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      response = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: [
          {
            role: 'user',
            parts: [
              { text: prompt },
              { inlineData: { mimeType, data: buffer.toString('base64') } },
            ],
          },
        ],
        config: {
          responseMimeType: 'application/json',
          responseSchema: SCHEMAS[kind],
        },
      });
      break; // Success
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('429') || msg.includes('503') || msg.includes('Too Many Requests')) {
        if (attempt < 3) {
          await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
          continue;
        }
      }
      throw new HttpError(502, `Gemini could not read the document: ${msg}`);
    }
  }

  if (!response) {
    const msg = lastErr instanceof Error ? lastErr.message : 'Unknown error';
    throw new HttpError(502, `Gemini could not read the document after retries: ${msg}`);
  }

  const text = response.text;
  if (!text) throw new HttpError(502, 'Gemini returned an empty response');

  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(502, 'Gemini returned an unreadable response');
  }

  // Helper to parse weights robustly, even if Gemini returns a string despite the schema
  const parseWeight = (val: any): number | undefined => {
    if (typeof val === 'number' && val > 0) return Math.round(val);
    if (typeof val === 'string') {
      const num = parseInt(val.replace(/[^\d.]/g, ''), 10);
      if (!isNaN(num) && num > 0) return Math.round(num);
    }
    return undefined;
  };

  // Normalise: trim strings, round weights to whole positive kg, drop blanks.
  const clean: ExtractedInvoice = {};
  if (parsed.invoiceNumber?.toString().trim()) clean.invoiceNumber = parsed.invoiceNumber.toString().trim();
  if (parsed.lorryNumber?.toString().trim()) clean.lorryNumber = parsed.lorryNumber.toString().replace(/\s+/g, '').trim();
  if (parsed.arrivalDate?.toString().trim()) clean.arrivalDate = parsed.arrivalDate.toString().trim();
  
  const bw = parseWeight(parsed.billingWeightKg);
  if (bw) clean.billingWeightKg = bw;
  
  const pk = parseWeight(parsed.partyKataKg);
  if (pk) clean.partyKataKg = pk;
  
  const r1 = parseWeight(parsed.rvpFirstWeightKg);
  if (r1) clean.rvpFirstWeightKg = r1;
  
  const r2 = parseWeight(parsed.rvpSecondWeightKg);
  if (r2) clean.rvpSecondWeightKg = r2;

  if (parsed.partyName?.toString().trim()) clean.partyName = parsed.partyName.toString().trim();
  
  if (typeof parsed.pricePerKg === 'number' && parsed.pricePerKg > 0) {
    clean.pricePerKg = parsed.pricePerKg;
  } else if (typeof parsed.pricePerKg === 'string') {
    const p = parseFloat(parsed.pricePerKg.replace(/[^\d.]/g, ''));
    if (!isNaN(p) && p > 0) clean.pricePerKg = p;
  }

  // Only trust matchedPartyName if it is exactly one of the candidates we sent
  // (case-insensitive), so Gemini can't invent a supplier. Return the canonical
  // spelling from our list, not Gemini's echo.
  const matchEcho = parsed.matchedPartyName?.toString().trim().toLowerCase();
  if (matchEcho) {
    const canonical = candidates.find((c) => c.trim().toLowerCase() === matchEcho);
    if (canonical) clean.matchedPartyName = canonical;
  }
  return clean;
}

// ── Bulk table extraction ────────────────────────────────────────────────────

export interface BulkTableRow {
  date?: string;
  partyName?: string;
  tonnes?: number;
  price?: number;
  priceType?: 'BASE' | 'DELIVERY';
  product?: 'PAPPU' | 'HUSK' | 'WASTE' | 'TPS' | 'SHELL';
  lorryNo?: string;
  invoiceNo?: string;
}

const BULK_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    rows: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          date: { type: Type.STRING },
          partyName: { type: Type.STRING },
          tonnes: { type: Type.NUMBER },
          price: { type: Type.NUMBER },
          priceType: { type: Type.STRING },
          product: { type: Type.STRING },
          lorryNo: { type: Type.STRING },
          invoiceNo: { type: Type.STRING },
        },
      },
    },
  },
} as const;

function bulkPrompt(type: 'po' | 'sale'): string {
  const shared = `You are reading a data table for an Indian tamarind/agro trading business.
Extract ALL data rows and return as a JSON object with a "rows" array.
Skip header rows, blank rows, and totals/summary rows.
Each row must include:
- date: the date in ISO format yyyy-mm-dd (convert from DD-MM-YYYY or DD/MM/YY etc.)
- partyName: the supplier or buyer name (string)
- tonnes: weight in metric tonnes - a plain number (convert if given in kg: divide by 1000)
- price: rate per kilogram in rupees - a plain number (if given per quintal divide by 100, if per tonne divide by 1000)`;

  if (type === 'po') {
    return shared + `
- priceType: "BASE" if price is at supplier's location/ex-works; "DELIVERY" if landed at our factory. Omit if unclear (default DELIVERY).
- lorryNo: lorry/vehicle registration number if present`;
  }
  return shared + `
- product: one of PAPPU, HUSK, WASTE, TPS, SHELL if stated; otherwise omit (default is PAPPU)
- invoiceNo: invoice/bill number if present (e.g. "RVP/01/26-27")
- lorryNo: lorry/vehicle number if present`;
}

function cleanBulkRows(rawRows: any[]): BulkTableRow[] {
  const PRODUCTS = ['PAPPU', 'HUSK', 'WASTE', 'TPS', 'SHELL'];
  return rawRows
    .filter((r) => r && (r.partyName || r.tonnes || r.price))
    .map((r): BulkTableRow => {
      const row: BulkTableRow = {};
      if (r.date?.toString().trim()) row.date = r.date.toString().trim();
      if (r.partyName?.toString().trim()) row.partyName = r.partyName.toString().trim();
      const t = typeof r.tonnes === 'number' ? r.tonnes : parseFloat(r.tonnes);
      if (!isNaN(t) && t > 0) row.tonnes = t;
      const p = typeof r.price === 'number' ? r.price : parseFloat(r.price);
      if (!isNaN(p) && p > 0) row.price = p;
      const pt = r.priceType?.toString().trim().toUpperCase();
      if (pt === 'BASE' || pt === 'DELIVERY') row.priceType = pt;
      const prod = r.product?.toString().trim().toUpperCase();
      if (prod && PRODUCTS.includes(prod)) row.product = prod as BulkTableRow['product'];
      if (r.lorryNo?.toString().trim()) row.lorryNo = r.lorryNo.toString().replace(/\s+/g, '').trim();
      if (r.invoiceNo?.toString().trim()) row.invoiceNo = r.invoiceNo.toString().trim();
      return row;
    });
}

/** Extract multiple order rows from a plain text table (Excel paste, CSV, free text). */
export async function extractBulkTableFromText(text: string, type: 'po' | 'sale'): Promise<BulkTableRow[]> {
  const ai = getClient();
  const prompt = bulkPrompt(type) + `\n\nTable/text:\n${text}`;
  const response = await ai.models.generateContent({
    model: 'gemini-2.5-flash',
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    config: { responseMimeType: 'application/json', responseSchema: BULK_SCHEMA },
  });
  const out = response.text;
  if (!out) throw new HttpError(502, 'Gemini returned an empty response');
  let parsed: any;
  try { parsed = JSON.parse(out); } catch { throw new HttpError(502, 'Gemini returned an unreadable response'); }
  return cleanBulkRows(parsed?.rows ?? []);
}

/** Extract multiple order rows from an image (photo of register, printed table, screenshot). */
export async function extractBulkTableFromImage(buffer: Buffer, mimeType: string, type: 'po' | 'sale'): Promise<BulkTableRow[]> {
  const ai = getClient();
  const prompt = bulkPrompt(type);
  let response;
  let lastErr: Error | unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      response = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: [{
          role: 'user',
          parts: [
            { text: prompt },
            { inlineData: { mimeType, data: buffer.toString('base64') } },
          ],
        }],
        config: { responseMimeType: 'application/json', responseSchema: BULK_SCHEMA },
      });
      break;
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if ((msg.includes('429') || msg.includes('503')) && attempt < 3) {
        await new Promise((r) => setTimeout(r, attempt * 2000));
        continue;
      }
      throw new HttpError(502, `Gemini could not read the image: ${msg}`);
    }
  }
  if (!response) throw new HttpError(502, `Gemini failed after retries: ${lastErr instanceof Error ? lastErr.message : 'Unknown'}`);
  const out = response.text;
  if (!out) throw new HttpError(502, 'Gemini returned an empty response');
  let parsed: any;
  try { parsed = JSON.parse(out); } catch { throw new HttpError(502, 'Gemini returned an unreadable response'); }
  return cleanBulkRows(parsed?.rows ?? []);
}

// ── Payment / transaction extraction ────────────────────────────────────────

/**
 * Fields read off a bank-transfer / UPI / cheque payment screenshot, used to
 * pre-fill a Payment (money out) or Receipt (money in) before it's recorded to
 * the party account. Every field is optional - the user confirms before saving.
 */
export interface ExtractedTransaction {
  amount?: number; // the transaction amount in rupees
  date?: string; // ISO yyyy-mm-dd
  reference?: string; // UTR / UPI txn id / cheque number / RRN
  counterpartyName?: string; // the OTHER party's name as printed on the screenshot
  matchedPartyName?: string; // exact known-party name this maps to, if any
  description?: string; // any note / remark / narration on the screenshot
}

const TXN_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    amount: { type: Type.NUMBER },
    date: { type: Type.STRING },
    reference: { type: Type.STRING },
    counterpartyName: { type: Type.STRING },
    matchedPartyName: { type: Type.STRING },
    description: { type: Type.STRING },
  },
} as const;

/**
 * Read a payment/receipt transaction screenshot (bank app, UPI, NEFT/RTGS
 * confirmation, or a cheque photo) and extract the fields needed to record it.
 * `perspective` tells Gemini who the counterparty is: for a 'payment' the
 * counterparty is the BENEFICIARY we sent money to; for a 'receipt' it is the
 * SENDER we received money from. When `candidates` is given, Gemini maps the
 * counterparty to one of our known parties (handling abbreviations/spelling).
 */
export async function extractTransactionData(
  buffer: Buffer,
  mimeType: string,
  perspective: 'payment' | 'receipt',
  candidates: string[] = []
): Promise<ExtractedTransaction> {
  const ai = getClient();

  const counterpartyDesc =
    perspective === 'payment'
      ? `the BENEFICIARY / payee / "To" account - the party WE PAID money to. Ignore our own
  account/sender details (the debited account is ours, not the counterparty).`
      : `the SENDER / remitter / "From" account - the party WE RECEIVED money from. Ignore our
  own account/beneficiary details (the credited account is ours, not the counterparty).`;

  const prompt = `You are reading a screenshot (or photo) of a single bank / UPI / NEFT / RTGS / IMPS
transfer confirmation or a cheque, for an Indian tamarind/agro trading business. Extract these
fields and return them as JSON:
- amount: the transaction amount in RUPEES as a plain number (strip "₹", "Rs.", commas).
- date: the transaction date in ISO format yyyy-mm-dd. If a time is shown, ignore it.
- reference: the transaction reference - the UTR / UPI transaction id / RRN / cheque number /
  bank reference number. Prefer the UTR/UPI id if several are present. A string.
- counterpartyName: ${counterpartyDesc} Return the name exactly as printed.
- description: any short narration / remark / note shown on the transfer, if present.
Only include a field you can read with reasonable confidence. Do not guess.
${
  candidates.length > 0
    ? `\nBelow is a list of KNOWN PARTIES in our system. Decide which one (if any) is the
counterparty described above. Match by meaning, allowing for abbreviations, initials, "M/s",
dots, punctuation and minor spelling differences.
- matchedPartyName: copy the matching entry EXACTLY as written below. If none clearly
  corresponds, omit this field entirely. Never invent a name.
Known parties: ${JSON.stringify(candidates)}`
    : ''
}`;

  let response;
  let lastErr: Error | unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      response = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: [
          {
            role: 'user',
            parts: [
              { text: prompt },
              { inlineData: { mimeType, data: buffer.toString('base64') } },
            ],
          },
        ],
        config: { responseMimeType: 'application/json', responseSchema: TXN_SCHEMA },
      });
      break;
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if ((msg.includes('429') || msg.includes('503') || msg.includes('Too Many Requests')) && attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
        continue;
      }
      throw new HttpError(502, `Gemini could not read the screenshot: ${msg}`);
    }
  }

  if (!response) {
    const msg = lastErr instanceof Error ? lastErr.message : 'Unknown error';
    throw new HttpError(502, `Gemini could not read the screenshot after retries: ${msg}`);
  }

  const out = response.text;
  if (!out) throw new HttpError(502, 'Gemini returned an empty response');

  let parsed: any;
  try {
    parsed = JSON.parse(out);
  } catch {
    throw new HttpError(502, 'Gemini returned an unreadable response');
  }

  const clean: ExtractedTransaction = {};
  if (typeof parsed.amount === 'number' && parsed.amount > 0) {
    clean.amount = parsed.amount;
  } else if (typeof parsed.amount === 'string') {
    const a = parseFloat(parsed.amount.replace(/[^\d.]/g, ''));
    if (!isNaN(a) && a > 0) clean.amount = a;
  }
  if (parsed.date?.toString().trim()) clean.date = parsed.date.toString().trim();
  if (parsed.reference?.toString().trim()) clean.reference = parsed.reference.toString().trim();
  if (parsed.counterpartyName?.toString().trim()) clean.counterpartyName = parsed.counterpartyName.toString().trim();
  if (parsed.description?.toString().trim()) clean.description = parsed.description.toString().trim();

  // Only trust a match that is exactly one of the candidates (case-insensitive).
  const matchEcho = parsed.matchedPartyName?.toString().trim().toLowerCase();
  if (matchEcho) {
    const canonical = candidates.find((c) => c.trim().toLowerCase() === matchEcho);
    if (canonical) clean.matchedPartyName = canonical;
  }
  return clean;
}

/**
 * Fields parsed from a transport broker's WhatsApp lorry-confirmation message,
 * e.g. "18/7/26 Punganur To Surat 30 Tones Loading Lorry Details AP 39 T 8217
 * (14W) Driver Moula 7207012803 Lorry Freight Per Tone Rate Rs 80000/-".
 */
export interface ParsedTransportConfirmation {
  isTransportConfirmation: boolean;
  messageDate?: string; // ISO yyyy-mm-dd
  fromPlace?: string;
  toPlace?: string;
  tonnageKg?: number;
  lorryNumber?: string;
  driverName?: string;
  driverPhone?: string;
  /** WHOLE-LORRY freight in rupees, normalised from whatever basis was written. */
  freightAmount?: number;
  /** How the figure was written before normalisation, for the review card. */
  freightBasis?: 'TOTAL' | 'PER_TONNE';
}

const TRANSPORT_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    isTransportConfirmation: { type: Type.BOOLEAN },
    messageDate: { type: Type.STRING },
    fromPlace: { type: Type.STRING },
    toPlace: { type: Type.STRING },
    tonnageKg: { type: Type.NUMBER },
    lorryNumber: { type: Type.STRING },
    driverName: { type: Type.STRING },
    driverPhone: { type: Type.STRING },
    freightAmount: { type: Type.NUMBER },
    freightBasis: { type: Type.STRING },
  },
  required: ['isTransportConfirmation'],
};

/**
 * Highest believable PER-TONNE freight rate, in rupees. Our longest routes
 * (Punganur → Surat) run ~2,500-3,000/tonne, so anything at or above this is a
 * whole-lorry total no matter what the message calls it.
 *
 * This exists because brokers routinely write "Per Tone Lorry Freight Rs 80000/-"
 * for a 30 t load - the words say per-tonne, the number is plainly the total
 * (80000/30 = 2,667/t). Trusting the wording would inflate that trip's freight
 * 30-fold and wipe out the order's margin on the Pappu P&L.
 */
const MAX_CREDIBLE_FREIGHT_PER_TONNE = 15000;

/**
 * Parse a raw WhatsApp text into transport-confirmation fields. Returns null on
 * any failure or when the text is not a lorry confirmation - the webhook must
 * never throw because of a parse problem.
 */
export async function parseTransportConfirmationText(
  text: string
): Promise<ParsedTransportConfirmation | null> {
  if (!process.env.GEMINI_API_KEY) return null;
  try {
    const ai = getClient();
    const prompt = `You are reading a WhatsApp message received by an Indian tamarind/agro business.
Transport brokers send lorry-booking confirmations that look roughly like:
"18/7/26 Punganur To Surat 30 Tones Loading Lorry Details AP 39 T 8217 (14W) Driver Moula 7207012803 Lorry Freight Per Tone Rate Rs 80000/-"
Wording, order and spelling vary a lot (Tones/Tons/MT, Frieght, etc).

They also reply in a short line-per-field form, which is just as much a booking
confirmation even though it carries no driver name, no route and no freight:
"18NOV-01 / GJ18BV1872 / +919772764986 / 35MT / 14W / SAHADA" written one field
per line. The first line is a requirement code, the last is the LOADING place
(fromPlace). Treat this form as isTransportConfirmation: true.

Decide whether THIS message is such a lorry-booking confirmation and return JSON:
- isTransportConfirmation: true only if the message clearly confirms a newly booked lorry
  (it should mention at least a vehicle registration number, plus typically route/driver/freight).
  CRITICAL: If this message is an approval, rejection, or delivery review command (e.g. starts with "APPROVE",
  "REJECT", "STATUS", "CONFIRM", or contains "(override weight)"), it is NOT a transport booking confirmation.
  Set isTransportConfirmation: false!
- messageDate: the date mentioned, ISO yyyy-mm-dd. Dates are written in the INDIAN
  day/month/year order ("18/7/26" = 18 July 2026), and two-digit years are 20xx.
- fromPlace / toPlace: the route ("X To Y").
- tonnageKg: the load size CONVERTED TO KILOGRAMS (30 tonnes -> 30000).
- lorryNumber: vehicle registration with spaces removed, e.g. "AP39T8217".
- driverName: the driver's name.
- driverPhone: the driver's 10-digit mobile number (digits only).
- freightAmount: the rupee freight figure as a plain number (strip Rs, commas, "/-").
- freightBasis: "TOTAL" if that figure is the whole lorry's freight, or "PER_TONNE" if it
  is a rate per tonne. IMPORTANT: judge this from the SIZE of the number, not the wording.
  Brokers habitually write "Per Tone Lorry Freight Rs 80000/-" when 80000 is the total for
  the whole load. A realistic per-tonne rate on these routes is roughly 1,000-3,000, so a
  five-figure number like 80000 is a TOTAL. Default to "TOTAL" when unsure.
Only include fields you can read with reasonable confidence. Do not guess.
Every value you return must be COPIED FROM THE MESSAGE BELOW. The example above is
only an illustration of the wording - never return any part of it. If the message is
a bare link, a file name, a notification or anything else with no lorry booking
written out in it, return isTransportConfirmation: false and no other fields.

Message:
${text}`;

    const response = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      config: { responseMimeType: 'application/json', responseSchema: TRANSPORT_SCHEMA },
    });
    const out = response.text;
    if (!out) return null;
    const parsed = JSON.parse(out);
    if (typeof parsed?.isTransportConfirmation !== 'boolean') return null;

    const clean: ParsedTransportConfirmation = { isTransportConfirmation: parsed.isTransportConfirmation };

    // Everything below is checked back against the message itself. A model given
    // a message it cannot read - a bare media link, a stray notification - tends
    // to answer with the worked example from this very prompt rather than admit
    // there is nothing there, and a lorry number that was never written is worse
    // than no booking at all: it files a trip that does not exist and hands its
    // driver to the next dispatch on that number.
    const textAlnum = text.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const textDigits = text.replace(/\D/g, '');

    if (parsed.messageDate?.toString().trim()) clean.messageDate = parsed.messageDate.toString().trim();
    if (parsed.fromPlace?.toString().trim()) clean.fromPlace = parsed.fromPlace.toString().trim();
    if (parsed.toPlace?.toString().trim()) clean.toPlace = parsed.toPlace.toString().trim();
    if (typeof parsed.tonnageKg === 'number' && parsed.tonnageKg > 0) clean.tonnageKg = Math.round(parsed.tonnageKg);
    if (parsed.lorryNumber?.toString().trim()) {
      const lorry = parsed.lorryNumber.toString().replace(/[^A-Za-z0-9]/g, '').toUpperCase();
      // The message spells it "AP 39 T 8217", we spell it "AP39T8217" - compare
      // both with the punctuation taken out. A number that is nowhere in the
      // text was invented, and that is enough to throw the whole read away.
      if (lorry && !textAlnum.includes(lorry)) return null;
      clean.lorryNumber = lorry;
    }
    if (parsed.driverName?.toString().trim()) {
      const name = parsed.driverName.toString().trim();
      if (new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(text)) clean.driverName = name;
    }
    const phone = parsed.driverPhone?.toString().replace(/\D/g, '') ?? '';
    if (phone.length >= 10 && textDigits.includes(phone.slice(-10))) clean.driverPhone = phone.slice(-10);

    // Nothing of the lorry survived the check above - there is no booking here.
    if (!clean.lorryNumber && !clean.driverPhone) return { isTransportConfirmation: false };

    // A booking is news about a lorry loading now. A date a season away came out
    // of some other number in the message (a phone, an amount, a file name), so
    // file the row dateless rather than at a year that never happened.
    if (clean.messageDate) {
      const d = new Date(`${clean.messageDate}T00:00:00`);
      const days = (d.getTime() - Date.now()) / 86_400_000;
      if (Number.isNaN(d.getTime()) || days < -45 || days > 120) delete clean.messageDate;
    }

    // Normalise freight to a WHOLE-LORRY total. Gemini's own basis call is only a
    // starting point - the magnitude check below is what actually decides, so a
    // misread of the message's wording can't multiply the freight by the tonnage.
    if (typeof parsed.freightAmount === 'number' && parsed.freightAmount > 0) {
      const written = parsed.freightAmount;
      const tonnes = clean.tonnageKg ? clean.tonnageKg / 1000 : 0;
      const saidPerTonne = parsed.freightBasis?.toString().trim().toUpperCase() === 'PER_TONNE';
      const basis: 'TOTAL' | 'PER_TONNE' =
        saidPerTonne && written < MAX_CREDIBLE_FREIGHT_PER_TONNE ? 'PER_TONNE' : 'TOTAL';
      clean.freightBasis = basis;
      // A per-tonne rate is only convertible when we also read the tonnage; without
      // it, leave the figure out rather than store a rate in a total's field.
      if (basis === 'TOTAL') clean.freightAmount = Math.round(written * 100) / 100;
      else if (tonnes > 0) clean.freightAmount = Math.round(written * tonnes * 100) / 100;
    }
    return clean;
  } catch {
    return null; // never let a parse failure break the webhook
  }
}

export type KataDocumentType = 'WEIGHBRIDGE_SLIP' | 'INVOICE' | 'EWAY_BILL' | 'LORRY_RECEIPT' | 'OTHER';

export interface ParsedBuyerKata {
  isBuyerKataSlip: boolean;
  /** What the model says the photo is. An invoice / e-way bill carries a lorry
   *  number and a weight too, which is why it was being filed as a kata. */
  documentType?: KataDocumentType;
  /** Deterministic check: the slip shows a gross AND a tare weight with
   *  gross > tare (net = gross − tare). Only these count as a kata. */
  hasThreeWeights: boolean;
  buyerKataKg?: number;
  grossWeightKg?: number;
  tareWeightKg?: number;
  lorryNumber?: string;
  buyerName?: string;
  date?: string; // ISO yyyy-mm-dd
  confidence?: 'HIGH' | 'MEDIUM' | 'LOW';
  rawResponse?: any;
}

const BUYER_KATA_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    documentType: {
      type: Type.STRING,
      enum: ['WEIGHBRIDGE_SLIP', 'INVOICE', 'EWAY_BILL', 'LORRY_RECEIPT', 'OTHER'],
    },
    isBuyerKataSlip: { type: Type.BOOLEAN },
    grossWeightKg: { type: Type.NUMBER },
    tareWeightKg: { type: Type.NUMBER },
    buyerKataKg: { type: Type.NUMBER },
    lorryNumber: { type: Type.STRING },
    buyerName: { type: Type.STRING },
    date: { type: Type.STRING },
    confidence: { type: Type.STRING },
  },
  required: ['documentType', 'isBuyerKataSlip'],
};

/** Waits before each kata OCR attempt (first is immediate). */
export const KATA_OCR_RETRY_DELAYS_MS = [0, 2_000, 6_000];

const KATA_DOC_TYPES: KataDocumentType[] = ['WEIGHBRIDGE_SLIP', 'INVOICE', 'EWAY_BILL', 'LORRY_RECEIPT', 'OTHER'];

/**
 * Send a driver's buyer-weighbridge slip photo (or PDF) to Gemini to extract
 * the delivered net weight, lorry number, and counterparty.
 * Returns null if unparseable or not a weighbridge slip.
 */
export async function parseBuyerKataImage(
  buffer: Buffer,
  mimeType: string = 'image/jpeg'
): Promise<ParsedBuyerKata | null> {
  if (!process.env.GEMINI_API_KEY) return null;
  try {
    const ai = getClient();
    const prompt = `You are reading a photograph sent by a truck driver of a weighbridge slip ("kata slip") from an unloading/delivery location in India.
Transporters often send several photos at once: weighbridge slips mixed with tax invoices, e-way bills and lorry receipts. First classify the document:
- documentType "WEIGHBRIDGE_SLIP": a weighbridge / kata ticket that prints a GROSS (first / loaded) weight, a TARE (second / empty) weight and a NET weight, usually with weighing date/time and an RST / serial number. ALL THREE weights are on it.
- documentType "INVOICE": a tax invoice / bill (GSTIN, HSN, rate, amount, taxable value, CGST/SGST/IGST, "Tax Invoice"). It may show a quantity or a single weight and a vehicle number - it is still NOT a weighbridge slip.
- documentType "EWAY_BILL": an e-way bill (EWB number, "e-Way Bill", Part-A / Part-B).
- documentType "LORRY_RECEIPT": a transporter LR / bilty / consignment note.
- documentType "OTHER": anything else.
isBuyerKataSlip is true ONLY for WEIGHBRIDGE_SLIP. For any other type, set isBuyerKataSlip false and do NOT fill grossWeightKg / tareWeightKg / buyerKataKg.

Weighbridge slip rules:
- Weighbridge slips show GROSS weight (First Wt / loaded), TARE weight (Second Wt / empty), and NET weight in kg.
- The GROSS weight is the LARGEST of those numbers (loaded vehicle).
- The TARE weight is the empty vehicle weight.
- ARITHMETIC LAW OF WEIGHBRIDGES: NET weight = GROSS − TARE.
- Compute calculatedNet = GROSS − TARE.
- In India, weighbridges frequently use 9-pin dot-matrix printers where digits like 8 and 6, or 2 and 4, can look easily confusable. If the printed Net weight appears to differ from (GROSS − TARE), (GROSS − TARE) is ALWAYS the true Net weight. Set buyerKataKg to calculatedNet.
- If only two weight numbers are present, NET = larger − smaller.
- If weights are given in Tonnes / MT / Quintals, convert to KILOGRAMS (1 tonne = 1000 kg, 1 quintal = 100 kg) and round to the nearest whole integer.
- Only report a weight you can actually see printed. Never invent a tare weight from a single number.
- lorryNumber: the vehicle registration number printed on the slip (field "VEHICLE NO", "Vehicle", "Truck No" etc., e.g. "TS16UB4567", "GJ18BW5075"). Read it carefully character by character; it is the key used to find the trip. Strip spaces/dashes and uppercase it. Photos may be rotated 90 degrees - read in the correct orientation.
- buyerName: the name of the company, factory, mill or weighbridge printed on the slip or invoice if legible.
- date: the weighing date in ISO yyyy-mm-dd format. In India dates are DD/MM/YYYY.
- confidence: "HIGH" if numbers and vehicle are clear, "MEDIUM" if partially blurry, "LOW" if difficult to read.

Return JSON matching the schema.`;

    // Retry transient failures (rate limit / overload / network): a burst of
    // slips from one transporter arrives within seconds, and a single failed
    // call used to drop the slip as "not a kata" without a word in the logs.
    let response: Awaited<ReturnType<typeof ai.models.generateContent>> | undefined;
    for (let attempt = 0; attempt < KATA_OCR_RETRY_DELAYS_MS.length; attempt++) {
      if (KATA_OCR_RETRY_DELAYS_MS[attempt] > 0) {
        await new Promise((r) => setTimeout(r, KATA_OCR_RETRY_DELAYS_MS[attempt]));
      }
      try {
        response = await ai.models.generateContent({
          model: 'gemini-2.5-flash',
          contents: [
            {
              role: 'user',
              parts: [
                { text: prompt },
                { inlineData: { mimeType, data: buffer.toString('base64') } },
              ],
            },
          ],
          config: {
            responseMimeType: 'application/json',
            responseSchema: BUYER_KATA_SCHEMA,
            temperature: 0.0,
          },
        });
        break;
      } catch (err) {
        logger.warn(`[gemini] kata OCR attempt ${attempt + 1} failed (${mimeType}, ${buffer.length} bytes): ${(err as Error)?.message}`);
      }
    }
    if (!response) {
      logger.error('[gemini] kata OCR gave up after retries');
      return null;
    }

    const out = response.text;
    if (!out) return null;
    const parsed = JSON.parse(out);
    if (typeof parsed?.isBuyerKataSlip !== 'boolean') return null;

    const clean: ParsedBuyerKata = {
      isBuyerKataSlip: parsed.isBuyerKataSlip,
      hasThreeWeights: false,
      rawResponse: parsed,
    };
    if (KATA_DOC_TYPES.includes(parsed.documentType)) {
      clean.documentType = parsed.documentType;
    }

    if (typeof parsed.grossWeightKg === 'number' && parsed.grossWeightKg > 0) {
      clean.grossWeightKg = Math.round(parsed.grossWeightKg);
    }
    if (typeof parsed.tareWeightKg === 'number' && parsed.tareWeightKg > 0) {
      clean.tareWeightKg = Math.round(parsed.tareWeightKg);
    }

    // Mathematical validation: on a weighbridge slip, Net is definitionally Gross - Tare.
    // If dot-matrix OCR misread a digit (e.g. 8 vs 6), Gross - Tare takes precedence.
    const gross = clean.grossWeightKg;
    const tare = clean.tareWeightKg;
    const mathNet = gross && tare && gross > tare ? Math.round(gross - tare) : undefined;
    clean.hasThreeWeights = mathNet !== undefined;

    if (typeof parsed.buyerKataKg === 'number' && parsed.buyerKataKg > 0) {
      const parsedNet = Math.round(parsed.buyerKataKg);
      clean.buyerKataKg = mathNet ?? parsedNet;
    } else if (mathNet) {
      clean.buyerKataKg = mathNet;
    }
    if (parsed.lorryNumber?.toString().trim()) {
      clean.lorryNumber = parsed.lorryNumber.toString().replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    }
    if (parsed.buyerName?.toString().trim()) {
      clean.buyerName = parsed.buyerName.toString().trim();
    }
    if (parsed.date?.toString().trim()) {
      clean.date = parsed.date.toString().trim();
    }
    if (parsed.confidence === 'HIGH' || parsed.confidence === 'MEDIUM' || parsed.confidence === 'LOW') {
      clean.confidence = parsed.confidence;
    }

    return clean;
  } catch (err) {
    logger.error(`[gemini] kata OCR response unusable: ${(err as Error)?.message}`);
    return null;
  }
}

const WISH_CATEGORY_CONTEXT: Record<string, string> = {
  HINDU: 'This message is going only to recipients from the Hindu community, so it is fine to reference Hindu customs/imagery for this occasion.',
  MUSLIM: 'This message is going only to recipients from the Muslim community, so it is fine to reference Islamic customs/imagery for this occasion.',
  CHRISTIAN: 'This message is going only to recipients from the Christian community, so it is fine to reference Christian customs/imagery for this occasion.',
  OTHER: 'Keep the wording respectful and not tied to any one specific religious community.',
};

const WISH_MESSAGE_SCHEMA = {
  type: Type.OBJECT,
  properties: { message: { type: Type.STRING } },
  required: ['message'],
};

/**
 * Draft a short WhatsApp-ready wish for `occasion` (e.g. "Diwali",
 * "Independence Day"), signed as RVP Industries. `category` narrows the
 * wording for a religion-targeted send (undefined/null = a general occasion
 * sent to everyone, so the wording stays neutral).
 *
 * Returns a single paragraph, no newlines/markdown/emoji-heavy formatting and
 * no closing signature - the WhatsApp template itself already wraps the
 * greeting and "RVP Industries" sign-off (see docs/whatsapp-wishes-template.md),
 * so a signature here would print twice.
 */
export async function generateWishMessage(
  occasion: string,
  category?: 'HINDU' | 'MUSLIM' | 'CHRISTIAN' | 'OTHER' | null
): Promise<string> {
  const ai = getClient();
  const contextLine = category ? WISH_CATEGORY_CONTEXT[category] : 'This message is going to everyone - suppliers, buyers, drivers and staff - so keep it inclusive and not tied to any one religion.';
  const prompt = `Write a short, warm WhatsApp greeting for the occasion "${occasion}", sent on behalf of an agro/tamarind-processing business called RVP Industries to its business contacts (suppliers, buyers, transport drivers).
${contextLine}
Rules:
- ONE short paragraph, 2-3 sentences, under 300 characters.
- Warm and genuine, not salesy - this is a relationship gesture, not a promotion.
- Do NOT include a greeting like "Dear ..." or a name placeholder - that is added separately.
- Do NOT sign off with "RVP Industries" or any business name - that is added separately.
- Do NOT use markdown formatting or line breaks - plain text only.
- A couple of tasteful emoji are fine, but do not overdo it.
Return the message as JSON.`;

  let response;
  let lastErr: Error | unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      response = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        config: { responseMimeType: 'application/json', responseSchema: WISH_MESSAGE_SCHEMA },
      });
      break;
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if ((msg.includes('429') || msg.includes('503') || msg.includes('Too Many Requests')) && attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
        continue;
      }
      throw new HttpError(502, `Gemini could not draft the wish message: ${msg}`);
    }
  }
  if (!response?.text) {
    const msg = lastErr instanceof Error ? lastErr.message : 'empty response';
    throw new HttpError(502, `Gemini could not draft the wish message: ${msg}`);
  }
  let parsed: any;
  try {
    parsed = JSON.parse(response.text);
  } catch {
    throw new HttpError(502, 'Gemini returned an unreadable wish message');
  }
  const message = parsed?.message?.toString().replace(/\r\n|\r|\n/g, ' ').trim();
  if (!message) throw new HttpError(502, 'Gemini returned an empty wish message');
  return message;
}

/** A Gemini-generated image, ready to upload. */
export interface GeneratedImage {
  buffer: Buffer;
  mimeType: string;
}

/**
 * Generate a festive graphic for `occasion`, branded "RVP Industries", via
 * Gemini's native image generation (gemini-2.5-flash-image). Returns the raw
 * image bytes - the caller is responsible for uploading them somewhere
 * public, since a WhatsApp template's media header needs a fetchable URL,
 * not inline bytes.
 */
export async function generateWishImage(
  occasion: string,
  category?: 'HINDU' | 'MUSLIM' | 'CHRISTIAN' | 'OTHER' | null
): Promise<GeneratedImage> {
  const ai = getClient();
  const contextLine = category ? WISH_CATEGORY_CONTEXT[category] : 'Keep the imagery generic/festive rather than tied to one specific religion.';
  const prompt = `Create a warm, professional festive greeting graphic for the occasion "${occasion}", for an agro/tamarind-processing business called "RVP Industries".
${contextLine}
- Prominently and legibly include the text "RVP Industries" somewhere in the image, styled like a business greeting card/banner.
- Square or portrait orientation, suitable for sharing on WhatsApp.
- Tasteful, festive, professional - not cluttered, no placeholder or gibberish text elsewhere in the image.`;

  let response;
  let lastErr: Error | unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      response = await ai.models.generateContent({
        model: 'gemini-2.5-flash-image',
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
      });
      break;
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if ((msg.includes('429') || msg.includes('503') || msg.includes('Too Many Requests')) && attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
        continue;
      }
      throw new HttpError(502, `Gemini could not generate the wish image: ${msg}`);
    }
  }
  if (!response) {
    const msg = lastErr instanceof Error ? lastErr.message : 'empty response';
    throw new HttpError(502, `Gemini could not generate the wish image: ${msg}`);
  }

  const parts = response.candidates?.[0]?.content?.parts ?? [];
  const imagePart = parts.find((p) => p.inlineData?.data);
  if (!imagePart?.inlineData?.data) {
    throw new HttpError(502, 'Gemini did not return an image for this occasion');
  }
  return {
    buffer: Buffer.from(imagePart.inlineData.data, 'base64'),
    mimeType: imagePart.inlineData.mimeType || 'image/png',
  };
}


/**
 * Turn the week's market facts (already calculated by the ERP) into a short
 * plain-language summary for the owners' WhatsApp. Gemini only rewords: every
 * number must come from `facts`, and it is told not to invent any or to give
 * trading advice. One paragraph, no line breaks (it rides in a template
 * variable). Throws HttpError on failure - the caller falls back to the facts.
 */
export async function generateMarketDigest(facts: string): Promise<string> {
  const ai = getClient();
  const prompt = `You write the Monday market summary for RVP Industries, a tamarind-seed processing mill. They buy black seed and sell white pappu (ex-factory price) and husk.
Here are this week's facts, calculated by their ERP:
${facts}
Rules:
- ONE plain-text paragraph, under 650 characters, no line breaks, no markdown, no greeting or sign-off.
- Use ONLY the numbers above, written exactly as given (₹ amounts, %). Never invent, estimate or round differently.
- Order: what prices did this week, what that did to the crushing margin, the stock/holding picture, contract exposure if any, then the forecast with its accuracy caveat.
- Neutral and factual. Do not tell them to buy, sell or hold.`;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await ai.models.generateContent({ model: 'gemini-2.5-flash', contents: [{ role: 'user', parts: [{ text: prompt }] }] });
      const text = response.text?.replace(/\s*\n+\s*/g, ' ').trim();
      if (text) return text;
      lastErr = new Error('empty response');
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if ((msg.includes('429') || msg.includes('503')) && attempt < 3) {
        await new Promise((r) => setTimeout(r, attempt * 2000));
        continue;
      }
      break;
    }
  }
  throw new HttpError(502, `Gemini could not write the market summary: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
}

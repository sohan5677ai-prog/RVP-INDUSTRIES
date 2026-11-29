/**
 * The editable wording of an unfixed-price purchase contract.
 *
 * Every clause body and schedule line may carry {placeholders}; they are filled
 * from the contract when the PDF is rendered, so a clause edited once (or saved
 * as the house template) stays correct when the rate, deadline or advance %
 * change later. Unknown placeholders are left as typed.
 *
 * Precedence: the contract's own wording → the company template saved from the
 * dialog → the built-in standard terms below.
 */

export interface ContractClause {
  title: string;
  body: string;
}

export interface ContractSchedule {
  commodity: string;
  weighment: string;
  gst: string;
  brokerage: string;
  jurisdiction: string;
}

/** Placeholders the wording may use, with what each becomes. Shown in the editor. */
export const CONTRACT_PLACEHOLDERS: { key: string; meaning: string }[] = [
  { key: 'party', meaning: 'Seller’s name' },
  { key: 'company', meaning: 'Your company name' },
  { key: 'qty', meaning: 'Agreed quantity, e.g. 500.000 MT' },
  { key: 'rate', meaning: 'Contract rate, e.g. ₹ 27.05' },
  { key: 'rateName', meaning: '“base rate” or “delivery rate”' },
  { key: 'basis', meaning: 'Price basis sentence (base / delivery)' },
  { key: 'dealDate', meaning: 'Contract date' },
  { key: 'deadline', meaning: 'Price-fix deadline' },
  { key: 'advanceLimit', meaning: '“80% of the value at the base rate” or a fixed “₹ 1,00,00,000”' },
  { key: 'advancePct', meaning: 'Advance %, e.g. 80 (a fixed amount as its % of the value)' },
  { key: 'heldPct', meaning: 'Held-back %, e.g. 20' },
  { key: 'jurisdiction', meaning: 'Courts named in the schedule' },
  { key: 'freightTerms', meaning: 'Freight & risk sentence for the basis' },
];

export const DEFAULT_SCHEDULE: ContractSchedule = {
  commodity: 'Black tamarind seed - sound, dry, clean and of fair merchantable quality',
  weighment: 'Net weight on the Buyer’s weighbridge (RVP Kata) at the factory',
  gst: 'As applicable on each tax invoice (black tamarind seed @ 5% where the Seller is registered)',
  brokerage: 'Nil - no brokerage or commission is payable on this contract',
  jurisdiction: 'Chittoor, Andhra Pradesh',
};

export const DEFAULT_TERMS: ContractClause[] = [
  {
    title: 'Quality',
    body:
      'The Seller shall supply black tamarind seed that is sound, dry, clean, free from moisture damage, fungus, '
      + 'foreign matter and admixture, and of fair merchantable quality. Each lorry is inspected on arrival; quality '
      + 'deductions, if any, are made at the time of weight verification in accordance with the Buyer’s standard '
      + 'assessment and are final for that lorry.',
  },
  {
    title: 'Quantity and weighment',
    body:
      'The quantity for invoicing, payment and price fixation is the net weight recorded on the Buyer’s weighbridge '
      + '(RVP Kata) at the factory. Delivery of more or less than the agreed quantity of {qty} is settled on the '
      + 'quantity actually received; there is no penalty for a short or excess delivery.',
  },
  {
    title: 'Price - {rateName} and fixation',
    body:
      'Each delivery is invoiced provisionally at the {rateName} of {rate} per kg. The final price shall be fixed by the '
      + 'Seller, by mutual agreement with the Buyer, on any working day up to and including {deadline}, at the '
      + 'prevailing market rate on that day. The fixed price applies to the entire quantity delivered under this '
      + 'contract; fixation of a part of the quantity is not permitted.',
  },
  {
    title: 'Floor price',
    body:
      'Under no circumstances shall the final price be lower than the {rateName}. Should the market rate on the date '
      + 'of fixation be below the {rateName}, the contract shall be settled at the {rateName}.',
  },
  {
    title: 'Price fixation procedure',
    body:
      'Fixation may be requested only after the Buyer has recorded the delivery under this contract as complete. The '
      + 'request shall be made in writing or on WhatsApp and becomes binding once confirmed by the Buyer. On '
      + 'confirmation the Buyer issues a statement of the fixed rate, quantity, total value, amount paid and balance.',
  },
  {
    title: 'Fixation at the deadline',
    body:
      'If the price has not been fixed by {deadline}, the contract shall stand fixed at the market rate prevailing on '
      + 'that date, as mutually agreed or, failing agreement, as determined in good faith by the Buyer with reference '
      + 'to prevailing market quotations - subject always to the floor price.',
  },
  {
    title: 'Payment',
    body:
      'Before fixation the Buyer may pay up to {advanceLimit}, as advances or against '
      + 'individual deliveries, at its discretion. The rest is held back until fixation. On fixation '
      + 'the balance - the delivered quantity at the fixed rate, plus applicable GST, less all payments made - becomes '
      + 'payable forthwith. Should payments made exceed the final value, the excess shall be refunded by the Seller.',
  },
  {
    title: 'No interest',
    body:
      'This is a price arrangement only. No interest, carrying charge or compensation of any kind is payable by either '
      + 'party on the amount held back or on any advance paid.',
  },
  {
    title: 'Taxes and invoicing',
    body:
      'The Seller shall issue a tax invoice for each delivery at the {rateName} and, on fixation, a supplementary '
      + 'invoice for the price difference on the quantity delivered, with GST as applicable. TDS / TCS shall be dealt '
      + 'with as required by law. Input tax credit is subject to the Seller filing the corresponding returns.',
  },
  { title: 'Delivery, freight and risk', body: '{freightTerms}' },
  {
    title: 'Brokerage',
    body: 'No brokerage, commission or intermediary fee is payable by the Buyer in respect of this contract.',
  },
  {
    title: 'Force majeure',
    body:
      'Neither party is liable for delay or failure caused by events beyond its reasonable control, including natural '
      + 'calamity, strike, transport disruption or government order, provided the other party is notified promptly. '
      + 'The price-fix deadline is not extended by such an event unless agreed in writing.',
  },
  {
    title: 'Disputes and jurisdiction',
    body:
      'Any dispute arising out of this contract shall first be settled amicably between the parties. Failing that, it '
      + 'shall be subject to the exclusive jurisdiction of the courts at {jurisdiction}. This contract is governed by '
      + 'the laws of India.',
  },
  {
    title: 'Entire agreement',
    body:
      'This document records the entire agreement between the parties for this transaction. Any change must be agreed '
      + 'in writing (including by WhatsApp from the registered numbers) and confirmed by the Buyer. A '
      + 'computer-generated copy of this contract bearing the Buyer’s seal is valid.',
  },
];

const FREIGHT_TERMS = {
  BASE:
    'The rate is ex-Seller’s premises. The Buyer arranges and bears the freight from the Seller’s premises to the '
    + 'Buyer’s factory. Risk passes to the Buyer on loading, title on payment of the provisional invoice.',
  DELIVERY:
    'The rate is delivered at the Buyer’s factory and includes freight. The Seller bears the risk of the goods in '
    + 'transit; risk passes to the Buyer on unloading and weighment at the factory.',
} as const;

const BASIS = {
  BASE: 'Ex-Seller’s premises (Base) - freight to the Buyer’s factory borne by the Buyer',
  DELIVERY: 'Delivered at the Buyer’s factory (Delivery) - freight included in the rate',
} as const;

/** Clean a client-supplied clause list; null when absent or empty. */
export function parseTerms(v: unknown): ContractClause[] | null {
  if (!Array.isArray(v)) return null;
  const out = v
    .filter((c): c is { title?: unknown; body?: unknown } => !!c && typeof c === 'object')
    .map((c) => ({ title: String(c.title ?? '').trim(), body: String(c.body ?? '').trim() }))
    .filter((c) => c.title || c.body);
  return out.length ? out : null;
}

export function parseSchedule(v: unknown): ContractSchedule | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const pick = (k: keyof ContractSchedule) => (typeof o[k] === 'string' ? (o[k] as string).trim() : '') || DEFAULT_SCHEDULE[k];
  return {
    commodity: pick('commodity'),
    weighment: pick('weighment'),
    gst: pick('gst'),
    brokerage: pick('brokerage'),
    jurisdiction: pick('jurisdiction'),
  };
}

export interface TermsVars {
  party: string;
  company: string;
  qty: string;
  rate: string;
  priceType: 'BASE' | 'DELIVERY';
  dealDate: string;
  deadline: string;
  advancePct: number;
  /** Fixed rupee advance limit, when the contract uses one instead of the %. */
  advanceAmount?: number | null;
  jurisdiction: string;
}

/** Fill {placeholders}. Unknown keys are left exactly as typed. */
export function fillPlaceholders(text: string, v: TermsVars): string {
  const map: Record<string, string> = {
    party: v.party,
    company: v.company,
    qty: v.qty,
    rate: v.rate,
    rateName: v.priceType === 'BASE' ? 'base rate' : 'delivery rate',
    basis: BASIS[v.priceType],
    dealDate: v.dealDate,
    deadline: v.deadline,
    advanceLimit: v.advanceAmount != null && v.advanceAmount > 0
      ? `₹ ${v.advanceAmount.toLocaleString('en-IN', { maximumFractionDigits: 2 })} in all`
      : `${v.advancePct}% of the value at the ${v.priceType === 'BASE' ? 'base rate' : 'delivery rate'}`,
    advancePct: String(v.advancePct),
    heldPct: String(Math.round((100 - v.advancePct) * 100) / 100),
    jurisdiction: v.jurisdiction,
    freightTerms: FREIGHT_TERMS[v.priceType],
  };
  return text.replace(/\{(\w+)\}/g, (m, k: string) => (k in map ? map[k] : m));
}

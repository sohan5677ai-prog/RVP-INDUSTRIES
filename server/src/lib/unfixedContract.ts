/**
 * Unfixed-price black-seed contracts - the pure maths.
 *
 * The deal: an agreed quantity at a BASE rate. Lorries arrive and are billed
 * at that base rate through the normal verification chain. Later the party
 * fixes the price (any day up to the deadline, or the market rate ON the
 * deadline). The final rate is never below base, and it re-prices the WHOLE
 * arrived quantity (RVP kata net) - the held-back advance share is only a
 * payment split, not a quantity split.
 *
 * The price difference is computed per lorry against the rate that lorry was
 * actually billed at, not against the contract's base rate. PurchaseOrder
 * prices carry 2 decimals while the contract's base rate carries 4, so a
 * 27.0405 deal bills its lorries at 27.04 - measuring the uplift from each
 * lorry's billed rate collects that half-paisa too, and the party ends up paid
 * exactly netKg x finalRate.
 */

export const UNFIXED_GST_PCT = 5;

const round2 = (n: number) => Math.round(n * 100) / 100;

/** One arrived, verified lorry of a contract. */
export interface UnfixedLorry {
  purchaseId: string;
  /** RVP kata net - the quantity the fixing re-prices. */
  netKg: number;
  /** Rate the lorry's bill was booked at (WeightVerification.pricePerKg). */
  billedRatePerKg: number;
  /** The lorry's booked payable (WeightVerification.totalAmount). */
  billedAmount: number;
  hasGst: boolean;
}

/** The final rate: whatever was agreed, but never below the base rate. */
export function finalRateFor(baseRate: number, quotedRate: number): number {
  return Math.max(baseRate, quotedRate);
}

export interface FixingFigures {
  finalRate: number;
  /** True when the quoted rate was under base and the floor applied. */
  floorApplied: boolean;
  netKg: number;
  /** Σ lorry bills already booked at base. */
  billedValue: number;
  /** Taxable price difference (netKg x finalRate − what each lorry was billed at). */
  upliftAmount: number;
  /** Suggested GST for the supplementary invoice - GST lorries only. */
  suggestedGst: number;
}

/** What fixing at `quotedRate` would book. */
export function computeFixing(lorries: UnfixedLorry[], baseRate: number, quotedRate: number): FixingFigures {
  const finalRate = finalRateFor(baseRate, quotedRate);
  let netKg = 0;
  let billedValue = 0;
  let uplift = 0;
  let gstBase = 0;
  for (const l of lorries) {
    netKg += l.netKg;
    billedValue += l.billedAmount;
    const diff = round2(l.netKg * (finalRate - l.billedRatePerKg));
    uplift += diff;
    if (l.hasGst) gstBase += diff;
  }
  return {
    finalRate,
    floorApplied: quotedRate < baseRate,
    netKg,
    billedValue: round2(billedValue),
    upliftAmount: round2(uplift),
    suggestedGst: round2((gstBase * UNFIXED_GST_PCT) / 100),
  };
}

/**
 * Most that may be paid before fixing without a warning. A fixed rupee limit,
 * when the contract has one, is exactly that. Otherwise the advance share of
 * the larger of the deal's agreed base value and what has actually been billed
 * (a lorry can bring more than agreed).
 */
export function advanceCap(args: {
  advancePct: number;
  advanceAmount?: number | null;
  agreedQtyKg: number;
  baseRate: number;
  billedValue: number;
}): number {
  if (args.advanceAmount != null && args.advanceAmount > 0) return round2(args.advanceAmount);
  const dealValue = args.agreedQtyKg * args.baseRate;
  return round2((Math.max(dealValue, args.billedValue) * args.advancePct) / 100);
}

/**
 * The advance as a share of the agreed deal value - the % itself, or what a
 * fixed amount works out to. Used for wording ("{advancePct}%") and display.
 */
export function effectiveAdvancePct(args: { advancePct: number; advanceAmount?: number | null; agreedQtyKg: number; baseRate: number }): number {
  if (args.advanceAmount != null && args.advanceAmount > 0) {
    const dealValue = args.agreedQtyKg * args.baseRate;
    return dealValue > 0 ? round2(Math.min(100, (args.advanceAmount / dealValue) * 100)) : 100;
  }
  return args.advancePct;
}

/**
 * "If the party fixed today" - the extra over what is already billed, at a
 * given market rate. Never negative: the floor means a falling market costs
 * nothing extra.
 */
export function exposureAt(lorries: UnfixedLorry[], baseRate: number, marketRate: number): number {
  return Math.max(0, computeFixing(lorries, baseRate, marketRate).upliftAmount);
}

/** Days from `from` to `to`, by IST calendar date (deadline day itself = 0). */
export function daysUntil(to: Date, from: Date = new Date()): number {
  const IST = 5.5 * 60 * 60 * 1000;
  const day = (d: Date) => Math.floor((d.getTime() + IST) / 86_400_000);
  return day(to) - day(from);
}

/** IST calendar date (yyyy-mm-dd) of an instant. */
export const istDay = (d: Date) => new Date(d.getTime() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);

/**
 * Why a contract past its deadline cannot be fixed automatically, or null when
 * it can. The deal says: no fix by the deadline → the market rate ON the
 * deadline day, which is that day's row in the market-rate history (it can be
 * entered late - the sweep picks it up the next night).
 */
export function autoFixBlocker(
  c: { status: string; fixDeadline: Date },
  deadlineDayRate: number | null,
  now = new Date()
): string | null {
  if (c.status === 'FIXED') return null;
  if (daysUntil(c.fixDeadline, now) >= 0) return null; // deadline day not over yet
  if (c.status !== 'DELIVERY_COMPLETE') return 'Mark delivery complete, then fix it at the deadline market rate.';
  if (deadlineDayRate == null || !(deadlineDayRate > 0)) {
    return `No market rate is recorded for the deadline day (${istDay(c.fixDeadline)}). Add it to the rate history and it fixes tonight, or fix it by hand.`;
  }
  return null;
}

/**
 * Which contract an on-account payment (party only, no lorry, no contract
 * chosen) belongs to. Only when it is unambiguous: exactly one of the party's
 * contracts still wants money and had been struck by the payment date, and the
 * party has no regular (off-contract) PO since that deal. Otherwise null - the
 * payment stays on the party's account.
 */
export function onAccountContractId(args: {
  paymentDate: Date;
  contracts: { id: string; dealDate: Date; settled: boolean }[];
  /** PO dates of the party's live POs that are on no contract. */
  regularPoDates: Date[];
}): string | null {
  const open = args.contracts.filter((c) => !c.settled && istDay(c.dealDate) <= istDay(args.paymentDate));
  if (open.length !== 1) return null;
  const since = istDay(open[0].dealDate);
  return args.regularPoDates.some((d) => istDay(d) >= since) ? null : open[0].id;
}

export type BillStatus = 'FILED' | 'FILED_2A' | 'IN_2A_NOT_FILED' | 'MISSING' | 'NOT_DUE' | 'NOT_CHECKED' | 'NO_GSTIN';
export type BillFlag = 'VALUE_MISMATCH' | 'TAX_MISMATCH' | 'INVOICE_NO_DIFFERS' | 'SPLIT_INVOICE' | 'GSTIN_DIFFERS' | 'LATER_PERIOD' | 'ITC_NOT_AVAILABLE';

export interface GstBill {
  stockInId: string;
  partyId: string;
  partyName: string;
  partyGstin: string | null;
  partyPhone: string | null;
  poNumber: string | null;
  invoiceNumber: string;
  invoiceDate: string;
  period: string;
  gstr1Due: string;
  taxable: number;
  gst: number;
  total: number;
  status: BillStatus;
  flags: BillFlag[];
  matched?: { source: '2B' | '2A'; period: string; invoiceNumber: string; gstin: string; taxable: number; gst: number; filingDate: string | null };
  held: boolean;
  unpaid: number;
  paidStatus: 'PAID' | 'PART' | 'UNPAID' | 'NOT_VERIFIED';
  ageDays: number;
  itcAtRisk: number;
  ageStatus: 'OK' | 'WARN' | 'OVER_180' | null;
  reminders: number;
  lastReminderAt: string | null;
}

export interface Unbooked {
  id: string;
  period: string;
  gstin: string;
  supplierName: string | null;
  invoiceNumber: string;
  invoiceDate: string;
  taxable: number;
  gst: number;
  /** What the bill is, when someone has said (machinery, expense, blocked, seed). */
  tag?: { category: string; note: string | null; taggedBy: string | null; updatedAt: string } | null;
}

export interface Summary {
  totalBills: number;
  totalGst: number;
  filed: { count: number; gst: number };
  missing: { count: number; gst: number };
  notDue: { count: number; gst: number };
  notChecked: { count: number; gst: number };
  noGstin: { count: number; gst: number; parties: string[] };
  mismatches: { count: number; unbooked: number; tagged?: number };
  holdback: { parties: number; amount: number };
  itcAge: { warn: number; over180: number; atRisk: number };
  periods2b: string[];
  periods2a: string[];
}

export interface HubConfig {
  mode: 'SANDBOX' | 'LIVE';
  portalUsername: string | null;
  sandboxGstin: string;
  sandboxUsername: string;
  auto2bEnabled: boolean;
  auto2aEnabled: boolean;
  chaserEnabled: boolean;
  chaserIntervalDays: number;
  holdbackEnabled: boolean;
  holdbackMode: 'OVERDUE' | 'ALL';
  itcAgeWarnDays: number;
  liveCallCap: number;
  gstr1AlertEnabled: boolean;
  autoGstr1Enabled: boolean;
  buyerGuardEnabled: boolean;
  buyerRecheckDays: number;
  cashAlertEnabled: boolean;
  noticeAlertEnabled: boolean;
}

export interface ApiCall {
  id: string;
  createdAt: string;
  action: string;
  mode: string;
  period: string | null;
  target: string | null;
  ok: boolean;
  error: string | null;
  userName: string | null;
}

export interface HubStatus {
  config: HubConfig;
  session: { active: boolean; mode: 'SANDBOX' | 'LIVE'; expiresAt: string | null; otpRequestedAt: string | null; autoRenew?: boolean };
  company: { gstin: string | null; aspSet: boolean };
  credits: { liveThisMonth: number; renewalsThisMonth?: number; totalCalls: number };
  recentCalls: ApiCall[];
  suggestedPeriod: string;
}

// ── Phase B: sales side ─────────────────────────────────────────────────────

export type SaleDocKind = 'INV' | 'CN' | 'DN';
export type Gstr1Section = 'B2B' | 'CDNR' | 'B2C' | 'NIL';
export type SaleDocStatus = 'ON_PORTAL' | 'NOT_ON_PORTAL' | 'AUTO_EXPECTED' | 'MANUAL_ENTRY' | 'OTHER_TABLE';
export type SaleFlag =
  | 'NO_IRN'
  | 'IRN_CANCELLED'
  | 'BAD_GSTIN'
  | 'GSTIN_TYPO'
  | 'GST_RATE'
  | 'VALUE_DIFFERS'
  | 'TAX_DIFFERS'
  | 'GSTIN_DIFFERS'
  | 'DATE_DIFFERS'
  | 'BUYER_NOT_ACTIVE';

export interface PortalSaleDoc {
  kind: SaleDocKind;
  ctin: string;
  number: string;
  date: string | null;
  period: string;
  value: number;
  taxable: number;
  tax: number;
  irn: string | null;
  source: string | null;
  pulledAt: string;
}

export interface SaleDoc {
  id: string;
  kind: SaleDocKind;
  number: string;
  date: string;
  period: string;
  gstr1Due: string;
  series: string;
  partyId: string;
  partyName: string;
  gstin: string | null;
  product: string | null;
  taxable: number;
  gst: number;
  total: number;
  irnStatus: string | null;
  section: Gstr1Section;
  status: SaleDocStatus;
  flags: SaleFlag[];
  portal: PortalSaleDoc | null;
}

export interface SalesPeriodRow {
  period: string;
  due: string;
  pulled: { B2B: string | null; CDNR: string | null };
  docs: number;
  b2b: number;
  onPortal: number;
  notOnPortal: number;
  manual: number;
  flagged: number;
  extra: number;
  taxable: number;
  gst: number;
}

export interface SalesSummary {
  period: string | null;
  row: SalesPeriodRow | null;
  issues: number;
  noIrn: number;
  irnCancelled: number;
  badGstin: number;
  notOnPortal: number;
  manual: number;
  mismatched: number;
  extra: number;
  gaps: number;
}

export interface NumberingRow {
  series: string;
  fy: string;
  from: number;
  to: number;
  issued: number;
  voided: number[];
  gaps: number[];
}

export interface SalesResp {
  eInvoiceFrom: string | null;
  docs: SaleDoc[];
  extraOnPortal: (PortalSaleDoc & { reason: string })[];
  numbering: NumberingRow[];
  periods: SalesPeriodRow[];
  summary: SalesSummary;
}

export const SALE_STATUS_LABEL: Record<SaleDocStatus, string> = {
  ON_PORTAL: 'On portal',
  NOT_ON_PORTAL: 'Missing on portal',
  AUTO_EXPECTED: 'E-invoice (auto)',
  MANUAL_ENTRY: 'Type in GSTR-1',
  OTHER_TABLE: 'Total only',
};

export const SALE_STATUS_TONE: Record<SaleDocStatus, string> = {
  ON_PORTAL: 'bg-emerald-600/12 text-emerald-700 dark:text-emerald-400',
  NOT_ON_PORTAL: 'bg-rose-600/12 text-rose-700 dark:text-rose-400',
  AUTO_EXPECTED: 'bg-sky-600/12 text-sky-700 dark:text-sky-400',
  MANUAL_ENTRY: 'bg-amber-500/15 text-amber-700 dark:text-amber-400',
  OTHER_TABLE: 'bg-stone-500/12 text-stone-600 dark:text-stone-300',
};

export const SALE_FLAG_LABEL: Record<SaleFlag, string> = {
  NO_IRN: 'No e-invoice',
  IRN_CANCELLED: 'E-invoice cancelled',
  BAD_GSTIN: 'No/invalid buyer GSTIN',
  GSTIN_TYPO: 'GSTIN typing mistake',
  GST_RATE: 'Odd GST rate',
  VALUE_DIFFERS: 'Amount differs on portal',
  TAX_DIFFERS: 'GST differs on portal',
  GSTIN_DIFFERS: 'Different GSTIN on portal',
  DATE_DIFFERS: 'Different month on portal',
  BUYER_NOT_ACTIVE: 'Buyer GSTIN not active',
};

/** What to do about each problem, in plain words. */
export const SALE_FLAG_FIX: Record<SaleFlag, string> = {
  NO_IRN: 'E-invoicing had started, so this needed an IRN. Generate it now (same date) or add the invoice to GSTR-1 by hand.',
  IRN_CANCELLED: 'Its e-invoice was cancelled, so the portal removed it from GSTR-1, but the invoice is still live in the ERP. Re-issue the IRN or withdraw the invoice.',
  BAD_GSTIN: 'A registered (RVP series) invoice needs the buyer GSTIN. Add it in Parties, or it goes into GSTR-1 as an unregistered sale.',
  GSTIN_TYPO: 'The GSTIN fails its check digit: one character is wrong. Fix it in Parties.',
  GST_RATE: 'GST is not on a standard slab (5%, 12%, 18%) of the taxable value. Check the invoice.',
  VALUE_DIFFERS: 'Taxable value on the portal is not what the ERP billed. Amend it in GSTR-1.',
  TAX_DIFFERS: 'GST on the portal is not what the ERP billed. Amend it in GSTR-1.',
  GSTIN_DIFFERS: "The portal has this invoice under another GSTIN, so the right buyer won't get the credit.",
  DATE_DIFFERS: 'The portal shows it in a different month than the ERP.',
  BUYER_NOT_ACTIVE: "The buyer's GST registration is not active: they cannot claim this GST.",
};

export const STATUS_LABEL: Record<BillStatus, string> = {
  FILED: 'In 2B',
  FILED_2A: 'Filed (2A)',
  IN_2A_NOT_FILED: 'Saved, not filed',
  MISSING: 'Missing',
  NOT_DUE: 'Not due yet',
  NOT_CHECKED: 'Not checked',
  NO_GSTIN: 'No GSTIN',
};

export const STATUS_TONE: Record<BillStatus, string> = {
  FILED: 'bg-emerald-600/12 text-emerald-700 dark:text-emerald-400',
  FILED_2A: 'bg-emerald-600/12 text-emerald-700 dark:text-emerald-400',
  IN_2A_NOT_FILED: 'bg-orange-600/12 text-orange-700 dark:text-orange-400',
  MISSING: 'bg-rose-600/12 text-rose-700 dark:text-rose-400',
  NOT_DUE: 'bg-sky-600/12 text-sky-700 dark:text-sky-400',
  NOT_CHECKED: 'bg-stone-500/12 text-stone-600 dark:text-stone-300',
  NO_GSTIN: 'bg-amber-500/15 text-amber-700 dark:text-amber-400',
};

export const FLAG_LABEL: Record<BillFlag, string> = {
  VALUE_MISMATCH: 'Amount differs',
  TAX_MISMATCH: 'GST differs',
  INVOICE_NO_DIFFERS: 'Invoice no. typed differently',
  SPLIT_INVOICE: 'Billed as separate invoices',
  GSTIN_DIFFERS: 'Filed under another GSTIN',
  LATER_PERIOD: 'Filed in a later month',
  ITC_NOT_AVAILABLE: 'Credit blocked on portal',
};

export function periodLabel(p: string): string {
  if (!p || p.length !== 6) return p;
  const d = new Date(Number(p.slice(2)), Number(p.slice(0, 2)) - 1, 1);
  return d.toLocaleDateString('en-IN', { month: 'short', year: 'numeric' });
}

/** Last 12 months as MMYYYY, newest first. */
export function recentPeriods(n = 12): string[] {
  const out: string[] = [];
  const d = new Date();
  d.setDate(1);
  for (let i = 1; i <= n; i++) {
    const x = new Date(d.getFullYear(), d.getMonth() - i, 1);
    out.push(`${String(x.getMonth() + 1).padStart(2, '0')}${x.getFullYear()}`);
  }
  return out;
}

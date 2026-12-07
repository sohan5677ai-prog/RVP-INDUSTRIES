export type BillStatus = 'FILED' | 'FILED_2A' | 'IN_2A_NOT_FILED' | 'MISSING' | 'NOT_DUE' | 'NOT_CHECKED' | 'NO_GSTIN';
export type BillFlag = 'VALUE_MISMATCH' | 'TAX_MISMATCH' | 'INVOICE_NO_DIFFERS' | 'GSTIN_DIFFERS' | 'LATER_PERIOD' | 'ITC_NOT_AVAILABLE';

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
}

export interface Summary {
  totalBills: number;
  totalGst: number;
  filed: { count: number; gst: number };
  missing: { count: number; gst: number };
  notDue: { count: number; gst: number };
  notChecked: { count: number; gst: number };
  noGstin: { count: number; gst: number; parties: string[] };
  mismatches: { count: number; unbooked: number };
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
  session: { active: boolean; mode: 'SANDBOX' | 'LIVE'; expiresAt: string | null; otpRequestedAt: string | null };
  company: { gstin: string | null; aspSet: boolean };
  credits: { liveThisMonth: number; cap: number; totalCalls: number };
  recentCalls: ApiCall[];
  suggestedPeriod: string;
  summary: Summary;
}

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

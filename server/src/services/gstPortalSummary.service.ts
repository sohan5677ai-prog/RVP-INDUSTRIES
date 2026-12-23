import { prisma } from '../lib/prisma.js';
import { GstPortal, GstPortalError } from './gstPortal.service.js';
import { periodKey, previousPeriod } from './gstHub.service.js';
import { erpRange, latestPull, parse3b, periodsBetween, total, type Heads } from './gst3b.service.js';
import type { LedgerTxn, ParsedLedger } from './gstCompliance.service.js';

/**
 * GST Hub → 3B & Payment summary, from the GST portal instead of the books.
 *
 * Every filed GSTR-3B leaves its marks in the three portal ledgers:
 *  - liability ledger: Dr = tax declared in the return (one row for forward
 *    charge, one for reverse charge), keyed by the return's ARN;
 *  - credit ledger: Cr "ITC accrued" = table 4 credit claimed, Dr = credit
 *    used in the set-off, both carrying the return period;
 *  - cash ledger: Dr = tax paid in cash for a period, Cr = money deposited.
 * So the year's real figures (tax, credit, credit used, cash, credit carried
 * forward) come straight from the ledgers, to the rupee. The taxable value is
 * not in the ledgers; it comes from the filed 3B (RETSUM) when one was read.
 */

const r2 = (n: number) => Math.round(n * 100) / 100;
const zero = (): Heads => ({ igst: 0, cgst: 0, sgst: 0 });
const add = (a: Heads, b: Heads, sign = 1): Heads => ({ igst: r2(a.igst + sign * b.igst), cgst: r2(a.cgst + sign * b.cgst), sgst: r2(a.sgst + sign * b.sgst) });

const isRcm = (t: LedgerTxn) => /reverse charge/i.test(t.desc) && !/other than/i.test(t.desc);

/** ARN AA + state(2) + MM + YY + ... -> return period MMYYYY. */
export function periodFromArn(ref: string | null): string | null {
  const m = /^AA\d{2}(\d{2})(\d{2})/.exec(ref ?? '');
  if (!m || Number(m[1]) < 1 || Number(m[1]) > 12) return null;
  return `${m[1]}20${m[2]}`;
}

/**
 * Return period of a ledger entry. The liability ledger leaves ret_period
 * empty, so its rows are tied to the return through the ARN (the credit
 * ledger's "ITC accrued" row carries the same ARN and the period).
 */
export function ledgerPeriodResolver(itc: ParsedLedger | undefined) {
  const byRef = new Map<string, string>();
  for (const t of itc?.txns ?? []) if (t.refNo && t.period) byRef.set(t.refNo, t.period);
  return (t: LedgerTxn) => t.period ?? (t.refNo ? byRef.get(t.refNo) ?? periodFromArn(t.refNo) : null);
}

export interface PortalMonth {
  period: string;
  arn: string | null;
  filedOn: string | null;
  liability: Heads; // forward charge, table 3.1(a)
  rcm: Heads; // reverse charge, table 3.1(d)
  itcClaimed: Heads; // table 4 net credit
  itcUsed: Heads; // credit used in the set-off
  cashPaid: Heads;
  openingItc: Heads; // credit ledger balance before this return
  closingItc: Heads; // and after it
  taxable: number | null; // 3.1(a) taxable value, from the filed 3B
  exempt: number | null; // 3.1(c) nil/exempt outward value
}

export function buildPortalMonths(itc: ParsedLedger | undefined, tax: ParsedLedger | undefined, cash: ParsedLedger | undefined) {
  const periodOfTxn = ledgerPeriodResolver(itc);
  const months = new Map<string, PortalMonth>();
  const month = (p: string) => {
    let m = months.get(p);
    if (!m) {
      m = { period: p, arn: null, filedOn: null, liability: zero(), rcm: zero(), itcClaimed: zero(), itcUsed: zero(), cashPaid: zero(), openingItc: zero(), closingItc: zero(), taxable: null, exempt: null };
      months.set(p, m);
    }
    return m;
  };

  // Credit ledger, in order, with the running balance around each return.
  let bal: Heads = itc?.opening ?? zero();
  const seenOpen = new Set<string>();
  for (const t of itc?.txns ?? []) {
    const p = periodOfTxn(t);
    if (!p || /opening/i.test(t.desc)) continue;
    const m = month(p);
    if (!seenOpen.has(p)) {
      m.openingItc = bal;
      seenOpen.add(p);
    }
    if (t.type === 'Cr') {
      m.itcClaimed = add(m.itcClaimed, t.amount);
      bal = add(bal, t.amount);
      if (t.refNo?.startsWith('AA')) {
        m.arn = t.refNo;
        m.filedOn = t.date;
      }
    } else if (t.type === 'Dr') {
      m.itcUsed = add(m.itcUsed, t.amount);
      bal = add(bal, t.amount, -1);
    }
    m.closingItc = bal;
  }

  // Liability ledger: the Dr rows are the tax the return declared.
  for (const t of tax?.txns ?? []) {
    if (t.type !== 'Dr') continue;
    const p = periodOfTxn(t);
    if (!p) continue;
    const m = month(p);
    if (isRcm(t)) m.rcm = add(m.rcm, t.amount);
    else m.liability = add(m.liability, t.amount);
    if (!m.arn && t.refNo?.startsWith('AA')) {
      m.arn = t.refNo;
      m.filedOn = t.date;
    }
  }

  // Cash ledger: the Dr rows are tax paid in cash for a period.
  for (const t of cash?.txns ?? []) {
    if (t.type !== 'Dr') continue;
    const p = periodOfTxn(t);
    if (p) month(p).cashPaid = add(month(p).cashPaid, t.amount);
  }

  // A month seen only in the cash ledger (no credit row) keeps the balance it found.
  const sorted = [...months.values()].sort((a, b) => periodKey(a.period) - periodKey(b.period));
  let carry: Heads | null = null;
  for (const m of sorted) {
    if (!seenOpen.has(m.period) && carry) {
      m.openingItc = carry;
      m.closingItc = carry;
    }
    carry = m.closingItc;
  }
  return sorted;
}

function fyPeriods(fy: string) {
  const y = Number(fy.slice(0, 4));
  return periodsBetween(`04${y}`, `03${y + 1}`);
}

const sumHeads = (rows: PortalMonth[], f: (m: PortalMonth) => Heads) => rows.reduce((a, m) => add(a, f(m)), zero());

export async function portalSummary(fy: string, period: string | null, now = new Date()) {
  const key = `04${fy.slice(0, 4)}`;
  const [cashPull, itcPull, taxPull] = await Promise.all([latestPull('LEDGER', 'CASH', key), latestPull('LEDGER', 'ITC', key), latestPull('LEDGER', 'TAX', key)]);
  const parsed = (p: typeof cashPull) => (p?.payload as any)?.parsed as ParsedLedger | undefined;
  const all = buildPortalMonths(parsed(itcPull), parsed(taxPull), parsed(cashPull));

  const inFy = new Set(fyPeriods(fy));
  const wanted = period ? [period] : fyPeriods(fy);
  const lastDue = previousPeriod(now);
  const filed = all.filter((m) => inFy.has(m.period) && wanted.includes(m.period) && m.arn);
  const notFiled = wanted.filter((p) => periodKey(p) <= periodKey(lastDue) && !filed.some((m) => m.period === p));

  // Taxable value: the filed 3B read after the return was filed.
  const retsums = filed.length
    ? await prisma.gstReturnPull.findMany({
        where: { returnType: 'GSTR3B', section: 'RETSUM', period: { in: filed.map((m) => m.period) } },
        orderBy: { createdAt: 'desc' },
        select: { period: true, createdAt: true, payload: true },
      })
    : [];
  for (const m of filed) {
    const r = retsums.find((x) => x.period === m.period && (!m.filedOn || x.createdAt >= new Date(m.filedOn)));
    if (!r) continue;
    const raw = (r.payload as any)?.raw;
    const p = (r.payload as any)?.parsed ?? parse3b(raw);
    m.taxable = p?.taxable ?? null;
    const nil = raw?.sup_details?.osup_nil_exmp;
    m.exempt = nil ? r2(Number(nil.txval || 0)) : null;
  }

  const first = filed[0];
  const last = filed[filed.length - 1];
  const liability = sumHeads(filed, (m) => m.liability);
  const rcm = sumHeads(filed, (m) => m.rcm);
  const itcClaimed = sumHeads(filed, (m) => m.itcClaimed);
  const itcUsed = sumHeads(filed, (m) => m.itcUsed);
  const cashPaid = sumHeads(filed, (m) => m.cashPaid);
  const openingItc = first?.openingItc ?? zero();
  const closingItc = last?.closingItc ?? zero();
  const withTaxable = filed.filter((m) => m.taxable !== null);

  // The books for the same filed months, to show the gap.
  let books: { liability: number; itc: number } | null = null;
  if (filed.length) {
    const range = await erpRange(last.period);
    books = {
      liability: r2(filed.reduce((s, m) => s + total(range.get(m.period).liability), 0)),
      itc: r2(filed.reduce((s, m) => s + total(range.get(m.period).bookItc), 0)),
    };
  }

  return {
    fy,
    period,
    pulledAt: {
      itc: itcPull?.createdAt.toISOString() ?? null,
      tax: taxPull?.createdAt.toISOString() ?? null,
      cash: cashPull?.createdAt.toISOString() ?? null,
    },
    hasLedgers: !!(itcPull && taxPull && cashPull),
    months: filed,
    notFiled,
    totals: {
      liability,
      rcm,
      totalLiability: add(liability, rcm),
      itcClaimed,
      openingItc,
      itcAvailable: add(openingItc, itcClaimed),
      itcUsed,
      cashPaid,
      closingItc,
      taxable: withTaxable.length === filed.length && filed.length ? r2(withTaxable.reduce((s, m) => s + (m.taxable ?? 0), 0)) : null,
      taxableMonths: withTaxable.length,
    },
    books,
  };
}

export type PortalSummary = Awaited<ReturnType<typeof portalSummary>>;

/**
 * Read the filed GSTR-3B (RETSUM) for every filed month of the FY that has
 * none read since it was filed: 1 credit each. Gives the taxable values.
 */
export async function pullFiled3b(fy: string, userName?: string | null) {
  const s = await portalSummary(fy, null);
  const todo = s.months.filter((m) => m.taxable === null).map((m) => m.period);
  const done: string[] = [];
  const failed: { period: string; error: string }[] = [];
  let mode = 'SANDBOX';
  for (const period of todo) {
    try {
      const r = await GstPortal.getGstr3b('RETSUM', period, userName);
      mode = r.mode;
      if (r.mode === 'LIVE') {
        await prisma.gstReturnPull.create({
          data: { returnType: 'GSTR3B', section: 'RETSUM', period, docCount: 0, payload: { parsed: parse3b(r.data), raw: r.data ?? null } as any, pulledBy: userName ?? null },
        });
      }
      done.push(period);
    } catch (e) {
      if (!(e instanceof GstPortalError) || e.code === 'NO_SESSION' || e.code === 'CAP' || e.code === 'RATE') throw e;
      failed.push({ period, error: e.message });
    }
  }
  return { mode, saved: mode === 'LIVE', asked: todo.length, done, failed };
}

/**
 * Monthly schedule maths for a fixed-price sale (husk) contract.
 *
 * The contract is a total quantity lifted at an agreed quantity per month. The
 * schedule is CUMULATIVE, which gives both rules the business asked for with
 * one formula:
 *
 *   due by end of month i   = min(total, (i + 1) × monthly)
 *   asked for in month i    = max(0, due by end of month i − lifted before month i)
 *
 *  - lift less than the quota  → the shortfall is still "due", so it carries
 *    into the next month's figure;
 *  - lift more than the quota  → "lifted before" grows faster than "due", so
 *    the following months ask for less (possibly nothing).
 *
 * After the last scheduled month the due figure stays at the total, so an
 * unlifted balance keeps carrying forward until the contract is closed.
 *
 * Months are IST calendar months keyed "YYYY-MM".
 */
import { istCalendar } from './istDate.js';

export type MonthKey = string; // "YYYY-MM"

export function monthKeyOf(date: Date): MonthKey {
  const { year, month } = istCalendar(date);
  return `${year}-${String(month).padStart(2, '0')}`;
}

export function parseMonthKey(key: MonthKey): { year: number; month: number } {
  const [y, m] = key.split('-').map(Number);
  return { year: y, month: m };
}

export function isMonthKey(v: unknown): v is MonthKey {
  return typeof v === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
}

export function addMonths(key: MonthKey, n: number): MonthKey {
  const { year, month } = parseMonthKey(key);
  const idx = year * 12 + (month - 1) + n;
  return `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, '0')}`;
}

/** Whole months from `from` to `to` (0 when equal, negative when `to` is earlier). */
export function monthsBetween(from: MonthKey, to: MonthKey): number {
  const a = parseMonthKey(from);
  const b = parseMonthKey(to);
  return (b.year - a.year) * 12 + (b.month - a.month);
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export function monthLabel(key: MonthKey, short = false): string {
  const { year, month } = parseMonthKey(key);
  const name = MONTH_NAMES[month - 1];
  return short ? `${name.slice(0, 3)} ${year}` : `${name} ${year}`;
}

/** Number of scheduled months: the last one may carry a smaller quota. */
export function scheduledMonthCount(totalKg: number, monthlyKg: number): number {
  if (monthlyKg <= 0) return 1;
  return Math.max(1, Math.ceil(totalKg / monthlyKg));
}

/** Quantity due by the END of month index i (0-based from the start month). */
export function dueThrough(i: number, totalKg: number, monthlyKg: number): number {
  if (i < 0) return 0;
  return Math.min(totalKg, (i + 1) * monthlyKg);
}

/** The month's own quota (before any carry-forward). */
export function quotaOf(i: number, totalKg: number, monthlyKg: number): number {
  return Math.max(0, dueThrough(i, totalKg, monthlyKg) - dueThrough(i - 1, totalKg, monthlyKg));
}

/** What month i asks the buyer to lift, given everything lifted before it. */
export function askedFor(i: number, totalKg: number, monthlyKg: number, liftedBeforeKg: number): number {
  return Math.max(0, dueThrough(i, totalKg, monthlyKg) - liftedBeforeKg);
}

export type MonthState = 'DONE' | 'SHORT' | 'AHEAD' | 'CURRENT' | 'UPCOMING' | 'CARRY';

export interface ScheduleRow {
  month: MonthKey;
  index: number;
  /** The month's own quota (0 for carry-only months after the schedule ends). */
  quotaKg: number;
  /** Positive = shortfall brought in from earlier months; negative = lifted ahead. */
  carriedInKg: number;
  /** What this month asks for: quota + carried-in shortfall − lifted ahead (never < 0). */
  targetKg: number;
  liftedKg: number;
  /** After this month: positive = still behind, negative = ahead. */
  closingKg: number;
  state: MonthState;
}

/**
 * The full month-by-month picture. `liftedByMonth` attributes each lorry to the
 * month of the order it was dispatched against. Rows run from the start month
 * through the later of the last scheduled month and the current month (while
 * a balance is still unlifted), plus any month that recorded lifting.
 */
export function buildSchedule(args: {
  startMonth: MonthKey;
  totalKg: number;
  monthlyKg: number;
  liftedByMonth: Record<MonthKey, number>;
  currentMonth: MonthKey;
}): ScheduleRow[] {
  const { startMonth, totalKg, monthlyKg, liftedByMonth, currentMonth } = args;
  const scheduled = scheduledMonthCount(totalKg, monthlyKg);
  const totalLifted = Object.values(liftedByMonth).reduce((s, v) => s + v, 0);
  const lastLiftIdx = Math.max(-1, ...Object.keys(liftedByMonth).map((k) => monthsBetween(startMonth, k)));
  const curIdx = monthsBetween(startMonth, currentMonth);
  let lastIdx = Math.max(scheduled - 1, lastLiftIdx);
  if (totalLifted < totalKg) lastIdx = Math.max(lastIdx, curIdx);

  // Carry-forward is only real once a month has ENDED. Months still to come
  // show their own quota, never a projection of today's shortfall rolled
  // forward as if nothing more will be lifted. Their quotas share out what the
  // contract has left after this month (at least this month's due, or
  // everything lifted so far if that is more), so lifting ahead shortens the
  // tail instead of showing quotas beyond the contract total.
  const upcomingPool = Math.max(0, totalKg - Math.max(totalLifted, curIdx >= 0 ? dueThrough(curIdx, totalKg, monthlyKg) : 0));
  let upcomingLeft = upcomingPool;

  const rows: ScheduleRow[] = [];
  let liftedBefore = 0;
  for (let i = 0; i <= lastIdx; i++) {
    const month = addMonths(startMonth, i);
    const lifted = liftedByMonth[month] ?? 0;
    const due = dueThrough(i, totalKg, monthlyKg);
    let carriedIn = dueThrough(i - 1, totalKg, monthlyKg) - liftedBefore;
    let target = Math.max(0, due - liftedBefore);
    let closing = due - (liftedBefore + lifted);
    if (i > curIdx) {
      target = Math.min(quotaOf(i, totalKg, monthlyKg), upcomingLeft);
      upcomingLeft -= target;
      carriedIn = 0;
      closing = target - lifted;
    }
    let state: MonthState;
    if (i > curIdx) state = 'UPCOMING';
    else if (i === curIdx) state = 'CURRENT';
    else if (closing > 0) state = 'SHORT';
    else if (closing < 0) state = 'AHEAD';
    else state = 'DONE';
    if (i >= scheduled && state !== 'CURRENT' && state !== 'UPCOMING') state = closing > 0 ? 'SHORT' : 'CARRY';
    rows.push({
      month,
      index: i,
      quotaKg: quotaOf(i, totalKg, monthlyKg),
      carriedInKg: carriedIn,
      targetKg: target,
      liftedKg: lifted,
      closingKg: closing,
      state,
    });
    liftedBefore += lifted;
  }
  return rows;
}

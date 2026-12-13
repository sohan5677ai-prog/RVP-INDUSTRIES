/**
 * India-fixed date handling.
 *
 * Every date this ERP derives or prints - invoice and PO numbers, e-way bills,
 * statements and WhatsApp messages - is an IST business date. But
 * `getDate()`/`getHours()` and a bare `toLocaleDateString()` read the *process*
 * clock, which is IST on the office machines and UTC on Render. That 5:30 gap
 * printed e-way bills 5½ hours early, and can push any midnight-IST timestamp
 * onto the previous calendar day.
 *
 * Derive and format through these helpers (or pass `timeZone: IST_TZ`) so the
 * output is identical wherever the server happens to run.
 */
export const IST_TZ = 'Asia/Kolkata';

/** Zero-padded calendar/clock parts of an instant, as seen in IST. */
export function istParts(date: Date) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: IST_TZ,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true,
  }).formatToParts(new Date(date));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return {
    day: get('day'), month: get('month'), year: get('year'),
    hour: get('hour').padStart(2, '0'), minute: get('minute'), second: get('second'),
    ampm: (get('dayPeriod') || 'AM').replace(/\./g, '').toUpperCase(),
  };
}

/**
 * Human-readable IST timestamp for a message to a person, e.g.
 * `10-11-2026 01:45 PM`. Used in the security emails, where getting the time
 * zone wrong would have someone chasing a sign-in that never happened at the
 * hour stated.
 */
export function formatIstDateTime(date: Date): string {
  const p = istParts(date);
  return `${p.day}-${p.month}-${p.year} ${p.hour}:${p.minute} ${p.ampm}`;
}

/** Numeric IST calendar fields. `month` is 1-based, so April is 4. */
/**
 * The hour of the day in IST, on a 24-hour clock.
 *
 * `istParts` reports a 12-hour clock plus AM/PM, which is right for display
 * and wrong for any comparison. Converting it at each call site is how a
 * midnight-versus-noon bug gets written: in 12-hour form both are "12", and
 * the two edges convert in opposite directions.
 */
export function istHour24(date: Date): number {
  const { hour, ampm } = istParts(date);
  const h = Number(hour) % 12;
  return ampm === 'PM' ? h + 12 : h;
}

export function istCalendar(date: Date): { year: number; month: number; day: number } {
  const p = istParts(date);
  return { year: Number(p.year), month: Number(p.month), day: Number(p.day) };
}

/** Start year of the Indian financial year (Apr–Mar) an instant falls in. */
export function istFinancialYearStart(date: Date): number {
  const { year, month } = istCalendar(date);
  return month >= 4 ? year : year - 1;
}

/**
 * A calendar date picked or typed by a person: `YYYY-MM-DD` or `DD/MM/YYYY`
 * (also `DD-MM-YYYY`), as IST midnight. Never hand these to `new Date()`: it
 * reads 05/12/2026 as 12 May and rejects 13/12/2026 outright. A full ISO
 * timestamp is accepted too. Returns null when it is not a real date.
 */
export function parseIstDateInput(value: string): Date | null {
  const s = value.trim();
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  const dmy = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (!iso && !dmy) {
    const d = /^\d{4}-\d{2}-\d{2}T/.test(s) ? new Date(s) : null;
    return d && !Number.isNaN(d.getTime()) ? d : null;
  }
  const [year, month, day] = (iso ? [iso[1], iso[2], iso[3]] : [dmy![3], dmy![2], dmy![1]]).map(Number);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  return new Date(check.getTime() - IST_OFFSET_MS);
}

/** IST is a fixed +05:30 offset with no DST, so the shift is a constant. */
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/**
 * UTC instant of midnight IST on a calendar date. `month` is 1-based, and the
 * usual Date overflow applies, so (2026, 13, 1) is January 2027.
 */
export function istMidnight(year: number, month: number, day: number): Date {
  return new Date(Date.UTC(year, month - 1, day) - IST_OFFSET_MS);
}

/**
 * UTC instant of 23:59:59.999 IST on a calendar date. `month` is 1-based.
 */
export function istEndOfDay(year: number, month: number, day: number): Date {
  return new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999) - IST_OFFSET_MS);
}

/** Days in a calendar month. `month` is 1-based. */
export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * UTC instants bounding an Indian financial year, as a half-open `[from, to)`.
 *
 * FY 2025-26 -> 2025-03-31T18:30:00Z .. 2026-03-31T18:30:00Z, i.e. midnight IST
 * on 1 April at either end. Half-open so a voucher stamped exactly at midnight
 * on 1 April lands in the new year only, never in both.
 */
export function istFinancialYearRange(fyStart: number): { from: Date; to: Date } {
  const midnightIstOn1April = (year: number) =>
    new Date(Date.UTC(year, 3, 1) - IST_OFFSET_MS);
  return { from: midnightIstOn1April(fyStart), to: midnightIstOn1April(fyStart + 1) };
}

/** Long FY label, e.g. 2025 -> "2025-26". Matches `indianFinancialYear`. */
export function fyLabelLong(fyStart: number): string {
  return `${fyStart}-${String((fyStart + 1) % 100).padStart(2, '0')}`;
}

/** Short FY label, e.g. 2025 -> "25-26". Matches `computeFY` in poNumber.ts. */
export function fyLabelShort(fyStart: number): string {
  const yy = (n: number) => String(n % 100).padStart(2, '0');
  return `${yy(fyStart)}-${yy(fyStart + 1)}`;
}

// Cached formatters - avoids re-constructing Intl.NumberFormat on every call
// (significant in tables with 100+ rows × multiple columns).
const inFmt = new Intl.NumberFormat('en-IN');
const inrFmt = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 2,
});
const inrShortFmt = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0,
});

/** Format kg as a readable string. */
export function kg(value: number | null | undefined): string {
  if (value == null) return '-';
  return `${inFmt.format(value)} kg`;
}

/** kg -> tonnes (number). */
export function toTonnes(kgValue: number): number {
  return kgValue / 1000;
}

/** Format rupees (accepts number or Decimal-string). */
export function rupees(value: number | string | null | undefined): string {
  if (value == null) return '-';
  const n = typeof value === 'string' ? Number(value) : value;
  return inrFmt.format(n);
}

/** Format rupees using Indian abbreviations (Lakhs, Crores) for large numbers. */
export function rupeesShort(value: number | string | null | undefined): string {
  if (value == null) return '-';
  const n = typeof value === 'string' ? Number(value) : value;
  // Judged on size, not sign, so a loss of 12 lakh shortens like a gain does.
  const size = Math.abs(n);
  const sign = n < 0 ? '-' : '';

  if (size >= 10000000) {
    return `${sign}₹${(size / 10000000).toFixed(2)} Cr`;
  }
  if (size >= 100000) {
    return `${sign}₹${(size / 100000).toFixed(2)} L`;
  }
  return inrShortFmt.format(n);
}

/** Clock time the Indian way, e.g. "05:52 pm". Pass seconds for live readings. */
export function clockTime(value: string | number | Date, withSeconds = false): string {
  return new Date(value).toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    ...(withSeconds ? { second: '2-digit' } : {}),
    hour12: true,
  });
}

export function shortDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

/** Convert ISO / date string to YYYY-MM-DD in local time matching shortDate. */
export function toYMD(dateStr: string | null | undefined): string {
  if (!dateStr) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return dateStr;
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return String(dateStr).slice(0, 10);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Collapsed PO-group label, e.g. a 6-lorry DCS batch -> "DCS/01-06/26-27".
 * Falls back to joining the raw poNumbers when the series fields are missing
 * (legacy POs created before the nickname-based numbering scheme).
 */
export function formatPoGroupLabel(
  pos: { poNumber: string; poSeriesKey?: string | null; poSerial?: number | null; poFy?: string | null }[]
): string {
  const first = pos[0]?.poNumber ?? '';
  const last = pos[pos.length - 1]?.poNumber ?? '';
  if (pos.length <= 1) return first;

  const hasSeries = pos.every((p) => p.poSeriesKey && p.poFy && typeof p.poSerial === 'number');
  if (!hasSeries) return `${first} – ${last}`;

  const key = pos[0].poSeriesKey!;
  const fy = pos[0].poFy!;
  const serials = pos.map((p) => p.poSerial!);
  const pad = (n: number) => String(n).padStart(2, '0');
  // POs added later to fill the order continue the party's series, so they may
  // sit past another order's numbers: show each run, e.g. DCS/01-20,35-36/26-27.
  const runs: [number, number][] = [];
  for (const n of [...serials].sort((a, b) => a - b)) {
    const run = runs[runs.length - 1];
    if (run && n <= run[1] + 1) run[1] = n;
    else runs.push([n, n]);
  }
  const ranges = runs.map(([a, b]) => (a === b ? pad(a) : `${pad(a)}-${pad(b)}`)).join(',');
  return `${key}/${ranges}/${fy}`;
}


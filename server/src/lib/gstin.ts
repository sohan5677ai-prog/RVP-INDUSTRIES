/**
 * GSTIN shape and check-digit validation (free, offline).
 *
 * A GSTIN is 2-digit state code + 10-char PAN + entity number + 'Z' + a
 * check character. The 15th character is a mod-36 checksum over the first 14,
 * so a single mistyped character is caught here before a buyer's credit fails
 * on the portal.
 */
const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

export function normalizeGstin(raw: string | null | undefined): string {
  return String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function gstinCheckChar(first14: string): string {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const v = CHARS.indexOf(first14[i]);
    const prod = v * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(prod / 36) + (prod % 36);
  }
  return CHARS[(36 - (sum % 36)) % 36];
}

export type GstinCheck = { gstin: string; shapeOk: boolean; checksumOk: boolean; problem: string | null };

export function checkGstin(raw: string | null | undefined): GstinCheck {
  const gstin = normalizeGstin(raw);
  if (!gstin) return { gstin, shapeOk: false, checksumOk: false, problem: 'No GSTIN saved' };
  if (!GSTIN_RE.test(gstin)) return { gstin, shapeOk: false, checksumOk: false, problem: 'GSTIN is not in the right format' };
  const checksumOk = gstinCheckChar(gstin.slice(0, 14)) === gstin[14];
  return {
    gstin,
    shapeOk: true,
    checksumOk,
    problem: checksumOk ? null : 'GSTIN has a typing mistake (its check digit does not match)',
  };
}

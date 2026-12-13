import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Signed token for the owner's one-press "Approve" WhatsApp button. It names a
 * window of entry creation times (the burst the alert summarised) and cannot
 * be widened without breaking the signature. Valid 14 days.
 */
const TTL_MS = 14 * 24 * 60 * 60 * 1000;

function sig(from: number, to: number): string {
  const s = process.env.JWT_SECRET;
  if (!s) throw new Error('JWT_SECRET must be set.');
  return createHmac('sha256', s).update(`hamali-approve:${from}:${to}`).digest('hex').slice(0, 24);
}

export function mintApproveToken(first: Date, last: Date): string {
  const from = Math.floor(first.getTime() / 1000);
  const to = Math.ceil(last.getTime() / 1000) + 1; // inclusive of the last row's ms
  return `${from}-${to}-${sig(from, to)}`;
}

export function verifyApproveToken(token: string): { from: number; to: number } | null {
  const m = /^(\d{9,11})-(\d{9,11})-([0-9a-f]{24})$/.exec(token);
  if (!m) return null;
  const from = Number(m[1]);
  const to = Number(m[2]);
  const a = Buffer.from(m[3]);
  const b = Buffer.from(sig(from, to));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  if (to < from || Date.now() > to * 1000 + TTL_MS) return null;
  return { from, to };
}

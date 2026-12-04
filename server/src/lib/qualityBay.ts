import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Unloading-bay QR: ONE printed QR at the unloading bay instead of a link per
 * lorry. It carries a secret bay key; the page it opens lists the lorries
 * waiting to be checked, and tapping one gives a 12 h signed link for that
 * inspection only (it does not disturb the WhatsApp link). Pure crypto, no DB.
 */

function secret(): string {
  const s = process.env.JWT_SECRET;
  if (!s) throw new Error('JWT_SECRET must be set');
  return s;
}

/**
 * The secret in the printed bay QR. Set QUALITY_BAY_KEY to choose (or to
 * rotate - every printed QR stops working); otherwise derived from JWT_SECRET.
 */
export function bayKey(): string {
  const fromEnv = process.env.QUALITY_BAY_KEY?.trim();
  if (fromEnv && fromEnv.length >= 16) return fromEnv;
  return createHmac('sha256', secret()).update('qc-bay-v1').digest('base64url').slice(0, 24);
}

export function bayKeyMatches(provided: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(bayKey());
  return a.length === b.length && timingSafeEqual(a, b);
}

export const BAY_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

function baySig(id: string, exp: number): string {
  return createHmac('sha256', secret()).update(`qc-bay-open:${id}:${exp}`).digest('base64url').slice(0, 27);
}

/** "b.<inspectionId>.<expSeconds>.<sig>" - opens one inspection, alongside its WhatsApp link. */
export function mintBayToken(inspectionId: string, now = Date.now()): string {
  const exp = Math.floor((now + BAY_TOKEN_TTL_MS) / 1000);
  return `b.${inspectionId}.${exp}.${baySig(inspectionId, exp)}`;
}

export type BayTokenResult = { ok: true; inspectionId: string } | { ok: false; reason: 'malformed' | 'expired' | 'bad-signature' };

export function verifyBayToken(token: string, now = Date.now()): BayTokenResult {
  const m = /^b\.([a-z0-9]{20,40})\.(\d{9,11})\.([A-Za-z0-9_-]{27})$/.exec(token);
  if (!m) return { ok: false, reason: 'malformed' };
  const [, id, expRaw, sig] = m;
  const exp = Number(expRaw);
  const expected = Buffer.from(baySig(id, exp));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return { ok: false, reason: 'bad-signature' };
  if (exp * 1000 < now) return { ok: false, reason: 'expired' };
  return { ok: true, inspectionId: id };
}

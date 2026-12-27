import { createHmac } from 'node:crypto';
import { secretMatches } from './secretMatch.js';

/**
 * The HMAC that authorises the public Kata-slip links
 * (`/weighbridge/tickets/:id/slip.jpg` and `.../slip.pdf`), which WhatsApp's
 * media fetcher pulls server-to-server with no credentials.
 *
 * Minting and checking live here together because they once disagreed on which
 * timestamp was signed, and unpaid tickets went out without their slip.
 *
 * The time component is `paidAt` when the ticket has been paid, `createdAt`
 * otherwise - never `secondWeighedAt`. A link minted before payment therefore
 * stops working after it, which is fine: WhatsApp has cached the image by then.
 *
 * Tokens look like `<expiry seconds>.<signature>` and last 30 days.
 */
export const SLIP_LINK_TTL_MS = 30 * 24 * 60 * 60 * 1000;

type Stamp = Date | string | null | undefined;

function stampMs(paidAt: Stamp, createdAt: Stamp): number | null {
  const stamp = paidAt ?? createdAt;
  if (!stamp) return null;
  const time = new Date(stamp).getTime();
  return Number.isFinite(time) ? time : null;
}

function hmac(message: string): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET must be set to sign Kata slip links.');
  return createHmac('sha256', secret).update(message).digest('hex');
}

export function weighbridgeSlipToken(
  id: string,
  paidAt: Stamp,
  createdAt: Stamp,
  now: number = Date.now(),
): string | null {
  const time = stampMs(paidAt, createdAt);
  if (time === null) return null;
  const exp = Math.floor((now + SLIP_LINK_TTL_MS) / 1000);
  return `${exp}.${hmac(`weighbridge-slip:${id}:${time}:${exp}`)}`;
}

export function checkWeighbridgeSlipToken(
  token: unknown,
  ticket: { id: string; paidAt: Stamp; createdAt: Stamp },
  now: number = Date.now(),
): 'ok' | 'invalid' | 'expired' {
  const time = stampMs(ticket.paidAt, ticket.createdAt);
  if (time === null || typeof token !== 'string') return 'invalid';

  const dated = /^(\d{9,11})\.([0-9a-f]{64})$/.exec(token);
  if (dated) {
    const exp = Number(dated[1]);
    if (!secretMatches(dated[2], hmac(`weighbridge-slip:${ticket.id}:${time}:${exp}`))) return 'invalid';
    return exp * 1000 > now ? 'ok' : 'expired';
  }

  // Links sent before expiry existed carry no date. They keep working for the
  // same 30 days, counted from the ticket's own time.
  if (!secretMatches(token, hmac(`weighbridge-slip:${ticket.id}:${time}`))) return 'invalid';
  return time + SLIP_LINK_TTL_MS > now ? 'ok' : 'expired';
}

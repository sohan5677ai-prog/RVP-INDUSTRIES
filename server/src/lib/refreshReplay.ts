import { hashRefreshToken } from './tokens.js';

/**
 * Lets the same refresh token be presented twice in quick succession.
 *
 * A refresh token is single-use, and a second use is normally treated as theft.
 * But an honest browser does it too: two tabs refresh at the same instant, or
 * the connection drops after we rotated the token and before the reply arrived.
 * For a short window the repeat gets the *same* reply as the first use, so no
 * extra token pair ever exists.
 *
 * In memory only, so nothing replayable is written to the database. After a
 * restart a repeat simply falls back to the strict rule.
 */
export const REFRESH_REPLAY_WINDOW_MS = 60 * 1000;

const recent = new Map<string, { at: number; reply: Promise<unknown> }>();

/** The reply already given (or being prepared) for this token, if recent. */
export function recentRefreshReply<T>(token: string, now = Date.now()): Promise<T> | null {
  const hit = recent.get(hashRefreshToken(token));
  if (!hit || now - hit.at > REFRESH_REPLAY_WINDOW_MS) return null;
  return hit.reply as Promise<T>;
}

export function rememberRefreshReply<T>(token: string, reply: Promise<T>, now = Date.now()): void {
  for (const [key, entry] of recent) {
    if (now - entry.at > REFRESH_REPLAY_WINDOW_MS) recent.delete(key);
  }
  const key = hashRefreshToken(token);
  recent.set(key, { at: now, reply });
  // A failed attempt rotated nothing worth replaying.
  reply.catch(() => recent.delete(key));
}

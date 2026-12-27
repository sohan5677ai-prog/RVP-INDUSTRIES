import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Constant-time comparison of a presented secret with the configured one.
 * Hashing first means neither the contents nor the length leaks through timing.
 */
export function secretMatches(received: unknown, expected: string | null | undefined): boolean {
  if (typeof received !== 'string' || !received || !expected) return false;
  const digest = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(digest(received), digest(expected));
}

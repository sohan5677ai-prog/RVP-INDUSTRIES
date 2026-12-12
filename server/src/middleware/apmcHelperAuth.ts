import type { Request, Response, NextFunction } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { HttpError } from '../lib/httpError.js';

const MIN_KEY_CHARS = 24;

/** The shared key, or null when the helper has not been set up. */
export function apmcHelperKey(): string | null {
  const key = process.env.APMC_HELPER_KEY?.trim();
  return key && key.length >= MIN_KEY_CHARS ? key : null;
}

/**
 * Lets in apmc-helper/ - the program in India that works the APMC portal. It is
 * not a person and has no session, so it presents a shared key instead. With no
 * key configured the endpoints are closed, never open.
 */
export function requireApmcHelper(req: Request, _res: Response, next: NextFunction) {
  const expected = apmcHelperKey();
  if (!expected) return next(new HttpError(503, 'APMC_HELPER_KEY is not set on the server'));
  const a = Buffer.from(req.header('x-apmc-helper-key') ?? '');
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return next(new HttpError(401, 'Wrong APMC helper key'));
  next();
}

import type { Request } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { isTrustedCameraBridge } from '../lib/cameraBridgeKey.js';
import { verifyAccessToken } from '../lib/tokens.js';

/**
 * Whose allowance a request uses up: the signed-in device's own, or the
 * network's when nobody is signed in. The whole office is one address, so
 * counting by address alone let one busy screen lock out everybody else.
 *
 * Only a token whose signature checks out earns its own allowance; otherwise a
 * caller could make up a new one for every request.
 */
export function apiLimitKey(req: Request): string {
  const ip = ipKeyGenerator(req.ip ?? '');
  try {
    if (isTrustedCameraBridge(req)) return `bridge:${ip}`;
    const header = req.headers.authorization;
    if (header?.startsWith('Bearer ')) {
      const { sid, userId } = verifyAccessToken(header.slice('Bearer '.length));
      // The cabin's logins share one sid, so tell its machines apart by address.
      if (sid) return sid === 'service' ? `service:${userId}:${ip}` : `session:${sid}`;
    }
  } catch {
    // Expired or forged: fall through to the shared, per-network allowance.
  }
  return `ip:${ip}`;
}

/**
 * Global limiter applied to every API request. Generous enough for normal ERP
 * use, but caps runaway/abusive traffic.
 */
export const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 1000,
  keyGenerator: apiLimitKey,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many requests, please slow down.' },
});

/**
 * Strict limiter for the login endpoint to blunt credential-stuffing / brute
 * force. Only failed responses count toward the limit, so a legitimate user who
 * logs in successfully is never locked out.
 */
export const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: { error: 'Too many login attempts. Try again in a few minutes.' },
});


/**
 * Limiter for the password-reset endpoints.
 *
 * Tighter than the login limiter and counting *successes* too, because a
 * successful request here is exactly what an abuser wants: /forgot-password
 * sends an email, so an open endpoint is both an account-existence probe and a
 * way to use the ERP as a mail relay against one address. Five in fifteen
 * minutes is far above a real person forgetting their password twice.
 */
export const passwordResetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many password reset requests. Try again in a few minutes.' },
});

/**
 * Limiter for signed-in requests that ask for the current password again
 * (change password, switch off two-factor). Someone at an unlocked screen could
 * otherwise guess it as fast as the general API limit allows.
 *
 * Keyed on the account, not the address, and only wrong guesses count: the
 * handler sets `res.locals.wrongSecret`, so a new password refused for being
 * too weak does not use up a try. Must sit after requireAuth.
 */
export const currentPasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => `user:${req.user?.userId ?? 'none'}`,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => !res.locals.wrongSecret,
  message: { error: 'Too many wrong tries. Wait 15 minutes, then try again.' },
});

/**
 * Limiter for the public (unauthenticated) WhatsApp webhook. Fast2SMS is the
 * only expected caller, but the URL has no secret in it - each POST also
 * triggers a DB write and, for text-shaped payloads, a Gemini call, so an
 * anonymous flood could both rack up LLM cost and fill WhatsAppLog. Capped
 * well above real traffic (a burst of inbound replies) but far below abuse
 * volume.
 */
export const webhookLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  limit: 60,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many webhook requests.' },
});

/**
 * Buttons that cost money or message people, counted per signed-in device.
 * Each is well above a busy day's use; they exist so a stuck button, a script
 * or a stolen login cannot run up a bill or flood a customer.
 */
const perDevice = (limit: number, what: string) =>
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit,
    keyGenerator: apiLimitKey,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: `Too many ${what} in a short time. Please wait a few minutes.` },
  });

/** Reading invoices, slips and screenshots, quality checks, wish text. */
export const aiLimiter = perDevice(60, 'AI requests');
/** Generated pictures cost far more than text. */
export const aiImageLimiter = perDevice(10, 'pictures generated');
/** One message to one person. */
export const messageLimiter = perDevice(60, 'messages sent');
/** One press that messages many people. */
export const bulkMessageLimiter = perDevice(5, 'bulk sends');

/**
 * Limiter for the bulk-import parse endpoint. It buffers the whole upload
 * into memory (multer memoryStorage) before parsing, so a few concurrent
 * uploads from one client could pressure memory; this caps how often one
 * client can trigger that even though the route requires auth.
 */
export const bulkImportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many bulk import uploads, please wait a moment.' },
});

/**
 * Public quality-inspection page (token link, no session). A full inspection
 * is ~30 calls (reserve + confirm per file), so this leaves room for retries
 * on a bad network while still stopping token guessing.
 */
export const qualityPublicLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 150,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many requests. Wait a minute and try again.' },
});

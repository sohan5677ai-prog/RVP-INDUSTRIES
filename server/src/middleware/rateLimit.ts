import rateLimit from 'express-rate-limit';

/**
 * Global limiter applied to every API request. Generous enough for normal ERP
 * use by a small team, but caps runaway/abusive traffic.
 */
export const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 1000,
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

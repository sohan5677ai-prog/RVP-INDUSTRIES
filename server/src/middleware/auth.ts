import type { Request, Response, NextFunction } from 'express';
import type { Role } from '@prisma/client';
import {
  verifyAccessToken,
  tokenPredatesPasswordChange,
  type AccessTokenPayload,
} from '../lib/tokens.js';
import { prisma } from '../lib/prisma.js';
import { HttpError } from '../lib/httpError.js';
import { setContextUser } from '../lib/requestContext.js';
import {
  IDLE_TIMEOUT_MS,
  LAST_SEEN_WRITE_INTERVAL_MS,
  SERVICE_SESSION_ID,
  sessionIsIdleExpired,
} from '../lib/sessionPolicy.js';

// Augment Express Request with the authenticated user.
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AccessTokenPayload;
    }
  }
}

/**
 * sid -> epoch ms of the last lastSeenAt we wrote. Lets us skip the session
 * round-trip on back-to-back requests; a session revoked elsewhere is noticed
 * within LAST_SEEN_WRITE_INTERVAL_MS (immediately if it was this process that
 * revoked it, via forgetSession).
 *
 * Note what this cache does and does not cover. The 15-minute access token is
 * what bounds the damage of a revoked credential: the checks below run at most
 * every 30 seconds, but a revoked session cannot be refreshed at all, so it
 * dies within one token lifetime regardless.
 *
 * mustChangePassword is kept alongside so that a cached request is held to it
 * just like one that read the database.
 */
const lastSeenCache = new Map<string, { at: number; mustChangePassword: boolean }>();

export function touchSession(sid: string, at: Date, mustChangePassword: boolean) {
  if (lastSeenCache.size > 500) {
    const cutoff = Date.now() - IDLE_TIMEOUT_MS;
    for (const [key, seen] of lastSeenCache) if (seen.at < cutoff) lastSeenCache.delete(key);
  }
  lastSeenCache.set(sid, { at: at.getTime(), mustChangePassword });
}

export function forgetSession(sid: string) {
  lastSeenCache.delete(sid);
}

/**
 * All an account may do while its password is one somebody else chose: see who
 * it is, change the password, or leave. Exact paths, so anything unexpected is
 * refused rather than let through.
 */
const ALLOWED_BEFORE_PASSWORD_CHANGE = new Set([
  '/api/auth/me',
  '/api/auth/heartbeat',
  '/api/auth/change-password',
  '/api/auth/logout',
  '/api/auth/logout-all',
]);

function assertPasswordChanged(req: Request, mustChangePassword: boolean): void {
  if (!mustChangePassword) return;
  if (ALLOWED_BEFORE_PASSWORD_CHANGE.has(req.originalUrl.split('?')[0])) return;
  throw new HttpError(403, 'Choose your own password before using the ERP.');
}

/**
 * Disabling (or deleting) the cabin account stops its screen within 30 seconds,
 * even though its token is valid for days.
 *
 * If the database cannot be asked, a cabin that was fine a moment ago carries
 * on: a brief outage must not throw the operator off the scale.
 */
const CABIN_CHECK_INTERVAL_MS = 30_000;
let cabinCheck: { userId: string; at: number } | null = null;

export function forgetCabinCheck() {
  cabinCheck = null;
}

async function assertCabinAccountActive(userId: string): Promise<void> {
  const known = cabinCheck?.userId === userId ? cabinCheck : null;
  if (known && Date.now() - known.at < CABIN_CHECK_INTERVAL_MS) return;

  let user: { username: string; disabledAt: Date | null } | null;
  try {
    user = await prisma.user.findUnique({
      where: { id: userId },
      select: { username: true, disabledAt: true },
    });
  } catch (err) {
    if (known) return;
    throw err;
  }
  const cabinUsername = process.env.KATA_CABIN_USERNAME || 'kata-cabin';
  if (!user || user.disabledAt || user.username !== cabinUsername) {
    cabinCheck = null;
    throw new HttpError(401, 'The kata cabin account has been disabled.');
  }
  cabinCheck = { userId, at: Date.now() };
}

async function authenticate(req: Request): Promise<void> {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    throw new HttpError(401, 'Missing or malformed Authorization header');
  }
  const token = header.slice('Bearer '.length);

  let payload: AccessTokenPayload;
  try {
    payload = verifyAccessToken(token);
  } catch {
    // Covers both a forged token and an expired one. The client tells them
    // apart by trying /auth/refresh: if that works the token was merely old.
    throw new HttpError(401, 'Invalid or expired token');
  }
  req.user = payload;

  // Tokens minted before device sessions existed carry no sid; make the holder
  // sign in again so they get a real session row.
  if (!payload.sid) throw new HttpError(401, 'Session ended. Please sign in again.');
  // Service principals such as the kata cabin screen. No session row, no idle timeout,
  // and no password to have changed - see signServiceToken.
  if (payload.sid === SERVICE_SESSION_ID) {
    // The cabin is the only service principal there is. Without this, a token
    // that merely claimed to be a service could name any role it liked.
    if (payload.scope !== 'KATA_CABIN') {
      throw new HttpError(401, 'Session ended. Please sign in again.');
    }
    await assertCabinAccountActive(payload.userId);
    req.user = { ...payload, role: 'USER' };
    setContextUser({ userId: payload.userId, userName: payload.name, role: 'USER' });
    return;
  }

  const now = Date.now();
  const seen = lastSeenCache.get(payload.sid);
  if (seen && now - seen.at < LAST_SEEN_WRITE_INTERVAL_MS) {
    // Still set the context: without this, every request served from the
    // 30-second lastSeen cache would write anonymous audit rows - which is
    // most of them.
    setContextUser({ userId: payload.userId, role: payload.role });
    assertPasswordChanged(req, seen.mustChangePassword);
    return;
  }

  // One query for the session and the user state it depends on, rather than
  // two round-trips per request.
  const session = await prisma.userSession.findUnique({
    where: { id: payload.sid },
    select: {
      id: true,
      lastSeenAt: true,
      trustedAt: true,
      absoluteExpiresAt: true,
      user: {
        select: { passwordChangedAt: true, disabledAt: true, role: true, mustChangePassword: true },
      },
    },
  });
  if (!session) {
    forgetSession(payload.sid);
    throw new HttpError(401, 'Session ended. Please sign in again.');
  }

  const nowDate = new Date(now);

  // Offboarding is immediate: a disabled account's live sessions stop working
  // on their next request, without waiting for them to go idle.
  if (session.user.disabledAt) {
    await dropSession(session.id);
    throw new HttpError(401, 'This account has been disabled.');
  }

  // A password change signs out every other device. This is the check that
  // makes that true - without it, tokens issued before the change would keep
  // working until they expired.
  if (tokenPredatesPasswordChange(payload, session.user.passwordChangedAt)) {
    await dropSession(session.id);
    throw new HttpError(401, 'Your password was changed. Please sign in again.');
  }

  // Hard stop on session age regardless of activity (plan item 1.5).
  if (session.absoluteExpiresAt && session.absoluteExpiresAt <= nowDate) {
    await dropSession(session.id);
    throw new HttpError(401, 'Session expired. Please sign in again.');
  }

  // Belt-and-braces for the browser's own idle timer: a tab that sat quiet past
  // the idle window doesn't get to pick up where it left off.
  // Remembered devices are exempt - see sessionIsIdleExpired.
  if (sessionIsIdleExpired(session, nowDate)) {
    await dropSession(session.id);
    throw new HttpError(401, 'Signed out after a period of inactivity. Please sign in again.');
  }

  // A role changed under a live token: trust the database, not the token. The
  // token is reissued with the new role on the next refresh.
  req.user = { ...payload, role: session.user.role };
  setContextUser({ userId: payload.userId, role: session.user.role });

  await prisma.userSession.update({ where: { id: session.id }, data: { lastSeenAt: nowDate } });
  touchSession(session.id, nowDate, session.user.mustChangePassword);
  assertPasswordChanged(req, session.user.mustChangePassword);
}

async function dropSession(sid: string): Promise<void> {
  await prisma.userSession.deleteMany({ where: { id: sid } });
  forgetSession(sid);
}

/** Reject unless a valid Bearer token with a live device session is present. */
export function requireAuth(req: Request, _res: Response, next: NextFunction) {
  authenticate(req).then(() => next(), next);
}

/**
 * Changing which port the scale is read from. The cabin terminal, the cabin
 * bridge (already let through by requireMediaWrite, with no user) and managers.
 */
export function requireScaleManager(req: Request, _res: Response, next: NextFunction) {
  const user = req.user;
  if (!user || user.scope === 'KATA_CABIN' || user.role !== 'USER') return next();
  next(new HttpError(403, 'Only an owner or the kata cabin can change the scale settings'));
}

/** Reject unless the authenticated user has one of the allowed roles. */
export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) throw new HttpError(401, 'Not authenticated');
    if (!roles.includes(req.user.role)) {
      throw new HttpError(403, 'Insufficient permissions');
    }
    next();
  };
}

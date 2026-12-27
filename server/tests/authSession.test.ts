/**
 * Refresh, change-password and the second-factor step, over HTTP with an
 * in-memory stand-in for the two tables involved.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

type Row = Record<string, any>;
const sessions = new Map<string, Row>();
const users = new Map<string, Row>();

vi.mock('../src/lib/prisma.js', () => {
  const withUser = (s: Row | undefined) => (s ? { ...s, user: users.get(s.userId) } : null);
  return {
    prisma: {
      userSession: {
        findUnique: async ({ where }: Row) => withUser(sessions.get(where.id)),
        findFirst: async ({ where }: Row) =>
          withUser([...sessions.values()].find((s) => Object.entries(where).every(([k, v]) => s[k] === v))),
        update: async ({ where, data }: Row) => Object.assign(sessions.get(where.id)!, data),
        deleteMany: async ({ where }: Row) => ({ count: sessions.delete(where.id) ? 1 : 0 }),
      },
      user: {
        findUnique: async ({ where }: Row) =>
          users.get(where.id) ?? [...users.values()].find((u) => where.username && u.username === where.username) ?? null,
        update: async ({ where, data }: Row) => {
          const u = users.get(where.id)!;
          for (const [k, v] of Object.entries(data)) {
            u[k] = v && typeof v === 'object' && 'increment' in v ? u[k] + (v as Row).increment : v;
          }
          return u;
        },
      },
      loginAttempt: { create: async () => ({}), count: async () => 0 },
      mfaRecoveryCode: { findMany: async () => [] },
    },
  };
});
vi.mock('../src/services/securityMail.service.js', () => ({
  sendNewDeviceAlert: vi.fn(),
  sendPasswordResetEmail: vi.fn(),
}));
vi.mock('../src/lib/passwordHash.js', () => ({
  verifyPassword: async (plain: string, hash: string) => ({ ok: plain === hash, needsRehash: false }),
  burnVerifyTime: async () => {},
  hashPassword: async (p: string) => p,
}));
const totp = vi.fn(() => ({ ok: false }));
vi.mock('../src/lib/mfa.js', async (orig) => ({ ...(await orig<object>()), verifyTotp: () => totp() }));

process.env.JWT_SECRET = 's'.repeat(40);

const { default: jwt } = await import('jsonwebtoken');
const { requireAuth, forgetSession } = await import('../src/middleware/auth.js');
const { currentPasswordLimiter } = await import('../src/middleware/rateLimit.js');
const { errorHandler } = await import('../src/middleware/error.js');
const { asyncHandler } = await import('../src/lib/asyncHandler.js');
const auth = await import('../src/controllers/auth.controller.js');
const { issueSessionTokens } = await import('../src/services/identity.service.js');

const DEVICE = 'shared-browser';
const app = express();
app.use(express.json());
app.post('/api/auth/refresh', asyncHandler(auth.refresh));
app.post('/api/auth/mfa/verify', asyncHandler(auth.verifyMfa));
app.get('/api/auth/me', requireAuth, asyncHandler(auth.me));
app.post('/api/auth/login', asyncHandler(auth.login));
app.post('/api/auth/change-password', requireAuth, currentPasswordLimiter, asyncHandler(auth.changePassword));
app.get('/api/parties', requireAuth, (_req, res) => res.json([]));
app.use(errorHandler);

function addUser(id: string, over: Row = {}) {
  users.set(id, {
    id, name: id, username: id, role: 'USER', email: null, password: 'right-password',
    passwordChangedAt: new Date('2026-11-01'), mustChangePassword: false, disabledAt: null,
    mfaEnabledAt: null, mfaSecret: 'x', failedLoginCount: 0, lockedUntil: null, ...over,
  });
  const sid = `sess_${id}`;
  sessions.set(sid, {
    id: sid, userId: id, deviceId: DEVICE, lastSeenAt: new Date(), trustedAt: null,
    absoluteExpiresAt: new Date(Date.now() + 3_600_000), refreshTokenHash: null,
  });
  forgetSession(sid);
  return issueSessionTokens({ user: users.get(id) as any, sessionId: sid, mfaSatisfied: true });
}
const refresh = (refreshToken: string) =>
  request(app).post('/api/auth/refresh').send({ refreshToken, deviceId: DEVICE });

beforeEach(() => {
  sessions.clear();
  users.clear();
  totp.mockReturnValue({ ok: false });
});

describe('refresh', () => {
  it('keeps both users of one browser signed in', async () => {
    const a = await addUser('a');
    const b = await addUser('b');
    const ra = await refresh(a.refreshToken);
    const rb = await refresh(b.refreshToken);
    expect([ra.status, rb.status]).toEqual([200, 200]);
    expect([ra.body.user.id, rb.body.user.id]).toEqual(['a', 'b']);
    expect(sessions.size).toBe(2);
  });

  it('gives two tabs refreshing together the same working pair', async () => {
    const { refreshToken } = await addUser('a');
    const [one, two] = await Promise.all([refresh(refreshToken), refresh(refreshToken)]);
    expect([one.status, two.status]).toEqual([200, 200]);
    expect(two.body.refreshToken).toBe(one.body.refreshToken);
    expect((await refresh(one.body.refreshToken)).status).toBe(200);
  });

  it('still ends only the affected session when an old token turns up later', async () => {
    const a = await addUser('a');
    await addUser('b');
    const next = await refresh(a.refreshToken);
    await refresh(next.body.refreshToken); // the first reply is no longer current
    expect((await refresh(a.refreshToken)).status).toBe(401);
    expect([...sessions.keys()]).toEqual(['sess_b']);
  });

  it('does not replay a reply after the session was signed out', async () => {
    const a = await addUser('a');
    await refresh(a.refreshToken);
    sessions.clear();
    expect((await refresh(a.refreshToken)).status).toBe(401);
  });

  it('accepts tokens issued before they named their session, for the right user', async () => {
    const { hashRefreshToken } = await import('../src/lib/tokens.js');
    await addUser('a');
    await addUser('b');
    const old = 'legacy_token_without_a_dot_1234567890';
    sessions.get('sess_b')!.refreshTokenHash = hashRefreshToken(old);
    const res = await refresh(old);
    expect(res.status).toBe(200);
    expect(res.body.user.id).toBe('b');
  });
});

describe('change password', () => {
  it('answers a wrong current password with 400 and keeps the session', async () => {
    const { accessToken } = await addUser('a');
    const res = await request(app)
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ currentPassword: 'wrong', newPassword: 'Whatever-Long-1!' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/current password is not correct/i);
    expect(sessions.size).toBe(1);
  });

  it('blocks everything else until a set-for-you password is changed', async () => {
    const { accessToken } = await addUser('a', { mustChangePassword: true });
    const get = (path: string) => request(app).get(path).set('Authorization', `Bearer ${accessToken}`);
    expect((await get('/api/parties')).status).toBe(403); // served from the 30 s cache
    forgetSession('sess_a');
    expect((await get('/api/parties')).status).toBe(403); // read from the database
    expect((await get('/api/auth/me?x=1')).status).toBe(200);
    const change = await request(app)
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ currentPassword: 'wrong', newPassword: 'Whatever-Long-1!' });
    expect(change.status).toBe(400); // reached the handler
  });
});

describe('limits on guessing', () => {
  it('stops one account after five wrong current passwords, and only that account', async () => {
    const a = await addUser('guesser');
    const b = await addUser('colleague');
    const change = (token: string, currentPassword: string, newPassword = 'Whatever-Long-1!') =>
      request(app)
        .post('/api/auth/change-password')
        .set('Authorization', `Bearer ${token}`)
        .send({ currentPassword, newPassword });
    // Refused for the new password, not the current one: does not count.
    for (let i = 0; i < 6; i++) expect((await change(b.accessToken, 'right-password', 'x')).status).toBe(400);
    for (let i = 0; i < 5; i++) expect((await change(a.accessToken, 'wrong')).status).toBe(400);
    expect((await change(a.accessToken, 'right-password')).status).toBe(429);
    expect((await change(b.accessToken, 'wrong')).status).toBe(400);
  });

  it('answers unknown, wrong, locked and disabled sign-ins identically', async () => {
    await addUser('normal');
    await addUser('locked', { lockedUntil: new Date(Date.now() + 600_000) });
    await addUser('disabled', { disabledAt: new Date() });
    await addUser('nearly', { failedLoginCount: 4 });
    const login = (username: string, password: string) =>
      request(app).post('/api/auth/login').send({ username, password, deviceId: DEVICE });
    const replies = [
      await login('nobody', 'wrong-password'),
      await login('normal', 'wrong-password'),
      await login('locked', 'right-password'),
      await login('disabled', 'right-password'),
      await login('nearly', 'wrong-password'), // this one trips the lock
    ];
    expect(users.get('nearly')!.lockedUntil).not.toBeNull();
    expect(new Set(replies.map((r) => `${r.status} ${r.body.error}`)).size).toBe(1);
    expect(replies[0].status).toBe(401);
  });
});

describe('second factor', () => {
  const verify = () =>
    request(app).post('/api/auth/mfa/verify').send({
      challenge: jwt.sign({ mfa: 'a', dev: DEVICE }, process.env.JWT_SECRET!, { expiresIn: '2m' }),
      deviceId: DEVICE,
      code: '123456',
    });

  it('locks after repeated wrong codes, then refuses even a right one', async () => {
    await addUser('a', { mfaEnabledAt: new Date() });
    for (let i = 0; i < 4; i++) expect((await verify()).status).toBe(401);
    const fifth = await verify();
    expect(fifth.status).toBe(429);
    expect(fifth.body.error).toMatch(/locked/i);
    totp.mockReturnValue({ ok: true });
    totp.mockClear();
    expect((await verify()).status).toBe(429);
    expect(totp).not.toHaveBeenCalled();
  });
});

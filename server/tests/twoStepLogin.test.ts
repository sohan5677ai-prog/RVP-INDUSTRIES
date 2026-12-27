import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';

const findUser = vi.fn();
const sessionCreate = vi.fn();
vi.mock('../src/lib/prisma.js', () => ({
  prisma: {
    user: { findUnique: findUser },
    userSession: {
      deleteMany: vi.fn(),
      findUnique: vi.fn().mockResolvedValue(null),
      count: vi.fn().mockResolvedValue(0),
      create: sessionCreate,
    },
  },
}));
vi.mock('../src/services/identity.service.js', () => ({
  issueSessionTokens: vi
    .fn()
    .mockResolvedValue({ accessToken: 'access', refreshToken: 'refresh', absoluteExpiresAt: new Date() }),
  revokeSessions: vi.fn(),
  setPassword: vi.fn(),
  upgradePasswordHash: vi.fn(),
}));
vi.mock('../src/lib/loginGuard.js', () => ({
  MAX_FAILED_ATTEMPTS: 5,
  LOCKOUT_MS: 15 * 60 * 1000,
  isUsernameFlooded: vi.fn().mockResolvedValue(false),
  lockStateOf: () => ({ locked: false }),
  normaliseIp: (ip: string) => ip,
  recordLoginAttempt: vi.fn(),
  registerFailure: vi.fn().mockResolvedValue({ locked: false }),
  registerSuccess: vi.fn(),
}));
vi.mock('../src/lib/ipAllowList.js', () => ({
  isIpAllowedForRole: vi.fn().mockResolvedValue(true),
  normaliseIp: (ip: string) => ip,
}));
vi.mock('../src/lib/passwordHash.js', () => ({
  verifyPassword: vi.fn().mockResolvedValue({ ok: true, needsRehash: false }),
  hashPassword: vi.fn(),
  burnVerifyTime: vi.fn(),
}));

const { login } = await import('../src/controllers/auth.controller.js');

const owner = {
  id: 'o1', name: 'Owner', username: 'owner', role: 'DEVELOPER', email: null, password: 'h',
  mustChangePassword: false, disabledAt: null, passwordChangedAt: new Date(),
  mfaEnabledAt: null as Date | null, mfaSecret: null as string | null,
};

async function signIn() {
  const json = vi.fn();
  const req = {
    body: { username: 'owner', password: 'pw', deviceId: 'device-123456789' },
    headers: {}, ip: '49.1.2.3',
  };
  await login(req as unknown as Request, { json } as unknown as Response);
  return json.mock.calls[0][0];
}

beforeEach(() => {
  delete process.env.MFA_ENFORCE;
  sessionCreate.mockReset().mockResolvedValue({ id: 's1', lastSeenAt: new Date(), trustedAt: null });
});

describe('two-step login', () => {
  it('leaves an account that has not set it up exactly as before', async () => {
    findUser.mockResolvedValue(owner);
    expect(await signIn()).toMatchObject({ token: 'access', user: { mfaEnrolmentRequired: true, mfaLocked: false } });
  });

  it('asks for a code as soon as the account has set it up, and gives no login before it', async () => {
    findUser.mockResolvedValue({ ...owner, mfaEnabledAt: new Date(), mfaSecret: 'S' });
    const res = await signIn();
    expect(res.mfaRequired).toBe(true);
    expect(res.token).toBeUndefined();
    expect(sessionCreate).not.toHaveBeenCalled();
  });
});

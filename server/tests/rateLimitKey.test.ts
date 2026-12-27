import { describe, expect, it } from 'vitest';
import type { Request } from 'express';
import { apiLimitKey } from '../src/middleware/rateLimit.js';
import { signAccessToken, signServiceToken } from '../src/lib/tokens.js';

const req = (token?: string, ip = '49.1.2.3') => {
  const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
  return { ip, headers, header: (n: string) => headers[n.toLowerCase()] } as unknown as Request;
};
const login = (sid: string) => signAccessToken({ userId: 'u', role: 'OWNER', sid, pwdAt: 0 });

describe('request allowance', () => {
  it('is separate for each signed-in device in the same office', () => {
    expect(apiLimitKey(req(login('a')))).not.toBe(apiLimitKey(req(login('b'))));
  });
  it('is shared by address for signed-out or made-up logins', () => {
    expect(apiLimitKey(req())).toBe('ip:49.1.2.3');
    expect(apiLimitKey(req('made.up.token'))).toBe('ip:49.1.2.3');
  });
  it('keeps the cabin apart from the office', () => {
    const cabin = signServiceToken({ userId: 'c', role: 'USER', sid: 'service', scope: 'KATA_CABIN' });
    expect(apiLimitKey(req(cabin))).toBe('service:c:49.1.2.3');
  });
});

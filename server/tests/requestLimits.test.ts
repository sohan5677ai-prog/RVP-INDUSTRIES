import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { clientIp } from '../src/middleware/clientIp.js';
import { bulkMessageLimiter, loginLimiter } from '../src/middleware/rateLimit.js';
import { signAccessToken } from '../src/lib/tokens.js';
import { rzp } from '../src/services/razorpay.service.js';
import { TaxproService } from '../src/services/taxpro.service.js';
import { getSubscription } from '../src/services/subscription.service.js';
import { subscriptionGate } from '../src/middleware/subscription.js';
import { clearComputeCache } from '../src/lib/computeCache.js';

vi.mock('../src/services/subscription.service.js', () => ({
  getSubscription: vi.fn(),
  isLocked: (s: { servicesStopped: boolean }) => s.servicesStopped,
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** Wired as index.ts wires it. */
function app() {
  const a = express();
  a.set('trust proxy', 1);
  a.use(clientIp);
  a.get('/ip', (req, res) => res.send(req.ip));
  a.post('/login', loginLimiter, (_req, res) => res.sendStatus(401));
  a.post('/bulk', bulkMessageLimiter, (_req, res) => res.sendStatus(200));
  return a;
}
const HOPS = '49.1.2.3, 172.68.1.1, 10.24.0.9';

describe('visitor address', () => {
  it('is the visitor on Render, not the shared proxy', async () => {
    vi.stubEnv('RENDER', 'true');
    const res = await request(app()).get('/ip').set('X-Forwarded-For', HOPS).set('CF-Connecting-IP', '49.1.2.3');
    expect(res.text).toBe('49.1.2.3');
  });
  it('ignores the header away from Render, where anyone could write it', async () => {
    vi.stubEnv('RENDER', '');
    const res = await request(app()).get('/ip').set('X-Forwarded-For', HOPS).set('CF-Connecting-IP', '1.1.1.1');
    expect(res.text).toBe('10.24.0.9');
  });
  it('falls back when the header is missing or not an address', async () => {
    vi.stubEnv('RENDER', 'true');
    for (const bad of [undefined, 'nonsense']) {
      const r = request(app()).get('/ip').set('X-Forwarded-For', HOPS);
      if (bad) r.set('CF-Connecting-IP', bad);
      expect((await r).text).toBe('10.24.0.9');
    }
  });
  it("a stranger's wrong passwords no longer block somebody else's login", async () => {
    vi.stubEnv('RENDER', 'true');
    const a = app();
    const tryFrom = async (ip: string) =>
      (await request(a).post('/login').set('X-Forwarded-For', HOPS).set('CF-Connecting-IP', ip)).status;
    for (let i = 0; i < 10; i++) expect(await tryFrom('5.5.5.5')).toBe(401);
    expect(await tryFrom('5.5.5.5')).toBe(429);
    expect(await tryFrom('6.6.6.6')).toBe(401);
  });
});

describe('bulk sends', () => {
  it('stop after five for one device and leave the next device alone', async () => {
    const a = app();
    const send = async (sid: string) =>
      (await request(a).post('/bulk').set('Authorization', `Bearer ${signAccessToken({ userId: 'u', role: 'OWNER', sid, pwdAt: 0 })}`)).status;
    for (let i = 0; i < 5; i++) expect(await send('bulk-a')).toBe(200);
    expect(await send('bulk-a')).toBe(429);
    expect(await send('bulk-b')).toBe(200);
  });
});

describe('Razorpay', () => {
  beforeEach(() => {
    vi.stubEnv('RAZORPAY_KEY_ID', 'k');
    vi.stubEnv('RAZORPAY_KEY_SECRET', 's');
  });
  const timeout = () => Object.assign(new Error('timed out'), { name: 'TimeoutError' });
  it('gives a clear answer when it never replies', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(timeout()));
    await expect(rzp('/plans')).rejects.toMatchObject({ status: 504 });
  });
  it('does not read a stalled reply as success', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.reject(timeout()) }));
    await expect(rzp('/plans')).rejects.toMatchObject({ status: 504 });
  });
});

describe('TaxPro credit guard', () => {
  it('counts retries, so failures cannot go past six calls a minute', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn().mockRejectedValue(new Error('fetch failed'));
    vi.stubGlobal('fetch', fetchMock);
    const call = () => (TaxproService as any).request(false, '/x', {});
    (TaxproService as any).liveCallTimestamps.push(Date.now(), Date.now());
    await expect(call()).rejects.toThrow(/Stopped after 4 tries/);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await expect(call()).rejects.toThrow(/Credit Safety Guard/);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

describe('subscription check', () => {
  it('reads the database once until something is saved', async () => {
    const get = vi.mocked(getSubscription);
    get.mockResolvedValue({ servicesStopped: false } as never);
    clearComputeCache();
    const json = vi.fn();
    const gate = () =>
      new Promise<string>((done) => {
        const res = { status: () => ({ json: (b: unknown) => { json(b); done('locked'); } }) };
        void subscriptionGate({ user: { role: 'OWNER' } } as never, res as never, () => done('open'));
      });
    expect([await gate(), await gate(), await gate()]).toEqual(['open', 'open', 'open']);
    expect(get).toHaveBeenCalledTimes(1);
    get.mockResolvedValue({ servicesStopped: true } as never);
    clearComputeCache(); // what any save through the API does
    expect(await gate()).toBe('locked');
  });
});

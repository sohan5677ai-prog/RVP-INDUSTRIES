/**
 * GST portal session auto-renew: renew only near expiry, never without a live
 * session, and warn the owners once (not every tick) when renewal keeps failing.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const NOW = Date.parse('2026-12-10T06:00:00Z');
let cfg: { authToken: string | null; expiresAt: string | null; active: boolean };
const refresh = vi.fn();
const notifyOwners = vi.fn();

vi.mock('../services/gstPortal.service.js', () => ({
  getGstHubConfig: async () => cfg,
  sessionState: (c: typeof cfg) => ({ active: c.active, expiresAt: c.expiresAt }),
  GstPortal: { refresh: (u: string) => refresh(u) },
}));
vi.mock('../services/gstHub.service.js', () => ({
  notifyOwners: (t: string, b: string) => notifyOwners(t, b),
  computeBills: vi.fn(), digestText: vi.fn(), previousPeriod: vi.fn(), runChaser: vi.fn(),
  summarize: vi.fn(), sync2a: vi.fn(), sync2b: vi.fn(),
}));
vi.mock('../services/gstSales.service.js', () => ({}));
vi.mock('../services/gst3b.service.js', () => ({}));
vi.mock('../services/gstCompliance.service.js', () => ({}));

const { autoRenewSession, autoRenewOn } = await import('./gstHubJobs.js');

const minsFromNow = (m: number) => new Date(NOW + m * 60_000).toISOString();

describe('autoRenewSession', () => {
  beforeEach(() => {
    refresh.mockReset();
    notifyOwners.mockReset();
  });

  it('does nothing without a live session', async () => {
    cfg = { authToken: null, expiresAt: null, active: false };
    await autoRenewSession(NOW);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('leaves a session with plenty of time alone', async () => {
    cfg = { authToken: 't1', expiresAt: minsFromNow(200), active: true };
    await autoRenewSession(NOW);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('renews inside the last 40 minutes', async () => {
    cfg = { authToken: 't1', expiresAt: minsFromNow(35), active: true };
    refresh.mockResolvedValue({ expiresAt: minsFromNow(395) });
    await autoRenewSession(NOW);
    expect(refresh).toHaveBeenCalledWith('auto-renew');
    expect(notifyOwners).not.toHaveBeenCalled();
  });

  it('retries quietly while there is time, then warns the owners once', async () => {
    cfg = { authToken: 't2', expiresAt: minsFromNow(35), active: true };
    refresh.mockRejectedValue(new Error('API access period over'));
    await autoRenewSession(NOW);
    expect(notifyOwners).not.toHaveBeenCalled();

    cfg = { ...cfg, expiresAt: minsFromNow(12) };
    await autoRenewSession(NOW);
    await autoRenewSession(NOW);
    expect(notifyOwners).toHaveBeenCalledTimes(1);
    expect(notifyOwners.mock.calls[0][1]).toContain('Manage API Access');
  });
});

describe('autoRenewOn', () => {
  it('runs in production only, unless GST_AUTO_RENEW says otherwise', () => {
    const env = { ...process.env };
    process.env.GST_AUTO_RENEW = '';
    process.env.NODE_ENV = 'production';
    expect(autoRenewOn()).toBe(true);
    process.env.NODE_ENV = 'development';
    expect(autoRenewOn()).toBe(false);
    process.env.GST_AUTO_RENEW = 'true';
    expect(autoRenewOn()).toBe(true);
    process.env.NODE_ENV = 'production';
    process.env.GST_AUTO_RENEW = 'false';
    expect(autoRenewOn()).toBe(false);
    process.env = env;
  });
});

/**
 * GPS runs only while Vehicle Tracking is open or a lorry is assigned to us,
 * and the clean-up keeps our own trips.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  saleDispatch: { findMany: vi.fn() },
  transportConfirmation: { findMany: vi.fn() },
  dispatchSlot: { findMany: vi.fn() },
  vehiclePing: { createMany: vi.fn(), findMany: vi.fn(), deleteMany: vi.fn() },
}));
vi.mock('../src/lib/prisma.js', () => ({ prisma: db }));
vi.mock('../src/services/inboundArrivals.service.js', () => ({ sweepApproachRings: vi.fn(async () => ({})) }));

const T0 = new Date('2026-12-27T10:00:00Z').getTime();
const row = (vehicle: string) => ({
  vehicle, speed: 40, status: 'Moving', latitude: 17, longitude: 79, heading: 1, ignition: 'On',
  timestamp: new Date(Date.now() - 1000).toISOString(),
});
const fetchMock = vi.fn(async () => ({
  ok: true, status: 200, text: async () => JSON.stringify({ ok: true, vehicles: [row('GJ18-AA-0001'), row('GJ18-BB-0002')] }),
}));
const savedPlates = () =>
  db.vehiclePing.createMany.mock.calls.flatMap(([a]) => a.data.map((d: { vehicleNumber: string }) => d.vehicleNumber));

let gps: typeof import('../src/services/locanix.service.js');
beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers({ now: T0 });
  vi.stubEnv('LOCANIX_API_KEY', 'test');
  vi.stubEnv('LOCANIX_POLL_ENABLED', '');
  vi.stubEnv('LOCANIX_POLL_SECONDS', '120');
  vi.stubGlobal('fetch', fetchMock);
  for (const t of [db.saleDispatch, db.transportConfirmation, db.dispatchSlot]) t.findMany.mockResolvedValue([]);
  db.vehiclePing.createMany.mockImplementation(async ({ data }) => ({ count: data.length }));
  db.vehiclePing.findMany.mockResolvedValue([]);
  gps = await import('../src/services/locanix.service.js');
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const assign = () => db.saleDispatch.findMany.mockResolvedValue([{ vehicleNumber: 'GJ18 AA 0001' }]);

describe('when GPS runs', () => {
  it('is off with the page closed and nothing assigned', async () => {
    expect(await gps.gpsTick()).toBe('OFF');
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('runs in the background for an assigned lorry and saves only that lorry', async () => {
    assign();
    expect(await gps.gpsTick()).toBe('ASSIGNED');
    expect(savedPlates()).toEqual(['GJ18AA0001']);
  });
  it('is not switched on by a purchase lorry, which is not tracked', async () => {
    db.transportConfirmation.findMany.mockResolvedValue([{ lorryNumber: 'GJ18AA0001' }]);
    expect(await gps.gpsTick()).toBe('OFF');
  });
  it('pulls the whole fleet as the page opens, and goes off after it closes', async () => {
    await gps.noteGpsPageOpen();
    expect(savedPlates().sort()).toEqual(['GJ18AA0001', 'GJ18BB0002']);
    vi.setSystemTime(T0 + 120_000);
    expect(await gps.gpsTick()).toBe('PAGE');
    vi.setSystemTime(T0 + 181_000);
    expect(await gps.gpsTick()).toBe('OFF');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('makes one pull when the page asks twice at once', async () => {
    await Promise.all([gps.noteGpsPageOpen(), gps.noteGpsPageOpen()]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('reuses a background pull seconds old instead of being refused', async () => {
    assign();
    await gps.gpsTick();
    vi.setSystemTime(T0 + 5_000);
    await gps.noteGpsPageOpen();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(savedPlates()).toEqual(['GJ18AA0001', 'GJ18BB0002']);
  });
  it('does not keep the page waiting on a slow provider', async () => {
    fetchMock.mockImplementationOnce(() => new Promise(() => {}) as never);
    let opened = false;
    void gps.noteGpsPageOpen().then(() => { opened = true; });
    await vi.advanceTimersByTimeAsync(8_100);
    expect(opened).toBe(true);
  });
  it('stays off when polling is disabled on the server', async () => {
    vi.stubEnv('LOCANIX_POLL_ENABLED', 'false');
    await gps.noteGpsPageOpen();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('clean-up', () => {
  it('keeps our lorries 45 days, delivered or not, and the rest 2 days', async () => {
    db.saleDispatch.findMany.mockResolvedValue([{ vehicleNumber: 'AP 01 X 1' }]);
    db.dispatchSlot.findMany.mockResolvedValue([{ lorryNumber: 'AP-02-Y-2' }]);
    const { pruneVehiclePings } = await import('../src/services/gpsRetention.service.js');
    const result = await pruneVehiclePings();
    expect(result.protectedPlates).toBe(2);
    expect(db.saleDispatch.findMany.mock.calls[0][0].where).not.toHaveProperty('status');
    const [short, long] = db.vehiclePing.findMany.mock.calls.map(([a]) => a.where);
    expect(short).toEqual({ recordedAt: { lt: new Date(T0 - 2 * 86_400_000) }, vehicleNumber: { notIn: ['AP01X1', 'AP02Y2'] } });
    expect(long).toEqual({ recordedAt: { lt: new Date(T0 - 45 * 86_400_000) } });
  });
});

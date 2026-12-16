import { beforeEach, describe, expect, it, vi } from 'vitest';

const update = vi.hoisted(() => vi.fn(async ({ data }: any) => data));
const bill = {
  id: 'b1', billNumber: '1', billDate: new Date('2026-12-16'), status: 'ACTIVE', ewbNumber: null, distanceKm: 0,
  farmerName: 'Farmer', farmerAddress: 'Kappukadu', farmerPlace: 'Marthandam', farmerPincode: 629162, farmerStateCode: 33,
  productName: 'Tamarind Seed', hsnCode: '1207', weightKg: 12120, taxableValue: 254520, gstAmount: 0, gstRate: 0, totalValue: 254520,
};
vi.mock('../lib/prisma.js', () => ({ prisma: { cutBill: { findUnique: async () => bill, update } } }));
vi.mock('../controllers/settings.controller.js', () => ({
  getCompanyProfileRow: async () => ({ name: 'RVP', gstin: '37AAAAA0000A1Z5', pincode: '517247', city: 'Punganur', address: 'Factory', taxproSandbox: false }),
}));

const { TaxproService } = await import('./taxpro.service.js');
const svc = TaxproService as any;
const sent: number[] = [];

function nic(reply: (distance: number) => any) {
  sent.length = 0;
  vi.spyOn(svc, 'credsMissing').mockReturnValue(false);
  vi.spyOn(svc, 'baseHeaders').mockReturnValue({});
  vi.spyOn(svc, 'withEwbAuth').mockImplementation(async (_c: any, _g: any, fn: any) => fn('token'));
  vi.spyOn(svc, 'request').mockImplementation(async (_s: any, _p: any, init: any) => {
    const d = JSON.parse(init.body).transDistance;
    sent.push(d);
    return reply(d);
  });
}
const ok = (alert = '') => ({ ewayBillNo: 123456789012, ewayBillDate: '16/12/2026 05:00:00 PM', validUpto: '20/12/2026 11:59:00 PM', alert });
const go = (km: number) => TaxproService.generateCutBillEwb('b1', { transDistance: km, vehicleNumber: 'AP39UX9108' });

beforeEach(() => { update.mockClear(); });

describe('cut bill E-Way Bill distance', () => {
  it('lets NIC calculate it when we could not, and records its figure', async () => {
    nic(() => ok(', Distance between these two pincodes is 690, '));
    await go(0);
    expect(sent).toEqual([0]);
    expect(update.mock.calls[0][0].data.distanceKm).toBe(690);
  });

  it('retries with 0 when NIC rejects our distance', async () => {
    nic((d) => {
      if (d) throw new Error('The distance between the pincodes given is too high');
      return ok('Distance between these two pincodes is 640, ');
    });
    await go(722);
    expect(sent).toEqual([722, 0]);
    expect(update.mock.calls[0][0].data.distanceKm).toBe(640);
  });

  it('does not resend on any other error', async () => {
    nic(() => { throw new Error('Invalid vehicle number'); });
    await expect(go(722)).rejects.toThrow('Invalid vehicle number');
    expect(sent).toEqual([722]);
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';

/**
 * A permit made from a Cut Bill must say what the bill and its E-Way Bill say,
 * whatever the browser sends, and only once that E-Way Bill exists.
 */

const cutBillFind = vi.fn();
const permitCreate = vi.fn();
const permitFindFirst = vi.fn();

vi.mock('../lib/prisma.js', () => ({
  prisma: {
    cutBill: { findUnique: (...a: unknown[]) => cutBillFind(...a) },
    apmcPermit: {
      create: (...a: unknown[]) => permitCreate(...a),
      findFirst: (...a: unknown[]) => permitFindFirst(...a),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
  },
}));
vi.mock('../middleware/apmcHelperAuth.js', () => ({ apmcHelperKey: () => 'k' }));
vi.mock('../services/audit.service.js', () => ({ recordAudit: vi.fn() }));
vi.mock('../services/whatsapp.service.js', () => ({ whatsappService: {} }));
vi.mock('../lib/upload.js', () => ({ uploadBufferToStorage: vi.fn() }));
vi.mock('../lib/storageRead.js', () => ({ readStoredFile: vi.fn() }));
vi.mock('./cutBill.controller.js', () => ({ sendCutBillAfterPermit: vi.fn() }));

const { createPermit } = await import('./apmcPermit.controller.js');
const { noteHelper } = await import('../services/apmcPermit.service.js');

const bill = {
  id: 'cb1', billNumber: '134', status: 'ACTIVE', farmerName: 'Dhanapal Ravi', farmerStateCode: 33,
  vehicleNumber: 'TN29AB1234', weightKg: 12000, ratePerKg: '38', ewbNumber: '181000000001', ewbStatus: 'GENERATED',
};
const body = {
  cutBillId: 'cb1', supplierName: 'Someone Else', sourceTown: 'Krishnagiri', sourceState: '', vehicleNumber: 'XX',
  weightKg: 1, ratePerKg: 1, transporterName: 'Kumar', transporterMobile: '9876543210',
};
const run = () => {
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  return createPermit({ body, user: { name: 'Owner' } } as unknown as Request, res as unknown as Response);
};

beforeEach(() => {
  vi.clearAllMocks();
  noteHelper(true);
  permitFindFirst.mockResolvedValue(null);
  permitCreate.mockImplementation(async ({ data }) => ({ id: 'p1', ...data }));
});

describe('APMC permit from a cut bill', () => {
  it('takes the details from the bill, not the request', async () => {
    cutBillFind.mockResolvedValue(bill);
    await run();
    expect(permitCreate.mock.calls[0][0].data).toMatchObject({
      cutBillId: 'cb1', supplierName: 'Dhanapal Ravi', sourceState: 'Tamil Nadu', sourceTown: 'Krishnagiri',
      vehicleNumber: 'TN29AB1234', weightKg: 12000, ratePerKg: 38, transporterName: 'Kumar',
    });
  });

  it.each([
    ['no E-Way Bill', { ewbNumber: null, ewbStatus: null }, /E-Way Bill/],
    ['a cancelled E-Way Bill', { ewbStatus: 'CANCELLED' }, /E-Way Bill/],
    ['a cancelled bill', { status: 'CANCELLED' }, /cancelled/],
    ['a farmer inside AP', { farmerStateCode: 37 }, /Andhra Pradesh/],
  ])('refuses %s', async (_name, change, message) => {
    cutBillFind.mockResolvedValue({ ...bill, ...change });
    await expect(run()).rejects.toThrow(message);
    expect(permitCreate).not.toHaveBeenCalled();
  });
});

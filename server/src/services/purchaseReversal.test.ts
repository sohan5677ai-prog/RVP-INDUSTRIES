import { describe, expect, it, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => ({
  purchase: { findUnique: vi.fn(), update: vi.fn() },
  $transaction: vi.fn(),
}));
vi.mock('../lib/prisma.js', () => ({ prisma: db }));

import { purchaseSiloContribution, reversePurchase } from './purchaseReversal.service.js';
import { updatePurchase } from '../controllers/purchase.controller.js';

// 10 t at 20/kg + 5% GST, 3000 lorry freight taken off the party's payable.
const verification = {
  id: 'v1',
  finalWeightKg: 9_900,
  billingWeightKg: 10_000,
  pricePerKg: 20,
  billingRatePerKg: null,
  totalAmount: 9_900 * 20 - 3_000 + 10_000,
  selfVehicleHamali: 0,
  qualityAdjustments: [{ mode: 'FREIGHT', value: 3_000, amount: 3_000 }],
};
const purchase = {
  id: 'p1',
  stockInId: 's1',
  netWeightKg: 9_900,
  hamaliRate: 150,
  hamaliCharge: 1_500,
  freightCharge: 500,
  verification,
  processing: null,
  stockIn: {
    lorryNumber: 'KA01AB1234',
    loadingLocation: 'RVP',
    directNet: false,
    rvpFirstWeightKg: 15_000,
    purchaseOrder: { pricePerKg: 20, hasGst: true },
  },
};
const OUR_HAMALI = 700; // company's 70 of the 150/t

beforeEach(() => vi.clearAllMocks());

describe('purchaseSiloContribution', () => {
  it('excludes GST and keeps party-borne freight in a verified seed cost', () => {
    expect(purchaseSiloContribution(purchase, false)).toEqual({
      weightKg: 9_900,
      cost: 198_000 + OUR_HAMALI + 500,
    });
  });

  it('charges a company vehicle the whole hamali', () => {
    expect(purchaseSiloContribution(purchase, true).cost).toBe(198_000 + 1_500 + 500);
  });

  it('uses the recorded weight at PO price when unverified', () => {
    expect(purchaseSiloContribution({ ...purchase, verification: null }, false)).toEqual({
      weightKg: 9_900,
      cost: 198_000 + OUR_HAMALI + 500,
    });
  });
});

describe('reversePurchase', () => {
  it('returns the silo to where it was and voids the ledger entry', async () => {
    const tx = {
      purchase: { findUnique: vi.fn().mockResolvedValue(purchase), delete: vi.fn() },
      companyProfile: { findFirst: vi.fn().mockResolvedValue(null) },
      siloInventory: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'silo', weightKg: 9_900, totalValue: 198_000 + OUR_HAMALI + 500,
        }),
        update: vi.fn(),
      },
      weightVerification: { delete: vi.fn() },
      processing: { delete: vi.fn() },
      journalEntry: { deleteMany: vi.fn() },
    };
    await reversePurchase(tx as any, 'p1');

    const { data } = tx.siloInventory.update.mock.calls[0][0];
    expect(data.weightKg).toBe(0);
    expect(Number(data.totalValue)).toBe(0);
    expect(tx.journalEntry.deleteMany).toHaveBeenCalledWith({ where: { reference: 'PURCHASE-p1' } });
    expect(tx.weightVerification.delete).toHaveBeenCalled();
    expect(tx.purchase.delete).toHaveBeenCalledWith({ where: { id: 'p1' } });
  });
});

describe('updatePurchase on a verified purchase', () => {
  const call = (body: object) => {
    db.purchase.findUnique.mockResolvedValue(purchase);
    db.purchase.update.mockResolvedValue(purchase);
    return updatePurchase(
      { params: { id: 'p1' }, body: { stockInId: 's1', ...body } } as any,
      { json: vi.fn() } as any,
    );
  };

  it('refuses a weight change', async () => {
    await expect(call({ rvpSecondWeightKg: 5_200, hamaliRate: 150 })).rejects.toMatchObject({ status: 409 });
    expect(db.purchase.update).not.toHaveBeenCalled();
  });

  it('refuses a hamali rate change', async () => {
    await expect(call({ rvpSecondWeightKg: 5_100, hamaliRate: 160 })).rejects.toMatchObject({ status: 409 });
  });

  it('allows a date change without touching stock', async () => {
    await call({ rvpSecondWeightKg: 5_100, hamaliRate: 150, purchaseDate: '2026-12-01' });
    expect(Object.keys(db.purchase.update.mock.calls[0][0].data)).toEqual(['purchaseDate']);
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});

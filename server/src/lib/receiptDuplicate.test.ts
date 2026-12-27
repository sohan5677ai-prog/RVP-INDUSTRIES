import { describe, expect, it, vi } from 'vitest';
import { assertNotDuplicateReceipt } from './receiptDuplicate.js';

const identity = {
  type: 'BUYER', date: new Date('2026-12-27'), amount: 5000, partyId: 'p1',
  saleDispatchId: 'd1', payer: null, reference: null,
};
function fakeTx(found: unknown) {
  const calls: string[] = [];
  return {
    calls,
    $executeRaw: vi.fn(async () => { calls.push('lock'); return 1; }),
    receipt: { findFirst: vi.fn(async (_: any) => { calls.push('look'); return found; }) },
  };
}

describe('assertNotDuplicateReceipt', () => {
  it('refuses an identical receipt from moments ago', async () => {
    await expect(assertNotDuplicateReceipt(fakeTx({ id: 'r1' }) as any, identity)).rejects.toMatchObject({ status: 409 });
  });
  it('locks before looking, so two clicks cannot both pass', async () => {
    const tx = fakeTx(null);
    await assertNotDuplicateReceipt(tx as any, identity);
    expect(tx.calls).toEqual(['lock', 'look']);
  });
  it('ignores cancelled receipts and set-offs, and keys on the invoice', async () => {
    const tx = fakeTx(null);
    await assertNotDuplicateReceipt(tx as any, identity);
    expect(tx.receipt.findFirst.mock.calls[0][0].where).toMatchObject({ saleDispatchId: 'd1', cancelledAt: null, setOffId: null });
  });
});

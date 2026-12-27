import type { Prisma } from '@prisma/client';
import { HttpError } from './httpError.js';

export const DUPLICATE_WINDOW_MS = 10_000;

export interface ReceiptIdentity {
  type: string;
  date: Date;
  amount: number;
  partyId: string | null;
  saleDispatchId: string | null;
  payer: string | null;
  reference: string | null;
}

/**
 * Refuses a receipt identical to one recorded in the last ten seconds, which is
 * a double-click rather than a second collection.
 *
 * The advisory lock is what makes it reliable: two clicks arrive milliseconds
 * apart, and without it both would look, find nothing, and both would save. The
 * second now waits for the first to commit. Call inside the saving transaction.
 */
export async function assertNotDuplicateReceipt(tx: Prisma.TransactionClient, r: ReceiptIdentity): Promise<void> {
  const key = ['receipt', r.type, r.date.toISOString(), r.amount, r.partyId, r.saleDispatchId, r.payer, r.reference].join('|');
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
  const existing = await tx.receipt.findFirst({
    where: { ...r, setOffId: null, cancelledAt: null, createdAt: { gte: new Date(Date.now() - DUPLICATE_WINDOW_MS) } },
    select: { id: true },
  });
  if (existing) {
    throw new HttpError(409, 'An identical receipt was just recorded a moment ago. Refresh to check before recording it again.');
  }
}

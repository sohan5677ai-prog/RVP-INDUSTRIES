import type { Prisma } from '@prisma/client';
import {
  companyHamaliShare,
  isVehicleExempt,
  parseQualityAdjustments,
  purchaseGst,
  qualityAdjustmentFreight,
} from '../lib/calc.js';
import { InventoryService } from './inventory.service.js';

type Money = Prisma.Decimal | number | string;

interface PurchaseForReversal {
  netWeightKg: number;
  hamaliCharge: Money;
  freightCharge: Money;
  verification: {
    finalWeightKg: number;
    billingWeightKg: number;
    pricePerKg: Money;
    billingRatePerKg: Money | null;
    totalAmount: Money;
    selfVehicleHamali: Money;
    qualityAdjustments: unknown;
  } | null;
  stockIn: { purchaseOrder: { pricePerKg: Money; hasGst: boolean } };
}

/**
 * The weight and value a purchase currently has in its black-seed silo - the
 * exact amount to take out when it is undone. Unverified, that is the recorded
 * weight at the PO price; verified, the settled weight and cost. Every undo path
 * uses this so the formula cannot drift between them.
 */
export function purchaseSiloContribution(
  purchase: PurchaseForReversal,
  isCompanyVehicle: boolean,
): { weightKg: number; cost: number } {
  const ourHamali = companyHamaliShare(Number(purchase.hamaliCharge), isCompanyVehicle);
  const freight = Number(purchase.freightCharge);
  const po = purchase.stockIn.purchaseOrder;
  const v = purchase.verification;

  if (!v) {
    return {
      weightKg: purchase.netWeightKg,
      cost: purchase.netWeightKg * Number(po.pricePerKg) + ourHamali + freight,
    };
  }

  // totalAmount is the party's payable. To get back to the GST-exclusive seed
  // value: the self-vehicle hamali and any FREIGHT adjustment came off the
  // payable but stayed in the seed, so add them back; the IGST went to Input Tax
  // Credit, so take it out. The self-vehicle kata lowered both, so it stays out.
  const igst = purchaseGst({
    hasGst: po.hasGst,
    billingWeightKg: v.billingWeightKg,
    pricePerKg: Number(v.pricePerKg),
    billingRatePerKg: v.billingRatePerKg == null ? null : Number(v.billingRatePerKg),
  }).amount;
  const qaFreight = qualityAdjustmentFreight(parseQualityAdjustments(v.qualityAdjustments));
  return {
    weightKg: v.finalWeightKg,
    cost: Number(v.totalAmount) + Number(v.selfVehicleHamali) + qaFreight + ourHamali + freight - igst,
  };
}

/**
 * Undo a Purchase completely: take its seed back out of the silo, void its
 * ledger entry, and delete the Processing, WeightVerification and Purchase rows.
 * Does NOT touch the StockIn - the caller resets or deletes it.
 */
export async function reversePurchase(tx: Prisma.TransactionClient, purchaseId: string): Promise<void> {
  const purchase = await tx.purchase.findUnique({
    where: { id: purchaseId },
    include: {
      verification: true,
      processing: true,
      stockIn: { include: { purchaseOrder: true } },
    },
  });
  if (!purchase) return;

  const company = await tx.companyProfile.findFirst();
  const isCompanyVehicle = isVehicleExempt(purchase.stockIn.lorryNumber, company?.companyVehicles);

  const { weightKg, cost } = purchaseSiloContribution(purchase, isCompanyVehicle);
  await InventoryService.updateBlackSeedInventory(tx, purchase.stockIn.loadingLocation, -weightKg, -cost);

  // Downstream rows first (FK order).
  if (purchase.processing) await tx.processing.delete({ where: { id: purchase.processing.id } });
  if (purchase.verification) await tx.weightVerification.delete({ where: { id: purchase.verification.id } });

  // Journal lines cascade on delete.
  await tx.journalEntry.deleteMany({ where: { reference: `PURCHASE-${purchase.id}` } });

  await tx.purchase.delete({ where: { id: purchase.id } });
}

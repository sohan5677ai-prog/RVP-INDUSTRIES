import { z } from 'zod';

const kg = z.coerce.number().int().positive().max(1_000_000_000);
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Start month must be YYYY-MM');

export const createSaleContractSchema = z.object({
  buyerId: z.string().min(1),
  product: z
    .enum(['HUSK', 'PAPPU', 'WASTE', 'TPS', 'SHELL', 'PRECLEANER_DUST', 'NALLA_POKKULU', 'NALLA_CHINTAPANDU'])
    .optional()
    .default('HUSK'),
  dealDate: z.coerce.date(),
  startMonth: month,
  totalQtyKg: kg,
  monthlyQtyKg: kg,
  ratePerKg: z.coerce.number().positive().max(100_000),
  priceType: z.enum(['BASE', 'DELIVERY']).optional().default('BASE'),
  gstExempt: z.boolean().optional().default(false),
  brokerId: z.string().min(1).optional().nullable(),
  brokerageRatePerKg: z.coerce.number().min(0).max(1000).optional().default(0),
  dueDays: z.coerce.number().int().min(0).max(365).optional().nullable(),
  buyerAddressId: z.string().min(1).optional().nullable(),
  notes: z.string().trim().max(2000).optional().nullable(),
});

export const updateSaleContractSchema = createSaleContractSchema.omit({ buyerId: true });

export const closeSaleContractSchema = z.object({
  /** CANCELLED writes the balance off; COMPLETED just ends the contract. */
  outcome: z.enum(['COMPLETED', 'CANCELLED']).optional().default('COMPLETED'),
  reason: z.string().trim().max(500).optional().nullable(),
});

export const linkSaleOrdersSchema = z.object({
  orderIds: z.array(z.string().min(1)).min(1).max(200),
});

export const contractTermsSchema = z.object({
  terms: z.array(z.object({ title: z.string().max(200), body: z.string().max(5000) })).max(60).nullable(),
});

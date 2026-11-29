import { z } from 'zod';

const rate = z.coerce.number().positive().max(100_000);

export const createUnfixedContractSchema = z.object({
  partyId: z.string().min(1),
  dealDate: z.coerce.date(),
  agreedQtyKg: z.coerce.number().int().positive(),
  baseRate: rate,
  priceType: z.enum(['BASE', 'DELIVERY']).optional().default('DELIVERY'),
  advancePct: z.coerce.number().min(0).max(100).optional().default(80),
  /** Fixed rupee advance limit; replaces the % when given. Null/omitted → the %. */
  advanceAmount: z.coerce.number().positive().max(10_000_000_000).optional().nullable(),
  fixDeadline: z.coerce.date(),
  notes: z.string().trim().max(2000).optional().nullable(),
});

export const updateUnfixedContractSchema = createUnfixedContractSchema.omit({ partyId: true });

export const linkPosSchema = z.object({
  poIds: z.array(z.string().min(1)).min(1).max(500),
});

export const fixContractSchema = z.object({
  /** The agreed rate - or, at the deadline, that day's market rate. */
  rate,
  fixDate: z.coerce.date().optional(),
  /** Fixing at the deadline because the party never chose a date. */
  atDeadline: z.boolean().optional().default(false),
  /** GST on the supplementary invoice. Omit to take the suggested amount. */
  gstAmount: z.coerce.number().min(0).optional().nullable(),
  suppInvoiceNo: z.string().trim().max(100).optional().nullable(),
  suppInvoiceDate: z.coerce.date().optional().nullable(),
  /** Skip the WhatsApp statement to the party. */
  skipWhatsapp: z.boolean().optional().default(false),
});

export const cancelFixSchema = z.object({
  reason: z.string().trim().min(3).max(500),
});

export const marketRateSchema = z.object({
  rate: rate.nullable(),
});

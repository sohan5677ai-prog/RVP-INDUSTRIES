import { z } from 'zod';

export const poStatusEnum = z.enum(['PENDING', 'ARRIVED', 'COMPLETED', 'CANCELLED']);

export const createPurchaseOrderSchema = z.object({
  poDate: z.coerce.date(),
  partyId: z.string().min(1),
  pricePerKg: z.coerce.number().positive(),
  priceType: z.enum(['BASE', 'DELIVERY']).optional().default('DELIVERY'),
  // Intended destination: STOCK holds the PO's pending tonnage out of the Order
  // Planner until it's actually stocked in; RVP (default) shows it as today.
  plannedLocation: z.enum(['RVP', 'STOCK']).optional().default('RVP'),
  hasGst: z.boolean().optional().default(false),
  tonnageKg: z.coerce.number().int().positive(), // already in kg (FE converts tonnes -> kg)
  lorryCount: z.preprocess((val) => (val === null || val === undefined || val === '' ? null : Number(val)), z.number().int().positive().nullable().optional()),
  // Purely a WhatsApp-message option, never stored: when the party quoted an exact
  // weight, print it in brackets after the lorry count in the confirmation.
  sendTonnageInMessage: z.boolean().optional().default(false),
  // Lorries of an unfixed-price deal: every PO in the batch joins the contract.
  unfixedContractId: z.string().min(1).optional().nullable(),
});

const emptyToUndefined = (val: unknown) => (val === '' || val === 'null' || val === 'undefined' ? undefined : val);

export const listPurchaseOrdersSchema = z.object({
  status: z.preprocess(emptyToUndefined, poStatusEnum.optional()),
  skip: z.preprocess(emptyToUndefined, z.coerce.number().int().nonnegative().optional()),
  take: z.preprocess(emptyToUndefined, z.coerce.number().int().positive().optional().default(100)),
  all: z.preprocess(emptyToUndefined, z.enum(['true', 'false']).optional()),
  // Attach each PO's order totals (ordered / arrived / balance).
  withOrder: z.preprocess(emptyToUndefined, z.enum(['true', 'false']).optional())
});

// Multipart: all values arrive as strings, so coerce.
export const createStockInSchema = z.object({
  purchaseOrderId: z.string().min(1),
  arrivalDate: z.coerce.date(),
  lorryNumber: z.string().min(1),
  invoiceNumber: z.string().min(1),
  rvpFirstWeightKg: z.coerce.number().int().positive(), // loaded/gross weight
  rvpSecondWeightKg: z.coerce.number().int().nonnegative().optional().default(0), // empty/tare weight
  billingWeightKg: z.coerce.number().int().positive(),
  // Rate (₹/kg) printed on the party's GST invoice when they bill at their BASE
  // price while the PO is quoted at the DELIVERY price. Blank/0 → billed at the PO
  // price. Drives the GST tax base only; the payable stays on the PO price.
  billingRatePerKg: z.preprocess(
    (val) => (val === null || val === undefined || val === '' ? undefined : Number(val)),
    z.number().positive().optional(),
  ),
  partyKataKg: z.coerce.number().int().positive(),
  loadingLocation: z.enum(['RVP', 'PGR COLD', 'Murugan', 'KNM Multi']).optional().default('RVP'),
  // Inward freight (₹) to bring BASE-priced stock to our location, captured at
  // arrival. Ignored downstream for DELIVERY-priced POs (freight already in price).
  freightCharge: z.coerce.number().nonnegative().optional().default(0),
  // Whole-vehicle tonnage (kg) the freight is spread over, for a SHARED lorry.
  // Empty/0 → single-party lorry, basis falls back to net weight.
  freightTonnageKg: z.preprocess(
    (val) => (val === null || val === undefined || val === '' ? undefined : Number(val)),
    z.number().int().positive().optional(),
  ),
  // Party arrived in their own vehicle → the lorry's ₹80/t hamali share is
  // deducted from their payable at verification. Multipart sends "true"/"false".
  selfVehicle: z.preprocess((val) => val === 'true' || val === true, z.boolean()).optional().default(false),
  weighbridgeTicketId: z.preprocess((val) => (val === null || val === undefined || val === '' ? undefined : String(val)), z.string().optional()),
});

export const createUrpStockInSchema = z.object({
  partyId: z.string().min(1),
  pricePerKg: z.coerce.number().positive(),
  priceType: z.enum(['BASE', 'DELIVERY']).optional().default('DELIVERY'),
  arrivalDate: z.coerce.date(),
  lorryNumber: z.string().min(1),
  invoiceNumber: z.string().optional(),
  rvpFirstWeightKg: z.coerce.number().int().positive(),
  rvpSecondWeightKg: z.coerce.number().int().nonnegative().optional().default(0),
  // Direct net-weight entry: for spot purchases with no separate tare weighment,
  // the operator ticks "enter net directly" and supplies the RVP net here. When
  // > 0 it is used as the net as-is (overriding first − second).
  rvpNetWeightKg: z.coerce.number().int().nonnegative().optional().default(0),
  billingWeightKg: z.coerce.number().int().positive(),
  // Rate (₹/kg) printed on the party's GST invoice when they bill at their BASE
  // price while the PO is quoted at the DELIVERY price. Blank/0 → billed at the PO
  // price. Drives the GST tax base only; the payable stays on the PO price.
  billingRatePerKg: z.preprocess(
    (val) => (val === null || val === undefined || val === '' ? undefined : Number(val)),
    z.number().positive().optional(),
  ),
  partyKataKg: z.coerce.number().int().positive(),
  loadingLocation: z.enum(['RVP', 'PGR COLD', 'Murugan', 'KNM Multi']).optional().default('RVP'),
  freightCharge: z.coerce.number().nonnegative().optional().default(0),
  // Shared lorry: the freight covers several parties' stock. When ticked the operator
  // enters the whole vehicle's tonnage (kg); the per-kg freight = freightCharge /
  // freightTonnageKg. Empty/0 → single-party lorry, basis falls back to net weight.
  freightTonnageKg: z.preprocess(
    (val) => (val === null || val === undefined || val === '' ? undefined : Number(val)),
    z.number().int().positive().optional(),
  ),
  hasGst: z.preprocess((val) => val === 'true', z.boolean().optional().default(false)),
  selfVehicle: z.preprocess((val) => val === 'true' || val === true, z.boolean()).optional().default(false),
  weighbridgeTicketId: z.preprocess((val) => (val === null || val === undefined || val === '' ? undefined : String(val)), z.string().optional()),
});

export const createPurchaseSchema = z.object({
  stockInId: z.string().min(1),
  // Normally the tare weighment (must be > 0). For a direct-net (URP) stock-in the
  // net was typed straight in, so 0 is allowed and the controller uses rvpFirst as
  // the net; the >0 requirement is enforced there for non-direct-net stock-ins.
  rvpSecondWeightKg: z.coerce.number().int().nonnegative(),
  hamaliRate: z.preprocess((val) => (val === null || val === undefined || val === '' ? undefined : Number(val)), z.number().nonnegative().optional()),
  // Bunker the seed is poured into - only meaningful for stock landing directly
  // at the process.
  bunkerPlace: z.enum(['A', 'B']).optional().nullable(),
  // Effective purchase date, set by the operator on the Record Purchase dialog.
  // Optional: when omitted the DB default (now) applies on create and the existing
  // value is kept on update.
  purchaseDate: z.coerce.date().optional(),
  weighbridgeTicketId: z.preprocess((val) => (val === null || val === undefined || val === '' ? undefined : String(val)), z.string().optional()),
  // Inward freight is now captured at Stock In (see createStockInSchema) and
  // sourced from the StockIn record at purchase time, not from this request.
});

export const locationEnum = z.enum(['RVP', 'PGR COLD', 'Murugan', 'KNM Multi']);

// Hamali (₹80/t unload + ₹270/t handling) and the ₹500 transport are fixed
// rates applied server-side, so they are not taken from the client.
export const createStockTransferSchema = z.object({
  fromLocation: z.enum(['PGR COLD', 'Murugan', 'KNM Multi']),
  toLocation: z.literal('RVP').optional().default('RVP'),
  weightKg: z.coerce.number().int().positive(),
  lorryNumber: z.string().optional().nullable(),
  bunkerPlace: z.enum(['A', 'B']).optional().nullable(),
  transferDate: z.coerce.date(),
});

// Tamarind shell transfer (process → Rampalli). Hamali ₹333/t and ₹500 transport
// are fixed server-side; weight + lorry + date come from the client.
export const createShellTransferSchema = z.object({
  toLocation: z.enum(['PGR COLD', 'Murugan', 'KNM Multi']).optional().default('PGR COLD'),
  material: z.string().trim().min(1).optional().default('TAMARIND SHELL'),
  weightKg: z.coerce.number().int().positive(),
  lorryNumber: z.string().optional().nullable(),
  transferDate: z.coerce.date(),
});

// Husk transfer to one of our storage locations. Same cost model as the shell
// transfer (₹333/t hamali + fixed ₹500 transport), but the destination is chosen.
export const HUSK_STORAGES = ['PGR COLD', 'Murugan', 'KNM Multi'] as const;
export const createHuskTransferSchema = z.object({
  toLocation: z.enum(HUSK_STORAGES),
  weightKg: z.coerce.number().int().positive(),
  lorryNumber: z.string().optional().nullable(),
  transferDate: z.coerce.date(),
});

// Pre-cleaner dust bought IN from an outside party. Amount (party payable) is
// derived server-side from weightKg × pricePerKg, so it is not taken from the client.
export const createDustPurchaseSchema = z.object({
  partyId: z.string().min(1),
  weightKg: z.coerce.number().int().positive(),
  pricePerKg: z.coerce.number().positive(),
  lorryNumber: z.string().optional().nullable(),
  invoiceNumber: z.string().optional().nullable(),
  purchaseDate: z.coerce.date(),
});

export const billAddableSchema = z.object({
  label: z.string().trim().min(1),
  amount: z.coerce.number().nonnegative(),
});

// One deduction row on the verification's Quality Adjustments list. Any mode
// may appear any number of times; same-mode rows add up.
export const qualityAdjustmentSchema = z.object({
  mode: z.enum(['WEIGHT', 'PRICE', 'AMOUNT', 'EXPENSE', 'FREIGHT']),
  label: z.string().trim().optional().nullable(),
  value: z.coerce.number().nonnegative(),
});

export const createVerificationSchema = z.object({
  purchaseId: z.string().min(1),
  // Legacy single-discount fields, kept for older callers.
  // Ignored when `qualityAdjustments` is supplied.
  discountType: z.enum(['WEIGHT', 'PRICE', 'AMOUNT']).optional().nullable(),
  discountValue: z.coerce.number().nonnegative().optional().default(0),
  forceExempt: z.boolean().optional().default(false),
  // Extra costs billed on top of the seed value (loading, brokerage, misc).
  // Each adds to the party's net payable and capitalises into the seed cost.
  billAddables: z.array(billAddableSchema).optional().default([]),
  // Multi-row deductions off the party's payable (quality, expense, freight).
  qualityAdjustments: z.array(qualityAdjustmentSchema).optional(),
});

export const updatePurchaseFreightCostsSchema = z.object({
  freightCharge: z.coerce.number().nonnegative().optional(),
  customHamali: z.preprocess(emptyToUndefined, z.coerce.number().nonnegative().optional().nullable()),
  customKata: z.preprocess(emptyToUndefined, z.coerce.number().nonnegative().optional().nullable()),
  customRetention: z.preprocess(emptyToUndefined, z.coerce.number().nonnegative().optional().nullable()),
  freightAdditions: z.array(z.object({ label: z.string().min(1), amount: z.coerce.number() })).optional().nullable(),
  freightDeductions: z.array(z.object({ label: z.string().min(1), amount: z.coerce.number() })).optional().nullable(),
});

export type CreatePurchaseOrderInput = z.infer<typeof createPurchaseOrderSchema>;
export type CreateStockInInput = z.infer<typeof createStockInSchema>;
export type CreatePurchaseInput = z.infer<typeof createPurchaseSchema>;
export type CreateVerificationInput = z.infer<typeof createVerificationSchema>;
export type CreateStockTransferInput = z.infer<typeof createStockTransferSchema>;
export type CreateShellTransferInput = z.infer<typeof createShellTransferSchema>;
export type CreateHuskTransferInput = z.infer<typeof createHuskTransferSchema>;
export type CreateDustPurchaseInput = z.infer<typeof createDustPurchaseSchema>;
export type UpdatePurchaseFreightCostsInput = z.infer<typeof updatePurchaseFreightCostsSchema>;

// Register-only parameters; report endpoints retain their full-history response.
export const purchaseRegisterSchema = z.object({
  skip: z.coerce.number().int().min(0).max(10_000_000).default(0),
  take: z.coerce.number().int().min(1).max(200).default(50),
  all: z.enum(['true', 'false']).optional(),
  priceType: z.enum(['ALL', 'BASE', 'DELIVERY']).default('ALL'),
  party: z.string().max(300).default('ALL'),
});

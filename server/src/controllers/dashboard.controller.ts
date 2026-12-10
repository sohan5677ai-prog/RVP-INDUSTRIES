import { logger } from '../lib/logger.js';
import type { Request, Response } from 'express';
import { prisma } from '../lib/prisma.js';
import { getHamaliRateFull, getCustomHamaliRates } from './settings.controller.js';
import { customLoadingHamali, pappuLoadingHamali, calcKataFee, isVehicleExempt, hamaliSplit } from '../lib/calc.js';

import { computeUnifiedStockEngine } from '../services/stockEngine.js';
import { buildDashboardMetrics } from '../lib/dashboardMetrics.js';
import { withCache } from '../lib/cache.js';

export async function dashboardCharts(_req: Request, res: Response) {
  const metrics = await withCache('dashboard_charts', 60, async () => {
    const [purchases, sales, counts] = await Promise.all([
      prisma.purchase.findMany({
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true, netWeightKg: true, verification: { select: { totalAmount: true } },
          stockIn: { select: { arrivalDate: true, billingWeightKg: true, partyKataKg: true,
            purchaseOrder: { select: { party: { select: { name: true } } } } } } },
      }),
      prisma.saleOrder.findMany({
        orderBy: { saleDate: 'desc' },
        select: { status: true, closedAt: true, tonnageKg: true, buyer: { select: { name: true } },
          dispatches: { select: { weightKg: true, status: true } } },
      }),
      prisma.purchaseOrder.groupBy({ by: ['status'], _count: { _all: true } }),
    ]);
    return buildDashboardMetrics(purchases, sales, counts);
  });
  res.json(metrics);
}

export async function dashboardSummary(_req: Request, res: Response) {
  const PAPPU_OUTTURN = 0.6;
  
  const { bands, totalStorageKg, totalAllocatedPappuKg } = await computeUnifiedStockEngine('MOST_EXPENSIVE_FIRST');

  const [
    pendingPOs,
    arrivedPOs,
    pendingSales,
    pappuDispatchedAgg,
    payableAgg,
  ] = await Promise.all([
    prisma.purchaseOrder.count({ where: { status: 'PENDING' } }),
    prisma.purchaseOrder.count({ where: { status: 'ARRIVED' } }),
    prisma.saleOrder.count({ where: { status: 'PENDING' } }),
    prisma.saleDispatch.aggregate({
      _sum: { weightKg: true },
      where: { saleOrder: { product: 'PAPPU' } },
    }),
    prisma.weightVerification.aggregate({ _sum: { totalAmount: true } }),
  ]);

  const pappuDispatchedKg = pappuDispatchedAgg._sum.weightKg ?? 0;
  
  // Total arrived seed = RVP seed + Storage seed.
  // The bands.arrivedBlackKg includes the total gross arrived at RVP (including transfers).
  const grossArrivedRvpKg = bands.reduce((s, b) => s + b.arrivedBlackKg, 0);
  const receivedSeedKg = grossArrivedRvpKg + totalStorageKg;

  // Black seed is depleted only when pappu is sold: each kg sold used 1/0.6 kg seed.
  // RVP remaining is given by the engine, plus un-transferred storage.
  const remainingRvpKg = bands.reduce((s, b) => s + (b.remainingBlackKg ?? 0), 0);
  const blackStockOnHandKg = Math.max(0, remainingRvpKg + totalStorageKg);

  // Pappu produced is the derived potential of all received seed (60% out-turn).
  const pappuProducedKg = Math.round(receivedSeedKg * PAPPU_OUTTURN);
  const pappuInventoryKg = Math.max(0, pappuProducedKg - pappuDispatchedKg);
  const supplierPayable = Number(payableAgg._sum.totalAmount ?? 0);

  res.json({
    pendingPOs,
    arrivedPOs,
    pendingSales,
    blackStockOnHandKg,
    pappuProducedKg,
    pappuDispatchedKg,
    pappuInventoryKg,
    supplierPayable,
  });
}

// Non-pappu byproduct revenue pooled into the "Husk" recovery view. Excludes
// Pappu (its own P&L).
const POOL_REVENUE_COST_CENTERS = [
  'HUSK', 'WASTE', 'TPS', 'PRECLEANER_DUST', 'NALLA_POKKULU', 'NALLA_CHINTAPANDU', 'SHELL',
];
// Products loaded at the ₹/tonne WASTE_LOADING rate (10% pool byproducts).
const WASTE_LOADING_PRODUCTS = new Set([
  'WASTE', 'PRECLEANER_DUST', 'NALLA_POKKULU', 'NALLA_CHINTAPANDU',
]);

// "RVP" is the company's own-orders marker (not a real commission agent).
const isOwnBroker = (name?: string | null) => (name ?? '').trim().toUpperCase() === 'RVP';

/**
 * Husk (byproduct) recovery pool for the dashboard. Pools all non-pappu byproduct
 * SALE revenue and deducts every operating cost, itemized. This is a MANAGEMENT
 * view - loading-hamali lines are recomputed from current ₹/tonne rates × dispatched
 * tonnage (so "Pappu Roasting" separates from "Pappu Loading", which the ledger
 * merges), and the four standalone reports (gunny/electricity/maintenance/drawings)
 * are read from their own tables. Nothing here is posted to the accounting ledger.
 */
export interface HuskExpenses {
  blackSeedUnloading: number;
  transferHamali: number;
  transferTransport: number;
  saleFreight: number;
  pappuShortage: number;
  huskShortage: number;
  creditNotes: number;
  pappuLoading: number;
  pappuRoasting: number;
  huskLoading: number;
  tWasteLoading: number;
  bagCutting: number;
  pappuNet: number;
  tpsBrokensPacking: number;
  tamarindByproductsPacking: number;
  tarbalFee: number;
  misc: number;
  gunnyBags: number;
  electricity: number;
  maintenance: number;
  miscExpense: number;
  subscription: number;
  storageElectricity: number;
  storageSalaries: number;
  drawingsShabri: number;
  drawingsReddy: number;
  ccInterest: number;
  termLoanInterest: number;
  loanInterestUnabsorbed: number;
  termLoanPrincipal: number;
  brokerage: number;
}

// Map frontend expense labels to their exact backend keys. Also flag the
// pappu-flagged ones so Net Profit does not double-count them.
export const HUSK_EXPENSE_META: { key: keyof HuskExpenses; label: string; pappu: boolean }[] = [
  { key: 'blackSeedUnloading', label: 'Black Seed Unloading', pappu: false },
  { key: 'transferHamali',     label: 'Byproduct Transfer Hamali', pappu: false },
  { key: 'transferTransport',  label: 'Byproduct Transfer Transport', pappu: false },
  { key: 'saleFreight',        label: 'Husk Sale Freight', pappu: false },
  { key: 'pappuShortage',      label: 'Pappu Shortage',       pappu: true  },
  { key: 'huskShortage',       label: 'Husk Shortage',        pappu: false },
  { key: 'creditNotes',        label: 'Credit Notes',         pappu: false },
  { key: 'pappuLoading',       label: 'Pappu Loading',        pappu: true  },
  { key: 'pappuRoasting',      label: 'Pappu Roasting',       pappu: true  },
  { key: 'huskLoading',        label: 'Husk Loading',         pappu: false },
  { key: 'tWasteLoading',      label: 'T-Waste Loading',      pappu: false },
  { key: 'bagCutting',         label: 'Bag Cutting',          pappu: false },
  { key: 'pappuNet',           label: 'Pappu Net (Rasi)',     pappu: true  },
  { key: 'tpsBrokensPacking',  label: 'TPS Brokens Packing',  pappu: false },
  { key: 'tamarindByproductsPacking', label: 'Tamarind Pre-cleaner & Dust', pappu: false },
  { key: 'tarbalFee',          label: 'Tarbal Fee',           pappu: false },
  // Hamali-crew MISC charges. Distinct from `miscExpense` below, which is the
  // Expenses > Miscellaneous tab - hence the qualified label.
  { key: 'misc',               label: 'Hamali Miscellaneous', pappu: false },
  { key: 'gunnyBags',          label: 'Gunny Bags (purchases)', pappu: false },
  { key: 'electricity',        label: 'Electricity',          pappu: false },
  { key: 'maintenance',        label: 'Maintenance',          pappu: false },
  { key: 'miscExpense',        label: 'Miscellaneous Expenses', pappu: false },
  { key: 'subscription',       label: 'Subscription',         pappu: false },
  { key: 'storageElectricity', label: 'Storage Electricity',  pappu: false },
  { key: 'storageSalaries',    label: 'Storage Salaries',     pappu: false },
  { key: 'drawingsShabri',     label: 'Drawings - Shabri',    pappu: false },
  { key: 'drawingsReddy',      label: 'Drawings - Reddy',     pappu: false },
  { key: 'ccInterest',         label: 'CC Interest',          pappu: false },
  { key: 'termLoanInterest',   label: 'Term Loan Interest',   pappu: false },
  { key: 'loanInterestUnabsorbed', label: 'Loan Interest (unabsorbed)', pappu: false },
  { key: 'termLoanPrincipal',  label: 'Term Loan Principal',  pappu: false },
  { key: 'brokerage',          label: 'Brokerage',            pappu: false },
];

// Husk-pool INCOME lines (Income tab): each is added on top of the pooled
// byproduct revenue, in both the dashboard recovery card and the P&L husk pool.
export interface HuskIncome {
  kataIncome: number;
  hamaliCompanyProfit: number;
  gunnySales: number;
  otherIncome: number;
  interestIncome: number;
}

export const HUSK_INCOME_META: { key: keyof HuskIncome; label: string }[] = [
  { key: 'kataIncome',          label: 'Kata Income' },
  { key: 'hamaliCompanyProfit', label: 'Hamali Company Profit' },
  { key: 'gunnySales',          label: 'Gunny Bag Sales' },
  { key: 'otherIncome',         label: 'Other Income' },
  { key: 'interestIncome',      label: 'Interest Income (Private Loans)' },
];

// Shared husk-pool computation: pooled byproduct revenue + every operating cost,
// itemized. Loading-hamali lines are recomputed from current ₹/tonne rates ×
// dispatched tonnage; the four standalone reports (gunny/electricity/maintenance/
// drawings) are read from their own tables. Used by the dashboard recovery card
// and by the P&L page's husk pool.
/** Half-open [from, to) window on a row's own business date. Omitted = all time. */
export interface DateRange { from?: Date; to?: Date }

function dateWhere(range: DateRange | undefined, field: string): Record<string, any> {
  if (!range || (!range.from && !range.to)) return {};
  const cond: Record<string, Date> = {};
  if (range.from) cond.gte = range.from;
  if (range.to) cond.lt = range.to;
  return { [field]: cond };
}

/**
 * One round of DB reads for the husk pool over `range`, row-level and with each
 * row's business date, so `assembleHuskPool` can slice the same rows into any
 * number of sub-periods without another trip to the database (the pool has only
 * a handful of connections - one ranged pool per trend bucket would starve it).
 */
async function fetchHuskPoolRows(range?: DateRange) {
  // Every source is filtered on its own business date (dispatch, purchase,
  // transfer, voucher date, ...) so a ranged pool books each line in the period
  // it happened. With no range the filters vanish and this is the all-time pool.
  const W = (field: string) => dateWhere(range, field);
  // Always a `where` (possibly `{}`, which matches everything) so Prisma's
  // inferred arg types stay a single shape.
  const ranged = (field: string): { where: Record<string, any> } => ({ where: W(field) });
  const [
    byproductDispatches,
    freightLines,
    hamaliIncomeLines,
    saleDispatchesForHamali,
    purchasesForHamali,
    hamaliRoundedRows,
    manualRows,
    gunnyByDir,
    electricityRows,
    maintenanceRows,
    miscExpenseRows,
    subscriptionRows,
    storageRows,
    drawingRows,
    interestRows,
    pappuRate,
    huskRate,
    wasteRate,
    customRates,
    shellTransfers,
    huskTransfers,
    termLoanPrincipalRows,
    stockTransferInterestRows,
    loanRepaymentRows,
    otherIncomeRows,
    gunnySaleRows,
    privateLoanInterestRows,
    brokerageDispatches,
    lockedShortageReceipts,
    issuedCreditNotes,
    purchaseKataRows,
    dustPurchasesForKata,
    saleDispatchesForKata,
    stockTransfersForKata,
    shellTransfersForKata,
    huskTransfersForKata,
    companyProfile,
  ] = await Promise.all([
      prisma.saleDispatch.findMany({
        where: { saleOrder: { product: { in: POOL_REVENUE_COST_CENTERS as any } }, ...W('dispatchDate') },
        select: {
          dispatchDate: true,
          weightKg: true,
          saleOrder: { select: { ratePerKg: true } },
        },
      }),
      // Outward freight (50050) on the pool cost centres - see saleFreight below.
      prisma.journalLine.findMany({
        where: {
          account: { code: '50050' },
          costCenter: { in: POOL_REVENUE_COST_CENTERS },
          ...(range ? { journalEntry: W('date') } : {}),
        },
        select: { debit: true, credit: true, journalEntry: { select: { date: true } } },
      }),
      // Hamali Income (40030) - see hamaliCompanyProfit below.
      prisma.journalLine.findMany({
        where: { account: { code: '40030' }, ...(range ? { journalEntry: W('date') } : {}) },
        select: { debit: true, credit: true, journalEntry: { select: { date: true } } },
      }),
      prisma.saleDispatch.findMany({
        ...ranged('dispatchDate'),
        select: {
          id: true,
          dispatchDate: true,
          weightKg: true,
          saleOrder: { select: { product: true } },
        },
      }),
      prisma.purchase.findMany({
        ...ranged('purchaseDate'),
        select: {
          id: true,
          purchaseDate: true,
          hamaliCharge: true,
          stockIn: { select: { lorryNumber: true } },
        },
      }),
      prisma.hamaliRoundedValue.findMany(),
      prisma.manualHamaliCost.findMany({ ...ranged('date'), select: { date: true, type: true, amount: true } }),
      // Purchases (debit) vs sales (credit); PAYMENT rows don't affect husk cost.
      // Read rows, not an aggregate: legacy entries have debit/credit = 0 and carry
      // the value in the old `amount`/`direction` pair, exactly as the Feroz Ledger
      // page falls back. Aggregating `debit` alone silently drops them.
      prisma.gunnyBagEntry.findMany({ ...ranged('date'), select: { date: true, type: true, direction: true, debit: true, credit: true, amount: true } }),
      prisma.electricityBill.findMany({ ...ranged('date'), select: { date: true, amount: true } }),
      prisma.maintenanceExpense.findMany({ ...ranged('date'), select: { date: true, amount: true } }),
      prisma.miscExpense.findMany({ ...ranged('date'), select: { date: true, amount: true } }),
      prisma.subscriptionCharge.findMany({ ...ranged('date'), select: { date: true, amount: true } }),
      prisma.storageMaintenanceExpense.findMany({ ...ranged('date'), select: { date: true, kind: true, amount: true } }),
      prisma.drawing.findMany({ ...ranged('date'), select: { date: true, owner: true, amount: true } }),
      prisma.interestCharge.findMany({ ...ranged('date'), select: { date: true, type: true, amount: true } }),
      getHamaliRateFull('PAPPU_LOADING'),
      getHamaliRateFull('HUSK_LOADING'),
      getHamaliRateFull('WASTE_LOADING'),
      getCustomHamaliRates(),
      prisma.shellTransfer.findMany({ ...ranged('transferDate'), select: { id: true, transferDate: true, transportCharge: true, hamaliCharge: true } }),
      prisma.huskTransfer.findMany({ ...ranged('transferDate'), select: { id: true, transferDate: true, transportCharge: true, hamaliCharge: true } }),
      prisma.termLoanPrincipal.findMany({ ...ranged('date'), select: { date: true, amount: true } }),
      // Storage-loan carrying interest: capitalised onto transferred seed vs
      // actually paid to the bank at repayment (see loan reconciliation).
      // Unranged on purpose: the unabsorbed-interest clamp works on RUNNING totals
      // (see loanInterestUnabsorbed), so it needs history from day one.
      prisma.stockTransfer.findMany({ where: { interestCharge: { gt: 0 } }, select: { transferDate: true, interestCharge: true } }),
      prisma.loanRepayment.findMany({ where: { interest: { gt: 0 } }, select: { date: true, interest: true } }),
      // ── Income-tab sources (Kata Income / Hamali Company Profit / Other Income / Gunny Sales) ──
      prisma.otherIncomeEntry.findMany({ ...ranged('date'), select: { date: true, amount: true } }),
      prisma.gunnySaleEntry.findMany({ ...ranged('date'), select: { date: true, amount: true } }),
      // Interest actually received on private loans given out (booked to 40130
      // the moment a repayment is recorded - see LedgerService.postPrivateLoanRepayment).
      prisma.privateLoanRepayment.findMany({ ...ranged('date'), select: { date: true, interest: true } }),
      // Per-broker flat brokerage per dispatch, RVP (own orders) excluded - mirrors
      // the Brokerage Ledger/Dues reports exactly, so it only lands here once a
      // shipment actually dispatches (not at order-booking time).
      prisma.saleDispatch.findMany({
        where: { saleOrder: { brokerId: { not: null } }, ...W('dispatchDate') },
        select: { dispatchDate: true, saleOrder: { select: { broker: { select: { name: true, brokerageAmount: true } } } } },
      }),
      // LOCKED weight shortages. A buyer's kata slip at delivery only ESTIMATES a
      // shortage - we learn whether they actually cut it when the money arrives, so
      // the deduction booked on the receipt is the real cost. GST-inclusive on
      // purpose: no credit note goes to the department, so the 5% is lost too.
      prisma.receipt.findMany({
        where: { type: 'BUYER', shortageAmount: { gt: 0 }, saleDispatchId: { not: null }, cancelledAt: null, ...W('date') },
        select: {
          date: true,
          shortageAmount: true,
          saleDispatch: { select: { saleOrder: { select: { product: true } } } },
        },
      }),
      // ISSUED credit notes - to capture manual/quality deductions while avoiding
      // double-counting formal shortage credit notes whose dispatches already booked
      // receipt shortages.
      prisma.creditNote.findMany({
        where: { status: 'ISSUED', ...W('noteDate') },
        select: {
          id: true,
          noteDate: true,
          taxableValue: true,
          totalAmount: true,
          saleDispatchId: true,
          saleDispatch: {
            select: {
              receipts: {
                where: { shortageAmount: { gt: 0 } },
                select: { id: true },
              },
            },
          },
        },
      }),
      prisma.purchase.findMany({ ...ranged('purchaseDate'), select: { purchaseDate: true, kataFee: true } }),
      prisma.dustPurchase.findMany({ ...ranged('purchaseDate'), select: { purchaseDate: true, weightKg: true, lorryNumber: true } }),
      prisma.saleDispatch.findMany({ ...ranged('dispatchDate'), select: { dispatchDate: true, weightKg: true, vehicleNumber: true } }),
      prisma.stockTransfer.findMany({ ...ranged('transferDate'), select: { transferDate: true, weightKg: true, lorryNumber: true } }),
      prisma.shellTransfer.findMany({ ...ranged('transferDate'), select: { transferDate: true, weightKg: true, lorryNumber: true } }),
      prisma.huskTransfer.findMany({ ...ranged('transferDate'), select: { transferDate: true, weightKg: true, lorryNumber: true } }),
      prisma.companyProfile.findFirst({ select: { companyVehicles: true } }),
    ]);
  return {
    byproductDispatches, freightLines, hamaliIncomeLines, saleDispatchesForHamali, purchasesForHamali,
    hamaliRoundedRows, manualRows, gunnyByDir, electricityRows, maintenanceRows, miscExpenseRows,
    subscriptionRows, storageRows, drawingRows, interestRows, pappuRate, huskRate, wasteRate, customRates,
    shellTransfers, huskTransfers, termLoanPrincipalRows, stockTransferInterestRows, loanRepaymentRows,
    otherIncomeRows, gunnySaleRows, privateLoanInterestRows, brokerageDispatches, lockedShortageReceipts,
    issuedCreditNotes, purchaseKataRows, dustPurchasesForKata, saleDispatchesForKata, stockTransfersForKata,
    shellTransfersForKata, huskTransfersForKata, companyProfile,
    range,
  };
}

type HuskPoolRows = Awaited<ReturnType<typeof fetchHuskPoolRows>>;
type HuskPoolResult = {
  revenue: number;
  expenses: HuskExpenses;
  income: HuskIncome;
  /** Storage-loan interest moved in the window: capitalised onto transferred seed vs paid to the bank. */
  interest: { capitalised: number; paidToBank: number };
};

/**
 * The husk pool from pre-fetched rows, optionally narrowed to `sub` (a slice of
 * the fetched range). Pure - no DB access.
 */
function assembleHuskPool(all: HuskPoolRows, sub?: DateRange): HuskPoolResult {
  const inSub = (d: Date | null | undefined) => {
    if (!sub) return true;
    if (!d) return false;
    const t = d.getTime();
    return (!sub.from || t >= sub.from.getTime()) && (!sub.to || t < sub.to.getTime());
  };
  const pick = <T,>(rows: T[], date: (r: T) => Date | null | undefined) => (sub ? rows.filter((r) => inSub(date(r))) : rows);
  const sumOf = <T,>(rows: T[], v: (r: T) => unknown) => rows.reduce((s, r) => s + Number(v(r) ?? 0), 0);
  const groupSum = <T,>(rows: T[], key: (r: T) => string, v: (r: T) => unknown) => {
    const m: Record<string, number> = {};
    for (const r of rows) m[key(r)] = (m[key(r)] ?? 0) + Number(v(r) ?? 0);
    return m;
  };

  const byproductDispatches = pick(all.byproductDispatches, (r) => r.dispatchDate);
  const freightLines = pick(all.freightLines, (r) => r.journalEntry.date);
  const hamaliIncomeLines = pick(all.hamaliIncomeLines, (r) => r.journalEntry.date);
  const saleDispatchesForHamali = pick(all.saleDispatchesForHamali, (r) => r.dispatchDate);
  const purchasesForHamali = pick(all.purchasesForHamali, (r) => r.purchaseDate);
  const { hamaliRoundedRows, pappuRate, huskRate, wasteRate, customRates, companyProfile } = all;
  const manualTotals = groupSum(pick(all.manualRows, (r) => r.date), (r) => r.type, (r) => r.amount);
  const gunnyByDir = pick(all.gunnyByDir, (r) => r.date);
  const shellTransfers = pick(all.shellTransfers, (r) => r.transferDate);
  const huskTransfers = pick(all.huskTransfers, (r) => r.transferDate);
  const brokerageDispatches = pick(all.brokerageDispatches, (r) => r.dispatchDate);
  const lockedShortageReceipts = pick(all.lockedShortageReceipts, (r) => r.date);
  const issuedCreditNotes = pick(all.issuedCreditNotes, (r) => r.noteDate);
  const dustPurchasesForKata = pick(all.dustPurchasesForKata, (r) => r.purchaseDate);
  const saleDispatchesForKata = pick(all.saleDispatchesForKata, (r) => r.dispatchDate);
  const stockTransfersForKata = pick(all.stockTransfersForKata, (r) => r.transferDate);
  const shellTransfersForKata = pick(all.shellTransfersForKata, (r) => r.transferDate);
  const huskTransfersForKata = pick(all.huskTransfersForKata, (r) => r.transferDate);

    // ── Revenue: pooled byproduct sales revenue (dispatched sales, excluding GST) ──
    const revenue = Math.round(
      byproductDispatches.reduce(
        (sum, d) => sum + d.weightKg * Number(d.saleOrder.ratePerKg),
        0,
      ) * 100,
    ) / 100;

    // ── Outward freight on DELIVERY-priced byproduct sales ──────────────────────
    // Husk & co. are normally quoted BASE (ex-works, on the buyer's lorry), which
    // posts no freight at all. When a buyer takes them at a delivery price the
    // quoted rate INCLUDES the freight, so the revenue credited above is inflated
    // by exactly the freight we then pay the lorry. Netting it here is what makes
    // the pool's byproduct income a real after-freight figure.
    //
    // Cost-centre filtered to the pool products on purpose: Pappu's freight also
    // lands on 50050 but is already deducted inside the Pappu P/L, so pulling the
    // whole account in would double-count it.
    const saleFreight = sumOf(freightLines, (l) => l.debit) - sumOf(freightLines, (l) => l.credit);

    const roundedHamaliMap = new Map<string, number>(
      hamaliRoundedRows.map((r) => [r.id, Number(r.amount)]),
    );

    // ── Dispatched tonnage & crew loading hamali (honoring persisted round-offs) ──
    let pappuLoading = 0;
    let pappuRoasting = 0;
    let huskLoading = 0;
    let tWasteLoading = 0;

    for (const d of saleDispatchesForHamali) {
      const product = d.saleOrder?.product;
      const weightKg = Number(d.weightKg || 0);
      const entryLoadId = `SALE-${d.id}-LOAD`;

      if (product === 'PAPPU') {
        const baseCrew = pappuLoadingHamali(weightKg, false, pappuRate.total, pappuRate.lorry, pappuRate.margin).crew;
        pappuLoading += roundedHamaliMap.has(entryLoadId) ? roundedHamaliMap.get(entryLoadId)! : baseCrew;

        for (const c of customRates) {
          const entryCustomId = `SALE-${d.id}-${c.key}`;
          const baseCustomCrew = customLoadingHamali(weightKg, c.total, c.lorry, c.margin).crew;
          pappuRoasting += roundedHamaliMap.has(entryCustomId) ? roundedHamaliMap.get(entryCustomId)! : baseCustomCrew;
        }
      } else if (product === 'HUSK') {
        const baseCrew = customLoadingHamali(weightKg, huskRate.total, huskRate.lorry, huskRate.margin).crew;
        huskLoading += roundedHamaliMap.has(entryLoadId) ? roundedHamaliMap.get(entryLoadId)! : baseCrew;
      } else if (WASTE_LOADING_PRODUCTS.has(product ?? '')) {
        const baseCrew = customLoadingHamali(weightKg, wasteRate.total, wasteRate.lorry, wasteRate.margin).crew;
        tWasteLoading += roundedHamaliMap.has(entryLoadId) ? roundedHamaliMap.get(entryLoadId)! : baseCrew;
      }
    }

    pappuLoading = Math.round(pappuLoading * 100) / 100;
    pappuRoasting = Math.round(pappuRoasting * 100) / 100;
    huskLoading = Math.round(huskLoading * 100) / 100;
    tWasteLoading = Math.round(tWasteLoading * 100) / 100;

    // ── Manual hamali costs grouped by type ─────────────────────────────────────
    const manual = manualTotals;
    const bagCutting = (manual['BAG_CUTTING_NORMAL'] ?? 0) + (manual['BAG_CUTTING_DISTANCE'] ?? 0);
    const pappuNet = manual['PAPPU_NET'] ?? 0;
    const tpsBrokensPacking = manual['TPS_BROKENS_PACKING'] ?? 0;
    // Pre-cleaner + its dust replaced the old single byproducts-packing type; one bucket for all three.
    const tamarindByproductsPacking =
      (manual['TAMARIND_BYPRODUCTS_PACKING'] ?? 0) + (manual['TAMARIND_PRECLEANER'] ?? 0) + (manual['PRECLEANER_DUST'] ?? 0);
    const tarbalFee = manual['TARBAL_FEE'] ?? 0;
    const misc = manual['MISC'] ?? 0;
    // NOTE: PAID entries settle the 20200 hamali payable (Dr payable / Cr cash) -
    // they are not an operating expense, so they are deliberately not summed here.

    // ── Static/Standalone Expenses ──────────
    // Byproduct (shell/husk) transfer costs ONLY. The black-seed StockTransfer
    // hamali + transport are deliberately EXCLUDED here: they are capitalised into
    // the seed's landed value (movedValue) and so are already inside the Pappu P/L
    // via COGS. Adding them here too would double-count them. Byproduct income in
    // this pool is gross revenue with no COGS, so shell/husk transfer costs are a
    // real net cost counted exactly once. (Same logic as loanInterestUnabsorbed.)
    let transferHamali = 0;
    let transferTransport = 0;

    for (const s of shellTransfers) {
      const entryId = `TX-SHELL-${s.id}`;
      const baseHamali = Number(s.hamaliCharge || 0);
      transferHamali += roundedHamaliMap.has(entryId) ? roundedHamaliMap.get(entryId)! : baseHamali;
      transferTransport += Number(s.transportCharge || 0);
    }

    for (const h of huskTransfers) {
      const entryId = `TX-HUSK-${h.id}`;
      const baseHamali = Number(h.hamaliCharge || 0);
      transferHamali += roundedHamaliMap.has(entryId) ? roundedHamaliMap.get(entryId)! : baseHamali;
      transferTransport += Number(h.transportCharge || 0);
    }

    transferHamali = Math.round(transferHamali * 100) / 100;
    transferTransport = Math.round(transferTransport * 100) / 100;

    // Purchases on Feroz Ledger are a husk-pool cost; standalone gunny sales in Income tab are income
    const gunnyBags = gunnyByDir.reduce((s, r) => {
      const debit = Number(r.debit ?? 0);
      const credit = Number(r.credit ?? 0);
      // Legacy row: both columns 0, value lives in `amount` keyed by `direction`.
      if (debit === 0 && credit === 0 && r.direction === 'PURCHASE') return s + Number(r.amount ?? 0);
      return s + debit;
    }, 0);
    const gunnySales = sumOf(pick(all.gunnySaleRows, (r) => r.date), (r) => r.amount);
    const electricity = sumOf(pick(all.electricityRows, (r) => r.date), (r) => r.amount);
    const maintenance = sumOf(pick(all.maintenanceRows, (r) => r.date), (r) => r.amount);
    const miscExpense = sumOf(pick(all.miscExpenseRows, (r) => r.date), (r) => r.amount);
    const subscription = sumOf(pick(all.subscriptionRows, (r) => r.date), (r) => r.amount);
    const storage = groupSum(pick(all.storageRows, (r) => r.date), (r) => r.kind, (r) => r.amount);
    const storageElectricity = storage['ELECTRICITY'] ?? 0;
    const storageSalaries = storage['SALARY'] ?? 0;
    const drawings = groupSum(pick(all.drawingRows, (r) => r.date), (r) => r.owner, (r) => r.amount);
    const interest = groupSum(pick(all.interestRows, (r) => r.date), (r) => r.type, (r) => r.amount);

    // Storage-loan interest sweep: interest actually PAID to the bank is the real
    // cash cost; the slice CAPITALISED onto transferred seed is already recovered
    // through Pappu COGS. What is left over — paid − capitalised — is the
    // UNABSORBED financing cost and is a genuine husk-pool expense, so it must be
    // a POSITIVE number here (every husk expense line is subtracted from the pool).
    // Clamped at zero: once capitalised interest overtakes what we have paid the
    // bank, nothing is unabsorbed — the excess is a still-owed accrual sitting on
    // 20280, not husk-pool income, so it must never credit the pool.
    //
    // For a period the clamp is applied to RUNNING totals - unabsorbed as of the
    // period end minus unabsorbed as of its start - so months add up exactly to
    // the year and the all-time figure is unchanged. A period can therefore show
    // a negative here: capitalisation catching up reverses cost booked earlier.
    const unabsorbedBefore = (t: Date | undefined) => {
      const before = (d: Date) => !t || d.getTime() < t.getTime();
      const paid = sumOf(all.loanRepaymentRows.filter((r) => before(r.date)), (r) => r.interest);
      const cap = sumOf(all.stockTransferInterestRows.filter((r) => before(r.transferDate)), (r) => r.interestCharge);
      return Math.max(0, paid - cap);
    };
    const win = sub ?? all.range;
    const loanInterestUnabsorbed = Math.round(
      (unabsorbedBefore(win?.to) - (win?.from ? unabsorbedBefore(win.from) : 0)) * 100,
    ) / 100;

    // Brokerage: each broker's own flat rate per dispatched shipment whose
    // order has a real (non-RVP) broker - mirrors the Brokerage Ledger/Dues
    // reports exactly.
    const brokerage = brokerageDispatches
      .filter((d) => !isOwnBroker(d.saleOrder.broker?.name))
      .reduce((sum, d) => sum + Number(d.saleOrder.broker?.brokerageAmount ?? 0), 0);

    // Locked shortages split into the two lines the business tracks: Pappu, and
    // everything else pooled as Husk. Neither is netted anywhere else - the Pappu
    // margin bills the full ordered tonnage and the pool's byproduct income is
    // gross dispatched value - so counting them here is the only time they land.
    let pappuShortage = 0;
    let huskShortage = 0;
    for (const r of lockedShortageReceipts) {
      const amount = Number(r.shortageAmount ?? 0);
      if (r.saleDispatch?.saleOrder.product === 'PAPPU') pappuShortage += amount;
      else huskShortage += amount;
    }

    // Manual credit notes (e.g. quality shortfalls, price corrections, trade
    // discounts). A credit note whose dispatch matches a receipt that already
    // booked a shortage is the formal document for that same shortage (counted in
    // pappuShortage / huskShortage above) - we exclude it to avoid double-counting.
    // Notes for dispatches with no receipt shortage and standalone notes are
    // genuine additional deductions.
    let creditNotesTotal = 0;
    for (const cn of issuedCreditNotes) {
      const hasReceiptShortage = (cn.saleDispatch?.receipts?.length ?? 0) > 0;
      if (hasReceiptShortage) continue;
      creditNotesTotal += Number(cn.taxableValue || cn.totalAmount || 0);
    }

    // Black Seed Unloading: exact sum of final crew payments (including any
    // round-offs configured on the Hamali Report page, matching the crew ledger).
    const companyVehiclesList = companyProfile?.companyVehicles;
    const blackSeedUnloading = Math.round(
      purchasesForHamali.reduce((sum, p) => {
        const isCompanyVehicle = isVehicleExempt(p.stockIn?.lorryNumber, companyVehiclesList);
        const s = hamaliSplit(Number(p.hamaliCharge), isCompanyVehicle);
        const entryId = `PUR-${p.id}`;
        const amt = roundedHamaliMap.has(entryId) ? roundedHamaliMap.get(entryId)! : s.crew;
        return sum + amt;
      }, 0) * 100,
    ) / 100;

    const expenses: HuskExpenses = {
      blackSeedUnloading,
      transferHamali,
      transferTransport,
      saleFreight,
      pappuShortage: Math.round(pappuShortage * 100) / 100,
      huskShortage: Math.round(huskShortage * 100) / 100,
      creditNotes: Math.round(creditNotesTotal * 100) / 100,
      pappuLoading,
      pappuRoasting,
      huskLoading,
      tWasteLoading,
      bagCutting,
      pappuNet,
      tpsBrokensPacking,
      tamarindByproductsPacking,
      tarbalFee,
      misc,
      gunnyBags,
      electricity,
      maintenance,
      miscExpense,
      subscription,
      storageElectricity,
      storageSalaries,
      drawingsShabri: drawings['SHABRI'] ?? 0,
      drawingsReddy: drawings['REDDY'] ?? 0,
      ccInterest: interest['CC'] ?? 0,
      termLoanInterest: interest['TERM_LOAN'] ?? 0,
      loanInterestUnabsorbed,
      termLoanPrincipal: sumOf(pick(all.termLoanPrincipalRows, (r) => r.date), (r) => r.amount),
      brokerage,
    };

    // ── Hamali Company Profit: every hamali margin (purchase unloading + sale
    // loading + stock-transfer legs) posts to GL 40030 "Hamali Income" at the
    // moment it's booked (see ledger.service.ts). Summing that account directly
    // is exact and avoids re-deriving the per-row margin split here.
    const hamaliCompanyProfit = sumOf(hamaliIncomeLines, (l) => l.credit) - sumOf(hamaliIncomeLines, (l) => l.debit);

    // ── Kata Income: the weighbridge fee collected across every lorry (purchase,
    // dust buy, sale freight, byproduct transfer) - mirrors the Kata Report ledger.
    // Purchase.kataFee is already exemption-aware (computed at StockIn time); the
    // rest are recomputed the same way the Kata Report does client-side.
    const companyVehicles = companyProfile?.companyVehicles;
    const exempt = (lorry: string | null | undefined) => isVehicleExempt(lorry, companyVehicles);
    const purchaseKata = sumOf(pick(all.purchaseKataRows, (r) => r.purchaseDate), (r) => r.kataFee);
    const dustKata = dustPurchasesForKata.reduce((s, d) => s + calcKataFee(d.weightKg, exempt(d.lorryNumber)), 0);
    const saleKata = saleDispatchesForKata.reduce((s, d) => s + calcKataFee(d.weightKg, exempt(d.vehicleNumber)), 0);
    const transferKata =
      stockTransfersForKata.reduce((s, t) => s + calcKataFee(t.weightKg, exempt(t.lorryNumber)), 0) +
      shellTransfersForKata.reduce((s, t) => s + calcKataFee(t.weightKg, exempt(t.lorryNumber)), 0) +
      huskTransfersForKata.reduce((s, t) => s + calcKataFee(t.weightKg, exempt(t.lorryNumber)), 0);
    const kataIncome = purchaseKata + dustKata + saleKata + transferKata;

    const income: HuskIncome = {
      kataIncome,
      hamaliCompanyProfit,
      gunnySales,
      otherIncome: sumOf(pick(all.otherIncomeRows, (r) => r.date), (r) => r.amount),
      interestIncome: sumOf(pick(all.privateLoanInterestRows, (r) => r.date), (r) => r.interest),
    };

  // The interest rows are fetched unranged (running totals for the clamp
  // above), so narrow them to this window explicitly.
  const iw = sub ?? all.range;
  const inWin = (d: Date) => !iw || ((!iw.from || d >= iw.from) && (!iw.to || d < iw.to));
  const interestWindow = {
    capitalised: Math.round(sumOf(all.stockTransferInterestRows.filter((r) => inWin(r.transferDate)), (r) => r.interestCharge) * 100) / 100,
    paidToBank: Math.round(sumOf(all.loanRepaymentRows.filter((r) => inWin(r.date)), (r) => r.interest) * 100) / 100,
  };

  return { revenue, expenses, income, interest: interestWindow };
}

// Successful API writes invalidate this shared result through routes/index.ts.
async function computeHuskPoolUncached(range?: DateRange): Promise<HuskPoolResult> {
  return assembleHuskPool(await fetchHuskPoolRows(range));
}

/**
 * The husk pool for each bucket from ONE fetch over `range` (buckets must lie
 * inside it). Used by the P&L trend series.
 */
export async function computeHuskPoolBuckets(range: DateRange, buckets: DateRange[]): Promise<HuskPoolResult[]> {
  const rows = await fetchHuskPoolRows(range);
  return buckets.map((b) => assembleHuskPool(rows, b));
}

export function computeHuskPool(range?: DateRange) {
  if (!range || (!range.from && !range.to)) return withCache('husk_pool', 60, () => computeHuskPoolUncached());
  const key = `husk_pool:${range.from?.toISOString() ?? ''}:${range.to?.toISOString() ?? ''}`;
  return withCache(key, 60, () => computeHuskPoolUncached(range));
}

// Dashboard husk-recovery card: full itemized pool (includes pappu-flagged costs).
export async function huskPnl(_req: Request, res: Response) {
  const { revenue, expenses, income } = await computeHuskPool();
  const totalExpenses = Object.values(expenses).reduce((s, v) => s + v, 0);
  const totalIncomeAdd = Object.values(income).reduce((s, v) => s + v, 0);
  const netRecovery = revenue + totalIncomeAdd - totalExpenses;
  res.json({ revenue, expenses, income, totalExpenses, totalIncomeAdd, netRecovery });
}

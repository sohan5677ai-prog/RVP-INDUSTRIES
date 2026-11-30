import type { Request, Response } from 'express';
import { prisma } from '../lib/prisma.js';
import { HttpError } from '../lib/httpError.js';
import { loadUnfixedAdjustments, type UnfixedAdjustmentRow } from './unfixedContract.controller.js';
import { InventoryService } from '../services/inventory.service.js';
import { computePappuOrderMargins } from './inventory.controller.js';
import { computeHuskPool, computeHuskPoolBuckets, HUSK_EXPENSE_META, HUSK_INCOME_META, type DateRange } from './dashboard.controller.js';
import { istCalendar, istMidnight, istFinancialYearStart } from '../lib/istDate.js';
import { withCache } from '../lib/cache.js';

// ---------------------------------------------------------------------------
// Tally-style grouped reporting. Every ledger's closing balance is SIGNED:
// +Dr (assets/expenses) / −Cr (liabilities/income/capital) = openingBalance +
// Σdebit − Σcredit. Groups roll their ledgers' and child groups' closings up
// into a signed subtotal. The Balance Sheet ties because the seeded opening
// trial balance nets to zero and every journal entry is itself balanced.
// ---------------------------------------------------------------------------

interface LedgerNode {
  id: string;
  code: string;
  name: string;
  type: string;
  openingBalance: number;
  debits: number;
  credits: number;
  closing: number; // signed: +Dr / −Cr
}

interface GroupNode {
  id: string;
  name: string;
  nature: 'ASSETS' | 'LIABILITIES' | 'INCOME' | 'EXPENSES';
  statement: 'BALANCE_SHEET' | 'PROFIT_LOSS';
  sortOrder: number;
  ledgers: LedgerNode[];
  children: GroupNode[];
  subtotal: number; // signed
}

function r2(n: number): number {
  return Math.round(n * 100) / 100;
}

// Load every live (non-deprecated) ledger with its signed closing balance.
async function loadLedgerBalances(): Promise<LedgerNode[]> {
  const [accounts, sums] = await Promise.all([
    prisma.account.findMany({ where: { isDeprecated: false } }),
    prisma.journalLine.groupBy({
      by: ['accountId'],
      _sum: { debit: true, credit: true },
    }),
  ]);
  const sumMap = new Map(
    sums.map((s) => [s.accountId, { d: Number(s._sum.debit ?? 0), c: Number(s._sum.credit ?? 0) }])
  );
  return accounts.map((a) => {
    const s = sumMap.get(a.id) ?? { d: 0, c: 0 };
    const opening = Number(a.openingBalance);
    return {
      id: a.id,
      code: a.code,
      name: a.name,
      type: a.type,
      openingBalance: opening,
      debits: r2(s.d),
      credits: r2(s.c),
      closing: r2(opening + s.d - s.c),
    };
  });
}

// Build the full group tree with rolled-up signed subtotals.
async function buildGroupTree(): Promise<GroupNode[]> {
  const [groups, ledgers] = await Promise.all([
    prisma.accountGroup.findMany(),
    loadLedgerBalances(),
  ]);

  const ledgersByGroup = new Map<string, LedgerNode[]>();
  // Map each ledger to its group (groupId lives on the account row).
  const accountGroupIds = await prisma.account.findMany({
    where: { isDeprecated: false },
    select: { id: true, groupId: true },
  });
  const gidById = new Map(accountGroupIds.map((a) => [a.id, a.groupId]));
  for (const l of ledgers) {
    const gid = gidById.get(l.id);
    if (!gid) continue;
    const arr = ledgersByGroup.get(gid) ?? [];
    arr.push(l);
    ledgersByGroup.set(gid, arr);
  }

  const childrenByParent = new Map<string | null, typeof groups>();
  for (const g of groups) {
    const key = g.parentId ?? null;
    const arr = childrenByParent.get(key) ?? [];
    arr.push(g);
    childrenByParent.set(key, arr);
  }

  const byCode = (a: LedgerNode, b: LedgerNode) => a.code.localeCompare(b.code);

  function build(g: (typeof groups)[number]): GroupNode {
    const childGroups = (childrenByParent.get(g.id) ?? [])
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map(build);
    const leds = (ledgersByGroup.get(g.id) ?? []).sort(byCode);
    const subtotal = r2(
      leds.reduce((s, l) => s + l.closing, 0) + childGroups.reduce((s, c) => s + c.subtotal, 0)
    );
    return {
      id: g.id,
      name: g.name,
      nature: g.nature as GroupNode['nature'],
      statement: g.statement as GroupNode['statement'],
      sortOrder: g.sortOrder,
      ledgers: leds,
      children: childGroups,
      subtotal,
    };
  }

  return (childrenByParent.get(null) ?? [])
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map(build);
}

// Current-period net profit from the P&L statement groups (perpetual basis:
// COGS already relieves stock, so no opening/closing-stock adjustment needed).
function currentPeriodNetProfit(roots: GroupNode[]): {
  totalIncome: number;
  totalExpenses: number;
  netProfit: number;
} {
  const pl = roots.filter((r) => r.statement === 'PROFIT_LOSS');
  const totalIncome = r2(
    pl.filter((r) => r.nature === 'INCOME').reduce((s, r) => s - r.subtotal, 0)
  ); // income is Cr → −signed = positive
  const totalExpenses = r2(
    pl.filter((r) => r.nature === 'EXPENSES').reduce((s, r) => s + r.subtotal, 0)
  );
  return { totalIncome, totalExpenses, netProfit: r2(totalIncome - totalExpenses) };
}

export async function listAccounts(_req: Request, res: Response) {
  const tree = await buildGroupTree();
  res.json(tree);
}

// ── Tally Balance Sheet: two-column (Liabilities | Assets) display amounts.
//    Liabilities/Capital shown Cr-positive; Assets shown Dr-positive. ──
type DisplayNode = {
  name: string;
  amount: number;
  code?: string;
  ledgers?: { code: string; name: string; amount: number }[];
  children?: DisplayNode[];
};

function toDisplay(node: GroupNode, crPositive: boolean): DisplayNode {
  const sign = crPositive ? -1 : 1;
  return {
    name: node.name,
    amount: r2(sign * node.subtotal),
    ledgers: node.ledgers.map((l) => ({ code: l.code, name: l.name, amount: r2(sign * l.closing) })),
    children: node.children.map((c) => toDisplay(c, crPositive)),
  };
}

export async function getBalanceSheet(_req: Request, res: Response) {
  const roots = await buildGroupTree();
  const { totalIncome, totalExpenses, netProfit } = currentPeriodNetProfit(roots);

  const bs = roots.filter((r) => r.statement === 'BALANCE_SHEET');
  const assets = bs
    .filter((r) => r.nature === 'ASSETS')
    .map((r) => toDisplay(r, false));

  const liabilities = bs
    .filter((r) => r.nature === 'LIABILITIES')
    .map((r) => {
      const d = toDisplay(r, true);
      // Inject the current-period net profit into the Profit & Loss A/c group.
      if (r.name === 'Profit & Loss A/c') {
        d.ledgers = [
          ...(d.ledgers ?? []),
          { code: '-', name: 'Current Period (Net Profit)', amount: r2(netProfit) },
        ];
        d.amount = r2(d.amount + netProfit);
      }
      return d;
    });

  const assetsTotal = r2(assets.reduce((s, g) => s + g.amount, 0));
  const liabilitiesTotal = r2(liabilities.reduce((s, g) => s + g.amount, 0));

  res.json({
    asOf: new Date().toISOString(),
    liabilities,
    assets,
    totals: {
      liabilities: liabilitiesTotal,
      assets: assetsTotal,
      difference: r2(liabilitiesTotal - assetsTotal),
      balanced: Math.abs(liabilitiesTotal - assetsTotal) < 1,
    },
    profitAndLoss: { totalIncome, totalExpenses, netProfit },
  });
}

// ── Profit & Loss (management view) ──
//   Pappu P/L (from the per-order margins report) is the core-product result.
//   The "husk pool" collects ALL byproduct income (husk/shell/waste/etc.) and
//   absorbs every operating overhead. A pool surplus is added to the Pappu P/L;
//   a pool deficit is deducted from it. The remainder is the net P/L.
/**
 * The P&L numbers, decoupled from the Express req/res so the WhatsApp owner
 * digest (whatsappJobs.ts) can pull the same `totals.netProfit` the P&L page
 * headlines without faking a response object.
 */
/** The non-pool P&L inputs over `range`, row-level with dates (see assemble). */
async function fetchPlRows(range?: DateRange) {
  const dispatchWhere: any = range && (range.from || range.to)
    ? { dispatchDate: { ...(range.from ? { gte: range.from } : {}), ...(range.to ? { lt: range.to } : {}) } }
    : undefined;
  const [byproductOrders, pappuMargins, fixedContracts] = await Promise.all([
    prisma.saleOrder.findMany({
      where: { product: { not: 'PAPPU' } },
      // Three fields feed the byproduct income map below; the rest of the order
      // row is dead weight on every P&L load.
      select: {
        product: true,
        ratePerKg: true,
        dispatches: { where: dispatchWhere, select: { weightKg: true, dispatchDate: true } },
      },
    }),
    computePappuOrderMargins(),
    // Unfixed-price contracts already fixed: the price difference (GST excluded -
    // it is input credit) is a purchase cost the Pappu margins never saw, since
    // those were struck at the base rate.
    prisma.unfixedContract.findMany({
      where: { status: 'FIXED' },
      select: { id: true, contractNo: true, fixDate: true, finalRate: true, upliftAmount: true, party: { select: { name: true } } },
      orderBy: { fixDate: 'asc' },
    }),
  ]);
  return { byproductOrders, pappuMargins, fixedContracts };
}

export async function computeProfitLossSummary(range?: DateRange) {
  const [huskPool, rows] = await Promise.all([computeHuskPool(range), fetchPlRows(range)]);
  return assembleProfitLoss(rows, huskPool, range);
}

/** P&L for each bucket from one fetch over `range` (buckets inside it). */
export async function computeProfitLossBuckets(range: DateRange, list: DateRange[]) {
  const [pools, rows] = await Promise.all([computeHuskPoolBuckets(range, list), fetchPlRows(range)]);
  return list.map((b, i) => assembleProfitLoss(rows, pools[i], b));
}

function assembleProfitLoss(
  rows: Awaited<ReturnType<typeof fetchPlRows>>,
  huskPool: Awaited<ReturnType<typeof computeHuskPool>>,
  range?: DateRange,
) {
  const inRange = (d: Date | string | null | undefined) => {
    if (!range) return true;
    if (d == null) return false;
    const t = new Date(d).getTime();
    if (range.from && t < range.from.getTime()) return false;
    if (range.to && t >= range.to.getTime()) return false;
    return true;
  };
  const { pappuMargins: pappuMarginsAll, fixedContracts: fixedContractsAll } = rows;
  const byproductOrders = rows.byproductOrders.map((so) => ({
    ...so,
    dispatches: so.dispatches.filter((d) => inRange(d.dispatchDate)),
  }));

  // Ranged attribution: a locked Pappu order lands in the period its costs
  // froze (fully dispatched); an estimated one in its sale period; an unfixed
  // contract's uplift in the period it was fixed.
  const fixedContracts = fixedContractsAll.filter((c) => inRange(c.fixDate));
  const pappuMargins = pappuMarginsAll.filter((m) => inRange(m.costFrozenAt ?? m.saleDate));
  const unfixedLines = fixedContracts
    .map((c) => ({
      id: c.id,
      contractNo: c.contractNo,
      partyName: c.party.name,
      fixDate: c.fixDate,
      finalRate: Number(c.finalRate ?? 0),
      amount: r2(Number(c.upliftAmount ?? 0)),
    }))
    .filter((l) => Math.abs(l.amount) >= 0.005);
  const unfixedAdjustmentTotal = r2(unfixedLines.reduce((s, l) => s + l.amount, 0));

  // Estimated Pappu P/L = Σ per-order margin (all orders).
  const pappuEstimatedProfit = r2(pappuMargins.reduce((s, m) => s + m.margin, 0));
  // Locked Pappu P/L = Σ per-order margin (only orders whose costs are frozen/fully dispatched).
  const lockedMargins = pappuMargins.filter((m) => m.costFrozenAt != null);
  const pappuLockedProfit = r2(lockedMargins.reduce((s, m) => s + m.margin, 0));
  const pappuRevenue = r2(lockedMargins.reduce((s, m) => s + m.revenue, 0));
  const pappuSeedCost = r2(lockedMargins.reduce((s, m) => s + m.seedCost, 0));
  const pappuFreight = r2(lockedMargins.reduce((s, m) => s + m.freight, 0));
  const pappuKg = Math.round(lockedMargins.reduce((s, m) => s + m.orderedKg, 0));
  const pappuSeedKg = Math.round(lockedMargins.reduce((s, m) => s + m.seedKg, 0));

  // Byproduct income = actually dispatched non-Pappu sales (GST is pass-through, excluded).
  const incomeByProduct = new Map<string, number>();
  for (const so of byproductOrders) {
    const rate = Number(so.ratePerKg);
    const dispatchedKg = so.dispatches.reduce((s, d) => s + d.weightKg, 0);
    if (dispatchedKg <= 0) continue;
    incomeByProduct.set(so.product, r2((incomeByProduct.get(so.product) ?? 0) + dispatchedKg * rate));
  }
  const byproducts = [...incomeByProduct.entries()]
    .map(([product, amount]) => ({ product, amount: r2(amount) }))
    .sort((a, b) => b.amount - a.amount);
  const byproductIncome = r2(byproducts.reduce((s, b) => s + b.amount, 0));

  // Overhead = the FULL itemized husk-pool operating costs, matching the dashboard
  // recovery card line-for-line - including the pappu-flagged lines (Pappu Loading /
  // Roasting / Net), which per business instruction are deducted here as well.
  const overheadLedgers = HUSK_EXPENSE_META
    .map((m) => ({ code: m.key, name: m.label, amount: r2(huskPool.expenses[m.key]) }))
    .filter((l) => Math.abs(l.amount) >= 0.005)
    .sort((a, b) => b.amount - a.amount);
  const overheadExpenses = r2(overheadLedgers.reduce((s, l) => s + l.amount, 0));

  // Income tab streams (Kata Income, Hamali Company Profit, Gunny Sales, Other
  // Income) - added to the husk pool as income, same as the byproduct sales.
  const incomeLines = HUSK_INCOME_META
    .map((m) => ({ code: m.key, name: m.label, amount: r2(huskPool.income[m.key]) }))
    .filter((l) => Math.abs(l.amount) >= 0.005)
    .sort((a, b) => b.amount - a.amount);
  const otherIncomeTotal = r2(incomeLines.reduce((s, l) => s + l.amount, 0));

  const huskPoolNet = r2(byproductIncome + otherIncomeTotal - overheadExpenses); // surplus + / deficit −
  const estimatedNetProfit = r2(pappuEstimatedProfit + huskPoolNet - unfixedAdjustmentTotal);
  const lockedNetProfit = r2(pappuLockedProfit + huskPoolNet - unfixedAdjustmentTotal);

  return {
    period: (range?.to ? new Date(range.to.getTime() - 1) : new Date()).toISOString(),
    from: range?.from?.toISOString() ?? null,
    to: range?.to?.toISOString() ?? null,
    pappu: {
      profitLoss: pappuLockedProfit,
      revenue: pappuRevenue,
      seedCost: pappuSeedCost,
      freight: pappuFreight,
      kg: pappuKg,
      seedKg: pappuSeedKg,
      lockedProfit: pappuLockedProfit,
      estimatedProfit: pappuEstimatedProfit,
      orders: lockedMargins.length,
      totalOrders: pappuMargins.length,
    },
    huskPool: {
      byproductIncome,
      byproducts,
      otherIncomeTotal,
      incomeLines,
      overheadExpenses,
      overheadLedgers,
      net: huskPoolNet,
      isDeficit: huskPoolNet < 0,
    },
    unfixedAdjustments: {
      total: unfixedAdjustmentTotal,
      lines: unfixedLines,
    },
    // Financing cost picture for the window. `capitalised` rode into seed cost
    // (so sits inside Pappu COGS once that seed sells); `unabsorbed`, CC and
    // term-loan interest are husk-pool overheads.
    interest: {
      capitalised: huskPool.interest.capitalised,
      paidToBank: huskPool.interest.paidToBank,
      unabsorbed: r2(huskPool.expenses.loanInterestUnabsorbed),
      cc: r2(huskPool.expenses.ccInterest),
      termLoan: r2(huskPool.expenses.termLoanInterest),
    },
    totals: {
      netProfit: lockedNetProfit,
      lockedNetProfit,
      estimatedNetProfit,
      isProfit: lockedNetProfit >= 0,
    },
  };
}

// ── Ranged P&L + comparison + trend series ──────────────────────────────────
// GET /reports/profit-loss?from=YYYY-MM-DD&to=YYYY-MM-DD&compare=prev|yoy|none
//   from/to are inclusive IST calendar days; both omitted = all time.
// GET /reports/profit-loss/series?from=..&to=..&granularity=auto|week|month
//   One compact KPI row per bucket, for the trend lines/sparklines.

function parseDay(v: unknown): { y: number; m: number; d: number } | null {
  if (typeof v !== 'string') return null;
  const mt = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!mt) return null;
  return { y: Number(mt[1]), m: Number(mt[2]), d: Number(mt[3]) };
}

function parseRange(q: Request['query']): DateRange | undefined {
  const f = parseDay(q.from);
  const t = parseDay(q.to);
  if ((q.from && !f) || (q.to && !t)) throw new HttpError(400, 'from/to must be YYYY-MM-DD');
  if (!f && !t) return undefined;
  const range: DateRange = {
    from: f ? istMidnight(f.y, f.m, f.d) : undefined,
    to: t ? istMidnight(t.y, t.m, t.d + 1) : undefined, // inclusive day -> half-open
  };
  if (range.from && range.to && range.from >= range.to) throw new HttpError(400, 'from must be on or before to');
  return range;
}

const DAY_MS = 86_400_000;

/** Same-length window immediately before, or the same dates one year earlier. */
function comparisonRange(range: DateRange, mode: string): DateRange | undefined {
  if (!range.from || !range.to) return undefined;
  if (mode === 'yoy') {
    const shift = (d: Date) => {
      const c = istCalendar(d);
      return istMidnight(c.year - 1, c.month, c.day);
    };
    return { from: shift(range.from), to: shift(range.to) };
  }
  if (mode === 'prev') {
    const len = range.to.getTime() - range.from.getTime();
    return { from: new Date(range.from.getTime() - len), to: new Date(range.from) };
  }
  return undefined;
}

type PlSummary = Awaited<ReturnType<typeof computeProfitLossSummary>>;

/** The headline KPIs the page charts, derived from one summary. */
function kpisOf(s: PlSummary) {
  const revenue = r2(s.pappu.revenue + s.huskPool.byproductIncome + s.huskPool.otherIncomeTotal);
  const net = s.totals.lockedNetProfit;
  const tonnes = s.pappu.kg / 1000;
  return {
    revenue,
    pappuRevenue: s.pappu.revenue,
    pappuProfit: s.pappu.lockedProfit,
    byproductIncome: s.huskPool.byproductIncome,
    otherIncome: s.huskPool.otherIncomeTotal,
    overheads: s.huskPool.overheadExpenses,
    huskPoolNet: s.huskPool.net,
    unfixedAdjustment: s.unfixedAdjustments.total,
    netProfit: net,
    netMarginPct: revenue > 0 ? r2((net / revenue) * 100) : null,
    pappuMarginPct: s.pappu.revenue > 0 ? r2((s.pappu.lockedProfit / s.pappu.revenue) * 100) : null,
    overheadPct: revenue > 0 ? r2((s.huskPool.overheadExpenses / revenue) * 100) : null,
    pappuTonnes: r2(tonnes),
    profitPerTonne: tonnes > 0 ? r2(net / tonnes) : null,
    lockedOrders: s.pappu.orders,
  };
}

export async function getProfitLoss(req: Request, res: Response) {
  const range = parseRange(req.query);
  const compare = typeof req.query.compare === 'string' ? req.query.compare : 'none';
  const cmpRange = range ? comparisonRange(range, compare) : undefined;
  const [current, previous] = await Promise.all([
    computeProfitLossSummary(range),
    cmpRange ? computeProfitLossSummary(cmpRange) : Promise.resolve(null),
  ]);
  res.json({
    ...current,
    kpis: kpisOf(current),
    comparison: previous && cmpRange
      ? {
          mode: compare,
          from: cmpRange.from!.toISOString(),
          to: cmpRange.to!.toISOString(),
          summary: previous,
          kpis: kpisOf(previous),
        }
      : null,
  });
}

/** Bucket boundaries (IST) covering [from, to). Weeks start Monday. */
function buckets(range: Required<DateRange>, granularity: 'week' | 'month') {
  const out: { from: Date; to: Date; label: string }[] = [];
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const c = istCalendar(range.from);
  let start: Date;
  if (granularity === 'month') {
    start = istMidnight(c.year, c.month, 1);
  } else {
    const dow = new Date(Date.UTC(c.year, c.month - 1, c.day)).getUTCDay(); // 0 = Sun
    start = istMidnight(c.year, c.month, c.day - ((dow + 6) % 7));
  }
  while (start < range.to) {
    const sc = istCalendar(start);
    const end = granularity === 'month'
      ? istMidnight(sc.year, sc.month + 1, 1)
      : istMidnight(sc.year, sc.month, sc.day + 7);
    // Clip the outer buckets to the requested window.
    const from = start < range.from ? range.from : start;
    const lc = istCalendar(from);
    const label = granularity === 'month'
      ? `${MONTHS[lc.month - 1]} ${String(lc.year).slice(2)}`
      : `${lc.day} ${MONTHS[lc.month - 1]}`;
    out.push({ from, to: end > range.to ? range.to : end, label });
    start = end;
  }
  return out;
}

export async function getProfitLossSeries(req: Request, res: Response) {
  let range = parseRange(req.query);
  const now = new Date();
  const today = istCalendar(now);
  const tomorrow = istMidnight(today.year, today.month, today.day + 1);
  // All time / open-ended start: chart the current financial year to date.
  if (!range?.from) {
    const fy = istFinancialYearStart(now);
    range = { from: istMidnight(fy, 4, 1), to: range?.to ?? tomorrow };
  }
  if (!range.to) range = { ...range, to: tomorrow };
  const full = range as Required<DateRange>;
  const spanDays = (full.to.getTime() - full.from.getTime()) / DAY_MS;
  const g = req.query.granularity;
  const granularity: 'week' | 'month' =
    g === 'week' || g === 'month' ? g : spanDays > 92 ? 'month' : 'week';
  let list = buckets(full, granularity);
  // Cap the work: each bucket is a full ranged P&L.
  const MAX = granularity === 'month' ? 24 : 26;
  if (list.length > MAX) list = list.slice(list.length - MAX);

  // One fetch over the charted span, sliced per bucket in memory. Each point
  // also carries its overheads per ledger (for the stacked overheads chart).
  const seriesFor = (bucketList: typeof list) => {
    const span = { from: bucketList[0].from, to: bucketList[bucketList.length - 1].to };
    const key = `pl_series:${granularity}:${span.from.toISOString()}:${span.to.toISOString()}`;
    return withCache(key, 120, async () => {
      const sums = await computeProfitLossBuckets(span, bucketList);
      // Daily market prices (real quotes only - ESTIMATED rows are derived from
      // our own PO / sale prices, so averaging them in would be circular).
      const dayOf = (d: Date) => {
        const c = istCalendar(d);
        return `${c.year}-${String(c.month).padStart(2, '0')}-${String(c.day).padStart(2, '0')}`;
      };
      const prices = await prisma.marketPrice.findMany({
        where: { day: { gte: dayOf(span.from), lt: dayOf(span.to) }, status: 'CONFIRMED', source: { not: 'ESTIMATED' } },
        select: { commodity: true, day: true, rate: true },
      });
      const avgPrice = (commodity: 'BLACK_SEED' | 'WHITE_PAPPU', from: Date, to: Date) => {
        const lo = dayOf(from), hi = dayOf(to);
        const rows = prices.filter((p) => p.commodity === commodity && p.day >= lo && p.day < hi);
        return rows.length ? r2(rows.reduce((a, p) => a + Number(p.rate), 0) / rows.length) : null;
      };
      return bucketList.map((b, i) => {
        const s = sums[i];
        return {
          label: b.label,
          from: b.from.toISOString(),
          to: b.to.toISOString(),
          ...kpisOf(s),
          overheadsByLedger: Object.fromEntries(s.huskPool.overheadLedgers.map((l) => [l.code, l.amount])),
          pappuSeedCost: s.pappu.seedCost,
          pappuFreight: s.pappu.freight,
          pappuSeedKg: s.pappu.seedKg,
          interest: s.interest,
          marketBlackSeed: avgPrice('BLACK_SEED', b.from, b.to),
          marketWhitePappu: avgPrice('WHITE_PAPPU', b.from, b.to),
        };
      });
    });
  };

  // Optional comparison series (same granularity, aligned by bucket index) for
  // the cumulative-profit chart: compare=yoy (same dates last year) or prev.
  const cmpMode = req.query.compare;
  const charted = { from: list[0].from, to: list[list.length - 1].to };
  const cmpRange = cmpMode === 'yoy' || cmpMode === 'prev' ? comparisonRange(charted, cmpMode) : undefined;
  const cmpList = cmpRange?.from && cmpRange.to ? buckets(cmpRange as Required<DateRange>, granularity).slice(0, list.length) : [];

  // Sequential on purpose: each is ~37 queries and the DB pool has 5 slots.
  const points = await seriesFor(list);
  const previous = cmpList.length ? await seriesFor(cmpList) : null;
  const ledgerNames = Object.fromEntries(HUSK_EXPENSE_META.map((m) => [m.key, m.label]));
  res.json({ granularity, points, previous, ledgerNames });
}

// GET /reports/profit-loss/orders?from=..&to=..
//   Every Pappu order LOCKED (fully dispatched, costs frozen) in the window -
//   the same attribution the P&L uses - for the per-order distribution and
//   the top/bottom buyer, order and route tables.
export async function getProfitLossOrders(req: Request, res: Response) {
  const range = parseRange(req.query);
  const inRange = (d: Date | string) => {
    if (!range) return true;
    const t = new Date(d).getTime();
    return (!range.from || t >= range.from.getTime()) && (!range.to || t < range.to.getTime());
  };
  const margins = (await computePappuOrderMargins()).filter((m) => m.costFrozenAt != null && inRange(m.costFrozenAt));
  const numbers = await prisma.saleOrder.findMany({
    where: { id: { in: margins.map((m) => m.orderId) } },
    select: { id: true, orderNumber: true },
  });
  const numberOf = new Map(numbers.map((n) => [n.id, n.orderNumber]));
  res.json(margins.map((m) => ({
    orderId: m.orderId,
    orderNumber: numberOf.get(m.orderId) ?? null,
    buyer: m.buyer,
    destination: m.destination,
    saleDate: m.saleDate,
    lockedAt: m.costFrozenAt,
    kg: m.orderedKg,
    revenue: m.revenue,
    seedCost: m.seedCost,
    freight: m.freight,
    margin: m.margin,
    marginPct: m.marginPct,
    marginPerKg: m.marginPerKg,
    excessOutKg: m.excessOutKg,
  })));
}

export async function listJournalEntries(req: Request, res: Response) {
  const { all, startDate, endDate, search, page, take } = req.query;
  const where: any = {};

  if (startDate || endDate) {
    where.date = {};
    if (startDate) where.date.gte = new Date(startDate as string);
    if (endDate) {
      const end = new Date(endDate as string);
      end.setHours(23, 59, 59, 999);
      where.date.lte = end;
    }
  }

  if (search) {
    const s = String(search).trim();
    where.OR = [
      { description: { contains: s, mode: 'insensitive' } },
      { reference: { contains: s, mode: 'insensitive' } },
      { lines: { some: { account: { name: { contains: s, mode: 'insensitive' } } } } },
      { lines: { some: { account: { code: { contains: s, mode: 'insensitive' } } } } },
    ];
  }

  const isAll = all === 'true' || all === '1';
  const limit = isAll ? undefined : (take ? Math.max(1, Math.min(1000, Number(take))) : (startDate || endDate ? undefined : 200));
  const skip = !isAll && page && limit ? (Math.max(1, Number(page)) - 1) * limit : undefined;

  const entries = await prisma.journalEntry.findMany({
    where: Object.keys(where).length > 0 ? where : undefined,
    take: limit,
    skip,
    orderBy: { date: 'desc' },
    include: {
      lines: {
        include: {
          account: true
        }
      }
    }
  });
  res.json(entries);
}

export async function listSilos(req: Request, res: Response) {
  const silos = await InventoryService.listSilos();
  res.json(silos);
}

// ---------------------------------------------------------------------------
// Party ledger - a single A-to-Z account statement per party combining
// purchases (we owe a supplier → CR), sales (a buyer owes us → DR), payments
// made (DR) and receipts collected (CR), Tally-style. A positive running
// balance is a debit (receivable from a buyer); a negative one is a credit
// (payable to a supplier).
// ---------------------------------------------------------------------------

// SET_OFF is a knock-off between this party's own payable and receivable. It
// appears TWICE - once on the debit side (clearing a purchase bill) and once on
// the credit side (clearing a sale invoice) - so the running balance is
// unchanged, which is the point: netting settles documents, not the net position.
type LedgerKind = 'PURCHASE' | 'SALE' | 'PAYMENT' | 'RECEIPT' | 'CREDIT_NOTE' | 'TDS' | 'SHORTAGE' | 'SET_OFF';

interface LedgerTxn {
  id: string;
  date: string;
  kind: LedgerKind;
  particulars: string;
  invoiceNumber: string | null;
  vehicleNumber: string | null;
  reference: string | null; // PO no / sale ref / context
  utr: string | null; // bank UTR / cheque ref for money movements
  transferredDate: string | null; // value date of a payment/receipt
  weightKg: number | null;
  ratePerKg: number | null;
  product: string | null;
  debit: number;
  credit: number;
  status: string;
  runningBalance?: number;
}

// Prisma payloads loaded in bulk and grouped per party.
type PoWithChain = Awaited<ReturnType<typeof loadPurchaseOrders>>[number];
type SaleRow = Awaited<ReturnType<typeof loadSales>>[number];
type PaymentRow = Awaited<ReturnType<typeof loadPayments>>[number];
type ReceiptRow = Awaited<ReturnType<typeof loadReceipts>>[number];
type DustPurchaseRow = Awaited<ReturnType<typeof loadDustPurchases>>[number];
type CreditNoteRow = Awaited<ReturnType<typeof loadCreditNotes>>[number];

// Called with no party id for the all-parties ledger, which is every PO and
// every sale order ever raised with their whole chain hanging off them. The
// rows never leave this module - buildPartyLedger turns them into LedgerTxn -
// so they are read field by field rather than hydrated whole. Adding a field
// to the builder means adding it here; the types below are derived from these
// selects, so leaving it out is a compile error, not a runtime undefined.
function loadPurchaseOrders(partyId?: string) {
  return prisma.purchaseOrder.findMany({
    where: partyId ? { partyId } : undefined,
    select: {
      partyId: true,
      poNumber: true,
      pricePerKg: true,
      stockIns: {
        select: {
          id: true,
          arrivalDate: true,
          invoiceNumber: true,
          lorryNumber: true,
          rvpKataKg: true,
          purchase: {
            select: {
              id: true,
              verification: {
                select: { finalWeightKg: true, pricePerKg: true, totalAmount: true },
              },
            },
          },
        },
      },
    },
  });
}
function loadSales(buyerId?: string) {
  return prisma.saleOrder.findMany({
    where: buyerId ? { buyerId } : undefined,
    select: {
      buyerId: true,
      ratePerKg: true,
      product: true,
      destination: true,
      broker: { select: { name: true } },
      dispatches: {
        select: {
          id: true,
          dispatchDate: true,
          deliveredDate: true,
          receivedDate: true,
          weightKg: true,
          gstAmount: true,
          tdsAmount: true,
          status: true,
          vehicleNumber: true,
          invoiceNumber: true,
          invoiceSeq: true,
          invoiceFy: true,
        },
      },
    },
  });
}

// A broker literally named "RVP" marks the company's own order, not a real
// brokered deal - so it's never worth narrating as "through RVP".
const isOwnBroker = (name?: string | null) => (name ?? '').trim().toUpperCase() === 'RVP';
function loadPayments(partyId?: string) {
  return prisma.payment.findMany({ where: { partyId: partyId ? partyId : { not: null }, cancelledAt: null } });
}
function loadReceipts(partyId?: string) {
  return prisma.receipt.findMany({ where: { partyId: partyId ? partyId : { not: null }, cancelledAt: null } });
}
function loadDustPurchases(partyId?: string) {
  return prisma.dustPurchase.findMany({ where: partyId ? { partyId } : undefined });
}
function loadCreditNotes(partyId?: string) {
  return prisma.creditNote.findMany({
    where: { ...(partyId ? { partyId } : {}), status: 'ISSUED' },
    include: { saleDispatch: { select: { id: true, invoiceNumber: true } } },
  });
}

function round2(n: number): number {
  return Math.round(n); // whole rupees - the ERP carries no paise
}

// Money collected against a shipment used to be narrated two different ways in
// the same statement: Mark-as-Paid baked the invoice into the description
// ("Payment for Invoice RVP/50/26-27") while Sale Dues / the Receipts page left
// it blank ("Receipt collected"). The invoice belongs in the Invoice column, so
// we peel that legacy prefix off and let every collection read the same way.
const AUTO_INVOICE_NARRATION = /^payment for invoice\s+/i;
// A cuid stand-in (rows booked before the dispatch had an invoice number) is an
// id, not something to print as an invoice.
const CUID_LIKE = /^c[a-z0-9]{20,}$/i;

function splitAutoNarration(description: string | null | undefined): {
  note: string | null;
  invoiceNumber: string | null;
} {
  const d = description?.trim();
  if (!d) return { note: null, invoiceNumber: null };
  const m = d.match(AUTO_INVOICE_NARRATION);
  if (!m) return { note: d, invoiceNumber: null };
  const token = d.slice(m[0].length).trim();
  return { note: null, invoiceNumber: token && !CUID_LIKE.test(token) ? token : null };
}

function buildPartyLedger(
  party: { id: string; type?: string; openingBalance?: any; openingBalanceType?: any } | string,
  pos: PoWithChain[],
  sales: SaleRow[],
  payments: PaymentRow[],
  receipts: ReceiptRow[],
  dustPurchases: DustPurchaseRow[],
  creditNotes: CreditNoteRow[] = [],
  unfixedAdjustments: UnfixedAdjustmentRow[] = []
) {
  const partyId = typeof party === 'string' ? party : party.id;
  const rawOpening = typeof party === 'object' ? Number(party.openingBalance || 0) : 0;
  const isDr = typeof party === 'object'
    ? party.openingBalanceType === 'DR' || (party.openingBalanceType !== 'CR' && party.type === 'BUYER')
    : false;
  const signedOpening = rawOpening ? (isDr ? rawOpening : -rawOpening) : 0;
  const txns: LedgerTxn[] = [];

  // 1. Purchases - supplier supplies stock → we owe them (CREDIT).
  for (const po of pos.filter((p) => p.partyId === partyId)) {
    for (const si of po.stockIns) {
      const purchase = si.purchase;
      const v = purchase?.verification;
      if (v) {
        txns.push({
          id: `PUR-${si.id}`,
          date: si.arrivalDate.toISOString(),
          kind: 'PURCHASE',
          particulars: 'Black-seed purchase',
          invoiceNumber: si.invoiceNumber,
          vehicleNumber: si.lorryNumber,
          reference: po.poNumber,
          utr: null,
          transferredDate: null,
          weightKg: v.finalWeightKg,
          ratePerKg: Number(v.pricePerKg),
          product: 'BLACK SEED',
          debit: 0,
          credit: round2(Number(v.totalAmount)),
          status: 'POSTED',
        });
      } else {
        // Stock arrived but not yet weight-verified - listed for visibility, no
        // ledger impact until the payable amount is confirmed.
        txns.push({
          id: `PUR-${si.id}`,
          date: si.arrivalDate.toISOString(),
          kind: 'PURCHASE',
          particulars: 'Black-seed arrival (awaiting verification)',
          invoiceNumber: si.invoiceNumber,
          vehicleNumber: si.lorryNumber,
          reference: po.poNumber,
          utr: null,
          transferredDate: null,
          weightKg: si.rvpKataKg,
          ratePerKg: Number(po.pricePerKg),
          product: 'BLACK SEED',
          debit: 0,
          credit: 0,
          status: 'PENDING',
        });
      }
    }
  }

  // 1b. Pre-cleaner dust bought IN from the party → we owe them (CREDIT).
  for (const dp of dustPurchases.filter((x) => x.partyId === partyId)) {
    txns.push({
      id: `DUST-${dp.id}`,
      date: dp.purchaseDate.toISOString(),
      kind: 'PURCHASE',
      particulars: 'Pre-cleaner dust purchase',
      invoiceNumber: dp.invoiceNumber,
      vehicleNumber: dp.lorryNumber,
      reference: null,
      utr: null,
      transferredDate: null,
      weightKg: dp.weightKg,
      ratePerKg: Number(dp.pricePerKg),
      product: 'PRE CLEANER DUST',
      debit: 0,
      credit: round2(Number(dp.amount)),
      status: 'POSTED',
    });
  }

  // 1c. Unfixed-price contract fixed → the price difference on the whole
  // arrived quantity is owed to the party (CREDIT); negative = they owe us.
  for (const u of unfixedAdjustments.filter((x) => x.partyId === partyId)) {
    const amt = round2(u.amount);
    txns.push({
      id: `UNFIXED-${u.id}`,
      date: u.date.toISOString(),
      kind: 'PURCHASE',
      // The line is the DIFFERENCE, not the full value: say so, and show the
      // per-kg difference in the rate column so kg × rate reads true.
      particulars:
        `Rate difference ₹${u.diffPerKg}/kg × ${u.netKg.toLocaleString('en-IN')} kg (fixed at ₹${u.finalRate}/kg)`
        + `${u.gst > 0 ? ` + GST ₹${u.gst.toLocaleString('en-IN', { minimumFractionDigits: 2 })}` : ''}`
        + ` - unfixed contract ${u.contractNo}`,
      invoiceNumber: u.suppInvoiceNo,
      vehicleNumber: null,
      reference: u.contractNo,
      utr: null,
      transferredDate: null,
      weightKg: u.netKg,
      ratePerKg: u.diffPerKg,
      product: 'BLACK SEED',
      debit: amt < 0 ? -amt : 0,
      credit: amt > 0 ? amt : 0,
      status: 'POSTED',
    });
  }

  // TDS can be captured either on the dispatch (Mark-as-Paid) or on the receipt
  // itself (Sale Dues / Receipts page). We surface it in the ledger exactly once:
  // if a receipt tied to a dispatch already carries the deduction, we show that
  // and suppress the dispatch-level line to avoid double-counting the same amount.
  // (Shortage has no dispatch-level line at all - see the sales loop below.)
  const linkedTdsDispatchIds = new Set(
    receipts.filter((r) => r.partyId === partyId && r.saleDispatchId && Number(r.tdsAmount ?? 0) > 0).map((r) => r.saleDispatchId as string)
  );

  // Invoice + lorry of every shipment/arrival of this party, so a money line
  // booked against one cites the same invoice as the sale/purchase it clears.
  const dispatchMetaById = new Map<string, { invoiceLabel: string | null; vehicleNumber: string | null }>();
  for (const s of sales.filter((x) => x.buyerId === partyId)) {
    for (const d of s.dispatches) {
      dispatchMetaById.set(d.id, {
        invoiceLabel:
          d.invoiceNumber ?? (d.invoiceSeq && d.invoiceFy ? `${d.invoiceSeq}/${d.invoiceFy}` : null),
        vehicleNumber: d.vehicleNumber,
      });
    }
  }
  const purchaseMetaById = new Map<string, { invoiceNumber: string | null; lorryNumber: string | null }>();
  for (const po of pos.filter((p) => p.partyId === partyId)) {
    for (const si of po.stockIns) {
      if (si.purchase) {
        purchaseMetaById.set(si.purchase.id, {
          invoiceNumber: si.invoiceNumber,
          lorryNumber: si.lorryNumber,
        });
      }
    }
  }

  // 2. Sales - buyer takes goods → they owe us (DEBIT). Each dispatch (lorry) is a
  //    billed shipment; an order is only a receivable once dispatched. Credit note
  //    (delivery shortage) and TDS deducted by the buyer both reduce it.
  for (const s of sales.filter((x) => x.buyerId === partyId)) {
    const rate = Number(s.ratePerKg);
    for (const d of s.dispatches) {
      const base = round2(d.weightKg * rate);
      const gst = round2(Number(d.gstAmount));
      const invoiceLabel = dispatchMetaById.get(d.id)?.invoiceLabel ?? null;
      const brokerName = s.broker && !isOwnBroker(s.broker.name) ? s.broker.name : null;
      txns.push({
        id: `SALE-${d.id}`,
        // Ledger sale date = the day the goods left (dispatch date), not the
        // invoice date (invoices are often raised days later).
        date: d.dispatchDate.toISOString(),
        kind: 'SALE',
        particulars: brokerName ? `Sale - ${s.product} (through ${brokerName})` : `Sale - ${s.product}`,
        invoiceNumber: invoiceLabel,
        vehicleNumber: d.vehicleNumber,
        reference: s.destination,
        utr: null,
        transferredDate: null,
        weightKg: d.weightKg,
        ratePerKg: rate,
        product: s.product,
        debit: round2(base + gst),
        credit: 0,
        status: d.status,
      });

      // NOTE: the buyer-kata shortage stored on the dispatch (creditNoteAmount /
      // shortageKg at Mark-as-Delivered) is deliberately NOT a ledger line. It is
      // only our expectation of what the buyer will deduct; what they actually
      // deduct is settled when the money lands. So A/R stays at the full billed
      // amount until a receipt books the deduction, and the shortage reaches the
      // ledger through that receipt (`REC-SH-` below). This matches the accounting
      // ledger - deliverSaleDispatch posts no credit-note journal entry either,
      // only postSaleShortageDeduction at receipt time - and the Sale Dues page,
      // which clears a shipment purely from its receipts.

      const tds = Number(d.tdsAmount ?? 0);
      if (tds > 0 && !linkedTdsDispatchIds.has(d.id)) {
        txns.push({
          id: `TDS-${d.id}`,
          date: (d.receivedDate ?? d.deliveredDate ?? d.dispatchDate).toISOString(),
          kind: 'TDS',
          particulars: 'TDS deducted by buyer',
          invoiceNumber: invoiceLabel,
          vehicleNumber: d.vehicleNumber,
          reference: s.destination,
          utr: null,
          transferredDate: null,
          weightKg: null,
          ratePerKg: null,
          product: s.product,
          debit: 0,
          credit: round2(tds),
          status: 'POSTED',
        });
      }
    }
  }

  // 3. Payments we made to the party (as a supplier) → DEBIT (clears payable).
  //    A set-off leg sits here too: it clears the same payable, but no money
  //    moved, so it is narrated as a set-off rather than a payment (and is left
  //    out of paidTotal below).
  for (const p of payments.filter((x) => x.partyId === partyId)) {
    const linkedPurchase = p.purchaseId ? purchaseMetaById.get(p.purchaseId) : undefined;
    const narration = splitAutoNarration(p.description);
    const isSetOff = !!p.setOffId;
    txns.push({
      id: `PAY-${p.id}`,
      date: p.date.toISOString(),
      kind: isSetOff ? 'SET_OFF' : 'PAYMENT',
      particulars: isSetOff
        ? narration.note || 'Set-off - purchase bill squared against sale invoice'
        : narration.note || 'Payment made',
      invoiceNumber: linkedPurchase?.invoiceNumber ?? narration.invoiceNumber,
      vehicleNumber: p.lorryNumber ?? linkedPurchase?.lorryNumber ?? null,
      reference: p.reference,
      utr: isSetOff ? null : p.reference,
      transferredDate: isSetOff ? null : p.date.toISOString(),
      weightKg: null,
      ratePerKg: null,
      product: null,
      debit: round2(Number(p.amount)),
      credit: 0,
      status: isSetOff ? 'SET-OFF' : 'PAID',
    });
  }

  // 4. Receipts we collected from the party (as a buyer) → CREDIT (clears A/R).
  //    A receipt can also carry a TDS and/or shortage deduction the buyer took
  //    off the invoice; each is its own credit line so the A/R clears in full.
  for (const r of receipts.filter((x) => x.partyId === partyId)) {
    const linkedDispatch = r.saleDispatchId ? dispatchMetaById.get(r.saleDispatchId) : undefined;
    const narration = splitAutoNarration(r.description);
    // Same wording for every collection, whether it came from Mark-as-Paid,
    // Sale Dues or the Receipts page; the invoice rides in its own column.
    const recInvoice = linkedDispatch?.invoiceLabel ?? narration.invoiceNumber;
    const recVehicle = linkedDispatch?.vehicleNumber ?? null;
    // A collection that was never stamped with a dispatch id settles no invoice
    // anywhere in the app, so its blank Invoice cell is a fact about the data,
    // not a gap in this report - say so rather than leaving it unexplained.
    const onAccount = !recInvoice;
    const isSetOff = !!r.setOffId;
    txns.push({
      id: `REC-${r.id}`,
      date: r.date.toISOString(),
      kind: isSetOff ? 'SET_OFF' : 'RECEIPT',
      particulars: isSetOff
        ? narration.note || 'Set-off - sale invoice squared against purchase bill'
        : narration.note || (onAccount ? 'Receipt collected (on account)' : 'Receipt collected'),
      invoiceNumber: recInvoice,
      vehicleNumber: recVehicle,
      reference: r.reference,
      utr: isSetOff ? null : r.reference,
      transferredDate: isSetOff ? null : r.date.toISOString(),
      weightKg: null,
      ratePerKg: null,
      product: null,
      debit: 0,
      credit: round2(Number(r.amount)),
      status: isSetOff ? 'SET-OFF' : 'RECEIVED',
    });

    const rTds = Number(r.tdsAmount ?? 0);
    if (rTds > 0) {
      txns.push({
        id: `REC-TDS-${r.id}`,
        date: r.date.toISOString(),
        kind: 'TDS',
        particulars: 'TDS deducted by buyer',
        invoiceNumber: recInvoice,
        vehicleNumber: recVehicle,
        reference: r.reference,
        utr: null,
        transferredDate: r.date.toISOString(),
        weightKg: null,
        ratePerKg: null,
        product: null,
        debit: 0,
        credit: round2(rTds),
        status: 'POSTED',
      });
    }

    const rShort = Number(r.shortageAmount ?? 0);
    if (rShort > 0) {
      txns.push({
        id: `REC-SH-${r.id}`,
        date: r.date.toISOString(),
        kind: 'SHORTAGE',
        particulars: 'Shortage / kata deduction',
        invoiceNumber: recInvoice,
        vehicleNumber: recVehicle,
        reference: r.reference,
        utr: null,
        transferredDate: r.date.toISOString(),
        weightKg: null,
        ratePerKg: null,
        product: null,
        debit: 0,
        credit: round2(rShort),
        status: 'POSTED',
      });
    }
  }

  // 5. Credit notes raised manually (or from the pending-shortage workflow).
  //    A credit note whose saleDispatchId matches a receipt that already booked a
  //    shortage deduction is the formal GST document for that same deduction - the
  //    money already hit the ledger through the SHORTAGE line above, so we skip it
  //    to avoid double-counting. Standalone notes (no dispatch link) and notes for
  //    dispatches with no receipt shortage are genuine new deductions.
  const dispatchIdsWithReceiptShortage = new Set(
    receipts
      .filter((r) => r.partyId === partyId && r.saleDispatchId && Number(r.shortageAmount ?? 0) > 0)
      .map((r) => r.saleDispatchId as string)
  );
  for (const cn of creditNotes.filter((c) => c.partyId === partyId)) {
    // Skip if this note formalises a shortage already deducted via a receipt.
    if (cn.saleDispatchId && dispatchIdsWithReceiptShortage.has(cn.saleDispatchId)) continue;
    txns.push({
      id: `CN-${cn.id}`,
      date: cn.noteDate.toISOString(),
      kind: 'CREDIT_NOTE',
      particulars: `Credit Note – ${cn.reason}`,
      invoiceNumber: cn.saleDispatch?.invoiceNumber ?? null,
      vehicleNumber: null,
      reference: cn.noteNumber,
      utr: null,
      transferredDate: null,
      weightKg: null,
      ratePerKg: null,
      product: null,
      debit: 0,
      credit: round2(Number(cn.totalAmount)),
      status: 'POSTED',
    });
  }

  // Chronological order, then a running balance (Dr positive / Cr negative).
  txns.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
  let running = signedOpening;
  for (const t of txns) {
    running = round2(running + t.debit - t.credit);
    t.runningBalance = running;
  }

  const totalDebit = round2(txns.reduce((s, t) => s + t.debit, 0));
  const totalCredit = round2(txns.reduce((s, t) => s + t.credit, 0));
  const balance = round2(signedOpening + totalDebit - totalCredit);

  const purchaseTotal = round2(
    txns.filter((t) => t.kind === 'PURCHASE').reduce((s, t) => s + t.credit, 0)
  );
  const saleTotal = round2(
    txns.filter((t) => t.kind === 'SALE').reduce((s, t) => s + t.debit, 0)
  );
  // Paid / Received are CASH figures, so the set-off legs are excluded from both
  // and reported on their own line instead - a knock-off settles bills without a
  // rupee moving, and folding it into "Paid" would overstate what left the bank.
  const paidTotal = round2(
    txns.filter((t) => t.kind === 'PAYMENT').reduce((s, t) => s + t.debit, 0)
  );
  const receivedTotal = round2(
    txns.filter((t) => t.kind === 'RECEIPT').reduce((s, t) => s + t.credit, 0)
  );
  const setOffTotal = round2(
    txns.filter((t) => t.kind === 'SET_OFF').reduce((s, t) => s + t.debit, 0)
  );
  const pendingCount = txns.filter((t) => t.status === 'PENDING').length;
  const lastTxnDate = txns.length ? txns[txns.length - 1].date : null;

  return {
    txns,
    summary: {
      openingBalance: rawOpening,
      openingBalanceType: (isDr ? 'DR' : 'CR') as 'DR' | 'CR',
      totalDebit,
      totalCredit,
      balance: Math.abs(balance),
      balanceType: balance >= 0 ? ('DR' as const) : ('CR' as const),
      purchaseTotal,
      saleTotal,
      paidTotal,
      receivedTotal,
      setOffTotal,
      totalBusiness: round2(purchaseTotal + saleTotal),
      transactionCount: txns.length,
      pendingCount,
      lastTxnDate,
    },
  };
}

export async function listPartyLedgers(_req: Request, res: Response) {
  const [
    parties,
    salesAgg,
    purchasesAgg,
    pendingPurchasesAgg,
    payments,
    receipts,
    dustPurchases,
    creditNotesAgg,
    unfixedAdjustments
  ] = await Promise.all([
    // The Hamali crew has its own dedicated ledger view (Hamali Report -> Ledger
    // tab), so it's excluded here to avoid duplicating it in the general party list.
    prisma.party.findMany({ where: { type: { not: 'HAMALI_TEAM' } }, orderBy: { name: 'asc' } }),
    // Amounts are rounded PER TRANSACTION to whole rupees here so this list total
    // ties exactly to the per-transaction statement in getPartyLedger/buildPartyLedger.
    // (Summing raw paise and rounding once diverges by a rupee or two, which showed
    // up as a party reading e.g. ₹1 DR here while the statement said "Settled".)
    // tdsTotal excludes any dispatch whose TDS is already carried on a linked
    // receipt, so the balance ties to buildPartyLedger (which suppresses the
    // dispatch-level line in that case). The dispatch's buyer-kata shortage is
    // ignored outright - it only hits the ledger once a receipt books it, and
    // that lands via shortageTotal on the Receipt aggregate below.
    prisma.$queryRaw<{partyId: string, saleTotal: number, lastTxnDate: Date, dispatchCount: bigint, tdsTotal: number}[]>`
      SELECT
        so."buyerId" as "partyId",
        SUM(ROUND(sd."weightKg" * so."ratePerKg") + ROUND(sd."gstAmount")) as "saleTotal",
        SUM(ROUND(COALESCE(sd."tdsAmount", 0)) * (CASE WHEN EXISTS (SELECT 1 FROM "Receipt" r WHERE r."saleDispatchId" = sd.id AND COALESCE(r."tdsAmount", 0) > 0) THEN 0 ELSE 1 END)) as "tdsTotal",
        MAX(COALESCE(sd."invoiceDate", sd."dispatchDate")) as "lastTxnDate",
        COUNT(sd.id) as "dispatchCount"
      FROM "SaleOrder" so
      JOIN "SaleDispatch" sd ON sd."saleOrderId" = so.id
      GROUP BY so."buyerId"
    `,
    prisma.$queryRaw<{partyId: string, purchaseTotal: number, lastTxnDate: Date, verifiedCount: bigint}[]>`
      SELECT
        po."partyId",
        SUM(ROUND(v."totalAmount")) as "purchaseTotal",
        MAX(si."arrivalDate") as "lastTxnDate",
        COUNT(v.id) as "verifiedCount"
      FROM "PurchaseOrder" po
      JOIN "StockIn" si ON si."purchaseOrderId" = po.id
      JOIN "Purchase" p ON p."stockInId" = si.id
      JOIN "WeightVerification" v ON v."purchaseId" = p.id
      GROUP BY po."partyId"
    `,
    prisma.$queryRaw<{partyId: string, pendingCount: bigint}[]>`
      SELECT 
        po."partyId",
        COUNT(si.id) as "pendingCount"
      FROM "PurchaseOrder" po
      JOIN "StockIn" si ON si."purchaseOrderId" = po.id
      LEFT JOIN "Purchase" p ON p."stockInId" = si.id
      LEFT JOIN "WeightVerification" v ON v."purchaseId" = p.id
      WHERE v.id IS NULL
      GROUP BY po."partyId"
    `,
    // \`total\` is every debit against the party (it must stay complete or the
    // balance breaks); \`setOffTotal\` splits out the cash-free knock-off legs so
    // the Paid column shows money that actually left the bank, matching
    // buildPartyLedger's paidTotal.
    prisma.$queryRaw<{partyId: string, total: number, setOffTotal: number, lastTxnDate: Date, cnt: number}[]>`
      SELECT "partyId",
        SUM(ROUND("amount")) as total,
        SUM(ROUND("amount")) FILTER (WHERE "setOffId" IS NOT NULL) as "setOffTotal",
        MAX("date") as "lastTxnDate", COUNT(*)::int as cnt
      FROM "Payment" WHERE "partyId" IS NOT NULL GROUP BY "partyId"
    `,
    prisma.$queryRaw<{partyId: string, total: number, setOffTotal: number, tdsTotal: number, shortageTotal: number, lastTxnDate: Date, cnt: number}[]>`
      SELECT "partyId",
        SUM(ROUND("amount")) as total,
        SUM(ROUND("amount")) FILTER (WHERE "setOffId" IS NOT NULL) as "setOffTotal",
        SUM(ROUND(COALESCE("tdsAmount", 0))) as "tdsTotal",
        SUM(ROUND(COALESCE("shortageAmount", 0))) as "shortageTotal",
        MAX("date") as "lastTxnDate", COUNT(*)::int as cnt
      FROM "Receipt" WHERE "partyId" IS NOT NULL GROUP BY "partyId"
    `,
    prisma.$queryRaw<{partyId: string, total: number, lastTxnDate: Date, cnt: number}[]>`
      SELECT "partyId", SUM(ROUND("amount")) as total, MAX("purchaseDate") as "lastTxnDate", COUNT(*)::int as cnt
      FROM "DustPurchase" GROUP BY "partyId"
    `,
    // Manually raised credit notes - standalone deductions not already covered by
    // a receipt shortage. Notes whose saleDispatchId matches a receipt with
    // shortageAmount > 0 are the formal GST document for that same deduction, so
    // they are excluded here to avoid double-counting.
    prisma.$queryRaw<{partyId: string, total: number, lastTxnDate: Date, cnt: number}[]>`
      SELECT "partyId",
        SUM(ROUND("totalAmount")) as total,
        MAX("noteDate") as "lastTxnDate",
        COUNT(*)::int as cnt
      FROM "CreditNote"
      WHERE status = 'ISSUED'
        AND NOT EXISTS (
          SELECT 1 FROM "Receipt" r
          WHERE r."saleDispatchId" = "CreditNote"."saleDispatchId"
            AND COALESCE(r."shortageAmount", 0) > 0
        )
      GROUP BY "partyId"
    `,
    loadUnfixedAdjustments(),
  ]);

  const map = new Map<string, any>();
  for (const p of parties) {
    const rawOpening = Number((p as any).openingBalance || 0);
    const isDr = (p as any).openingBalanceType === 'DR' || ((p as any).openingBalanceType !== 'CR' && p.type === 'BUYER');
    const signedOpening = rawOpening ? (isDr ? rawOpening : -rawOpening) : 0;
    map.set(p.id, {
      ...p,
      openingBalance: rawOpening,
      openingBalanceType: isDr ? 'DR' : 'CR',
      signedOpening,
      totalDebit: 0, totalCredit: 0,
      purchaseTotal: 0, saleTotal: 0, paidTotal: 0, receivedTotal: 0, setOffTotal: 0,
      transactionCount: 0, pendingCount: 0, lastTxnDate: null
    });
  }

  const applyDate = (pid: string, d: Date | null) => {
    if (!d) return;
    const s = map.get(pid);
    if (!s) return;
    if (!s.lastTxnDate || d.getTime() > new Date(s.lastTxnDate).getTime()) s.lastTxnDate = d;
  };

  for (const agg of purchasesAgg) {
    const s = map.get(agg.partyId);
    if (!s) continue;
    applyDate(agg.partyId, agg.lastTxnDate);
    const amt = Number(agg.purchaseTotal || 0);
    s.purchaseTotal += amt;
    s.totalCredit += amt;
    s.transactionCount += Number(agg.verifiedCount);
  }
  for (const agg of pendingPurchasesAgg) {
    const s = map.get(agg.partyId);
    if (!s) continue;
    s.pendingCount += Number(agg.pendingCount);
    s.transactionCount += Number(agg.pendingCount);
  }
  for (const agg of salesAgg) {
    const s = map.get(agg.partyId);
    if (!s) continue;
    applyDate(agg.partyId, agg.lastTxnDate);
    const amt = Number(agg.saleTotal || 0);
    const tdsAmt = Number(agg.tdsTotal || 0);
    s.saleTotal += amt;
    s.totalDebit += amt;
    s.totalCredit += tdsAmt;
    s.transactionCount += Number(agg.dispatchCount);
  }
  for (const agg of payments) {
    if (!agg.partyId) continue;
    const s = map.get(agg.partyId);
    if (!s) continue;
    applyDate(agg.partyId, agg.lastTxnDate);
    const amt = Number(agg.total || 0);
    const setOffAmt = Number(agg.setOffTotal || 0);
    s.paidTotal += amt - setOffAmt; // cash only
    s.setOffTotal += setOffAmt;
    s.totalDebit += amt;
    s.transactionCount += Number(agg.cnt);
  }
  for (const agg of receipts) {
    if (!agg.partyId) continue;
    const s = map.get(agg.partyId);
    if (!s) continue;
    applyDate(agg.partyId, agg.lastTxnDate);
    const amt = Number(agg.total || 0);
    const setOffAmt = Number(agg.setOffTotal || 0);
    const tdsAmt = Number(agg.tdsTotal || 0);
    const shortageAmt = Number(agg.shortageTotal || 0);
    s.receivedTotal += amt - setOffAmt; // cash only
    s.totalCredit += amt + tdsAmt + shortageAmt;
    s.transactionCount += Number(agg.cnt);
  }
  for (const agg of dustPurchases) {
    const s = map.get(agg.partyId);
    if (!s) continue;
    applyDate(agg.partyId, agg.lastTxnDate);
    const amt = Number(agg.total || 0);
    s.purchaseTotal += amt;
    s.totalCredit += amt;
    s.transactionCount += Number(agg.cnt);
  }
  for (const u of unfixedAdjustments) {
    const s = map.get(u.partyId);
    if (!s) continue;
    applyDate(u.partyId, u.date);
    const amt = round2(u.amount);
    s.purchaseTotal += amt;
    if (amt >= 0) s.totalCredit += amt;
    else s.totalDebit += -amt;
    s.transactionCount += 1;
  }
  for (const agg of creditNotesAgg) {
    const s = map.get(agg.partyId);
    if (!s) continue;
    applyDate(agg.partyId, agg.lastTxnDate);
    const amt = Number(agg.total || 0);
    s.totalCredit += amt;
    s.transactionCount += Number(agg.cnt);
  }

  const rows = Array.from(map.values()).map(s => {
    s.purchaseTotal = round2(s.purchaseTotal);
    s.saleTotal = round2(s.saleTotal);
    s.paidTotal = round2(s.paidTotal);
    s.receivedTotal = round2(s.receivedTotal);
    s.setOffTotal = round2(s.setOffTotal);
    s.totalDebit = round2(s.totalDebit);
    s.totalCredit = round2(s.totalCredit);
    const bal = round2((s.signedOpening || 0) + s.totalDebit - s.totalCredit);
    s.balance = Math.abs(bal);
    s.balanceType = bal >= 0 ? 'DR' : 'CR';
    s.totalBusiness = round2(s.purchaseTotal + s.saleTotal);
    return s;
  });

  res.json(rows);
}

/**
 * Build a party's full A-to-Z account statement (transactions + summary). Shared
 * by the HTTP endpoint and the WhatsApp verification-statement PDF so both read
 * from one source of truth. Returns null when the party doesn't exist.
 */
export async function buildPartyStatementData(partyId: string) {
  const party = await prisma.party.findUnique({ where: { id: partyId } });
  if (!party) return null;

  const [pos, sales, payments, receipts, dustPurchases, creditNotes, unfixedAdjustments] = await Promise.all([
    loadPurchaseOrders(party.id),
    loadSales(party.id),
    loadPayments(party.id),
    loadReceipts(party.id),
    loadDustPurchases(party.id),
    loadCreditNotes(party.id),
    loadUnfixedAdjustments(party.id),
  ]);

  const { txns, summary } = buildPartyLedger(party, pos, sales, payments, receipts, dustPurchases, creditNotes, unfixedAdjustments);
  return { party, transactions: txns, summary };
}

export type PartyStatementData = NonNullable<Awaited<ReturnType<typeof buildPartyStatementData>>>;

export async function getPartyLedger(req: Request, res: Response) {
  const data = await buildPartyStatementData(req.params.id);
  if (!data) throw new HttpError(404, 'Party not found');
  res.json({ party: data.party, summary: data.summary, transactions: data.transactions });
}

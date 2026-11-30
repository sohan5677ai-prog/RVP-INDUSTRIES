import { prisma } from '../lib/prisma.js';
import { istDay, exposureAt } from '../lib/unfixedContract.js';
import { computeUnifiedStockEngine } from './stockEngine.js';
import { getCurrentLoanRate } from '../controllers/loan.controller.js';
import { openContractsForExposure } from '../controllers/unfixedContract.controller.js';
import type { MarketCommodity } from '@prisma/client';

/**
 * Phase 2 of Market Prices: what today's prices MEAN for the business.
 *
 * Every figure reuses an existing ERP rule so it agrees with the rest of the app:
 *  - pappu cost per kg = (seed + processing − husk yield × husk price) ÷ out-turn,
 *    the Order Planner's "adjusted" cost (StockByPrice.tsx);
 *  - seed on hand and its book value come from the unified stock engine;
 *  - carrying cost uses the Bank Loans page's interest rate;
 *  - contract exposure is the unfixed contracts' own exposureAt.
 */

export const OUT_TURN = 0.6; // kg pappu per kg seed (Order Planner PAPPU_OUTTURN)
export const HUSK_YIELD = 0.25; // kg husk per kg seed (Order Planner HUSK_YIELD)
export const DEFAULT_PROCESSING = 2.5; // ₹ per kg seed (Order Planner default)
const HORIZONS = [15, 30, 60, 90];

const r2 = (n: number) => Math.round(n * 100) / 100;

export interface CrushInputs {
  outTurn: number;
  huskYield: number;
  processingPerKg: number;
  huskPrice: number;
}

/** Pappu cost per kg from a seed price (₹/kg), after processing and husk credit. */
export function pappuCostPerKg(seed: number, a: CrushInputs): number {
  return (seed + a.processingPerKg - a.huskYield * a.huskPrice) / a.outTurn;
}

/** ₹ earned per kg of pappu crushed from seed bought at `seed` and sold at `pappu` ex-factory. */
export function crushMarginPerKg(seed: number, pappu: number, a: CrushInputs): number {
  return pappu - pappuCostPerKg(seed, a);
}

/** What 1 kg of seed is worth if crushed and sold today (pappu + husk − processing). */
export function crushValuePerSeedKg(pappu: number, a: CrushInputs): number {
  return a.outTurn * pappu + a.huskYield * a.huskPrice - a.processingPerKg;
}

/** Husk ex-factory price: kg-weighted average of the last 60 days' husk sale orders, net of freight. */
async function recentHuskPrice(): Promise<{ rate: number | null; orders: number }> {
  const since = new Date(Date.now() - 60 * 86_400_000);
  const rows = await prisma.saleOrder.findMany({
    where: { product: 'HUSK', saleDate: { gte: since } },
    select: { ratePerKg: true, tonnageKg: true, freightCharge: true, priceType: true },
  });
  let value = 0;
  let kg = 0;
  for (const r of rows) {
    if (r.tonnageKg <= 0) continue;
    const net = Number(r.ratePerKg) - (r.priceType === 'BASE' ? 0 : Number(r.freightCharge) / r.tonnageKg);
    value += net * r.tonnageKg;
    kg += r.tonnageKg;
  }
  return { rate: kg > 0 ? r2(value / kg) : null, orders: rows.length };
}

type Series = Map<string, number>;

async function realSeries(commodity: MarketCommodity): Promise<Series> {
  const rows = await prisma.marketPrice.findMany({
    where: { commodity, status: 'CONFIRMED', source: { not: 'ESTIMATED' } },
    select: { day: true, rate: true },
  });
  return new Map(rows.map((r) => [r.day, Number(r.rate)]));
}

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** The price on `day`, else the nearest one within ±3 days (prices are not typed every day). */
function near(s: Series, day: string): number | null {
  for (const off of [0, -1, 1, -2, 2, -3, 3]) {
    const v = s.get(addDays(day, off));
    if (v != null) return v;
  }
  return null;
}

function latest(s: Series, onOrBefore: string): { day: string; rate: number } | null {
  let best: { day: string; rate: number } | null = null;
  for (const [day, rate] of s) if (day <= onOrBefore && (!best || day > best.day)) best = { day, rate };
  return best;
}

/**
 * How seed moved over the next `days` in each past year, from this calendar
 * date. Each year with prices at both ends counts once; the average of those
 * moves is "what history says". Grows more useful every year the data is kept.
 */
function pastMoves(s: Series, today: string, days: number) {
  const moves: Array<{ year: number; from: number; to: number; pct: number }> = [];
  const [y] = today.split('-').map(Number);
  for (let k = 1; k <= 20; k++) {
    const start = `${y - k}${today.slice(4)}`;
    const from = near(s, start);
    const to = near(s, addDays(start, days));
    if (from != null && to != null && from > 0) moves.push({ year: y - k, from, to, pct: r2(((to - from) / from) * 100) });
  }
  return moves;
}

export async function marketInsights() {
  const today = istDay(new Date());
  const [bsSeries, wpSeries, husk, loanRatePct, engine, contracts] = await Promise.all([
    realSeries('BLACK_SEED'),
    realSeries('WHITE_PAPPU'),
    recentHuskPrice(),
    getCurrentLoanRate(),
    computeUnifiedStockEngine('MOST_EXPENSIVE_FIRST'),
    openContractsForExposure(),
  ]);
  const bs = latest(bsSeries, today);
  const wp = latest(wpSeries, today);

  // ── Seed on hand (arrived, unsold), at book and at today's market ──
  const rvpKg = engine.bands.reduce((s, b) => s + (b.remainingBlackKg ?? 0), 0);
  const rvpValue = engine.bands.reduce((s, b) => s + (b.remainingValue ?? 0), 0);
  // Band lots are all at RVP; seed still in outside storage is kept out of the
  // bands by the engine and only surfaces in allLots.
  const storage = engine.allLots.filter((l) => l.kind === 'ARRIVED' && l.location !== 'RVP');
  const storageKg = storage.reduce((s, l) => s + l.receivedKg, 0);
  const storageValue = storage.reduce((s, l) => s + l.receivedKg * l.pricePerKg, 0);
  const seedKg = Math.round(rvpKg + storageKg);
  const bookValue = r2(rvpValue + storageValue);
  const avgCost = seedKg > 0 ? r2(bookValue / seedKg) : null;

  // ── Hold or sell: carrying cost vs how seed moved in past years ──
  const dailyCarryPerKg = avgCost != null ? (avgCost * loanRatePct) / 100 / 365 : null;
  const horizons = HORIZONS.map((days) => {
    const neededPerKg = dailyCarryPerKg != null ? r2(dailyCarryPerKg * days) : null;
    const moves = pastMoves(bsSeries, today, days);
    const avgPct = moves.length ? r2(moves.reduce((s, m) => s + m.pct, 0) / moves.length) : null;
    const neededPct = neededPerKg != null && bs ? r2((neededPerKg / bs.rate) * 100) : null;
    return { days, neededPerKg, neededPct, carryOnStock: neededPerKg != null ? Math.round(neededPerKg * seedKg) : null, years: moves, avgPastMovePct: avgPct };
  });

  // ── Unfixed contracts at today's seed price, and per ₹1 move ──
  const rate = bs?.rate ?? null;
  const contractRows = contracts
    .filter((c) => c.netKg > 0)
    .map((c) => {
      const now = rate != null ? exposureAt(c.lorries, c.baseRate, rate) : null;
      const up1 = rate != null ? exposureAt(c.lorries, c.baseRate, rate + 1) : null;
      return {
        contractNo: c.contractNo,
        partyName: c.partyName,
        baseRate: c.baseRate,
        netKg: c.netKg,
        daysLeft: c.daysLeft,
        exposure: now,
        perRupee: now != null && up1 != null ? r2(up1 - now) : null,
        headroom: rate != null ? r2(c.baseRate - rate) : null,
      };
    });
  const prevBs = bs ? latest(bsSeries, addDays(bs.day, -1)) : null;
  const exposurePrev = prevBs
    ? r2(contracts.reduce((s, c) => s + (c.netKg > 0 ? exposureAt(c.lorries, c.baseRate, prevBs.rate) : 0), 0))
    : null;

  return {
    today,
    prices: { blackSeed: bs, whitePappu: wp },
    assumptions: {
      outTurn: OUT_TURN,
      huskYield: HUSK_YIELD,
      processingPerKg: DEFAULT_PROCESSING,
      huskPrice: husk.rate,
      huskOrders: husk.orders,
      loanRatePct,
    },
    stock: { seedKg, rvpKg: Math.round(rvpKg), storageKg: Math.round(storageKg), bookValue, avgCost },
    hold: { dailyCarryPerKg: dailyCarryPerKg != null ? Math.round(dailyCarryPerKg * 10000) / 10000 : null, horizons },
    contracts: {
      rows: contractRows,
      totalExposure: rate != null ? r2(contractRows.reduce((s, c) => s + (c.exposure ?? 0), 0)) : null,
      perRupee: rate != null ? r2(contractRows.reduce((s, c) => s + (c.perRupee ?? 0), 0)) : null,
      previous: prevBs ? { day: prevBs.day, rate: prevBs.rate, totalExposure: exposurePrev } : null,
    },
  };
}

/** One-line summary for the WhatsApp price confirmation (margin + contract exposure). */
export async function insightLines(): Promise<string> {
  const ins = await marketInsights();
  const out: string[] = [];
  const { blackSeed, whitePappu } = ins.prices;
  if (blackSeed && whitePappu && ins.assumptions.huskPrice != null) {
    const a = { ...ins.assumptions, huskPrice: ins.assumptions.huskPrice };
    const m = crushMarginPerKg(blackSeed.rate, whitePappu.rate, a);
    out.push(`📈 Crushing margin: ₹${m.toFixed(2)}/kg pappu (seed ₹${blackSeed.rate} → pappu ₹${whitePappu.rate})`);
  }
  if (ins.contracts.totalExposure != null && ins.contracts.rows.length) {
    const prev = ins.contracts.previous?.totalExposure;
    const diff = prev != null ? ins.contracts.totalExposure - prev : null;
    const fmt = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
    out.push(
      `📑 Unfixed contracts, if fixed today: ${fmt(ins.contracts.totalExposure)} extra` +
        (diff != null && Math.abs(diff) >= 1 ? ` (${diff > 0 ? '▲' : '▼'} ${fmt(Math.abs(diff))} vs last price)` : '') +
        `; each ₹1 rise adds ${fmt(ins.contracts.perRupee ?? 0)}`
    );
  }
  return out.length ? `\n\n${out.join('\n')}` : '';
}

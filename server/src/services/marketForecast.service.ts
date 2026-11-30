import type { MarketCommodity } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';
import { addDays, forecast, MIN_POINTS } from '../lib/marketForecast.js';
import { COMMODITIES, todayIst } from './marketPrice.service.js';

/** The horizons a forecast is stored (and later scored) for. */
export const HORIZONS = [7, 14, 30] as const;
/** Scored forecasts needed before the range switches to real errors. */
const EMPIRICAL_MIN = 20;
/** A forecast is only stored when the last real price is this fresh. */
const MAX_STALE_DAYS = 7;

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const dayDiff = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

async function realPrices(commodity: MarketCommodity): Promise<Map<string, number>> {
  const rows = await prisma.marketPrice.findMany({
    where: { commodity, status: 'CONFIRMED', source: { not: 'ESTIMATED' } },
    select: { day: true, rate: true },
  });
  return new Map(rows.map((r) => [r.day, Number(r.rate)]));
}

interface Scored { horizonDays: number; errorPct: number; inBand: boolean }

async function scoredFor(commodity: MarketCommodity): Promise<Scored[]> {
  const rows = await prisma.marketPriceForecast.findMany({
    where: { commodity, errorPct: { not: null } },
    select: { horizonDays: true, errorPct: true, actual: true, lower: true, upper: true },
  });
  return rows.map((r) => ({
    horizonDays: r.horizonDays,
    errorPct: Number(r.errorPct),
    inBand: Number(r.actual) >= Number(r.lower) && Number(r.actual) <= Number(r.upper),
  }));
}

/** 90th-percentile absolute % error of scored forecasts for the nearest stored horizon ≥ h. */
function empiricalBandFrom(scored: Scored[]) {
  return (h: number): number | null => {
    const hz = HORIZONS.find((x) => x >= h) ?? HORIZONS[HORIZONS.length - 1];
    const errs = scored.filter((s) => s.horizonDays === hz).map((s) => Math.abs(s.errorPct)).sort((a, b) => a - b);
    if (errs.length < EMPIRICAL_MIN) return null;
    return errs[Math.floor(errs.length * 0.9)];
  };
}

/**
 * Nightly: (1) score every stored forecast whose target day now has a real
 * price; (2) store today's 7/14/30-day forecasts. Idempotent - safe to run on
 * boot and again at night.
 */
export async function runForecastJob(): Promise<{ scored: number; stored: number }> {
  const today = todayIst();
  let scored = 0;
  let stored = 0;
  for (const commodity of COMMODITIES) {
    const prices = await realPrices(commodity);

    const due = await prisma.marketPriceForecast.findMany({
      where: { commodity, actual: null, targetDay: { lte: today } },
      select: { id: true, targetDay: true, predicted: true },
    });
    for (const f of due) {
      const actual = prices.get(f.targetDay);
      if (actual == null) continue;
      const errorPct = r3(((Number(f.predicted) - actual) / actual) * 100);
      await prisma.marketPriceForecast.update({ where: { id: f.id }, data: { actual, errorPct } });
      scored++;
    }

    const fc = forecast(prices, HORIZONS[HORIZONS.length - 1] + MAX_STALE_DAYS, empiricalBandFrom(await scoredFor(commodity)));
    if (!fc || dayDiff(fc.lastDay, today) > MAX_STALE_DAYS) continue;
    for (const h of HORIZONS) {
      const targetDay = addDays(today, h);
      const p = fc.path[dayDiff(fc.lastDay, targetDay) - 1];
      if (!p) continue;
      await prisma.marketPriceForecast.upsert({
        where: { commodity_madeOn_targetDay: { commodity, madeOn: today, targetDay } },
        create: { commodity, madeOn: today, targetDay, horizonDays: h, predicted: p.predicted, lower: p.lower, upper: p.upper, method: fc.method },
        update: { predicted: p.predicted, lower: p.lower, upper: p.upper, method: fc.method },
      });
      stored++;
    }
  }
  if (scored || stored) logger.info(`[market-forecast] scored ${scored}, stored ${stored}`);
  return { scored, stored };
}

export interface CommodityForecastView {
  commodity: MarketCommodity;
  /** Real prices so far vs what a forecast needs. */
  points: number;
  needed: number;
  method: string | null;
  lastDay: string | null;
  path: Array<{ day: string; predicted: number; lower: number; upper: number }>;
  accuracy: Array<{ horizonDays: number; scored: number; avgErrorPct: number | null; withinRangePct: number | null }>;
  recent: Array<{ madeOn: string; targetDay: string; horizonDays: number; predicted: number; actual: number; errorPct: number }>;
}

/** What the page shows: the live 30-day path plus the scorecard of past forecasts. */
export async function forecastView(): Promise<CommodityForecastView[]> {
  const out: CommodityForecastView[] = [];
  for (const commodity of COMMODITIES) {
    const prices = await realPrices(commodity);
    const scored = await scoredFor(commodity);
    const fc = forecast(prices, 30, empiricalBandFrom(scored));
    const recent = await prisma.marketPriceForecast.findMany({
      where: { commodity, errorPct: { not: null } },
      orderBy: { targetDay: 'desc' },
      take: 12,
    });
    out.push({
      commodity,
      points: prices.size,
      needed: MIN_POINTS,
      method: fc?.method ?? null,
      lastDay: fc?.lastDay ?? null,
      path: fc?.path ?? [],
      accuracy: HORIZONS.map((h) => {
        const s = scored.filter((x) => x.horizonDays === h);
        return {
          horizonDays: h,
          scored: s.length,
          avgErrorPct: s.length ? r3(s.reduce((a, x) => a + Math.abs(x.errorPct), 0) / s.length) : null,
          withinRangePct: s.length ? Math.round((s.filter((x) => x.inBand).length / s.length) * 100) : null,
        };
      }),
      recent: recent.map((r) => ({
        madeOn: r.madeOn,
        targetDay: r.targetDay,
        horizonDays: r.horizonDays,
        predicted: Number(r.predicted),
        actual: Number(r.actual),
        errorPct: Number(r.errorPct),
      })),
    });
  }
  return out;
}

/** One line for the weekly summary: where each price is expected in 30 days. */
export async function forecastSummaryLines(): Promise<string[]> {
  const view = await forecastView();
  const lines: string[] = [];
  for (const v of view) {
    const p = v.path[29];
    if (!p) continue;
    const acc = v.accuracy.find((a) => a.horizonDays === 30);
    lines.push(
      `${v.commodity === 'BLACK_SEED' ? 'Black seed' : 'White pappu'} in 30 days: about ₹${p.predicted.toFixed(2)} (range ₹${p.lower.toFixed(2)}-₹${p.upper.toFixed(2)})` +
        (acc?.avgErrorPct != null ? `; past 30-day forecasts were off by ${acc.avgErrorPct.toFixed(1)}% on average` : '; not yet scored against real prices')
    );
  }
  return lines;
}

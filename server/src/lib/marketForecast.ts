/**
 * Price forecasting for the Market Prices page - plain, explainable statistics,
 * no black box.
 *
 * 1. Trend: Holt's damped-trend exponential smoothing on the daily series
 *    (gaps up to 10 days filled by straight lines). The smoothing weights are
 *    picked by testing a small grid against the history itself.
 * 2. Season: once there is at least one past year, the average move over the
 *    same calendar weeks in every past year is blended in - weighted 20% per
 *    year of history, capped at 50% - so harvest-time patterns count more as
 *    the history grows.
 * 3. Range: ±1.96 × the model's one-step error × √days ahead. Once enough
 *    stored forecasts have been scored against real prices, the range is
 *    widened to what those real errors were (see empiricalBand).
 *
 * Every forecast is stored and later scored, so the page can show how far
 * they can be trusted instead of asking anyone to take them on faith.
 */

export const MIN_POINTS = 21;
const MAX_GAP_DAYS = 10;

export interface ForecastPoint {
  day: string;
  predicted: number;
  lower: number;
  upper: number;
}

export interface ForecastResult {
  method: string;
  /** The day the model's last real price was on. */
  lastDay: string;
  lastPrice: number;
  /** One point per calendar day after lastDay, up to the horizon asked. */
  path: ForecastPoint[];
  /** Years of same-weeks history that went into the seasonal blend. */
  seasonalYears: number;
}

const r4 = (n: number) => Math.round(n * 10000) / 10000;

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const dayDiff = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

/**
 * A continuous daily series ending at the last price. Short gaps are filled by
 * straight lines; at a gap longer than MAX_GAP_DAYS the series restarts after it,
 * so a months-long hole never becomes a fake straight line.
 */
export function dailySeries(prices: Map<string, number>): Array<{ day: string; v: number }> {
  const days = [...prices.keys()].sort();
  if (!days.length) return [];
  let out: Array<{ day: string; v: number }> = [{ day: days[0], v: prices.get(days[0])! }];
  for (let i = 1; i < days.length; i++) {
    const prev = days[i - 1];
    const gap = dayDiff(prev, days[i]);
    const a = prices.get(prev)!;
    const b = prices.get(days[i])!;
    if (gap > MAX_GAP_DAYS) {
      out = [];
    } else {
      for (let k = 1; k < gap; k++) out.push({ day: addDays(prev, k), v: a + ((b - a) * k) / gap });
    }
    out.push({ day: days[i], v: b });
  }
  return out;
}

interface HoltFit { level: number; trend: number; alpha: number; beta: number; phi: number; sigma: number }

/** Damped Holt: fit by one-step-ahead squared error over the series. */
export function fitHolt(values: number[]): HoltFit {
  const phi = 0.9;
  let best: HoltFit | null = null;
  let bestSse = Infinity;
  for (const alpha of [0.2, 0.3, 0.4, 0.5, 0.6, 0.8]) {
    for (const beta of [0.02, 0.05, 0.1, 0.2]) {
      let level = values[0];
      let trend = values.length > 1 ? values[1] - values[0] : 0;
      let sse = 0;
      let n = 0;
      for (let t = 1; t < values.length; t++) {
        const pred = level + phi * trend;
        const err = values[t] - pred;
        sse += err * err;
        n++;
        const newLevel = alpha * values[t] + (1 - alpha) * (level + phi * trend);
        trend = beta * (newLevel - level) + (1 - beta) * phi * trend;
        level = newLevel;
      }
      if (sse < bestSse) {
        bestSse = sse;
        best = { level, trend, alpha, beta, phi, sigma: n > 1 ? Math.sqrt(sse / (n - 1)) : 0 };
      }
    }
  }
  return best!;
}

/** Damped-trend forecast h days ahead from a fitted state. */
function holtAhead(f: HoltFit, h: number): number {
  let sum = 0;
  let p = f.phi;
  for (let i = 1; i <= h; i++) {
    sum += p;
    p *= f.phi;
  }
  return f.level + sum * f.trend;
}

/** The price on `day`, else the nearest within ±3 days. */
function near(prices: Map<string, number>, day: string): number | null {
  for (const off of [0, -1, 1, -2, 2, -3, 3]) {
    const v = prices.get(addDays(day, off));
    if (v != null) return v;
  }
  return null;
}

/** Average % move from `from` to `from + h` days across every past year with data. */
export function seasonalMove(prices: Map<string, number>, from: string, h: number): { pct: number; years: number } | null {
  const y = Number(from.slice(0, 4));
  const moves: number[] = [];
  for (let k = 1; k <= 20; k++) {
    const start = `${y - k}${from.slice(4)}`;
    const a = near(prices, start);
    const b = near(prices, addDays(start, h));
    if (a != null && b != null && a > 0) moves.push((b - a) / a);
  }
  return moves.length ? { pct: moves.reduce((s, m) => s + m, 0) / moves.length, years: moves.length } : null;
}

/**
 * Forecast `horizon` days past the last price. Null when there is not enough
 * recent history (MIN_POINTS days without a long gap).
 *
 * `empiricalBand(h)` may return a ± % from scored past forecasts; when given it
 * replaces the model's own range if wider (real errors beat theory).
 */
export function forecast(
  prices: Map<string, number>,
  horizon: number,
  empiricalBand?: (h: number) => number | null
): ForecastResult | null {
  const series = dailySeries(prices);
  if (series.length < MIN_POINTS) return null;
  // The last year is plenty for the trend; older data feeds the seasonal part.
  const recent = series.slice(-365).map((p) => p.v);
  const fit = fitHolt(recent);
  const last = series[series.length - 1];
  const path: ForecastPoint[] = [];
  let seasonalYears = 0;
  for (let h = 1; h <= horizon; h++) {
    let pred = holtAhead(fit, h);
    const season = seasonalMove(prices, last.day, h);
    if (season) {
      seasonalYears = Math.max(seasonalYears, season.years);
      const w = Math.min(0.5, season.years * 0.2);
      pred = (1 - w) * pred + w * last.v * (1 + season.pct);
    }
    let half = 1.96 * fit.sigma * Math.sqrt(h);
    const emp = empiricalBand?.(h);
    if (emp != null) half = Math.max(half, (emp / 100) * pred);
    path.push({ day: addDays(last.day, h), predicted: r4(pred), lower: r4(Math.max(0, pred - half)), upper: r4(pred + half) });
  }
  return {
    method: seasonalYears ? `holt-damped+seasonal(${seasonalYears}y)` : 'holt-damped',
    lastDay: last.day,
    lastPrice: last.v,
    path,
    seasonalYears,
  };
}

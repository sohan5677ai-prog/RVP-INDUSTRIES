import type { MarketCommodity } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';
import { generateMarketDigest } from '../lib/gemini.js';
import { addDays } from '../lib/marketForecast.js';
import { COMMODITY_LABEL, todayIst } from './marketPrice.service.js';
import { crushMarginPerKg, marketInsights } from './marketInsights.service.js';
import { forecastSummaryLines } from './marketForecast.service.js';
import { sendInternalNotice } from './marketPriceWhatsapp.service.js';

/**
 * The Monday market summary. The ERP calculates every number (facts); Gemini
 * only turns them into one readable paragraph. If Gemini is unavailable the
 * facts themselves are sent, so the summary never silently fails to go out.
 */

const lakh = (n: number) => {
  const a = Math.abs(n);
  const s = a >= 1e7 ? `₹${(a / 1e7).toFixed(2)} Cr` : a >= 1e5 ? `₹${(a / 1e5).toFixed(2)} lakh` : `₹${Math.round(a).toLocaleString('en-IN')}`;
  return n < 0 ? `-${s}` : s;
};

/** Monday (yyyy-mm-dd, IST) of the week `day` is in. */
export function weekKeyOf(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  const back = (d.getUTCDay() + 6) % 7;
  return addDays(day, -back);
}

async function latestOnOrBefore(commodity: MarketCommodity, day: string) {
  return prisma.marketPrice.findFirst({
    where: { commodity, day: { lte: day }, status: 'CONFIRMED', source: { not: 'ESTIMATED' } },
    orderBy: { day: 'desc' },
    select: { day: true, rate: true },
  });
}

/** The week just finished (Mon-Sun before this week's Monday), as plain fact lines. */
export async function buildDigestFacts(): Promise<{ weekKey: string; from: string; to: string; facts: string[] }> {
  const weekKey = weekKeyOf(todayIst());
  const to = addDays(weekKey, -1);
  const from = addDays(weekKey, -7);
  const facts: string[] = [`Week: ${from} to ${to}.`];

  const ins = await marketInsights();
  const a = { ...ins.assumptions, huskPrice: ins.assumptions.huskPrice ?? 0 };
  const startEnd: Partial<Record<MarketCommodity, { start: number; end: number }>> = {};
  for (const c of ['BLACK_SEED', 'WHITE_PAPPU'] as MarketCommodity[]) {
    const [start, end, entered] = await Promise.all([
      latestOnOrBefore(c, addDays(from, -1)),
      latestOnOrBefore(c, to),
      prisma.marketPrice.count({ where: { commodity: c, day: { gte: from, lte: to }, status: 'CONFIRMED', source: { not: 'ESTIMATED' } } }),
    ]);
    const label = `${COMMODITY_LABEL[c]}${c === 'WHITE_PAPPU' ? ' (ex-factory)' : ''}`;
    if (start && end) {
      const s = Number(start.rate);
      const e = Number(end.rate);
      startEnd[c] = { start: s, end: e };
      facts.push(`${label}: ₹${s.toFixed(2)} → ₹${e.toFixed(2)} per kg (${e >= s ? '+' : ''}${(((e - s) / s) * 100).toFixed(1)}%), price entered on ${entered} of 7 days.`);
    } else if (end) {
      facts.push(`${label}: ₹${Number(end.rate).toFixed(2)} per kg at week end, entered on ${entered} of 7 days.`);
    } else {
      facts.push(`${label}: no price entered yet.`);
    }
  }
  const bs = startEnd.BLACK_SEED;
  const wp = startEnd.WHITE_PAPPU;
  if (bs && wp) {
    const m0 = crushMarginPerKg(bs.start, wp.start, a);
    const m1 = crushMarginPerKg(bs.end, wp.end, a);
    facts.push(`Crushing margin: ₹${m0.toFixed(2)} → ₹${m1.toFixed(2)} per kg of pappu.`);
  }
  const s = ins.stock;
  facts.push(`Seed on hand: ${(s.seedKg / 1000).toFixed(0)} tonnes, book value ${lakh(s.bookValue)} (avg ₹${s.avgCost?.toFixed(2) ?? '-'}/kg).`);
  if (bs) facts.push(`At this week's seed price it is worth ${lakh(s.seedKg * bs.end)} (${lakh(s.seedKg * bs.end - s.bookValue)} vs book).`);
  const month = ins.hold.horizons.find((h) => h.days === 30);
  if (month?.carryOnStock != null) facts.push(`Bank interest on holding it: about ${lakh(month.carryOnStock)} a month (${ins.assumptions.loanRatePct}%).`);
  if (ins.contracts.rows.length && ins.contracts.totalExposure != null) {
    facts.push(`Open unfixed contracts: ${lakh(ins.contracts.totalExposure)} extra if all fixed today; each ₹1 rise in seed adds ${lakh(ins.contracts.perRupee ?? 0)}.`);
  }
  facts.push(...(await forecastSummaryLines()));
  return { weekKey, from, to, facts };
}

export async function composeDigest(): Promise<{ weekKey: string; text: string; usedAi: boolean; facts: string[] }> {
  const { weekKey, facts } = await buildDigestFacts();
  try {
    const text = await generateMarketDigest(facts.join('\n'));
    return { weekKey, text, usedAi: true, facts };
  } catch (err) {
    logger.warn('[market-digest] Gemini unavailable - sending the plain facts', err);
    return { weekKey, text: facts.join(' '), usedAi: false, facts };
  }
}

/**
 * Write and send this week's summary to the alert members, once per week.
 * `force` re-sends (the page's "Send now").
 */
export async function runWeeklyDigest(opts: { force?: boolean } = {}) {
  const weekKey = weekKeyOf(todayIst());
  const existing = await prisma.marketDigest.findUnique({ where: { weekKey } });
  if (existing?.ok && !opts.force) return { status: 'already-sent' as const, digest: existing };
  const d = await composeDigest();
  const res = await sendInternalNotice({ title: 'RVP Weekly Market Summary', text: d.text, relatedType: 'MARKET_DIGEST', relatedId: weekKey });
  const digest = await prisma.marketDigest.upsert({
    where: { weekKey },
    create: { weekKey, text: d.text, recipients: res.sent, ok: res.ok, error: res.error ?? null },
    update: { text: d.text, recipients: res.sent, ok: res.ok, error: res.error ?? null, sentAt: new Date() },
  });
  logger.info(`[market-digest] week ${weekKey}: ${res.ok ? `sent to ${res.sent}` : res.error}`);
  return { status: res.ok ? ('sent' as const) : ('failed' as const), digest, usedAi: d.usedAi };
}

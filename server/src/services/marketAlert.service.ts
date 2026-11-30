import type { MarketAlertKind, MarketCommodity } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';
import { COMMODITY_LABEL, fmtRate, previousPrice, todayIst } from './marketPrice.service.js';
import { sendInternalNotice } from './marketPriceWhatsapp.service.js';

/**
 * Standing price alerts. When today's real price is saved (page or WhatsApp),
 * each active rule for that commodity is checked once:
 *  - ABOVE / BELOW fire only when the price CROSSES the level (yesterday on the
 *    other side), so a price sitting above ₹30 does not alert every day;
 *  - MOVE_PCT fires on a day-on-day move of at least that %.
 * A rule fires at most once per day. Every send is logged for the page.
 */

const DEFAULT_MOVE_PCT = 3;

/** Ids of the built-in rules. Fixed, so two servers booting together cannot both create them. */
export const DEFAULT_ALERT_IDS: Record<MarketCommodity, string> = {
  BLACK_SEED: 'default-move-black-seed',
  WHITE_PAPPU: 'default-move-white-pappu',
};

/**
 * A 3% daily-move alert on each commodity, so alerts work out of the box.
 * skipDuplicates on fixed ids makes it safe to run on every boot; removing a
 * default only pauses it (see deletePriceAlert), so it never comes back.
 */
export async function seedDefaultAlerts() {
  await prisma.marketPriceAlert.createMany({
    data: (Object.keys(DEFAULT_ALERT_IDS) as MarketCommodity[]).map((commodity) => ({
      id: DEFAULT_ALERT_IDS[commodity],
      commodity,
      kind: 'MOVE_PCT' as MarketAlertKind,
      value: DEFAULT_MOVE_PCT,
      note: 'Default',
      createdBy: 'System',
    })),
    skipDuplicates: true,
  });
}

export function describeRule(kind: MarketAlertKind, value: number): string {
  if (kind === 'ABOVE') return `rises above ${fmtRate(value)}`;
  if (kind === 'BELOW') return `falls below ${fmtRate(value)}`;
  return `moves ${value}% or more in a day`;
}

/** Which rules a new price trips, given the previous real price. Pure - unit tested. */
export function trippedRules<T extends { kind: MarketAlertKind; value: number }>(rules: T[], rate: number, prev: number | null): T[] {
  return rules.filter((r) => {
    if (r.kind === 'ABOVE') return rate >= r.value && (prev == null || prev < r.value);
    if (r.kind === 'BELOW') return rate <= r.value && (prev == null || prev > r.value);
    // Rounded to 0.01%, so an exact 3% move (30 → 30.90 is 2.9999…% in floats) still fires a 3% rule.
    return prev != null && prev > 0 && Math.round(Math.abs(((rate - prev) / prev) * 100) * 100) / 100 >= r.value;
  });
}

export async function evaluateAlerts(commodity: MarketCommodity, day: string, rate: number) {
  if (day !== todayIst()) return;
  const rules = (await prisma.marketPriceAlert.findMany({ where: { commodity, active: true } }))
    .filter((r) => r.lastFiredDay !== day)
    .map((r) => ({ ...r, value: Number(r.value) }));
  if (!rules.length) return;
  const prev = await previousPrice(commodity, day);
  const hit = trippedRules(rules, rate, prev?.rate ?? null);
  if (!hit.length) return;

  // 30-day context for the message.
  const since = new Date(Date.parse(`${day}T00:00:00Z`) - 30 * 86_400_000).toISOString().slice(0, 10);
  const month = await prisma.marketPrice.findMany({
    where: { commodity, day: { gte: since, lt: day }, status: 'CONFIRMED', source: { not: 'ESTIMATED' } },
    select: { rate: true },
  });
  const vals = month.map((m) => Number(m.rate));
  const extreme = vals.length >= 5 ? (rate > Math.max(...vals) ? ' - highest in 30 days' : rate < Math.min(...vals) ? ' - lowest in 30 days' : '') : '';

  const move = prev ? ((rate - prev.rate) / prev.rate) * 100 : null;
  const label = COMMODITY_LABEL[commodity];
  const reasons = hit.map((r) => `${label} ${describeRule(r.kind, r.value)}`).join('; ');
  const text =
    `${label} today ${fmtRate(rate)}` +
    (prev && move != null ? ` (${move >= 0 ? '▲' : '▼'} ${Math.abs(move).toFixed(1)}% vs ${fmtRate(prev.rate)} on ${prev.day})` : '') +
    `${extreme}. Alert: ${reasons}.`;

  const res = await sendInternalNotice({ title: 'RVP Market Price Alert', text, relatedType: 'MARKET_PRICE_ALERT' });
  await prisma.$transaction([
    prisma.marketPriceAlert.updateMany({ where: { id: { in: hit.map((r) => r.id) } }, data: { lastFiredDay: day } }),
    prisma.marketPriceAlertEvent.create({
      data: { alertId: hit[0].id, commodity, day, message: text, sentTo: res.sent, ok: res.ok, error: res.error ?? null },
    }),
  ]);
  logger.info(`[market-alert] ${label} ${fmtRate(rate)}: ${reasons} - ${res.ok ? `sent to ${res.sent}` : res.error}`);
}

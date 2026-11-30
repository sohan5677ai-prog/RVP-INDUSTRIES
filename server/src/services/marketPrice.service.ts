import type { MarketCommodity, MarketPriceSource, MarketPriceStatus } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';
import { istDay } from '../lib/unfixedContract.js';

/**
 * Daily market prices (black seed, white pappu). One row per commodity per IST
 * day in MarketPrice, kept forever. Black seed is the same number the unfixed
 * contracts run on, so every confirmed real black-seed price is mirrored into
 * UnfixedMarketRate (and today's into CompanyProfile.unfixedMarketRate) - one
 * figure, two readers. Estimated rows never reach the contract maths.
 */

export const COMMODITIES: MarketCommodity[] = ['BLACK_SEED', 'WHITE_PAPPU'];

export const COMMODITY_LABEL: Record<MarketCommodity, string> = {
  BLACK_SEED: 'Black seed',
  WHITE_PAPPU: 'White pappu',
};

/** A WhatsApp reply that moves further than this from the last price is held for a YES. */
export const SANITY_LIMIT_PCT = 5;

export const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export const todayIst = () => istDay(new Date());

/** Write one black-seed day into the unfixed-contract table (and today's "current" rate). */
async function mirrorBlackSeedToUnfixed(day: string, rate: number | null, by: string | null) {
  await prisma.$transaction(async (tx) => {
    if (rate == null) await tx.unfixedMarketRate.deleteMany({ where: { day } });
    else
      await tx.unfixedMarketRate.upsert({
        where: { day },
        create: { day, rate, enteredBy: by },
        update: { rate, enteredBy: by },
      });
    if (day === todayIst()) {
      const profile = await tx.companyProfile.findFirst({ select: { id: true } });
      if (profile) {
        await tx.companyProfile.update({
          where: { id: profile.id },
          data: { unfixedMarketRate: rate, unfixedMarketRateAt: rate == null ? null : new Date() },
        });
      }
    }
  });
}

export interface SavePriceArgs {
  commodity: MarketCommodity;
  day: string;
  rate: number;
  source: MarketPriceSource;
  status?: MarketPriceStatus;
  by?: string | null;
  phone?: string | null;
  note?: string | null;
}

/** Save (insert or replace) one day's price. The single write path for every source. */
export async function saveMarketPrice(a: SavePriceArgs) {
  const status = a.status ?? 'CONFIRMED';
  const row = await prisma.marketPrice.upsert({
    where: { commodity_day: { commodity: a.commodity, day: a.day } },
    create: {
      commodity: a.commodity,
      day: a.day,
      rate: a.rate,
      source: a.source,
      status,
      enteredBy: a.by ?? null,
      enteredPhone: a.phone ?? null,
      note: a.note ?? null,
    },
    update: {
      rate: a.rate,
      source: a.source,
      status,
      enteredBy: a.by ?? null,
      enteredPhone: a.phone ?? null,
      note: a.note ?? null,
    },
  });
  if (a.commodity === 'BLACK_SEED' && status === 'CONFIRMED' && a.source !== 'ESTIMATED') {
    await mirrorBlackSeedToUnfixed(a.day, a.rate, a.by ?? null);
  }
  // Today's real price may trip a price alert. Fire-and-forget: an alert send
  // must never fail or slow the save. Loaded lazily (the alert module imports this one).
  if (status === 'CONFIRMED' && (a.source === 'MANUAL' || a.source === 'WHATSAPP') && a.day === todayIst()) {
    void import('./marketAlert.service.js')
      .then((m) => m.evaluateAlerts(a.commodity, a.day, a.rate))
      .catch((err) => logger.error('[market-alert] evaluation failed', err));
  }
  return row;
}

/** Remove one day's price. A real black-seed price also leaves the unfixed table. */
export async function deleteMarketPrice(commodity: MarketCommodity, day: string) {
  const existing = await prisma.marketPrice.findUnique({ where: { commodity_day: { commodity, day } } });
  if (!existing) return false;
  await prisma.marketPrice.delete({ where: { id: existing.id } });
  if (commodity === 'BLACK_SEED' && existing.source !== 'ESTIMATED') {
    await mirrorBlackSeedToUnfixed(day, null, null);
  }
  return true;
}

/**
 * Called by the Unfixed Contracts page's own rate box, which writes
 * UnfixedMarketRate directly: keeps MarketPrice in step without mirroring back.
 */
export async function mirrorUnfixedRateToMarketPrice(day: string, rate: number | null, by: string | null) {
  try {
    if (rate == null) {
      await prisma.marketPrice.deleteMany({ where: { commodity: 'BLACK_SEED', day, source: { not: 'ESTIMATED' } } });
      return;
    }
    await prisma.marketPrice.upsert({
      where: { commodity_day: { commodity: 'BLACK_SEED', day } },
      create: { commodity: 'BLACK_SEED', day, rate, source: 'MANUAL', enteredBy: by },
      update: { rate, source: 'MANUAL', status: 'CONFIRMED', enteredBy: by },
    });
  } catch (err) {
    logger.error('[market-price] could not mirror unfixed rate', err);
  }
}

/** Copy any UnfixedMarketRate day not yet in MarketPrice (idempotent; run on boot). */
export async function syncLegacyBlackSeedRates(): Promise<number> {
  const [legacy, have] = await Promise.all([
    prisma.unfixedMarketRate.findMany(),
    prisma.marketPrice.findMany({ where: { commodity: 'BLACK_SEED' }, select: { day: true, source: true } }),
  ]);
  const real = new Set(have.filter((h) => h.source !== 'ESTIMATED').map((h) => h.day));
  const missing = legacy.filter((l) => !real.has(l.day));
  for (const l of missing) {
    await prisma.marketPrice.upsert({
      where: { commodity_day: { commodity: 'BLACK_SEED', day: l.day } },
      create: { commodity: 'BLACK_SEED', day: l.day, rate: l.rate, source: 'LEGACY', enteredBy: l.enteredBy },
      update: { rate: l.rate, source: 'LEGACY', status: 'CONFIRMED', enteredBy: l.enteredBy },
    });
  }
  return missing.length;
}

/** Commodities with no confirmed, real price for the day - what the reminder chases. */
export async function missingCommodities(day: string): Promise<MarketCommodity[]> {
  const rows = await prisma.marketPrice.findMany({
    where: { day, status: 'CONFIRMED', source: { not: 'ESTIMATED' } },
    select: { commodity: true },
  });
  const have = new Set(rows.map((r) => r.commodity));
  return COMMODITIES.filter((c) => !have.has(c));
}

/** The latest confirmed real price strictly before `day`, for the sanity check. */
export async function previousPrice(commodity: MarketCommodity, day: string): Promise<{ day: string; rate: number } | null> {
  const row = await prisma.marketPrice.findFirst({
    where: { commodity, day: { lt: day }, status: 'CONFIRMED', source: { not: 'ESTIMATED' } },
    orderBy: { day: 'desc' },
    select: { day: true, rate: true },
  });
  return row ? { day: row.day, rate: Number(row.rate) } : null;
}

export function pctChange(from: number, to: number): number {
  return from === 0 ? 0 : ((to - from) / from) * 100;
}

// ── WhatsApp reply parsing ───────────────────────────────────────────────────

export interface ParsedPriceReply {
  prices: Partial<Record<MarketCommodity, number>>;
  /** True when a figure looked like ₹/quintal and was divided by 100. */
  perQuintal: MarketCommodity[];
  /** White-pappu delivered rates quoted per destination. */
  quotes: Record<string, number>;
}

const KEYS: Array<{ commodity: MarketCommodity; re: RegExp }> = [
  { commodity: 'BLACK_SEED', re: /\b(?:b\.?\s?s\.?|black\s*seeds?|blackseeds?|seeds?)\b/i },
  { commodity: 'WHITE_PAPPU', re: /\b(?:w\.?\s?p\.?|white\s*pappu|whitepappu|pappu)\b/i },
];

const PRICE_NUM = String.raw`\s*(?:[:=\-–]|is|@)?\s*(?:₹|rs\.?|inr)?\s*(\d{1,5}(?:\.\d{1,4})?)`;
const PAPPU_WORD = /\b(?:w\.?\s?p\.?|white\s*pappu|whitepappu|pappu)\b/i;

/** A ₹/quintal figure (≥ 1000) read as ₹/kg. */
const perKg = (n: number) => (n >= 1000 ? Math.round((n / 100) * 10000) / 10000 : n);

/** "Barshi - 1" → /barshi\s*-\s*1\b/ - spacing-tolerant, case-insensitive. */
function destinationPattern(name: string): string {
  const esc = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return name
    .trim()
    .split(/\s*-\s*/)
    .map((part) => part.split(/\s+/).map(esc).join(String.raw`\s*`))
    .join(String.raw`\s*-\s*`);
}

/**
 * Read "BS 92.5 WP 48", "Black seed - 92.50, Pappu: 48", "bs ₹92 / wp rs 48"
 * and the like. Each keyword must be followed (within a few symbols) by its
 * number. With `destinations` (the Settings freight list), a white-pappu reply
 * may also quote destinations: "WP 48 BARSHI 49.5 SURAT 51". A destination is
 * only read when the message also names pappu, so "Surat 28" alone is never a
 * price. Returns null when the message is not a price reply at all.
 */
export function parsePriceReply(raw: string, destinations: string[] = []): ParsedPriceReply | null {
  let text = raw.replace(/[*_~]/g, ' ').replace(/,(?=\d{3}\b)/g, '');
  // Only a short, price-only message counts. A forwarded lorry booking ("black
  // seed 30 ton, KA01...") or a long chat must fall through to the other
  // inbound handlers untouched.
  if (text.length > 160) return null;
  if (/\b(?:tons?|tonnes?|mt|kgs?|lorry|lorries|bags?|truck|vehicle|freight|load)\b/i.test(text)) return null;

  const quotes: Record<string, number> = {};
  if (destinations.length && PAPPU_WORD.test(text)) {
    // Longest names first, and each match is cut out, so "Barshi - 1" is never
    // also read as "Barshi".
    for (const d of [...destinations].sort((a, b) => b.length - a.length)) {
      const m = new RegExp(String.raw`\b` + destinationPattern(d) + String.raw`\b` + PRICE_NUM, 'i').exec(text);
      if (!m) continue;
      const n = Number(m[1]);
      if (!(n > 0)) continue;
      quotes[d] = perKg(n);
      text = text.slice(0, m.index) + ' ' + text.slice(m.index + m[0].length);
    }
  }

  const prices: ParsedPriceReply['prices'] = {};
  const perQuintal: MarketCommodity[] = [];
  for (const { commodity, re } of KEYS) {
    const m = new RegExp(`${re.source}${PRICE_NUM}`, 'i').exec(text);
    if (!m) continue;
    const n = Number(m[1]);
    if (!Number.isFinite(n) || n <= 0) continue;
    if (n >= 1000) perQuintal.push(commodity);
    prices[commodity] = perKg(n);
  }
  const found = Object.keys(prices).length;
  // Every number left in the message must be one of the prices read.
  if (!found && !Object.keys(quotes).length) return null;
  if ((text.match(/\d+(?:\.\d+)?/g) ?? []).length !== found) return null;
  return { prices, perQuintal, quotes };
}

export function isYes(raw: string): boolean {
  return /^\s*(?:yes|y|ok|okay|confirm|confirmed|correct|haan|ha|avunu)\s*[.!]?\s*$/i.test(raw.replace(/[*_~]/g, ''));
}

/** The reminder's "Same as yesterday" quick-reply button, or the word SAME typed alone. */
export function isSameAsYesterday(raw: string): boolean {
  return /^\s*(?:same(?:\s+as\s+yesterday)?|same\s+rate|no\s+change)\s*[.!]?\s*$/i.test(raw.replace(/[*_~]/g, ''));
}

export const fmtRate =(n: number) => `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;

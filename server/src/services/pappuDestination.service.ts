import { prisma } from '../lib/prisma.js';
import { istDay } from '../lib/unfixedContract.js';
import type { MarketPriceSource } from '@prisma/client';
import { freightDestinationKey } from '../lib/transportFreight.js';

/**
 * White pappu is typed ONCE a day as the ex-factory rate (at our gate). Each
 * delivery destination's rate is then calculated:
 *
 *   destination rate = ex-factory + freight to it (Settings, ₹/tonne ÷ 1000)
 *                      + that destination's usual premium
 *
 * The premium is learned from our own pappu sale orders, never typed: for each
 * order, its net-back (rate − booked freight/kg) is compared with the average
 * net-back of all pappu orders booked within ±3 days of it. The median of those
 * gaps per destination is the premium ("Silvassa usually pays ₹1.50 more than
 * freight explains"). Only the exceptions are typed, as MarketPriceQuote rows.
 */

const WINDOW_DAYS = 120;
const NEIGHBOUR_DAYS = 3;
const MIN_SAMPLES = 2;

export interface DestinationInfo {
  destination: string;
  freightPerKg: number;
  /** ₹/kg over (or under, if negative) what freight alone explains. */
  premium: number;
  /** Orders the premium was learned from (0 = not enough sales yet, premium 0). */
  samples: number;
  /** All-time pappu orders to this destination - used to sort the list. */
  orders: number;
}

const round05 = (n: number) => Math.round(n * 20) / 20;
const r2 = (n: number) => Math.round(n * 100) / 100;

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const dayNum = (day: string) => Date.parse(`${day}T00:00:00Z`) / 86_400_000;

const FULL_LORRY_KG = 35_000;
const titleCase = (key: string) => key.charAt(0) + key.slice(1).toLowerCase();

export interface Lane {
  /** freightDestinationKey, e.g. AHILYANAGAR - old spellings fold onto it. */
  key: string;
  /** Display name, e.g. "Ahilyanagar". */
  name: string;
  freightPerKg: number;
}

/**
 * The destinations we price pappu for: one per lane on the transporter rate
 * card (Transports → Full lorry ₹), freight = full-lorry lump sum ÷ 35 t. Old
 * spellings on our orders ("Barshi - 1", "Nagar") fold onto their lane through
 * freightDestinationKey, so each town appears once. Only when no rate card
 * exists does it fall back to the per-tonne Settings freight table.
 */
export async function destinationLanes(): Promise<Lane[]> {
  const cards = await prisma.transportFreightRate.findMany({ where: { flatAmount: { gt: 0 } } });
  const byKey = new Map<string, Lane>();
  if (cards.length) {
    for (const c of cards) {
      const key = freightDestinationKey(c.destination);
      if (!key) continue;
      const perKg = r2(Number(c.flatAmount) / (c.forTonnageKg || FULL_LORRY_KG));
      // Two agencies on one lane: price on the cheaper lorry.
      const cur = byKey.get(key);
      if (!cur || perKg < cur.freightPerKg) byKey.set(key, { key, name: titleCase(key), freightPerKg: perKg });
    }
  } else {
    for (const f of await prisma.freightRate.findMany()) {
      const key = freightDestinationKey(f.destination);
      if (key && !byKey.has(key)) byKey.set(key, { key, name: titleCase(key), freightPerKg: r2(Number(f.ratePerTonne) / 1000) });
    }
  }
  return [...byKey.values()];
}

/** Every pricing lane with its freight/kg and learned premium. */
export async function pappuDestinations(): Promise<DestinationInfo[]> {
  const [lanes, orders] = await Promise.all([
    destinationLanes(),
    prisma.saleOrder.findMany({
      where: { product: 'PAPPU' },
      select: { saleDate: true, ratePerKg: true, tonnageKg: true, freightCharge: true, priceType: true, destination: true },
      orderBy: { saleDate: 'asc' },
    }),
  ]);
  const freight = new Map(lanes.map((l) => [l.key, l.freightPerKg]));

  // Net-back per order: what it paid us at the gate. Each order is filed under
  // its lane key, so "Barshi - 1" and "Barshi" learn one premium together.
  const pts = orders
    .map((o) => {
      const rate = Number(o.ratePerKg);
      const key = o.priceType === 'BASE' ? null : freightDestinationKey(o.destination) || null;
      const bookedFreight = o.tonnageKg > 0 ? Number(o.freightCharge) / o.tonnageKg : 0;
      const fpk = o.priceType === 'BASE' ? 0 : bookedFreight || (key ? freight.get(key) ?? 0 : 0);
      return { day: istDay(o.saleDate), n: dayNum(istDay(o.saleDate)), dest: key, netBack: rate - fpk };
    })
    .filter((p) => p.netBack > 0);

  const cutoff = dayNum(istDay(new Date())) - WINDOW_DAYS;
  const gapsBy = new Map<string, { recent: number[]; all: number[] }>();
  for (const p of pts) {
    if (!p.dest) continue;
    const peers = pts.filter((q) => q !== p && Math.abs(q.n - p.n) <= NEIGHBOUR_DAYS);
    if (!peers.length) continue;
    const ref = peers.reduce((s, q) => s + q.netBack, 0) / peers.length;
    const g = gapsBy.get(p.dest) ?? { recent: [], all: [] };
    g.all.push(p.netBack - ref);
    if (p.n >= cutoff) g.recent.push(p.netBack - ref);
    gapsBy.set(p.dest, g);
  }
  const counts = new Map<string, number>();
  for (const p of pts) if (p.dest) counts.set(p.dest, (counts.get(p.dest) ?? 0) + 1);

  return lanes
    .map((l) => {
      const g = gapsBy.get(l.key);
      // Recent sales first; a quiet destination falls back to its last 10 ever.
      const sample = g && g.recent.length >= MIN_SAMPLES ? g.recent : g ? g.all.slice(-10) : [];
      const enough = sample.length >= MIN_SAMPLES;
      return {
        destination: l.name,
        freightPerKg: l.freightPerKg,
        premium: enough ? round05(median(sample)) : 0,
        samples: enough ? sample.length : 0,
        orders: counts.get(l.key) ?? 0,
      };
    })
    .sort((a, b) => b.orders - a.orders || a.destination.localeCompare(b.destination));
}

export interface DestinationRate extends DestinationInfo {
  calculated: number | null;
  quoted: number | null;
  rate: number | null;
  kind: 'QUOTED' | 'CALCULATED' | null;
  /** The rate minus freight: what it is worth at our gate - the "best market" ranking. */
  netBack: number | null;
}

/** Every destination's rate for one day (quoted where typed, calculated otherwise). */
export async function destinationRatesFor(day: string): Promise<{ exFactory: number | null; rates: DestinationRate[] }> {
  const [dests, ex, quotes] = await Promise.all([
    pappuDestinations(),
    prisma.marketPrice.findUnique({ where: { commodity_day: { commodity: 'WHITE_PAPPU', day } } }),
    prisma.marketPriceQuote.findMany({ where: { day } }),
  ]);
  const exFactory = ex && ex.status === 'CONFIRMED' ? Number(ex.rate) : null;
  const q = new Map(quotes.map((x) => [x.destination, Number(x.rate)]));
  return {
    exFactory,
    rates: dests.map((d) => {
      const calculated = exFactory != null ? r2(exFactory + d.freightPerKg + d.premium) : null;
      const quoted = q.get(d.destination) ?? null;
      const rate = quoted ?? calculated;
      return {
        ...d,
        calculated,
        quoted,
        rate,
        kind: quoted != null ? 'QUOTED' : calculated != null ? 'CALCULATED' : null,
        netBack: rate != null ? r2(rate - d.freightPerKg) : null,
      };
    }),
  };
}

/** Save (or with null, clear) one destination's quoted rate for a day. */
export async function saveDestinationQuote(a: { day: string; destination: string; rate: number | null; source: MarketPriceSource; by: string | null }) {
  if (a.rate == null) {
    await prisma.marketPriceQuote.deleteMany({ where: { day: a.day, destination: a.destination } });
    return;
  }
  await prisma.marketPriceQuote.upsert({
    where: { day_destination: { day: a.day, destination: a.destination } },
    create: { day: a.day, destination: a.destination, rate: a.rate, source: a.source, enteredBy: a.by },
    update: { rate: a.rate, source: a.source, enteredBy: a.by },
  });
}

import type { Request, Response } from 'express';
import type { MarketCommodity } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { HttpError } from '../lib/httpError.js';
import { istDay } from '../lib/unfixedContract.js';
import {
  COMMODITIES,
  DAY_RE,
  SANITY_LIMIT_PCT,
  deleteMarketPrice,
  missingCommodities,
  saveMarketPrice,
  todayIst,
} from '../services/marketPrice.service.js';
import { REMINDER_SLOTS, currentSlot, runMarketPriceReminder } from '../services/marketPriceWhatsapp.service.js';
import { templateId } from '../services/whatsapp.service.js';
import { destinationLanes, pappuDestinations, saveDestinationQuote } from '../services/pappuDestination.service.js';
import { freightDestinationKey } from '../lib/transportFreight.js';
import { marketInsights } from '../services/marketInsights.service.js';
import { DEFAULT_ALERT_IDS, describeRule } from '../services/marketAlert.service.js';
import { forecastView } from '../services/marketForecast.service.js';
import { addDays } from '../lib/marketForecast.js';
import { landedPricePerKg } from '../lib/calc.js';
import { composeDigest, runWeeklyDigest } from '../services/marketDigest.service.js';
import { destinationRatesFor } from '../services/pappuDestination.service.js';

async function actorName(req: Request): Promise<string | null> {
  if (!req.user?.userId) return null;
  const u = await prisma.user.findUnique({ where: { id: req.user.userId }, select: { name: true } });
  return u?.name ?? null;
}

function assertDay(day: string) {
  if (!DAY_RE.test(day) || Number.isNaN(new Date(`${day}T00:00:00+05:30`).getTime())) {
    throw new HttpError(400, 'Give the day as yyyy-mm-dd.');
  }
  if (day > todayIst()) throw new HttpError(400, 'A market price cannot be entered for a future day.');
}

const rateField = z.number().positive().max(100000).nullable().optional();

/** Weighted (by kg) average price per IST day. */
function dailyWeighted(rows: Array<{ at: Date; rate: number; kg: number }>) {
  const by = new Map<string, { value: number; kg: number; n: number }>();
  for (const r of rows) {
    if (!(r.rate > 0)) continue;
    const day = istDay(r.at);
    const w = r.kg > 0 ? r.kg : 1;
    const cur = by.get(day) ?? { value: 0, kg: 0, n: 0 };
    cur.value += r.rate * w;
    cur.kg += w;
    cur.n += 1;
    by.set(day, cur);
  }
  return [...by.entries()]
    .map(([day, v]) => ({ day, rate: Math.round((v.value / v.kg) * 100) / 100, kg: v.kg, orders: v.n }))
    .sort((a, b) => a.day.localeCompare(b.day));
}

/**
 * Our own black-seed buying (POs) and pappu selling (sale orders), per day.
 *
 * Both sides are expressed at our own factory gate, so buying and selling are
 * comparable with the typed market prices:
 *  - Black seed BUYING is the DELIVERED (landed-at-mill) price. A DELIVERY-priced
 *    PO already quotes that. A BASE-priced PO is quoted at the supplier's gate,
 *    so its inward freight (Purchase.freightCharge, spread over the vehicle or
 *    this arrival's net) is added - base + freight/kg - exactly as the Order
 *    Planner bands it. Freight is only known once a lorry arrives; a BASE PO not
 *    yet stocked in shows at base until it does (a re-run then lands it).
 *  - Pappu SELLING is the ex-factory net-back (sale rate − that order's own
 *    booked freight/kg), the same basis as the typed white-pappu price.
 * `sellingByDest` keeps each destination's delivered rate for that destination's chart.
 */
async function ownTradeAverages() {
  const [pos, sales] = await Promise.all([
    prisma.purchaseOrder.findMany({
      // Unfixed-contract lorries sit at the floor rate, and KNM batches are
      // synthetic rows - neither is a market buy.
      where: { status: { not: 'CANCELLED' }, unfixedContractId: null, createdBy: { not: 'KNM_BATCH' } },
      select: {
        poDate: true,
        pricePerKg: true,
        tonnageKg: true,
        priceType: true,
        stockIns: { select: { purchase: { select: { netWeightKg: true, freightCharge: true, freightTonnageKg: true } } } },
      },
    }),
    prisma.saleOrder.findMany({
      where: { product: 'PAPPU' },
      select: { saleDate: true, ratePerKg: true, tonnageKg: true, freightCharge: true, priceType: true, destination: true },
    }),
  ]);
  // Landed black-seed price per PO: BASE adds its arrivals' inward freight/kg
  // (weighted by each arrival's net), DELIVERY (and a not-yet-arrived BASE) is
  // taken at the PO price as entered.
  const buyRows: Array<{ at: Date; rate: number; kg: number }> = [];
  for (const p of pos) {
    const base = Number(p.pricePerKg);
    const arrivals = p.priceType === 'BASE' ? p.stockIns.filter((s) => s.purchase && s.purchase.netWeightKg > 0) : [];
    if (arrivals.length) {
      for (const s of arrivals) {
        const pu = s.purchase!;
        const basisKg = pu.freightTonnageKg || pu.netWeightKg;
        buyRows.push({ at: p.poDate, rate: landedPricePerKg(base, basisKg, Number(pu.freightCharge) || 0), kg: pu.netWeightKg });
      }
    } else {
      buyRows.push({ at: p.poDate, rate: base, kg: p.tonnageKg });
    }
  }
  const netBack = (s: (typeof sales)[number]) =>
    Number(s.ratePerKg) - (s.priceType === 'BASE' || s.tonnageKg <= 0 ? 0 : Number(s.freightCharge) / s.tonnageKg);
  // Filed under the lane's display name, so "Barshi - 1" and "Barshi" are one series.
  const lanes = new Map((await destinationLanes()).map((l) => [l.key, l.name]));
  const byDest = new Map<string, typeof sales>();
  for (const s of sales) {
    if (s.priceType === 'BASE' || !s.destination) continue;
    const name = lanes.get(freightDestinationKey(s.destination));
    if (!name) continue;
    byDest.set(name, [...(byDest.get(name) ?? []), s]);
  }
  return {
    buying: dailyWeighted(buyRows),
    selling: dailyWeighted(sales.map((s) => ({ at: s.saleDate, rate: netBack(s), kg: s.tonnageKg }))),
    sellingByDest: Object.fromEntries(
      [...byDest.entries()].map(([d, list]) => [d, dailyWeighted(list.map((s) => ({ at: s.saleDate, rate: Number(s.ratePerKg), kg: s.tonnageKg })))])
    ),
  };
}

/**
 * GET /market-prices - the whole history (it is two rows a day, so even 20
 * years is small), events, our own buying/selling averages for the overlay,
 * and today's reminder status.
 */
export async function getMarketPrices(_req: Request, res: Response) {
  const today = todayIst();
  const [rows, events, own, missing, reminders, destinations, quotes] = await Promise.all([
    prisma.marketPrice.findMany({ orderBy: [{ day: 'asc' }, { commodity: 'asc' }] }),
    prisma.marketPriceEvent.findMany({ orderBy: { day: 'asc' } }),
    ownTradeAverages(),
    missingCommodities(today),
    prisma.marketPriceReminder.findMany({ where: { day: today }, orderBy: { sentAt: 'asc' } }),
    pappuDestinations(),
    prisma.marketPriceQuote.findMany({ orderBy: [{ day: 'asc' }, { destination: 'asc' }] }),
  ]);
  res.json({
    today,
    rows: rows.map((r) => ({
      commodity: r.commodity,
      day: r.day,
      rate: Number(r.rate),
      source: r.source,
      status: r.status,
      enteredBy: r.enteredBy,
      note: r.note,
      updatedAt: r.updatedAt,
    })),
    events,
    own,
    destinations,
    quotes: quotes.map((q) => ({ day: q.day, destination: q.destination, rate: Number(q.rate), source: q.source, enteredBy: q.enteredBy })),
    reminder: {
      slots: REMINDER_SLOTS,
      missing,
      sent: reminders.map((r) => ({ slot: r.slot, ok: r.ok, error: r.error, recipients: r.recipients, sentAt: r.sentAt, missing: r.missing })),
      ownTemplate: Boolean(templateId('MARKET_PRICE_REMINDER')),
      cronEnabled: process.env.WHATSAPP_CRON_ENABLED === 'true',
    },
    sanityLimitPct: SANITY_LIMIT_PCT,
  });
}

const saveDaySchema = z.object({
  blackSeed: rateField,
  whitePappu: rateField,
  note: z.string().max(300).nullable().optional(),
  /** White-pappu delivered rates quoted for destinations (null clears a quote). */
  destinations: z.record(z.string(), z.number().positive().max(100000).nullable()).optional(),
});

/** PUT /market-prices/:day { blackSeed?, whitePappu? } - null clears; an omitted field is untouched. */
export async function saveMarketPriceDay(req: Request, res: Response) {
  const day = String(req.params.day);
  assertDay(day);
  const body = saveDaySchema.parse(req.body);
  const by = await actorName(req);
  const pairs: Array<[MarketCommodity, number | null | undefined]> = [
    ['BLACK_SEED', body.blackSeed],
    ['WHITE_PAPPU', body.whitePappu],
  ];
  for (const [commodity, rate] of pairs) {
    if (rate === undefined) continue;
    if (rate === null) await deleteMarketPrice(commodity, day);
    else await saveMarketPrice({ commodity, day, rate, source: 'MANUAL', by, note: body.note ?? null });
  }
  if (body.destinations) {
    const lanes = new Map((await destinationLanes()).map((l) => [l.key, l.name]));
    for (const [typed, rate] of Object.entries(body.destinations)) {
      const destination = lanes.get(freightDestinationKey(typed));
      if (!destination) throw new HttpError(400, `Unknown destination "${typed}" - add the lane under Transports → Full lorry ₹ first.`);
      await saveDestinationQuote({ day, destination, rate, source: 'MANUAL', by });
    }
  }
  res.json({ ok: true, day });
}

const importSchema = z.object({
  overwrite: z.boolean().optional(),
  rows: z
    .array(
      z.object({
        day: z.string(),
        commodity: z.enum(['BLACK_SEED', 'WHITE_PAPPU']),
        rate: z.number().positive().max(100000),
      })
    )
    .min(1)
    .max(20000),
});

/**
 * POST /market-prices/import - bulk history (old notebooks / Excel). A day that
 * already has a real price is skipped unless `overwrite`; an estimated one is
 * always replaced, since a real quote beats an estimate.
 */
export async function importMarketPrices(req: Request, res: Response) {
  const { rows, overwrite } = importSchema.parse(req.body);
  const by = await actorName(req);
  const bad = rows.filter((r) => !DAY_RE.test(r.day) || r.day > todayIst());
  if (bad.length) throw new HttpError(400, `${bad.length} row(s) have an invalid or future date, e.g. ${bad[0].day}.`);

  const existing = await prisma.marketPrice.findMany({
    where: { day: { in: [...new Set(rows.map((r) => r.day))] } },
    select: { commodity: true, day: true, source: true },
  });
  const real = new Set(existing.filter((e) => e.source !== 'ESTIMATED').map((e) => `${e.commodity}|${e.day}`));

  let saved = 0;
  let skipped = 0;
  for (const r of rows) {
    if (!overwrite && real.has(`${r.commodity}|${r.day}`)) {
      skipped++;
      continue;
    }
    await saveMarketPrice({ commodity: r.commodity, day: r.day, rate: r.rate, source: 'IMPORT', by, note: 'Imported' });
    saved++;
  }
  res.json({ saved, skipped });
}

const estimateSchema = z.object({ commodities: z.array(z.enum(['BLACK_SEED', 'WHITE_PAPPU'])).min(1).optional() });

/**
 * POST /market-prices/estimate - draw the chart from our own trades, carried
 * forward day by day. Black seed follows our PO prices (weighted by kg), white
 * pappu our pappu sale orders (ex-factory net-back); on a day with no trade the
 * last known rate is carried forward, so the estimated line runs unbroken from
 * the first trade on record right up to today - no isolated dots and no gaps.
 *
 * Real prices (manual / WhatsApp) are never touched: they are used as anchors
 * (a real price wins over a trade on the same day, and is carried forward after
 * it) and show through the dashed estimate. The estimated rows are regenerated
 * from scratch each run, so a newly entered PO or sale re-flows the whole line.
 * Estimated rows never reach the unfixed maths and are replaced the moment a
 * real price is entered for that day.
 */
export async function estimateMarketPrices(req: Request, res: Response) {
  const { commodities = COMMODITIES } = estimateSchema.parse(req.body ?? {});
  const own = await ownTradeAverages();
  const existing = await prisma.marketPrice.findMany({ select: { commodity: true, day: true, rate: true, source: true } });
  const by = await actorName(req);
  const today = todayIst();

  const result: Record<string, number> = {};
  for (const commodity of commodities) {
    // Real prices for this commodity: anchors we carry forward and never overwrite.
    const realByDay = new Map<string, number>();
    for (const e of existing) {
      if (e.commodity === commodity && e.source !== 'ESTIMATED') realByDay.set(e.day, Number(e.rate));
    }
    // Trade-derived anchors: PO weighted price (black seed) / pappu net-back (white pappu).
    const tradeByDay = new Map((commodity === 'BLACK_SEED' ? own.buying : own.selling).map((s) => [s.day, s.rate]));

    const anchorDays = [...new Set([...realByDay.keys(), ...tradeByDay.keys()])].filter((d) => d <= today).sort();
    if (!anchorDays.length) {
      result[commodity] = 0;
      continue;
    }

    const rows: Array<{ commodity: MarketCommodity; day: string; rate: number; source: 'ESTIMATED'; enteredBy: string | null; note: string }> = [];
    let last: number | null = null;
    let lastDay = '';
    for (let d = anchorDays[0]; d <= today; d = addDays(d, 1)) {
      // A real price wins over a trade on the same day.
      const anchor = realByDay.get(d) ?? tradeByDay.get(d);
      if (anchor != null) {
        last = anchor;
        lastDay = d;
      }
      if (last == null) continue; // before the first anchor - nothing to carry yet
      if (realByDay.has(d)) continue; // a real price stands; the estimate shows through it
      rows.push({
        commodity,
        day: d,
        rate: last,
        source: 'ESTIMATED',
        enteredBy: by,
        note: tradeByDay.has(d)
          ? `From our ${commodity === 'BLACK_SEED' ? 'PO' : 'sale'}(s) on ${d}`
          : `Carried forward from ${lastDay}`,
      });
    }

    // Regenerate cleanly so a new trade (or a removed estimate) re-flows the line.
    await prisma.$transaction([
      prisma.marketPrice.deleteMany({ where: { commodity, source: 'ESTIMATED' } }),
      prisma.marketPrice.createMany({ data: rows, skipDuplicates: true }),
    ]);
    result[commodity] = rows.length;
  }
  res.json({ added: result });
}

/** DELETE /market-prices/estimates - drop every estimated row. */
export async function clearEstimatedPrices(_req: Request, res: Response) {
  const { count } = await prisma.marketPrice.deleteMany({ where: { source: 'ESTIMATED' } });
  res.json({ removed: count });
}

const eventSchema = z.object({
  day: z.string(),
  title: z.string().trim().min(1).max(80),
  note: z.string().trim().max(500).nullable().optional(),
});

/** POST /market-prices/events - pin a note to a day on the chart. */
export async function createPriceEvent(req: Request, res: Response) {
  const body = eventSchema.parse(req.body);
  if (!DAY_RE.test(body.day)) throw new HttpError(400, 'Give the day as yyyy-mm-dd.');
  const row = await prisma.marketPriceEvent.create({
    data: { day: body.day, title: body.title, note: body.note || null, createdBy: await actorName(req) },
  });
  res.status(201).json(row);
}

/** DELETE /market-prices/events/:id */
export async function deletePriceEvent(req: Request, res: Response) {
  await prisma.marketPriceEvent.deleteMany({ where: { id: String(req.params.id) } });
  res.json({ ok: true });
}

/** POST /market-prices/remind-now - send a reminder right away (if anything is missing). */
export async function remindNow(_req: Request, res: Response) {
  const result = await runMarketPriceReminder(currentSlot() ?? REMINDER_SLOTS[0], { force: true });
  res.json(result);
}

/** GET /market-prices/insights - crushing margin inputs, stock at market, hold-or-sell, contract exposure. */
export async function getMarketInsights(_req: Request, res: Response) {
  res.json(await marketInsights());
}

// ── Phase 3: alerts, forecast, weekly summary, order-form hints ──────────────

/** GET /market-prices/outlook - alert rules + recent alerts, forecasts with their scorecard, weekly summaries. */
export async function getMarketOutlook(_req: Request, res: Response) {
  const [alerts, events, forecasts, digests] = await Promise.all([
    prisma.marketPriceAlert.findMany({ orderBy: [{ commodity: 'asc' }, { createdAt: 'asc' }] }),
    prisma.marketPriceAlertEvent.findMany({ orderBy: { createdAt: 'desc' }, take: 20 }),
    forecastView(),
    prisma.marketDigest.findMany({ orderBy: { weekKey: 'desc' }, take: 8 }),
  ]);
  res.json({
    alerts: alerts.map((a) => ({ ...a, value: Number(a.value), label: describeRule(a.kind, Number(a.value)) })),
    events,
    forecasts,
    digests,
    cronEnabled: process.env.WHATSAPP_CRON_ENABLED === 'true',
  });
}

const alertSchema = z.object({
  commodity: z.enum(['BLACK_SEED', 'WHITE_PAPPU']),
  kind: z.enum(['ABOVE', 'BELOW', 'MOVE_PCT']),
  value: z.number().positive().max(100000),
  note: z.string().trim().max(120).nullable().optional(),
});

/** POST /market-prices/alerts */
export async function createPriceAlert(req: Request, res: Response) {
  const body = alertSchema.parse(req.body);
  if (body.kind === 'MOVE_PCT' && body.value > 50) throw new HttpError(400, 'A daily move alert should be a % under 50.');
  const row = await prisma.marketPriceAlert.create({ data: { ...body, note: body.note || null, createdBy: await actorName(req) } });
  res.status(201).json(row);
}

/** PUT /market-prices/alerts/:id { active } */
export async function updatePriceAlert(req: Request, res: Response) {
  const { active } = z.object({ active: z.boolean() }).parse(req.body);
  await prisma.marketPriceAlert.updateMany({ where: { id: String(req.params.id) }, data: { active } });
  res.json({ ok: true });
}

/** DELETE /market-prices/alerts/:id */
export async function deletePriceAlert(req: Request, res: Response) {
  const id = String(req.params.id);
  // A built-in rule is paused, not deleted - deleting it would let the boot seed bring it back.
  if (Object.values(DEFAULT_ALERT_IDS).includes(id)) {
    await prisma.marketPriceAlert.updateMany({ where: { id }, data: { active: false } });
    return res.json({ ok: true, paused: true });
  }
  await prisma.marketPriceAlert.deleteMany({ where: { id } });
  res.json({ ok: true });
}

/** POST /market-prices/digest/preview - write this week's summary without sending it. */
export async function previewDigest(_req: Request, res: Response) {
  res.json(await composeDigest());
}

/** POST /market-prices/digest/send - write and send now (replaces this week's). */
export async function sendDigestNow(_req: Request, res: Response) {
  res.json(await runWeeklyDigest({ force: true }));
}

const referenceSchema = z.object({
  kind: z.enum(['SALE', 'PO']),
  destination: z.string().max(80).optional(),
  priceType: z.enum(['BASE', 'DELIVERY']).optional(),
});

/**
 * GET /market-prices/reference?kind=SALE|PO&destination=&priceType= - the
 * market price an order is compared with: pappu (ex-factory, or delivered at
 * the buyer's destination) for a sale; black seed (delivered at our mill) for
 * a PO. Only prices from the last 7 days count; older is no reference.
 */
export async function getMarketReference(req: Request, res: Response) {
  const q = referenceSchema.parse(req.query);
  const since = new Date(Date.now() - 7 * 86_400_000 + 5.5 * 3600_000).toISOString().slice(0, 10);
  const commodity: MarketCommodity = q.kind === 'SALE' ? 'WHITE_PAPPU' : 'BLACK_SEED';
  const latest = await prisma.marketPrice.findFirst({
    where: { commodity, day: { gte: since, lte: todayIst() }, status: 'CONFIRMED', source: { not: 'ESTIMATED' } },
    orderBy: { day: 'desc' },
  });
  if (!latest) return res.json({ rate: null });
  if (q.kind === 'PO') {
    return res.json({ rate: Number(latest.rate), day: latest.day, basis: 'black seed, delivered at our mill', comparable: q.priceType !== 'BASE' });
  }
  if (q.priceType === 'BASE') {
    return res.json({ rate: Number(latest.rate), day: latest.day, basis: 'white pappu, ex-factory', comparable: true });
  }
  if (!q.destination) {
    // A delivered price cannot be held against the ex-factory rate until we know where it is delivered.
    return res.json({ rate: Number(latest.rate), day: latest.day, basis: 'white pappu, ex-factory - pick the buyer for their delivered rate', comparable: false });
  }
  const key = freightDestinationKey(q.destination);
  const { rates } = await destinationRatesFor(latest.day);
  const lane = rates.find((r) => freightDestinationKey(r.destination) === key);
  if (!lane || lane.rate == null) {
    return res.json({ rate: Number(latest.rate), day: latest.day, basis: 'white pappu, ex-factory (no freight lane for this destination)', comparable: false });
  }
  res.json({ rate: lane.rate, day: latest.day, basis: `white pappu, delivered ${lane.destination}${lane.kind === 'QUOTED' ? ' (quoted)' : ''}`, comparable: true });
}

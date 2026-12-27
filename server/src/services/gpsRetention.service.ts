import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';
import { normaliseVehicleNumber } from '../controllers/gps.controller.js';

/**
 * Pruning the GPS trail.
 *
 * VehiclePing is the only table in the ERP that grows on a timer rather than
 * on someone doing business: the poller writes a row per vehicle per fix, for
 * the transporter's whole fleet and not just our lorries, which is tens of
 * thousands of rows a day and nothing in the application ever deleting one.
 * Left alone it fills the free 500 MB database in about six weeks and takes
 * the rest of the ERP down with it, so retention is not housekeeping here -
 * it is what keeps the feature affordable.
 *
 * The windows below are therefore chosen against that 500 MB, not against what
 * would be nice to keep. Both are overridable - GPS_PING_RETENTION_DAYS and
 * GPS_PING_HARD_RETENTION_DAYS - and the defaults are what should be widened
 * first if the database is ever paid for.
 *
 * Two windows, because the two kinds of row are worth keeping for different
 * lengths of time:
 *
 * - A plate that carried, was booked for or was slotted to one of our loads
 *   inside the long window keeps its trail for all of it, delivered or not: a
 *   delivery dispute is argued weeks later and the trail is the only record,
 *   since the provider has no history endpoint.
 * - Every other plate - someone else's lorry that happened to be on the feed -
 *   keeps the short window. Those rows exist so the office can see which
 *   vehicle is free today; last week's answer is of no use to anyone.
 *
 * The long window also acts as the backstop for a dispatch nobody ever closed,
 * which would otherwise hold its plate's trail open forever.
 */

/**
 * Short window: plates with nothing of ours on them.
 *
 * Sized for the free 500 MB database rather than for the feature. A fleet of
 * ninety lorries that are not ours writes about 26,000 thinned rows a day,
 * roughly 10 MB with indexes - so every day of this window is a permanent
 * 10 MB of somebody else's lorries. These rows exist so the office can see
 * which vehicle is free today, and two days answers that.
 */
const DEFAULT_RETENTION_DAYS = 2;
/**
 * Long window: applies to everything, our own lorries included.
 *
 * The one window that cannot be cut to taste. The provider has no history
 * endpoint, so a pruned row is gone for good and this is the only record of
 * where a lorry went - six weeks still covers a delivery dispute argued long
 * after the load was signed for.
 */
const DEFAULT_HARD_RETENTION_DAYS = 45;

/**
 * Rows per `deleteMany`. A single unbounded delete over a month of backlog is
 * one long transaction on the smallest Postgres instance Supabase sells; a few
 * thousand at a time keeps each statement short and lets the job give up
 * part-done without having held a lock the whole while.
 */
const BATCH = 5_000;

export interface GpsPruneResult {
  /** Rows removed by the short window. */
  prunedIdle: number;
  /** Rows removed by the long window. */
  prunedOld: number;
  /** Plates protected because they were on one of our loads. */
  protectedPlates: number;
  tookMs: number;
}

function envDays(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Delete in batches until the predicate stops matching.
 *
 * `deleteMany` takes no limit, so the batch is established by selecting ids
 * first. That is a second query per round, which is the price of never issuing
 * a delete whose size we do not already know.
 */
async function deleteInBatches(where: object): Promise<number> {
  let total = 0;
  for (;;) {
    const batch = await prisma.vehiclePing.findMany({
      where,
      select: { id: true },
      take: BATCH,
    });
    if (batch.length === 0) break;
    const { count } = await prisma.vehiclePing.deleteMany({
      where: { id: { in: batch.map((r) => r.id) } },
    });
    total += count;
    if (batch.length < BATCH) break;
  }
  return total;
}

/**
 * Every plate that was on one of our loads since `since`, whatever became of
 * the load. Wider than the poller's list on purpose: that one is about lorries
 * on the road now, this one about trips somebody may still argue over.
 */
async function ourPlatesSince(since: Date): Promise<string[]> {
  const [dispatches, bookings, slots] = await Promise.all([
    prisma.saleDispatch.findMany({
      where: { vehicleNumber: { not: null }, dispatchDate: { gte: since } },
      select: { vehicleNumber: true },
    }),
    prisma.transportConfirmation.findMany({
      where: { lorryNumber: { not: null }, createdAt: { gte: since } },
      select: { lorryNumber: true },
    }),
    prisma.dispatchSlot.findMany({
      where: { lorryNumber: { not: null }, date: { gte: since } },
      select: { lorryNumber: true },
    }),
  ]);
  const raw = [...dispatches.map((d) => d.vehicleNumber), ...[...bookings, ...slots].map((r) => r.lorryNumber)];
  return [...new Set(raw.map((n) => normaliseVehicleNumber(n ?? '')).filter(Boolean))];
}

/**
 * One retention pass. Never throws: this runs from a timer and from boot, and
 * a failed prune must not be able to stop the server coming up.
 */
export async function pruneVehiclePings(): Promise<GpsPruneResult> {
  const started = Date.now();
  const retentionDays = envDays('GPS_PING_RETENTION_DAYS', DEFAULT_RETENTION_DAYS);
  const hardDays = Math.max(
    retentionDays,
    envDays('GPS_PING_HARD_RETENTION_DAYS', DEFAULT_HARD_RETENTION_DAYS)
  );

  const result: GpsPruneResult = { prunedIdle: 0, prunedOld: 0, protectedPlates: 0, tookMs: 0 };

  try {
    const since = new Date(Date.now() - hardDays * 24 * 3_600_000);
    const plates = await ourPlatesSince(since);
    result.protectedPlates = plates.length;

    const idleCutoff = new Date(Date.now() - retentionDays * 24 * 3_600_000);
    result.prunedIdle = await deleteInBatches({
      recordedAt: { lt: idleCutoff },
      ...(plates.length > 0 ? { vehicleNumber: { notIn: plates } } : {}),
    });

    const hardCutoff = new Date(Date.now() - hardDays * 24 * 3_600_000);
    result.prunedOld = await deleteInBatches({ recordedAt: { lt: hardCutoff } });

    const total = result.prunedIdle + result.prunedOld;
    if (total > 0) {
      logger.info(
        `[gps-retention] pruned ${total} ping(s) - ${result.prunedIdle} past ${retentionDays}d, not ours, ` +
          `${result.prunedOld} past ${hardDays}d, ${plates.length} plate(s) held`
      );
    }
  } catch (err) {
    logger.error('[gps-retention] prune failed:', err);
  }

  result.tookMs = Date.now() - started;
  return result;
}

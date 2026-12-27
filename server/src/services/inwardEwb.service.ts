import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';
import { istCalendar, istMidnight } from '../lib/istDate.js';
import { normaliseLorryNo } from '../lib/qualityLorry.js';
import { ewbToGstin, parseInwardEwb, parseScannedCode, type ParsedInwardEwb } from '../lib/inwardEwb.js';
import { HttpError } from '../lib/httpError.js';
import { getCompanyProfileRow } from '../controllers/settings.controller.js';
import { TaxproService } from './taxpro.service.js';

/**
 * Inward e-way bill sync, for filling the party at the kata from the lorry
 * number.
 *
 * NIC will not list e-way bills generated today (error 366), so a bill raised
 * at 9 AM can be pulled from just after midnight. Lorries that take a day or
 * more to reach the mill are covered; same-day lorries are still typed by hand.
 *
 * Each run pulls yesterday's list (and the day before once more, for bills NIC
 * was slow to show), then fetches the full bill for any row with no vehicle
 * yet - the list may not carry the Part-B vehicle, and Part-B can be filled
 * after Part-A. Every list or bill fetch costs a TaxPro credit, so a day is not
 * re-pulled within RESYNC_MS and a bill is not re-fetched within DETAIL_RETRY_MS.
 */

const RESYNC_MS = 6 * 60 * 60 * 1000;
const DETAIL_RETRY_MS = 6 * 60 * 60 * 1000;
const DETAIL_MAX_AGE_DAYS = 5;
const DETAIL_CAP_PER_RUN = 80;
/** How old an EWB may be and still autofill a lorry. */
export const MATCH_WINDOW_DAYS = 7;

export function inwardEwbSyncEnabled(): boolean {
  return process.env.INWARD_EWB_SYNC !== 'false';
}

function ymd(c: { year: number; month: number; day: number }): string {
  return `${c.year}-${String(c.month).padStart(2, '0')}-${String(c.day).padStart(2, '0')}`;
}

function istDaysAgo(n: number) {
  return istCalendar(new Date(Date.now() - n * 24 * 60 * 60 * 1000));
}

async function partyIdsByGstin(gstins: string[]): Promise<Map<string, { id: string; name: string }>> {
  const wanted = new Set(gstins.filter(Boolean).map((g) => g.toUpperCase()));
  const map = new Map<string, { id: string; name: string }>();
  if (!wanted.size) return map;
  const parties = await prisma.party.findMany({
    where: { gstin: { not: null } },
    select: { id: true, name: true, gstin: true },
  });
  for (const p of parties) {
    const g = (p.gstin ?? '').trim().toUpperCase();
    if (wanted.has(g) && !map.has(g)) map.set(g, { id: p.id, name: p.name });
  }
  return map;
}

/** Upsert parsed bills, never wiping what a fuller earlier fetch wrote. */
async function saveBills(bills: ParsedInwardEwb[], raw: Map<string, unknown>, detail: boolean) {
  const parties = await partyIdsByGstin(bills.map((b) => b.supplierGstin ?? ''));
  for (const b of bills) {
    const party = b.supplierGstin ? parties.get(b.supplierGstin) : undefined;
    const fields = {
      ewbDate: b.ewbDate ?? undefined,
      supplierGstin: b.supplierGstin ?? undefined,
      supplierName: b.supplierName ?? undefined,
      partyId: party?.id ?? undefined,
      docNo: b.docNo ?? undefined,
      docDate: b.docDate ?? undefined,
      vehicleNumber: b.vehicleNumber ?? undefined,
      totalValue: b.totalValue ?? undefined,
      quantityText: b.quantityText ?? undefined,
      productName: b.productName ?? undefined,
      status: b.status ?? undefined,
      validUpto: b.validUpto ?? undefined,
      ...(detail ? { detailFetchedAt: new Date() } : {}),
      raw: (raw.get(b.ewbNo) ?? undefined) as any,
    };
    await prisma.inwardEwayBill.upsert({
      where: { ewbNo: b.ewbNo },
      create: { ewbNo: b.ewbNo, ...fields },
      update: fields,
    });
  }
}

/** Pull one generation date's list from NIC. `date` is YYYY-MM-DD (IST). */
export async function syncInwardDay(date: string): Promise<number> {
  const [y, m, d] = date.split('-').map(Number);
  try {
    const res: any = await TaxproService.getInwardEwayBills(istMidnight(y, m, d).toISOString());
    const rows: any[] = Array.isArray(res?.ewayBills) ? res.ewayBills : [];
    const parsed: ParsedInwardEwb[] = [];
    const raw = new Map<string, unknown>();
    for (const r of rows) {
      const p = parseInwardEwb(r);
      if (!p) continue;
      parsed.push(p);
      raw.set(p.ewbNo, r);
    }
    await saveBills(parsed, raw, false);
    await prisma.inwardEwbSyncDay.upsert({
      where: { date },
      create: { date, billCount: parsed.length, lastSyncedAt: new Date() },
      update: { billCount: parsed.length, lastSyncedAt: new Date(), lastError: null },
    });
    return parsed.length;
  } catch (err: any) {
    const msg = String(err?.message || err).slice(0, 500);
    // "No record found" is how NIC answers an empty day - not a failure.
    if (/no record|2009|not found/i.test(msg)) {
      await prisma.inwardEwbSyncDay.upsert({
        where: { date },
        create: { date, billCount: 0, lastSyncedAt: new Date() },
        update: { billCount: 0, lastSyncedAt: new Date(), lastError: null },
      });
      return 0;
    }
    await prisma.inwardEwbSyncDay.upsert({
      where: { date },
      create: { date, billCount: 0, lastSyncedAt: new Date(0), lastError: msg },
      update: { lastError: msg },
    });
    throw err;
  }
}

/** Fetch full bills for rows still missing a vehicle. */
export async function fillMissingVehicles(): Promise<number> {
  const since = new Date(Date.now() - DETAIL_MAX_AGE_DAYS * 24 * 60 * 60 * 1000);
  const retryBefore = new Date(Date.now() - DETAIL_RETRY_MS);
  const pending = await prisma.inwardEwayBill.findMany({
    where: {
      vehicleNumber: null,
      matchedTicketId: null,
      NOT: { status: 'CNL' },
      OR: [{ ewbDate: { gte: since } }, { ewbDate: null, createdAt: { gte: since } }],
      AND: [{ OR: [{ detailFetchedAt: null }, { detailFetchedAt: { lt: retryBefore } }] }],
    },
    orderBy: { ewbDate: 'desc' },
    take: DETAIL_CAP_PER_RUN,
    select: { ewbNo: true },
  });
  let filled = 0;
  for (const { ewbNo } of pending) {
    try {
      const res: any = await TaxproService.getLiveEwayBill(ewbNo);
      const data = res?.data && typeof res.data === 'object' ? res.data : {};
      const p = parseInwardEwb({ ewbNo, ...data });
      if (p) {
        await saveBills([p], new Map([[ewbNo, data]]), true);
        if (p.vehicleNumber) filled++;
      }
    } catch (err: any) {
      logger.warn(`[inward-ewb] detail fetch failed for ${ewbNo}: ${err?.message || err}`);
      await prisma.inwardEwayBill.update({ where: { ewbNo }, data: { detailFetchedAt: new Date() } }).catch(() => {});
    }
  }
  return filled;
}

let running: Promise<{ days: string[]; bills: number; vehiclesFilled: number }> | null = null;

/**
 * Pull what is due: yesterday unless pulled in the last RESYNC_MS, and the day
 * before if it has not been pulled since today began. `force` ignores both.
 */
export function runInwardEwbSync(opts: { force?: boolean } = {}) {
  if (running) return running;
  running = (async () => {
    const days: string[] = [];
    let bills = 0;
    const now = Date.now();
    const todayStart = istMidnight(istDaysAgo(0).year, istDaysAgo(0).month, istDaysAgo(0).day).getTime();
    const candidates = [ymd(istDaysAgo(1)), ymd(istDaysAgo(2))];
    const done = await prisma.inwardEwbSyncDay.findMany({ where: { date: { in: candidates } } });
    const last = new Map(done.map((r) => [r.date, r.lastSyncedAt.getTime()]));
    for (const [i, date] of candidates.entries()) {
      const at = last.get(date) ?? 0;
      const due = opts.force || (i === 0 ? now - at > RESYNC_MS : at < todayStart);
      if (!due) continue;
      try {
        bills += await syncInwardDay(date);
        days.push(date);
      } catch (err: any) {
        logger.error(`[inward-ewb] list pull for ${date} failed: ${err?.message || err}`);
      }
    }
    const vehiclesFilled = await fillMissingVehicles().catch((err) => {
      logger.error('[inward-ewb] vehicle fill failed:', err);
      return 0;
    });
    if (days.length || vehiclesFilled) {
      logger.info(`[inward-ewb] synced ${days.join(', ') || '-'}: ${bills} bills, ${vehiclesFilled} vehicles filled`);
    }
    return { days, bills, vehiclesFilled };
  })().finally(() => {
    running = null;
  });
  return running;
}

/**
 * Render's free server may be asleep at the scheduled time, so the kata's
 * lookup also nudges a sync in the background when one is due.
 */
export function maybeSyncInwardEwb(): void {
  if (!inwardEwbSyncEnabled()) return;
  void runInwardEwbSync().catch((err) => logger.error('[inward-ewb] background sync failed:', err));
}

export interface InwardEwbMatch {
  id: string;
  ewbNo: string;
  ewbDate: Date | null;
  partyId: string | null;
  partyName: string | null;
  knownParty: boolean;
  supplierName: string | null;
  supplierGstin: string | null;
  docNo: string | null;
  quantityText: string | null;
  productName: string | null;
  totalValue: number | null;
  validUpto: Date | null;
}

/**
 * Unused, live EWBs for a lorry. "Unused" means no ticket took it, or the
 * ticket that did was cancelled or deleted - so a mistaken ticket frees it.
 */
export async function findInwardEwbsForVehicle(vehicle: string): Promise<InwardEwbMatch[]> {
  const plate = normaliseLorryNo(vehicle);
  if (plate.length < 8) return [];
  const since = new Date(Date.now() - MATCH_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const rows = await prisma.inwardEwayBill.findMany({
    where: {
      vehicleNumber: plate,
      NOT: { status: 'CNL' },
      OR: [{ ewbDate: { gte: since } }, { ewbDate: null, createdAt: { gte: since } }],
    },
    orderBy: { ewbDate: 'desc' },
    take: 10,
  });
  const ticketIds = rows.map((r) => r.matchedTicketId).filter((x): x is string => !!x);
  const live = ticketIds.length
    ? new Set(
        (
          await prisma.weighbridgeTicket.findMany({
            where: { id: { in: ticketIds }, NOT: { status: 'CANCELLED' } },
            select: { id: true },
          })
        ).map((t) => t.id),
      )
    : new Set<string>();
  const open = rows.filter((r) => !r.matchedTicketId || !live.has(r.matchedTicketId));
  const partyIds = [...new Set(open.map((r) => r.partyId).filter((x): x is string => !!x))];
  const parties = partyIds.length
    ? new Map((await prisma.party.findMany({ where: { id: { in: partyIds } }, select: { id: true, name: true } })).map((p) => [p.id, p.name]))
    : new Map<string, string>();
  return open.map((r) => {
    const partyName = r.partyId ? parties.get(r.partyId) ?? null : null;
    return {
      id: r.id,
      ewbNo: r.ewbNo,
      ewbDate: r.ewbDate,
      partyId: partyName ? r.partyId : null,
      partyName: partyName ?? r.supplierName,
      knownParty: !!partyName,
      supplierName: r.supplierName,
      supplierGstin: r.supplierGstin,
      docNo: r.docNo,
      quantityText: r.quantityText,
      productName: r.productName,
      totalValue: r.totalValue != null ? Number(r.totalValue) : null,
      validUpto: r.validUpto,
    };
  });
}

/** Mark an EWB as used by a ticket. Silently ignores an unknown id. */
export async function markInwardEwbUsed(inwardEwbId: string, ticketId: string): Promise<void> {
  await prisma.inwardEwayBill
    .update({ where: { id: inwardEwbId }, data: { matchedTicketId: ticketId, matchedAt: new Date() } })
    .catch((err) => logger.warn(`[inward-ewb] could not link EWB ${inwardEwbId} to ticket ${ticketId}: ${err?.message || err}`));
}

export interface ScannedEwbResult extends InwardEwbMatch {
  source: 'EWB' | 'EINVOICE';
  vehicleNumber: string | null;
  /** Ticket that already took this EWB, if it is live. */
  usedByTicketNo: number | null;
  warning: string | null;
}

/**
 * The kata scanned a QR off the driver's e-way bill (or the supplier's
 * e-invoice). An EWB we already hold is answered from the table; otherwise one
 * GetEwayBill call (1 TaxPro credit) fetches it - this works for bills raised
 * TODAY, which the overnight list sync cannot see (NIC error 366). If NIC is
 * unreachable the GSTIN printed in the QR still finds the party.
 */
export async function resolveScannedCode(code: string): Promise<ScannedEwbResult> {
  const scan = parseScannedCode(code);
  if (scan.kind === 'UNKNOWN') {
    throw new HttpError(400, 'Could not read an e-way bill number from this code. Scan the QR on the e-way bill print, or type the 12-digit EWB number.');
  }
  const company = await getCompanyProfileRow();
  const ourGstin = (company.gstin ?? '').trim().toUpperCase();
  const warnings: string[] = [];

  if (scan.kind === 'EINVOICE') {
    const parties = await partyIdsByGstin([scan.gstin ?? '']);
    const party = scan.gstin ? parties.get(scan.gstin) : undefined;
    if (scan.buyerGstin && ourGstin && scan.buyerGstin !== ourGstin) warnings.push(`This invoice is billed to ${scan.buyerGstin}, not to us.`);
    warnings.push('E-invoice QR has no lorry or e-way bill number - scan the e-way bill QR to link the EWB.');
    return {
      id: '', ewbNo: '', ewbDate: scan.generatedAt, partyId: party?.id ?? null, partyName: party?.name ?? null,
      knownParty: !!party, supplierName: null, supplierGstin: scan.gstin, docNo: scan.docNo, quantityText: null,
      productName: null, totalValue: scan.totalValue, validUpto: null, source: 'EINVOICE', vehicleNumber: null,
      usedByTicketNo: null, warning: warnings.join(' '),
    };
  }

  const ewbNo = scan.ewbNo!;
  let row = await prisma.inwardEwayBill.findUnique({ where: { ewbNo } });
  if (!row?.detailFetchedAt) {
    try {
      const res: any = await TaxproService.getLiveEwayBill(ewbNo);
      const simulated = /simulated/i.test(String(res?.message ?? ''));
      const data = !simulated && res?.data && typeof res.data === 'object' ? res.data : null;
      if (data) {
        const toGstin = ewbToGstin(data);
        if (toGstin && ourGstin && toGstin !== ourGstin) warnings.push(`This e-way bill is addressed to ${toGstin}, not to us.`);
        const p = parseInwardEwb({ ewbNo, ...data });
        if (p) await saveBills([p], new Map([[ewbNo, data]]), true);
      } else if (simulated) {
        warnings.push('TaxPro is not configured - party taken from the GSTIN in the QR only.');
      }
    } catch (err: any) {
      logger.warn(`[inward-ewb] scan lookup failed for ${ewbNo}: ${err?.message || err}`);
      warnings.push('Could not reach NIC - party taken from the GSTIN in the QR; lorry and invoice no. not filled.');
    }
    row = await prisma.inwardEwayBill.findUnique({ where: { ewbNo } });
    if (!row) {
      // NIC gave nothing: keep what the QR itself says so the ticket can link it.
      await saveBills(
        [{
          ewbNo, ewbDate: scan.generatedAt, supplierGstin: scan.gstin, supplierName: null, docNo: null, docDate: null,
          vehicleNumber: null, totalValue: null, quantityText: null, productName: null, status: null, validUpto: null,
        }],
        new Map(),
        false,
      );
      row = await prisma.inwardEwayBill.findUnique({ where: { ewbNo } });
    }
  }
  if (!row) throw new HttpError(500, 'Could not save the scanned e-way bill');
  if (row.status === 'CNL') warnings.push('This e-way bill is CANCELLED on NIC.');
  if (row.validUpto && row.validUpto.getTime() < Date.now()) warnings.push('This e-way bill has expired.');

  let usedByTicketNo: number | null = null;
  if (row.matchedTicketId) {
    const t = await prisma.weighbridgeTicket.findFirst({
      where: { id: row.matchedTicketId, NOT: { status: 'CANCELLED' } },
      select: { ticketNo: true },
    });
    if (t) {
      usedByTicketNo = t.ticketNo;
      warnings.push(`Already used on kata ticket #${t.ticketNo}.`);
    }
  }
  const party = row.partyId ? await prisma.party.findUnique({ where: { id: row.partyId }, select: { id: true, name: true } }) : null;
  if (!party && row.supplierGstin) warnings.push(`Supplier GSTIN ${row.supplierGstin} is not in the party list.`);

  return {
    id: row.id,
    ewbNo: row.ewbNo,
    ewbDate: row.ewbDate,
    partyId: party?.id ?? null,
    partyName: party?.name ?? row.supplierName,
    knownParty: !!party,
    supplierName: row.supplierName,
    supplierGstin: row.supplierGstin,
    docNo: row.docNo,
    quantityText: row.quantityText,
    productName: row.productName,
    totalValue: row.totalValue != null ? Number(row.totalValue) : null,
    validUpto: row.validUpto,
    source: 'EWB',
    vehicleNumber: row.vehicleNumber,
    usedByTicketNo,
    warning: warnings.length ? warnings.join(' ') : null,
  };
}

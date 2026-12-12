import type { ApmcPermit, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { GST_STATES, gstStateName } from '../lib/gstStates.js';

/**
 * APMC permit jobs: the queue between the ERP screen and apmc-helper/.
 *
 * The portal (agrlmktg.ap.gov.in) only answers Indian connections and Render is
 * not in India, so the helper asks this server for work and reports back. It
 * asks by LONG POLL - one request held open for up to 50 s - rather than every
 * few seconds, because Render bills outbound traffic and the helper asks all
 * day long.
 */

export const ACTIVE_STATUSES = ['QUEUED', 'RUNNING', 'CAPTCHA'];
/** Same lorry again inside this window asks for confirmation first. */
export const DUPLICATE_WINDOW_HOURS = 12;
/** A running job with no word from the helper for this long is dead. */
const JOB_STALE_MS = 10 * 60_000;
/** Longest the helper is ever silent: one long poll plus slack. */
const HELPER_SILENT_MS = 75_000;
const LONG_POLL_MS = 50_000;

/* ------------------------------------------------------- field checks --- */

export const VEHICLE_RE = /^[A-Z]{2}\d{1,2}[A-Z]{0,3}\d{1,4}$/;

export const VEHICLE_TYPES = [
  { code: 'HMV', label: 'Lorry / truck', maxKg: 40_000 },
  { code: 'LCV', label: 'Mini truck / pickup', maxKg: 40_000 },
  { code: 'TRACT', label: 'Tractor', maxKg: 40_000 },
  { code: 'AUTO', label: 'Auto', maxKg: 3_000 },
] as const;

export const HOME_STATE = 'Andhra Pradesh';
/** Portal and GST spell these the same; AP is left out on purpose (see below). */
export const SOURCE_STATES = Object.values(GST_STATES)
  .filter((s) => s !== HOME_STATE && s !== 'Lakshadweep')
  .sort((a, b) => a.localeCompare(b));

const squash = (s: string) => s.toLowerCase().replace(/&/g, 'and').replace(/[^a-z]/g, '');
const STATE_SHORT: Record<string, string> = {
  ap: 'Andhra Pradesh', tn: 'Tamil Nadu', ka: 'Karnataka', kl: 'Kerala', ts: 'Telangana', tg: 'Telangana',
  mh: 'Maharashtra', mp: 'Madhya Pradesh', cg: 'Chhattisgarh', gj: 'Gujarat', od: 'Odisha', orissa: 'Odisha',
};

/** Typed state text ("KARNATAKA", "TN", "Tamilnadu") → the portal's spelling, or ''. */
export function normaliseState(text: string | null | undefined): string {
  const k = squash(text ?? '');
  if (!k) return '';
  return STATE_SHORT[k] ?? Object.values(GST_STATES).find((s) => squash(s) === k) ?? '';
}

/** A party's state: its GSTIN is the surest source, then the typed state. */
export function partyState(p: { gstin?: string | null; state?: string | null }): string {
  const fromGstin = /^\d{2}/.test(p.gstin ?? '') ? gstStateName(p.gstin!.slice(0, 2)) : '';
  return fromGstin || normaliseState(p.state);
}

export function mobile10(v: string | null | undefined): string {
  const d = (v ?? '').replace(/\D/g, '').slice(-10);
  return /^[6-9]\d{9}$/.test(d) ? d : '';
}

/** The portal takes plain names only. */
export const plainName = (v: string | null | undefined) =>
  (v ?? '').replace(/[^A-Za-z0-9,.&' -]/g, ' ').replace(/\s+/g, ' ').trim();

/** The weight and rate as the portal wants them: quintals and ₹ per quintal. */
export function toPortalUnits(weightKg: number, ratePerKg: number) {
  return {
    quantityQtl: Math.round(weightKg) / 100,
    ratePerQtl: Math.round(ratePerKg * 100 * 100) / 100,
  };
}

/* ------------------------------------------------------------- queue --- */

const helper = { lastSeen: 0, connected: 0, signedIn: false, firm: null as string | null };

export function helperStatus() {
  const online = helper.connected > 0 || Date.now() - helper.lastSeen < HELPER_SILENT_MS;
  return {
    helperOnline: online,
    helperLastSeen: helper.lastSeen ? new Date(helper.lastSeen).toISOString() : null,
    signedIn: online && helper.signedIn,
    firm: helper.firm,
  };
}

export function noteHelper(signedIn?: boolean, firm?: string | null) {
  helper.lastSeen = Date.now();
  if (signedIn !== undefined) helper.signedIn = signedIn;
  if (firm) helper.firm = firm;
}

const waiters = new Set<() => void>();

/** Wake the helper's held request: there is a new job. */
export function wakeHelper() {
  for (const wake of [...waiters]) wake();
}

type LogLine = { t: string; msg: string };
export function appendLog(logs: unknown, msg: string): Prisma.InputJsonValue {
  const list = (Array.isArray(logs) ? logs.slice(-99) : []) as LogLine[];
  return [...list, { t: new Date().toISOString(), msg: msg.slice(0, 500) }] as unknown as Prisma.InputJsonValue;
}

export async function expireStaleJobs() {
  await prisma.apmcPermit.updateMany({
    where: { status: { in: ACTIVE_STATUSES }, updatedAt: { lt: new Date(Date.now() - JOB_STALE_MS) } },
    data: {
      status: 'FAILED',
      captchaImage: null,
      captchaAnswer: null,
      error: 'The APMC helper stopped responding. Press Try again: it checks what was already made before doing anything.',
    },
  });
}

/** What the helper needs to run a job. Never the CAPTCHA or the log. */
async function helperJob(p: ApmcPermit) {
  const units = toPortalUnits(p.weightKg ?? 0, Number(p.ratePerKg ?? 0));
  // Orders and permits other rows already own, so a retry that goes looking for
  // what its earlier try left behind can never adopt another lorry's.
  const others = await prisma.apmcPermit.findMany({
    where: { id: { not: p.id }, portalPoId: { not: null }, createdAt: { gte: new Date(Date.now() - 7 * 86_400_000) } },
    select: { portalPoId: true, portalPermitId: true },
  });
  return {
    id: p.id,
    kind: p.kind,
    attempt: p.attempt,
    createdAt: p.createdAt.toISOString(),
    supplierName: p.supplierName,
    sourceTown: p.sourceTown,
    sourceState: p.sourceState,
    vehicleNumber: p.vehicleNumber,
    vehicleType: p.vehicleType,
    ...units,
    destinationVillage: p.destinationVillage,
    transporterName: p.transporterName,
    transporterMobile: p.transporterMobile,
    portalPoId: p.portalPoId,
    portalPermitId: p.portalPermitId,
    usedPoIds: others.map((o) => o.portalPoId).filter(Boolean),
    usedPermitIds: others.map((o) => o.portalPermitId).filter(Boolean),
  };
}

async function claimNext() {
  // First, so a job left over from hours ago is failed, not suddenly run: its
  // lorry has long gone.
  await expireStaleJobs();
  const next = await prisma.apmcPermit.findFirst({ where: { status: 'QUEUED' }, orderBy: { updatedAt: 'asc' } });
  if (!next) return null;
  const claimed = await prisma.apmcPermit.updateMany({
    where: { id: next.id, status: 'QUEUED' },
    data: { status: 'RUNNING', step: 'Started' },
  });
  return claimed.count ? helperJob(next) : null;
}

/** The next job, waiting up to 50 s for one. `gone` says the caller hung up. */
export async function waitForJob(gone: () => boolean, onHangup: (cb: () => void) => void) {
  helper.connected++;
  try {
    // Listen BEFORE looking, so a job queued between the two is not missed.
    let wake!: () => void;
    const woken = new Promise<void>((resolve) => (wake = resolve));
    waiters.add(wake);
    onHangup(wake);
    const timer = setTimeout(wake, LONG_POLL_MS);
    try {
      const now = await claimNext();
      if (now) return now;
      await woken;
    } finally {
      clearTimeout(timer);
      waiters.delete(wake);
    }
    return gone() ? null : await claimNext();
  } finally {
    helper.connected--;
    helper.lastSeen = Date.now();
  }
}

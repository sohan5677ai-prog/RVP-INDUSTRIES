/**
 * Pure rules for starting quality inspections automatically (no network, so
 * unit-tested):
 *  - which weighbridge first weights are a supplier's loaded black-seed lorry,
 *  - which open PO that lorry belongs to,
 *  - when an unused 24 h link should be re-sent.
 */
import { normaliseLorryNo, partyNamesMatch } from './qualityLorry.js';

/** What the kata cabin records for black seed (tamarind seed). */
const SEED_MATERIAL = /(TAMARIND|SEED|CHINTA|BLACK)/i;
/** Loads that are never a supplier's black seed, even if a word overlaps. */
const NOT_SEED = /(PAPPU|HUSK|SHELL|DUST|WASTE)/i;

export interface TicketFacts {
  status: string;
  loadType: string;
  material: string | null;
  partyName: string | null;
  isStorageTransfer: boolean;
  vehicleNumber: string;
}

/**
 * The material (if any) reads as black seed and not a by-product. No material
 * typed is treated as seed - the PO match is the real gate.
 */
export function isSeedMaterial(material: string | null): boolean {
  const m = (material ?? '').trim();
  if (!m) return true;
  return SEED_MATERIAL.test(m) && !NOT_SEED.test(m);
}

/** A loaded lorry weighed in (first weight, second pending) carrying black seed for a named party. */
export function isSeedArrival(t: TicketFacts): boolean {
  if (t.status !== 'PENDING_SECOND' || t.loadType !== 'LOAD' || t.isStorageTransfer) return false;
  if (!t.partyName || /knm/i.test(t.partyName) || /knm/i.test(t.vehicleNumber)) return false;
  return isSeedMaterial(t.material);
}

export interface PoCandidate {
  id: string;
  partyName: string;
  status: 'PENDING' | 'ARRIVED' | string;
  poDate: Date;
  lorryCount: number | null;
  /** Inspections already opened on this PO (not rejected). */
  inspections: number;
  /** Lorries already stocked in against this PO. */
  stockIns: number;
}

/**
 * The PO this lorry is most likely for: same party (by name, as tickets have
 * no PO link), still expecting lorries. Prefers POs not yet fully arrived,
 * then the OLDEST (lorries usually arrive in order). Null when nothing fits -
 * the owner then opens the inspection by hand.
 *
 * `reserveForEarlier` holds back that many of the still-expecting POs for the
 * party's lorries that have already arrived (completed at the weighbridge) but
 * are not yet inspected or stocked in: a lorry now on the scale then takes the
 * NEXT free PO instead of one an earlier arrival will claim. 0 keeps the plain
 * "oldest expecting PO" behaviour.
 */
export function pickPoForArrival(partyName: string, pos: PoCandidate[], reserveForEarlier = 0): PoCandidate | null {
  const mine = pos.filter((p) => partyNamesMatch(p.partyName, partyName));
  if (mine.length === 0) return null;
  const expecting = (p: PoCandidate) => {
    const lorries = p.lorryCount ?? 1;
    return Math.max(p.inspections, p.stockIns) < lorries;
  };
  const ranked = [...mine].sort((a, b) => {
    const ea = expecting(a) ? 0 : 1;
    const eb = expecting(b) ? 0 : 1;
    if (ea !== eb) return ea - eb;
    const sa = a.status === 'PENDING' ? 0 : 1;
    const sb = b.status === 'PENDING' ? 0 : 1;
    if (sa !== sb) return sa - sb;
    return a.poDate.getTime() - b.poDate.getTime();
  });
  // Expecting POs sit at the front of `ranked`. Step past the reserved ones,
  // but never past the last expecting PO (when arrivals outnumber open POs,
  // take the last open one rather than a full PO).
  const expectingCount = ranked.filter(expecting).length;
  if (expectingCount === 0) return ranked[0];
  const idx = Math.min(Math.max(0, reserveForEarlier), expectingCount - 1);
  return ranked[idx];
}

/** Same lorry already has an open (or just-finished) inspection - do not start another. */
export function alreadyInspecting(lorry: string, recent: Array<{ lorryNumber: string; status: string }>): boolean {
  const key = normaliseLorryNo(lorry);
  return recent.some((r) => r.status !== 'REJECTED' && normaliseLorryNo(r.lorryNumber) === key);
}

/** Re-send an unused link at most this many times (24 h each), then stop. */
export const MAX_LINK_RENEWALS = 3;

export function shouldRenewLink(
  r: { status: string; tokenExpiresAt: Date | null; linkRenewals: number },
  now: Date,
): boolean {
  if (r.status !== 'AWAITING_UPLOAD' && r.status !== 'RESHOOT') return false; // submitted = closed
  if (!r.tokenExpiresAt || r.tokenExpiresAt.getTime() > now.getTime()) return false;
  return r.linkRenewals < MAX_LINK_RENEWALS;
}

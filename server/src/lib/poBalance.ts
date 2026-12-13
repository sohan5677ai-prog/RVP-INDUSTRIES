/**
 * Keeping a multi-lorry purchase order honest about what is still to come.
 *
 * An order for 500 t is raised as one PO per lorry on a guessed 25 t load. The
 * lorries that turn up carry whatever they carry, so the order - not the guess -
 * is what has to be filled: the balance is ordered minus actually arrived, and
 * the POs still waiting are only slots to hang that balance on. After every
 * weighment the waiting slots are resized to the balance, surplus ones are
 * closed, and more are added if the party's lorries ran lighter than guessed.
 *
 * Invariant once an order has been planned: the tonnage of its live POs adds up
 * to the ordered total (or to the arrived total, when the party over-delivered).
 *
 * Pure: no database in here. services/poBalance.service.ts applies the result.
 */

/** Closed by the ERP: the arrived lorries already fill the order. */
export const ORDER_FILLED = 'ORDER_FILLED';
/** Closed by the user with a balance left: nothing more is coming. */
export const ORDER_CLOSED = 'ORDER_CLOSED';

/** A balance this small is weighbridge variance, not a lorry. */
export const FILLED_WITHIN_KG = 1_000;
/** Below this the rest may never come, so the user is asked to close or wait. */
export const ASK_BELOW_KG = 10_000;
const DEFAULT_LORRY_KG = 25_000;
const MIN_LORRY_KG = 10_000;

export interface PoSlot {
  id: string;
  serial: number;
  /** CANCELLED is the only status that takes a slot out of the order. */
  cancelled: boolean;
  closedReason: string | null;
  tonnageKg: number;
  /** Net weight that came on this slot; null while it is still waiting. */
  arrivedKg: number | null;
  /** A transporter has confirmed a lorry for it that is not here yet. */
  booked: boolean;
}

export interface PoPlan {
  orderedKg: number;
  arrivedKg: number;
  balanceKg: number;
  /** Slots whose tonnage changes. */
  resize: { id: string; tonnageKg: number }[];
  /** Waiting slots no longer needed. */
  close: string[];
  /** Slots closed earlier that the balance needs again. */
  reopen: { id: string; tonnageKg: number }[];
  /** Tonnages of brand-new slots to raise. */
  add: number[];
  /** Slots waiting for a lorry once the plan is applied. */
  openSlots: number;
  /** Small balance left with a slot still open: close the order or wait? */
  askClose: boolean;
}

/** The best weight known for an arrival: our net, else the party's own papers. */
export function arrivalKg(si: {
  rvpKataKg: number;
  partyKataKg: number;
  billingWeightKg: number;
  purchase?: { netWeightKg: number } | null;
}): number {
  return si.purchase?.netWeightKg || si.rvpKataKg || si.partyKataKg || si.billingWeightKg || 0;
}

export function orderedTotalKg(slots: PoSlot[], storedTotalKg: number | null): number {
  // Orders raised before the total was stored: the live POs still carry their
  // original guess, so they add up to what was ordered.
  return storedTotalKg ?? slots.filter((s) => !s.cancelled).reduce((sum, s) => sum + s.tonnageKg, 0);
}

/** What this party's lorries really carry, for turning a balance into lorries. */
export function typicalLorryKg(arrivals: number[]): number {
  if (arrivals.length === 0) return DEFAULT_LORRY_KG;
  return Math.max(MIN_LORRY_KG, arrivals.reduce((a, b) => a + b, 0) / arrivals.length);
}

export function estimateLorries(balanceKg: number, arrivals: number[]): number {
  if (balanceKg <= FILLED_WITHIN_KG) return 0;
  return Math.max(1, Math.round(balanceKg / typicalLorryKg(arrivals)));
}

/** Split a balance over n lorries so the parts add up to it exactly. */
function split(balanceKg: number, n: number): number[] {
  const each = Math.floor(balanceKg / n);
  return Array.from({ length: n }, (_, i) => (i === n - 1 ? balanceKg - each * (n - 1) : each));
}

/**
 * `null` when the order has been closed by hand: the user said nothing more is
 * coming, and a later weight correction must not bring lorries back.
 */
export function planOrder(slots: PoSlot[], storedTotalKg: number | null, canAdd: boolean): PoPlan | null {
  if (slots.some((s) => s.closedReason === ORDER_CLOSED)) return null;

  const bySerial = [...slots].sort((a, b) => a.serial - b.serial);
  const arrived = bySerial.filter((s) => !s.cancelled && s.arrivedKg !== null);
  const open = bySerial.filter((s) => !s.cancelled && s.arrivedKg === null);
  const filled = bySerial.filter((s) => s.cancelled && s.closedReason === ORDER_FILLED);

  const arrivals = arrived.map((s) => s.arrivedKg as number);
  const orderedKg = orderedTotalKg(slots, storedTotalKg);
  const arrivedKg = arrivals.reduce((a, b) => a + b, 0);
  const balanceKg = Math.max(0, orderedKg - arrivedKg);

  const plan: PoPlan = {
    orderedKg, arrivedKg, balanceKg, resize: [], close: [], reopen: [], add: [], openSlots: 0, askClose: false,
  };

  // A landed slot now stands for what it brought, not for the guess.
  for (const s of arrived) {
    if (s.arrivedKg && s.tonnageKg !== s.arrivedKg) plan.resize.push({ id: s.id, tonnageKg: s.arrivedKg });
  }

  const available = open.length + filled.length;
  let want: number;
  if (balanceKg <= FILLED_WITHIN_KG) want = 0;
  else if (arrivals.length === 0) want = available;
  // Too little for a lorry of its own: hold one slot if there is one, so the
  // user can decide, but never raise a new PO for the crumbs.
  else if (balanceKg < ASK_BELOW_KG) want = Math.min(1, available);
  else want = Math.min(estimateLorries(balanceKg, arrivals), available);

  // A lorry already on the road keeps its slot even when the order looks full -
  // closing it would drop that lorry off the arrivals list.
  const booked = open.filter((s) => s.booked);
  const keepCount = Math.max(want, booked.length);
  const free = open.filter((s) => !s.booked);
  const keep = [...booked, ...free.slice(0, Math.max(0, keepCount - booked.length))].sort((a, b) => a.serial - b.serial);
  const kept = new Set(keep.map((s) => s.id));
  plan.close = open.filter((s) => !kept.has(s.id)).map((s) => s.id);

  const back = filled.slice(0, Math.max(0, keepCount - keep.length));

  if (balanceKg > FILLED_WITHIN_KG) {
    const waiting = keep.length + back.length;
    if (waiting > 0) {
      // Leave sizes the user typed alone when they already add up.
      const settled =
        plan.close.length === 0 && back.length === 0 && keep.reduce((sum, s) => sum + s.tonnageKg, 0) === balanceKg;
      const parts = split(balanceKg, waiting);
      back.forEach((s, i) => plan.reopen.push({ id: s.id, tonnageKg: parts[keep.length + i] }));
      if (!settled) {
        keep.forEach((s, i) => {
          if (s.tonnageKg !== parts[i]) plan.resize.push({ id: s.id, tonnageKg: parts[i] });
        });
      }
    } else if (canAdd && balanceKg >= ASK_BELOW_KG) {
      plan.add = split(balanceKg, estimateLorries(balanceKg, arrivals));
    }
  }

  plan.openSlots = keep.length + back.length + plan.add.length;
  plan.askClose =
    arrivals.length > 0 && plan.openSlots > 0 && balanceKg > FILLED_WITHIN_KG && balanceKg < ASK_BELOW_KG;
  return plan;
}

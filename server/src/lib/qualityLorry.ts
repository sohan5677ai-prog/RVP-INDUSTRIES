/**
 * Which lorry a new quality inspection is probably for, given its PO. Pure,
 * unit-tested; the controller feeds it the PO's records.
 *
 * Order of preference:
 *  1. ON_SCALE  - a loaded lorry weighed in (first weight, waiting for its
 *                 second) for this PO's party in the last 3 days: that lorry
 *                 is being unloaded right now. Matched by party name, since
 *                 weighbridge tickets carry no PO link.
 *  2. BOOKED    - the lorry on the PO's transport booking (WhatsApp transport
 *                 message), not yet arrived.
 *  3. STOCKED_IN - a lorry already stocked in against the PO.
 * Lorries that already have an inspection on this PO are left out, so the
 * suggestion moves on to the next lorry of a multi-lorry PO.
 */

export type LorrySource = 'ON_SCALE' | 'BOOKED' | 'STOCKED_IN';

export interface LorryCandidate {
  lorryNumber: string;
  source: LorrySource;
  at: string | null;
}

export function normaliseLorryNo(v: string | null | undefined): string {
  return (v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** "Sri Lakshmi Traders " ~ "SRI LAKSHMI TRADERS" ~ "Sri Lakshmi". */
export function partyNamesMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const n = (s: string | null | undefined) => (s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const x = n(a);
  const y = n(b);
  if (x.length < 4 || y.length < 4) return false;
  return x === y || x.includes(y) || y.includes(x);
}

export function lorryCandidates(input: {
  partyName: string;
  pendingTickets: Array<{ vehicleNumber: string; partyName: string | null; createdAt: Date }>;
  bookings: Array<{ lorryNumber: string | null; status: string; createdAt: Date }>;
  stockIns: Array<{ lorryNumber: string; arrivalDate: Date }>;
  inspected: string[];
}): LorryCandidate[] {
  const done = new Set(input.inspected.map(normaliseLorryNo));
  const seen = new Set<string>();
  const out: LorryCandidate[] = [];
  const push = (raw: string | null, source: LorrySource, at: Date | null) => {
    const key = normaliseLorryNo(raw);
    if (key.length < 4 || done.has(key) || seen.has(key)) return;
    seen.add(key);
    out.push({ lorryNumber: (raw ?? '').trim().toUpperCase(), source, at: at ? at.toISOString() : null });
  };

  const newestFirst = <T extends { createdAt: Date }>(xs: T[]) => [...xs].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  for (const t of newestFirst(input.pendingTickets)) {
    if (partyNamesMatch(t.partyName, input.partyName)) push(t.vehicleNumber, 'ON_SCALE', t.createdAt);
  }
  for (const b of newestFirst(input.bookings)) {
    if (b.status !== 'DISMISSED') push(b.lorryNumber, 'BOOKED', b.createdAt);
  }
  for (const s of [...input.stockIns].sort((a, b) => b.arrivalDate.getTime() - a.arrivalDate.getTime())) {
    push(s.lorryNumber, 'STOCKED_IN', s.arrivalDate);
  }
  return out;
}

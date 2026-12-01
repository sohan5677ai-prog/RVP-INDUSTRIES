import { prisma } from '../lib/prisma.js';
import { gradeFor } from '../lib/qualityRules.js';

/**
 * Supplier quality history (phase 3): each party's track record from their
 * inspected lorries, for the Quality page's Suppliers view and the one-line
 * hint on the PO form. Rejected inspections (wrong lorry, bad data) are left
 * out; unscored ones (not yet submitted) are too.
 */

export interface InspectionPoint {
  score: number;
  createdAt: Date;
  totalBags: number | null;
  damagedBags: number | null;
  wetBags: number | null;
  deductionKg: number | null;
  deductionAmount: number | null;
}

export interface SupplierSummary {
  lorries: number;
  avgScore: number;
  grade: string;
  /** Damaged / wet bags as a % of counted bags (only lorries with a bag count). */
  damagedPct: number | null;
  wetPct: number | null;
  deductionKg: number;
  deductionAmount: number;
  /** Newest first, up to 5. */
  recentGrades: string[];
  /** Mean of the last 3 minus the mean of the 3 before; null with < 6 lorries. */
  trend: number | null;
  lastAt: string;
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** Pure, unit-tested. `points` in any order; returns null when there are none. */
export function summariseSupplier(points: InspectionPoint[]): SupplierSummary | null {
  if (points.length === 0) return null;
  const sorted = [...points].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const avg = Math.round(mean(sorted.map((p) => p.score)));
  const counted = sorted.filter((p) => p.totalBags && p.totalBags > 0);
  const bags = counted.reduce((a, p) => a + (p.totalBags ?? 0), 0);
  const pct = (key: 'damagedBags' | 'wetBags') =>
    bags > 0 ? Math.round((counted.reduce((a, p) => a + (p[key] ?? 0), 0) / bags) * 1000) / 10 : null;
  const trend = sorted.length >= 6
    ? Math.round(mean(sorted.slice(0, 3).map((p) => p.score)) - mean(sorted.slice(3, 6).map((p) => p.score)))
    : null;
  return {
    lorries: sorted.length,
    avgScore: avg,
    grade: gradeFor(avg) ?? '-',
    damagedPct: pct('damagedBags'),
    wetPct: pct('wetBags'),
    deductionKg: sorted.reduce((a, p) => a + (p.deductionKg ?? 0), 0),
    deductionAmount: Math.round(sorted.reduce((a, p) => a + (p.deductionAmount ?? 0), 0)),
    recentGrades: sorted.slice(0, 5).map((p) => gradeFor(p.score) ?? '-'),
    trend,
    lastAt: sorted[0].createdAt.toISOString(),
  };
}

async function points(where: { partyId?: string }) {
  const rows = await prisma.qualityInspection.findMany({
    where: { ...where, score: { not: null }, status: { not: 'REJECTED' } },
    select: {
      partyId: true, score: true, createdAt: true, totalBags: true, damagedBags: true, wetBags: true,
      deductionKg: true, deductionAmount: true, party: { select: { name: true } },
    },
    orderBy: { createdAt: 'desc' },
    take: 5000,
  });
  return rows.map((r) => ({
    partyId: r.partyId,
    partyName: r.party.name,
    point: {
      score: r.score as number,
      createdAt: r.createdAt,
      totalBags: r.totalBags,
      damagedBags: r.damagedBags,
      wetBags: r.wetBags,
      deductionKg: r.deductionKg,
      deductionAmount: r.deductionAmount === null ? null : Number(r.deductionAmount),
    } satisfies InspectionPoint,
  }));
}

/** Every supplier with at least one scored lorry, worst average first. */
export async function supplierTable() {
  const byParty = new Map<string, { name: string; pts: InspectionPoint[] }>();
  for (const r of await points({})) {
    const e = byParty.get(r.partyId) ?? { name: r.partyName, pts: [] };
    e.pts.push(r.point);
    byParty.set(r.partyId, e);
  }
  return [...byParty.entries()]
    .map(([partyId, e]) => ({ partyId, partyName: e.name, ...summariseSupplier(e.pts)! }))
    .sort((a, b) => a.avgScore - b.avgScore);
}

export async function supplierSummary(partyId: string) {
  return summariseSupplier((await points({ partyId })).map((r) => r.point));
}

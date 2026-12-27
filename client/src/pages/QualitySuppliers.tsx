import { rupees } from '@/lib/format';
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { api } from '@/lib/api';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Segmented } from '@/components/ui/segmented';
import { PaginationBar } from '@/components/ui/pagination-bar';
import { usePagedRows } from '@/lib/usePagedRows';

/**
 * Supplier quality leaderboard: every supplier ranked by their average quality
 * score across inspected lorries (rejected inspections excluded). Rank #1 is
 * always the best supplier; the Best/Worst toggle only flips the display order.
 * Shown as the "Suppliers" view on Quality Inspections.
 */

export interface SupplierRow {
  partyId: string; partyName: string; lorries: number; avgScore: number; grade: string;
  avgDamagedBags: number | null; deductionKg: number; deductionAmount: number;
  recentGrades: string[]; trend: number | null; lastAt: string;
}

export const GRADE_CLS: Record<string, string> = {
  A: 'bg-emerald-600 text-white', B: 'bg-lime-500 text-white', C: 'bg-amber-600 text-white', D: 'bg-red-600 text-white',
};

const fmtDate = (s: string) => new Date(s).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });

function trendCell(t: number | null) {
  if (t === null) return { text: '-', cls: 'text-muted-foreground' };
  if (t > 0) return { text: `▲ +${t}`, cls: 'text-emerald-600' };
  if (t < 0) return { text: `▼ ${t}`, cls: 'text-red-600' };
  return { text: '0', cls: '' };
}

type RankedRow = SupplierRow & { rank: number };

export default function QualitySuppliers() {
  const q = useQuery({ queryKey: ['quality-suppliers'], queryFn: () => api<SupplierRow[]>('/quality-inspections/suppliers') });
  const [order, setOrder] = useState<'best' | 'worst'>('best');

  // Rank #1 is always the best average; the server sends worst-first, so rank
  // off a best-first copy and only flip the visible order with the toggle.
  const ranked = useMemo<RankedRow[]>(() => {
    const best = [...(q.data ?? [])].sort((a, b) => b.avgScore - a.avgScore || b.lorries - a.lorries);
    const withRank = best.map((r, i) => ({ ...r, rank: i + 1 }));
    return order === 'best' ? withRank : [...withRank].reverse();
  }, [q.data, order]);
  const paged = usePagedRows(ranked, 50);

  return (
    <div className="rounded-xl border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
        <h3 className="text-sm font-semibold">Supplier quality ranking</h3>
        <Segmented
          size="sm"
          options={[{ label: 'Best first', value: 'best' }, { label: 'Worst first', value: 'worst' }]}
          value={order}
          onValueChange={(v) => setOrder(v as 'best' | 'worst')}
        />
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="w-12 text-right">#</TableHead>
            <TableHead>Supplier</TableHead>
            <TableHead className="text-right">Lorries</TableHead>
            <TableHead className="text-right">Avg score</TableHead>
            <TableHead>Last 5 (newest first)</TableHead>
            <TableHead className="text-right" title="Average of the last 3 lorries minus the 3 before">Trend</TableHead>
            <TableHead className="text-right">Damaged bags / lorry</TableHead>
            <TableHead className="text-right">Deductions</TableHead>
            <TableHead>Last lorry</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {q.isLoading && (
            <TableRow><TableCell colSpan={9} className="py-10 text-center text-muted-foreground"><Loader2 className="mx-auto h-5 w-5 animate-spin" /></TableCell></TableRow>
          )}
          {q.data?.length === 0 && (
            <TableRow><TableCell colSpan={9} className="py-10 text-center text-muted-foreground">No scored inspections yet.</TableCell></TableRow>
          )}
          {paged.pageRows.map((r) => {
            const trend = trendCell(r.trend);
            return (
              <TableRow key={r.partyId}>
                <TableCell className="text-right tabular-nums font-semibold text-muted-foreground">{r.rank}</TableCell>
                <TableCell className="font-medium">{r.partyName}</TableCell>
                <TableCell className="text-right tabular-nums">{r.lorries}</TableCell>
                <TableCell className="text-right">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="tabular-nums">{r.avgScore}</span>
                    <span className={`rounded px-1.5 text-xs font-bold ${GRADE_CLS[r.grade] ?? ''}`}>{r.grade}</span>
                  </span>
                </TableCell>
                <TableCell>
                  <span className="flex gap-1">
                    {r.recentGrades.map((g, i) => (
                      <span key={i} className={`flex h-5 w-5 items-center justify-center rounded text-xs font-bold ${GRADE_CLS[g] ?? 'bg-muted'}`}>{g}</span>
                    ))}
                  </span>
                </TableCell>
                <TableCell className={`text-right tabular-nums ${trend.cls}`}>{trend.text}</TableCell>
                <TableCell className="text-right tabular-nums">
                  {r.avgDamagedBags === null ? '-' : r.avgDamagedBags}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {r.deductionKg || r.deductionAmount ? (
                    <>
                      {r.deductionKg ? `${r.deductionKg.toLocaleString('en-IN')} kg` : ''}
                      {r.deductionAmount ? <span className="block text-xs text-muted-foreground">{rupees(r.deductionAmount)}</span> : null}
                    </>
                  ) : '-'}
                </TableCell>
                <TableCell className="text-sm text-muted-foreground">{fmtDate(r.lastAt)}</TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      <PaginationBar {...paged} />
    </div>
  );
}

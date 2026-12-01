import { useQuery } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { api } from '@/lib/api';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { PaginationBar } from '@/components/ui/pagination-bar';
import { usePagedRows } from '@/lib/usePagedRows';

/**
 * Supplier quality history: every supplier's track record from their
 * inspected lorries (rejected inspections excluded), worst average first.
 * Shown as the "Suppliers" view on Quality Inspections.
 */

export interface SupplierRow {
  partyId: string; partyName: string; lorries: number; avgScore: number; grade: string;
  damagedPct: number | null; wetPct: number | null; deductionKg: number; deductionAmount: number;
  recentGrades: string[]; trend: number | null; lastAt: string;
}

export const GRADE_CLS: Record<string, string> = {
  A: 'bg-emerald-600 text-white', B: 'bg-lime-500 text-white', C: 'bg-amber-500 text-white', D: 'bg-red-600 text-white',
};

const fmtDate = (s: string) => new Date(s).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });

function trendCell(t: number | null) {
  if (t === null) return { text: '-', cls: 'text-muted-foreground' };
  if (t > 0) return { text: `▲ +${t}`, cls: 'text-emerald-600' };
  if (t < 0) return { text: `▼ ${t}`, cls: 'text-red-600' };
  return { text: '0', cls: '' };
}

export default function QualitySuppliers() {
  const q = useQuery({ queryKey: ['quality-suppliers'], queryFn: () => api<SupplierRow[]>('/quality-inspections/suppliers') });
  const paged = usePagedRows(q.data, 50);

  return (
    <div className="rounded-xl border bg-card">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Supplier</TableHead>
            <TableHead className="text-right">Lorries</TableHead>
            <TableHead className="text-right">Avg score</TableHead>
            <TableHead>Last 5 (newest first)</TableHead>
            <TableHead className="text-right" title="Average of the last 3 lorries minus the 3 before">Trend</TableHead>
            <TableHead className="text-right">Damaged / wet bags</TableHead>
            <TableHead className="text-right">Deductions</TableHead>
            <TableHead>Last lorry</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {q.isLoading && (
            <TableRow><TableCell colSpan={8} className="py-10 text-center text-muted-foreground"><Loader2 className="mx-auto h-5 w-5 animate-spin" /></TableCell></TableRow>
          )}
          {q.data?.length === 0 && (
            <TableRow><TableCell colSpan={8} className="py-10 text-center text-muted-foreground">No scored inspections yet.</TableCell></TableRow>
          )}
          {paged.pageRows.map((r) => {
            const trend = trendCell(r.trend);
            return (
              <TableRow key={r.partyId}>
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
                      <span key={i} className={`flex h-5 w-5 items-center justify-center rounded text-[11px] font-bold ${GRADE_CLS[g] ?? 'bg-muted'}`}>{g}</span>
                    ))}
                  </span>
                </TableCell>
                <TableCell className={`text-right tabular-nums ${trend.cls}`}>{trend.text}</TableCell>
                <TableCell className="text-right tabular-nums">
                  {r.damagedPct === null ? '-' : `${r.damagedPct}% / ${r.wetPct ?? 0}%`}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {r.deductionKg || r.deductionAmount ? (
                    <>
                      {r.deductionKg ? `${r.deductionKg.toLocaleString('en-IN')} kg` : ''}
                      {r.deductionAmount ? <span className="block text-xs text-muted-foreground">₹{r.deductionAmount.toLocaleString('en-IN')}</span> : null}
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

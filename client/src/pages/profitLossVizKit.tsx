/**
 * Shared P&L chart kit: validated palette tokens (light + stepped dark),
 * tooltip, legend, chart/table toggle. Used by ProfitLossCharts and
 * ProfitLossInsights (both lazy chunks).
 */
import { useState } from 'react';
import { BarChart3, Table2 } from 'lucide-react';
import { ChartCard } from '@/components/ChartCard';
import { rupees, rupeesShort } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Table, TableHeader, TableRow, TableHead, TableBody, TableCell } from '@/components/ui/table';

// ── Tokens ──────────────────────────────────────────────────────────────────

export const VIZ_CSS = `
.pl-viz {
  --s1:#2a78d6; --s2:#eb6834; --s3:#1baf7a; --s4:#eda100; --s5:#e87ba4; --s6:#008300; --s7:#6250d6;
  --pos:#2a78d6; --neg:#e34948; --total:#52514e; --other:#a8a69e;
  --ink-2:#52514e; --muted:#898781; --grid:#e1e0d9; --axis:#c3c2b7; --surface:var(--card);
}
.dark .pl-viz {
  --s1:#3987e5; --s2:#d95926; --s3:#199e70; --s4:#c98500; --s5:#d55181; --s6:#0ca30c; --s7:#9085e9;
  --pos:#3987e5; --neg:#e66767; --total:#c3c2b7; --other:#5f5e58;
  --ink-2:#c3c2b7; --muted:#898781; --grid:#2c2c2a; --axis:#383835;
}`;

export const SLOTS = ['var(--s1)', 'var(--s2)', 'var(--s3)', 'var(--s4)', 'var(--s5)', 'var(--s6)', 'var(--s7)'];

// ── Shared bits ─────────────────────────────────────────────────────────────

/** Compact ₹ for axis ticks: ₹0 / ₹50K / ₹1.2L / ₹3.4Cr, sign kept. */
export function axisRupees(v: number): string {
  const a = Math.abs(v);
  const s = v < 0 ? '-' : '';
  if (a >= 1e7) return `${s}₹${(a / 1e7).toFixed(a >= 1e8 ? 0 : 1)}Cr`;
  if (a >= 1e5) return `${s}₹${(a / 1e5).toFixed(a >= 1e6 ? 0 : 1)}L`;
  if (a >= 1e3) return `${s}₹${Math.round(a / 1e3)}K`;
  return `${s}₹${Math.round(a)}`;
}
export const signedRupees = (v: number) => (v < 0 ? `(${rupeesShort(Math.abs(v))})` : rupeesShort(v));
export const pct = (v: number | null | undefined) => (v == null ? '-' : `${v.toFixed(1)}%`);

export const axisProps = {
  tick: { fill: 'var(--muted)', fontSize: 12 },
  axisLine: { stroke: 'var(--axis)' },
  tickLine: false,
} as const;

export type TipRow = { name: string; value: number | null | undefined; color: string; fmt?: (v: number) => string };

export function TipBox({ title, rows }: { title: React.ReactNode; rows: TipRow[] }) {
  return (
    <div className="rounded-lg border bg-popover px-3 py-2 text-xs shadow-md">
      <div className="mb-1 font-semibold text-foreground">{title}</div>
      {rows.map((r) => (
        <div key={r.name} className="flex items-center justify-between gap-4">
          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
            <span className="h-2 w-2 rounded-full" style={{ background: r.color }} />
            {r.name}
          </span>
          <span className="font-mono tabular-nums text-foreground">
            {r.value == null ? '-' : (r.fmt ?? signedRupees)(r.value)}
          </span>
        </div>
      ))}
    </div>
  );
}

/** Legend row: swatch (line key or dot) + text in ink, never series colour. */
export function Legend({ items }: { items: { label: string; color: string; kind?: 'line' | 'dot' | 'bar'; dashed?: boolean }[] }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 pt-1 text-xs text-muted-foreground">
      {items.map((i) => (
        <span key={i.label} className="inline-flex items-center gap-1.5">
          {i.kind === 'line' ? (
            <span className="h-0.5 w-4 rounded" style={{ background: i.color, opacity: i.dashed ? 0.6 : 1 }} />
          ) : (
            <span className={cn('h-2.5 w-2.5', i.kind === 'bar' ? 'rounded-sm' : 'rounded-full')} style={{ background: i.color }} />
          )}
          {i.label}
        </span>
      ))}
    </div>
  );
}

export function ViewToggle({ table, onChange }: { table: boolean; onChange: (t: boolean) => void }) {
  return (
    <button
      type="button"
      onClick={() => onChange(!table)}
      className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium text-muted-foreground hover:text-foreground"
      aria-pressed={table}
    >
      {table ? <BarChart3 className="h-3 w-3" /> : <Table2 className="h-3 w-3" />}
      {table ? 'Chart' : 'Table'}
    </button>
  );
}

export function DataTable({ head, rows }: { head: string[]; rows: (string | number)[][] }) {
  return (
    <div className="max-h-[300px] overflow-auto px-3">
      <Table className="w-full text-xs">
        <TableHeader className="sticky top-0 bg-card">
          <TableRow>{head.map((h, i) => <TableHead key={h} className={cn('py-1.5 font-semibold text-muted-foreground', i ? 'text-right' : 'text-left')}>{h}</TableHead>)}</TableRow>
        </TableHeader>
        <TableBody className="divide-y divide-border/60">
          {rows.map((r, ri) => (
            <TableRow key={ri}>{r.map((c, ci) => <TableCell key={ci} className={cn('py-1.5', ci ? 'text-right font-mono tabular-nums' : 'text-foreground')}>{c}</TableCell>)}</TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

export function Card({ title, subtitle, icon, table, children, tableView }: {
  title: string; subtitle?: string; icon: React.ComponentType<{ className?: string }>;
  table: { head: string[]; rows: (string | number)[][] };
  children: React.ReactNode; tableView?: boolean;
}) {
  const [showTable, setShowTable] = useState(!!tableView);
  return (
    <ChartCard title={title} subtitle={subtitle} icon={icon} right={<ViewToggle table={showTable} onChange={setShowTable} />}>
      {showTable ? <DataTable head={table.head} rows={table.rows} /> : children}
    </ChartCard>
  );
}

export const fmtTable = (v: number | null | undefined) => (v == null ? '-' : v < 0 ? `(${rupees(Math.abs(v))})` : rupees(v));


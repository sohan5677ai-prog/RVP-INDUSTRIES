/**
 * P&L charts (Tier 2). Lazy-loaded by ProfitLoss.tsx so recharts stays out of
 * the page's first chunk.
 *
 * Colour: the validated dataviz palette (categorical slots in fixed order,
 * blue<->red diverging pair for profit/loss polarity, neutral ink for totals),
 * defined as CSS variables on `.pl-viz` with a separately stepped dark set.
 * Text never wears a series colour. Light slots 3-5 are under 3:1 on the card,
 * so every chart has a table view and the donut legend carries the values.
 */
import { useMemo, useState } from 'react';
import {
  ResponsiveContainer, ComposedChart, LineChart, BarChart, PieChart, Pie, Cell, Bar, Line, Area,
  XAxis, YAxis, CartesianGrid, Tooltip, ReferenceLine,
} from 'recharts';
import { Activity, BarChart3, LineChart as LineIcon, Percent, PieChart as PieIcon, Layers, Table2, TrendingUp } from 'lucide-react';
import { ChartCard } from '@/components/ChartCard';
import { rupees, rupeesShort } from '@/lib/format';
import { cn } from '@/lib/utils';
import type { ProfitLossReport, ProfitLossSeries, ProfitLossSeriesPoint } from '@/lib/types';

// ── Tokens ──────────────────────────────────────────────────────────────────

const VIZ_CSS = `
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

const SLOTS = ['var(--s1)', 'var(--s2)', 'var(--s3)', 'var(--s4)', 'var(--s5)', 'var(--s6)', 'var(--s7)'];

// ── Shared bits ─────────────────────────────────────────────────────────────

/** Compact ₹ for axis ticks: ₹0 / ₹50K / ₹1.2L / ₹3.4Cr, sign kept. */
function axisRupees(v: number): string {
  const a = Math.abs(v);
  const s = v < 0 ? '-' : '';
  if (a >= 1e7) return `${s}₹${(a / 1e7).toFixed(a >= 1e8 ? 0 : 1)}Cr`;
  if (a >= 1e5) return `${s}₹${(a / 1e5).toFixed(a >= 1e6 ? 0 : 1)}L`;
  if (a >= 1e3) return `${s}₹${Math.round(a / 1e3)}K`;
  return `${s}₹${Math.round(a)}`;
}
const signedRupees = (v: number) => (v < 0 ? `(${rupeesShort(Math.abs(v))})` : rupeesShort(v));
const pct = (v: number | null | undefined) => (v == null ? '-' : `${v.toFixed(1)}%`);

const axisProps = {
  tick: { fill: 'var(--muted)', fontSize: 11 },
  axisLine: { stroke: 'var(--axis)' },
  tickLine: false,
} as const;

type TipRow = { name: string; value: number | null | undefined; color: string; fmt?: (v: number) => string };

function TipBox({ title, rows }: { title: React.ReactNode; rows: TipRow[] }) {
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
function Legend({ items }: { items: { label: string; color: string; kind?: 'line' | 'dot' | 'bar'; dashed?: boolean }[] }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 pt-1 text-[11px] text-muted-foreground">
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

function ViewToggle({ table, onChange }: { table: boolean; onChange: (t: boolean) => void }) {
  return (
    <button
      type="button"
      onClick={() => onChange(!table)}
      className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
      aria-pressed={table}
    >
      {table ? <BarChart3 className="h-3 w-3" /> : <Table2 className="h-3 w-3" />}
      {table ? 'Chart' : 'Table'}
    </button>
  );
}

function DataTable({ head, rows }: { head: string[]; rows: (string | number)[][] }) {
  return (
    <div className="max-h-[300px] overflow-auto px-3">
      <table className="w-full text-xs">
        <thead className="sticky top-0 bg-card">
          <tr>{head.map((h, i) => <th key={h} className={cn('py-1.5 font-semibold text-muted-foreground', i ? 'text-right' : 'text-left')}>{h}</th>)}</tr>
        </thead>
        <tbody className="divide-y divide-border/60">
          {rows.map((r, ri) => (
            <tr key={ri}>{r.map((c, ci) => <td key={ci} className={cn('py-1.5', ci ? 'text-right font-mono tabular-nums' : 'text-foreground')}>{c}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Card({ title, subtitle, icon, table, children, tableView }: {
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

const fmtTable = (v: number | null | undefined) => (v == null ? '-' : v < 0 ? `(${rupees(Math.abs(v))})` : rupees(v));

// ── 1. Net profit trend + moving average ────────────────────────────────────

function NetProfitTrend({ points, granularity }: { points: ProfitLossSeriesPoint[]; granularity: 'week' | 'month' }) {
  const data = useMemo(() => points.map((p, i) => {
    const win = points.slice(Math.max(0, i - 2), i + 1);
    return { label: p.label, net: p.netProfit, avg: win.length === 3 ? win.reduce((s, w) => s + w.netProfit, 0) / 3 : null };
  }), [points]);
  const unit = granularity === 'month' ? 'month' : 'week';
  return (
    <Card
      title="Net profit trend"
      subtitle={`Per ${unit}, with a 3-${unit} moving average`}
      icon={Activity}
      table={{ head: ['Period', 'Net profit', `3-${unit} avg`], rows: data.map((d) => [d.label, fmtTable(d.net), fmtTable(d.avg)]) }}
    >
      <Legend items={[
        { label: 'Profit', color: 'var(--pos)', kind: 'bar' },
        { label: 'Loss', color: 'var(--neg)', kind: 'bar' },
        { label: `3-${unit} average`, color: 'var(--ink-2)', kind: 'line' },
      ]} />
      <div className="h-[260px]">
        <ResponsiveContainer>
          <ComposedChart data={data} margin={{ top: 12, right: 12, left: 4, bottom: 0 }}>
            <CartesianGrid stroke="var(--grid)" vertical={false} />
            <XAxis dataKey="label" {...axisProps} />
            <YAxis tickFormatter={axisRupees} width={60} {...axisProps} axisLine={false} />
            <ReferenceLine y={0} stroke="var(--axis)" />
            <Tooltip
              cursor={{ fill: 'var(--grid)', fillOpacity: 0.5 }}
              content={({ active, payload, label }) => active && payload?.length ? (
                <TipBox title={label} rows={[
                  { name: 'Net profit', value: payload[0].payload.net, color: payload[0].payload.net >= 0 ? 'var(--pos)' : 'var(--neg)' },
                  { name: `3-${unit} avg`, value: payload[0].payload.avg, color: 'var(--ink-2)' },
                ]} />
              ) : null}
            />
            <Bar dataKey="net" maxBarSize={24} radius={[4, 4, 4, 4]}>
              {data.map((d, i) => <Cell key={i} fill={d.net >= 0 ? 'var(--pos)' : 'var(--neg)'} />)}
            </Bar>
            <Line dataKey="avg" stroke="var(--ink-2)" strokeWidth={2} dot={false} connectNulls={false} strokeLinecap="round" />
          </ComposedChart>
        </ResponsiveContainer>
      </div>
    </Card>
  );
}

// ── 2. Revenue vs cost vs profit ────────────────────────────────────────────

function RevenueCostProfit({ points }: { points: ProfitLossSeriesPoint[] }) {
  const data = points.map((p) => ({ label: p.label, revenue: p.revenue, cost: p.revenue - p.netProfit, net: p.netProfit }));
  const series = [
    { key: 'revenue', name: 'Revenue', color: 'var(--s1)' },
    { key: 'cost', name: 'Total cost', color: 'var(--s2)' },
    { key: 'net', name: 'Net profit', color: 'var(--s3)' },
  ] as const;
  return (
    <Card
      title="Revenue, cost & profit"
      subtitle="Cost = everything between revenue and net profit"
      icon={LineIcon}
      table={{ head: ['Period', 'Revenue', 'Total cost', 'Net profit'], rows: data.map((d) => [d.label, fmtTable(d.revenue), fmtTable(d.cost), fmtTable(d.net)]) }}
    >
      <Legend items={series.map((s) => ({ label: s.name, color: s.color, kind: 'line' as const }))} />
      <div className="h-[260px]">
        <ResponsiveContainer>
          <LineChart data={data} margin={{ top: 12, right: 12, left: 4, bottom: 0 }}>
            <CartesianGrid stroke="var(--grid)" vertical={false} />
            <XAxis dataKey="label" {...axisProps} />
            <YAxis tickFormatter={axisRupees} width={60} {...axisProps} axisLine={false} />
            <ReferenceLine y={0} stroke="var(--axis)" />
            <Tooltip
              cursor={{ stroke: 'var(--axis)' }}
              content={({ active, payload, label }) => active && payload?.length ? (
                <TipBox title={label} rows={series.map((s) => ({ name: s.name, value: payload[0].payload[s.key], color: s.color }))} />
              ) : null}
            />
            {series.map((s) => (
              <Line key={s.key} dataKey={s.key} name={s.name} stroke={s.color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"
                dot={false} activeDot={{ r: 4, stroke: 'var(--surface)', strokeWidth: 2 }} />
            ))}
          </LineChart>
        </ResponsiveContainer>
      </div>
    </Card>
  );
}

// ── 3. Cumulative profit vs comparison ──────────────────────────────────────

function CumulativeProfit({ points, previous, prevLabel }: { points: ProfitLossSeriesPoint[]; previous: ProfitLossSeriesPoint[] | null; prevLabel: string }) {
  const data = useMemo(() => {
    let a = 0, b = 0;
    return points.map((p, i) => {
      a += p.netProfit;
      const pp = previous?.[i];
      if (pp) b += pp.netProfit;
      return { label: p.label, cur: a, prev: pp ? b : null, prevLabel: pp?.label };
    });
  }, [points, previous]);
  const last = data[data.length - 1];
  return (
    <Card
      title="Cumulative profit"
      subtitle={previous ? `Running total vs ${prevLabel.toLowerCase()}` : 'Running total across the period'}
      icon={TrendingUp}
      table={{
        head: previous ? ['Period', 'Cumulative', prevLabel] : ['Period', 'Cumulative'],
        rows: data.map((d) => previous ? [d.label, fmtTable(d.cur), fmtTable(d.prev)] : [d.label, fmtTable(d.cur)]),
      }}
    >
      <Legend items={[
        { label: 'This period', color: 'var(--s1)', kind: 'line' },
        ...(previous ? [{ label: prevLabel, color: 'var(--muted)', kind: 'line' as const, dashed: true }] : []),
      ]} />
      <div className="h-[260px]">
        <ResponsiveContainer>
          <ComposedChart data={data} margin={{ top: 12, right: 56, left: 4, bottom: 0 }}>
            <defs>
              <linearGradient id="plCum" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--s1)" stopOpacity={0.12} />
                <stop offset="100%" stopColor="var(--s1)" stopOpacity={0.02} />
              </linearGradient>
            </defs>
            <CartesianGrid stroke="var(--grid)" vertical={false} />
            <XAxis dataKey="label" {...axisProps} />
            <YAxis tickFormatter={axisRupees} width={60} {...axisProps} axisLine={false} />
            <ReferenceLine y={0} stroke="var(--axis)" />
            <Tooltip
              cursor={{ stroke: 'var(--axis)' }}
              content={({ active, payload, label }) => active && payload?.length ? (
                <TipBox title={label} rows={[
                  { name: 'This period', value: payload[0].payload.cur, color: 'var(--s1)' },
                  ...(previous ? [{ name: `${prevLabel}${payload[0].payload.prevLabel ? ` (${payload[0].payload.prevLabel})` : ''}`, value: payload[0].payload.prev, color: 'var(--muted)' }] : []),
                ]} />
              ) : null}
            />
            {previous && <Line dataKey="prev" stroke="var(--muted)" strokeOpacity={0.7} strokeWidth={2} dot={false} connectNulls />}
            <Area dataKey="cur" stroke="var(--s1)" strokeWidth={2} fill="url(#plCum)"
              dot={false} activeDot={{ r: 4, stroke: 'var(--surface)', strokeWidth: 2 }}
              label={({ x, y, index }: { x: number; y: number; index: number }) =>
                index === data.length - 1 && last ? (
                  <text x={x + 6} y={y} dy={4} fontSize={11} fill="currentColor" className="fill-foreground font-medium">{axisRupees(last.cur)}</text>
                ) : <g />}
            />
          </ComposedChart>
        </ResponsiveContainer>
      </div>
    </Card>
  );
}

// ── 4. Waterfall ────────────────────────────────────────────────────────────

type Step = { name: string; delta: number; kind: 'up' | 'down' | 'total' };

function buildSteps(d: ProfitLossReport): Step[] {
  const rev = d.pappu.revenue ?? 0;
  const seed = d.pappu.seedCost ?? 0;
  const freight = d.pappu.freight ?? 0;
  const pappu = d.pappu.profitLoss;
  const steps: Step[] = [
    { name: 'Pappu sales', delta: rev, kind: 'up' },
    { name: 'Seed cost', delta: -seed, kind: 'down' },
    { name: 'Freight', delta: -freight, kind: 'down' },
  ];
  const otherPappu = pappu - (rev - seed - freight);
  if (Math.abs(otherPappu) >= 1) steps.push({ name: 'Other Pappu', delta: otherPappu, kind: otherPappu >= 0 ? 'up' : 'down' });
  steps.push({ name: 'Pappu profit', delta: pappu, kind: 'total' });
  if (d.huskPool.byproductIncome) steps.push({ name: 'Byproducts', delta: d.huskPool.byproductIncome, kind: 'up' });
  if (d.huskPool.otherIncomeTotal) steps.push({ name: 'Other income', delta: d.huskPool.otherIncomeTotal, kind: 'up' });
  const oh = [...d.huskPool.overheadLedgers].sort((a, b) => b.amount - a.amount);
  for (const l of oh.slice(0, 4)) steps.push({ name: l.name, delta: -l.amount, kind: l.amount >= 0 ? 'down' : 'up' });
  const rest = oh.slice(4).reduce((s, l) => s + l.amount, 0);
  if (Math.abs(rest) >= 1) steps.push({ name: `Other overheads (${oh.length - 4})`, delta: -rest, kind: rest >= 0 ? 'down' : 'up' });
  const unfixed = d.unfixedAdjustments?.total ?? 0;
  if (Math.abs(unfixed) >= 1) steps.push({ name: 'Unfixed contracts', delta: -unfixed, kind: unfixed >= 0 ? 'down' : 'up' });
  steps.push({ name: 'Net profit', delta: d.totals.netProfit, kind: 'total' });
  return steps;
}

function Waterfall({ data }: { data: ProfitLossReport }) {
  const rows = useMemo(() => {
    let run = 0;
    return buildSteps(data).map((s) => {
      if (s.kind === 'total') {
        run = s.delta;
        return { ...s, range: [Math.min(0, s.delta), Math.max(0, s.delta)] as [number, number], end: s.delta };
      }
      const start = run;
      run += s.delta;
      return { ...s, range: [Math.min(start, run), Math.max(start, run)] as [number, number], end: run };
    });
  }, [data]);
  const fill = (k: Step['kind']) => (k === 'total' ? 'var(--total)' : k === 'up' ? 'var(--pos)' : 'var(--neg)');
  return (
    <Card
      title="Profit bridge"
      subtitle="From Pappu sales to net profit, step by step"
      icon={BarChart3}
      table={{ head: ['Step', 'Amount', 'Running total'], rows: rows.map((r) => [r.name, fmtTable(r.delta), fmtTable(r.end)]) }}
    >
      <Legend items={[
        { label: 'Adds', color: 'var(--pos)', kind: 'bar' },
        { label: 'Takes away', color: 'var(--neg)', kind: 'bar' },
        { label: 'Subtotal', color: 'var(--total)', kind: 'bar' },
      ]} />
      <div className="h-[320px]">
        <ResponsiveContainer>
          <BarChart data={rows} margin={{ top: 12, right: 12, left: 4, bottom: 0 }}>
            <CartesianGrid stroke="var(--grid)" vertical={false} />
            <XAxis dataKey="name" {...axisProps} interval={0} angle={-30} textAnchor="end" height={78} tick={{ fill: 'var(--muted)', fontSize: 10.5 }} />
            <YAxis tickFormatter={axisRupees} width={60} {...axisProps} axisLine={false} />
            <ReferenceLine y={0} stroke="var(--axis)" />
            <Tooltip
              cursor={{ fill: 'var(--grid)', fillOpacity: 0.5 }}
              content={({ active, payload }) => {
                if (!active || !payload?.length) return null;
                const r = payload[0].payload as (typeof rows)[number];
                return <TipBox title={r.name} rows={[
                  { name: r.kind === 'total' ? 'Subtotal' : 'Amount', value: r.delta, color: fill(r.kind) },
                  ...(r.kind === 'total' ? [] : [{ name: 'Running total', value: r.end, color: 'var(--total)' }]),
                ]} />;
              }}
            />
            <Bar dataKey="range" maxBarSize={24} radius={[4, 4, 4, 4]}>
              {rows.map((r, i) => <Cell key={i} fill={fill(r.kind)} />)}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </div>
    </Card>
  );
}

// ── 5. Margin % trend ───────────────────────────────────────────────────────

function MarginTrend({ points }: { points: ProfitLossSeriesPoint[] }) {
  const series = [
    { key: 'pappuMarginPct', name: 'Pappu margin', color: 'var(--s1)' },
    { key: 'netMarginPct', name: 'Net margin', color: 'var(--s2)' },
  ] as const;
  const data = points.map((p) => ({ label: p.label, pappuMarginPct: p.pappuMarginPct, netMarginPct: p.netMarginPct }));
  return (
    <Card
      title="Margin trend"
      subtitle="Pappu margin = Pappu profit ÷ Pappu sales · Net = net profit ÷ all revenue"
      icon={Percent}
      table={{ head: ['Period', 'Pappu margin', 'Net margin'], rows: data.map((d) => [d.label, pct(d.pappuMarginPct), pct(d.netMarginPct)]) }}
    >
      <Legend items={series.map((s) => ({ label: s.name, color: s.color, kind: 'line' as const }))} />
      <div className="h-[260px]">
        <ResponsiveContainer>
          <LineChart data={data} margin={{ top: 12, right: 12, left: 4, bottom: 0 }}>
            <CartesianGrid stroke="var(--grid)" vertical={false} />
            <XAxis dataKey="label" {...axisProps} />
            <YAxis tickFormatter={(v: number) => `${v}%`} width={44} {...axisProps} axisLine={false} />
            <ReferenceLine y={0} stroke="var(--axis)" />
            <Tooltip
              cursor={{ stroke: 'var(--axis)' }}
              content={({ active, payload, label }) => active && payload?.length ? (
                <TipBox title={label} rows={series.map((s) => ({ name: s.name, value: payload[0].payload[s.key], color: s.color, fmt: (v: number) => `${v.toFixed(1)}%` }))} />
              ) : null}
            />
            {series.map((s) => (
              <Line key={s.key} dataKey={s.key} stroke={s.color} strokeWidth={2} strokeLinecap="round" dot={false}
                connectNulls activeDot={{ r: 4, stroke: 'var(--surface)', strokeWidth: 2 }} />
            ))}
          </LineChart>
        </ResponsiveContainer>
      </div>
    </Card>
  );
}

// ── 6. Income mix donut ─────────────────────────────────────────────────────

function IncomeMix({ data }: { data: ProfitLossReport }) {
  const slices = useMemo(() => {
    const raw = [
      { name: 'Pappu sales', value: data.pappu.revenue ?? 0 },
      { name: 'Byproduct sales', value: data.huskPool.byproductIncome },
      ...data.huskPool.incomeLines.map((l) => ({ name: l.name, value: l.amount })),
    ].filter((s) => s.value > 0).sort((a, b) => b.value - a.value);
    const top = raw.slice(0, 5).map((s, i) => ({ ...s, color: SLOTS[i] }));
    const rest = raw.slice(5).reduce((s, r) => s + r.value, 0);
    if (rest > 0) top.push({ name: 'Other', value: rest, color: 'var(--other)' });
    return top;
  }, [data]);
  const total = slices.reduce((s, x) => s + x.value, 0);
  return (
    <Card
      title="Income mix"
      subtitle="Where this period's revenue came from"
      icon={PieIcon}
      table={{ head: ['Source', 'Amount', 'Share'], rows: slices.map((s) => [s.name, fmtTable(s.value), total ? `${((s.value / total) * 100).toFixed(1)}%` : '-']) }}
    >
      {total <= 0 ? (
        <div className="flex h-[260px] items-center justify-center text-sm text-muted-foreground">No income in this period.</div>
      ) : (
        <div className="flex flex-col items-center gap-3 sm:flex-row sm:items-center">
          <div className="h-[220px] w-full sm:w-1/2">
            <ResponsiveContainer>
              <PieChart>
                <Pie data={slices} dataKey="value" nameKey="name" innerRadius="58%" outerRadius="88%" paddingAngle={1} stroke="var(--surface)" strokeWidth={2} isAnimationActive={false}>
                  {slices.map((s) => <Cell key={s.name} fill={s.color} />)}
                </Pie>
                <Tooltip content={({ active, payload }) => active && payload?.length ? (
                  <TipBox title={payload[0].name} rows={[
                    { name: 'Amount', value: payload[0].value as number, color: (payload[0].payload as { color: string }).color },
                    { name: 'Share', value: ((payload[0].value as number) / total) * 100, color: 'transparent', fmt: (v) => `${v.toFixed(1)}%` },
                  ]} />
                ) : null} />
              </PieChart>
            </ResponsiveContainer>
          </div>
          <ul className="w-full space-y-1.5 px-3 text-xs sm:w-1/2">
            {slices.map((s) => (
              <li key={s.name} className="flex items-center justify-between gap-3">
                <span className="inline-flex min-w-0 items-center gap-2 text-foreground">
                  <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: s.color }} />
                  <span className="truncate">{s.name}</span>
                </span>
                <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
                  {rupeesShort(s.value)} · {((s.value / total) * 100).toFixed(1)}%
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}

// ── 7. Overheads by ledger, stacked per bucket ──────────────────────────────

function OverheadsStacked({ series }: { series: ProfitLossSeries }) {
  const { keys, data } = useMemo(() => {
    const totals: Record<string, number> = {};
    for (const p of series.points) for (const [k, v] of Object.entries(p.overheadsByLedger)) totals[k] = (totals[k] ?? 0) + v;
    const ranked = Object.entries(totals).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).map(([k]) => k);
    const top = ranked.slice(0, 6);
    const hasOther = ranked.length > 6;
    const ks = [...top.map((k, i) => ({ key: k, name: series.ledgerNames[k] ?? k, color: SLOTS[i] })),
      ...(hasOther ? [{ key: '__other', name: `Other (${ranked.length - 6})`, color: 'var(--other)' }] : [])];
    const rows = series.points.map((p) => {
      const row: Record<string, number | string> = { label: p.label };
      let other = 0;
      for (const [k, v] of Object.entries(p.overheadsByLedger)) {
        if (top.includes(k)) row[k] = v; else other += v;
      }
      if (hasOther) row.__other = other;
      return row;
    });
    return { keys: ks, data: rows };
  }, [series]);
  return (
    <Card
      title="Overheads by ledger"
      subtitle="Top 6 operating overheads per period, the rest grouped"
      icon={Layers}
      table={{
        head: ['Period', ...keys.map((k) => k.name)],
        rows: data.map((r) => [String(r.label), ...keys.map((k) => fmtTable(Number(r[k.key] ?? 0)))]),
      }}
    >
      {keys.length === 0 ? (
        <div className="flex h-[260px] items-center justify-center text-sm text-muted-foreground">No overheads in this period.</div>
      ) : (
        <>
          <Legend items={keys.map((k) => ({ label: k.name, color: k.color, kind: 'bar' as const }))} />
          <div className="h-[280px]">
            <ResponsiveContainer>
              <BarChart data={data} margin={{ top: 12, right: 12, left: 4, bottom: 0 }}>
                <CartesianGrid stroke="var(--grid)" vertical={false} />
                <XAxis dataKey="label" {...axisProps} />
                <YAxis tickFormatter={axisRupees} width={60} {...axisProps} axisLine={false} />
                <Tooltip
                  cursor={{ fill: 'var(--grid)', fillOpacity: 0.5 }}
                  content={({ active, payload, label }) => {
                    if (!active || !payload?.length) return null;
                    const row = payload[0].payload as Record<string, number>;
                    const total = keys.reduce((s, k) => s + Number(row[k.key] ?? 0), 0);
                    return <TipBox title={`${label} · ${rupeesShort(total)}`} rows={[...keys].reverse().map((k) => ({ name: k.name, value: Number(row[k.key] ?? 0), color: k.color }))} />;
                  }}
                />
                {keys.map((k, i) => (
                  <Bar key={k.key} dataKey={k.key} stackId="oh" fill={k.color} maxBarSize={24}
                    stroke="var(--surface)" strokeWidth={2}
                    radius={i === keys.length - 1 ? [4, 4, 0, 0] : [0, 0, 0, 0]} />
                ))}
              </BarChart>
            </ResponsiveContainer>
          </div>
        </>
      )}
    </Card>
  );
}

// ── Layout ──────────────────────────────────────────────────────────────────

export default function ProfitLossCharts({ data, series, prevLabel }: {
  data: ProfitLossReport; series: ProfitLossSeries | undefined; prevLabel: string;
}) {
  const points = series?.points ?? [];
  const enough = points.length >= 2;
  return (
    <div className="pl-viz space-y-6">
      <style>{VIZ_CSS}</style>
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
        <Waterfall data={data} />
        <IncomeMix data={data} />
      </div>
      {!series ? (
        <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
          {[0, 1].map((i) => <div key={i} className="h-[320px] animate-pulse rounded-2xl bg-muted/50" />)}
        </div>
      ) : !enough ? (
        <p className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">
          Trend charts need at least two {series.granularity === 'month' ? 'months' : 'weeks'} - pick a longer period.
        </p>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
            <NetProfitTrend points={points} granularity={series.granularity} />
            <CumulativeProfit points={points} previous={series.previous} prevLabel={prevLabel} />
          </div>
          <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
            <RevenueCostProfit points={points} />
            <MarginTrend points={points} />
          </div>
          <OverheadsStacked series={series} />
        </>
      )}
    </div>
  );
}

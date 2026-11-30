import { lazy, Suspense, useMemo, useState } from 'react';
import { useQuery, keepPreviousData } from '@tanstack/react-query';
import { format, startOfMonth, endOfMonth, subMonths, startOfQuarter } from 'date-fns';
import { api } from '@/lib/api';
import type { ProfitLoss as ProfitLossData, ProfitLossKpis, ProfitLossOrder, ProfitLossReport, ProfitLossSeries } from '@/lib/types';
import { rupees, rupeesShort, shortDate } from '@/lib/format';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Segmented } from '@/components/ui/segmented';
import { DatePicker } from '@/components/ui/date-picker';
import {
  TrendingUp, TrendingDown, Loader2, Leaf, Wheat, Scale, Lock, ArrowUpRight, ArrowDownRight, Minus,
  IndianRupee, Percent, Truck, Receipt,
} from 'lucide-react';
import { PageHeader } from '@/components/PageHeader';
import { cn } from '@/lib/utils';

// recharts lives in its own lazy chunk (see perf notes on the Dashboard split).
const ProfitLossCharts = lazy(() => import('./ProfitLossCharts'));
const ProfitLossInsights = lazy(() => import('./ProfitLossInsights'));

// ── Period model ────────────────────────────────────────────────────────────

type Preset = 'month' | 'lastMonth' | 'quarter' | 'fy' | 'lastFy' | 'all' | 'custom';
type CompareMode = 'prev' | 'yoy' | 'none';

const PRESETS: { label: string; value: Preset }[] = [
  { label: 'This Month', value: 'month' },
  { label: 'Last Month', value: 'lastMonth' },
  { label: 'Quarter', value: 'quarter' },
  { label: 'This FY', value: 'fy' },
  { label: 'Last FY', value: 'lastFy' },
  { label: 'All Time', value: 'all' },
  { label: 'Custom', value: 'custom' },
];

const COMPARES: { label: string; value: CompareMode }[] = [
  { label: 'vs Previous period', value: 'prev' },
  { label: 'vs Last year', value: 'yoy' },
  { label: 'No compare', value: 'none' },
];

const ymd = (d: Date) => format(d, 'yyyy-MM-dd');

function fyStartYear(d: Date) {
  return d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1;
}

/** Inclusive [from, to] calendar days for a preset; undefined = all time. */
function presetRange(p: Preset, custom: { from?: Date; to?: Date }): { from?: Date; to?: Date } {
  const now = new Date();
  switch (p) {
    case 'month': return { from: startOfMonth(now), to: now };
    case 'lastMonth': { const m = subMonths(now, 1); return { from: startOfMonth(m), to: endOfMonth(m) }; }
    case 'quarter': return { from: startOfQuarter(now), to: now };
    case 'fy': return { from: new Date(fyStartYear(now), 3, 1), to: now };
    case 'lastFy': { const y = fyStartYear(now) - 1; return { from: new Date(y, 3, 1), to: new Date(y + 1, 2, 31) }; }
    case 'all': return {};
    case 'custom': return custom;
  }
}

function readPref<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
  } catch { return fallback; }
}
function writePref(key: string, v: string) {
  try { localStorage.setItem(key, v); } catch { /* private mode */ }
}

// ── Small building blocks ───────────────────────────────────────────────────

function Money({ amount, className }: { amount: number; className?: string }) {
  if (Math.abs(amount) < 0.005) return <span className={cn('text-muted-foreground', className)}>-</span>;
  const neg = amount < 0;
  return (
    <span className={cn('font-mono tabular-nums', neg && 'text-rose-600 dark:text-rose-400', className)}>
      {neg ? `(${rupees(Math.abs(amount))})` : rupees(amount)}
    </span>
  );
}

function prettyProduct(p: string): string {
  return p
    .toLowerCase()
    .split('_')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/** % change, null when the base is ~0 (a % off zero is meaningless). */
function pctChange(cur: number, prev: number): number | null {
  if (Math.abs(prev) < 1) return null;
  return ((cur - prev) / Math.abs(prev)) * 100;
}

/**
 * Change chip: arrow icon + text so the direction never relies on colour alone.
 * `goodWhenUp=false` flips the colouring for cost lines.
 */
function Delta({ cur, prev, goodWhenUp = true, unit = 'pct', className }: {
  cur: number | null; prev: number | null | undefined; goodWhenUp?: boolean; unit?: 'pct' | 'pp'; className?: string;
}) {
  if (cur == null || prev == null) return null;
  const v = unit === 'pp' ? cur - prev : pctChange(cur, prev);
  if (v == null) return <span className={cn('text-[11px] text-muted-foreground', className)}>new</span>;
  const flat = Math.abs(v) < 0.05;
  const up = v > 0;
  const good = flat ? null : up === goodWhenUp;
  const Icon = flat ? Minus : up ? ArrowUpRight : ArrowDownRight;
  return (
    <span
      className={cn(
        'inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] font-semibold tabular-nums',
        good == null ? 'bg-muted text-muted-foreground'
          : good ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-400'
            : 'bg-rose-500/12 text-rose-700 dark:text-rose-400',
        className,
      )}
    >
      <Icon className="h-3 w-3" />
      {Math.abs(v).toFixed(1)}{unit === 'pp' ? ' pp' : '%'}
    </span>
  );
}

/** Statement row; with `prev` it grows a comparison column and a change chip. */
function Row({ label, amount, prev, showPrev, muted, strong, indent, goodWhenUp = true }: {
  label: React.ReactNode; amount: number; prev?: number; showPrev?: boolean;
  muted?: boolean; strong?: boolean; indent?: boolean; goodWhenUp?: boolean;
}) {
  return (
    <div
      className={cn(
        'grid items-baseline gap-x-3 py-1.5',
        showPrev ? 'grid-cols-[1fr_auto] sm:grid-cols-[1fr_7.5rem_7.5rem_4.5rem]' : 'grid-cols-[1fr_auto]',
        strong ? 'font-semibold text-foreground' : muted ? 'text-[13px] text-muted-foreground' : 'text-sm text-foreground/90'
      )}
      style={indent ? { paddingLeft: 16 } : undefined}
    >
      <span className={cn('min-w-0', muted ? 'italic' : '')}>{label}</span>
      <span className="text-right"><Money amount={amount} className={strong ? 'font-semibold' : muted ? 'text-[13px]' : ''} /></span>
      {showPrev && (
        <>
          <span className="hidden sm:block text-right text-muted-foreground"><Money amount={prev ?? 0} className="text-[12px] text-muted-foreground" /></span>
          <span className="hidden sm:flex justify-end">
            <Delta cur={amount} prev={prev ?? 0} goodWhenUp={goodWhenUp} />
          </span>
        </>
      )}
    </div>
  );
}

function ColumnHeads({ show, curLabel, prevLabel }: { show: boolean; curLabel: string; prevLabel: string }) {
  if (!show) return null;
  return (
    <div className="hidden sm:grid grid-cols-[1fr_7.5rem_7.5rem_4.5rem] gap-x-3 pb-1 text-[10.5px] font-semibold uppercase tracking-wider text-muted-foreground">
      <span />
      <span className="text-right">{curLabel}</span>
      <span className="text-right">{prevLabel}</span>
      <span className="text-right">Change</span>
    </div>
  );
}

/**
 * Inline-SVG sparkline (no chart lib - keeps the page bundle light). Single
 * series, so the card title names it; hover shows the bucket's value.
 */
function Sparkline({ values, labels, fmt }: { values: (number | null)[]; labels: string[]; fmt: (v: number) => string }) {
  const [hover, setHover] = useState<number | null>(null);
  const pts = values.map((v, i) => ({ v, i })).filter((p): p is { v: number; i: number } => p.v != null);
  if (pts.length < 2) return <div className="h-10" />;
  const W = 160, H = 40, PAD = 4;
  const min = Math.min(0, ...pts.map((p) => p.v));
  const max = Math.max(0, ...pts.map((p) => p.v));
  const span = max - min || 1;
  const x = (i: number) => PAD + (i / Math.max(1, values.length - 1)) * (W - PAD * 2);
  const y = (v: number) => PAD + (1 - (v - min) / span) * (H - PAD * 2);
  const d = pts.map((p, k) => `${k ? 'L' : 'M'}${x(p.i).toFixed(1)},${y(p.v).toFixed(1)}`).join(' ');
  const area = `${d} L${x(pts[pts.length - 1].i).toFixed(1)},${y(0).toFixed(1)} L${x(pts[0].i).toFixed(1)},${y(0).toFixed(1)} Z`;
  const last = pts[pts.length - 1];
  const h = hover != null && values[hover] != null ? { i: hover, v: values[hover] as number } : null;
  return (
    <div className="relative">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        className="h-10 w-full overflow-visible text-primary"
        onMouseLeave={() => setHover(null)}
        role="img"
        aria-label={`Trend: ${labels.map((l, i) => `${l} ${values[i] == null ? 'n/a' : fmt(values[i] as number)}`).join(', ')}`}
      >
        {min < 0 && <line x1={PAD} x2={W - PAD} y1={y(0)} y2={y(0)} className="stroke-border" strokeWidth={1} strokeDasharray="2 2" vectorEffect="non-scaling-stroke" />}
        <path d={area} className="fill-primary/10" />
        <path d={d} fill="none" stroke="currentColor" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
        {h ? (
          <>
            <line x1={x(h.i)} x2={x(h.i)} y1={PAD} y2={H - PAD} className="stroke-muted-foreground/50" strokeWidth={1} vectorEffect="non-scaling-stroke" />
            <circle cx={x(h.i)} cy={y(h.v)} r={3} className="fill-primary stroke-card" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
          </>
        ) : (
          <circle cx={x(last.i)} cy={y(last.v)} r={2.5} className="fill-primary" />
        )}
        {/* hit targets wider than the line */}
        {values.map((_, i) => (
          <rect
            key={i}
            x={x(i) - (W / values.length) / 2}
            y={0}
            width={W / values.length}
            height={H}
            fill="transparent"
            onMouseEnter={() => setHover(i)}
          />
        ))}
      </svg>
      {h && (
        <div
          className="pointer-events-none absolute -top-7 z-10 -translate-x-1/2 whitespace-nowrap rounded-md border bg-popover px-2 py-0.5 text-[11px] shadow-sm"
          style={{ left: `${(x(h.i) / W) * 100}%` }}
        >
          <span className="text-muted-foreground">{labels[h.i]}</span>{' '}
          <span className="font-mono font-semibold text-foreground">{fmt(h.v)}</span>
        </div>
      )}
    </div>
  );
}

type KpiDef = {
  key: keyof ProfitLossKpis;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  fmt: (v: number) => string;
  unit: 'pct' | 'pp';
  goodWhenUp: boolean;
  hint?: (k: ProfitLossKpis) => string;
};

const pctFmt = (v: number) => `${v.toFixed(1)}%`;

const KPIS: KpiDef[] = [
  { key: 'revenue', label: 'Revenue', icon: IndianRupee, fmt: rupeesShort, unit: 'pct', goodWhenUp: true,
    hint: (k) => `Pappu ${rupeesShort(k.pappuRevenue)} · Husk & other ${rupeesShort(k.byproductIncome + k.otherIncome)}` },
  { key: 'pappuProfit', label: 'Pappu Profit', icon: Wheat, fmt: rupeesShort, unit: 'pct', goodWhenUp: true,
    hint: (k) => `${k.lockedOrders} locked order${k.lockedOrders === 1 ? '' : 's'}${k.pappuMarginPct != null ? ` · ${k.pappuMarginPct.toFixed(1)}% margin` : ''}` },
  { key: 'netProfit', label: 'Net Profit', icon: Scale, fmt: rupeesShort, unit: 'pct', goodWhenUp: true,
    hint: (k) => `Husk pool ${k.huskPoolNet >= 0 ? 'surplus' : 'deficit'} ${rupeesShort(Math.abs(k.huskPoolNet))}` },
  { key: 'netMarginPct', label: 'Net Margin', icon: Percent, fmt: pctFmt, unit: 'pp', goodWhenUp: true,
    hint: () => 'Net profit ÷ total revenue' },
  { key: 'profitPerTonne', label: 'Profit / Tonne', icon: Truck, fmt: (v) => rupees(Math.round(v)), unit: 'pct', goodWhenUp: true,
    hint: (k) => `${k.pappuTonnes.toLocaleString('en-IN', { maximumFractionDigits: 1 })} t Pappu shipped` },
  { key: 'overheadPct', label: 'Overheads % Rev', icon: Receipt, fmt: pctFmt, unit: 'pp', goodWhenUp: false,
    hint: (k) => `${rupeesShort(k.overheads)} operating overheads` },
];

function KpiCard({ def, kpis, prev, series, seriesLoading }: {
  def: KpiDef; kpis: ProfitLossKpis; prev: ProfitLossKpis | null;
  series: ProfitLossSeries | undefined; seriesLoading: boolean;
}) {
  const cur = kpis[def.key] as number | null;
  const pv = prev ? (prev[def.key] as number | null) : null;
  const Icon = def.icon;
  const negative = cur != null && cur < 0;
  return (
    <div className="glass relative flex min-w-0 flex-col overflow-hidden rounded-2xl p-4 transition-all duration-300 hover:border-primary/40 hover:shadow-md">
      <div className="flex items-start justify-between gap-2">
        <span className="min-w-0 truncate text-[10.5px] font-semibold uppercase tracking-[0.13em] text-muted-foreground">{def.label}</span>
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
          <Icon className="h-4 w-4" />
        </div>
      </div>
      <div className="mt-1.5 flex flex-wrap items-baseline gap-2">
        <span className={cn('font-mono text-xl font-semibold tracking-tight tabular-nums', negative ? 'text-rose-600 dark:text-rose-400' : 'text-foreground')}>
          {cur == null ? '-' : negative ? `(${def.fmt(Math.abs(cur))})` : def.fmt(cur)}
        </span>
        {prev && <Delta cur={cur} prev={pv} unit={def.unit} goodWhenUp={def.goodWhenUp} />}
      </div>
      <p className="mt-1 truncate text-[11px] text-muted-foreground" title={def.hint?.(kpis)}>{def.hint?.(kpis)}</p>
      <div className="mt-2">
        {seriesLoading ? (
          <div className="h-10 animate-pulse rounded-md bg-muted/60" />
        ) : series ? (
          <Sparkline
            values={series.points.map((p) => p[def.key] as number | null)}
            labels={series.points.map((p) => p.label)}
            fmt={def.fmt}
          />
        ) : <div className="h-10" />}
      </div>
    </div>
  );
}

// ── Page ────────────────────────────────────────────────────────────────────

const byKey = <T extends { amount: number }>(rows: T[] | undefined, key: (r: T) => string) =>
  new Map((rows ?? []).map((r) => [key(r), r.amount]));

export default function ProfitLoss() {
  const [preset, setPresetState] = useState<Preset>(() =>
    readPref('pl.preset', PRESETS.map((p) => p.value).filter((v) => v !== 'custom'), 'fy'));
  const [compare, setCompareState] = useState<CompareMode>(() =>
    readPref('pl.compare', ['prev', 'yoy', 'none'] as const, 'prev'));
  const [custom, setCustom] = useState<{ from?: Date; to?: Date }>(() => ({ from: startOfMonth(new Date()), to: new Date() }));

  const setPreset = (p: Preset) => { setPresetState(p); if (p !== 'custom') writePref('pl.preset', p); };
  const setCompare = (c: CompareMode) => { setCompareState(c); writePref('pl.compare', c); };

  const range = presetRange(preset, custom);
  const fromS = range.from ? ymd(range.from) : '';
  const toS = range.to ? ymd(range.to) : '';
  const customInvalid = preset === 'custom' && (!range.from || !range.to || range.from > range.to);
  const effectiveCompare: CompareMode = preset === 'all' ? 'none' : compare;

  const qs = new URLSearchParams();
  if (fromS) qs.set('from', fromS);
  if (toS) qs.set('to', toS);
  if (effectiveCompare !== 'none') qs.set('compare', effectiveCompare);
  const qsSeries = qs.toString();

  const { data, isLoading, isFetching } = useQuery({
    queryKey: ['profit-loss', fromS, toS, effectiveCompare],
    queryFn: () => api<ProfitLossReport>(`/reports/profit-loss?${qs.toString()}`),
    enabled: !customInvalid,
    placeholderData: keepPreviousData,
  });

  // Trend line for the sparklines: a separate, slower call (one ranged P&L per
  // bucket), so the statement never waits on it.
  const { data: series, isLoading: seriesLoading } = useQuery({
    queryKey: ['profit-loss-series', fromS, toS, effectiveCompare],
    queryFn: () => api<ProfitLossSeries>(`/reports/profit-loss/series?${qsSeries}`),
    enabled: !customInvalid,
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });

  // Locked Pappu orders in the window, for the per-order distribution and the
  // top/bottom tables.
  const ordersQs = new URLSearchParams();
  if (fromS) ordersQs.set('from', fromS);
  if (toS) ordersQs.set('to', toS);
  const { data: orders, isLoading: ordersLoading } = useQuery({
    queryKey: ['profit-loss-orders', fromS, toS],
    queryFn: () => api<ProfitLossOrder[]>(`/reports/profit-loss/orders?${ordersQs.toString()}`),
    enabled: !customInvalid,
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });

  const prevSummary: ProfitLossData | null = data?.comparison?.summary ?? null;
  const showPrev = !!prevSummary;
  const prevMaps = useMemo(() => ({
    byproducts: byKey(prevSummary?.huskPool.byproducts, (r) => r.product),
    income: byKey(prevSummary?.huskPool.incomeLines, (r) => r.code),
    overheads: byKey(prevSummary?.huskPool.overheadLedgers, (r) => r.code),
  }), [prevSummary]);

  const isProfit = (data?.totals.netProfit ?? 0) >= 0;

  const periodText = data
    ? data.from
      ? `${shortDate(data.from)} – ${shortDate(data.period)}`
      : `All time, to ${shortDate(data.period)}`
    : '';
  const cmpText = data?.comparison
    ? `${data.comparison.mode === 'yoy' ? 'Same period last year' : 'Previous period'}: ${shortDate(data.comparison.from)} – ${shortDate(new Date(new Date(data.comparison.to).getTime() - 1).toISOString())}`
    : '';
  const curLabel = 'This period';
  const prevLabel = data?.comparison?.mode === 'yoy' ? 'Last year' : 'Previous';

  // Byproduct/income/overhead rows that existed only in the comparison period
  // still need a row (current = 0) so the columns reconcile.
  const unionRows = (cur: { key: string; name: string; amount: number }[], prevMap: Map<string, number>, nameOf: (k: string) => string) => {
    const seen = new Set(cur.map((r) => r.key));
    const extra = [...prevMap.keys()].filter((k) => !seen.has(k)).map((k) => ({ key: k, name: nameOf(k), amount: 0 }));
    return [...cur, ...extra];
  };
  const prevName = (rows: { code: string; name: string }[] | undefined) => (k: string) => rows?.find((r) => r.code === k)?.name ?? k;

  return (
    <div className="space-y-6">
      <PageHeader
        icon={TrendingUp}
        title="Profit & Loss A/c"
        description="Pappu profit/loss with the husk pool absorbing all operating overheads."
      />

      {/* Period controls */}
      <Card className="p-3 sm:p-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="overflow-x-auto -mx-1 px-1">
            <Segmented options={PRESETS} value={preset} onValueChange={setPreset} size="sm" />
          </div>
          <div className="overflow-x-auto -mx-1 px-1">
            <Segmented
              options={COMPARES}
              value={effectiveCompare}
              onValueChange={(c) => preset !== 'all' && setCompare(c)}
              size="sm"
              className={preset === 'all' ? 'opacity-50 pointer-events-none' : ''}
            />
          </div>
        </div>
        {preset === 'custom' && (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <DatePicker value={custom.from} onChange={(d) => setCustom((c) => ({ ...c, from: d }))} placeholder="From" className="w-44" />
            <span className="text-muted-foreground text-sm">to</span>
            <DatePicker value={custom.to} onChange={(d) => setCustom((c) => ({ ...c, to: d }))} placeholder="To" className="w-44" />
            {customInvalid && <span className="text-xs text-rose-600">Pick a valid From and To date.</span>}
          </div>
        )}
      </Card>

      {isLoading ? (
        <div className="flex items-center justify-center h-48">
          <Loader2 className="h-8 w-8 animate-spin text-primary" />
        </div>
      ) : !data ? (
        customInvalid ? null : <Card className="p-8 text-center text-muted-foreground">Unable to load the profit &amp; loss statement.</Card>
      ) : (
        <div className={cn('space-y-6 transition-opacity', isFetching && 'opacity-70')}>
          <div className="flex items-center justify-between flex-wrap gap-3">
            <div>
              <p className="text-sm font-medium text-foreground">{periodText}</p>
              {cmpText && <p className="text-xs text-muted-foreground">{cmpText}</p>}
            </div>
            <span className={cn('inline-flex items-center gap-1.5 text-sm font-bold', isProfit ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400')}>
              {isFetching && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />}
              {isProfit ? 'Net Profit' : 'Net Loss'}: {rupees(Math.abs(data.totals.netProfit))}
            </span>
          </div>

          {/* KPI strip */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-6">
            {KPIS.map((def) => (
              <KpiCard
                key={def.key}
                def={def}
                kpis={data.kpis}
                prev={data.comparison?.kpis ?? null}
                series={series}
                seriesLoading={seriesLoading}
              />
            ))}
          </div>
          {series && (
            <p className="-mt-3 text-[11px] text-muted-foreground">
              Trend lines: {series.granularity === 'month' ? 'monthly' : 'weekly'} buckets
              {preset === 'all' ? ' across this financial year' : ' across the selected period'}. Hover a line for values.
            </p>
          )}

          <Suspense fallback={<div className="h-[320px] animate-pulse rounded-2xl bg-muted/50" />}>
            <ProfitLossCharts data={data} series={series} prevLabel={data.comparison?.mode === 'yoy' ? 'Last year' : 'Previous period'} />
          </Suspense>

          <Suspense fallback={<div className="h-[320px] animate-pulse rounded-2xl bg-muted/50" />}>
            <ProfitLossInsights series={series} orders={orders} ordersLoading={ordersLoading} />
          </Suspense>

          <div className={cn('grid grid-cols-1 gap-6', !showPrev && 'lg:grid-cols-2')}>
            {/* Pappu P/L */}
            <Card className="p-0 overflow-hidden">
              <div className="px-5 py-3 border-b bg-muted/50 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Wheat className="h-4 w-4 text-amber-500" />
                  <h2 className="text-sm font-bold uppercase tracking-wider text-foreground">Pappu Profit &amp; Loss</h2>
                </div>
                {data.pappu.orders != null && (
                  <Badge variant="outline" className="text-[11px] font-mono gap-1 border-indigo-200 text-indigo-700 dark:border-indigo-900 dark:text-indigo-400">
                    <Lock className="h-3 w-3" /> {data.pappu.orders} Locked Orders
                  </Badge>
                )}
              </div>
              <div className="px-5 py-4">
                <p className="text-xs text-muted-foreground mb-3">
                  Core-product result across {data.pappu.orders} order{data.pappu.orders === 1 ? '' : 's'} fully dispatched in this period - revenue net of
                  seed cost, milling &amp; freight. Brokerage is booked separately in the Husk Pool overheads below, once a shipment dispatches.
                </p>
                <ColumnHeads show={showPrev} curLabel={curLabel} prevLabel={prevLabel} />
                <Row label="Sales value" amount={data.pappu.revenue ?? 0} prev={prevSummary?.pappu.revenue} showPrev={showPrev} />
                <Row label="Less: seed cost" amount={-(data.pappu.seedCost ?? 0)} prev={-(prevSummary?.pappu.seedCost ?? 0)} showPrev={showPrev} muted indent />
                <Row label="Less: freight" amount={-(data.pappu.freight ?? 0)} prev={-(prevSummary?.pappu.freight ?? 0)} showPrev={showPrev} muted indent />
                <div className="mt-1 border-t pt-2">
                  <Row
                    label={<span className="inline-flex items-center gap-1.5"><Lock className="h-3.5 w-3.5 text-indigo-500" />Pappu Locked Profit</span>}
                    amount={data.pappu.profitLoss}
                    prev={prevSummary?.pappu.profitLoss}
                    showPrev={showPrev}
                    strong
                  />
                </div>
              </div>
            </Card>

            {/* Husk pool */}
            <Card className="p-0 overflow-hidden">
              <div className="px-5 py-3 border-b bg-muted/50 flex items-center gap-2">
                <Leaf className="h-4 w-4 text-emerald-500" />
                <h2 className="text-sm font-bold uppercase tracking-wider text-foreground">Husk Pool</h2>
              </div>
              <div className="px-5 py-3">
                <ColumnHeads show={showPrev} curLabel={curLabel} prevLabel={prevLabel} />
                <Row label="Byproduct income" amount={data.huskPool.byproductIncome} prev={prevSummary?.huskPool.byproductIncome} showPrev={showPrev} strong />
                {data.huskPool.byproducts.length === 0 && prevMaps.byproducts.size === 0 && (
                  <div className="py-1 pl-4 text-[13px] italic text-muted-foreground">No byproduct sales in this period.</div>
                )}
                {unionRows(
                  data.huskPool.byproducts.map((b) => ({ key: b.product, name: prettyProduct(b.product), amount: b.amount })),
                  prevMaps.byproducts,
                  prettyProduct,
                ).map((b) => (
                  <Row key={b.key} label={b.name} amount={b.amount} prev={prevMaps.byproducts.get(b.key) ?? 0} showPrev={showPrev} muted indent />
                ))}

                <div className="mt-2 border-t pt-2">
                  <Row label="Other income" amount={data.huskPool.otherIncomeTotal} prev={prevSummary?.huskPool.otherIncomeTotal} showPrev={showPrev} strong />
                  {data.huskPool.incomeLines.length === 0 && prevMaps.income.size === 0 && (
                    <div className="py-1 pl-4 text-[13px] italic text-muted-foreground">No other income in this period.</div>
                  )}
                  {unionRows(
                    data.huskPool.incomeLines.map((l) => ({ key: l.code, name: l.name, amount: l.amount })),
                    prevMaps.income,
                    prevName(prevSummary?.huskPool.incomeLines),
                  ).map((l) => (
                    <Row key={l.key} label={l.name} amount={l.amount} prev={prevMaps.income.get(l.key) ?? 0} showPrev={showPrev} muted indent />
                  ))}
                </div>

                <div className="mt-2 border-t pt-2">
                  <Row
                    label="Less: operating overheads"
                    amount={-data.huskPool.overheadExpenses}
                    prev={-(prevSummary?.huskPool.overheadExpenses ?? 0)}
                    showPrev={showPrev}
                    strong
                  />
                  {data.huskPool.overheadLedgers.length === 0 && prevMaps.overheads.size === 0 && (
                    <div className="py-1 pl-4 text-[13px] italic text-muted-foreground">No overheads in this period.</div>
                  )}
                  {unionRows(
                    data.huskPool.overheadLedgers.map((l) => ({ key: l.code, name: l.name, amount: l.amount })),
                    prevMaps.overheads,
                    prevName(prevSummary?.huskPool.overheadLedgers),
                  ).map((l) => (
                    <Row key={l.key} label={l.name} amount={-l.amount} prev={-(prevMaps.overheads.get(l.key) ?? 0)} showPrev={showPrev} muted indent />
                  ))}
                </div>

                <div className="mt-2 border-t-2 border-foreground/20 pt-1">
                  <Row
                    label={`Pool ${data.huskPool.isDeficit ? 'Deficit' : 'Surplus'}`}
                    amount={data.huskPool.net}
                    prev={prevSummary?.huskPool.net}
                    showPrev={showPrev}
                    strong
                  />
                </div>
              </div>
            </Card>
          </div>

          {/* Net reconciliation */}
          <Card className="p-0 overflow-hidden">
            <div className="px-5 py-3 border-b bg-muted/50 flex items-center gap-2">
              <Scale className="h-4 w-4 text-primary" />
              <h2 className="text-sm font-bold uppercase tracking-wider text-foreground">Net Profit &amp; Loss</h2>
            </div>
            <div className="px-5 py-3 divide-y divide-border/60">
              <ColumnHeads show={showPrev} curLabel={curLabel} prevLabel={prevLabel} />
              <Row label="Pappu Locked Profit" amount={data.pappu.profitLoss} prev={prevSummary?.pappu.profitLoss} showPrev={showPrev} strong />
              <Row
                label={data.huskPool.isDeficit ? 'Less: Husk pool deficit' : 'Add: Husk pool surplus'}
                amount={data.huskPool.net}
                prev={prevSummary?.huskPool.net}
                showPrev={showPrev}
              />
              {/* Unfixed-price contracts: the margins above were struck at the base
                  rate, so the price difference booked at fixing comes off here. */}
              {((data.unfixedAdjustments && Math.abs(data.unfixedAdjustments.total) >= 0.005) ||
                (prevSummary?.unfixedAdjustments && Math.abs(prevSummary.unfixedAdjustments.total) >= 0.005)) && (
                <div>
                  <Row
                    label="Less: unfixed contract price differences"
                    amount={-(data.unfixedAdjustments?.total ?? 0)}
                    prev={-(prevSummary?.unfixedAdjustments?.total ?? 0)}
                    showPrev={showPrev}
                  />
                  {data.unfixedAdjustments?.lines.map((l) => (
                    <Row
                      key={l.id}
                      label={`${l.contractNo} · ${l.partyName} @ ₹${l.finalRate}/kg${l.fixDate ? ` (${shortDate(l.fixDate)})` : ''}`}
                      amount={-l.amount}
                      muted
                      indent
                    />
                  ))}
                </div>
              )}
              <div className="pt-2">
                <Row
                  label={
                    <span className="inline-flex items-center gap-1.5 font-bold text-foreground">
                      {isProfit ? <TrendingUp className="h-4 w-4 text-emerald-500" /> : <TrendingDown className="h-4 w-4 text-rose-500" />}
                      Net {isProfit ? 'Profit' : 'Loss'}
                    </span>
                  }
                  amount={data.totals.netProfit}
                  prev={prevSummary?.totals.netProfit}
                  showPrev={showPrev}
                  strong
                />
              </div>
            </div>
          </Card>
        </div>
      )}
    </div>
  );
}

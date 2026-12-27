/**
 * P&L unit economics (Tier 3): per-tonne costs, our prices vs the market,
 * per-order margin distribution, top/bottom buyers/orders/routes, and the
 * financing (interest) picture. Lazy-loaded by ProfitLoss.tsx.
 */
import { useMemo, useState } from 'react';
import {
  ResponsiveContainer, LineChart, BarChart, Bar, Line, Cell,
  XAxis, YAxis, CartesianGrid, Tooltip, ReferenceLine,
} from 'recharts';
import { Banknote, BarChart3, Scale, Trophy, Truck, X } from 'lucide-react';
import { ChartCard } from '@/components/ChartCard';
import { Segmented } from '@/components/ui/segmented';
import { rupees, rupeesShort, shortDate } from '@/lib/format';
import { cn } from '@/lib/utils';
import type { ProfitLossOrder, ProfitLossSeries, ProfitLossSeriesPoint } from '@/lib/types';
import { VIZ_CSS, axisRupees, axisProps, TipBox, Legend, Card, fmtTable, pct } from './profitLossVizKit';
import { Button } from '@/components/ui/button';
import { Table, TableHeader, TableRow, TableHead, TableBody, TableCell } from '@/components/ui/table';

const perKg = (v: number) => `₹${v.toFixed(2)}`;
const perT = (v: number) => (v < 0 ? `(${rupees(Math.round(-v))})` : rupees(Math.round(v)));
const lineProps = {
  strokeWidth: 2, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, dot: false,
  connectNulls: true, activeDot: { r: 4, stroke: 'var(--surface)', strokeWidth: 2 },
};

// ── 10. Cost & profit per tonne ─────────────────────────────────────────────

function PerTonne({ points }: { points: ProfitLossSeriesPoint[] }) {
  const series = [
    { key: 'seed', name: 'Seed cost / t', color: 'var(--s1)' },
    { key: 'freight', name: 'Freight / t', color: 'var(--s2)' },
    { key: 'pappu', name: 'Pappu profit / t', color: 'var(--s3)' },
    { key: 'net', name: 'Net profit / t', color: 'var(--s7)' },
  ] as const;
  const data = points.map((p) => {
    const t = p.pappuTonnes;
    const per = (v: number) => (t > 0 ? v / t : null);
    return {
      label: p.label,
      tonnes: t,
      sales: per(p.pappuRevenue),
      seed: per(p.pappuSeedCost),
      freight: per(p.pappuFreight),
      pappu: per(p.pappuProfit),
      net: per(p.netProfit),
    };
  });
  return (
    <Card
      title="Cost & profit per tonne"
      subtitle="Per tonne of Pappu shipped in each period (sales/t in the tooltip and table)"
      icon={Truck}
      table={{
        head: ['Period', 'Tonnes', 'Sales/t', 'Seed/t', 'Freight/t', 'Pappu profit/t', 'Net profit/t'],
        rows: data.map((d) => [d.label, d.tonnes.toFixed(1), ...[d.sales, d.seed, d.freight, d.pappu, d.net].map((v) => (v == null ? '-' : perT(v)))]),
      }}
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
              content={({ active, payload, label }) => {
                if (!active || !payload?.length) return null;
                const d = payload[0].payload as (typeof data)[number];
                return <TipBox title={`${label} · ${d.tonnes.toFixed(1)} t`} rows={[
                  { name: 'Sales / t', value: d.sales, color: 'transparent', fmt: perT },
                  ...series.map((s) => ({ name: s.name, value: d[s.key], color: s.color, fmt: perT })),
                ]} />;
              }}
            />
            {series.map((s) => <Line key={s.key} dataKey={s.key} stroke={s.color} {...lineProps} />)}
          </LineChart>
        </ResponsiveContainer>
      </div>
    </Card>
  );
}

// ── 11. Our prices vs the market, with margin underneath ────────────────────

function MarketVsOurs({ points }: { points: ProfitLossSeriesPoint[] }) {
  const data = points.map((p) => {
    const kg = p.pappuTonnes * 1000;
    return {
      label: p.label,
      mktSeed: p.marketBlackSeed,
      ourSeed: p.pappuSeedKg > 0 ? p.pappuSeedCost / p.pappuSeedKg : null,
      mktPappu: p.marketWhitePappu,
      // Ex-factory equivalent: what the buyer paid less the freight we carried.
      ourPappu: kg > 0 ? (p.pappuRevenue - p.pappuFreight) / kg : null,
      margin: p.pappuMarginPct,
    };
  });
  const hasMarket = data.some((d) => d.mktSeed != null || d.mktPappu != null);
  const series = [
    { key: 'mktSeed', name: 'Market black seed', color: 'var(--s1)' },
    { key: 'ourSeed', name: 'Our seed cost', color: 'var(--s2)' },
    { key: 'mktPappu', name: 'Market white pappu (ex-factory)', color: 'var(--s3)' },
    { key: 'ourPappu', name: 'Our pappu realisation (ex-factory)', color: 'var(--s7)' },
  ] as const;
  return (
    <Card
      title="Our prices vs the market"
      subtitle="₹/kg per period, with Pappu margin % underneath on the same timeline"
      icon={Scale}
      table={{
        head: ['Period', 'Mkt seed', 'Our seed', 'Mkt pappu', 'Our pappu', 'Pappu margin'],
        rows: data.map((d) => [d.label, ...[d.mktSeed, d.ourSeed, d.mktPappu, d.ourPappu].map((v) => (v == null ? '-' : perKg(v))), pct(d.margin)]),
      }}
    >
      {!hasMarket && (
        <p className="px-3 pb-1 text-xs text-muted-foreground">No market quotes recorded for this period yet - add them on the Market Prices page.</p>
      )}
      <Legend items={series.map((s) => ({ label: s.name, color: s.color, kind: 'line' as const }))} />
      <div className="h-[220px]">
        <ResponsiveContainer>
          <LineChart data={data} syncId="pl-market" margin={{ top: 12, right: 12, left: 4, bottom: 0 }}>
            <CartesianGrid stroke="var(--grid)" vertical={false} />
            <XAxis dataKey="label" {...axisProps} hide />
            <YAxis tickFormatter={(v: number) => `₹${v}`} width={52} {...axisProps} axisLine={false} domain={['auto', 'auto']} />
            <Tooltip
              cursor={{ stroke: 'var(--axis)' }}
              content={({ active, payload, label }) => active && payload?.length ? (
                <TipBox title={label} rows={series.map((s) => ({ name: s.name, value: payload[0].payload[s.key], color: s.color, fmt: perKg }))} />
              ) : null}
            />
            {series.map((s) => <Line key={s.key} dataKey={s.key} stroke={s.color} {...lineProps} />)}
          </LineChart>
        </ResponsiveContainer>
      </div>
      <div className="px-3 pt-1 text-xs font-medium text-muted-foreground">Pappu margin %</div>
      <div className="h-[110px]">
        <ResponsiveContainer>
          <LineChart data={data} syncId="pl-market" margin={{ top: 6, right: 12, left: 4, bottom: 0 }}>
            <CartesianGrid stroke="var(--grid)" vertical={false} />
            <XAxis dataKey="label" {...axisProps} />
            <YAxis tickFormatter={(v: number) => `${v}%`} width={52} {...axisProps} axisLine={false} />
            <ReferenceLine y={0} stroke="var(--axis)" />
            <Tooltip
              cursor={{ stroke: 'var(--axis)' }}
              content={({ active, payload, label }) => active && payload?.length ? (
                <TipBox title={label} rows={[{ name: 'Pappu margin', value: payload[0].payload.margin, color: 'var(--ink-2)', fmt: (v) => `${v.toFixed(1)}%` }]} />
              ) : null}
            />
            <Line dataKey="margin" stroke="var(--ink-2)" {...lineProps} />
          </LineChart>
        </ResponsiveContainer>
      </div>
    </Card>
  );
}

// ── 12. Per-order margin distribution ───────────────────────────────────────

function niceStep(span: number, target: number) {
  const raw = span / target;
  const mag = 10 ** Math.floor(Math.log10(raw || 1));
  const n = raw / mag;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * mag;
}

function OrderDistribution({ orders }: { orders: ProfitLossOrder[] }) {
  const [sel, setSel] = useState<number | null>(null);
  const bins = useMemo(() => {
    if (!orders.length) return [];
    const vals = orders.map((o) => o.marginPerKg);
    const lo = Math.min(...vals), hi = Math.max(...vals);
    const step = niceStep(Math.max(hi - lo, 0.5), 10);
    const start = Math.floor(lo / step) * step;
    const n = Math.max(1, Math.ceil((hi - start) / step + 1e-9));
    const out = Array.from({ length: n }, (_, i) => {
      const a = start + i * step;
      return { i, from: a, to: a + step, label: `₹${a.toFixed(step < 1 ? 1 : 0)}`, orders: [] as ProfitLossOrder[] };
    });
    for (const o of orders) {
      const idx = Math.min(n - 1, Math.floor((o.marginPerKg - start) / step));
      out[idx].orders.push(o);
    }
    return out.map((b) => ({ ...b, count: b.orders.length, mid: (b.from + b.to) / 2 }));
  }, [orders]);
  const losers = orders.filter((o) => o.margin < 0).length;
  const median = useMemo(() => {
    const v = orders.map((o) => o.marginPerKg).sort((a, b) => a - b);
    return v.length ? (v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2) : null;
  }, [orders]);
  const picked = sel != null ? bins[sel] : null;
  return (
    <Card
      title="Profit per order"
      subtitle={`${orders.length} locked orders · ${losers} lost money · median ${median == null ? '-' : perKg(median)}/kg - click a bar to list its orders`}
      icon={BarChart3}
      table={{ head: ['Margin ₹/kg', 'Orders', 'Profit'], rows: bins.map((b) => [`${perKg(b.from)} to ${perKg(b.to)}`, b.count, fmtTable(b.orders.reduce((s, o) => s + o.margin, 0))]) }}
    >
      {!orders.length ? (
        <div className="flex h-[260px] items-center justify-center text-sm text-muted-foreground">No orders locked in this period.</div>
      ) : (
        <>
          <Legend items={[{ label: 'Profitable band', color: 'var(--pos)', kind: 'bar' }, { label: 'Loss-making band', color: 'var(--neg)', kind: 'bar' }]} />
          <div className="h-[240px]">
            <ResponsiveContainer>
              <BarChart data={bins} margin={{ top: 12, right: 12, left: 4, bottom: 0 }} barCategoryGap={2}>
                <CartesianGrid stroke="var(--grid)" vertical={false} />
                <XAxis dataKey="label" {...axisProps} />
                <YAxis allowDecimals={false} width={36} {...axisProps} axisLine={false} />
                <Tooltip
                  cursor={{ fill: 'var(--grid)', fillOpacity: 0.5 }}
                  content={({ active, payload }) => {
                    if (!active || !payload?.length) return null;
                    const b = payload[0].payload as (typeof bins)[number];
                    return <TipBox title={`${perKg(b.from)} to ${perKg(b.to)} per kg`} rows={[
                      { name: 'Orders', value: b.count, color: b.mid >= 0 ? 'var(--pos)' : 'var(--neg)', fmt: (v) => String(v) },
                      { name: 'Profit', value: b.orders.reduce((s, o) => s + o.margin, 0), color: 'transparent' },
                    ]} />;
                  }}
                />
                <ReferenceLine x={bins.find((b) => b.from <= 0 && b.to > 0)?.label} stroke="var(--axis)" />
                <Bar dataKey="count" maxBarSize={24} radius={[4, 4, 0, 0]} className="cursor-pointer"
                  onClick={(_, i) => setSel((cur) => (cur === i ? null : i))}>
                  {bins.map((b) => (
                    <Cell key={b.i} fill={b.mid >= 0 ? 'var(--pos)' : 'var(--neg)'} fillOpacity={sel == null || sel === b.i ? 1 : 0.35} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
          {picked && (
            <div className="mx-3 mt-2 rounded-lg border">
              <div className="flex items-center justify-between border-b px-3 py-1.5 text-xs font-semibold text-foreground">
                {picked.count} order{picked.count === 1 ? '' : 's'} at {perKg(picked.from)} to {perKg(picked.to)}/kg
                <Button type="button" onClick={() => setSel(null)} aria-label="Close" variant="ghost" size="icon-xs" className="text-muted-foreground"><X className="h-3.5 w-3.5" /></Button>
              </div>
              <OrderList orders={[...picked.orders].sort((a, b) => a.marginPerKg - b.marginPerKg)} />
            </div>
          )}
        </>
      )}
    </Card>
  );
}

function OrderList({ orders }: { orders: ProfitLossOrder[] }) {
  return (
    <div className="max-h-[240px] overflow-auto">
      <Table className="w-full text-xs">
        <TableHeader className="sticky top-0 bg-card text-muted-foreground">
          <TableRow>
            <TableHead className="px-3 py-1.5 text-left font-semibold">Order</TableHead>
            <TableHead className="px-2 py-1.5 text-left font-semibold">Buyer</TableHead>
            <TableHead className="hidden px-2 py-1.5 text-left font-semibold sm:table-cell">Route</TableHead>
            <TableHead className="px-2 py-1.5 text-right font-semibold">Tonnes</TableHead>
            <TableHead className="px-2 py-1.5 text-right font-semibold">Profit</TableHead>
            <TableHead className="px-3 py-1.5 text-right font-semibold">₹/kg</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody className="divide-y divide-border/60">
          {orders.map((o) => (
            <TableRow key={o.orderId}>
              <TableCell className="px-3 py-1.5 font-mono">
                {o.orderNumber ?? shortDate(o.saleDate)}
                {o.excessOutKg > 0 && <span className="ml-1 rounded bg-muted px-1 text-xs text-muted-foreground" title="Includes excess-out tonnage with no seed cost">XS</span>}
              </TableCell>
              <TableCell className="max-w-[160px] truncate px-2 py-1.5">{o.buyer}</TableCell>
              <TableCell className="hidden max-w-[140px] truncate px-2 py-1.5 text-muted-foreground sm:table-cell">{o.destination}</TableCell>
              <TableCell className="px-2 py-1.5 text-right font-mono tabular-nums">{(o.kg / 1000).toFixed(1)}</TableCell>
              <TableCell className={cn('px-2 py-1.5 text-right font-mono tabular-nums', o.margin < 0 && 'text-rose-600 dark:text-rose-400')}>{fmtTable(o.margin)}</TableCell>
              <TableCell className="px-3 py-1.5 text-right font-mono tabular-nums">{perKg(o.marginPerKg)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

// ── 13. Top / bottom 10 ─────────────────────────────────────────────────────

type Dim = 'buyer' | 'order' | 'route';
type Rank = 'top' | 'bottom';

function Leaders({ orders }: { orders: ProfitLossOrder[] }) {
  const [dim, setDim] = useState<Dim>('buyer');
  const [rank, setRank] = useState<Rank>('top');
  const rows = useMemo(() => {
    const groups = new Map<string, { name: string; sub?: string; orders: number; kg: number; revenue: number; margin: number }>();
    for (const o of orders) {
      const key = dim === 'buyer' ? o.buyer : dim === 'route' ? (o.destination || '-') : o.orderId;
      const g = groups.get(key) ?? {
        name: dim === 'order' ? (o.orderNumber ?? shortDate(o.saleDate)) : key,
        sub: dim === 'order' ? `${o.buyer} · ${o.destination}` : undefined,
        orders: 0, kg: 0, revenue: 0, margin: 0,
      };
      g.orders += 1; g.kg += o.kg; g.revenue += o.revenue; g.margin += o.margin;
      groups.set(key, g);
    }
    const list = [...groups.values()];
    list.sort((a, b) => (rank === 'top' ? b.margin - a.margin : a.margin - b.margin));
    return list.slice(0, 10);
  }, [orders, dim, rank]);
  const maxAbs = Math.max(1, ...rows.map((r) => Math.abs(r.margin)));
  return (
    <ChartCard
      title={`${rank === 'top' ? 'Most' : 'Least'} profitable ${dim === 'buyer' ? 'buyers' : dim === 'route' ? 'routes' : 'orders'}`}
      subtitle="Ranked by total Pappu profit in the period (locked orders)"
      icon={Trophy}
      right={<Segmented size="sm" value={rank} onValueChange={setRank} options={[{ label: 'Top 10', value: 'top' }, { label: 'Bottom 10', value: 'bottom' }]} />}
    >
      <div className="px-3 pb-2">
        <Segmented size="sm" value={dim} onValueChange={setDim} options={[
          { label: 'Buyers', value: 'buyer' }, { label: 'Orders', value: 'order' }, { label: 'Routes', value: 'route' },
        ]} />
      </div>
      {!rows.length ? (
        <div className="flex h-[200px] items-center justify-center text-sm text-muted-foreground">No orders locked in this period.</div>
      ) : (
        <div className="overflow-x-auto px-3">
          <Table className="w-full text-xs">
            <TableHeader className="text-muted-foreground">
              <TableRow>
                <TableHead className="py-1.5 text-left font-semibold">#</TableHead>
                <TableHead className="py-1.5 text-left font-semibold">{dim === 'buyer' ? 'Buyer' : dim === 'route' ? 'Route' : 'Order'}</TableHead>
                {dim !== 'order' && <TableHead className="py-1.5 text-right font-semibold">Orders</TableHead>}
                <TableHead className="py-1.5 text-right font-semibold">Tonnes</TableHead>
                <TableHead className="hidden py-1.5 text-right font-semibold sm:table-cell">Sales</TableHead>
                <TableHead className="py-1.5 text-right font-semibold">Profit</TableHead>
                <TableHead className="py-1.5 text-right font-semibold">Margin</TableHead>
                <TableHead className="py-1.5 text-right font-semibold">₹/kg</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody className="divide-y divide-border/60">
              {rows.map((r, i) => (
                <TableRow key={`${r.name}-${i}`}>
                  <TableCell className="py-1.5 text-muted-foreground">{i + 1}</TableCell>
                  <TableCell className="max-w-[220px] py-1.5">
                    <div className="truncate text-foreground">{r.name}</div>
                    {r.sub && <div className="truncate text-xs text-muted-foreground">{r.sub}</div>}
                    {/* Thin profit bar: magnitude cue, sign carried by colour AND the bracketed figure. */}
                    <div className="mt-0.5 h-1 w-full max-w-[160px] rounded-full bg-muted">
                      <div className="h-1 rounded-full" style={{ width: `${(Math.abs(r.margin) / maxAbs) * 100}%`, background: r.margin >= 0 ? 'var(--pos)' : 'var(--neg)' }} />
                    </div>
                  </TableCell>
                  {dim !== 'order' && <TableCell className="py-1.5 text-right font-mono tabular-nums">{r.orders}</TableCell>}
                  <TableCell className="py-1.5 text-right font-mono tabular-nums">{(r.kg / 1000).toFixed(1)}</TableCell>
                  <TableCell className="hidden py-1.5 text-right font-mono tabular-nums sm:table-cell">{rupeesShort(r.revenue)}</TableCell>
                  <TableCell className={cn('py-1.5 text-right font-mono tabular-nums', r.margin < 0 && 'text-rose-600 dark:text-rose-400')}>{fmtTable(r.margin)}</TableCell>
                  <TableCell className="py-1.5 text-right font-mono tabular-nums">{r.revenue > 0 ? `${((r.margin / r.revenue) * 100).toFixed(1)}%` : '-'}</TableCell>
                  <TableCell className="py-1.5 text-right font-mono tabular-nums">{r.kg > 0 ? perKg(r.margin / r.kg) : '-'}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </ChartCard>
  );
}

// ── 14. Interest / financing cost ───────────────────────────────────────────

function InterestCost({ points }: { points: ProfitLossSeriesPoint[] }) {
  const series = [
    { key: 'capitalised', name: 'Capitalised into seed', color: 'var(--s1)' },
    { key: 'paidToBank', name: 'Storage loan interest paid', color: 'var(--s2)' },
    { key: 'bank', name: 'CC + term loan interest', color: 'var(--s3)' },
  ] as const;
  const data = points.map((p) => ({
    label: p.label,
    capitalised: p.interest.capitalised,
    paidToBank: p.interest.paidToBank,
    bank: p.interest.cc + p.interest.termLoan,
    unabsorbed: p.interest.unabsorbed,
    pappuProfit: p.pappuProfit,
  }));
  const tot = data.reduce((a, d) => ({
    cap: a.cap + d.capitalised, paid: a.paid + d.paidToBank, bank: a.bank + d.bank, unabs: a.unabs + d.unabsorbed, pappu: a.pappu + d.pappuProfit,
  }), { cap: 0, paid: 0, bank: 0, unabs: 0, pappu: 0 });
  // Interest that actually hit profit in the period: overhead lines + the
  // capitalised slice that rode into seed cost (an approximation of what the
  // period's sold seed carried).
  const burden = tot.cap + tot.bank + tot.unabs;
  return (
    <Card
      title="Financing cost"
      subtitle={tot.pappu > 0
        ? `Interest ≈ ${((burden / tot.pappu) * 100).toFixed(1)}% of Pappu profit in this period (${rupeesShort(burden)})`
        : `Interest in this period: ${rupeesShort(burden)}`}
      icon={Banknote}
      table={{
        head: ['Period', 'Capitalised', 'Storage paid', 'CC + term', 'Unabsorbed'],
        rows: data.map((d) => [d.label, fmtTable(d.capitalised), fmtTable(d.paidToBank), fmtTable(d.bank), fmtTable(d.unabsorbed)]),
      }}
    >
      <Legend items={series.map((s) => ({ label: s.name, color: s.color, kind: 'line' as const }))} />
      <div className="h-[240px]">
        <ResponsiveContainer>
          <LineChart data={data} margin={{ top: 12, right: 12, left: 4, bottom: 0 }}>
            <CartesianGrid stroke="var(--grid)" vertical={false} />
            <XAxis dataKey="label" {...axisProps} />
            <YAxis tickFormatter={axisRupees} width={60} {...axisProps} axisLine={false} />
            <Tooltip
              cursor={{ stroke: 'var(--axis)' }}
              content={({ active, payload, label }) => active && payload?.length ? (
                <TipBox title={label} rows={[
                  ...series.map((s) => ({ name: s.name, value: payload[0].payload[s.key], color: s.color })),
                  { name: 'Unabsorbed (overhead)', value: payload[0].payload.unabsorbed, color: 'transparent' },
                ]} />
              ) : null}
            />
            {series.map((s) => <Line key={s.key} dataKey={s.key} stroke={s.color} {...lineProps} />)}
          </LineChart>
        </ResponsiveContainer>
      </div>
      <div className="grid grid-cols-2 gap-2 px-3 pt-2 text-xs sm:grid-cols-4">
        {[
          ['Capitalised', tot.cap], ['Storage paid', tot.paid], ['CC + term', tot.bank], ['Unabsorbed', tot.unabs],
        ].map(([k, v]) => (
          <div key={k as string} className="rounded-md bg-muted/50 px-2 py-1.5">
            <div className="text-muted-foreground">{k}</div>
            <div className="font-mono font-semibold tabular-nums text-foreground">{rupeesShort(v as number)}</div>
          </div>
        ))}
      </div>
    </Card>
  );
}

// ── Layout ──────────────────────────────────────────────────────────────────

export default function ProfitLossInsights({ series, orders, ordersLoading }: {
  series: ProfitLossSeries | undefined; orders: ProfitLossOrder[] | undefined; ordersLoading: boolean;
}) {
  const points = series?.points ?? [];
  const enough = points.length >= 2;
  const skeleton = <div className="h-[320px] animate-pulse rounded-2xl bg-muted/50" />;
  return (
    <div className="pl-viz space-y-6">
      <style>{VIZ_CSS}</style>
      <div className="flex items-center gap-2 pt-2">
        <h2 className="text-sm font-bold uppercase tracking-wider text-foreground">Unit economics</h2>
        <span className="h-px flex-1 bg-border" />
      </div>
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
        {ordersLoading || !orders ? skeleton : <OrderDistribution orders={orders} />}
        {ordersLoading || !orders ? skeleton : <Leaders orders={orders} />}
      </div>
      {series && enough && (
        <>
          <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
            <PerTonne points={points} />
            <MarketVsOurs points={points} />
          </div>
          <InterestCost points={points} />
        </>
      )}
      {!series && <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">{skeleton}{skeleton}</div>}
    </div>
  );
}

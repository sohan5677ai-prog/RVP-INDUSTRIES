import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Factory, Landmark, Loader2, Scale, Warehouse } from 'lucide-react';
import { api } from '@/lib/api';
import { StatCard } from '@/components/StatCard';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

/**
 * Phase 2 of Market Prices - what today's prices mean for the business:
 * crushing margin (daily, charted), seed on hand at market, hold-or-sell
 * against the bank-loan interest, and unfixed-contract exposure.
 *
 * The cost rule is the Order Planner's: pappu cost/kg = (seed + processing −
 * husk yield × husk price) ÷ out-turn. Processing, husk price and out-turn can
 * be tried out here (kept in this browser only); the server's defaults are the
 * Order Planner's.
 */

interface Insights {
  today: string;
  prices: { blackSeed: { day: string; rate: number } | null; whitePappu: { day: string; rate: number } | null };
  assumptions: { outTurn: number; huskYield: number; processingPerKg: number; huskPrice: number | null; huskOrders: number; loanRatePct: number };
  stock: { seedKg: number; rvpKg: number; storageKg: number; bookValue: number; avgCost: number | null };
  hold: {
    dailyCarryPerKg: number | null;
    horizons: Array<{
      days: number; neededPerKg: number | null; neededPct: number | null; carryOnStock: number | null;
      years: Array<{ year: number; from: number; to: number; pct: number }>; avgPastMovePct: number | null;
    }>;
  };
  contracts: {
    rows: Array<{ contractNo: string; partyName: string; baseRate: number; netKg: number; daysLeft: number; exposure: number | null; perRupee: number | null; headroom: number | null }>;
    totalExposure: number | null;
    perRupee: number | null;
    previous: { day: string; rate: number; totalExposure: number | null } | null;
  };
}

export interface InsightPriceRow { commodity: 'BLACK_SEED' | 'WHITE_PAPPU'; day: string; rate: number; source: string; status: string }

const money = (n: number | null | undefined, dp = 0) =>
  n == null ? '-' : `₹${n.toLocaleString('en-IN', { minimumFractionDigits: dp, maximumFractionDigits: dp })}`;
const perKg = (n: number | null | undefined) => (n == null ? '-' : `₹${n.toFixed(2)}/kg`);
const lakh = (n: number | null | undefined) => {
  if (n == null) return '-';
  const a = Math.abs(n);
  const s = a >= 1e7 ? `₹${(a / 1e7).toFixed(2)} Cr` : a >= 1e5 ? `₹${(a / 1e5).toFixed(2)} L` : money(a);
  return n < 0 ? `−${s}` : s;
};
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayLabel = (d: string) => { const [y, m, dd] = d.split('-').map(Number); return `${dd} ${MONTHS[m - 1]} ${String(y).slice(2)}`; };

const STORE_KEY = 'mp-insight-assumptions';
interface Tweaks { processing: string; husk: string; outTurn: string }
function loadTweaks(): Partial<Tweaks> {
  try { return JSON.parse(localStorage.getItem(STORE_KEY) ?? '{}') as Partial<Tweaks>; } catch { return {}; }
}

export default function MarketInsights({ rows }: { rows: InsightPriceRow[] }) {
  const { data, isLoading } = useQuery({ queryKey: ['market-prices', 'insights'], queryFn: () => api<Insights>('/market-prices/insights') });
  const [tw, setTw] = useState<Tweaks>({ processing: '', husk: '', outTurn: '', ...loadTweaks() });
  useEffect(() => { try { localStorage.setItem(STORE_KEY, JSON.stringify(tw)); } catch { /* private mode */ } }, [tw]);

  const a = useMemo(() => {
    if (!data) return null;
    const num = (v: string, d: number) => (v.trim() !== '' && Number(v) >= 0 ? Number(v) : d);
    return {
      processing: num(tw.processing, data.assumptions.processingPerKg),
      husk: num(tw.husk, data.assumptions.huskPrice ?? 0),
      outTurn: num(tw.outTurn, data.assumptions.outTurn * 100) / 100,
      huskYield: data.assumptions.huskYield,
    };
  }, [data, tw]);

  const cost = (seed: number) => (a ? (seed + a.processing - a.huskYield * a.husk) / a.outTurn : 0);
  const crushValue = (pappu: number) => (a ? a.outTurn * pappu + a.huskYield * a.husk - a.processing : 0);

  // Daily margin wherever both real prices exist on the same day.
  const marginSeries = useMemo(() => {
    if (!a) return [];
    const real = (c: InsightPriceRow['commodity']) =>
      new Map(rows.filter((r) => r.commodity === c && r.status === 'CONFIRMED' && r.source !== 'ESTIMATED').map((r) => [r.day, r.rate]));
    const bs = real('BLACK_SEED');
    const wp = real('WHITE_PAPPU');
    return [...bs.keys()].filter((d) => wp.has(d)).sort().map((d) => {
      const c = (bs.get(d)! + a.processing - a.huskYield * a.husk) / a.outTurn;
      return { day: d, margin: Math.round((wp.get(d)! - c) * 100) / 100, cost: Math.round(c * 100) / 100, pappu: wp.get(d)! };
    });
  }, [rows, a]);

  if (isLoading || !data || !a) {
    return <div className="flex h-40 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>;
  }

  const bs = data.prices.blackSeed;
  const wp = data.prices.whitePappu;
  const margin = bs && wp ? wp.rate - cost(bs.rate) : null;
  const avg30 = marginSeries.length ? marginSeries.slice(-30).reduce((s, m) => s + m.margin, 0) / Math.min(30, marginSeries.length) : null;
  const s = data.stock;
  const asSeed = bs ? s.seedKg * bs.rate : null;
  const asPappu = wp ? s.seedKg * crushValue(wp.rate) : null;
  const month = data.hold.horizons.find((h) => h.days === 30);
  const monthCarry = month?.carryOnStock ?? null;

  return (
    <div className="mp-viz space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">What today’s prices mean</h2>
          <p className="text-xs text-muted-foreground">
            Uses the latest entered prices{bs ? ` (seed ${dayLabel(bs.day)}` : ''}{wp ? `, pappu ${dayLabel(wp.day)})` : bs ? ')' : ''} and the Order Planner’s cost rule.
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-2 text-xs">
          <Tweak id="mi-proc" label="Processing ₹/kg seed" value={tw.processing} placeholder={String(data.assumptions.processingPerKg)} onChange={(v) => setTw({ ...tw, processing: v })} />
          <Tweak id="mi-husk" label="Husk ₹/kg" value={tw.husk} placeholder={data.assumptions.huskPrice != null ? String(data.assumptions.huskPrice) : '0'} onChange={(v) => setTw({ ...tw, husk: v })}
            title={data.assumptions.huskPrice != null ? `Default: last 60 days of husk sales (${data.assumptions.huskOrders} orders)` : 'No recent husk sales - enter a price'} />
          <Tweak id="mi-out" label="Out-turn %" value={tw.outTurn} placeholder={String(data.assumptions.outTurn * 100)} onChange={(v) => setTw({ ...tw, outTurn: v })} />
        </div>
      </div>

      <div className="grid gap-4 md:grid-cols-2 2xl:grid-cols-4">
        <StatCard
          label="Crushing margin today"
          icon={Factory}
          tone={margin != null && margin < 0 ? 'rose' : 'forest'}
          value={margin != null ? `${margin >= 0 ? '' : '−'}₹${Math.abs(margin).toFixed(2)}/kg` : 'Need both prices'}
          hint={bs && wp ? (
            <span title={`Pappu ${perKg(wp.rate)} − cost to make ${perKg(cost(bs.rate))}`}>
              Cost {perKg(cost(bs.rate))}{avg30 != null ? ` · 30-day avg ${avg30 < 0 ? '−' : ''}₹${Math.abs(avg30).toFixed(2)}` : ''}
            </span>
          ) : 'Enter today’s seed and pappu price'}
        />
        <StatCard
          label="Seed on hand · book"
          icon={Warehouse}
          tone="taupe"
          value={lakh(s.bookValue)}
          hint={<>{(s.seedKg / 1000).toLocaleString('en-IN', { maximumFractionDigits: 1 })} t · avg {perKg(s.avgCost)}{s.storageKg > 0 ? ` · ${(s.storageKg / 1000).toFixed(0)} t in storage` : ''}</>}
        />
        <StatCard
          label="At today’s market"
          icon={Scale}
          tone={asSeed != null && asSeed < s.bookValue ? 'rose' : 'gold'}
          value={asSeed != null ? lakh(asSeed - s.bookValue) : 'Need seed price'}
          hint={asSeed != null ? (
            <span title={`Sold as seed ${lakh(asSeed)}${asPappu != null ? ` · crushed and sold as pappu ${lakh(asPappu)}` : ''} · book ${lakh(s.bookValue)}`}>
              Sold as seed{asPappu != null ? ` · if crushed ${asPappu - s.bookValue >= 0 ? '+' : ''}${lakh(asPappu - s.bookValue)}` : ''}
            </span>
          ) : 'Unrealised gain or loss vs book'}
        />
        <StatCard
          label="Holding cost"
          icon={Landmark}
          tone="clay"
          value={monthCarry != null ? `${lakh(monthCarry)}/month` : '-'}
          hint={<>{data.assumptions.loanRatePct}% bank interest · {perKg(month?.neededPerKg)} per 30 days</>}
        />
      </div>

      <div className="glass min-w-0 space-y-2 rounded-2xl p-4">
        <div>
          <h3 className="text-sm font-semibold">Crushing margin (₹ per kg pappu)</h3>
          <p className="text-xs text-muted-foreground">Ex-factory pappu price minus what that pappu costs to make from the day’s seed price. Above zero, crushing pays.</p>
        </div>
        {marginSeries.length < 2 ? (
          <div className="flex h-32 items-center justify-center rounded-xl border border-dashed border-border text-xs text-muted-foreground">
            The chart starts once both prices have been entered on two or more days.
          </div>
        ) : (
          <div className="h-56" role="img" aria-label="Crushing margin over time">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={marginSeries} margin={{ top: 8, right: 12, bottom: 0, left: 0 }}>
                <CartesianGrid stroke="var(--border)" strokeOpacity={0.6} vertical={false} />
                <XAxis dataKey="day" tickFormatter={dayLabel} minTickGap={40} tick={{ fill: 'var(--muted-foreground)', fontSize: 11 }} axisLine={false} tickLine={false} />
                <YAxis width={44} tick={{ fill: 'var(--muted-foreground)', fontSize: 11 }} tickFormatter={(v: number) => v.toFixed(1)} axisLine={false} tickLine={false} />
                <ReferenceLine y={0} stroke="var(--muted-foreground)" strokeDasharray="4 3" />
                <Tooltip
                  cursor={{ stroke: 'var(--muted-foreground)', strokeOpacity: 0.4 }}
                  content={({ active, payload }) => {
                    if (!active || !payload?.length) return null;
                    const p = payload[0].payload as (typeof marginSeries)[number];
                    return (
                      <div className="rounded-lg border border-border bg-popover px-3 py-2 text-xs shadow-[var(--shadow-md)]">
                        <div className="mb-1 font-semibold text-foreground">{dayLabel(p.day)}</div>
                        <Row l="Margin" v={`₹${p.margin.toFixed(2)}/kg`} />
                        <Row l="Pappu" v={perKg(p.pappu)} />
                        <Row l="Cost to make" v={perKg(p.cost)} />
                      </div>
                    );
                  }}
                />
                <Line dataKey="margin" stroke="var(--mp-market)" strokeWidth={2} dot={marginSeries.length <= 45 ? { r: 3, fill: 'var(--mp-market)', stroke: 'var(--card)', strokeWidth: 2 } : false} isAnimationActive={false} />
              </LineChart>
            </ResponsiveContainer>
          </div>
        )}
      </div>

      <div className="grid gap-4 2xl:grid-cols-2">
        <div className="glass min-w-0 space-y-2 rounded-2xl p-4">
          <div>
            <h3 className="text-sm font-semibold">Hold or sell the seed?</h3>
            <p className="text-xs text-muted-foreground">
              How much the seed price must rise just to pay the bank interest on holding it, against how it actually moved over the same weeks in past years. Past years are a guide, not a promise.
            </p>
          </div>
          <div className="overflow-x-auto rounded-xl border border-border/60">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Hold for</TableHead>
                  <TableHead className="text-right">Must rise by</TableHead>
                  <TableHead className="text-right">Interest on stock</TableHead>
                  <TableHead className="text-right">Past years</TableHead>
                  <TableHead>Reading</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.hold.horizons.map((h) => {
                  const needPct = h.neededPct ?? (h.neededPerKg != null && s.avgCost ? (h.neededPerKg / s.avgCost) * 100 : null);
                  const verdict = h.avgPastMovePct == null || needPct == null
                    ? { t: 'Not enough history yet', c: 'text-muted-foreground' }
                    : h.avgPastMovePct > needPct
                      ? { t: 'Past years favour holding', c: 'text-emerald-700 dark:text-emerald-400' }
                      : { t: 'Holding cost more than past moves', c: 'text-rose-700 dark:text-rose-400' };
                  return (
                    <TableRow key={h.days}>
                      <TableCell>{h.days} days</TableCell>
                      <TableCell className="text-right font-mono tabular-nums">{perKg(h.neededPerKg)}{needPct != null ? <span className="ml-1 text-[11px] text-muted-foreground">({needPct.toFixed(1)}%)</span> : null}</TableCell>
                      <TableCell className="text-right font-mono tabular-nums">{lakh(h.carryOnStock)}</TableCell>
                      <TableCell className="text-right font-mono tabular-nums" title={h.years.map((y) => `${y.year}: ${y.pct >= 0 ? '+' : ''}${y.pct}%`).join('\n') || undefined}>
                        {h.avgPastMovePct != null ? `${h.avgPastMovePct >= 0 ? '+' : ''}${h.avgPastMovePct.toFixed(1)}% (${h.years.length} yr)` : '-'}
                      </TableCell>
                      <TableCell className={`text-xs ${verdict.c}`}>{verdict.t}</TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
          <p className="text-[11px] text-muted-foreground">
            Seed cost basis {perKg(s.avgCost)}, bank interest {data.assumptions.loanRatePct}% a year (Bank Loans page). “Past years” fills in automatically as the price history grows.
          </p>
        </div>

        <div className="glass min-w-0 space-y-2 rounded-2xl p-4">
          <div>
            <h3 className="text-sm font-semibold">Unfixed contracts at today’s seed price</h3>
            <p className="text-xs text-muted-foreground">What each open deal would cost extra if the party fixed today, and how much every ₹1 rise in seed adds.</p>
          </div>
          {data.contracts.rows.length === 0 ? (
            <div className="flex h-28 items-center justify-center rounded-xl border border-dashed border-border text-xs text-muted-foreground">No open unfixed contracts with arrived lorries.</div>
          ) : (
            <>
              <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
                <span>If all fixed today: <b className="font-mono">{lakh(data.contracts.totalExposure)}</b></span>
                <span>Each ₹1 rise adds: <b className="font-mono">{lakh(data.contracts.perRupee)}</b></span>
                {data.contracts.previous?.totalExposure != null && data.contracts.totalExposure != null &&
                  Math.abs(data.contracts.totalExposure - data.contracts.previous.totalExposure) >= 1 && (
                  <span className="text-muted-foreground">vs {dayLabel(data.contracts.previous.day)}: {data.contracts.totalExposure - data.contracts.previous.totalExposure >= 0 ? '▲' : '▼'} {lakh(Math.abs(data.contracts.totalExposure - data.contracts.previous.totalExposure))}</span>
                )}
              </div>
              <div className="overflow-x-auto rounded-xl border border-border/60">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Contract</TableHead>
                      <TableHead className="text-right">Arrived</TableHead>
                      <TableHead className="text-right">Base</TableHead>
                      <TableHead className="text-right">Extra today</TableHead>
                      <TableHead className="text-right">Per ₹1</TableHead>
                      <TableHead className="text-right">Deadline</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.contracts.rows.map((c) => (
                      <TableRow key={c.contractNo}>
                        <TableCell><div className="font-medium">{c.contractNo}</div><div className="text-[11px] text-muted-foreground">{c.partyName}</div></TableCell>
                        <TableCell className="text-right font-mono tabular-nums">{(c.netKg / 1000).toFixed(1)} t</TableCell>
                        <TableCell className="text-right font-mono tabular-nums">
                          {perKg(c.baseRate)}
                          {c.headroom != null && c.headroom > 0 && <div className="text-[11px] text-muted-foreground">₹{c.headroom.toFixed(2)} below base</div>}
                        </TableCell>
                        <TableCell className="text-right font-mono tabular-nums">{lakh(c.exposure)}</TableCell>
                        <TableCell className="text-right font-mono tabular-nums">{lakh(c.perRupee)}</TableCell>
                        <TableCell className="text-right">
                          {c.daysLeft < 0
                            ? <Badge variant="outline" className="border-rose-500/60 text-rose-700 dark:text-rose-400">Passed</Badge>
                            : <span className={c.daysLeft <= 7 ? 'font-semibold text-amber-700 dark:text-amber-400' : ''}>{c.daysLeft} days</span>}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function Tweak({ id, label, value, placeholder, onChange, title }: { id: string; label: string; value: string; placeholder: string; onChange: (v: string) => void; title?: string }) {
  return (
    <div className="space-y-1" title={title}>
      <Label htmlFor={id} className="text-[11px] text-muted-foreground">{label}</Label>
      <Input id={id} type="number" step="0.01" min="0" inputMode="decimal" className="h-8 w-28 font-mono" value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

function Row({ l, v }: { l: string; v: string }) {
  return <div className="flex justify-between gap-4"><span className="text-muted-foreground">{l}</span><span className="font-mono tabular-nums text-foreground">{v}</span></div>;
}

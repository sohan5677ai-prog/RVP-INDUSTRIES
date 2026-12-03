import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  Area, AreaChart, Brush, CartesianGrid, ComposedChart, Line, ReferenceLine, ResponsiveContainer, Scatter, Tooltip, XAxis, YAxis,
} from 'recharts';
import {
  BellRing, CalendarPlus, CheckCircle2, Clock, Download, FlaskConical, LineChart as LineChartIcon, Loader2, Pencil, Trash2, TrendingDown, TrendingUp, Upload, XCircle,
} from 'lucide-react';
import { api, getErrorMessage } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { PageHeader } from '@/components/PageHeader';
import { StatCard } from '@/components/StatCard';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Segmented } from '@/components/ui/segmented';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { PaginationBar } from '@/components/ui/pagination-bar';
import { usePagedRows } from '@/lib/usePagedRows';
import MarketInsights from './MarketInsights';
import MarketOutlook from './MarketOutlook';

/**
 * Market Prices: the daily black-seed and white-pappu market price, kept for
 * every year. Entered here or by replying on WhatsApp to the 11/12/1/2 o'clock
 * reminder. Two stacked charts share one time axis (never two y-scales on one
 * chart): market line, a moving average, the same days last year, and our own
 * buying / selling prices as dots.
 */

type Commodity = 'BLACK_SEED' | 'WHITE_PAPPU';
type Source = 'MANUAL' | 'WHATSAPP' | 'IMPORT' | 'LEGACY' | 'ESTIMATED';

interface PriceRow {
  commodity: Commodity; day: string; rate: number; source: Source; status: 'CONFIRMED' | 'PENDING';
  enteredBy: string | null; note: string | null; updatedAt: string;
}
interface PriceEvent { id: string; day: string; title: string; note: string | null; createdBy: string | null }
interface OwnPoint { day: string; rate: number; kg: number; orders: number }
interface ReminderSent { slot: number; ok: boolean; error: string | null; recipients: number; sentAt: string; missing: string }
interface DestinationInfo { destination: string; freightPerKg: number; premium: number; samples: number; orders: number }
interface Quote { day: string; destination: string; rate: number; source: Source; enteredBy: string | null }
interface MarketData {
  today: string;
  rows: PriceRow[];
  events: PriceEvent[];
  /** selling = pappu ex-factory net-back; sellingByDest = delivered rate per destination. */
  own: { buying: OwnPoint[]; selling: OwnPoint[]; sellingByDest: Record<string, OwnPoint[]> };
  destinations: DestinationInfo[];
  quotes: Quote[];
  reminder: { slots: number[]; missing: Commodity[]; sent: ReminderSent[]; ownTemplate: boolean; cronEnabled: boolean };
  sanityLimitPct: number;
}

const LABEL: Record<Commodity, string> = { BLACK_SEED: 'Black seed', WHITE_PAPPU: 'White pappu' };
const SOURCE_LABEL: Record<Source, string> = {
  MANUAL: 'Entered', WHATSAPP: 'WhatsApp', IMPORT: 'Imported', LEGACY: 'Unfixed page', ESTIMATED: 'Estimated',
};

const fmt = (n: number | null | undefined) =>
  n == null ? '-' : `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct = (n: number | null | undefined) => (n == null ? '-' : `${n >= 0 ? '+' : ''}${n.toFixed(1)}%`);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayLabel = (d: string) => { const [y, m, dd] = d.split('-').map(Number); return `${dd} ${MONTHS[m - 1]} ${String(y).slice(2)}`; };
const istToday = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const slotLabel = (h: number) => `${h > 12 ? h - 12 : h} ${h >= 12 ? 'PM' : 'AM'}`;

// Chart roles (reference palette, light + dark steps): market = slot 1 blue,
// our trades = slot 2 orange, average = slot 3 aqua; last year is neutral ink.
const VIZ_CSS = `
.mp-viz { --mp-market:#2a78d6; --mp-own:#eb6834; --mp-avg:#1baf7a; --mp-ly:#8a8984; }
.dark .mp-viz { --mp-market:#3987e5; --mp-own:#d95926; --mp-avg:#199e70; --mp-ly:#8f8e88; }
`;

type RangeKey = '1M' | '3M' | '6M' | '1Y' | '3Y' | 'ALL';
const RANGE_DAYS: Record<RangeKey, number | null> = { '1M': 30, '3M': 91, '6M': 182, '1Y': 365, '3Y': 1095, ALL: null };

interface Point {
  day: string;
  bs: number | null; bsEst: number | null; bsAvg: number | null; bsLy: number | null; bsOwn: number | null;
  wp: number | null; wpEst: number | null; wpAvg: number | null; wpLy: number | null; wpOwn: number | null;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * The data with white pappu re-expressed as one destination's delivered rate:
 * the quote where one was typed, else ex-factory + freight + premium. Our own
 * selling dots become that destination's delivered sale prices.
 */
function forDestination(data: MarketData, dest: string | null): MarketData {
  if (!dest) return data;
  const info = data.destinations.find((d) => d.destination === dest);
  if (!info) return data;
  const quoted = new Map(data.quotes.filter((q) => q.destination === dest).map((q) => [q.day, q]));
  const rows: PriceRow[] = [];
  const seen = new Set<string>();
  for (const r of data.rows) {
    if (r.commodity !== 'WHITE_PAPPU') { rows.push(r); continue; }
    seen.add(r.day);
    const q = quoted.get(r.day);
    rows.push(q ? { ...r, rate: q.rate, source: q.source, status: 'CONFIRMED' } : { ...r, rate: r2(r.rate + info.freightPerKg + info.premium) });
  }
  for (const q of quoted.values()) {
    if (seen.has(q.day)) continue;
    rows.push({ commodity: 'WHITE_PAPPU', day: q.day, rate: q.rate, source: q.source, status: 'CONFIRMED', enteredBy: q.enteredBy, note: null, updatedAt: q.day });
  }
  return { ...data, rows, own: { ...data.own, selling: data.own.sellingByDest[dest] ?? [] } };
}

/** Every calendar day from the first price to today, so the x axis is true time. */
function buildSeries(data: MarketData, avgDays: number): Point[] {
  const real = { BLACK_SEED: new Map<string, number>(), WHITE_PAPPU: new Map<string, number>() };
  const est = { BLACK_SEED: new Map<string, number>(), WHITE_PAPPU: new Map<string, number>() };
  for (const r of data.rows) {
    if (r.status !== 'CONFIRMED') continue;
    (r.source === 'ESTIMATED' ? est : real)[r.commodity].set(r.day, r.rate);
  }
  const buy = new Map(data.own.buying.map((o) => [o.day, o.rate]));
  const sell = new Map(data.own.selling.map((o) => [o.day, o.rate]));
  const firstDays = [...data.rows.map((r) => r.day)].sort();
  if (!firstDays.length) return [];
  const start = firstDays[0];
  const end = data.today;
  const days: string[] = [];
  for (let d = start; d <= end; d = addDays(d, 1)) days.push(d);

  // Trailing average over the last `avgDays` calendar days of real prices.
  const trailing = (m: Map<string, number>) => {
    const out = new Map<string, number | null>();
    let sum = 0; let n = 0;
    const window: Array<number | null> = [];
    for (const d of days) {
      const v = m.get(d) ?? null;
      window.push(v);
      if (v != null) { sum += v; n++; }
      if (window.length > avgDays) {
        const gone = window.shift();
        if (gone != null) { sum -= gone; n--; }
      }
      out.set(d, n >= Math.min(3, avgDays) ? Math.round((sum / n) * 100) / 100 : null);
    }
    return out;
  };
  const bsAvg = trailing(real.BLACK_SEED);
  const wpAvg = trailing(real.WHITE_PAPPU);
  const lastYear = (m: Map<string, number>, d: string) => {
    const [y, mo, dd] = d.split('-');
    return m.get(`${Number(y) - 1}-${mo}-${dd}`) ?? null;
  };
  return days.map((d) => ({
    day: d,
    bs: real.BLACK_SEED.get(d) ?? null,
    bsEst: est.BLACK_SEED.get(d) ?? null,
    bsAvg: bsAvg.get(d) ?? null,
    bsLy: lastYear(real.BLACK_SEED, d),
    bsOwn: buy.get(d) ?? null,
    wp: real.WHITE_PAPPU.get(d) ?? null,
    wpEst: est.WHITE_PAPPU.get(d) ?? null,
    wpAvg: wpAvg.get(d) ?? null,
    wpLy: lastYear(real.WHITE_PAPPU, d),
    wpOwn: sell.get(d) ?? null,
  }));
}

interface Stats { latest: { day: string; rate: number } | null; change: number | null; high: number | null; low: number | null; yoy: number | null }
function statsFor(rows: PriceRow[], c: Commodity): Stats {
  const real = rows.filter((r) => r.commodity === c && r.status === 'CONFIRMED' && r.source !== 'ESTIMATED').sort((a, b) => a.day.localeCompare(b.day));
  if (!real.length) return { latest: null, change: null, high: null, low: null, yoy: null };
  const latest = real[real.length - 1];
  const prev = real.length > 1 ? real[real.length - 2] : null;
  const since = addDays(latest.day, -30);
  const last30 = real.filter((r) => r.day > since).map((r) => r.rate);
  const yearAgoDay = addDays(latest.day, -365);
  const yearAgo = [...real].reverse().find((r) => r.day <= yearAgoDay && r.day > addDays(yearAgoDay, -7)) ?? null;
  return {
    latest: { day: latest.day, rate: latest.rate },
    change: prev ? ((latest.rate - prev.rate) / prev.rate) * 100 : null,
    high: Math.max(...last30),
    low: Math.min(...last30),
    yoy: yearAgo ? ((latest.rate - yearAgo.rate) / yearAgo.rate) * 100 : null,
  };
}

export default function MarketPrices() {
  const qc = useQueryClient();
  const { user } = useAuth();
  const isAdmin = user?.role === 'ADMIN' || user?.role === 'DEVELOPER';
  const { data, isLoading } = useQuery({ queryKey: ['market-prices'], queryFn: () => api<MarketData>('/market-prices') });
  const refresh = () => void qc.invalidateQueries({ queryKey: ['market-prices'] });

  const [range, setRange] = useState<RangeKey>('6M');
  const [avgDays, setAvgDays] = useState<'7' | '30'>('7');
  const [showLy, setShowLy] = useState(true);
  const [showOwn, setShowOwn] = useState(true);
  const [showEst, setShowEst] = useState(true);
  const [importOpen, setImportOpen] = useState(false);
  const [eventOpen, setEventOpen] = useState(false);
  const [day, setDay] = useState<string | null>(null);
  const [pappuDest, setPappuDest] = useState<string | null>(null);
  const activeDay = day ?? data?.today ?? istToday();

  const series = useMemo(() => (data ? buildSeries(forDestination(data, pappuDest), Number(avgDays)) : []), [data, avgDays, pappuDest]);
  const [win, setWin] = useState<{ start: number; end: number } | null>(null);
  // A range chip (or new data) resets the zoom window to that range.
  useEffect(() => {
    if (!series.length) return;
    const n = RANGE_DAYS[range];
    const end = series.length - 1;
    setWin({ start: n == null ? 0 : Math.max(0, end - n + 1), end });
  }, [range, series.length]);
  const view = useMemo(() => (win ? series.slice(win.start, win.end + 1) : series), [series, win]);

  const bsStats = useMemo(() => statsFor(data?.rows ?? [], 'BLACK_SEED'), [data]);
  const wpStats = useMemo(() => statsFor(data?.rows ?? [], 'WHITE_PAPPU'), [data]);

  if (isLoading || !data) {
    return <div className="flex h-64 items-center justify-center"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" /></div>;
  }

  const visibleEvents = data.events.filter((e) => view.length && e.day >= view[0].day && e.day <= view[view.length - 1].day);

  return (
    <div className="space-y-6">
      <style>{VIZ_CSS}</style>
      <PageHeader
        title="Market Prices"
        icon={LineChartIcon}
        description="Daily black-seed and white-pappu (ex-factory) market price in ₹/kg, kept for every year. Enter it here or reply on WhatsApp, e.g. BS 38.50 WP 48 BARSHI 50."
        actions={
          <>
            {/* Icon-only on phones so the three fit the header row. */}
            <Button variant="outline" size="sm" aria-label="Add note" onClick={() => setEventOpen(true)}><CalendarPlus className="h-4 w-4 sm:mr-1.5" /><span className="hidden sm:inline">Add note</span></Button>
            <Button variant="outline" size="sm" aria-label="Import history" onClick={() => setImportOpen(true)}><Upload className="h-4 w-4 sm:mr-1.5" /><span className="hidden sm:inline">Import history</span></Button>
            <Button variant="outline" size="sm" aria-label="Download CSV" onClick={() => exportCsv(data.rows)}><Download className="h-4 w-4 sm:mr-1.5" /><span className="hidden sm:inline">CSV</span></Button>
          </>
        }
      />

      <div className="grid gap-4 lg:grid-cols-[1fr_1fr_1.2fr]">
        <CommodityTile c="BLACK_SEED" s={bsStats} />
        <CommodityTile c="WHITE_PAPPU" s={wpStats} />
        <TodayPanel data={data} day={activeDay} setDay={setDay} onDone={refresh} />
      </div>

      <DestinationPanel data={data} day={activeDay} onDone={refresh} />

      <ReminderStrip data={data} onSent={refresh} />

      <div className="mp-viz glass space-y-3 rounded-2xl p-4">
        <div className="flex flex-wrap items-center gap-2">
          <Segmented<RangeKey>
            size="sm"
            value={range}
            onValueChange={setRange}
            options={(['1M', '3M', '6M', '1Y', '3Y', 'ALL'] as RangeKey[]).map((k) => ({ label: k === 'ALL' ? 'All' : k, value: k }))}
          />
          <Segmented<'7' | '30'>
            size="sm"
            value={avgDays}
            onValueChange={setAvgDays}
            options={[{ label: '7-day avg', value: '7' }, { label: '30-day avg', value: '30' }]}
          />
          <Toggle on={showLy} set={setShowLy} label="Same days last year" />
          <Toggle on={showOwn} set={setShowOwn} label="Our buy / sell price" />
          <Toggle on={showEst} set={setShowEst} label="Estimated days" />
        </div>
        <Legend showLy={showLy} showOwn={showOwn} showEst={showEst} avgDays={avgDays} />
        {series.length === 0 ? (
          <div className="flex h-56 items-center justify-center rounded-xl border border-dashed border-border text-sm text-muted-foreground">
            No prices yet. Enter today's above, import old prices, or fill gaps from our own POs and sales.
          </div>
        ) : (
          <>
            <PriceChart title="Black seed (₹/kg)" ownLabel="Our PO price" data={view} k="bs" events={visibleEvents} showLy={showLy} showOwn={showOwn} showEst={showEst} />
            <PriceChart
              title={pappuDest ? `White pappu delivered ${pappuDest} (₹/kg)` : 'White pappu ex-factory (₹/kg)'}
              ownLabel={pappuDest ? `Our ${pappuDest} sale price` : 'Our sale price (net of freight)'}
              data={view} k="wp" events={visibleEvents} showLy={showLy} showOwn={showOwn} showEst={showEst}
              right={
                <select
                  aria-label="Pappu price basis"
                  className="h-7 rounded-md border border-input bg-background px-2 text-xs"
                  value={pappuDest ?? ''}
                  onChange={(e) => setPappuDest(e.target.value || null)}
                >
                  <option value="">Ex-factory</option>
                  {data.destinations.filter((d) => d.orders > 0 || data.quotes.some((q) => q.destination === d.destination)).map((d) => (
                    <option key={d.destination} value={d.destination}>Delivered {d.destination}</option>
                  ))}
                </select>
              }
            />
            <Navigator series={series} win={win} setWin={setWin} />
          </>
        )}
      </div>

      <MarketInsights rows={data.rows} />

      <MarketOutlook rows={data.rows} />

      <HistoryTable data={data} isAdmin={isAdmin} onEdit={(d) => { setDay(d); window.scrollTo({ top: 0, behavior: 'smooth' }); }} onChanged={refresh} />

      <ImportDialog open={importOpen} onOpenChange={setImportOpen} onDone={refresh} />
      <EventDialog open={eventOpen} onOpenChange={setEventOpen} today={data.today} onDone={refresh} />
    </div>
  );
}

// ── Tiles ────────────────────────────────────────────────────────────────────

function CommodityTile({ c, s }: { c: Commodity; s: Stats }) {
  const up = (s.change ?? 0) >= 0;
  return (
    <StatCard
      label={`${LABEL[c]}${c === 'WHITE_PAPPU' ? ' ex-factory' : ''} · latest`}
      tone={c === 'BLACK_SEED' ? 'taupe' : 'amber'}
      icon={up ? TrendingUp : TrendingDown}
      value={s.latest ? `${fmt(s.latest.rate)}/kg` : 'No price yet'}
      hint={
        s.latest ? (
          <span className="flex flex-wrap gap-x-3 gap-y-0.5">
            <span>{dayLabel(s.latest.day)}</span>
            <span>Day {pct(s.change)}</span>
            <span>30d {fmt(s.low)} – {fmt(s.high)}</span>
            <span>vs last year {pct(s.yoy)}</span>
          </span>
        ) : 'Enter today’s price to start the history'
      }
    />
  );
}

function TodayPanel({ data, day, setDay, onDone }: { data: MarketData; day: string; setDay: (d: string) => void; onDone: () => void }) {
  const [bs, setBs] = useState('');
  const [wp, setWp] = useState('');
  // Prefill with what is already saved for the chosen day.
  useEffect(() => {
    const find = (c: Commodity) => data.rows.find((r) => r.day === day && r.commodity === c && r.source !== 'ESTIMATED');
    setBs(find('BLACK_SEED')?.rate.toString() ?? '');
    setWp(find('WHITE_PAPPU')?.rate.toString() ?? '');
  }, [day, data.rows]);

  const prevOf = (c: Commodity) =>
    [...data.rows].filter((r) => r.commodity === c && r.day < day && r.status === 'CONFIRMED' && r.source !== 'ESTIMATED')
      .sort((a, b) => b.day.localeCompare(a.day))[0] ?? null;
  const warn = (c: Commodity, v: string) => {
    const p = prevOf(c);
    const n = Number(v);
    if (!p || !(n > 0)) return null;
    const m = ((n - p.rate) / p.rate) * 100;
    return Math.abs(m) > data.sanityLimitPct ? `${pct(m)} vs ${fmt(p.rate)} on ${dayLabel(p.day)} - check it` : null;
  };

  const save = useMutation({
    mutationFn: () =>
      api(`/market-prices/${day}`, {
        method: 'PUT',
        body: { blackSeed: bs.trim() === '' ? undefined : Number(bs), whitePappu: wp.trim() === '' ? undefined : Number(wp) },
      }),
    onSuccess: () => { toast.success(`Prices for ${dayLabel(day)} saved`); onDone(); },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });
  const valid = (bs.trim() === '' || Number(bs) > 0) && (wp.trim() === '' || Number(wp) > 0) && (bs.trim() !== '' || wp.trim() !== '');
  const isToday = day === data.today;

  return (
    <div className="glass space-y-3 rounded-2xl p-4">
      <div className="flex items-center justify-between gap-2">
        <div className="text-sm font-semibold">{isToday ? 'Today’s price' : `Price for ${dayLabel(day)}`}</div>
        <Input type="date" className="h-8 w-36" max={data.today} value={day} onChange={(e) => setDay(e.target.value || data.today)} aria-label="Day" />
      </div>
      <div className="grid grid-cols-2 gap-3">
        {([['BLACK_SEED', bs, setBs], ['WHITE_PAPPU', wp, setWp]] as const).map(([c, v, set]) => (
          <div key={c} className="space-y-1">
            <Label htmlFor={`mp-${c}`} className="text-xs">{LABEL[c]}{c === 'WHITE_PAPPU' ? ' ex-factory' : ''} ₹/kg</Label>
            <Input id={`mp-${c}`} type="number" step="0.01" min="0" inputMode="decimal" className="h-9 font-mono" value={v} onChange={(e) => set(e.target.value)} />
            {warn(c, v) && <p className="text-[11px] text-amber-700 dark:text-amber-400">{warn(c, v)}</p>}
          </div>
        ))}
      </div>
      <Button className="w-full" disabled={!valid || save.isPending} onClick={() => save.mutate()}>
        {save.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}Save
      </Button>
    </div>
  );
}

/**
 * Pappu by destination for the chosen day: each destination's rate is
 * calculated (ex-factory + freight + learned premium) unless a quote is typed.
 * Sorted best net-back first - where the next lorry earns the most.
 */
function DestinationPanel({ data, day, onDone }: { data: MarketData; day: string; onDone: () => void }) {
  const [showAll, setShowAll] = useState(false);
  const [edits, setEdits] = useState<Record<string, string>>({});
  const exRow = data.rows.find((r) => r.day === day && r.commodity === 'WHITE_PAPPU' && r.status === 'CONFIRMED' && r.source !== 'ESTIMATED');
  const exFactory = exRow?.rate ?? null;
  const quoted = useMemo(() => new Map(data.quotes.filter((q) => q.day === day).map((q) => [q.destination, q])), [data.quotes, day]);
  useEffect(() => { setEdits({}); }, [day, data.quotes]);

  const rows = useMemo(() => {
    const list = data.destinations.map((d) => {
      const calculated = exFactory != null ? r2(exFactory + d.freightPerKg + d.premium) : null;
      const q = quoted.get(d.destination) ?? null;
      const rate = q?.rate ?? calculated;
      return { ...d, calculated, quote: q, rate, netBack: rate != null ? r2(rate - d.freightPerKg) : null };
    });
    return list.sort((a, b) => (b.netBack ?? -1) - (a.netBack ?? -1) || b.orders - a.orders);
  }, [data.destinations, exFactory, quoted]);
  const active = rows.filter((r) => r.orders > 0 || r.quote);
  const shown = showAll ? rows : active.length ? active : rows;
  const best = shown.find((r) => r.netBack != null) ?? null;

  const changes = useMemo(() => {
    const out: Record<string, number | null> = {};
    for (const [dest, v] of Object.entries(edits)) {
      const had = quoted.get(dest)?.rate ?? null;
      const n = v.trim() === '' ? null : Number(v);
      if (n != null && !(n > 0)) continue;
      if (n !== had) out[dest] = n;
    }
    return out;
  }, [edits, quoted]);
  const save = useMutation({
    mutationFn: () => api(`/market-prices/${day}`, { method: 'PUT', body: { destinations: changes } }),
    onSuccess: () => { toast.success(`Destination rates for ${dayLabel(day)} saved`); onDone(); },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });
  const nChanges = Object.keys(changes).length;

  return (
    <div className="glass space-y-3 rounded-2xl p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold">White pappu by destination · {dayLabel(day)}</h3>
          <p className="text-xs text-muted-foreground">
            {exFactory != null
              ? <>Calculated from ex-factory {fmt(exFactory)} + freight + each market’s usual premium (learned from our sale orders). Type a rate only where the market differs today.</>
              : <>Enter the white-pappu ex-factory price for this day to calculate every destination. Quotes can still be typed below.</>}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {rows.length > active.length && active.length > 0 && (
            <Button size="sm" variant="ghost" onClick={() => setShowAll(!showAll)}>{showAll ? 'Only markets we sell to' : `Show all ${rows.length}`}</Button>
          )}
          <Button size="sm" disabled={!nChanges || save.isPending} onClick={() => save.mutate()}>
            {save.isPending && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}Save {nChanges ? `${nChanges} quote${nChanges > 1 ? 's' : ''}` : 'quotes'}
          </Button>
        </div>
      </div>
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No destinations yet - add them under Settings → Freight.</p>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-border/60">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Destination</TableHead>
                <TableHead className="text-right">Freight</TableHead>
                <TableHead className="text-right">Usual premium</TableHead>
                <TableHead className="text-right">Calculated</TableHead>
                <TableHead className="w-36">Quoted today</TableHead>
                <TableHead className="text-right" title="Rate minus freight: what it is worth at our gate">After freight</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map((r) => (
                <TableRow key={r.destination}>
                  <TableCell className="whitespace-nowrap font-medium">
                    {r.destination}
                    {best && r.destination === best.destination && <Badge variant="outline" className="ml-2 border-emerald-600/50 text-[10px] text-emerald-700 dark:text-emerald-400">Best today</Badge>}
                  </TableCell>
                  <TableCell className="text-right font-mono tabular-nums text-muted-foreground">{fmt(r.freightPerKg)}</TableCell>
                  <TableCell className="text-right font-mono tabular-nums text-muted-foreground" title={r.samples ? `Learned from ${r.samples} sale order(s)` : 'Not enough recent sales - assumed 0'}>
                    {r.samples ? `${r.premium >= 0 ? '+' : '−'}${fmt(Math.abs(r.premium))}` : '—'}
                  </TableCell>
                  <TableCell className={`text-right font-mono tabular-nums ${r.quote ? 'text-muted-foreground line-through' : ''}`}>{fmt(r.calculated)}</TableCell>
                  <TableCell>
                    <Input
                      type="number" step="0.01" min="0" inputMode="decimal"
                      aria-label={`${r.destination} quoted rate`}
                      className="h-8 w-32 font-mono placeholder:font-sans placeholder:text-xs"
                      placeholder="if different"
                      value={edits[r.destination] ?? (r.quote ? String(r.quote.rate) : '')}
                      onChange={(e) => setEdits({ ...edits, [r.destination]: e.target.value })}
                    />
                  </TableCell>
                  <TableCell className="text-right font-mono tabular-nums">{fmt(r.netBack)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}

function ReminderStrip({ data, onSent }: { data: MarketData; onSent: () => void }) {
  const r = data.reminder;
  const nowHour = Number(new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(11, 13));
  const remind = useMutation({
    mutationFn: () => api<{ status: string; recipients: number; error?: string }>('/market-prices/remind-now', { method: 'POST' }),
    onSuccess: (res) => {
      if (res.status === 'sent') toast.success(`Reminder sent to ${res.recipients} member(s)`);
      else if (res.status === 'not-needed') toast.info('Both prices are already in for today');
      else toast.error(`Reminder not sent: ${res.error ?? res.status}`);
      onSent();
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });
  const done = r.missing.length === 0;
  return (
    <div className="glass flex flex-wrap items-center gap-3 rounded-2xl px-4 py-3 text-sm">
      <span className="flex items-center gap-1.5 font-semibold">
        <BellRing className="h-4 w-4 text-primary" />WhatsApp reminders
      </span>
      {done ? (
        <span className="flex items-center gap-1 text-emerald-700 dark:text-emerald-400"><CheckCircle2 className="h-4 w-4" />Both prices in for today - no more reminders</span>
      ) : (
        <span className="text-muted-foreground">Still needed: <b className="text-foreground">{r.missing.map((c) => LABEL[c]).join(' & ')}</b></span>
      )}
      <div className="flex flex-wrap gap-1.5">
        {r.slots.map((h) => {
          const sent = r.sent.find((s) => s.slot === h);
          const state = sent ? (sent.ok ? 'sent' : 'failed') : done ? 'skipped' : nowHour > h ? 'missed' : 'due';
          return (
            <Badge key={h} variant="outline" className="gap-1 font-normal" title={sent?.error ?? undefined}>
              {state === 'sent' && <CheckCircle2 className="h-3 w-3 text-emerald-600" />}
              {state === 'failed' && <XCircle className="h-3 w-3 text-rose-600" />}
              {(state === 'due' || state === 'missed') && <Clock className="h-3 w-3 text-muted-foreground" />}
              {slotLabel(h)} · {state === 'sent' ? `sent to ${sent!.recipients}` : state === 'failed' ? 'failed' : state === 'skipped' ? 'not needed' : state === 'missed' ? 'not sent' : 'scheduled'}
            </Badge>
          );
        })}
      </div>
      <div className="ml-auto flex items-center gap-2">
        {!r.cronEnabled && <span className="text-xs text-amber-700 dark:text-amber-400">Scheduled reminders are off on this server (WHATSAPP_CRON_ENABLED)</span>}
        {!r.ownTemplate && <span className="text-xs text-muted-foreground" title="Until the market-price template is approved, reminders use the approved inbound alert template.">Using alert template</span>}
        <Button size="sm" variant="outline" disabled={done || remind.isPending} onClick={() => remind.mutate()}>
          {remind.isPending && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}Remind now
        </Button>
      </div>
    </div>
  );
}

// ── Charts ───────────────────────────────────────────────────────────────────

function Toggle({ on, set, label }: { on: boolean; set: (v: boolean) => void; label: string }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={() => set(!on)}
      className={`rounded-lg border px-2.5 py-1 text-xs transition-colors ${on ? 'border-primary/50 bg-primary/10 text-foreground' : 'border-border text-muted-foreground hover:text-foreground'}`}
    >
      {label}
    </button>
  );
}

function Legend({ showLy, showOwn, showEst, avgDays }: { showLy: boolean; showOwn: boolean; showEst: boolean; avgDays: string }) {
  const item = (swatch: React.ReactNode, text: string) => (
    <span className="flex items-center gap-1.5">{swatch}<span>{text}</span></span>
  );
  const line = (color: string, dash?: boolean) => (
    <svg width="22" height="8" aria-hidden><line x1="1" y1="4" x2="21" y2="4" stroke={color} strokeWidth="2" strokeLinecap="round" strokeDasharray={dash ? '4 3' : undefined} /></svg>
  );
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
      {item(line('var(--mp-market)'), 'Market price')}
      {item(line('var(--mp-avg)'), `${avgDays}-day average`)}
      {showLy && item(line('var(--mp-ly)', true), 'Same day last year')}
      {showOwn && item(<svg width="10" height="10" aria-hidden><circle cx="5" cy="5" r="4" fill="var(--mp-own)" /></svg>, 'Our price (weighted by kg)')}
      {showEst && item(line('var(--mp-market)', true), 'Estimated (from our orders)')}
    </div>
  );
}

function PriceChart({ title, ownLabel, data, k, events, showLy, showOwn, showEst, right }: {
  title: string; ownLabel: string; data: Point[]; k: 'bs' | 'wp'; events: PriceEvent[]; showLy: boolean; showOwn: boolean; showEst: boolean; right?: React.ReactNode;
}) {
  const key = (s: '' | 'Est' | 'Avg' | 'Ly' | 'Own') => `${k}${s}` as keyof Point;
  const hasAny = data.some((p) => p[key('')] != null || p[key('Est')] != null);
  return (
    <div>
      <div className="mb-1 flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{title}</h3>
        {right}
      </div>
      {!hasAny ? (
        <div className="flex h-24 items-center justify-center rounded-xl border border-dashed border-border text-xs text-muted-foreground">No prices in this range.</div>
      ) : (
        <div className="h-60" role="img" aria-label={`${title} over time`}>
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={data} syncId="market-prices" margin={{ top: 8, right: 12, bottom: 0, left: 0 }}>
              <CartesianGrid stroke="var(--border)" strokeOpacity={0.6} vertical={false} />
              <XAxis dataKey="day" tickFormatter={dayLabel} minTickGap={40} tick={{ fill: 'var(--muted-foreground)', fontSize: 11 }} axisLine={false} tickLine={false} />
              <YAxis domain={['auto', 'auto']} width={48} tick={{ fill: 'var(--muted-foreground)', fontSize: 11 }} tickFormatter={(v: number) => v.toFixed(0)} axisLine={false} tickLine={false} />
              <Tooltip
                cursor={{ stroke: 'var(--muted-foreground)', strokeOpacity: 0.4 }}
                content={({ active, payload }) => {
                  if (!active || !payload?.length) return null;
                  const p = payload[0].payload as Point;
                  const m = p[key('')] as number | null;
                  const ly = p[key('Ly')] as number | null;
                  const rows: Array<[string, string]> = [];
                  if (m != null) rows.push(['Market', fmt(m)]);
                  else if (p[key('Est')] != null) rows.push(['Estimated', fmt(p[key('Est')] as number)]);
                  if (p[key('Avg')] != null) rows.push(['Average', fmt(p[key('Avg')] as number)]);
                  if (ly != null) rows.push(['Last year', `${fmt(ly)}${m != null ? ` (${pct(((m - ly) / ly) * 100)})` : ''}`]);
                  if (p[key('Own')] != null) rows.push([ownLabel, fmt(p[key('Own')] as number)]);
                  const ev = events.filter((e) => e.day === p.day);
                  return (
                    <div className="rounded-lg border border-border bg-popover px-3 py-2 text-xs shadow-[var(--shadow-md)]">
                      <div className="mb-1 font-semibold text-foreground">{dayLabel(p.day)}</div>
                      {rows.length === 0 && <div className="text-muted-foreground">No price</div>}
                      {rows.map(([l, v]) => (
                        <div key={l} className="flex justify-between gap-4"><span className="text-muted-foreground">{l}</span><span className="font-mono tabular-nums text-foreground">{v}</span></div>
                      ))}
                      {ev.map((e) => <div key={e.id} className="mt-1 max-w-56 text-foreground">📌 {e.title}</div>)}
                    </div>
                  );
                }}
              />
              {events.map((e) => (
                <ReferenceLine key={e.id} x={e.day} stroke="var(--muted-foreground)" strokeDasharray="2 3" strokeOpacity={0.7}
                  label={{ value: e.title.slice(0, 18), position: 'insideTopLeft', fill: 'var(--muted-foreground)', fontSize: 10 }} />
              ))}
              {showLy && <Line dataKey={key('Ly')} stroke="var(--mp-ly)" strokeWidth={1.5} strokeDasharray="4 3" dot={false} connectNulls isAnimationActive={false} />}
              {showEst && <Line dataKey={key('Est')} stroke="var(--mp-market)" strokeOpacity={0.6} strokeWidth={2} strokeDasharray="4 3" dot={false} connectNulls isAnimationActive={false} />}
              <Line dataKey={key('Avg')} stroke="var(--mp-avg)" strokeWidth={2} dot={false} connectNulls isAnimationActive={false} />
              <Line dataKey={key('')} stroke="var(--mp-market)" strokeWidth={2} connectNulls isAnimationActive={false}
                dot={data.length <= 45 ? { r: 3, fill: 'var(--mp-market)', stroke: 'var(--card)', strokeWidth: 2 } : false}
                activeDot={{ r: 5, stroke: 'var(--card)', strokeWidth: 2 }} />
              {showOwn && <Scatter dataKey={key('Own')} fill="var(--mp-own)" stroke="var(--card)" strokeWidth={2} isAnimationActive={false} />}
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      )}
    </div>
  );
}

/** Small overview of the whole history; drag its handles to zoom both charts. */
function Navigator({ series, win, setWin }: { series: Point[]; win: { start: number; end: number } | null; setWin: (w: { start: number; end: number }) => void }) {
  const data = useMemo(() => series.map((p) => ({ day: p.day, v: p.bs ?? p.bsEst })), [series]);
  if (series.length < 2 || !win) return null;
  return (
    <div className="h-16" aria-label="Drag to zoom">
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={data} margin={{ top: 0, right: 12, bottom: 0, left: 48 }}>
          <Area dataKey="v" stroke="var(--mp-market)" fill="var(--mp-market)" fillOpacity={0.12} strokeWidth={1} connectNulls isAnimationActive={false} />
          <Brush
            dataKey="day"
            height={22}
            travellerWidth={8}
            stroke="var(--mp-market)"
            fill="transparent"
            tickFormatter={dayLabel}
            startIndex={win.start}
            endIndex={win.end}
            onChange={(r) => {
              if (r.startIndex != null && r.endIndex != null) setWin({ start: r.startIndex, end: r.endIndex });
            }}
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

// ── History table ────────────────────────────────────────────────────────────

interface DayRow { day: string; bs?: PriceRow; wp?: PriceRow }

function HistoryTable({ data, isAdmin, onEdit, onChanged }: { data: MarketData; isAdmin: boolean; onEdit: (day: string) => void; onChanged: () => void }) {
  const [filter, setFilter] = useState<'all' | 'real' | 'est' | 'pending'>('all');
  const days = useMemo(() => {
    const m = new Map<string, DayRow>();
    for (const r of data.rows) {
      const row = m.get(r.day) ?? { day: r.day };
      if (r.commodity === 'BLACK_SEED') row.bs = r; else row.wp = r;
      m.set(r.day, row);
    }
    const all = [...m.values()].sort((a, b) => b.day.localeCompare(a.day));
    // Day-on-day change against the next older real price.
    return all.filter((d) => {
      const rs = [d.bs, d.wp].filter(Boolean) as PriceRow[];
      if (filter === 'real') return rs.some((r) => r.source !== 'ESTIMATED');
      if (filter === 'est') return rs.some((r) => r.source === 'ESTIMATED');
      if (filter === 'pending') return rs.some((r) => r.status === 'PENDING');
      return true;
    });
  }, [data.rows, filter]);
  const prevReal = useMemo(() => {
    const map = new Map<string, number | null>();
    for (const c of ['BLACK_SEED', 'WHITE_PAPPU'] as Commodity[]) {
      const real = data.rows.filter((r) => r.commodity === c && r.source !== 'ESTIMATED' && r.status === 'CONFIRMED').sort((a, b) => a.day.localeCompare(b.day));
      real.forEach((r, i) => map.set(`${c}|${r.day}`, i > 0 ? real[i - 1].rate : null));
    }
    return map;
  }, [data.rows]);
  const paged = usePagedRows(days, 25);

  const estimate = useMutation({
    mutationFn: () => api<{ added: Record<string, number> }>('/market-prices/estimate', { method: 'POST', body: {} }),
    onSuccess: (r) => { toast.success(`Filled ${r.added.BLACK_SEED ?? 0} black-seed and ${r.added.WHITE_PAPPU ?? 0} pappu day(s) from our orders`); onChanged(); },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });
  const clearEst = useMutation({
    mutationFn: () => api<{ removed: number }>('/market-prices/estimates', { method: 'DELETE' }),
    onSuccess: (r) => { toast.success(`Removed ${r.removed} estimated price(s)`); onChanged(); },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });
  const remove = useMutation({
    mutationFn: (v: { day: string; c: Commodity }) =>
      api(`/market-prices/${v.day}`, { method: 'PUT', body: v.c === 'BLACK_SEED' ? { blackSeed: null } : { whitePappu: null } }),
    onSuccess: () => { toast.success('Price removed'); onChanged(); },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });
  const delEvent = useMutation({
    mutationFn: (id: string) => api(`/market-prices/events/${id}`, { method: 'DELETE' }),
    onSuccess: () => { toast.success('Note removed'); onChanged(); },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });
  const eventsByDay = useMemo(() => {
    const m = new Map<string, PriceEvent[]>();
    for (const e of data.events) m.set(e.day, [...(m.get(e.day) ?? []), e]);
    return m;
  }, [data.events]);

  const cell = (c: Commodity, r?: PriceRow) => {
    if (!r) return <span className="text-muted-foreground">-</span>;
    const prev = r.source !== 'ESTIMATED' ? prevReal.get(`${c}|${r.day}`) : null;
    const ch = prev ? ((r.rate - prev) / prev) * 100 : null;
    return (
      <div className="flex items-center gap-2">
        <span className={`font-mono tabular-nums ${r.source === 'ESTIMATED' ? 'italic text-muted-foreground' : ''}`}>{fmt(r.rate)}</span>
        {ch != null && <span className={`text-[11px] tabular-nums ${ch >= 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-700 dark:text-rose-400'}`}>{ch >= 0 ? '▲' : '▼'} {Math.abs(ch).toFixed(1)}%</span>}
        {r.status === 'PENDING' && <Badge variant="outline" className="border-amber-500/60 text-[10px] text-amber-700 dark:text-amber-400">Awaiting YES</Badge>}
        {isAdmin && (
          <button type="button" className="text-muted-foreground hover:text-rose-600" title="Remove this price" aria-label={`Remove ${LABEL[c]} price for ${r.day}`}
            onClick={() => { if (confirm(`Remove the ${LABEL[c]} price for ${dayLabel(r.day)}?`)) remove.mutate({ day: r.day, c }); }}>
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
    );
  };
  const sources = (d: DayRow) => [...new Set([d.bs, d.wp].filter(Boolean).map((r) => SOURCE_LABEL[r!.source]))].join(', ');
  const who = (d: DayRow) => [...new Set([d.bs, d.wp].filter(Boolean).map((r) => r!.enteredBy).filter(Boolean))].join(', ');

  return (
    <div className="glass space-y-3 rounded-2xl p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold">Price history</h3>
          <p className="text-xs text-muted-foreground">Kept for every year, never cleared at year end. Estimated days follow our own orders (PO prices for black seed, pappu sales for white pappu), carried forward on days with no trade, and are replaced when a real price is entered.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Segmented<'all' | 'real' | 'est' | 'pending'>
            size="sm"
            value={filter}
            onValueChange={setFilter}
            options={[{ label: 'All', value: 'all' }, { label: 'Real', value: 'real' }, { label: 'Estimated', value: 'est' }, { label: 'Awaiting YES', value: 'pending' }]}
          />
          <Button size="sm" variant="outline" disabled={estimate.isPending}
            onClick={() => { if (confirm('Draw the estimated line from our own orders - PO prices for black seed, pappu sale prices for white pappu - carried forward on days with no trade, from the first order to today? Real prices are left untouched; estimates are marked Estimated.')) estimate.mutate(); }}>
            <FlaskConical className="mr-1.5 h-4 w-4" />Fill from our orders
          </Button>
          {isAdmin && data.rows.some((r) => r.source === 'ESTIMATED') && (
            <Button size="sm" variant="ghost" disabled={clearEst.isPending} onClick={() => { if (confirm('Remove every estimated price?')) clearEst.mutate(); }}>
              Remove estimates
            </Button>
          )}
        </div>
      </div>
      <div className="overflow-x-auto rounded-xl border border-border/60">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Day</TableHead>
              <TableHead>Black seed</TableHead>
              <TableHead>White pappu</TableHead>
              <TableHead className="text-right">Gap</TableHead>
              <TableHead>Source</TableHead>
              <TableHead>By</TableHead>
              <TableHead className="w-10" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {paged.pageRows.length === 0 && (
              <TableRow><TableCell colSpan={7} className="py-8 text-center text-sm text-muted-foreground">Nothing here yet.</TableCell></TableRow>
            )}
            {paged.pageRows.map((d) => (
              <TableRow key={d.day}>
                <TableCell className="whitespace-nowrap">
                  <div>{dayLabel(d.day)}</div>
                  {(eventsByDay.get(d.day) ?? []).map((e) => (
                    <div key={e.id} className="flex items-center gap-1 text-[11px] text-muted-foreground">
                      📌 {e.title}
                      {isAdmin && <button type="button" aria-label="Remove note" className="hover:text-rose-600" onClick={() => delEvent.mutate(e.id)}><XCircle className="h-3 w-3" /></button>}
                    </div>
                  ))}
                </TableCell>
                <TableCell>{cell('BLACK_SEED', d.bs)}</TableCell>
                <TableCell>{cell('WHITE_PAPPU', d.wp)}</TableCell>
                <TableCell className="text-right font-mono tabular-nums text-muted-foreground" title="White pappu minus black seed, ₹/kg">
                  {d.bs && d.wp ? fmt(d.wp.rate - d.bs.rate) : '-'}
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">{sources(d)}</TableCell>
                <TableCell className="text-xs text-muted-foreground">{who(d) || '-'}</TableCell>
                <TableCell>
                  <Button size="icon" variant="ghost" className="h-7 w-7" aria-label={`Edit ${d.day}`} onClick={() => onEdit(d.day)}><Pencil className="h-3.5 w-3.5" /></Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <PaginationBar {...paged} />
    </div>
  );
}

// ── Import / notes / export ──────────────────────────────────────────────────

/** dd-mm-yyyy, dd/mm/yyyy, yyyy-mm-dd, dd-MMM-yyyy, dd MMM yy → yyyy-mm-dd. */
export function parseDay(raw: string): string | null {
  const s = raw.trim();
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s);
  if (m) return iso(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/.exec(s);
  if (m) return iso(fullYear(+m[3]), +m[2], +m[1]);
  m = /^(\d{1,2})[-/. ]([A-Za-z]{3})[A-Za-z]*[-/. ,]+(\d{2,4})$/.exec(s);
  if (m) {
    const mo = MONTHS.findIndex((x) => x.toLowerCase() === m![2].toLowerCase());
    if (mo >= 0) return iso(fullYear(+m[3]), mo + 1, +m[1]);
  }
  return null;
}
const fullYear = (y: number) => (y < 100 ? 2000 + y : y);
function iso(y: number, mo: number, d: number): string | null {
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return dt.toISOString().slice(0, 10);
}

interface ParsedImport { rows: Array<{ day: string; commodity: Commodity; rate: number }>; errors: string[] }
function parseImport(text: string): ParsedImport {
  const rows: ParsedImport['rows'] = [];
  const errors: string[] = [];
  const today = istToday();
  text.split(/\r?\n/).forEach((line, i) => {
    const cells = line.split(/[,\t;]/).map((c) => c.trim().replace(/^"|"$/g, ''));
    if (!cells[0]) return;
    const day = parseDay(cells[0]);
    if (!day) {
      if (i > 0) errors.push(`Line ${i + 1}: can't read the date "${cells[0]}"`);
      return; // a header row is skipped silently
    }
    if (day > today) { errors.push(`Line ${i + 1}: ${cells[0]} is in the future`); return; }
    const num = (v?: string) => { const n = Number((v ?? '').replace(/[₹,\s]|rs\.?/gi, '')); return v && n > 0 ? n : null; };
    const bs = num(cells[1]);
    const wp = num(cells[2]);
    if (bs == null && wp == null) { errors.push(`Line ${i + 1}: no price`); return; }
    if (bs != null) rows.push({ day, commodity: 'BLACK_SEED', rate: bs });
    if (wp != null) rows.push({ day, commodity: 'WHITE_PAPPU', rate: wp });
  });
  return { rows, errors };
}

function ImportDialog({ open, onOpenChange, onDone }: { open: boolean; onOpenChange: (v: boolean) => void; onDone: () => void }) {
  const [text, setText] = useState('');
  const [overwrite, setOverwrite] = useState(false);
  const parsed = useMemo(() => parseImport(text), [text]);
  const run = useMutation({
    mutationFn: () => api<{ saved: number; skipped: number }>('/market-prices/import', { method: 'POST', body: { rows: parsed.rows, overwrite } }),
    onSuccess: (r) => {
      toast.success(`Imported ${r.saved} price(s)${r.skipped ? `, skipped ${r.skipped} day(s) that already had a price` : ''}`);
      setText(''); onOpenChange(false); onDone();
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Import old prices</DialogTitle>
          <DialogDescription>
            One day per line: <code>date, black seed, white pappu</code> (₹/kg). Paste from Excel or load a CSV. Either price may be blank.
            Dates like 15-08-2024, 15/08/2024, 2024-08-15 or 15-Aug-2024 all work.
          </DialogDescription>
        </DialogHeader>
        <Input type="file" accept=".csv,.txt,text/csv" onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void f.text().then(setText);
        }} />
        <textarea
          className="h-48 w-full rounded-md border border-input bg-background p-2 font-mono text-xs"
          placeholder={'date,black seed,white pappu\n15-08-2024,88.5,121\n16-08-2024,89,'}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <div className="flex items-center justify-between text-xs">
          <span className="text-muted-foreground">
            {parsed.rows.length} price(s) ready{parsed.errors.length ? `, ${parsed.errors.length} line(s) skipped` : ''}
          </span>
          <label className="flex items-center gap-1.5">
            <input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} />
            Replace days that already have a price
          </label>
        </div>
        {parsed.errors.length > 0 && (
          <div className="max-h-24 overflow-auto rounded-md bg-muted/50 p-2 text-[11px] text-muted-foreground">
            {parsed.errors.slice(0, 20).map((e) => <div key={e}>{e}</div>)}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button disabled={!parsed.rows.length || run.isPending} onClick={() => run.mutate()}>
            {run.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}Import {parsed.rows.length || ''}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function EventDialog({ open, onOpenChange, today, onDone }: { open: boolean; onOpenChange: (v: boolean) => void; today: string; onDone: () => void }) {
  const [day, setDay] = useState(today);
  const [title, setTitle] = useState('');
  const [note, setNote] = useState('');
  const run = useMutation({
    mutationFn: () => api('/market-prices/events', { method: 'POST', body: { day, title, note: note || null } }),
    onSuccess: () => { toast.success('Note added to the chart'); setTitle(''); setNote(''); onOpenChange(false); onDone(); },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Add a note to the chart</DialogTitle>
          <DialogDescription>Mark what moved the market, e.g. heavy rain, a duty change, or big arrivals.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1"><Label htmlFor="mp-ev-day">Day</Label><Input id="mp-ev-day" type="date" value={day} onChange={(e) => setDay(e.target.value)} /></div>
          <div className="space-y-1"><Label htmlFor="mp-ev-title">Title</Label><Input id="mp-ev-title" maxLength={80} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Heavy rain in Gujarat" /></div>
          <div className="space-y-1"><Label htmlFor="mp-ev-note">Details (optional)</Label><Input id="mp-ev-note" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} /></div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button disabled={!day || !title.trim() || run.isPending} onClick={() => run.mutate()}>Add note</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function exportCsv(rows: PriceRow[]) {
  const m = new Map<string, { bs?: PriceRow; wp?: PriceRow }>();
  for (const r of rows) {
    const d = m.get(r.day) ?? {};
    if (r.commodity === 'BLACK_SEED') d.bs = r; else d.wp = r;
    m.set(r.day, d);
  }
  const lines = ['date,black_seed,black_seed_source,white_pappu,white_pappu_source'];
  for (const [day, d] of [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push([day, d.bs?.rate ?? '', d.bs?.source ?? '', d.wp?.rate ?? '', d.wp?.source ?? ''].join(','));
  }
  const url = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `market-prices-${istToday()}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

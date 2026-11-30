import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Area, CartesianGrid, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { BellRing, Bot, Loader2, Send, Sparkles, Trash2 } from 'lucide-react';
import { api, getErrorMessage } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

/**
 * Phase 3 of Market Prices: the forecast (and how accurate past forecasts
 * turned out), standing WhatsApp price alerts, and the Monday AI summary.
 */

type Commodity = 'BLACK_SEED' | 'WHITE_PAPPU';
type AlertKind = 'ABOVE' | 'BELOW' | 'MOVE_PCT';

interface ForecastView {
  commodity: Commodity;
  points: number;
  needed: number;
  method: string | null;
  lastDay: string | null;
  path: Array<{ day: string; predicted: number; lower: number; upper: number }>;
  accuracy: Array<{ horizonDays: number; scored: number; avgErrorPct: number | null; withinRangePct: number | null }>;
  recent: Array<{ madeOn: string; targetDay: string; horizonDays: number; predicted: number; actual: number; errorPct: number }>;
}
interface Outlook {
  alerts: Array<{ id: string; commodity: Commodity; kind: AlertKind; value: number; active: boolean; note: string | null; label: string; lastFiredDay: string | null }>;
  events: Array<{ id: string; commodity: Commodity; day: string; message: string; sentTo: number; ok: boolean; error: string | null; createdAt: string }>;
  forecasts: ForecastView[];
  digests: Array<{ id: string; weekKey: string; text: string; recipients: number; ok: boolean; error: string | null; sentAt: string }>;
  cronEnabled: boolean;
}
export interface OutlookPriceRow { commodity: Commodity; day: string; rate: number; source: string; status: string }

const LABEL: Record<Commodity, string> = { BLACK_SEED: 'Black seed', WHITE_PAPPU: 'White pappu' };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayLabel = (d: string) => { const [y, m, dd] = d.split('-').map(Number); return `${dd} ${MONTHS[m - 1]} ${String(y).slice(2)}`; };
const rs = (n: number) => `₹${n.toFixed(2)}`;
const addDays = (day: string, n: number) => { const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

export default function MarketOutlook({ rows }: { rows: OutlookPriceRow[] }) {
  const qc = useQueryClient();
  const { data, isLoading } = useQuery({ queryKey: ['market-prices', 'outlook'], queryFn: () => api<Outlook>('/market-prices/outlook') });
  const refresh = () => void qc.invalidateQueries({ queryKey: ['market-prices', 'outlook'] });

  if (isLoading || !data) {
    return <div className="flex h-40 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>;
  }
  return (
    <div className="mp-viz space-y-4">
      <div>
        <h2 className="text-lg font-semibold">Outlook</h2>
        <p className="text-xs text-muted-foreground">Where prices may go next, how right past forecasts were, and the alerts and weekly summary sent on WhatsApp.</p>
      </div>
      <div className="grid gap-4 2xl:grid-cols-2">
        {data.forecasts.map((f) => <ForecastCard key={f.commodity} f={f} rows={rows} />)}
      </div>
      <div className="grid gap-4 2xl:grid-cols-2">
        <AlertsCard data={data} onChanged={refresh} />
        <DigestCard data={data} onChanged={refresh} />
      </div>
    </div>
  );
}

function ForecastCard({ f, rows }: { f: ForecastView; rows: OutlookPriceRow[] }) {
  const chart = useMemo(() => {
    if (!f.path.length || !f.lastDay) return [];
    const from = addDays(f.lastDay, -90);
    const real = rows
      .filter((r) => r.commodity === f.commodity && r.status === 'CONFIRMED' && r.source !== 'ESTIMATED' && r.day >= from)
      .sort((a, b) => a.day.localeCompare(b.day))
      .map((r) => ({ day: r.day, actual: r.rate } as Record<string, unknown>));
    // Join the forecast to the last real price so the line runs on unbroken.
    const lastReal = real[real.length - 1];
    if (lastReal) Object.assign(lastReal, { predicted: lastReal.actual, band: [lastReal.actual, lastReal.actual] });
    return [...real, ...f.path.map((p) => ({ day: p.day, predicted: p.predicted, band: [p.lower, p.upper] }))];
  }, [f, rows]);
  const d30 = f.path[29];

  return (
    <div className="glass min-w-0 space-y-3 rounded-2xl p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold">{LABEL[f.commodity]}{f.commodity === 'WHITE_PAPPU' ? ' (ex-factory)' : ''} · next 30 days</h3>
          <p className="text-xs text-muted-foreground">
            {f.method
              ? <>Trend model{f.method.includes('seasonal') ? ' + same weeks in past years' : ''}. Shaded = likely range. A guide, not a promise.</>
              : <>Needs {f.needed} days of real prices to forecast - {f.points} so far.</>}
          </p>
        </div>
        {d30 && (
          <div className="text-right">
            <div className="font-mono text-lg font-semibold tabular-nums">{rs(d30.predicted)}</div>
            <div className="text-[11px] text-muted-foreground">in 30 days · {rs(d30.lower)}–{rs(d30.upper)}</div>
          </div>
        )}
      </div>
      {chart.length > 0 && (
        <div className="h-52" role="img" aria-label={`${LABEL[f.commodity]} forecast`}>
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={chart} margin={{ top: 8, right: 12, bottom: 0, left: 0 }}>
              <CartesianGrid stroke="var(--border)" strokeOpacity={0.6} vertical={false} />
              <XAxis dataKey="day" tickFormatter={dayLabel} minTickGap={40} tick={{ fill: 'var(--muted-foreground)', fontSize: 11 }} axisLine={false} tickLine={false} />
              <YAxis domain={['auto', 'auto']} width={44} tick={{ fill: 'var(--muted-foreground)', fontSize: 11 }} tickFormatter={(v: number) => v.toFixed(0)} axisLine={false} tickLine={false} />
              <Tooltip
                cursor={{ stroke: 'var(--muted-foreground)', strokeOpacity: 0.4 }}
                content={({ active, payload }) => {
                  if (!active || !payload?.length) return null;
                  const p = payload[0].payload as { day: string; actual?: number; predicted?: number; band?: [number, number] };
                  return (
                    <div className="rounded-lg border border-border bg-popover px-3 py-2 text-xs shadow-[var(--shadow-md)]">
                      <div className="mb-1 font-semibold text-foreground">{dayLabel(p.day)}</div>
                      {p.actual != null && <Row l="Actual" v={rs(p.actual)} />}
                      {p.actual == null && p.predicted != null && <Row l="Forecast" v={rs(p.predicted)} />}
                      {p.actual == null && p.band && <Row l="Likely range" v={`${rs(p.band[0])}–${rs(p.band[1])}`} />}
                    </div>
                  );
                }}
              />
              <Area dataKey="band" stroke="none" fill="var(--mp-market)" fillOpacity={0.14} isAnimationActive={false} />
              <Line dataKey="actual" stroke="var(--mp-market)" strokeWidth={2} dot={false} connectNulls isAnimationActive={false} />
              <Line dataKey="predicted" stroke="var(--mp-market)" strokeWidth={2} strokeDasharray="5 4" dot={false} isAnimationActive={false} />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      )}
      <div className="grid grid-cols-3 gap-2 text-center">
        {f.accuracy.map((a) => (
          <div key={a.horizonDays} className="rounded-lg border border-border/60 px-2 py-1.5" title={a.scored ? `${a.scored} past ${a.horizonDays}-day forecasts checked against the real price` : 'Scored once the real price for those days is in'}>
            <div className="text-[10.5px] uppercase tracking-wider text-muted-foreground">{a.horizonDays}-day accuracy</div>
            <div className="font-mono text-sm tabular-nums">{a.avgErrorPct != null ? `±${a.avgErrorPct.toFixed(1)}%` : '—'}</div>
            <div className="text-[10.5px] text-muted-foreground">{a.scored ? `${a.withinRangePct}% in range · ${a.scored} checked` : 'not scored yet'}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

function AlertsCard({ data, onChanged }: { data: Outlook; onChanged: () => void }) {
  const [commodity, setCommodity] = useState<Commodity>('BLACK_SEED');
  const [kind, setKind] = useState<AlertKind>('ABOVE');
  const [value, setValue] = useState('');
  const err = (e: Error) => toast.error(getErrorMessage(e));
  const add = useMutation({
    mutationFn: () => api('/market-prices/alerts', { method: 'POST', body: { commodity, kind, value: Number(value) } }),
    onSuccess: () => { toast.success('Alert added'); setValue(''); onChanged(); },
    onError: err,
  });
  const toggle = useMutation({
    mutationFn: (v: { id: string; active: boolean }) => api(`/market-prices/alerts/${v.id}`, { method: 'PUT', body: { active: v.active } }),
    onSuccess: onChanged,
    onError: err,
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/market-prices/alerts/${id}`, { method: 'DELETE' }),
    onSuccess: () => { toast.success('Alert removed'); onChanged(); },
    onError: err,
  });
  const selectCls = 'h-8 rounded-md border border-input bg-background px-2 text-xs';

  return (
    <div className="glass min-w-0 space-y-3 rounded-2xl p-4">
      <div>
        <h3 className="flex items-center gap-1.5 text-sm font-semibold"><BellRing className="h-4 w-4 text-primary" />Price alerts</h3>
        <p className="text-xs text-muted-foreground">
          Sent on WhatsApp to the alert members the first time a rule trips on a day. “Above/below” fire when the price crosses the level, not every day it stays there.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label="Commodity" className={selectCls} value={commodity} onChange={(e) => setCommodity(e.target.value as Commodity)}>
          <option value="BLACK_SEED">Black seed</option>
          <option value="WHITE_PAPPU">White pappu</option>
        </select>
        <select aria-label="Alert type" className={selectCls} value={kind} onChange={(e) => setKind(e.target.value as AlertKind)}>
          <option value="ABOVE">rises above ₹</option>
          <option value="BELOW">falls below ₹</option>
          <option value="MOVE_PCT">moves in a day by %</option>
        </select>
        <Input aria-label="Alert value" type="number" step="0.01" min="0" className="h-8 w-24 font-mono" value={value} onChange={(e) => setValue(e.target.value)} placeholder={kind === 'MOVE_PCT' ? '3' : '30.00'} />
        <Button size="sm" disabled={!(Number(value) > 0) || add.isPending} onClick={() => add.mutate()}>Add alert</Button>
      </div>
      {data.alerts.length === 0 ? (
        <p className="text-xs text-muted-foreground">No alerts yet.</p>
      ) : (
        <ul className="divide-y divide-border/60 rounded-xl border border-border/60">
          {data.alerts.map((a) => (
            <li key={a.id} className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
              <span className={a.active ? '' : 'text-muted-foreground line-through'}>
                {LABEL[a.commodity]} {a.label}
                {a.lastFiredDay && <span className="ml-2 text-[11px] text-muted-foreground">last sent {dayLabel(a.lastFiredDay)}</span>}
              </span>
              <span className="flex shrink-0 items-center gap-1">
                <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => toggle.mutate({ id: a.id, active: !a.active })}>{a.active ? 'Pause' : 'Resume'}</Button>
                <Button size="icon" variant="ghost" className="h-7 w-7" aria-label="Remove alert" onClick={() => { if (confirm('Remove this alert?')) remove.mutate(a.id); }}><Trash2 className="h-3.5 w-3.5" /></Button>
              </span>
            </li>
          ))}
        </ul>
      )}
      {data.events.length > 0 && (
        <div className="space-y-1">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Recently sent</div>
          {data.events.slice(0, 5).map((e) => (
            <div key={e.id} className="text-xs">
              <span className="text-muted-foreground">{dayLabel(e.day)} · </span>{e.message}
              {!e.ok && <Badge variant="outline" className="ml-1 border-rose-500/60 text-[10px] text-rose-700 dark:text-rose-400" title={e.error ?? undefined}>not sent</Badge>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function DigestCard({ data, onChanged }: { data: Outlook; onChanged: () => void }) {
  const [preview, setPreview] = useState<{ text: string; usedAi: boolean } | null>(null);
  const err = (e: Error) => toast.error(getErrorMessage(e));
  const make = useMutation({
    mutationFn: () => api<{ text: string; usedAi: boolean }>('/market-prices/digest/preview', { method: 'POST' }),
    onSuccess: (r) => setPreview(r),
    onError: err,
  });
  const send = useMutation({
    mutationFn: () => api<{ status: string; digest: { recipients: number; error: string | null } }>('/market-prices/digest/send', { method: 'POST' }),
    onSuccess: (r) => {
      if (r.status === 'sent') toast.success(`Summary sent to ${r.digest.recipients} member(s)`);
      else toast.error(`Not sent: ${r.digest.error ?? r.status}`);
      setPreview(null);
      onChanged();
    },
    onError: err,
  });
  const last = data.digests[0];
  return (
    <div className="glass min-w-0 space-y-3 rounded-2xl p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-1.5 text-sm font-semibold"><Bot className="h-4 w-4 text-primary" />Weekly summary</h3>
          <p className="text-xs text-muted-foreground">
            Every Monday at 9:30 AM, written by AI from the ERP’s own numbers and sent to the alert members.
            {!data.cronEnabled && ' Scheduled sending is off on this server.'}
          </p>
        </div>
        <div className="flex gap-2">
          <Button size="sm" variant="outline" disabled={make.isPending} onClick={() => make.mutate()}>
            {make.isPending ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <Sparkles className="mr-1.5 h-3.5 w-3.5" />}Preview
          </Button>
          <Button size="sm" disabled={send.isPending} onClick={() => { if (confirm('Send this week’s summary to the alert members on WhatsApp now?')) send.mutate(); }}>
            {send.isPending ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <Send className="mr-1.5 h-3.5 w-3.5" />}Send now
          </Button>
        </div>
      </div>
      {preview && (
        <div className="rounded-xl border border-primary/40 bg-primary/5 p-3 text-sm">
          <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Preview{preview.usedAi ? '' : ' (AI unavailable - plain facts)'} · not sent</div>
          {preview.text}
        </div>
      )}
      {last ? (
        <div className="rounded-xl border border-border/60 p-3 text-sm">
          <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Week of {dayLabel(last.weekKey)} · {last.ok ? `sent to ${last.recipients}` : `not sent${last.error ? ` (${last.error})` : ''}`}
          </div>
          {last.text}
        </div>
      ) : (
        !preview && <p className="text-xs text-muted-foreground">No summary sent yet. Use Preview to see what it would say.</p>
      )}
      {data.digests.length > 1 && (
        <details className="text-xs">
          <summary className="cursor-pointer text-muted-foreground">Earlier weeks ({data.digests.length - 1})</summary>
          <div className="mt-2 overflow-x-auto">
            <Table>
              <TableHeader><TableRow><TableHead>Week</TableHead><TableHead>Summary</TableHead></TableRow></TableHeader>
              <TableBody>
                {data.digests.slice(1).map((d) => (
                  <TableRow key={d.id}><TableCell className="whitespace-nowrap align-top">{dayLabel(d.weekKey)}</TableCell><TableCell>{d.text}</TableCell></TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </details>
      )}
    </div>
  );
}

function Row({ l, v }: { l: string; v: string }) {
  return <div className="flex justify-between gap-4"><span className="text-muted-foreground">{l}</span><span className="font-mono tabular-nums text-foreground">{v}</span></div>;
}

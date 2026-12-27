import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Loader2, X } from 'lucide-react';
import { api, getErrorMessage } from '@/lib/api';
import { rupees, shortDate } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

/**
 * The Unfixed Contracts page's analysis panel: the market-rate history (and a
 * way to fill in a missed day), a what-if table of the extra cost at nearby
 * rates, and the year-end provision. Split into its own chunk so the contracts
 * list doesn't carry recharts.
 */

export interface InsightContract {
  id: string;
  contractNo: string;
  party: { name: string };
  status: 'OPEN' | 'DELIVERY_COMPLETE' | 'FIXED';
  baseRate: number;
  lorries: { netKg: number; billedRatePerKg: number }[];
}

interface RateRow { day: string; rate: number; enteredBy: string | null }

interface ProvisionLine { contractId: string; contractNo: string; partyName: string; netKg: number; baseRate: number; amount: number }
interface ProvisionRow {
  id: string; fy: string; fyEnd: string; marketRate: number; amount: number; lines: ProvisionLine[];
  bookedBy: string | null; bookedAt: string; cancelledAt: string | null; cancelledBy: string | null; cancelReason: string | null;
}
interface ProvisionPreview {
  fy: string; fyEnd: string; yearOver: boolean; recordedRate: number | null; rate: number | null;
  lines: ProvisionLine[]; amount: number; existing: ProvisionRow | null;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const rate4 = (n: number) => `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
/** IST calendar day of an instant. */
const istDay = (d: Date) => new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);

/** Same maths as the server's exposureAt: the extra over what each lorry was billed, never negative. */
export function extraCostAt(c: InsightContract, market: number): number {
  const finalRate = Math.max(c.baseRate, market);
  const uplift = c.lorries.reduce((s, l) => s + r2(l.netKg * (finalRate - l.billedRatePerKg)), 0);
  return Math.max(0, r2(uplift));
}

/** FY start year an instant falls in (Apr–Mar, IST). */
function fyStartOf(d: Date): number {
  const [y, m] = istDay(d).split('-').map(Number);
  return m >= 4 ? y : y - 1;
}
const fyLabel = (start: number) => `${String(start).slice(2)}-${String(start + 1).slice(2)}`;

export default function UnfixedInsights({
  contracts, marketRate, isAdmin, onChanged,
}: {
  contracts: InsightContract[];
  marketRate: number | null;
  isAdmin: boolean;
  onChanged: () => void;
}) {
  const open = useMemo(() => contracts.filter((c) => c.status !== 'FIXED'), [contracts]);
  return (
    <div className="glass rounded-2xl p-4">
      <Tabs defaultValue="history">
        <TabsList>
          <TabsTrigger value="history">Rate history</TabsTrigger>
          <TabsTrigger value="whatif">What if the market moves</TabsTrigger>
          <TabsTrigger value="provision">Year-end provision</TabsTrigger>
        </TabsList>
        <TabsContent value="history" className="pt-4"><RateHistory open={open} onChanged={onChanged} /></TabsContent>
        <TabsContent value="whatif" className="pt-4"><WhatIf open={open} marketRate={marketRate} /></TabsContent>
        <TabsContent value="provision" className="pt-4"><Provision isAdmin={isAdmin} onChanged={onChanged} /></TabsContent>
      </Tabs>
    </div>
  );
}

// ── Rate history ─────────────────────────────────────────────────────────────

function RateHistory({ open, onChanged }: { open: InsightContract[]; onChanged: () => void }) {
  const qc = useQueryClient();
  const [days, setDays] = useState('180');
  const { data: rows, isLoading } = useQuery({
    queryKey: ['unfixed-market-rates', days],
    queryFn: () => api<RateRow[]>(`/unfixed-contracts/market-rates?days=${days}`),
  });
  const [day, setDay] = useState(istDay(new Date()));
  const [rate, setRate] = useState('');
  const save = useMutation({
    mutationFn: (v: { day: string; rate: number | null }) =>
      api(`/unfixed-contracts/market-rates/${v.day}`, { method: 'PUT', body: { rate: v.rate } }),
    onSuccess: (_d, v) => {
      toast.success(v.rate == null ? `Rate for ${v.day} cleared` : `Rate for ${v.day} saved`);
      setRate('');
      void qc.invalidateQueries({ queryKey: ['unfixed-market-rates'] });
      onChanged();
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  // Each distinct base rate of an open contract is a floor line: above it, that deal costs extra.
  const floors = useMemo(() => {
    const m = new Map<number, string[]>();
    for (const c of open) m.set(c.baseRate, [...(m.get(c.baseRate) ?? []), c.contractNo]);
    return [...m.entries()].map(([base, nos]) => ({ base, label: nos.length > 2 ? `${nos.length} contracts` : nos.join(', ') }));
  }, [open]);
  const chartData = (rows ?? []).map((r) => ({ day: r.day, rate: r.rate }));
  const recent = [...(rows ?? [])].reverse().slice(0, 12);

  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_300px]">
      <div className="min-w-0">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold">Black-seed market rate (₹/kg)</h3>
            <p className="text-xs text-muted-foreground">Dashed lines are open contracts' base rates. Above a line, that deal costs extra.</p>
          </div>
          <Select value={days} onValueChange={setDays}>
            <SelectTrigger className="h-8 w-32"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="30">30 days</SelectItem>
              <SelectItem value="90">90 days</SelectItem>
              <SelectItem value="180">6 months</SelectItem>
              <SelectItem value="365">1 year</SelectItem>
              <SelectItem value="1500">All</SelectItem>
            </SelectContent>
          </Select>
        </div>
        {isLoading ? (
          <div className="flex h-56 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>
        ) : chartData.length === 0 ? (
          <div className="flex h-56 items-center justify-center rounded-xl border border-dashed border-border text-sm text-muted-foreground">
            No rates recorded yet. Each day's rate saved above (or added here) builds the history.
          </div>
        ) : (
          <div className="h-56" role="img" aria-label="Black-seed market rate over time">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={chartData} margin={{ top: 8, right: 12, bottom: 0, left: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                <XAxis dataKey="day" tick={{ fill: 'var(--muted-foreground)', fontSize: 12 }} tickFormatter={(d: string) => shortDate(d)}
                  minTickGap={28} axisLine={false} tickLine={false} />
                <YAxis domain={['auto', 'auto']} width={52} tick={{ fill: 'var(--muted-foreground)', fontSize: 12 }}
                  tickFormatter={(v: number) => v.toFixed(2)} axisLine={false} tickLine={false} />
                <Tooltip
                  cursor={{ stroke: 'var(--muted-foreground)', strokeOpacity: 0.4 }}
                  content={({ active, payload }) =>
                    active && payload?.length ? (
                      <div className="rounded-lg border border-border bg-popover px-3 py-2 text-xs shadow-[var(--shadow-md)]">
                        <div className="font-semibold text-foreground">{shortDate(String(payload[0].payload.day))}</div>
                        <div className="font-mono tabular-nums text-foreground">{rate4(Number(payload[0].value))}/kg</div>
                      </div>
                    ) : null
                  }
                />
                {floors.map((f) => (
                  <ReferenceLine key={f.base} y={f.base} stroke="var(--muted-foreground)" strokeDasharray="5 4" strokeOpacity={0.7}
                    label={{ value: `${f.label} · ${f.base}`, position: 'insideTopLeft', fill: 'var(--muted-foreground)', fontSize: 12 }} />
                ))}
                <Line type="monotone" dataKey="rate" name="Market rate" stroke="var(--primary)" strokeWidth={2}
                  dot={chartData.length <= 40 ? { r: 3, fill: 'var(--primary)', stroke: 'var(--card)', strokeWidth: 2 } : false}
                  activeDot={{ r: 5, stroke: 'var(--card)', strokeWidth: 2 }} isAnimationActive={false} />
              </LineChart>
            </ResponsiveContainer>
          </div>
        )}
      </div>

      <div className="space-y-3">
        <div className="space-y-2 rounded-xl border border-border/60 p-3">
          <div className="text-sm font-semibold">Add or correct a day</div>
          <p className="text-xs text-muted-foreground">
            For a day nobody entered, like a missed deadline day (the auto-fix picks it up that night) or 31 March for the provision.
          </p>
          <div className="flex gap-2">
            <div className="space-y-1">
              <Label htmlFor="ufx-hist-day" className="text-xs">Day</Label>
              <Input id="ufx-hist-day" type="date" className="h-8 w-36" max={istDay(new Date())} value={day} onChange={(e) => setDay(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="ufx-hist-rate" className="text-xs">₹/kg</Label>
              <Input id="ufx-hist-rate" type="number" step="0.0001" min="0" className="h-8 w-24 font-mono" value={rate} onChange={(e) => setRate(e.target.value)} />
            </div>
          </div>
          <Button size="sm" className="w-full" disabled={!day || !(Number(rate) > 0) || save.isPending}
            onClick={() => save.mutate({ day, rate: Number(rate) })}>Save rate</Button>
        </div>
        {recent.length > 0 && (
          <div className="max-h-56 overflow-auto rounded-xl border border-border/60">
            <Table>
              <TableBody>
                {recent.map((r) => (
                  <TableRow key={r.day}>
                    <TableCell className="py-1.5 text-xs">{shortDate(r.day)}</TableCell>
                    <TableCell className="py-1.5 text-right font-mono text-xs tabular-nums">{rate4(r.rate)}</TableCell>
                    <TableCell className="w-8 py-1.5">
                      <Button type="button" variant="ghost" size="icon-xs" className="text-muted-foreground hover:text-destructive" title={`Clear ${r.day}`} aria-label={`Clear the rate for ${r.day}`}
                        onClick={() => save.mutate({ day: r.day, rate: null })}>
                        <X className="h-3.5 w-3.5" />
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </div>
    </div>
  );
}

// ── What-if ──────────────────────────────────────────────────────────────────

const STEPS = [-2, -1, -0.5, 0, 0.5, 1, 2, 3, 5];

function WhatIf({ open, marketRate }: { open: InsightContract[]; marketRate: number | null }) {
  const withLorries = open.filter((c) => c.lorries.length > 0);
  const anchor = marketRate ?? (withLorries.length ? withLorries.reduce((s, c) => s + c.baseRate, 0) / withLorries.length : null);
  const [centre, setCentre] = useState('');
  const mid = Number(centre) > 0 ? Number(centre) : anchor;

  if (!withLorries.length || mid == null) {
    return <p className="text-sm text-muted-foreground">No open contract has a verified lorry yet, so there is nothing to price.</p>;
  }
  const now = withLorries.reduce((s, c) => s + extraCostAt(c, mid), 0);
  const rows = STEPS.map((d) => {
    const rate = r2(mid + d);
    const perContract = withLorries.map((c) => ({ c, extra: extraCostAt(c, rate) }));
    const total = r2(perContract.reduce((s, x) => s + x.extra, 0));
    return { d, rate, total, inMoney: perContract.filter((x) => x.extra > 0).length, perContract };
  }).filter((r) => r.rate > 0);
  const kg = withLorries.reduce((s, c) => s + c.lorries.reduce((a, l) => a + l.netKg, 0), 0);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label htmlFor="ufx-whatif" className="text-xs">Centre rate (₹/kg)</Label>
          <Input id="ufx-whatif" type="number" step="0.01" min="0" className="h-8 w-32 font-mono" placeholder={mid.toFixed(2)}
            value={centre} onChange={(e) => setCentre(e.target.value)} />
        </div>
        <p className="max-w-xl pb-1 text-xs text-muted-foreground">
          If every open contract ({withLorries.length}, {(kg / 1000).toLocaleString('en-IN', { maximumFractionDigits: 1 })} t arrived) were fixed at each rate.
          The extra is over what the lorries were billed at, before GST. A falling market costs nothing extra: the base rate is the floor.
          Each ₹1/kg rise costs up to {rupees(kg)}.
        </p>
      </div>
      <div className="overflow-x-auto rounded-xl border border-border/60">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Market rate</TableHead>
              <TableHead className="text-right">Contracts costing more</TableHead>
              <TableHead className="text-right">Extra cost</TableHead>
              <TableHead className="text-right">vs centre</TableHead>
              {withLorries.length <= 5 && withLorries.map((c) => (
                <TableHead key={c.id} className="text-right">{c.contractNo}</TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.d} className={r.d === 0 ? 'bg-primary/5 font-semibold' : undefined}>
                <TableCell className="font-mono tabular-nums">
                  {rate4(r.rate)}
                  <span className="ml-1.5 text-xs font-normal text-muted-foreground">{r.d === 0 ? '(centre)' : `${r.d > 0 ? '+' : ''}${r.d}`}</span>
                </TableCell>
                <TableCell className="text-right tabular-nums">{r.inMoney} / {withLorries.length}</TableCell>
                <TableCell className="text-right font-mono tabular-nums">{rupees(r.total)}</TableCell>
                <TableCell className="text-right font-mono text-xs tabular-nums text-muted-foreground">
                  {r.d === 0 ? '-' : `${r.total - now >= 0 ? '+' : '−'}${rupees(Math.abs(r2(r.total - now)))}`}
                </TableCell>
                {withLorries.length <= 5 && r.perContract.map((x) => (
                  <TableCell key={x.c.id} className="text-right font-mono text-xs tabular-nums">{x.extra > 0 ? rupees(x.extra) : '-'}</TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

// ── Year-end provision ───────────────────────────────────────────────────────

function Provision({ isAdmin, onChanged }: { isAdmin: boolean; onChanged: () => void }) {
  const qc = useQueryClient();
  const currentFy = fyStartOf(new Date());
  // The year just closed by default; the running year can be previewed but not booked.
  const years = [currentFy, currentFy - 1, currentFy - 2, currentFy - 3];
  const [fyStart, setFyStart] = useState(String(currentFy - 1));
  const [rateInput, setRateInput] = useState('');
  const [cancelReason, setCancelReason] = useState('');

  const rateParam = Number(rateInput) > 0 ? `&rate=${Number(rateInput)}` : '';
  const { data: preview, isFetching } = useQuery({
    queryKey: ['unfixed-provision-preview', fyStart, rateParam],
    queryFn: () => api<ProvisionPreview>(`/unfixed-contracts/provisions/preview?fyStart=${fyStart}${rateParam}`),
  });
  const { data: history } = useQuery({
    queryKey: ['unfixed-provisions'],
    queryFn: () => api<ProvisionRow[]>('/unfixed-contracts/provisions'),
  });
  const after = () => {
    void qc.invalidateQueries({ queryKey: ['unfixed-provision-preview'] });
    void qc.invalidateQueries({ queryKey: ['unfixed-provisions'] });
    onChanged();
  };
  const book = useMutation({
    mutationFn: () => api('/unfixed-contracts/provisions', { method: 'POST', body: { fyStart: Number(fyStart), rate: preview?.rate } }),
    onSuccess: () => { toast.success('Provision booked, with its 1-April reversal'); after(); },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });
  const cancel = useMutation({
    mutationFn: (id: string) => api(`/unfixed-contracts/provisions/${id}/cancel`, { method: 'POST', body: { reason: cancelReason } }),
    onSuccess: () => { toast.success('Provision cancelled'); setCancelReason(''); after(); },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const booked = preview?.existing && !preview.existing.cancelledAt ? preview.existing : null;
  const shown = booked ? { lines: booked.lines, amount: booked.amount, rate: booked.marketRate } : preview;

  return (
    <div className="space-y-4">
      <p className="max-w-3xl text-xs text-muted-foreground">
        Seed bought on an unfixed contract is often crushed and sold before 31 March, but the price difference only arrives when the party fixes, sometimes next year.
        The provision books the difference at the 31-March market rate into the closing year (Dr 50140 / Cr 20285 Provision).
        It is reversed on 1 April, so the real difference booked at fixing is not counted twice. GST is left out because it is input credit, not cost.
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label htmlFor="unfixed-insights-year-ending" className="text-xs">Year ending</Label>
          <Select value={fyStart} onValueChange={(v) => { setFyStart(v); setRateInput(''); }}>
            <SelectTrigger id="unfixed-insights-year-ending" className="h-8 w-44"><SelectValue /></SelectTrigger>
            <SelectContent>
              {years.map((y) => (
                <SelectItem key={y} value={String(y)}>31 Mar {y + 1} (FY {fyLabel(y)})</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {!booked && (
          <div className="space-y-1">
            <Label htmlFor="ufx-prov-rate" className="text-xs">31-March market rate (₹/kg)</Label>
            <Input id="ufx-prov-rate" type="number" step="0.0001" min="0" className="h-8 w-36 font-mono"
              placeholder={preview?.recordedRate != null ? String(preview.recordedRate) : 'not recorded'}
              value={rateInput} onChange={(e) => setRateInput(e.target.value)} />
          </div>
        )}
        {isFetching && <Loader2 className="mb-2 h-4 w-4 animate-spin text-muted-foreground" />}
        {booked && (
          <Badge variant="success" className="mb-1">
            Booked {shortDate(booked.bookedAt)}{booked.bookedBy ? ` by ${booked.bookedBy}` : ''} at {rate4(booked.marketRate)}/kg
          </Badge>
        )}
      </div>

      {preview && preview.rate == null && !booked ? (
        <p className="text-sm text-muted-foreground">
          No market rate is recorded for {shortDate(preview.fyEnd)}. Enter it above, or add it under Rate history.
        </p>
      ) : shown && shown.lines.length === 0 ? (
        <p className="text-sm text-muted-foreground">No contract was open on {preview ? shortDate(preview.fyEnd) : '31 March'} with lorries in, so there is nothing to provide.</p>
      ) : shown ? (
        <div className="overflow-x-auto rounded-xl border border-border/60">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Contract</TableHead>
                <TableHead>Party</TableHead>
                <TableHead className="text-right">Arrived by 31 Mar</TableHead>
                <TableHead className="text-right">Base</TableHead>
                <TableHead className="text-right">Provision</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.lines.map((l) => (
                <TableRow key={l.contractId}>
                  <TableCell className="font-medium">{l.contractNo}</TableCell>
                  <TableCell>{l.partyName}</TableCell>
                  <TableCell className="text-right tabular-nums">{(l.netKg / 1000).toLocaleString('en-IN', { maximumFractionDigits: 3 })} t</TableCell>
                  <TableCell className="text-right font-mono tabular-nums">{rate4(l.baseRate)}</TableCell>
                  <TableCell className="text-right font-mono tabular-nums">{l.amount > 0 ? rupees(l.amount) : '-'}</TableCell>
                </TableRow>
              ))}
              <TableRow className="font-semibold">
                <TableCell colSpan={4}>Total at {shown.rate != null ? rate4(shown.rate) : '-'}/kg</TableCell>
                <TableCell className="text-right font-mono tabular-nums">{rupees(shown.amount)}</TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </div>
      ) : null}

      {isAdmin && preview && !booked && (
        <Button size="sm" disabled={!preview.yearOver || preview.rate == null || !(preview.amount > 0) || book.isPending}
          title={!preview.yearOver ? 'The year is not over yet' : undefined}
          onClick={() => book.mutate()}>
          Book provision{preview.amount > 0 ? ` of ${rupees(preview.amount)}` : ''}
        </Button>
      )}
      {isAdmin && booked && (
        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1">
            <Label htmlFor="ufx-prov-cancel" className="text-xs">Reason to cancel</Label>
            <Input id="ufx-prov-cancel" className="h-8 w-72" value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} />
          </div>
          <Button size="sm" variant="outline" disabled={cancelReason.trim().length < 3 || cancel.isPending} onClick={() => cancel.mutate(booked.id)}>
            Cancel provision
          </Button>
        </div>
      )}
      {!isAdmin && <p className="text-xs text-muted-foreground">Only an admin can book or cancel a provision.</p>}

      {history && history.length > 0 && (
        <div className="text-xs text-muted-foreground">
          Past provisions:{' '}
          {history.map((h) => (
            <span key={h.id} className="mr-3">
              FY {h.fy}: {rupees(h.amount)} at {rate4(h.marketRate)}{h.cancelledAt ? ` (cancelled${h.cancelReason ? `: ${h.cancelReason}` : ''})` : ''}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

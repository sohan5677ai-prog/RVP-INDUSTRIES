import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { CircleCheck, CircleX, FileText, Loader2, LogIn, MessageCircle, Plus, RotateCcw, Square, Stamp } from 'lucide-react';
import { api, ApiError, getErrorMessage, getToken } from '@/lib/api';
import { kg, rupees, shortDate } from '@/lib/format';
import { usePagedRows } from '@/lib/usePagedRows';
import { PageHeader } from '@/components/PageHeader';
import { PaginationBar } from '@/components/ui/pagination-bar';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Combobox } from '@/components/ui/combobox';
import { SearchInput } from '@/components/ui/search-input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

// APMC Permit: the market committee's transit permit for a lorry of tamarind
// seed coming in from outside Andhra Pradesh. This page queues the job; the
// portal work is done by apmc-helper/ on a server in India, because the portal
// refuses foreign connections. A person types the CAPTCHA when one is needed.

type Status = 'QUEUED' | 'RUNNING' | 'CAPTCHA' | 'DONE' | 'FAILED' | 'CANCELLED';

interface Permit {
  id: string;
  kind: 'PERMIT' | 'LOGIN';
  status: Status;
  step: string | null;
  error: string | null;
  logs?: { t: string; msg: string }[] | null;
  captchaImage?: string | null;
  erpPoNumber: string | null;
  supplierName: string | null;
  sourceTown: string | null;
  sourceState: string | null;
  vehicleNumber: string | null;
  weightKg: number | null;
  ratePerKg: string | null;
  transporterName: string | null;
  transporterMobile: string | null;
  portalPoId: string | null;
  portalPermitId: string | null;
  distanceKm: string | null;
  validUntil: string | null;
  hasPdf: boolean;
  createdAt: string;
}

interface HelperStatus {
  keySet: boolean;
  helperOnline: boolean;
  signedIn: boolean;
  active: Permit[];
  /** The latest sign-in on its own, if it was in the last few minutes. */
  lastLogin: { status: Status; error: string | null } | null;
}

interface Order {
  id: string;
  poNumber: string | null;
  poDate: string;
  supplierName: string;
  town: string;
  state: string;
  weightKg: number;
  ratePerKg: number;
  vehicleNumber: string;
  driverName: string;
  driverPhone: string;
}

interface Sources {
  states: string[];
  vehicleTypes: { code: string; label: string; maxKg: number }[];
  last: { transporterName: string | null; transporterMobile: string | null; destinationVillage: string } | null;
  orders: Order[];
}

const EMPTY = {
  purchaseOrderId: '',
  supplierName: '',
  sourceTown: '',
  sourceState: '',
  vehicleNumber: '',
  vehicleType: 'HMV',
  weightKg: '',
  ratePerKg: '',
  destinationVillage: 'MPL',
  transporterName: '',
  transporterMobile: '',
};
type Form = typeof EMPTY;

const VILLAGES = [
  { value: 'MPL', label: 'Punganur MPL (town)' },
  { value: 'RURAL', label: 'Punganur (R) (rural)' },
];

const isActive = (p: Permit) => p.status === 'QUEUED' || p.status === 'RUNNING' || p.status === 'CAPTCHA';
const dateTime = (iso: string) =>
  new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true });

/** Fetch the permit PDF with the auth header and open it in a new tab. */
async function openPdf(p: Permit) {
  const base = import.meta.env.VITE_API_URL ?? '/api';
  const token = getToken();
  const res = await fetch(`${base}/apmc-permits/${p.id}/pdf`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (!res.ok) {
    let msg = 'Could not open the PDF';
    try { msg = (await res.json())?.error ?? msg; } catch { /* not JSON */ }
    toast.error(msg);
    return;
  }
  window.open(URL.createObjectURL(await res.blob()), '_blank');
}

function Validity({ until }: { until: string | null }) {
  if (!until) return <span className="text-muted-foreground">-</span>;
  const left = new Date(until).getTime() - Date.now();
  const mins = Math.max(0, Math.round(left / 60_000));
  return (
    <div className="whitespace-nowrap">
      <div>{dateTime(until)}</div>
      {left > 0 ? (
        <div className={`text-xs ${mins < 60 ? 'text-amber-700 dark:text-amber-400' : 'text-muted-foreground'}`}>
          {mins >= 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min left` : `${mins} min left`}
        </div>
      ) : (
        <div className="text-xs text-muted-foreground">Expired</div>
      )}
    </div>
  );
}

/** The job being worked on now: its steps, and the CAPTCHA when the portal wants one. */
function ActiveJob({ job, onChange }: { job: Permit; onChange: () => void }) {
  const [text, setText] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  // A new picture means the old letters are useless.
  useEffect(() => {
    setText('');
    if (job.captchaImage) inputRef.current?.focus();
  }, [job.captchaImage]);

  const answer = useMutation({
    mutationFn: () => api(`/apmc-permits/${job.id}/captcha`, { method: 'POST', body: { text } }),
    onSuccess: onChange,
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  const stop = useMutation({
    mutationFn: () => api(`/apmc-permits/${job.id}/cancel`, { method: 'POST' }),
    onSuccess: onChange,
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const logs = (job.logs ?? []).slice(-4);
  return (
    <div className="rounded-2xl border bg-card p-4 shadow-sm" aria-live="polite">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Loader2 className="h-5 w-5 shrink-0 animate-spin text-primary" />
          <div>
            <div className="font-semibold">
              {job.kind === 'LOGIN' ? 'Signing in to the APMC portal' : `Making the permit for ${job.vehicleNumber}`}
            </div>
            <div className="text-sm text-muted-foreground">{job.step}</div>
          </div>
        </div>
        <Button size="sm" variant="outline" disabled={stop.isPending} onClick={() => stop.mutate()}>
          <Square className="h-3.5 w-3.5" /> Stop
        </Button>
      </div>

      {job.status === 'CAPTCHA' && job.captchaImage && (
        <form
          className="mt-4 flex flex-wrap items-end gap-3 rounded-xl border bg-muted/40 p-3"
          onSubmit={(e) => { e.preventDefault(); if (text.trim()) answer.mutate(); }}
        >
          <img src={job.captchaImage} alt="CAPTCHA from the APMC portal" className="h-16 w-48 max-w-full rounded-md border bg-white object-contain px-2" />
          <div className="min-w-0 max-w-full space-y-1.5">
            <Label htmlFor="apmc-captcha">Type the letters in the picture</Label>
            <Input id="apmc-captcha" ref={inputRef} value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={12} className="w-48 max-w-full font-mono" />
          </div>
          <Button type="submit" disabled={!text.trim() || answer.isPending}>Sign in</Button>
          {job.error && <p className="w-full text-sm text-destructive">{job.error}</p>}
        </form>
      )}

      {logs.length > 0 && (
        <ul className="mt-3 space-y-0.5 text-xs text-muted-foreground">
          {logs.map((l) => (
            <li key={l.t + l.msg}>
              <span className="mr-2 font-mono">{new Date(l.t).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })}</span>
              {l.msg}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export default function ApmcPermits() {
  const qc = useQueryClient();
  const [search, setSearch] = useState('');
  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<Form>(EMPTY);

  const statusQ = useQuery({
    queryKey: ['apmc-permits', 'status'],
    queryFn: () => api<HelperStatus>('/apmc-permits/status'),
    refetchInterval: (q) => (q.state.data?.active.length ? 2_000 : 30_000),
  });
  const status = statusQ.data;
  const active = status?.active ?? [];
  const current = active[0];

  const { data: permits = [], isLoading } = useQuery({
    queryKey: ['apmc-permits', 'list'],
    queryFn: () => api<Permit[]>('/apmc-permits'),
    // Follows the rows themselves, not the status query: a quick job can start
    // and finish between two status checks.
    refetchInterval: (q) => (q.state.data?.some(isActive) ? 2_000 : false),
  });
  const { data: sources } = useQuery({
    queryKey: ['apmc-permits', 'sources'],
    queryFn: () => api<Sources>('/apmc-permits/sources'),
    enabled: formOpen,
  });

  const refresh = () => void qc.invalidateQueries({ queryKey: ['apmc-permits'] });

  // Say how a permit ended, the moment its row stops being active.
  const wasActive = useRef(new Set<string>());
  useEffect(() => {
    for (const p of permits) {
      if (isActive(p) || !wasActive.current.has(p.id)) continue;
      if (p.status === 'DONE' && p.hasPdf) toast.success(`Permit ${p.portalPermitId} is ready for ${p.vehicleNumber}`);
      else if (p.status === 'DONE') toast.warning(`Permit ${p.portalPermitId} is made, but its PDF did not download. Press "Get PDF" on the row.`, { duration: 12_000 });
      else if (p.status === 'FAILED') toast.error(p.error ?? 'The permit was not made', { duration: 12_000 });
      void qc.invalidateQueries({ queryKey: ['apmc-permits', 'status'] });
    }
    wasActive.current = new Set(permits.filter(isActive).map((p) => p.id));
  }, [permits, qc]);

  const create = useMutation({
    mutationFn: (confirmDuplicate: boolean) =>
      api<Permit>('/apmc-permits', {
        method: 'POST',
        body: {
          ...form,
          purchaseOrderId: form.purchaseOrderId || null,
          weightKg: Number(form.weightKg) || 0,
          ratePerKg: Number(form.ratePerKg) || 0,
          confirmDuplicate,
        },
      }),
    onSuccess: () => { setFormOpen(false); refresh(); },
    onError: (e) => {
      if (e instanceof ApiError && e.status === 428) {
        if (window.confirm(e.message)) create.mutate(true);
      } else toast.error(getErrorMessage(e));
    },
  });
  const connect = useMutation({
    mutationFn: () => api<Permit>('/apmc-permits/connect', { method: 'POST' }),
    onSuccess: refresh,
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  const retry = useMutation({
    mutationFn: (id: string) => api<Permit>(`/apmc-permits/${id}/retry`, { method: 'POST' }),
    onSuccess: refresh,
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  const sendWa = useMutation({
    mutationFn: ({ id, phone }: { id: string; phone: string }) =>
      api<{ ok: boolean; error?: string }>(`/apmc-permits/${id}/whatsapp`, { method: 'POST', body: { phone }, timeoutMs: 90_000 }),
    onSuccess: (r) => {
      if (r.ok) toast.success('Permit sent on WhatsApp');
      else toast.info(`Not sent: ${r.error ?? 'the WhatsApp template is not approved yet'}`);
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const whatsapp = (p: Permit) => {
    const typed = window.prompt(`Send permit ${p.portalPermitId} on WhatsApp to:`, p.transporterMobile ?? '');
    if (typed === null) return;
    if (typed.replace(/\D/g, '').length < 10) { toast.error('Enter a 10-digit mobile number'); return; }
    sendWa.mutate({ id: p.id, phone: typed });
  };

  const set = (k: keyof Form, v: string) => setForm((f) => ({ ...f, [k]: v }));
  const openNew = () => { setForm(EMPTY); setFormOpen(true); };

  // Carry the usual driver/transporter and village over from the last permit.
  useEffect(() => {
    if (!formOpen || !sources?.last) return;
    const { last } = sources;
    setForm((f) =>
      f.transporterName || f.transporterMobile
        ? f
        : { ...f, transporterName: last.transporterName ?? '', transporterMobile: last.transporterMobile ?? '', destinationVillage: last.destinationVillage },
    );
  }, [formOpen, sources]);

  const pickOrder = (id: string) => {
    const o = sources?.orders.find((x) => x.id === id);
    if (!o) return;
    setForm((f) => ({
      ...f,
      purchaseOrderId: id,
      supplierName: o.supplierName,
      sourceTown: o.town,
      sourceState: sources?.states.includes(o.state) ? o.state : '',
      vehicleNumber: o.vehicleNumber || f.vehicleNumber,
      weightKg: String(o.weightKg),
      ratePerKg: String(o.ratePerKg),
      transporterName: o.driverName || f.transporterName,
      transporterMobile: o.driverPhone || f.transporterMobile,
    }));
  };
  const picked = sources?.orders.find((o) => o.id === form.purchaseOrderId);
  const orderOptions = useMemo(
    () =>
      (sources?.orders ?? []).map((o) => ({
        value: o.id,
        label: `${o.poNumber ?? shortDate(o.poDate)} · ${o.supplierName}`,
        hint: [kg(o.weightKg), o.vehicleNumber].filter(Boolean).join(' · '),
      })),
    [sources],
  );

  const weight = Number(form.weightKg) || 0;
  const rate = Number(form.ratePerKg) || 0;

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return permits;
    return permits.filter((p) =>
      [p.vehicleNumber, p.supplierName, p.sourceTown, p.portalPermitId, p.portalPoId, p.erpPoNumber].some((s) => s?.toLowerCase().includes(q)),
    );
  }, [permits, search]);
  const { page, setPage, pageSize, setPageSize, totalPages, total, pageRows = [] } = usePagedRows(filtered, 50);

  const helperProblem = !status
    ? null
    : !status.keySet
      ? 'The APMC helper is not set up yet. Permits can be made once APMC_HELPER_KEY is added on the server and the helper is running in India.'
      : !status.helperOnline
        ? 'The APMC helper on the India server is not answering. It restarts by itself; if this stays for more than a few minutes, check the helper.'
        : null;
  const ready = !!status && !helperProblem;

  return (
    <div className="space-y-6">
      <PageHeader
        icon={Stamp}
        title="APMC Permit"
        description="Market committee permit for tamarind seed coming in from outside Andhra Pradesh. Make it when the lorry starts: the portal sets how long it lasts from the distance, at 40 km an hour."
        actions={
          <>
            {ready && !status.signedIn && !active.length && (
              <Button variant="outline" disabled={connect.isPending} onClick={() => connect.mutate()}>
                <LogIn className="h-4 w-4" /> Sign in to portal
              </Button>
            )}
            <Button disabled={!ready} onClick={openNew}><Plus className="h-4 w-4" /> New permit</Button>
          </>
        }
      />

      {statusQ.isError && (
        <div className="rounded-2xl border border-destructive/40 bg-destructive/5 p-4 text-sm">{getErrorMessage(statusQ.error)}</div>
      )}
      {helperProblem && (
        <div className="flex items-start gap-3 rounded-2xl border border-amber-500/40 bg-amber-500/10 p-4 text-sm">
          <CircleX className="mt-0.5 h-4 w-4 shrink-0 text-amber-700 dark:text-amber-400" /> {helperProblem}
        </div>
      )}
      {ready && !active.length && (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <CircleCheck className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
          {status.signedIn ? 'Ready. Signed in to the portal.' : 'Ready. The next permit will ask you to type a CAPTCHA.'}
        </div>
      )}

      {ready && !active.length && !status.signedIn && status.lastLogin?.status === 'FAILED' && (
        <p className="text-sm text-destructive">The last portal sign-in failed. {status.lastLogin.error}</p>
      )}

      {current && <ActiveJob job={current} onChange={refresh} />}
      {active.length > 1 && (
        <p className="text-sm text-muted-foreground">
          Waiting: {active.slice(1).map((p) => p.vehicleNumber ?? 'portal sign-in').join(', ')}
        </p>
      )}

      <div className="overflow-hidden rounded-2xl border bg-card shadow-sm">
        <div className="border-b p-3">
          <SearchInput value={search} onValueChange={setSearch} placeholder="Search vehicle, supplier, town, permit no…" className="w-72 max-w-full" />
        </div>
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>Vehicle</TableHead>
                <TableHead>Supplier</TableHead>
                <TableHead className="text-right">Weight</TableHead>
                <TableHead className="text-right">Rate /kg</TableHead>
                <TableHead>Permit</TableHead>
                <TableHead>Valid until</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {isLoading && (
                <TableRow><TableCell colSpan={8} className="py-8 text-center text-muted-foreground">Loading…</TableCell></TableRow>
              )}
              {!isLoading && filtered.length === 0 && (
                <TableRow>
                  <TableCell colSpan={8} className="py-8 text-center text-muted-foreground">
                    {search ? 'No permit matches that search.' : 'No permits made from the ERP yet.'}
                  </TableCell>
                </TableRow>
              )}
              {pageRows.map((p) => {
                const busy = isActive(p);
                const stopped = p.status === 'FAILED' || p.status === 'CANCELLED';
                return (
                  <TableRow key={p.id}>
                    <TableCell className="whitespace-nowrap">{dateTime(p.createdAt)}</TableCell>
                    <TableCell className="whitespace-nowrap">
                      <div className="font-mono font-semibold">{p.vehicleNumber}</div>
                      <div className="text-xs text-muted-foreground">{p.transporterName}</div>
                    </TableCell>
                    <TableCell>
                      <div className="font-medium">{p.supplierName}</div>
                      <div className="text-xs text-muted-foreground">
                        {p.sourceTown}, {p.sourceState}{p.erpPoNumber ? ` · ${p.erpPoNumber}` : ''}
                      </div>
                    </TableCell>
                    <TableCell className="text-right font-mono">{kg(p.weightKg)}</TableCell>
                    <TableCell className="text-right font-mono">{Number(p.ratePerKg).toFixed(2)}</TableCell>
                    <TableCell>
                      {p.portalPermitId ? (
                        <Badge variant="success" className="font-mono">{p.portalPermitId}</Badge>
                      ) : (
                        <Badge variant={p.status === 'FAILED' ? 'destructive' : 'secondary'}>
                          {busy ? 'In progress' : p.status === 'FAILED' ? 'Not made' : 'Stopped'}
                        </Badge>
                      )}
                      {stopped && p.error && <div className="mt-1 w-60 whitespace-normal text-xs text-destructive">{p.error}</div>}
                      {stopped && !p.portalPermitId && p.portalPoId && (
                        <div className="mt-1 w-60 whitespace-normal text-xs text-muted-foreground">Portal order {p.portalPoId} is already saved</div>
                      )}
                    </TableCell>
                    <TableCell><Validity until={p.validUntil} /></TableCell>
                    <TableCell>
                      <div className="flex justify-end gap-1">
                        {p.hasPdf && (
                          <>
                            <Button size="sm" variant="outline" onClick={() => void openPdf(p)}><FileText className="h-3.5 w-3.5" /> PDF</Button>
                            <Button
                              size="sm" variant="ghost" title="Send on WhatsApp" aria-label={`Send permit ${p.portalPermitId} on WhatsApp`}
                              disabled={sendWa.isPending && sendWa.variables?.id === p.id} onClick={() => whatsapp(p)}
                            >
                              <MessageCircle className="h-3.5 w-3.5 text-emerald-600" />
                            </Button>
                          </>
                        )}
                        {!busy && !p.hasPdf && (
                          <Button size="sm" variant="outline" disabled={!ready || retry.isPending} onClick={() => retry.mutate(p.id)}>
                            <RotateCcw className="h-3.5 w-3.5" /> {p.portalPermitId ? 'Get PDF' : 'Try again'}
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
        <PaginationBar page={page} setPage={setPage} pageSize={pageSize} setPageSize={setPageSize} totalPages={totalPages} total={total} />
      </div>

      <Dialog open={formOpen} onOpenChange={setFormOpen}>
        <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader><DialogTitle>New APMC permit</DialogTitle></DialogHeader>
          <form id="apmc-form" className="grid gap-4 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); create.mutate(false); }}>
            <div className="space-y-1.5 sm:col-span-2">
              <Label>Purchase order</Label>
              <Combobox options={orderOptions} value={form.purchaseOrderId} onChange={pickOrder} placeholder="Pick an order to fill the details, or type them below" ariaLabel="Purchase order" />
              {picked?.state === 'Andhra Pradesh' && (
                <p className="text-xs text-destructive">This supplier is inside Andhra Pradesh, where a market fee is due. Make that permit on the portal.</p>
              )}
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="apmc-supplier">Supplier</Label>
              <Input id="apmc-supplier" value={form.supplierName} onChange={(e) => set('supplierName', e.target.value)} required />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="apmc-town">Loading town</Label>
              <Input id="apmc-town" value={form.sourceTown} onChange={(e) => set('sourceTown', e.target.value)} placeholder="Challakere" required />
            </div>
            <div className="space-y-1.5">
              <Label>State</Label>
              <Combobox options={(sources?.states ?? []).map((s) => ({ value: s, label: s }))} value={form.sourceState} onChange={(v) => set('sourceState', v)} placeholder="Pick the state" ariaLabel="State" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="apmc-vehicle">Vehicle number</Label>
              <Input id="apmc-vehicle" value={form.vehicleNumber} onChange={(e) => set('vehicleNumber', e.target.value.toUpperCase())} placeholder="AP39UX9108" className="font-mono" required />
            </div>
            <div className="space-y-1.5">
              <Label>Vehicle type</Label>
              <Combobox options={(sources?.vehicleTypes ?? []).map((t) => ({ value: t.code, label: t.label }))} value={form.vehicleType} onChange={(v) => set('vehicleType', v)} ariaLabel="Vehicle type" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="apmc-weight">Loaded weight (kg)</Label>
              <Input id="apmc-weight" type="number" inputMode="numeric" min={1} step={1} value={form.weightKg} onChange={(e) => set('weightKg', e.target.value)} required />
              <p className="text-xs text-muted-foreground">
                {picked && weight === picked.weightKg ? 'This is the order weight. Change it to the actual loaded weight.' : weight ? `${(weight / 100).toLocaleString('en-IN')} quintals on the permit` : 'From the loading slip'}
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="apmc-rate">Rate per kg</Label>
              <Input id="apmc-rate" type="number" inputMode="decimal" min={0.01} step={0.01} value={form.ratePerKg} onChange={(e) => set('ratePerKg', e.target.value)} required />
              <p className="text-xs text-muted-foreground">{rate ? `${rupees(rate * 100)} per quintal${weight ? `, total ${rupees(rate * weight)}` : ''}` : 'As on the supplier’s bill'}</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="apmc-driver">Driver or transporter</Label>
              <Input id="apmc-driver" value={form.transporterName} onChange={(e) => set('transporterName', e.target.value)} required />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="apmc-mobile">Mobile</Label>
              <Input id="apmc-mobile" type="tel" inputMode="tel" value={form.transporterMobile} onChange={(e) => set('transporterMobile', e.target.value)} required />
            </div>
            <div className="space-y-1.5">
              <Label>Unloading at</Label>
              <Combobox options={VILLAGES} value={form.destinationVillage} onChange={(v) => set('destinationVillage', v)} ariaLabel="Unloading at" />
            </div>
          </form>
          <DialogFooter>
            <Button variant="outline" onClick={() => setFormOpen(false)}>Close</Button>
            <Button type="submit" form="apmc-form" disabled={create.isPending || !form.sourceState}>
              {create.isPending && <Loader2 className="h-4 w-4 animate-spin" />} Generate permit
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

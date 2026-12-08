import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AlertTriangle, BellRing, BookOpen, CalendarCheck, CheckCircle2, CircleHelp, Clock, FileWarning, Plus, RefreshCw, Scale, Trash2 } from 'lucide-react';
import { api, getErrorMessage } from '@/lib/api';
import { rupees as rupeesRaw, shortDate } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Explainer } from './GstHubTabs';

const rupees = (v: number | string | null | undefined) => rupeesRaw(Math.round(Number(v) || 0));
type Heads = { igst: number; cgst: number; sgst: number };
const sum = (h: Heads | null | undefined) => (h ? h.igst + h.cgst + h.sgst : 0);

/** GST tracking in the ERP starts with FY 2026-27. */
const FIRST_FY_START = 2026;
export function fyOptions(): string[] {
  const d = new Date();
  const cur = d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1;
  const out: string[] = [];
  for (let y = cur; y >= FIRST_FY_START; y--) out.push(`${y}-${String((y + 1) % 100).padStart(2, '0')}`);
  return out;
}

export function FySelect({ id, fy, setFy }: { id: string; fy: string; setFy: (v: string) => void }) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="text-sm font-medium">Financial year</label>
      <select id={id} value={fy} onChange={(e) => setFy(e.target.value)} className="block h-9 rounded-md border bg-background px-3 text-sm">
        {fyOptions().map((f) => <option key={f} value={f}>{f}</option>)}
      </select>
    </div>
  );
}

const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const dayMonth = (iso: string) => new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });

// ── Calendar & notices ──────────────────────────────────────────────────────

type ReturnKind = 'GSTR1' | 'GSTR3B';
type Cell = { due: string; state: 'FILED' | 'FILED_LATE' | 'NOT_DUE' | 'UNCONFIRMED'; filedOn: string | null; arn: string | null; source: string | null; daysLate: number; lateFee: number };
type Month = { period: string; label: string; gstr1: Cell; gstr3b: Cell; cash: number; liability: number; paid: 'PAID' | 'NOTHING_DUE' | 'UNPAID' | 'NOT_DUE' | 'IN_PROGRESS'; interest: number };
type Risk = { key: string; severity: 'HIGH' | 'MEDIUM' | 'LOW'; form: string; period: string | null; title: string; detail: string; action: string };
type Notice = {
  id: string;
  formType: string;
  refNo: string | null;
  issuedOn: string;
  replyBy: string | null;
  period: string | null;
  amount: string | null;
  description: string;
  status: 'OPEN' | 'REPLIED' | 'CLOSED';
  repliedOn: string | null;
  replyRef: string | null;
};
type Compliance = {
  fy: string;
  months: Month[];
  meter: { lateFee: number; interest: number; total: number; returns: number };
  risks: Risk[];
  notices: Notice[];
  session: { active: boolean; mode: 'SANDBOX' | 'LIVE' };
  trackerAt: string | null;
  turnover: number;
};

const NOTICE_FORMS = ['GSTR-3A', 'ASMT-10', 'DRC-01', 'DRC-01A', 'DRC-01B', 'DRC-01C', 'REG-03', 'REG-17', 'ADT-01', 'OTHER'];
const RETURN_NAME: Record<ReturnKind, string> = { GSTR1: 'GSTR-1', GSTR3B: 'GSTR-3B' };
const SOURCE_NAME: Record<string, string> = { PORTAL: 'from the portal', APPROVAL: 'from the 3B approval', MANUAL: 'marked by hand' };
const SEVERITY_TONE: Record<Risk['severity'], string> = {
  HIGH: 'border-rose-300 bg-rose-50/70 dark:bg-rose-950/20',
  MEDIUM: 'border-amber-300 bg-amber-50/70 dark:bg-amber-950/20',
  LOW: 'border-border bg-muted/30',
};

export function CalendarTab() {
  const qc = useQueryClient();
  const [fy, setFy] = useState(fyOptions()[0]);
  const [editing, setEditing] = useState<{ rt: ReturnKind; month: Month } | null>(null);
  const [noticeOpen, setNoticeOpen] = useState(false);
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['gst-hub', 'compliance', fy],
    queryFn: () => api<Compliance>(`/gst-hub/compliance?fy=${fy}`, { timeoutMs: 120_000 }),
  });
  const invalidate = () => void qc.invalidateQueries({ queryKey: ['gst-hub'] });
  const onErr = (e: unknown) => toast.error(getErrorMessage(e));

  const track = useMutation({
    mutationFn: () => api<{ saved: boolean; filings: unknown[] }>('/gst-hub/compliance/track', { method: 'POST', body: { fy }, timeoutMs: 60_000 }),
    onSuccess: (r) => {
      toast.success(r.saved ? `${r.filings.length} filing(s) found on the portal and marked.` : `Sandbox answered with ${r.filings.length} filing(s) (not saved: TaxPro test GSTIN).`);
      invalidate();
    },
    onError: onErr,
  });
  const bulk = useMutation({
    mutationFn: (items: { returnType: ReturnKind; period: string }[]) => api<{ marked: number }>('/gst-hub/filing/bulk', { method: 'POST', body: { items } }),
    onSuccess: (r) => {
      toast.success(`${r.marked} return(s) marked as filed on time.`);
      invalidate();
    },
    onError: onErr,
  });

  if (isLoading) return <div className="p-8 text-center text-sm text-muted-foreground">Building the filing calendar…</div>;
  if (isError || !data) return <div className="rounded-lg border border-dashed p-8 text-center text-sm">{getErrorMessage(error)}</div>;

  const open = data.months.flatMap((m) => (['GSTR1', 'GSTR3B'] as const).filter((rt) => m[rt === 'GSTR1' ? 'gstr1' : 'gstr3b'].state === 'UNCONFIRMED').map((rt) => ({ returnType: rt, period: m.period })));
  const markAllOnTime = () => {
    if (!open.length) return;
    const ok = window.confirm(
      `Mark ${open.length} return(s) as filed on or before their due date?\n\nOnly do this if they really were filed on time; a return filed late should be marked with its real date (click it in the calendar).`,
    );
    if (ok) bulk.mutate(open);
  };

  return (
    <div className="space-y-6">
      <Explainer>
        Every month RVP files two returns: <b>GSTR-1</b> (sales, due the <b>11th</b>) and <b>GSTR-3B</b> (summary + tax payment, due the <b>20th</b>). A late
        return costs a late fee of ₹50 a day per return and 18% a year interest on the tax, and 15 days late the portal sends a <b>GSTR-3A</b> notice. The ERP
        cannot see the portal by itself, so a return counts as filed once it is marked: from the portal's return tracker, from a 3B approval marked filed, or by
        clicking it below.
      </Explainer>

      <div className="flex flex-wrap items-end gap-3">
        <FySelect id="cal-fy" fy={fy} setFy={setFy} />
        <Button variant="outline" onClick={() => track.mutate()} disabled={track.isPending}>
          <RefreshCw className={`h-4 w-4 ${track.isPending ? 'animate-spin' : ''}`} /> Check filings on portal (1 credit)
        </Button>
        {open.length > 0 && (
          <Button variant="outline" onClick={markAllOnTime} disabled={bulk.isPending}>
            <CheckCircle2 className="h-4 w-4" /> Mark {open.length} open return(s) as filed on time
          </Button>
        )}
        {data.trackerAt && <span className="text-xs text-muted-foreground">Portal tracker read {shortDate(data.trackerAt)}</span>}
      </div>

      <MeterCard data={data} />

      <div className="space-y-3 rounded-xl border p-5">
        <h3 className="flex items-center gap-2 font-semibold"><CalendarCheck className="h-4 w-4" /> Filing calendar {data.fy}</h3>
        {data.months.length === 0 ? (
          <div className="text-sm text-muted-foreground">No return months in this year yet.</div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-6">
            {data.months.map((m) => (
              <div key={m.period} className="space-y-2 rounded-lg border p-3">
                <div className="flex items-baseline justify-between">
                  <span className="font-semibold">{m.label}</span>
                  {m.liability > 0 && <span className="text-xs text-muted-foreground">tax {rupees(m.liability)}</span>}
                </div>
                <ReturnChip rt="GSTR1" cell={m.gstr1} onClick={() => setEditing({ rt: 'GSTR1', month: m })} />
                <ReturnChip rt="GSTR3B" cell={m.gstr3b} onClick={() => setEditing({ rt: 'GSTR3B', month: m })} />
                <PaidChip m={m} />
              </div>
            ))}
          </div>
        )}
      </div>

      <RisksCard risks={data.risks} />

      <NoticesCard notices={data.notices} onAdd={() => setNoticeOpen(true)} />

      {editing && <FilingDialog fy={fy} rt={editing.rt} month={editing.month} onClose={() => setEditing(null)} />}
      {noticeOpen && <NoticeDialog onClose={() => setNoticeOpen(false)} />}
    </div>
  );
}

function MeterCard({ data }: { data: Compliance }) {
  const m = data.meter;
  if (m.total <= 0) {
    return (
      <div className="flex items-center gap-3 rounded-xl border border-emerald-300 bg-emerald-50/60 p-5 dark:bg-emerald-950/20">
        <CheckCircle2 className="h-6 w-6 text-emerald-600" />
        <div>
          <div className="font-semibold">Nothing overdue</div>
          <div className="text-sm text-muted-foreground">Every return past its due date is marked filed.</div>
        </div>
      </div>
    );
  }
  return (
    <div className="rounded-xl border border-rose-300 bg-rose-50/60 p-5 dark:bg-rose-950/20">
      <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Running late cost, if these {m.returns} return(s) are really unfiled</div>
      <div className="mt-1 text-4xl font-bold text-rose-700">{rupees(m.total)}</div>
      <div className="mt-1 text-sm text-muted-foreground">
        Late fee {rupees(m.lateFee)} + interest {rupees(m.interest)}. It grows every day. If they are already filed, mark them so the ERP knows.
      </div>
    </div>
  );
}

function ReturnChip({ rt, cell, onClick }: { rt: ReturnKind; cell: Cell; onClick: () => void }) {
  const look = {
    FILED: { tone: 'bg-emerald-600/12 text-emerald-800 dark:text-emerald-300', icon: <CheckCircle2 className="h-3.5 w-3.5" />, text: cell.filedOn ? `filed ${dayMonth(cell.filedOn)}` : 'filed' },
    FILED_LATE: { tone: 'bg-amber-500/15 text-amber-800 dark:text-amber-300', icon: <CheckCircle2 className="h-3.5 w-3.5" />, text: `filed ${cell.daysLate}d late` },
    NOT_DUE: { tone: 'bg-muted text-muted-foreground', icon: <Clock className="h-3.5 w-3.5" />, text: `due ${dayMonth(cell.due)}` },
    UNCONFIRMED: { tone: 'bg-rose-600/12 text-rose-700 dark:text-rose-300', icon: <CircleHelp className="h-3.5 w-3.5" />, text: `not marked · ${cell.daysLate}d` },
  }[cell.state];
  return (
    <button
      type="button"
      onClick={onClick}
      title={cell.state === 'UNCONFIRMED' ? `Due ${shortDate(cell.due)}. Late fee so far ${rupees(cell.lateFee)}. Click to mark filed.` : 'Click to change'}
      className={`flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-xs font-medium transition hover:ring-1 hover:ring-primary/40 ${look.tone}`}
    >
      {look.icon}
      <span className="w-14 shrink-0">{RETURN_NAME[rt]}</span>
      <span className="truncate">{look.text}</span>
    </button>
  );
}

function PaidChip({ m }: { m: Month }) {
  const look = {
    PAID: { tone: 'text-emerald-700 dark:text-emerald-300', text: m.cash > 0 ? `paid · ${rupees(m.cash)} cash` : 'paid by credit' },
    NOTHING_DUE: { tone: 'text-emerald-700 dark:text-emerald-300', text: 'no cash due (credit covers it)' },
    UNPAID: { tone: 'font-semibold text-rose-700 dark:text-rose-300', text: `${rupees(m.cash)} cash not confirmed paid` },
    NOT_DUE: { tone: 'text-muted-foreground', text: `${rupees(m.cash)} cash due by the 20th` },
    IN_PROGRESS: { tone: 'text-muted-foreground', text: 'month still running' },
  }[m.paid];
  return <div className={`px-2 text-xs ${look.tone}`}>{look.text}</div>;
}

function FilingDialog({ fy, rt, month, onClose }: { fy: string; rt: ReturnKind; month: Month; onClose: () => void }) {
  const qc = useQueryClient();
  const cell = rt === 'GSTR1' ? month.gstr1 : month.gstr3b;
  const [filedOn, setFiledOn] = useState(cell.filedOn ? ymd(new Date(cell.filedOn)) : ymd(new Date()));
  const [arn, setArn] = useState(cell.arn ?? '');
  const done = () => {
    void qc.invalidateQueries({ queryKey: ['gst-hub', 'compliance', fy] });
    onClose();
  };
  const save = useMutation({
    mutationFn: () => api('/gst-hub/filing', { method: 'POST', body: { returnType: rt, period: month.period, filedOn, arn } }),
    onSuccess: () => {
      toast.success(`${RETURN_NAME[rt]} ${month.label} marked filed.`);
      done();
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  const clear = useMutation({
    mutationFn: () => api(`/gst-hub/filing/${rt}/${month.period}`, { method: 'DELETE' }),
    onSuccess: () => {
      toast.success('Filed mark removed.');
      done();
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{RETURN_NAME[rt]} for {month.label}</DialogTitle>
          <DialogDescription>
            Due {shortDate(cell.due)}.{' '}
            {cell.filedOn ? `Marked filed on ${shortDate(cell.filedOn)} (${SOURCE_NAME[cell.source ?? ''] ?? cell.source}).` : 'Not marked filed yet.'}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <label htmlFor="filed-on" className="text-sm font-medium">Filed on</label>
            <Input id="filed-on" type="date" value={filedOn} max={ymd(new Date())} onChange={(e) => setFiledOn(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="filed-arn" className="text-sm font-medium">ARN (acknowledgement number, optional)</label>
            <Input id="filed-arn" value={arn} onChange={(e) => setArn(e.target.value)} placeholder="AA3712260123456" />
          </div>
        </div>
        <DialogFooter className="gap-2 sm:justify-between">
          {cell.filedOn ? (
            <Button variant="ghost" onClick={() => clear.mutate()} disabled={clear.isPending}>Remove mark</Button>
          ) : <span />}
          <Button onClick={() => save.mutate()} disabled={save.isPending || !filedOn}>Mark filed</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const RISKS_SHOWN = 4;

function RisksCard({ risks }: { risks: Risk[] }) {
  const [all, setAll] = useState(false);
  const shown = all ? risks : risks.slice(0, RISKS_SHOWN);
  return (
    <div className="space-y-3 rounded-xl border p-5">
      <h3 className="flex items-center gap-2 font-semibold"><BellRing className="h-4 w-4" /> Notice alarms</h3>
      <p className="text-xs text-muted-foreground">
        The portal does not let software read RVP's notices, so these are the situations that make the portal send one automatically: a return not filed
        (GSTR-3A), 3B tax lower than GSTR-1 (DRC-01B), 3B credit higher than 2B (DRC-01C), plus reply dates of notices logged below.
      </p>
      {risks.length === 0 ? (
        <div className="flex items-center gap-2 text-sm text-emerald-700"><CheckCircle2 className="h-4 w-4" /> No alarms.</div>
      ) : (
        <div className="space-y-2">
          {shown.map((r) => (
            <div key={r.key} className={`rounded-lg border p-3 ${SEVERITY_TONE[r.severity]}`}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-[11px] font-semibold">{r.form}</span>
                <span className="font-medium">{r.title}</span>
              </div>
              <div className="mt-1 text-sm text-muted-foreground">{r.detail}</div>
              <div className="mt-1 text-sm"><b>What to do:</b> {r.action}</div>
            </div>
          ))}
          {risks.length > RISKS_SHOWN && (
            <Button variant="ghost" size="sm" onClick={() => setAll((v) => !v)}>
              {all ? 'Show fewer' : `Show all ${risks.length} alarms`}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

function NoticesCard({ notices, onAdd }: { notices: Notice[]; onAdd: () => void }) {
  const qc = useQueryClient();
  const invalidate = () => void qc.invalidateQueries({ queryKey: ['gst-hub', 'compliance'] });
  const patch = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) => api(`/gst-hub/notices/${id}`, { method: 'PATCH', body }),
    onSuccess: invalidate,
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/gst-hub/notices/${id}`, { method: 'DELETE' }),
    onSuccess: invalidate,
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  return (
    <div className="space-y-3 rounded-xl border p-5">
      <div className="flex items-center justify-between gap-3">
        <h3 className="flex items-center gap-2 font-semibold"><FileWarning className="h-4 w-4" /> Notices received</h3>
        <Button size="sm" onClick={onAdd}><Plus className="h-4 w-4" /> Log a notice</Button>
      </div>
      {notices.length === 0 ? (
        <div className="text-sm text-muted-foreground">
          No notices logged. When one arrives (by email, SMS or on the portal under Services → User Services → View Notices and Orders), log it here and the Hub reminds you before the reply date.
        </div>
      ) : (
        <div className="overflow-x-auto rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Form</TableHead>
                <TableHead>About</TableHead>
                <TableHead>Issued</TableHead>
                <TableHead>Reply by</TableHead>
                <TableHead className="text-right">Amount</TableHead>
                <TableHead>Status</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {notices.map((n) => {
                const overdue = n.status === 'OPEN' && n.replyBy && new Date(n.replyBy) < new Date(new Date().toDateString());
                return (
                  <TableRow key={n.id}>
                    <TableCell className="whitespace-nowrap font-mono text-xs font-semibold">
                      {n.formType}
                      {n.refNo && <div className="font-normal text-muted-foreground">{n.refNo}</div>}
                    </TableCell>
                    <TableCell className="max-w-md text-sm">
                      {n.description}
                      {n.period && <span className="text-muted-foreground"> · {n.period}</span>}
                    </TableCell>
                    <TableCell className="whitespace-nowrap">{shortDate(n.issuedOn)}</TableCell>
                    <TableCell className={`whitespace-nowrap ${overdue ? 'font-semibold text-rose-700' : ''}`}>{n.replyBy ? shortDate(n.replyBy) : '-'}</TableCell>
                    <TableCell className="text-right whitespace-nowrap">{n.amount ? rupees(n.amount) : '-'}</TableCell>
                    <TableCell className="whitespace-nowrap text-xs">
                      {n.status === 'OPEN' ? <span className="font-semibold text-amber-700">Open</span> : n.status === 'REPLIED' ? `Replied ${n.repliedOn ? shortDate(n.repliedOn) : ''}` : 'Closed'}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-right">
                      {n.status === 'OPEN' && <Button size="sm" variant="outline" onClick={() => patch.mutate({ id: n.id, body: { status: 'REPLIED' } })}>Replied</Button>}
                      {n.status === 'REPLIED' && <Button size="sm" variant="outline" onClick={() => patch.mutate({ id: n.id, body: { status: 'CLOSED' } })}>Close</Button>}
                      {n.status !== 'OPEN' && <Button size="sm" variant="ghost" onClick={() => patch.mutate({ id: n.id, body: { status: 'OPEN' } })}>Reopen</Button>}
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label="Delete notice"
                        onClick={() => window.confirm(`Delete the ${n.formType} notice from the register?`) && remove.mutate(n.id)}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}

function NoticeDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const [form, setForm] = useState({ formType: 'ASMT-10', refNo: '', issuedOn: ymd(new Date()), replyBy: '', period: '', amount: '', description: '' });
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const save = useMutation({
    mutationFn: () => api('/gst-hub/notices', { method: 'POST', body: { ...form, replyBy: form.replyBy || null, amount: form.amount || null } }),
    onSuccess: () => {
      toast.success('Notice logged.');
      void qc.invalidateQueries({ queryKey: ['gst-hub', 'compliance'] });
      onClose();
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Log a GST notice</DialogTitle>
          <DialogDescription>Copy the details from the notice. The reply date drives the reminders.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label htmlFor="n-form" className="text-sm font-medium">Form</label>
            <select id="n-form" value={form.formType} onChange={set('formType')} className="block h-9 w-full rounded-md border bg-background px-3 text-sm">
              {NOTICE_FORMS.map((f) => <option key={f} value={f}>{f === 'OTHER' ? 'Other' : f}</option>)}
            </select>
          </div>
          <div className="space-y-1.5">
            <label htmlFor="n-ref" className="text-sm font-medium">Reference number</label>
            <Input id="n-ref" value={form.refNo} onChange={set('refNo')} />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="n-issued" className="text-sm font-medium">Issued on</label>
            <Input id="n-issued" type="date" value={form.issuedOn} onChange={set('issuedOn')} />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="n-reply" className="text-sm font-medium">Reply by</label>
            <Input id="n-reply" type="date" value={form.replyBy} onChange={set('replyBy')} />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="n-period" className="text-sm font-medium">Tax period it is about</label>
            <Input id="n-period" value={form.period} onChange={set('period')} placeholder="e.g. Nov 2026 or 2026-27" />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="n-amount" className="text-sm font-medium">Amount demanded (₹, optional)</label>
            <Input id="n-amount" type="number" min="0" value={form.amount} onChange={set('amount')} />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <label htmlFor="n-desc" className="text-sm font-medium">What it is about</label>
            <textarea id="n-desc" value={form.description} onChange={set('description')} rows={3} className="block w-full rounded-md border bg-background px-3 py-2 text-sm" />
          </div>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button onClick={() => save.mutate()} disabled={save.isPending || !form.description.trim() || !form.issuedOn}>Save notice</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── Portal vs books ─────────────────────────────────────────────────────────

type LedgerRow = {
  period: string;
  label: string;
  tax: { books: number; report: number; portal: number | null };
  credit: { books: number; report: number; portal: number | null };
  paid: { booksCash: number; booksCredit: number; portalCash: number | null; portalCredit: number | null; deposited: number | null };
};
type LedgerCheck = {
  fy: string;
  rows: LedgerRow[];
  books: { payable: { code: string; name: string | null; balance: number }; itc: { code: string; name: string | null; balance: number } };
  portal: { at: { cash: string | null; itc: string | null; tax: string | null }; cashClosing: Heads | null; itcClosing: Heads | null; taxClosing: Heads | null };
  findings: string[];
};

export function LedgersTab({ sessionActive, goSettings }: { sessionActive: boolean; goSettings: () => void }) {
  const qc = useQueryClient();
  const [fy, setFy] = useState(fyOptions()[0]);
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['gst-hub', 'ledgers', fy],
    queryFn: () => api<LedgerCheck>(`/gst-hub/ledgers?fy=${fy}`, { timeoutMs: 120_000 }),
  });
  const sync = useMutation({
    mutationFn: () =>
      api<{ saved: boolean; cash: { error?: string }; itc: { error?: string }; tax: { error?: string } }>('/gst-hub/ledgers/sync', { method: 'POST', body: { fy }, timeoutMs: 120_000 }),
    onSuccess: (r) => {
      const errs = (['cash', 'itc', 'tax'] as const).filter((k) => r[k]?.error).map((k) => `${k.toUpperCase()}: ${r[k].error}`);
      if (errs.length) toast.warning(`GST portal: ${errs.join(' · ')}`);
      else toast.success(r.saved ? 'Portal ledgers downloaded.' : 'Sandbox test worked (not saved: TaxPro test GSTIN).');
      void qc.invalidateQueries({ queryKey: ['gst-hub', 'ledgers'] });
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  if (isLoading) return <div className="p-8 text-center text-sm text-muted-foreground">Reading the GST accounts…</div>;
  if (isError || !data) return <div className="rounded-lg border border-dashed p-8 text-center text-sm">{getErrorMessage(error)}</div>;

  const off = (a: number, b: number | null) => b !== null && Math.abs(a - b) > 100;
  const hasPortal = !!(data.portal.at.cash || data.portal.at.itc || data.portal.at.tax);

  return (
    <div className="space-y-6">
      <Explainer>
        The GST portal keeps three ledgers for RVP: the <b>liability</b> ledger (tax owed each month), the <b>credit</b> ledger (purchase credit) and the{' '}
        <b>cash</b> ledger (money deposited and used). The ERP keeps its own: account <b>20220</b> for GST payable and <b>12040</b> for input tax credit. At the
        year end both must agree, or the CA has to explain every gap in the annual return. The books side is free; reading the portal ledgers costs 3 credits.
      </Explainer>

      <div className="flex flex-wrap items-end gap-3">
        <FySelect id="led-fy" fy={fy} setFy={setFy} />
        <Button variant="outline" onClick={() => sync.mutate()} disabled={sync.isPending || !sessionActive}>
          <RefreshCw className={`h-4 w-4 ${sync.isPending ? 'animate-spin' : ''}`} /> Read portal ledgers (3 credits)
        </Button>
        {!sessionActive && (
          <span className="text-sm text-muted-foreground">
            Needs a portal login: <button className="text-primary hover:underline" onClick={goSettings}>Login & Settings</button>.
          </span>
        )}
      </div>

      {data.findings.length > 0 && (
        <div className="space-y-2 rounded-xl border border-amber-300 bg-amber-50/60 p-5 dark:bg-amber-950/20">
          <h3 className="flex items-center gap-2 font-semibold"><AlertTriangle className="h-4 w-4 text-amber-600" /> What doesn't match</h3>
          <ul className="space-y-2 text-sm">
            {data.findings.map((f) => <li key={f}>• {f}</li>)}
          </ul>
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Stat icon={<BookOpen className="h-4 w-4" />} label={`Books: ${data.books.payable.code} ${data.books.payable.name ?? ''}`} value={rupees(data.books.payable.balance)} sub="GST payable as the books see it" />
        <Stat icon={<BookOpen className="h-4 w-4" />} label={`Books: ${data.books.itc.code} ${data.books.itc.name ?? ''}`} value={rupees(data.books.itc.balance)} sub="Input credit as the books see it" />
        <Stat icon={<Scale className="h-4 w-4" />} label="Portal: credit ledger balance" value={data.portal.itcClosing ? rupees(sum(data.portal.itcClosing)) : '-'} sub={data.portal.at.itc ? `read ${shortDate(data.portal.at.itc)}` : 'not read yet'} />
        <Stat icon={<Scale className="h-4 w-4" />} label="Portal: cash ledger balance" value={data.portal.cashClosing ? rupees(sum(data.portal.cashClosing)) : '-'} sub={data.portal.at.cash ? `read ${shortDate(data.portal.at.cash)}` : 'not read yet'} />
      </div>

      <div className="space-y-3 rounded-xl border p-5">
        <h3 className="font-semibold">Month by month</h3>
        <p className="text-xs text-muted-foreground">
          "Accounts" = journal entries in 20220 / 12040. "GST report" = Reports → Taxes (what the 3B tab uses). Red = more than ₹100 apart.
          {!hasPortal && ' Portal columns fill in after "Read portal ledgers".'}
        </p>
        <div className="overflow-x-auto rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead rowSpan={2}>Month</TableHead>
                <TableHead colSpan={3} className="border-l text-center">Tax on sales</TableHead>
                <TableHead colSpan={3} className="border-l text-center">Purchase credit</TableHead>
                <TableHead colSpan={3} className="border-l text-center">Tax paid (portal)</TableHead>
              </TableRow>
              <TableRow>
                {['Accounts', 'GST report', 'Portal', 'Accounts', 'GST report', 'Portal'].map((h, i) => (
                  <TableHead key={i} className={`text-right ${i % 3 === 0 ? 'border-l' : ''}`}>{h}</TableHead>
                ))}
                <TableHead className="border-l text-right">By credit</TableHead>
                <TableHead className="text-right">In cash</TableHead>
                <TableHead className="text-right">Deposited</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.rows.map((r) => (
                <TableRow key={r.period}>
                  <TableCell className="whitespace-nowrap font-medium">{r.label}</TableCell>
                  <Num v={r.tax.books} bad={off(r.tax.books, r.tax.report)} border />
                  <Num v={r.tax.report} />
                  <Num v={r.tax.portal} bad={off(r.tax.report, r.tax.portal)} />
                  <Num v={r.credit.books} bad={off(r.credit.books, r.credit.report)} border />
                  <Num v={r.credit.report} />
                  <Num v={r.credit.portal} bad={off(r.credit.report, r.credit.portal)} />
                  <Num v={r.paid.portalCredit} border />
                  <Num v={r.paid.portalCash} />
                  <Num v={r.paid.deposited} />
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </div>
    </div>
  );
}

function Stat({ icon, label, value, sub }: { icon: React.ReactNode; label: string; value: string; sub: string }) {
  return (
    <div className="rounded-xl border p-4">
      <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">{icon} <span className="truncate">{label}</span></div>
      <div className="mt-1 text-2xl font-bold">{value}</div>
      <div className="text-xs text-muted-foreground">{sub}</div>
    </div>
  );
}

function Num({ v, bad, border }: { v: number | null; bad?: boolean; border?: boolean }) {
  return (
    <TableCell className={`text-right whitespace-nowrap ${border ? 'border-l' : ''} ${bad ? 'font-semibold text-rose-600' : ''} ${v === null ? 'text-muted-foreground' : ''}`}>
      {v === null ? '-' : rupees(v)}
    </TableCell>
  );
}

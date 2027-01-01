import { useMemo, useState } from 'react';
import { StatCard } from '@/components/StatCard';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { RefreshCw, Search as SearchIcon, ShieldCheck, Check } from 'lucide-react';
import { WhatsAppIcon } from '@/components/icons/WhatsAppIcon';
import { api, getErrorMessage } from '@/lib/api';
import { rupees as rupeesRaw, shortDate } from '@/lib/format';

/** GST Hub shows whole rupees: paise add noise to tax figures read at a glance. */
const rupees = (v: number | string) => rupeesRaw(Math.round(Number(v) || 0));
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import Gstr2bReconciliation from '@/pages/Reports/Gstr2bReconciliation';
import { Gstr2bTagPicker } from '@/components/gst/Gstr2bTagPicker';
import {
  FLAG_LABEL,
  STATUS_LABEL,
  STATUS_TONE,
  periodLabel,
  type BillStatus,
  type GstBill,
  type Summary,
  type Unbooked,
} from './types';

type BillsResp = { bills: GstBill[]; unbooked: Unbooked[]; summary: Summary };

export function useBills() {
  return useQuery({ queryKey: ['gst-hub', 'bills'], queryFn: () => api<BillsResp>('/gst-hub/bills'), staleTime: 30_000 });
}

export function StatusPill({ s }: { s: BillStatus }) {
  return <span className={`inline-block whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-semibold ${STATUS_TONE[s]}`}>{STATUS_LABEL[s]}</span>;
}

export function Explainer({ children }: { children: React.ReactNode }) {
  return <div className="rounded-2xl border bg-muted/40 px-4 py-3 text-sm text-muted-foreground leading-relaxed">{children}</div>;
}

function Empty({ children }: { children: React.ReactNode }) {
  return <div className="rounded-2xl border border-dashed bg-card/50 p-8 text-center text-sm text-muted-foreground">{children}</div>;
}

function Loading() {
  return <div className="p-8 text-center text-sm text-muted-foreground">Loading…</div>;
}

const waLink = (phone: string | null, text: string) => {
  const digits = String(phone || '').replace(/\D/g, '');
  const num = digits.length === 10 ? `91${digits}` : digits;
  return `https://wa.me/${num}?text=${encodeURIComponent(text)}`;
};

// ── Inline GSTIN editor (most suppliers have none saved) ────────────────────

const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

export function GstinEditor({ partyId, current }: { partyId: string; current: string | null }) {
  const qc = useQueryClient();
  const [val, setVal] = useState(current ?? '');
  const clean = val.trim().toUpperCase();
  const save = useMutation({
    mutationFn: () => api(`/parties/${partyId}`, { method: 'PUT', body: { gstin: clean } }),
    onSuccess: () => {
      toast.success('GSTIN saved');
      void qc.invalidateQueries({ queryKey: ['gst-hub'] });
      void qc.invalidateQueries({ queryKey: ['parties'] });
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  const valid = GSTIN_RE.test(clean);
  return (
    <div className="flex items-center gap-1.5">
      <Input
        value={val}
        onChange={(e) => setVal(e.target.value)}
        placeholder="15-character GSTIN"
        className="h-8 w-44 font-mono text-xs uppercase"
        aria-label="Supplier GSTIN"
      />
      <Button size="sm" variant="outline" disabled={!valid || save.isPending || clean === (current ?? '')} onClick={() => save.mutate()}>
        <Check className="h-3.5 w-3.5" /> Save
      </Button>
    </div>
  );
}

// ── 2B check: every GST bill with its filing status ─────────────────────────

const FILTERS: Array<{ key: 'ALL' | BillStatus | 'PROBLEM'; label: string }> = [
  { key: 'PROBLEM', label: 'Needs action' },
  { key: 'ALL', label: 'All' },
  { key: 'FILED', label: 'In 2B' },
  { key: 'MISSING', label: 'Missing' },
  { key: 'NOT_DUE', label: 'Not due yet' },
  { key: 'NOT_CHECKED', label: 'Not checked' },
  { key: 'NO_GSTIN', label: 'No GSTIN' },
];

export function BillsTab() {
  const { data, isLoading } = useBills();
  const [filter, setFilter] = useState<(typeof FILTERS)[number]['key']>('PROBLEM');
  const [q, setQ] = useState('');
  const [showOld, setShowOld] = useState(false);
  const rows = useMemo(() => {
    const all = data?.bills ?? [];
    const needle = q.trim().toLowerCase();
    return all
      .filter((b) => {
        if (filter === 'ALL') return true;
        if (filter === 'PROBLEM') return ['MISSING', 'IN_2A_NOT_FILED', 'NO_GSTIN'].includes(b.status) || b.flags.length > 0;
        if (filter === 'FILED') return b.status === 'FILED' || b.status === 'FILED_2A';
        if (filter === 'MISSING') return b.status === 'MISSING' || b.status === 'IN_2A_NOT_FILED';
        return b.status === filter;
      })
      .filter((b) => !needle || `${b.partyName} ${b.invoiceNumber} ${b.poNumber ?? ''}`.toLowerCase().includes(needle))
      .sort((a, b) => b.invoiceDate.localeCompare(a.invoiceDate));
  }, [data, filter, q]);
  if (isLoading) return <Loading />;
  return (
    <div className="space-y-4">
      <Explainer>
        Every purchase bill with GST since 1 November 2026 (earlier months are left out), checked against the GSTR-2B and GSTR-2A you've downloaded. <b>In 2B</b> means the supplier
        reported it and you can claim the GST. <b>Missing</b> means their GSTR-1 deadline (the 11th of the next month) has passed and it still isn't
        there. <b>Not checked</b> means no 2B has been downloaded for that month yet.
      </Explainer>
      <div className="flex flex-wrap items-center gap-2">
        {FILTERS.map((f) => (
          <Button key={f.key} size="sm" variant={filter === f.key ? 'default' : 'outline'} onClick={() => setFilter(f.key)}>
            {f.label}
          </Button>
        ))}
        <div className="relative ml-auto">
          <SearchIcon className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Supplier, invoice, PO" className="h-9 w-56 pl-8" />
        </div>
      </div>
      {rows.length === 0 ? (
        <Empty>No bills in this view.</Empty>
      ) : (
        <div className="glass rounded-2xl overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Bill date</TableHead>
                <TableHead>Supplier</TableHead>
                <TableHead>Invoice</TableHead>
                <TableHead className="text-right">Taxable</TableHead>
                <TableHead className="text-right">GST</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Portal says</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.slice(0, 500).map((b) => (
                <TableRow key={b.stockInId}>
                  <TableCell className="whitespace-nowrap">{shortDate(b.invoiceDate)}</TableCell>
                  <TableCell>
                    <div className="font-medium">{b.partyName}</div>
                    <div className="font-mono text-xs text-muted-foreground">{b.partyGstin || 'no GSTIN'}</div>
                  </TableCell>
                  <TableCell className="whitespace-nowrap">
                    {b.invoiceNumber}
                    {b.poNumber && <div className="text-xs text-muted-foreground">{b.poNumber}</div>}
                  </TableCell>
                  <TableCell className="text-right whitespace-nowrap">{rupees(b.taxable)}</TableCell>
                  <TableCell className="text-right whitespace-nowrap font-semibold">{rupees(b.gst)}</TableCell>
                  <TableCell>
                    <StatusPill s={b.status} />
                    {b.flags.map((f) => (
                      <div key={f} className="mt-1 text-xs text-orange-700 dark:text-orange-400">{FLAG_LABEL[f]}</div>
                    ))}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {b.matched ? (
                      <>
                        GSTR-{b.matched.source} {periodLabel(b.matched.period)} · inv {b.matched.invoiceNumber} · GST {rupees(b.matched.gst)}
                      </>
                    ) : b.status === 'NO_GSTIN' ? (
                      <GstinEditor partyId={b.partyId} current={b.partyGstin} />
                    ) : (
                      `GSTR-1 due ${shortDate(b.gstr1Due)}`
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {rows.length > 500 && <p className="text-xs text-muted-foreground">Showing the latest 500 of {rows.length}. Use search to narrow down.</p>}
      <div className="pt-2">
        <Button variant="ghost" size="sm" onClick={() => setShowOld((v) => !v)}>
          {showOld ? 'Hide' : 'Show'} month-by-month reconciliation & free JSON upload
        </Button>
        {showOld && (
          <div className="mt-3 rounded-lg border p-3">
            <p className="mb-3 text-sm text-muted-foreground">
              Free option: download the GSTR-2B JSON from gst.gov.in (Returns → GSTR-2B → Download JSON) and upload it here. It costs 0 TaxPro credits.
            </p>
            <Gstr2bReconciliation />
          </div>
        )}
      </div>
    </div>
  );
}

// ── Supplier chaser ─────────────────────────────────────────────────────────

type ChaserGroup = {
  partyId: string;
  partyName: string;
  phone: string | null;
  gstin: string | null;
  bills: GstBill[];
  gst: number;
  lastReminderAt: string | null;
  reminders: number;
  text: string;
};
type Reminder = { id: string; createdAt: string; partyId: string; invoiceNumber: string; gstAmount: string; channel: string; status: string; error: string | null; sentByName: string | null };

export function ChaserTab() {
  const qc = useQueryClient();
  const { data, isLoading } = useQuery({
    queryKey: ['gst-hub', 'chaser'],
    queryFn: () => api<{ enabled: boolean; intervalDays: number; groups: ChaserGroup[]; history: Reminder[] }>('/gst-hub/chaser'),
  });
  const run = useMutation({
    mutationFn: (partyIds?: string[]) =>
      api<{ results: Array<{ partyName: string; status: string; error?: string }> }>('/gst-hub/chaser/run', {
        method: 'POST',
        body: { partyIds, force: true },
      }),
    onSuccess: (r) => {
      const sent = r.results.filter((x) => x.status === 'SENT').length;
      const skipped = r.results.find((x) => x.status === 'SKIPPED');
      if (sent) toast.success(`Sent ${sent} reminder(s)`);
      else if (skipped) toast.message('The WhatsApp template is not approved yet. Use the "WhatsApp" button to send by hand.');
      else toast.error(r.results[0]?.error || 'Nothing sent');
      void qc.invalidateQueries({ queryKey: ['gst-hub'] });
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  const manual = useMutation({
    mutationFn: (partyId: string) => api('/gst-hub/chaser/manual', { method: 'POST', body: { partyId } }),
    onSuccess: () => {
      toast.success('Marked as reminded');
      void qc.invalidateQueries({ queryKey: ['gst-hub'] });
    },
  });
  const names = new Map((data?.groups ?? []).map((g) => [g.partyId, g.partyName]));
  if (isLoading) return <Loading />;
  return (
    <div className="space-y-4">
      <Explainer>
        Suppliers whose bills are missing from your GSTR-2B. Until they file, you can't claim that GST. Send them a reminder here.{' '}
        {data?.enabled
          ? `Automatic reminders are ON: every Monday, at most once every ${data.intervalDays} days per supplier.`
          : 'Automatic weekly reminders are OFF (turn them on in Settings).'}{' '}
        The automatic WhatsApp template is waiting for Meta approval. Until then, use the green WhatsApp button, which opens WhatsApp with the message already written.
      </Explainer>
      {(data?.groups.length ?? 0) === 0 ? (
        <Empty>No supplier has a missing bill right now.</Empty>
      ) : (
        <div className="grid gap-3 lg:grid-cols-2">
          {data!.groups.map((g) => (
            <div key={g.partyId} className="glass rounded-2xl p-4 space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-semibold">{g.partyName}</div>
                  <div className="text-xs text-muted-foreground">
                    {g.phone || 'no phone'} · {g.bills.length} bill(s) · reminded {g.reminders}×
                    {g.lastReminderAt ? `, last ${shortDate(g.lastReminderAt)}` : ''}
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-lg font-bold text-rose-600">{rupees(g.gst)}</div>
                  <div className="text-xs text-muted-foreground">GST at stake</div>
                </div>
              </div>
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-md bg-muted/50 p-3 text-xs">{g.text}</pre>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" asChild className="bg-emerald-600 hover:bg-emerald-700" disabled={!g.phone}>
                  <a href={waLink(g.phone, g.text)} target="_blank" rel="noreferrer" onClick={() => manual.mutate(g.partyId)}>
                    <WhatsAppIcon className="h-4 w-4" /> WhatsApp
                  </a>
                </Button>
                <Button size="sm" variant="outline" disabled={!g.phone || run.isPending} onClick={() => run.mutate([g.partyId])}>
                  <WhatsAppIcon className="h-4 w-4" /> Send by template
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
      {(data?.history.length ?? 0) > 0 && (
        <div className="space-y-2">
          <h3 className="font-semibold">Reminder history</h3>
          <div className="glass rounded-2xl overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>When</TableHead>
                  <TableHead>Supplier</TableHead>
                  <TableHead>Invoice</TableHead>
                  <TableHead>How</TableHead>
                  <TableHead>Result</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data!.history.map((h) => (
                  <TableRow key={h.id}>
                    <TableCell className="whitespace-nowrap">{new Date(h.createdAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}</TableCell>
                    <TableCell>{names.get(h.partyId) ?? '-'}</TableCell>
                    <TableCell>{h.invoiceNumber}</TableCell>
                    <TableCell>{h.channel === 'AUTO' ? 'Template' : 'By hand'}{h.sentByName ? ` · ${h.sentByName}` : ''}</TableCell>
                    <TableCell className={h.status === 'FAILED' ? 'text-rose-600' : ''} title={h.error ?? ''}>{h.status}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      )}
    </div>
  );
}

// ── GST hold-back ───────────────────────────────────────────────────────────

type HoldParty = { partyId: string; partyName: string; heldGst: number; outstanding: number; hold: number; bills: GstBill[] };

export function HoldbackTab() {
  const { data, isLoading } = useQuery({
    queryKey: ['gst-hub', 'holdback', 'all'],
    queryFn: () => api<{ enabled: boolean; mode: string; parties: HoldParty[] }>('/gst-hub/holdback'),
  });
  if (isLoading) return <Loading />;
  return (
    <div className="space-y-4">
      <Explainer>
        When a supplier hasn't reported a bill, you shouldn't pay them the GST part until they do. Otherwise you pay the GST and can't claim it back.
        The hold is the GST on their missing bills, capped at what you still owe them. It shows as a warning on the Payments screen when you pay this
        supplier. It never blocks a payment. {data?.enabled ? '' : <b>Hold-back is switched OFF in Settings.</b>}
      </Explainer>
      {(data?.parties.length ?? 0) === 0 ? (
        <Empty>Nothing on hold. Every checked bill is in your GSTR-2B.</Empty>
      ) : (
        <div className="glass rounded-2xl overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Supplier</TableHead>
                <TableHead>Bills not in 2B</TableHead>
                <TableHead className="text-right">GST on them</TableHead>
                <TableHead className="text-right">You still owe</TableHead>
                <TableHead className="text-right">Hold</TableHead>
                <TableHead className="text-right">Safe to pay now</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data!.parties.map((p) => (
                <TableRow key={p.partyId}>
                  <TableCell className="font-medium">{p.partyName}</TableCell>
                  <TableCell className="text-xs">{p.bills.map((b) => `${b.invoiceNumber} (${shortDate(b.invoiceDate)})`).join(', ')}</TableCell>
                  <TableCell className="text-right whitespace-nowrap">{rupees(p.heldGst)}</TableCell>
                  <TableCell className="text-right whitespace-nowrap">{rupees(p.outstanding)}</TableCell>
                  <TableCell className="text-right whitespace-nowrap font-bold text-rose-600">{rupees(p.hold)}</TableCell>
                  <TableCell className="text-right whitespace-nowrap font-semibold text-emerald-700">{rupees(Math.max(0, p.outstanding - p.hold))}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}

// ── 180-day payment rule ────────────────────────────────────────────────────

export function ItcAgeTab({ warnDays }: { warnDays: number }) {
  const { data, isLoading } = useBills();
  const rows = (data?.bills ?? []).filter((b) => b.ageStatus === 'WARN' || b.ageStatus === 'OVER_180').sort((a, b) => b.ageDays - a.ageDays);
  if (isLoading) return <Loading />;
  return (
    <div className="space-y-4">
      <Explainer>
        GST law: if you don't pay a supplier within <b>180 days</b> of their bill, you have to give back (reverse) the GST credit you took on it. You
        get it back once you pay. This list shows unpaid GST bills older than {warnDays} days. "Unpaid" uses the same oldest-bill-first matching as
        Purchase Dues.
      </Explainer>
      {rows.length === 0 ? (
        <Empty>No unpaid GST bill is near 180 days. All good.</Empty>
      ) : (
        <div className="glass rounded-2xl overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Bill date</TableHead>
                <TableHead>Supplier</TableHead>
                <TableHead>Invoice</TableHead>
                <TableHead className="text-right">Days old</TableHead>
                <TableHead className="text-right">Still unpaid</TableHead>
                <TableHead className="text-right">GST credit at risk</TableHead>
                <TableHead>What to do</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((b) => (
                <TableRow key={b.stockInId}>
                  <TableCell className="whitespace-nowrap">{shortDate(b.invoiceDate)}</TableCell>
                  <TableCell className="font-medium">{b.partyName}</TableCell>
                  <TableCell>{b.invoiceNumber}</TableCell>
                  <TableCell className={`text-right font-semibold ${b.ageStatus === 'OVER_180' ? 'text-rose-600' : 'text-orange-600'}`}>{b.ageDays}</TableCell>
                  <TableCell className="text-right whitespace-nowrap">{rupees(b.unpaid)}</TableCell>
                  <TableCell className="text-right whitespace-nowrap font-bold">{rupees(b.itcAtRisk)}</TableCell>
                  <TableCell className="text-xs">
                    {b.ageStatus === 'OVER_180'
                      ? 'Past 180 days: reverse this credit in GSTR-3B (ask your CA), then pay the supplier.'
                      : `Pay within ${180 - b.ageDays} day(s) to keep the credit.`}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}

// ── Supplier health ─────────────────────────────────────────────────────────

type Supplier = {
  partyId: string;
  partyName: string;
  gstin: string | null;
  bills: number;
  gst: number;
  filed: number;
  late: number;
  missing: number;
  validGstin: boolean;
  score: number | null;
  grade: 'A' | 'B' | 'C' | 'D' | null;
  reasons: string[];
  health: null | {
    registration: string | null;
    legalName: string | null;
    lastGstr1Period: string | null;
    lastGstr3bPeriod: string | null;
    gstr1Filed12: number;
    gstr3bFiled12: number;
    periodsChecked: number;
    checkedAt: string;
  };
};

const GRADE_TONE: Record<string, string> = {
  A: 'bg-emerald-600 text-white',
  B: 'bg-sky-600 text-white',
  C: 'bg-orange-600 text-white',
  D: 'bg-rose-600 text-white',
};

export function SuppliersTab() {
  const qc = useQueryClient();
  const { data, isLoading } = useQuery({ queryKey: ['gst-hub', 'suppliers'], queryFn: () => api<{ suppliers: Supplier[] }>('/gst-hub/suppliers') });
  const check = useMutation({
    mutationFn: (partyId: string) => api(`/gst-hub/suppliers/${partyId}/check`, { method: 'POST' }),
    onSuccess: () => {
      toast.success('Checked on the GST portal');
      void qc.invalidateQueries({ queryKey: ['gst-hub'] });
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  if (isLoading) return <Loading />;
  const list = data?.suppliers ?? [];
  return (
    <div className="space-y-4">
      <Explainer>
        A report card for each GST supplier, worst first. The score uses your own bills (missing or late in 2B) and, after you press <b>Check on portal</b>,
        their registration status and how many GSTR-3B returns they've filed this year. Each portal check costs about 2 TaxPro credits, so check before
        a big PO, not every day. Suppliers with no GSTIN can't be checked at all. Add the GSTIN here.
      </Explainer>
      {list.length === 0 ? (
        <Empty>No GST purchase bills yet.</Empty>
      ) : (
        <div className="glass rounded-2xl overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Grade</TableHead>
                <TableHead>Supplier</TableHead>
                <TableHead className="text-right">Bills</TableHead>
                <TableHead className="text-right">GST</TableHead>
                <TableHead>Portal</TableHead>
                <TableHead>Why</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.map((s) => (
                <TableRow key={s.partyId}>
                  <TableCell>
                    {s.grade ? (
                      <span className={`inline-flex h-8 w-8 items-center justify-center rounded-full font-bold ${GRADE_TONE[s.grade]}`} title={`Score ${s.score}`}>
                        {s.grade}
                      </span>
                    ) : (
                      <span className="text-xs text-muted-foreground">-</span>
                    )}
                  </TableCell>
                  <TableCell>
                    <div className="font-medium">{s.partyName}</div>
                    {s.validGstin ? (
                      <div className="font-mono text-xs text-muted-foreground">{s.gstin}</div>
                    ) : (
                      <div className="mt-1"><GstinEditor partyId={s.partyId} current={s.gstin} /></div>
                    )}
                  </TableCell>
                  <TableCell className="text-right">
                    {s.bills}
                    <div className="text-xs text-muted-foreground">{s.filed} in 2B</div>
                  </TableCell>
                  <TableCell className="text-right whitespace-nowrap">{rupees(s.gst)}</TableCell>
                  <TableCell className="text-xs">
                    {s.health ? (
                      <>
                        <div className={/^active/i.test(s.health.registration ?? '') ? 'text-emerald-700' : 'text-rose-600 font-semibold'}>{s.health.registration ?? '?'}</div>
                        <div>3B filed {s.health.gstr3bFiled12}/{s.health.periodsChecked} this FY</div>
                        <div className="text-muted-foreground">checked {shortDate(s.health.checkedAt)}</div>
                      </>
                    ) : (
                      <span className="text-muted-foreground">not checked</span>
                    )}
                  </TableCell>
                  <TableCell className="text-xs">{s.reasons.length ? s.reasons.join(' · ') : 'No problems found'}</TableCell>
                  <TableCell>
                    <Button size="sm" variant="outline" disabled={!s.validGstin || check.isPending} onClick={() => check.mutate(s.partyId)}>
                      <ShieldCheck className="h-4 w-4" /> Check on portal
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}

// ── Early warning (GSTR-2A) ─────────────────────────────────────────────────

export function EarlyWarningTab({ onDownload2a, busy, period }: { onDownload2a: () => void; busy: boolean; period: string }) {
  const { data, isLoading } = useBills();
  const rows = (data?.bills ?? []).filter((b) => b.period === period);
  if (isLoading) return <Loading />;
  const filed = rows.filter((b) => b.status === 'FILED' || b.status === 'FILED_2A');
  const waiting = rows.filter((b) => !(b.status === 'FILED' || b.status === 'FILED_2A'));
  return (
    <div className="space-y-4">
      <Explainer>
        GSTR-2B only appears on the 14th. GSTR-2A updates live as each supplier files, so downloading it on the 5th or 10th shows who hasn't filed
        for {periodLabel(period)} <b>before</b> their deadline on the 11th. You can then remind them in time. Each download costs about 1 credit.
      </Explainer>
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={onDownload2a} disabled={busy}>
          <RefreshCw className={`h-4 w-4 ${busy ? 'animate-spin' : ''}`} /> Download GSTR-2A for {periodLabel(period)}
        </Button>
        <span className="text-sm text-muted-foreground">
          {data?.summary.periods2a.includes(period) ? 'Downloaded before. Download again for the latest.' : 'Not downloaded yet for this month.'}
        </span>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <StatCard label="Already filed" tone="forest" value={rupees(filed.reduce((a, b) => a + b.gst, 0))} hint={`${filed.length} bill(s)`} />
        <StatCard label="Not filed yet" tone="clay" value={rupees(waiting.reduce((a, b) => a + b.gst, 0))} hint={`${waiting.length} bill(s)`} />
      </div>
      {waiting.length > 0 && (
        <div className="glass rounded-2xl overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Supplier</TableHead>
                <TableHead>Invoice</TableHead>
                <TableHead className="text-right">GST</TableHead>
                <TableHead>Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {waiting.map((b) => (
                <TableRow key={b.stockInId}>
                  <TableCell className="font-medium">{b.partyName}</TableCell>
                  <TableCell>{b.invoiceNumber} · {shortDate(b.invoiceDate)}</TableCell>
                  <TableCell className="text-right whitespace-nowrap">{rupees(b.gst)}</TableCell>
                  <TableCell><StatusPill s={b.status} /></TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}

function UnbookedTable({ rows }: { rows: Unbooked[] }) {
  return (
    <div className="glass rounded-2xl overflow-x-auto">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Month</TableHead>
            <TableHead>Supplier</TableHead>
            <TableHead>Invoice</TableHead>
            <TableHead className="text-right">Taxable</TableHead>
            <TableHead className="text-right">GST</TableHead>
            <TableHead>What is it?</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((u) => (
            <TableRow key={u.id}>
              <TableCell>{periodLabel(u.period)}</TableCell>
              <TableCell>
                <div className="font-medium">{u.supplierName || '-'}</div>
                <div className="font-mono text-xs text-muted-foreground">{u.gstin}</div>
              </TableCell>
              <TableCell>{u.invoiceNumber} · {shortDate(u.invoiceDate)}</TableCell>
              <TableCell className="text-right whitespace-nowrap">{rupees(u.taxable)}</TableCell>
              <TableCell className="text-right whitespace-nowrap font-semibold">{rupees(u.gst)}</TableCell>
              <TableCell>
                <Gstr2bTagPicker supplierGstin={u.gstin} invoiceNumber={u.invoiceNumber} tag={u.tag} />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

// ── Mismatch detective ──────────────────────────────────────────────────────

export function MismatchTab() {
  const { data, isLoading } = useBills();
  const flagged = (data?.bills ?? []).filter((b) => b.flags.length > 0);
  // Same rule as isSettledTag on the server: a TRADE tag still needs its Stock In.
  const isDone = (u: Unbooked) => !!u.tag && u.tag.category !== 'TRADE';
  const open = (data?.unbooked ?? []).filter((u) => !isDone(u));
  const done = (data?.unbooked ?? []).filter(isDone);
  if (isLoading) return <Loading />;
  return (
    <div className="space-y-6">
      <Explainer>
        Bills the supplier <i>did</i> report, but not quite as you entered them: a different amount, the invoice number typed another way, filed under
        another GSTIN (your Parties record is probably wrong), or filed in a later month. Below that are invoices in your 2B that the ERP has no
        purchase for. That is GST credit you could be missing.
      </Explainer>
      <div className="space-y-2">
        <h3 className="font-semibold">Reported differently ({flagged.length})</h3>
        {flagged.length === 0 ? (
          <Empty>No differences found.</Empty>
        ) : (
          <div className="glass rounded-2xl overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Supplier</TableHead>
                  <TableHead>Your entry</TableHead>
                  <TableHead>On the portal</TableHead>
                  <TableHead>Problem</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {flagged.map((b) => (
                  <TableRow key={b.stockInId}>
                    <TableCell className="font-medium">{b.partyName}</TableCell>
                    <TableCell className="text-xs">
                      inv {b.invoiceNumber} · {shortDate(b.invoiceDate)}
                      <br />
                      taxable {rupees(b.taxable)} · GST {rupees(b.gst)}
                      <br />
                      <span className="font-mono">{b.partyGstin || 'no GSTIN'}</span>
                    </TableCell>
                    <TableCell className="text-xs">
                      {b.matched && (
                        <>
                          inv {b.matched.invoiceNumber} · GSTR-{b.matched.source} {periodLabel(b.matched.period)}
                          <br />
                          taxable {rupees(b.matched.taxable)} · GST {rupees(b.matched.gst)}
                          <br />
                          <span className="font-mono">{b.matched.gstin}</span>
                        </>
                      )}
                    </TableCell>
                    <TableCell className="text-xs text-orange-700 dark:text-orange-400">{b.flags.map((f) => FLAG_LABEL[f]).join(', ')}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </div>
      <div className="space-y-2">
        <h3 className="font-semibold">In your 2B, not in the ERP ({open.length})</h3>
        <p className="text-sm text-muted-foreground">
          Machinery, flight tickets, CA fees and other non-seed bills land here: 3B already claims them from 2B. Tag each one and it
          moves to the tagged list below. <b>Blocked 17(5)</b> (food, cabs, cars, gifts, building works) is taken out of the 3B credit and listed
          for table 4(B)(1).
        </p>
        {open.length === 0 ? (
          <Empty>{done.length > 0 ? 'Nothing left to tag.' : 'Every 2B invoice matches a purchase in the ERP.'}</Empty>
        ) : (
          <UnbookedTable rows={open} />
        )}
        {done.length > 0 && (
          <details className="pt-2">
            <summary className="cursor-pointer text-sm font-medium">Tagged, nothing to enter ({done.length})</summary>
            <p className="py-2 text-sm text-muted-foreground">Picked the wrong tag? Change it here, or clear it to send the bill back to the list above.</p>
            <UnbookedTable rows={done} />
          </details>
        )}
      </div>
    </div>
  );
}

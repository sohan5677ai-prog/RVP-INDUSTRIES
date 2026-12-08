import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AlertTriangle, CheckCircle2, Download, FileSpreadsheet, Hourglass, RefreshCw, TrendingDown } from 'lucide-react';
import { api, getErrorMessage } from '@/lib/api';
import { rupees as rupeesRaw, shortDate } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Explainer } from './GstHubTabs';
import { FySelect, fyOptions } from './ComplianceTabs';
import { periodLabel } from './types';

const rupees = (v: number | string | null | undefined) => rupeesRaw(Math.round(Number(v) || 0));
type Heads = { igst: number; cgst: number; sgst: number };
const HEADS = ['igst', 'cgst', 'sgst'] as const;
const HEAD_LABEL = { igst: 'IGST', cgst: 'CGST', sgst: 'SGST' } as const;
const sum = (h: Heads) => h.igst + h.cgst + h.sgst;
const longDate = (iso: string) => new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });

function Loading({ text }: { text: string }) {
  return <div className="p-8 text-center text-sm text-muted-foreground">{text}</div>;
}
function Failed({ error }: { error: unknown }) {
  return <div className="rounded-lg border border-dashed p-8 text-center text-sm">{getErrorMessage(error)}</div>;
}

// ── #19 GSTR-9 draft ────────────────────────────────────────────────────────

type TaxRow = { code: string; label: string; txval: number | null; igst: number; cgst: number; sgst: number; portal?: { txval: number | null; igst: number; cgst: number; sgst: number } | null };
type PaidRow = { head: 'igst' | 'cgst' | 'sgst'; payable: number; cash: number; itc: Heads; portal: { payable: number; cash: number; itc: Heads } | null };
type HsnRow = { hsn: string; product: string; description: string | null; uqc: string; qty: number; txval: number; rate: number; igst: number; cgst: number; sgst: number };
type Gstr9 = {
  fy: string;
  due: string;
  claimDeadline: string;
  complete: boolean;
  months: string[];
  empty: boolean;
  table4: TaxRow[];
  table6: TaxRow[];
  table8: TaxRow[];
  table9: PaidRow[];
  table17: HsnRow[];
  warnings: string[];
  portal: { at: string } | null;
  filed: { filedOn: string; arn: string | null } | null;
};

function toCsv(d: Gstr9): string {
  const esc = (v: unknown) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines: unknown[][] = [[`GSTR-9 draft ${d.fy} (RVP ERP)`, d.complete ? 'full year' : `${d.months.length} month(s) so far`], []];
  const tax = (title: string, rows: TaxRow[]) => {
    lines.push([title], ['Table', 'Description', 'Taxable value', 'IGST', 'CGST', 'SGST']);
    for (const r of rows) lines.push([r.code, r.label, r.txval ?? '', r.igst, r.cgst, r.sgst]);
    lines.push([]);
  };
  tax('Table 4 - Outward supplies', d.table4);
  tax('Table 6 - Credit availed', d.table6);
  tax('Table 8 - Credit in GSTR-2B', d.table8);
  lines.push(['Table 9 - Tax paid'], ['Head', 'Tax payable', 'Paid in cash', 'Paid by IGST credit', 'Paid by CGST credit', 'Paid by SGST credit']);
  for (const r of d.table9) lines.push([HEAD_LABEL[r.head], r.payable, r.cash, r.itc.igst, r.itc.cgst, r.itc.sgst]);
  lines.push([], ['Table 17 - HSN summary of outward supplies'], ['HSN', 'Product', 'UQC', 'Quantity', 'Taxable value', 'Rate %', 'IGST', 'CGST', 'SGST']);
  for (const r of d.table17) lines.push([r.hsn, r.product, r.uqc, r.qty, r.txval, r.rate, r.igst, r.cgst, r.sgst]);
  if (d.warnings.length) lines.push([], ['Notes'], ...d.warnings.map((w) => [w]));
  return lines.map((l) => l.map(esc).join(',')).join('\n');
}

export function Gstr9Tab({ sessionActive, goSettings }: { sessionActive: boolean; goSettings: () => void }) {
  const qc = useQueryClient();
  const [fy, setFy] = useState(fyOptions()[0]);
  const [arn, setArn] = useState('');
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['gst-hub', 'gstr9', fy],
    queryFn: () => api<Gstr9>(`/gst-hub/year-end/gstr9?fy=${fy}`, { timeoutMs: 120_000 }),
  });
  const invalidate = () => void qc.invalidateQueries({ queryKey: ['gst-hub'] });
  const pull = useMutation({
    mutationFn: () => api<{ saved: boolean; unknownShape: boolean }>('/gst-hub/year-end/gstr9/sync', { method: 'POST', body: { fy }, timeoutMs: 120_000 }),
    onSuccess: (r) => {
      if (r.unknownShape) toast.warning('The portal answered, but in a layout the ERP does not recognise yet. Nothing was saved.');
      else toast.success(r.saved ? 'Portal GSTR-9 figures downloaded.' : 'Sandbox test worked (not saved: TaxPro test GSTIN).');
      invalidate();
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  const markFiled = useMutation({
    mutationFn: () => api('/gst-hub/filing', { method: 'POST', body: { returnType: 'GSTR9', period: `03${Number(fy.slice(0, 4)) + 1}`, arn } }),
    onSuccess: () => {
      toast.success(`GSTR-9 ${fy} marked filed.`);
      invalidate();
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  if (isLoading) return <Loading text="Drafting the annual return from the year's books…" />;
  if (isError || !data) return <Failed error={error} />;

  const download = () => {
    const blob = new Blob([toCsv(data)], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `GSTR-9-draft-${data.fy}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6">
      <Explainer>
        <b>GSTR-9</b> is the <b>annual return</b>: the whole year's sales, purchase credit and tax paid in one form, due <b>31 December</b> after the year
        ends (late fee ₹200 a day). The ERP drafts it from its own books, month by month, using the same rules as the 3B tab. Your CA only has to check it.
        Once every GSTR-1 and 3B of the year is filed, the portal makes its own version; download it to see where the two differ.
      </Explainer>

      <div className="flex flex-wrap items-end gap-3">
        <FySelect id="g9-fy" fy={fy} setFy={setFy} />
        <Button variant="outline" onClick={download} disabled={data.empty}>
          <Download className="h-4 w-4" /> Download for CA (CSV)
        </Button>
        <Button variant="outline" onClick={() => pull.mutate()} disabled={pull.isPending || !sessionActive || data.empty}>
          <RefreshCw className={`h-4 w-4 ${pull.isPending ? 'animate-spin' : ''}`} /> Portal's GSTR-9 (1 credit)
        </Button>
        {!sessionActive && (
          <span className="text-sm text-muted-foreground">
            Portal button needs a login: <button className="text-primary hover:underline" onClick={goSettings}>Login & Settings</button>.
          </span>
        )}
      </div>

      <div className={`flex flex-wrap items-center justify-between gap-4 rounded-xl border p-5 ${data.filed ? 'border-emerald-300 bg-emerald-50/60 dark:bg-emerald-950/20' : ''}`}>
        <div>
          <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">GSTR-9 for {data.fy}</div>
          <div className="mt-1 text-lg font-semibold">
            {data.filed ? `Filed ${shortDate(data.filed.filedOn)}${data.filed.arn ? ` · ARN ${data.filed.arn}` : ''}` : `Due ${longDate(data.due)}`}
          </div>
          <div className="text-sm text-muted-foreground">
            {data.complete ? 'The year is complete.' : `Draft so far: ${data.months.length} month(s), ${data.months.length ? `${periodLabel(data.months[0])} to ${periodLabel(data.months[data.months.length - 1])}` : ''}.`}{' '}
            Last date to claim this year's purchase credit: {longDate(data.claimDeadline)}.
          </div>
        </div>
        {data.complete && !data.filed && (
          <div className="flex items-end gap-2">
            <div className="space-y-1.5">
              <label htmlFor="g9-arn" className="text-sm font-medium">ARN (optional)</label>
              <Input id="g9-arn" value={arn} onChange={(e) => setArn(e.target.value)} className="w-48" />
            </div>
            <Button onClick={() => markFiled.mutate()} disabled={markFiled.isPending}><CheckCircle2 className="h-4 w-4" /> Mark filed</Button>
          </div>
        )}
      </div>

      {data.warnings.length > 0 && (
        <ul className="space-y-1 rounded-xl border border-amber-300 bg-amber-50/60 p-4 text-sm dark:bg-amber-950/20">
          {data.warnings.map((w) => (
            <li key={w} className="flex gap-1.5"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" /> {w}</li>
          ))}
        </ul>
      )}

      {!data.empty && (
        <>
          <TaxTable title="Table 4 · Sales on which tax is payable" rows={data.table4} withValue />
          <TaxTable title="Table 6 · Purchase credit claimed" rows={data.table6} />
          <TaxTable title="Table 8 · Credit in GSTR-2B vs credit claimed" rows={data.table8} />
          <PaidTable rows={data.table9} />
          <HsnTable rows={data.table17} />
        </>
      )}
    </div>
  );
}

function TaxTable({ title, rows, withValue }: { title: string; rows: TaxRow[]; withValue?: boolean }) {
  const anyPortal = rows.some((r) => r.portal);
  return (
    <div className="space-y-3 rounded-xl border p-5">
      <h3 className="flex items-center gap-2 font-semibold"><FileSpreadsheet className="h-4 w-4" /> {title}</h3>
      <div className="overflow-x-auto rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-14">Table</TableHead>
              <TableHead>What</TableHead>
              {withValue && <TableHead className="text-right">Taxable value</TableHead>}
              {HEADS.map((h) => <TableHead key={h} className="text-right">{HEAD_LABEL[h]}</TableHead>)}
              <TableHead className="text-right">Total tax</TableHead>
              {anyPortal && <TableHead className="text-right">Portal total</TableHead>}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => {
              const total = sum(r);
              const portalTotal = r.portal ? sum(r.portal) : null;
              const off = portalTotal !== null && Math.abs(total - portalTotal) > 100;
              const strong = /^(4G|4N|6A|8D)$/.test(r.code);
              return (
                <TableRow key={r.code} className={strong ? 'bg-muted/40 font-semibold' : ''}>
                  <TableCell className="font-mono text-xs">{r.code}</TableCell>
                  <TableCell>{r.label}</TableCell>
                  {withValue && <TableCell className="text-right whitespace-nowrap">{r.txval === null ? '-' : rupees(r.txval)}</TableCell>}
                  {HEADS.map((h) => <TableCell key={h} className="text-right whitespace-nowrap">{rupees(r[h])}</TableCell>)}
                  <TableCell className="text-right whitespace-nowrap">{rupees(total)}</TableCell>
                  {anyPortal && <TableCell className={`text-right whitespace-nowrap ${off ? 'font-semibold text-rose-600' : ''}`}>{portalTotal === null ? '-' : rupees(portalTotal)}</TableCell>}
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

function PaidTable({ rows }: { rows: PaidRow[] }) {
  const anyPortal = rows.some((r) => r.portal);
  return (
    <div className="space-y-3 rounded-xl border p-5">
      <h3 className="flex items-center gap-2 font-semibold"><FileSpreadsheet className="h-4 w-4" /> Table 9 · Tax paid during the year</h3>
      <p className="text-xs text-muted-foreground">Each month's tax, paid first from credit in the legal order and the rest in cash, the way the 3B tab works it out.</p>
      <div className="overflow-x-auto rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Tax</TableHead>
              <TableHead className="text-right">Payable</TableHead>
              <TableHead className="text-right">Paid by IGST credit</TableHead>
              <TableHead className="text-right">by CGST credit</TableHead>
              <TableHead className="text-right">by SGST credit</TableHead>
              <TableHead className="text-right">Paid in cash</TableHead>
              {anyPortal && <TableHead className="text-right">Portal: cash</TableHead>}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.head}>
                <TableCell className="font-medium">{HEAD_LABEL[r.head]}</TableCell>
                <TableCell className="text-right whitespace-nowrap">{rupees(r.payable)}</TableCell>
                {HEADS.map((h) => <TableCell key={h} className="text-right whitespace-nowrap">{rupees(r.itc[h])}</TableCell>)}
                <TableCell className="text-right whitespace-nowrap font-semibold">{rupees(r.cash)}</TableCell>
                {anyPortal && (
                  <TableCell className={`text-right whitespace-nowrap ${r.portal && Math.abs(r.portal.cash - r.cash) > 100 ? 'font-semibold text-rose-600' : ''}`}>
                    {r.portal ? rupees(r.portal.cash) : '-'}
                  </TableCell>
                )}
              </TableRow>
            ))}
            <TableRow className="bg-muted/40 font-semibold">
              <TableCell>Total</TableCell>
              <TableCell className="text-right whitespace-nowrap">{rupees(rows.reduce((s, r) => s + r.payable, 0))}</TableCell>
              {HEADS.map((h) => <TableCell key={h} className="text-right whitespace-nowrap">{rupees(rows.reduce((s, r) => s + r.itc[h], 0))}</TableCell>)}
              <TableCell className="text-right whitespace-nowrap">{rupees(rows.reduce((s, r) => s + r.cash, 0))}</TableCell>
              {anyPortal && <TableCell />}
            </TableRow>
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

function HsnTable({ rows }: { rows: HsnRow[] }) {
  return (
    <div className="space-y-3 rounded-xl border p-5">
      <h3 className="flex items-center gap-2 font-semibold"><FileSpreadsheet className="h-4 w-4" /> Table 17 · Sales by HSN code</h3>
      <div className="overflow-x-auto rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>HSN</TableHead>
              <TableHead>Product</TableHead>
              <TableHead className="text-right">Quantity (kg)</TableHead>
              <TableHead className="text-right">Taxable value</TableHead>
              <TableHead className="text-right">Rate</TableHead>
              <TableHead className="text-right">Tax</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={`${r.hsn}|${r.product}|${r.rate}`}>
                <TableCell className={`font-mono ${r.hsn ? '' : 'text-rose-600'}`}>{r.hsn || 'not set'}</TableCell>
                <TableCell>{r.description || r.product}</TableCell>
                <TableCell className="text-right whitespace-nowrap">{Math.round(r.qty).toLocaleString('en-IN')}</TableCell>
                <TableCell className="text-right whitespace-nowrap">{rupees(r.txval)}</TableCell>
                <TableCell className="text-right">{r.rate}%</TableCell>
                <TableCell className="text-right whitespace-nowrap">{rupees(r.igst + r.cgst + r.sgst)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

// ── #20 Credit lost ─────────────────────────────────────────────────────────

type SupplierLoss = { partyId: string | null; partyName: string; gstin: string | null; bills: number; booked: number; claimable: number; lost: number; atRisk: number; noGstin: number; over180: number };
type CreditLost = {
  fy: string;
  deadline: string;
  deadlinePassed: boolean;
  suppliers: SupplierLoss[];
  totals: { booked: number; claimable: number; lost: number; atRisk: number; noGstin: number; over180: number; bills: number };
};

export function CreditLostTab() {
  const [fy, setFy] = useState(fyOptions()[0]);
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['gst-hub', 'credit-lost', fy],
    queryFn: () => api<CreditLost>(`/gst-hub/year-end/credit-lost?fy=${fy}`, { timeoutMs: 120_000 }),
  });
  if (isLoading) return <Loading text="Matching the year's bills…" />;
  if (isError || !data) return <Failed error={error} />;
  const t = data.totals;

  return (
    <div className="space-y-6">
      <Explainer>
        GST paid to a supplier only becomes RVP's credit once that supplier files it and it shows in RVP's <b>GSTR-2B</b>. If it never shows up by{' '}
        <b>{longDate(data.deadline)}</b>, the credit is <b>lost</b>: RVP paid the GST and can't get it back. This shows, supplier by supplier, how much of the
        year's credit is safe, at risk, and lost, so you can chase them, hold back their GST, or stop buying from them.
      </Explainer>

      <FySelect id="cl-fy" fy={fy} setFy={setFy} />

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Big label="GST on the year's bills" value={rupees(t.booked)} sub={`${t.bills} bill(s)`} />
        <Big label="Safe (in GSTR-2B)" value={rupees(t.claimable)} sub="can be claimed" tone="good" />
        <Big label={data.deadlinePassed ? 'Lost' : 'At risk'} value={rupees(data.deadlinePassed ? t.lost : t.atRisk)} sub={data.deadlinePassed ? 'never reached 2B by the deadline' : `not in 2B yet, ${longDate(data.deadline)} deadline`} tone="bad" />
        <Big label="Of which: no GSTIN in Parties" value={rupees(t.noGstin)} sub="can't be checked: add GSTINs first" tone="warn" />
      </div>
      {t.lost > 0 && !data.deadlinePassed && <div className="text-sm text-rose-700">{rupees(t.lost)} is already lost: bills the portal marks as "credit not available".</div>}
      {t.over180 > 0 && <div className="text-sm text-muted-foreground">{rupees(t.over180)} more must be reversed for bills unpaid after 180 days; it comes back once you pay.</div>}

      <div className="overflow-x-auto rounded-xl border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Supplier</TableHead>
              <TableHead className="text-right">Bills</TableHead>
              <TableHead className="text-right">GST booked</TableHead>
              <TableHead className="text-right">Safe</TableHead>
              <TableHead className="text-right">At risk</TableHead>
              <TableHead className="text-right">Lost</TableHead>
              <TableHead className="text-right">Safe %</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.suppliers.map((s) => {
              const pct = s.booked > 0 ? Math.round((s.claimable / s.booked) * 100) : 0;
              return (
                <TableRow key={s.partyId ?? s.partyName}>
                  <TableCell>
                    <div className="font-medium">{s.partyName}</div>
                    <div className={`font-mono text-xs ${s.gstin ? 'text-muted-foreground' : 'text-amber-700'}`}>{s.gstin || 'no GSTIN in Parties'}</div>
                  </TableCell>
                  <TableCell className="text-right">{s.bills}</TableCell>
                  <TableCell className="text-right whitespace-nowrap">{rupees(s.booked)}</TableCell>
                  <TableCell className="text-right whitespace-nowrap text-emerald-700">{rupees(s.claimable)}</TableCell>
                  <TableCell className="text-right whitespace-nowrap text-amber-700">{rupees(s.atRisk)}</TableCell>
                  <TableCell className={`text-right whitespace-nowrap ${s.lost > 0 ? 'font-semibold text-rose-700' : ''}`}>{rupees(s.lost)}</TableCell>
                  <TableCell className="text-right">{pct}%</TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

function Big({ label, value, sub, tone }: { label: string; value: string; sub: string; tone?: 'good' | 'bad' | 'warn' }) {
  const color = tone === 'good' ? 'text-emerald-700' : tone === 'bad' ? 'text-rose-700' : tone === 'warn' ? 'text-amber-700' : '';
  return (
    <div className="rounded-xl border p-4">
      <div className="text-xs font-medium text-muted-foreground">{label}</div>
      <div className={`mt-1 text-2xl font-bold ${color}`}>{value}</div>
      <div className="text-xs text-muted-foreground">{sub}</div>
    </div>
  );
}

// ── #21 Last date to claim ──────────────────────────────────────────────────

type ClaimRow = { key: string; fy: string; deadline: string; daysLeft: number; urgency: 'LOST' | 'URGENT' | 'SOON' | 'OK'; partyName: string; gstin: string | null; invoiceNumber: string; invoiceDate: string; gst: number; status: string; holdup: string };
type Claim = { rows: ClaimRow[]; byFy: { fy: string; deadline: string; daysLeft: number; gst: number; count: number; urgency: ClaimRow['urgency'] }[]; periods2b: string[] };

const URGENCY: Record<ClaimRow['urgency'], { tone: string; label: string }> = {
  LOST: { tone: 'bg-rose-700 text-white', label: 'Deadline passed' },
  URGENT: { tone: 'bg-rose-600/12 text-rose-700', label: '30 days or less' },
  SOON: { tone: 'bg-amber-500/15 text-amber-800', label: 'Under 90 days' },
  OK: { tone: 'bg-muted text-muted-foreground', label: 'Time left' },
};

export function ClaimTab() {
  const [filter, setFilter] = useState<string>('ALL');
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['gst-hub', 'claim'],
    queryFn: () => api<Claim>('/gst-hub/year-end/claim', { timeoutMs: 120_000 }),
  });
  const statuses = useMemo(() => {
    const m = new Map<string, { holdup: string; count: number; gst: number }>();
    for (const r of data?.rows ?? []) {
      const c = m.get(r.status) ?? { holdup: r.holdup, count: 0, gst: 0 };
      c.count += 1;
      c.gst += r.gst;
      m.set(r.status, c);
    }
    return [...m.entries()].sort((a, b) => b[1].gst - a[1].gst);
  }, [data]);
  if (isLoading) return <Loading text="Finding credit not yet claimable…" />;
  if (isError || !data) return <Failed error={error} />;
  const rows = filter === 'ALL' ? data.rows : data.rows.filter((r) => r.status === filter);

  return (
    <div className="space-y-6">
      <Explainer>
        The law gives RVP until <b>30 November after the year ends</b> to claim a year's purchase credit (section 16(4)): bills from Apr 2026 to Mar 2027 must be
        claimed by 30 Nov 2027. A bill can only be claimed once it is in your GSTR-2B. Below is every bill that is <b>not</b> claimable yet, what is holding it up,
        and the days left. Invoices that are in your 2B but missing from the books are here too: book them or the credit lapses.
      </Explainer>

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {data.byFy.length === 0 ? (
          <div className="flex items-center gap-2 rounded-xl border border-emerald-300 bg-emerald-50/60 p-5 dark:bg-emerald-950/20">
            <CheckCircle2 className="h-5 w-5 text-emerald-600" /> Every bill's credit is in GSTR-2B.
          </div>
        ) : (
          data.byFy.map((f) => (
            <div key={f.fy} className={`rounded-xl border p-5 ${f.urgency === 'LOST' || f.urgency === 'URGENT' ? 'border-rose-300 bg-rose-50/60 dark:bg-rose-950/20' : ''}`}>
              <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground"><Hourglass className="h-3.5 w-3.5" /> FY {f.fy} · claim by {longDate(f.deadline)}</div>
              <div className="mt-1 text-3xl font-bold">{rupees(f.gst)}</div>
              <div className="text-sm text-muted-foreground">{f.count} bill(s) not claimable yet · {f.daysLeft < 0 ? `${-f.daysLeft} days past the deadline` : `${f.daysLeft} days left`}</div>
            </div>
          ))
        )}
      </div>

      {statuses.length > 0 && (
        <div className="space-y-2 rounded-xl border p-5">
          <h3 className="flex items-center gap-2 font-semibold"><TrendingDown className="h-4 w-4" /> What is holding it up</h3>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant={filter === 'ALL' ? 'default' : 'outline'} onClick={() => setFilter('ALL')}>All ({data.rows.length})</Button>
            {statuses.map(([st, v]) => (
              <Button key={st} size="sm" variant={filter === st ? 'default' : 'outline'} onClick={() => setFilter(st)} title={v.holdup}>
                {v.holdup.split(':')[0]} · {v.count} · {rupees(v.gst)}
              </Button>
            ))}
          </div>
          {data.periods2b.length === 0 && (
            <p className="text-sm text-amber-700">No GSTR-2B has been downloaded yet, so no bill can show as claimable. Download each month's 2B on the 2B Check tab.</p>
          )}
        </div>
      )}

      {rows.length > 0 && (
        <div className="overflow-x-auto rounded-xl border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Days left</TableHead>
                <TableHead>Supplier</TableHead>
                <TableHead>Bill</TableHead>
                <TableHead className="text-right">GST</TableHead>
                <TableHead>What to do</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.slice(0, 300).map((r) => (
                <TableRow key={r.key}>
                  <TableCell className="whitespace-nowrap">
                    <span className={`rounded px-2 py-0.5 text-xs font-semibold ${URGENCY[r.urgency].tone}`}>{r.daysLeft < 0 ? 'lost' : `${r.daysLeft}d`}</span>
                  </TableCell>
                  <TableCell>
                    <div className="font-medium">{r.partyName}</div>
                    <div className="font-mono text-xs text-muted-foreground">{r.gstin || '-'}</div>
                  </TableCell>
                  <TableCell className="whitespace-nowrap">
                    {r.invoiceNumber}
                    <div className="text-xs text-muted-foreground">{shortDate(r.invoiceDate)}</div>
                  </TableCell>
                  <TableCell className="text-right whitespace-nowrap">{rupees(r.gst)}</TableCell>
                  <TableCell className="text-sm">{r.holdup}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {rows.length > 300 && <div className="border-t p-3 text-center text-xs text-muted-foreground">Showing the 300 most urgent of {rows.length}.</div>}
        </div>
      )}
    </div>
  );
}

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { RefreshCw, Wallet, Scale, ArrowRight, CheckCircle2, XCircle, ClipboardCheck, AlertTriangle, History } from 'lucide-react';
import { api, getErrorMessage } from '@/lib/api';
import { rupees as rupeesRaw, shortDate } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Explainer } from './GstHubTabs';
import { periodLabel, recentPeriods } from './types';
import { NativeSelect } from '@/components/ui/native-select';

/** GST Hub shows whole rupees: paise add noise to tax figures read at a glance. */
const rupees = (v: number | string) => rupeesRaw(Math.round(Number(v) || 0));

type Head = 'igst' | 'cgst' | 'sgst';
type Heads = Record<Head, number>;
const HEADS: Head[] = ['igst', 'cgst', 'sgst'];
const HEAD_LABEL: Record<Head, string> = { igst: 'IGST', cgst: 'CGST', sgst: 'SGST' };
const sum = (h: Heads | null | undefined) => (h ? h.igst + h.cgst + h.sgst : 0);

type Approval = {
  id: string;
  period: string;
  status: 'PREPARED' | 'APPROVED' | 'REJECTED' | 'FILED';
  figures: { depositTotal: number; deposit: Heads; liability: Heads; warnings: string[] };
  preparedBy: string | null;
  preparedAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  note: string | null;
  filedAt: string | null;
  arn: string | null;
};

type ThreeB = {
  period: string;
  due: string;
  daysLeft: number;
  session: { active: boolean; mode: 'SANDBOX' | 'LIVE' };
  sources: { autoliab: string | null; retsum: string | null; ledger: { at: string; period: string; fresh: boolean } | null; has2b: boolean };
  precheck: {
    liability: { erp: Heads; portal: Heads | null; diff: Head[]; taxableErp: number; taxablePortal: number | null };
    itc: { erp: Heads; gstr2b: Heads | null; portal: Heads | null; diff: Head[] };
    salesBehind: { number: string; partyName: string; gst: number; why: string }[];
    billsBehind: { invoiceNumber: string; partyName: string; gst: number; why: string }[];
    unbookedBehind: { invoiceNumber: string; partyName: string; gst: number }[];
  };
  forecast: {
    liability: Heads;
    opening: Heads;
    itcThisMonth: Heads;
    credit: Heads;
    setoff: { used: { from: Head; against: Head; amount: number }[]; cash: Heads; leftover: Heads };
    cashNeeded: Heads;
    cashInLedger: Heads;
    deposit: Heads;
    depositTotal: number;
    cashTotal: number;
    lateCostPerDay: number;
  };
  /** Table 5: nil-rated inward supplies. interState/intraState = Cut Bills + hand-typed. */
  table5?: {
    books: { interState: number; intraState: number };
    manual: { interState: number; intraState: number; note: string | null; updatedBy: string | null; updatedAt: string } | null;
    interState: number;
    intraState: number;
  };
  /** Table 4(B)(1): 2B bills tagged Blocked 17(5), already left out of the credit. */
  table4b1?: {
    blocked: Heads;
    total: number;
    rows: { supplierGstin: string; supplierName: string | null; invoiceNumber: string; invoiceDate: string; gst: number; note: string | null }[];
  };
  warnings: string[];
  history: { period: string; liability: number; itc: number; itcFrom: '2B' | 'BOOKS'; cash: number; carriedOut: number }[];
  openingApril: number;
  approval: Approval | null;
  /** Filed mark from the portal tracker, the approval flow, or typed by hand. */
  filed: { filedOn: string; arn: string | null; source: string; markedBy: string | null } | null;
};

const FILED_FROM: Record<string, string> = { PORTAL: 'from the GST portal', APPROVAL: 'from the approval', MANUAL: 'marked by hand' };

const STATUS_TONE: Record<Approval['status'], string> = {
  PREPARED: 'bg-sky-600/12 text-sky-700',
  APPROVED: 'bg-emerald-600/12 text-emerald-700',
  REJECTED: 'bg-rose-600/12 text-rose-700',
  FILED: 'bg-emerald-700 text-white',
};

export function ThreeBTab({ goSettings }: { goSettings: () => void }) {
  const qc = useQueryClient();
  const [period, setPeriod] = useState(recentPeriods(1)[0]);
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['gst-hub', '3b', period],
    queryFn: () => api<ThreeB>(`/gst-hub/3b?period=${period}`, { timeoutMs: 120_000 }),
  });
  const invalidate = () => void qc.invalidateQueries({ queryKey: ['gst-hub'] });
  const onErr = (e: unknown) => toast.error(getErrorMessage(e));

  const pull3b = useMutation({
    mutationFn: () => api<{ saved: boolean; autoliab: { error?: string }; retsum: { error?: string } }>('/gst-hub/sync-3b', { method: 'POST', body: { period }, timeoutMs: 120_000 }),
    onSuccess: (r) => {
      const err = r.autoliab?.error || r.retsum?.error;
      if (err) toast.warning(`GST portal: ${err}`);
      else toast.success(r.saved ? `Portal 3B figures for ${periodLabel(period)} downloaded.` : 'Sandbox test worked (not saved: TaxPro test GSTIN).');
      invalidate();
    },
    onError: onErr,
  });
  const pullLedger = useMutation({
    mutationFn: () => api<{ saved: boolean }>('/gst-hub/ledger', { method: 'POST', body: { period }, timeoutMs: 60_000 }),
    onSuccess: (r) => {
      toast.success(r.saved ? 'Cash and credit balance read from the portal.' : 'Sandbox test worked (not saved: TaxPro test GSTIN).');
      invalidate();
    },
    onError: onErr,
  });
  const checkFiled = useMutation({
    mutationFn: () => api<{ saved: boolean; filed: { filedOn: string | null; arn: string | null } | null }>('/gst-hub/3b/check-filed', { method: 'POST', body: { period }, timeoutMs: 60_000 }),
    onSuccess: (r) => {
      if (!r.saved) toast.success('Sandbox test worked (not saved: TaxPro test GSTIN).');
      else if (r.filed) toast.success(`The portal shows GSTR-3B for ${periodLabel(period)} as filed.`);
      else toast.warning(`The portal does not show GSTR-3B for ${periodLabel(period)} as filed yet.`);
      invalidate();
    },
    onError: onErr,
  });
  const markFiled = useMutation({
    mutationFn: () => api('/gst-hub/filing', { method: 'POST', body: { returnType: 'GSTR3B', period } }),
    onSuccess: () => { toast.success(`GSTR-3B for ${periodLabel(period)} marked as filed.`); invalidate(); },
    onError: onErr,
  });
  const unmarkFiled = useMutation({
    mutationFn: () => api(`/gst-hub/filing/GSTR3B/${period}`, { method: 'DELETE' }),
    onSuccess: () => { toast.success('Filed mark removed.'); invalidate(); },
    onError: onErr,
  });

  if (isLoading) return <div className="p-8 text-center text-sm text-muted-foreground">Working out the 3B… (this reads every month since April)</div>;
  if (isError || !data) return <div className="rounded-2xl border border-dashed bg-card/50 p-8 text-center text-sm">{getErrorMessage(error)}</div>;
  const f = data.forecast;
  const pc = data.precheck;
  const late = data.daysLeft < 0;

  return (
    <div className="space-y-6">
      <Explainer>
        <b>GSTR-3B</b> is the monthly summary return where RVP actually <b>pays</b> GST, due on the <b>20th</b>. Tax on sales minus the credit from
        purchases (only what is in your GSTR-2B) is what you pay, in cash, from the GST cash ledger. The credit has to be used in a fixed legal order
        (IGST first; CGST credit can never pay SGST, or the other way round), so the ERP works out the order that leaves the least cash. Everything here
        is free from the books. The two buttons read the portal's own figures for an exact answer.
      </Explainer>

      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1.5">
          <label htmlFor="r3b-period" className="text-sm font-medium">Return month</label>
          <NativeSelect id="r3b-period" value={period} onChange={(e) => setPeriod(e.target.value)} className="block h-9">
            {recentPeriods(9).map((p) => (
              <option key={p} value={p}>{periodLabel(p)}</option>
            ))}
          </NativeSelect>
        </div>
        <Button variant="outline" onClick={() => pull3b.mutate()} disabled={pull3b.isPending || !data.session.active}>
          <RefreshCw className={`h-4 w-4 ${pull3b.isPending ? 'animate-spin' : ''}`} /> Portal 3B figures (~2 credits)
        </Button>
        <Button variant="outline" onClick={() => pullLedger.mutate()} disabled={pullLedger.isPending || !data.session.active}>
          <Wallet className="h-4 w-4" /> Cash & credit balance (1 credit)
        </Button>
        {!data.session.active && (
          <span className="text-sm text-muted-foreground">
            Portal buttons need a login: <Button variant="link" size="inline" onClick={goSettings}>Login & Settings</Button>.
          </span>
        )}
      </div>

      {/* The answer first. */}
      {data.filed ? (
        <div className="rounded-xl border border-emerald-300 bg-emerald-50/60 p-5 dark:bg-emerald-950/20">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <CheckCircle2 className="h-8 w-8 text-emerald-600" />
              <div>
                <div className="text-xl font-bold text-emerald-800 dark:text-emerald-300">GSTR-3B for {periodLabel(data.period)} is filed</div>
                <div className="text-sm text-muted-foreground">
                  Filed on {shortDate(data.filed.filedOn)}
                  {data.filed.arn && ` · ARN ${data.filed.arn}`} · {FILED_FROM[data.filed.source] ?? data.filed.source}
                  {data.filed.source === 'MANUAL' && data.filed.markedBy && ` by ${data.filed.markedBy}`}
                  {new Date(data.filed.filedOn) > new Date(data.due) && <span className="font-semibold text-rose-600"> · filed after the due date</span>}
                </div>
              </div>
            </div>
            {data.filed.source === 'MANUAL' && (
              <Button variant="ghost" size="sm" onClick={() => unmarkFiled.mutate()} disabled={unmarkFiled.isPending}>Undo filed mark</Button>
            )}
          </div>
          <div className="mt-2 text-xs text-muted-foreground">
            Tax worked out from the books: {rupees(f.cashTotal)} in cash ({HEADS.map((h) => `${HEAD_LABEL[h]} ${rupees(f.cashNeeded[h])}`).join(' · ')}). Nothing more to deposit for this month.
          </div>
        </div>
      ) : (
      <div className={`rounded-xl border p-5 ${f.depositTotal > 0 ? 'border-amber-300 bg-amber-50/60 dark:bg-amber-950/20' : 'border-emerald-300 bg-emerald-50/60 dark:bg-emerald-950/20'}`}>
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <div>
            <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Cash to deposit for {periodLabel(data.period)} by {new Date(data.due).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}
            </div>
            <div className="mt-1 text-4xl font-bold">{rupees(f.depositTotal)}</div>
            <div className="mt-1 text-sm text-muted-foreground">
              {HEADS.map((h) => `${HEAD_LABEL[h]} ${rupees(f.deposit[h])}`).join(' · ')}
              {sum(f.cashInLedger) > 0 && ` (after ${rupees(sum(f.cashInLedger))} already in the cash ledger)`}
            </div>
          </div>
          <div className={`text-right text-sm ${late ? 'font-semibold text-rose-600' : 'text-muted-foreground'}`}>
            {late ? `${-data.daysLeft} day(s) past the due date` : `${data.daysLeft} day(s) left`}
            {f.cashTotal > 0 && <div className="text-xs">Each day late costs about {rupees(f.lateCostPerDay)} (18% interest + ₹50 fee)</div>}
          </div>
        </div>
        {data.warnings.length > 0 && (
          <ul className="mt-3 space-y-1 border-t pt-3 text-xs text-muted-foreground">
            {data.warnings.map((w) => (
              <li key={w} className="flex gap-1.5"><AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" /> {w}</li>
            ))}
          </ul>
        )}
        <div className="mt-3 flex flex-wrap items-center gap-2 border-t pt-3 text-sm">
          <span className="text-muted-foreground">Already filed?</span>
          <Button size="sm" variant="outline" onClick={() => checkFiled.mutate()} disabled={checkFiled.isPending || !data.session.active}>
            <RefreshCw className={`h-3.5 w-3.5 ${checkFiled.isPending ? 'animate-spin' : ''}`} /> Check on the portal (1 credit)
          </Button>
          <Button size="sm" variant="outline" onClick={() => markFiled.mutate()} disabled={markFiled.isPending}>
            <CheckCircle2 className="h-3.5 w-3.5" /> Mark as filed
          </Button>
        </div>
      </div>
      )}

      <div className="grid gap-6 2xl:grid-cols-2">
        <SetOffCard f={f} />
        <PrecheckCard pc={pc} />
      </div>

      {!data.filed && <HowToPayCard data={data} />}

      {data.table4b1 && data.table4b1.rows.length > 0 && <Table4B1Card t={data.table4b1} />}

      {data.table5 && <Table5Card key={period} t5={data.table5} period={period} />}

      <ApprovalCard data={data} period={period} />

      {(pc.salesBehind.length > 0 || pc.billsBehind.length > 0 || pc.unbookedBehind.length > 0) && <BehindCard pc={pc} />}

      <HistoryCard data={data} />
    </div>
  );
}

function HowToPayCard({ data }: { data: ThreeB }) {
  const f = data.forecast;
  const due = new Date(data.due).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
  const steps: React.ReactNode[] = [
    <>On <b>gst.gov.in</b> open <b>Returns Dashboard → {periodLabel(data.period)} → GSTR-3B → Prepare online</b>. Check table 3.1 (sales tax) and table 4 (credit) against this page.</>,
    ...(data.table4b1 && data.table4b1.total > 0
      ? [<>In table <b>4(B)(1)</b> enter the blocked credit below ({rupees(data.table4b1.total)}), so 4(C) net credit matches "Credit this month" here.</>]
      : []),
    <>Click <b>Save GSTR-3B</b>, then <b>Proceed to payment</b>. The portal shows the cash still due per head.</>,
    f.depositTotal > 0 ? (
      <>Click <b>Create challan</b> (PMT-06): IGST {rupees(f.deposit.igst)} · CGST {rupees(f.deposit.cgst)} · SGST {rupees(f.deposit.sgst)} (total {rupees(f.depositTotal)}). Pay by <b>net banking</b> (instant) or UPI / card. NEFT/RTGS from the bank takes a day to reach the cash ledger, so do that before the {due}.</>
    ) : (
      <>No cash to deposit: the credit covers the tax.</>
    ),
    <>Back on the return, click <b>Make payment / Post credit to ledger</b>: the portal uses the credit and cash in the legal order shown above.</>,
    <>File with <b>DSC or EVC (OTP)</b>, by the <b>{due}</b>. Then press <b>Check on the portal</b> above so this month shows as filed.</>,
  ];
  return (
    <div className="glass rounded-2xl space-y-3 p-5">
      <h3 className="flex items-center gap-2 font-semibold"><Wallet className="h-4 w-4" /> How to pay and file this 3B</h3>
      <ol className="space-y-2 text-sm">
        {steps.map((st, i) => (
          <li key={i} className="flex gap-2">
            <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-primary">{i + 1}</span>
            <span>{st}</span>
          </li>
        ))}
      </ol>
      <p className="text-xs text-muted-foreground">
        Paying only clears the tax once the return is filed. Cash left in the ledger after filing stays there for next month (or claim a refund in PMT-09 / RFD-01).
      </p>
    </div>
  );
}

function Table4B1Card({ t }: { t: NonNullable<ThreeB['table4b1']> }) {
  return (
    <div className="glass rounded-2xl space-y-3 p-5">
      <h3 className="flex items-center gap-2 font-semibold"><XCircle className="h-4 w-4 text-rose-600" /> Blocked credit: table 4(B)(1) · {rupees(t.total)}</h3>
      <p className="text-sm text-muted-foreground">
        These 2B bills are tagged <b>Blocked 17(5)</b>. They are already left out of "Credit this month" above. The portal still puts them in 4(A), so
        type these amounts in <b>4(B)(1)</b>: IGST {rupees(t.blocked.igst)} · CGST {rupees(t.blocked.cgst)} · SGST {rupees(t.blocked.sgst)}.
      </p>
      <div className="glass rounded-2xl overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Supplier</TableHead>
              <TableHead>Invoice</TableHead>
              <TableHead className="text-right">GST</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {t.rows.map((r) => (
              <TableRow key={`${r.supplierGstin}-${r.invoiceNumber}`}>
                <TableCell>
                  <div className="font-medium">{r.supplierName || '-'}</div>
                  <div className="font-mono text-xs text-muted-foreground">{r.supplierGstin}</div>
                </TableCell>
                <TableCell>{r.invoiceNumber} · {shortDate(r.invoiceDate)}</TableCell>
                <TableCell className="text-right whitespace-nowrap font-semibold">{rupees(r.gst)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

function SetOffCard({ f }: { f: ThreeB['forecast'] }) {
  return (
    <div className="glass rounded-2xl space-y-3 p-5">
      <h3 className="flex items-center gap-2 font-semibold"><Scale className="h-4 w-4" /> How the tax gets paid (smart set-off)</h3>
      <div className="glass rounded-2xl overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead />
              {HEADS.map((h) => <TableHead key={h} className="text-right">{HEAD_LABEL[h]}</TableHead>)}
              <TableHead className="text-right">Total</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <Row label="Tax on sales" h={f.liability} />
            <Row label="Credit carried in" h={f.opening} muted />
            <Row label="Credit this month" h={f.itcThisMonth} muted />
            <Row label="Paid in cash" h={f.cashNeeded} bold />
            <Row label="Credit left over" h={f.setoff.leftover} muted />
          </TableBody>
        </Table>
      </div>
      {f.setoff.used.length > 0 && (
        <div className="space-y-1 text-sm">
          <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Credit used, in the legal order</div>
          {f.setoff.used.map((u, i) => (
            <div key={i} className="flex items-center gap-2">
              <span className="w-5 text-xs text-muted-foreground">{i + 1}.</span>
              <span className="font-medium">{HEAD_LABEL[u.from]} credit</span>
              <ArrowRight className="h-3.5 w-3.5 text-muted-foreground" />
              <span>{HEAD_LABEL[u.against]} tax</span>
              <span className="ml-auto font-mono">{rupees(u.amount)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function Row({ label, h, bold, muted }: { label: string; h: Heads; bold?: boolean; muted?: boolean }) {
  return (
    <TableRow className={bold ? 'bg-muted/40 font-semibold' : ''}>
      <TableCell className={muted ? 'text-muted-foreground' : ''}>{label}</TableCell>
      {HEADS.map((k) => <TableCell key={k} className="text-right whitespace-nowrap">{rupees(h[k])}</TableCell>)}
      <TableCell className="text-right whitespace-nowrap">{rupees(sum(h))}</TableCell>
    </TableRow>
  );
}

function PrecheckCard({ pc }: { pc: ThreeB['precheck'] }) {
  const cell = (v: Heads | null, h: Head, bad: boolean) => (
    <TableCell className={`text-right whitespace-nowrap ${bad ? 'font-semibold text-rose-600' : ''}`}>{v ? rupees(v[h]) : <span className="text-muted-foreground">-</span>}</TableCell>
  );
  return (
    <div className="glass rounded-2xl space-y-3 p-5">
      <h3 className="flex items-center gap-2 font-semibold"><ClipboardCheck className="h-4 w-4" /> 3B pre-check: books vs portal</h3>
      <p className="text-xs text-muted-foreground">Red = differs by more than ₹100. "-" = not downloaded yet.</p>
      <div className="glass rounded-2xl overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead />
              {HEADS.map((h) => <TableHead key={h} className="text-right">{HEAD_LABEL[h]}</TableHead>)}
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow className="bg-muted/30"><TableCell colSpan={4} className="text-xs font-semibold uppercase tracking-wide">Tax on sales (table 3.1a)</TableCell></TableRow>
            <TableRow><TableCell>ERP books</TableCell>{HEADS.map((h) => cell(pc.liability.erp, h, pc.liability.diff.includes(h)))}</TableRow>
            <TableRow><TableCell>Portal (from your GSTR-1)</TableCell>{HEADS.map((h) => cell(pc.liability.portal, h, pc.liability.diff.includes(h)))}</TableRow>
            <TableRow className="bg-muted/30"><TableCell colSpan={4} className="text-xs font-semibold uppercase tracking-wide">Credit on purchases (table 4)</TableCell></TableRow>
            <TableRow><TableCell>ERP books</TableCell>{HEADS.map((h) => cell(pc.itc.erp, h, pc.itc.diff.includes(h)))}</TableRow>
            <TableRow><TableCell>GSTR-2B (what you may claim)</TableCell>{HEADS.map((h) => cell(pc.itc.gstr2b, h, pc.itc.diff.includes(h)))}</TableRow>
            <TableRow><TableCell>Portal 3B draft</TableCell>{HEADS.map((h) => cell(pc.itc.portal, h, false))}</TableRow>
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

function BehindCard({ pc }: { pc: ThreeB['precheck'] }) {
  return (
    <div className="glass rounded-2xl space-y-3 p-5">
      <h3 className="font-semibold">The invoices behind the differences</h3>
      <div className="grid gap-4 lg:grid-cols-3">
        <MiniList title="Sales to fix in GSTR-1" rows={pc.salesBehind.map((s) => ({ k: s.number, a: s.partyName, gst: s.gst, why: s.why }))} />
        <MiniList title="Purchase bills not in 2B" rows={pc.billsBehind.map((b) => ({ k: b.invoiceNumber, a: b.partyName, gst: b.gst, why: b.why }))} />
        <MiniList title="In 2B but not in the books" rows={pc.unbookedBehind.map((u) => ({ k: u.invoiceNumber, a: u.partyName, gst: u.gst, why: '' }))} />
      </div>
    </div>
  );
}

function MiniList({ title, rows }: { title: string; rows: { k: string; a: string; gst: number; why: string }[] }) {
  return (
    <div className="rounded-lg border">
      <div className="border-b bg-muted/40 px-3 py-2 text-sm font-semibold">{title} ({rows.length})</div>
      {rows.length === 0 ? (
        <div className="p-3 text-xs text-muted-foreground">None</div>
      ) : (
        <div className="max-h-64 divide-y overflow-y-auto">
          {rows.map((r, i) => (
            <div key={`${r.k}-${i}`} className="flex items-start justify-between gap-2 px-3 py-1.5 text-xs">
              <div className="min-w-0">
                <div className="font-medium">{r.k}</div>
                <div className="truncate text-muted-foreground">{r.a}{r.why ? ` · ${r.why.replace(/_/g, ' ').toLowerCase()}` : ''}</div>
              </div>
              <div className="whitespace-nowrap font-mono">{rupees(r.gst)}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function Table5Card({ t5, period }: { t5: NonNullable<ThreeB['table5']>; period: string }) {
  const qc = useQueryClient();
  const toText = (n: number | undefined) => (n ? String(n) : '');
  const [inter, setInter] = useState(toText(t5.manual?.interState));
  const [intra, setIntra] = useState(toText(t5.manual?.intraState));
  const [note, setNote] = useState(t5.manual?.note ?? '');
  const num = (s: string) => (s.trim() === '' ? 0 : Number(s));
  const bad = [inter, intra].some((s) => s.trim() !== '' && (!Number.isFinite(Number(s)) || Number(s) < 0));
  const dirty =
    num(inter) !== (t5.manual?.interState ?? 0) || num(intra) !== (t5.manual?.intraState ?? 0) || note.trim() !== (t5.manual?.note ?? '');
  const save = useMutation({
    mutationFn: () => api('/gst-hub/3b/table5', { method: 'PUT', body: { period, interState: num(inter), intraState: num(intra), note } }),
    onSuccess: (r) => {
      toast.success(r ? 'Table 5 amounts saved' : 'Table 5 manual entry cleared');
      void qc.invalidateQueries({ queryKey: ['gst-hub', '3b', period] });
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  // Live total while typing, so the figure to type on the portal is right before saving.
  const totalInter = t5.books.interState + (bad ? 0 : num(inter));
  const totalIntra = t5.books.intraState + (bad ? 0 : num(intra));
  return (
    <div className="glass rounded-2xl space-y-3 p-5 text-sm">
      <div>
        <h3 className="font-semibold">Table 5: exempt, nil-rated and non-GST inward supplies</h3>
        <p className="mt-1 text-muted-foreground">
          Value only, no tax. Cut Bills raised in the ERP come in by themselves. For nil-rated farmer bills made outside the ERP (old Tally bills), type
          the month's total below - don't also enter those bills as Cut Bills, or they count twice.
        </p>
      </div>
      <div className="glass rounded-2xl overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead />
              <TableHead className="text-right">Inter-state</TableHead>
              <TableHead className="text-right">Intra-state</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow>
              <TableCell className="text-muted-foreground">Cut Bills (ERP)</TableCell>
              <TableCell className="text-right">{rupees(t5.books.interState)}</TableCell>
              <TableCell className="text-right">{rupees(t5.books.intraState)}</TableCell>
            </TableRow>
            <TableRow>
              <TableCell className="text-muted-foreground">Typed in (Tally bills)</TableCell>
              <TableCell className="text-right">
                <Input aria-label="Manual inter-state value" inputMode="decimal" value={inter} onChange={(e) => setInter(e.target.value)} placeholder="0" className="ml-auto h-8 w-36 text-right" />
              </TableCell>
              <TableCell className="text-right">
                <Input aria-label="Manual intra-state value" inputMode="decimal" value={intra} onChange={(e) => setIntra(e.target.value)} placeholder="0" className="ml-auto h-8 w-36 text-right" />
              </TableCell>
            </TableRow>
            <TableRow className="bg-muted/40 font-semibold">
              <TableCell>Type on the portal</TableCell>
              <TableCell className="text-right">{rupees(totalInter)}</TableCell>
              <TableCell className="text-right">{rupees(totalIntra)}</TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note, e.g. Tally bills 120-134" className="w-72" />
        <Button onClick={() => save.mutate()} disabled={save.isPending || bad || !dirty}>Save</Button>
        {bad && <span className="text-xs text-rose-600">Amounts must be numbers of 0 or more.</span>}
        {t5.manual?.updatedAt && !dirty && (
          <span className="text-xs text-muted-foreground">Saved by {t5.manual.updatedBy ?? '?'} on {shortDate(t5.manual.updatedAt)}</span>
        )}
      </div>
    </div>
  );
}

function ApprovalCard({ data, period }: { data: ThreeB; period: string }) {
  const qc = useQueryClient();
  const [note, setNote] = useState('');
  const [arn, setArn] = useState('');
  const a = data.approval;
  const done = () => void qc.invalidateQueries({ queryKey: ['gst-hub'] });
  const prepare = useMutation({
    mutationFn: () => api('/gst-hub/3b/prepare', { method: 'POST', body: { period } }),
    onSuccess: () => { toast.success('3B prepared. An owner can now approve it.'); done(); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  const decide = useMutation({
    mutationFn: (decision: 'APPROVED' | 'REJECTED' | 'FILED') => api(`/gst-hub/3b/${a!.id}/decide`, { method: 'POST', body: { decision, note, arn } }),
    onSuccess: (_r, d) => { toast.success(d === 'FILED' ? 'Marked as filed' : d === 'APPROVED' ? 'Approved for filing' : 'Rejected'); setNote(''); setArn(''); done(); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  const changed = a && a.status !== 'FILED' && Math.round(a.figures.depositTotal) !== Math.round(data.forecast.depositTotal);
  return (
    <div className="glass rounded-2xl space-y-3 p-5">
      <h3 className="flex items-center gap-2 font-semibold"><ClipboardCheck className="h-4 w-4" /> Approve before filing</h3>
      <p className="text-sm text-muted-foreground">
        Two-person rule: whoever prepares the 3B freezes these figures, an owner approves them, and only then is it filed on the portal (by your CA or
        with the OTP). Filing straight from the ERP will come once it has been tried in the sandbox.
      </p>
      {a ? (
        <div className="space-y-2 rounded-lg bg-muted/40 p-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <span className={`rounded-full px-2 py-0.5 text-xs font-bold ${STATUS_TONE[a.status]}`}>{a.status}</span>
            <span>
              Cash {rupees(a.figures.depositTotal)} · prepared by {a.preparedBy ?? '?'} on {shortDate(a.preparedAt)}
              {a.decidedBy && ` · ${a.status === 'REJECTED' ? 'rejected' : 'approved'} by ${a.decidedBy}`}
              {a.filedAt && ` · filed ${shortDate(a.filedAt)}${a.arn ? ` (ARN ${a.arn})` : ''}`}
            </span>
          </div>
          {a.note && <div className="text-xs text-muted-foreground">Note: {a.note}</div>}
          {changed && (
            <div className="text-xs font-semibold text-amber-700">
              The figures have changed since it was prepared (now {rupees(data.forecast.depositTotal)}). Prepare again before approving.
            </div>
          )}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">Not prepared yet for {periodLabel(period)}.</p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button onClick={() => prepare.mutate()} disabled={prepare.isPending || a?.status === 'FILED'}>
          {a ? 'Prepare again' : 'Prepare 3B for approval'}
        </Button>
        {a?.status === 'PREPARED' && (
          <>
            <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional)" className="w-56" />
            <Button variant="outline" className="border-emerald-400 text-emerald-700" onClick={() => decide.mutate('APPROVED')} disabled={decide.isPending}>
              <CheckCircle2 className="h-4 w-4" /> Approve
            </Button>
            <Button variant="outline" className="border-rose-300 text-rose-700" onClick={() => decide.mutate('REJECTED')} disabled={decide.isPending}>
              <XCircle className="h-4 w-4" /> Reject
            </Button>
          </>
        )}
        {a?.status === 'APPROVED' && (
          <>
            <Input value={arn} onChange={(e) => setArn(e.target.value)} placeholder="ARN from the portal (optional)" className="w-64" />
            <Button variant="outline" onClick={() => decide.mutate('FILED')} disabled={decide.isPending}>Mark as filed</Button>
          </>
        )}
      </div>
    </div>
  );
}

function HistoryCard({ data }: { data: ThreeB }) {
  if (!data.history.length) return null;
  return (
    <details className="glass rounded-2xl p-5">
      <summary className="flex cursor-pointer items-center gap-2 font-semibold"><History className="h-4 w-4" /> How the credit carried in was worked out</summary>
      <p className="mt-2 text-sm text-muted-foreground">
        Starting from the credit brought into April 2026 ({rupees(data.openingApril)}), every month since is run through the same set-off from the
        books. Reading the portal balance replaces this estimate with the real figure.
      </p>
      <div className="glass rounded-2xl mt-3 overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Month</TableHead>
              <TableHead className="text-right">Tax on sales</TableHead>
              <TableHead className="text-right">Credit</TableHead>
              <TableHead className="text-right">Cash</TableHead>
              <TableHead className="text-right">Credit carried out</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.history.map((h) => (
              <TableRow key={h.period}>
                <TableCell>{periodLabel(h.period)}</TableCell>
                <TableCell className="text-right">{rupees(h.liability)}</TableCell>
                <TableCell className="text-right">{rupees(h.itc)} <span className="text-xs text-muted-foreground">({h.itcFrom === '2B' ? '2B' : 'books'})</span></TableCell>
                <TableCell className="text-right">{rupees(h.cash)}</TableCell>
                <TableCell className="text-right">{rupees(h.carriedOut)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </details>
  );
}

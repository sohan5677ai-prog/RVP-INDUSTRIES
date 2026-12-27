import { useState } from 'react';
import { StatCard } from '@/components/StatCard';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AlertTriangle, CheckCircle2, Clock, CloudUpload, FileSearch, RefreshCw, XCircle, Zap, UploadCloud, Users, IndianRupee } from 'lucide-react';
import { api, getErrorMessage } from '@/lib/api';
import { rupees as rupeesRaw, shortDate } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Explainer } from './GstHubTabs';
import { periodLabel, recentPeriods } from './types';
import { confirmDialog } from '@/lib/confirm';
import { NativeSelect } from '@/components/ui/native-select';

const rupees = (v: number | string) => rupeesRaw(Math.round(Number(v) || 0));

type HsnRow = { num: number; hsn_sc: string; desc: string; uqc: string; qty: number; rt: number; txval: number; iamt: number; camt: number; samt: number };
type DocRow = { doc_num: number; doc_typ: string; docs: { num: number; from: string; to: string; totnum: number; canc: number; net_issue: number }[] };
type Preview = {
  period: string;
  gstin: string;
  counts: { b2b: number; cdnr: number; b2cs: number; nil: number; hsnB2b: number; hsnB2c: number; docs: number; eInvoiced: number; cancelled: number };
  totals: { taxable: number; tax: number };
  hsnB2b: HsnRow[];
  hsnB2c: HsnRow[];
  b2bManual: { number: string; date: string; party: string; gstin: string; taxable: number; tax: number }[];
  docTable: DocRow[];
  blockers: string[];
  warnings: string[];
  last: {
    refId: string;
    uploadedAt: string;
    by: string | null;
    mode: string;
    lastStatus: { at: string; status?: string; errors?: string } | null;
    laterFailure: { at: string; error: string | null } | null;
  } | null;
  statusText: Record<string, string>;
  auto: boolean;
  session: { active: boolean; mode: 'SANDBOX' | 'LIVE' };
};
type UploadResult = { refId: string; status: string; errors: string; mode: string };

export function Gstr1UploadTab({ goSettings }: { goSettings: () => void }) {
  const qc = useQueryClient();
  const [period, setPeriod] = useState(recentPeriods(1)[0]);
  const key = ['gst-hub', 'gstr1-upload', period];
  const { data, isLoading, isError, error } = useQuery({ queryKey: key, queryFn: () => api<Preview>(`/gst-hub/gstr1-upload?period=${period}`) });
  const refresh = () => void qc.invalidateQueries({ queryKey: ['gst-hub'] });

  const say = (r: UploadResult, what: string) => {
    const text = data?.statusText[r.status] ?? r.status;
    const sandbox = r.mode === 'SANDBOX' ? ' (sandbox test, TaxPro test GSTIN)' : '';
    if (r.status === 'P') toast.success(`${what}: ${text}${sandbox}. File it on gst.gov.in with the EVC OTP.`);
    else if (r.status === 'IP' || r.status === 'REC') toast.info(`${what}: ${text}${sandbox}. Press Check status in a minute.`);
    else toast.error(`${what}: ${text}${sandbox}. ${r.errors}`);
  };
  const upload = useMutation({
    mutationFn: () => api<UploadResult>('/gst-hub/sync-gstr1-upload', { method: 'POST', body: { period }, timeoutMs: 120_000 }),
    onSuccess: (r) => { say(r, `GSTR-1 ${periodLabel(period)} uploaded`); refresh(); },
    onError: (e) => { toast.error(getErrorMessage(e)); refresh(); },
  });
  const status = useMutation({
    mutationFn: () => api<UploadResult>('/gst-hub/check-gstr1-upload', { method: 'POST', body: { period }, timeoutMs: 60_000 }),
    onSuccess: (r) => { say(r, 'Status'); refresh(); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const confirmUpload = async () => {
    if (!data) return;
    const c = data.counts;
    const ok = await confirmDialog(
      `Upload GSTR-1 for ${periodLabel(period)} to the GST portal as a draft?\n\n` +
        `• ${c.b2b} invoices without e-invoice, ${c.cdnr} credit/debit notes, ${c.b2cs} B2C lines\n` +
        `• HSN table 12: ${c.hsnB2b} B2B + ${c.hsnB2c} B2C rows\n• Table 13: documents issued\n\n` +
        `This replaces what is saved for these tables on the portal for the month. It does not file the return. About 1 TaxPro credit.`,
    );
    if (ok) upload.mutate();
  };

  const busy = upload.isPending || status.isPending;
  const last = data?.last;
  const lastCode = last?.lastStatus?.status;

  return (
    <div className="space-y-5">
      <Explainer>
        The ERP builds your GSTR-1 from the books and saves it on the GST portal as a draft. Invoices with an e-invoice are already there (the
        portal copies them in), so it uploads only what the portal can't know: invoices without an e-invoice, B2C sales, nil/exempt sales, the
        <b> HSN summary (table 12)</b> in its B2B and B2C parts, and <b>documents issued (table 13)</b>. You then open gst.gov.in, look it over
        and <b>file with the EVC OTP</b>. Filing stays with you.
        {data?.auto ? ' It uploads by itself on the 9th at 10:30.' : ''}
      </Explainer>

      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1.5">
          <label htmlFor="gstr1-up-period" className="text-sm font-medium">Month</label>
          <NativeSelect id="gstr1-up-period" value={period} onChange={(e) => setPeriod(e.target.value)} className="block h-9">
            {recentPeriods(12).map((p) => <option key={p} value={p}>{periodLabel(p)}</option>)}
          </NativeSelect>
        </div>
        <Button onClick={confirmUpload} disabled={busy || !data || data.blockers.length > 0 || !data.session.active}>
          <CloudUpload className={`h-4 w-4 ${upload.isPending ? 'animate-pulse' : ''}`} /> {upload.isPending ? 'Uploading…' : 'Upload to portal'}
        </Button>
        <Button variant="outline" onClick={() => status.mutate()} disabled={busy || !last || !data?.session.active}>
          <RefreshCw className={`h-4 w-4 ${status.isPending ? 'animate-spin' : ''}`} /> Check status
        </Button>
        {data && !data.session.active && (
          <span className="text-sm text-muted-foreground">
            Log in to the GST portal first in <Button variant="link" size="inline" onClick={goSettings}>GST Login & Settings</Button>.
          </span>
        )}
        {data && !data.auto && (
          <span className="text-sm text-muted-foreground">
            <Zap className="mr-1 inline h-3.5 w-3.5" />
            To upload by itself on the 9th, switch on <Button variant="link" size="inline" onClick={goSettings}>Automate GSTR-1</Button>.
          </span>
        )}
      </div>

      {isLoading && <div className="p-8 text-center text-sm text-muted-foreground">Building GSTR-1 from the books…</div>}
      {isError && <div className="glass rounded-2xl p-6 text-sm text-rose-600">{getErrorMessage(error)}</div>}

      {data && (
        <>
          {last && (
            <div className={`flex flex-wrap items-center gap-3 rounded-xl border p-4 text-sm ${lastCode === 'P' ? 'border-emerald-300 bg-emerald-50/60 dark:bg-emerald-950/20' : lastCode === 'PE' || lastCode === 'ER' ? 'border-rose-300 bg-rose-50/60 dark:bg-rose-950/20' : 'border-amber-300 bg-amber-50/60 dark:bg-amber-950/20'}`}>
              {lastCode === 'P' ? <CheckCircle2 className="h-5 w-5 text-emerald-600" /> : lastCode === 'PE' || lastCode === 'ER' ? <XCircle className="h-5 w-5 text-rose-600" /> : <Clock className="h-5 w-5 text-amber-600" />}
              <div className="min-w-0 flex-1">
                <div className="font-semibold">
                  Last upload {shortDate(last.uploadedAt)} {new Date(last.uploadedAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}
                  {last.by ? ` by ${last.by}` : ''}{last.mode === 'SANDBOX' ? ' (sandbox test)' : ''}:{' '}
                  {lastCode ? data.statusText[lastCode] ?? lastCode : 'status not checked yet'}
                </div>
                {last.lastStatus?.errors && <div className="mt-1 text-rose-700 dark:text-rose-400">{last.lastStatus.errors}</div>}
                {lastCode === 'P' && <div className="mt-1 text-muted-foreground">Now open gst.gov.in → Returns → GSTR-1, check it, and file with the EVC OTP before the 11th.</div>}
                {last.laterFailure && <div className="mt-1 text-rose-700 dark:text-rose-400">A later upload failed {shortDate(last.laterFailure.at)}: {last.laterFailure.error}</div>}
                <div className="mt-1 font-mono text-xs text-muted-foreground">Reference {last.refId}</div>
              </div>
            </div>
          )}

          {data.blockers.length > 0 && (
            <div className="space-y-1 rounded-2xl border border-rose-300 bg-rose-50/60 p-4 text-sm dark:bg-rose-950/20">
              <div className="flex items-center gap-2 font-semibold text-rose-700 dark:text-rose-400"><AlertTriangle className="h-4 w-4" /> Fix these before uploading</div>
              <ul className="ml-6 list-disc space-y-0.5">{data.blockers.map((b) => <li key={b}>{b}</li>)}</ul>
            </div>
          )}
          {data.warnings.length > 0 && (
            <div className="space-y-1 rounded-2xl border border-amber-300 bg-amber-50/60 p-4 text-sm dark:bg-amber-950/20">
              <div className="font-semibold">Worth a look</div>
              <ul className="ml-6 list-disc space-y-0.5">{data.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <Tile icon={CheckCircle2} tone="forest" label="Already on portal (docs)" value={String(data.counts.eInvoiced)} hint="e-invoiced: the portal adds these" />
            <Tile icon={UploadCloud} tone="amber" label="ERP uploads (docs)" value={String(data.counts.b2b + data.counts.cdnr)} hint={`${data.counts.b2b} invoices, ${data.counts.cdnr} notes`} />
            <Tile icon={Users} tone="gold" label="B2C & nil (lines)" value={String(data.counts.b2cs + data.counts.nil)} hint={`${data.counts.b2cs} B2C, ${data.counts.nil} nil/exempt lines`} />
            <Tile icon={IndianRupee} tone="taupe" label="Month total" value={rupees(data.totals.taxable)} hint={`GST ${rupees(data.totals.tax)}${data.counts.cancelled ? ` · ${data.counts.cancelled} cancelled` : ''}`} />
          </div>

          <HsnTable title="Table 12 · HSN summary, B2B (to registered buyers)" rows={data.hsnB2b} />
          <HsnTable title="Table 12 · HSN summary, B2C (to unregistered buyers)" rows={data.hsnB2c} />

          {data.b2bManual.length > 0 && (
            <div className="space-y-2">
              <h3 className="font-semibold">B2B invoices without an e-invoice ({data.b2bManual.length}), uploaded by the ERP</h3>
              <div className="glass rounded-2xl overflow-x-auto">
                <Table>
                  <TableHeader><TableRow><TableHead>Invoice</TableHead><TableHead>Date</TableHead><TableHead>Buyer</TableHead><TableHead>GSTIN</TableHead><TableHead className="text-right">Taxable</TableHead><TableHead className="text-right">GST</TableHead></TableRow></TableHeader>
                  <TableBody>
                    {data.b2bManual.map((r) => (
                      <TableRow key={r.number}>
                        <TableCell className="font-mono text-xs">{r.number}</TableCell>
                        <TableCell>{shortDate(r.date)}</TableCell>
                        <TableCell>{r.party}</TableCell>
                        <TableCell className="font-mono text-xs">{r.gstin}</TableCell>
                        <TableCell className="text-right">{rupees(r.taxable)}</TableCell>
                        <TableCell className="text-right">{rupees(r.tax)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </div>
          )}

          <div className="space-y-2">
            <h3 className="flex items-center gap-2 font-semibold"><FileSearch className="h-4 w-4" /> Table 13 · Documents issued</h3>
            {data.docTable.length === 0 ? (
              <p className="text-sm text-muted-foreground">No documents this month.</p>
            ) : (
              <div className="glass rounded-2xl overflow-x-auto">
                <Table>
                  <TableHeader><TableRow><TableHead>Type</TableHead><TableHead>From</TableHead><TableHead>To</TableHead><TableHead className="text-right">Total</TableHead><TableHead className="text-right">Cancelled</TableHead><TableHead className="text-right">Net issued</TableHead></TableRow></TableHeader>
                  <TableBody>
                    {data.docTable.flatMap((t) => t.docs.map((d) => (
                      <TableRow key={`${t.doc_num}-${d.num}`}>
                        <TableCell>{t.doc_typ}</TableCell>
                        <TableCell className="font-mono text-xs">{d.from}</TableCell>
                        <TableCell className="font-mono text-xs">{d.to}</TableCell>
                        <TableCell className="text-right">{d.totnum}</TableCell>
                        <TableCell className="text-right">{d.canc}</TableCell>
                        <TableCell className="text-right">{d.net_issue}</TableCell>
                      </TableRow>
                    )))}
                  </TableBody>
                </Table>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function Tile({ label, value, hint, icon, tone }: { label: string; value: string; hint: string; icon?: React.ComponentType<{ className?: string }>; tone?: 'amber' | 'forest' | 'gold' | 'taupe' }) {
  return <StatCard label={label} value={value} hint={hint} icon={icon} tone={tone} />;
}

function HsnTable({ title, rows }: { title: string; rows: HsnRow[] }) {
  return (
    <div className="space-y-2">
      <h3 className="font-semibold">{title}</h3>
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nothing this month.</p>
      ) : (
        <div className="glass rounded-2xl overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>HSN</TableHead><TableHead>Description</TableHead><TableHead>UQC</TableHead><TableHead className="text-right">Quantity</TableHead>
                <TableHead className="text-right">Rate</TableHead><TableHead className="text-right">Taxable</TableHead><TableHead className="text-right">IGST</TableHead>
                <TableHead className="text-right">CGST</TableHead><TableHead className="text-right">SGST</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={`${r.hsn_sc}-${r.rt}`}>
                  <TableCell className="font-mono">{r.hsn_sc}</TableCell>
                  <TableCell>{r.desc}</TableCell>
                  <TableCell>{r.uqc}</TableCell>
                  <TableCell className="text-right">{r.qty.toLocaleString('en-IN')}</TableCell>
                  <TableCell className="text-right">{r.rt}%</TableCell>
                  <TableCell className="text-right">{rupees(r.txval)}</TableCell>
                  <TableCell className="text-right">{rupees(r.iamt)}</TableCell>
                  <TableCell className="text-right">{rupees(r.camt)}</TableCell>
                  <TableCell className="text-right">{rupees(r.samt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}

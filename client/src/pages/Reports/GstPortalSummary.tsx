import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ArrowDownLeft, ArrowUpRight, Banknote, Landmark, RefreshCw, Scale, ShieldCheck, AlertTriangle } from 'lucide-react';
import { api, getErrorMessage } from '@/lib/api';
import { rupees, shortDate } from '@/lib/format';
import { StatCard } from '@/components/StatCard';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from '@/components/ui/table';

type Heads = { igst: number; cgst: number; sgst: number };
type PortalMonth = {
  period: string;
  arn: string | null;
  filedOn: string | null;
  liability: Heads;
  rcm: Heads;
  itcClaimed: Heads;
  itcUsed: Heads;
  cashPaid: Heads;
  openingItc: Heads;
  closingItc: Heads;
  taxable: number | null;
  exempt: number | null;
};
type PortalSummaryData = {
  fy: string;
  period: string | null;
  pulledAt: { itc: string | null; tax: string | null; cash: string | null };
  hasLedgers: boolean;
  months: PortalMonth[];
  notFiled: string[];
  totals: {
    liability: Heads;
    rcm: Heads;
    totalLiability: Heads;
    itcClaimed: Heads;
    openingItc: Heads;
    itcAvailable: Heads;
    itcUsed: Heads;
    cashPaid: Heads;
    closingItc: Heads;
    taxable: number | null;
    taxableMonths: number;
  };
  books: { liability: number; itc: number } | null;
};

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const periodLabel = (p: string) => `${MON[Number(p.slice(0, 2)) - 1]} ${p.slice(2)}`;
const t = (h: Heads) => Math.round((h.igst + h.cgst + h.sgst) * 100) / 100;
const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '-';

const Num = ({ v, bold }: { v: number; bold?: boolean }) => (
  <span className={'font-mono tabular-nums ' + (bold ? 'font-semibold' : '')}>{Math.abs(v) < 0.005 ? '–' : rupees(v)}</span>
);

function Row({ label, value, strong, muted }: { label: string; value: number; strong?: boolean; muted?: boolean }) {
  return (
    <div
      className={
        'flex items-baseline justify-between py-1.5 ' +
        (strong ? 'font-semibold text-foreground' : muted ? 'text-xs text-muted-foreground font-medium' : 'text-foreground/90')
      }
    >
      <span>{label}</span>
      <Num v={value} bold={strong} />
    </div>
  );
}

/**
 * 3B & Payment summary as filed on the GST portal: built from the portal's
 * liability, credit and cash ledgers (every filed GSTR-3B), not the books.
 */
export function GstPortalSummary({ fyStart, period }: { fyStart: number; period: string | null }) {
  const qc = useQueryClient();
  const fy = `${fyStart}-${String((fyStart + 1) % 100).padStart(2, '0')}`;
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['gst-hub', '3b-portal', fy, period],
    queryFn: () => api<PortalSummaryData>(`/gst-hub/3b/portal-summary?fy=${fy}${period ? `&period=${period}` : ''}`, { timeoutMs: 120_000 }),
  });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['gst-hub', '3b-portal'] });
    void qc.invalidateQueries({ queryKey: ['gst-hub', 'ledgers'] });
  };
  const syncLedgers = useMutation({
    mutationFn: () =>
      api<{ saved: boolean; cash: { error?: string }; itc: { error?: string }; tax: { error?: string } }>('/gst-hub/ledgers/sync', {
        method: 'POST',
        body: { fy },
        timeoutMs: 120_000,
      }),
    onSuccess: (r) => {
      const errs = (['cash', 'itc', 'tax'] as const).filter((k) => r[k]?.error).map((k) => `${k.toUpperCase()}: ${r[k].error}`);
      if (errs.length) toast.warning(`GST portal: ${errs.join(' · ')}`);
      else toast.success(r.saved ? 'Portal ledgers read.' : 'Sandbox test worked (not saved).');
      refresh();
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  const pullFiled = useMutation({
    mutationFn: () =>
      api<{ saved: boolean; asked: number; done: string[]; failed: { period: string; error: string }[] }>('/gst-hub/3b/pull-filed', {
        method: 'POST',
        body: { fy },
        timeoutMs: 180_000,
      }),
    onSuccess: (r) => {
      if (r.failed.length) toast.warning(`Read ${r.done.length} of ${r.asked}. ${r.failed.map((f) => `${periodLabel(f.period)}: ${f.error}`).join(' · ')}`);
      else toast.success(r.asked ? `Read ${r.done.length} filed 3B return(s).` : 'All filed returns already read.');
      refresh();
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  if (isLoading) return <Card className="p-8 text-center text-muted-foreground">Reading the portal figures…</Card>;
  if (isError || !data) return <Card className="p-8 text-center text-muted-foreground">{getErrorMessage(error)}</Card>;

  const tot = data.totals;
  const months = data.months;
  const missingTaxable = months.filter((m) => m.taxable === null).length;
  const cashTotal = t(tot.cashPaid);
  const actions = (
    <div className="flex flex-wrap gap-2">
      <Button size="sm" variant="outline" onClick={() => syncLedgers.mutate()} disabled={syncLedgers.isPending}>
        <RefreshCw className={'h-4 w-4 ' + (syncLedgers.isPending ? 'animate-spin' : '')} /> Refresh from portal (3 credits)
      </Button>
      {missingTaxable > 0 && (
        <Button size="sm" variant="outline" onClick={() => pullFiled.mutate()} disabled={pullFiled.isPending}>
          <RefreshCw className={'h-4 w-4 ' + (pullFiled.isPending ? 'animate-spin' : '')} /> Get taxable values ({missingTaxable} credit{missingTaxable > 1 ? 's' : ''})
        </Button>
      )}
    </div>
  );

  if (!data.hasLedgers) {
    return (
      <Card className="p-6 flex flex-wrap items-center justify-between gap-3">
        <div className="text-sm text-muted-foreground">
          The GST portal ledgers for FY {fy} have not been read yet. Log in to the GST portal (GST Login &amp; Settings) and refresh.
        </div>
        {actions}
      </Card>
    );
  }

  const first = months[0];
  const last = months[months.length - 1];
  const span = months.length ? (months.length === 1 ? periodLabel(first.period) : `${periodLabel(first.period)} – ${periodLabel(last.period)}`) : '';
  const totalLiab = t(tot.totalLiability);
  const gap = (portal: number, books: number) => {
    const d = Math.round(books - portal);
    return d === 0 ? 'same as the portal' : `${d > 0 ? '+' : '−'}${rupees(Math.abs(d))} vs portal`;
  };

  return (
    <div className="space-y-4">
      <Card className="p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-500/10 text-emerald-700 dark:text-emerald-400">
            <ShieldCheck className="h-5 w-5" />
          </div>
          <div className="text-sm">
            <div className="font-semibold text-foreground">
              As filed on the GST portal{months.length ? ` · ${months.length} GSTR-3B return${months.length > 1 ? 's' : ''} (${span})` : ''}
            </div>
            <div className="text-xs text-muted-foreground">
              From the portal's liability, credit and cash ledgers, read {when(data.pulledAt.itc)}. Returns filed after that show up on refresh.
            </div>
          </div>
        </div>
        {actions}
      </Card>

      {data.notFiled.length > 0 && (
        <Card className="p-3 flex items-center gap-2 text-sm border-amber-300 bg-amber-50 text-amber-900 dark:bg-amber-950/30 dark:text-amber-200">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          Not in the portal ledgers (not filed, or filed after the last refresh): {data.notFiled.map(periodLabel).join(', ')}.
        </Card>
      )}

      {months.length === 0 ? (
        <Card className="p-8 text-center text-muted-foreground">No GSTR-3B filed for this period yet.</Card>
      ) : (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-5 gap-4">
            <StatCard
              label="Output Tax (3B)"
              value={rupees(totalLiab)}
              icon={ArrowUpRight}
              tone="rose"
              hint={tot.taxable !== null ? `Taxable ${rupees(tot.taxable)}` : `Taxable read for ${tot.taxableMonths} of ${months.length} month(s)`}
            />
            <StatCard label="ITC Claimed (Table 4)" value={rupees(t(tot.itcClaimed))} icon={ArrowDownLeft} tone="forest" hint="Credit taken in the filed returns" />
            <StatCard label="Opening ITC (Portal)" value={rupees(t(tot.openingItc))} icon={Scale} tone="forest" hint={`Credit ledger before ${periodLabel(first.period)} 3B`} />
            <StatCard
              label="Paid in Cash"
              value={rupees(cashTotal)}
              icon={Banknote}
              tone="clay"
              hint={`IGST ${rupees(tot.cashPaid.igst)} · CGST ${rupees(tot.cashPaid.cgst)} · SGST ${rupees(tot.cashPaid.sgst)}`}
            />
            <StatCard label="ITC Balance Now" value={rupees(t(tot.closingItc))} icon={Landmark} tone="gold" hint={`Carried forward after ${periodLabel(last.period)} 3B`} />
          </div>

          <Card className="p-0 overflow-hidden">
            <div className="px-5 py-3 border-b bg-muted/50 flex items-center gap-2">
              <Scale className="h-4 w-4 text-primary" />
              <h2 className="text-sm font-bold uppercase tracking-wider text-foreground">Tax Liability Working (as filed)</h2>
            </div>
            <div className="px-5 py-3 divide-y divide-border/60 text-sm">
              <Row label="Output tax declared, table 3.1(a) (A)" value={t(tot.liability)} />
              <Row label="Add: Reverse charge, table 3.1(d) (B)" value={t(tot.rcm)} />
              <Row label="Total tax liability (A + B)" value={totalLiab} strong />
              <Row label="Less: Opening ITC brought forward" value={-t(tot.openingItc)} />
              <Row label="Less: ITC claimed this period (C)" value={-t(tot.itcClaimed)} />
              <Row label="Total available ITC (Opening + Claimed)" value={t(tot.itcAvailable)} muted />
              <Row label="ITC used in the set-off" value={t(tot.itcUsed)} muted />
              <div className="flex items-baseline justify-between pt-3">
                <span className="font-bold text-foreground">Tax paid in cash</span>
                <span className="font-mono font-bold tabular-nums text-lg text-rose-600 dark:text-rose-400">{rupees(cashTotal)}</span>
              </div>
              <Row label="ITC carried forward" value={t(tot.closingItc)} muted />
              {data.books && (
                <div className="pt-2 text-xs text-muted-foreground">
                  Books for the same months: tax {rupees(data.books.liability)} ({gap(t(tot.liability), data.books.liability)}), ITC{' '}
                  {rupees(data.books.itc)} ({gap(t(tot.itcClaimed), data.books.itc)}).
                </div>
              )}
            </div>
          </Card>

          <Card className="p-0 overflow-hidden">
            <div className="px-5 py-3 border-b bg-muted/50">
              <h2 className="text-sm font-bold uppercase tracking-wider text-foreground">By tax head</h2>
            </div>
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow className="bg-muted/30">
                    <TableHead />
                    <TableHead className="text-right">IGST</TableHead>
                    <TableHead className="text-right">CGST</TableHead>
                    <TableHead className="text-right">SGST</TableHead>
                    <TableHead className="text-right">Total</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(
                    [
                      ['Tax liability (incl. RCM)', tot.totalLiability],
                      ['Opening ITC', tot.openingItc],
                      ['ITC claimed', tot.itcClaimed],
                      ['ITC used', tot.itcUsed],
                      ['Paid in cash', tot.cashPaid],
                      ['ITC carried forward', tot.closingItc],
                    ] as [string, Heads][]
                  ).map(([label, h]) => (
                    <TableRow key={label}>
                      <TableCell className="font-medium">{label}</TableCell>
                      <TableCell className="text-right"><Num v={h.igst} /></TableCell>
                      <TableCell className="text-right"><Num v={h.cgst} /></TableCell>
                      <TableCell className="text-right"><Num v={h.sgst} /></TableCell>
                      <TableCell className="text-right"><Num v={t(h)} bold /></TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </Card>

          <Card className="p-0 overflow-hidden">
            <div className="px-5 py-3 border-b bg-muted/50">
              <h2 className="text-sm font-bold uppercase tracking-wider text-foreground">Filed returns, month by month</h2>
            </div>
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow className="bg-muted/30">
                    <TableHead>Month</TableHead>
                    <TableHead>ARN</TableHead>
                    <TableHead>Filed on</TableHead>
                    <TableHead className="text-right">Taxable</TableHead>
                    <TableHead className="text-right">Tax</TableHead>
                    <TableHead className="text-right">ITC claimed</TableHead>
                    <TableHead className="text-right">ITC used</TableHead>
                    <TableHead className="text-right">Cash paid</TableHead>
                    <TableHead className="text-right">ITC balance</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {months.map((m) => (
                    <TableRow key={m.period}>
                      <TableCell className="whitespace-nowrap font-medium">{periodLabel(m.period)}</TableCell>
                      <TableCell className="font-mono text-xs">{m.arn ?? '-'}</TableCell>
                      <TableCell className="whitespace-nowrap">{m.filedOn ? shortDate(m.filedOn) : '-'}</TableCell>
                      <TableCell className="text-right">{m.taxable === null ? <span className="text-muted-foreground">-</span> : <Num v={m.taxable} />}</TableCell>
                      <TableCell className="text-right" title={t(m.rcm) ? `incl. reverse charge ${rupees(t(m.rcm))}` : undefined}>
                        <Num v={t(m.liability) + t(m.rcm)} />
                      </TableCell>
                      <TableCell className="text-right"><Num v={t(m.itcClaimed)} /></TableCell>
                      <TableCell className="text-right"><Num v={t(m.itcUsed)} /></TableCell>
                      <TableCell className="text-right"><Num v={t(m.cashPaid)} bold /></TableCell>
                      <TableCell className="text-right"><Num v={t(m.closingItc)} /></TableCell>
                    </TableRow>
                  ))}
                </TableBody>
                <TableFooter>
                  <TableRow className="bg-muted/50 font-semibold">
                    <TableCell colSpan={3}>Total ({months.length})</TableCell>
                    <TableCell className="text-right">{tot.taxable === null ? '' : <Num v={tot.taxable} bold />}</TableCell>
                    <TableCell className="text-right"><Num v={totalLiab} bold /></TableCell>
                    <TableCell className="text-right"><Num v={t(tot.itcClaimed)} bold /></TableCell>
                    <TableCell className="text-right"><Num v={t(tot.itcUsed)} bold /></TableCell>
                    <TableCell className="text-right"><Num v={cashTotal} bold /></TableCell>
                    <TableCell className="text-right"><Num v={t(tot.closingItc)} bold /></TableCell>
                  </TableRow>
                </TableFooter>
              </Table>
            </div>
          </Card>
        </>
      )}
    </div>
  );
}

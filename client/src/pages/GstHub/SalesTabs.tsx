import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { RefreshCw, ShieldCheck, FileSearch, AlertTriangle, CheckCircle2, ListOrdered, Info } from 'lucide-react';
import { api, getErrorMessage } from '@/lib/api';
import { rupees as rupeesRaw, shortDate } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Explainer, GstinEditor } from './GstHubTabs';
import {
  SALE_FLAG_FIX,
  SALE_FLAG_LABEL,
  SALE_STATUS_LABEL,
  SALE_STATUS_TONE,
  periodLabel,
  type SaleDoc,
  type SaleDocStatus,
  type SaleFlag,
  type SalesResp,
} from './types';

/** GST Hub shows whole rupees: paise add noise to tax figures read at a glance. */
const rupees = (v: number | string) => rupeesRaw(Math.round(Number(v) || 0));

const KIND_LABEL = { INV: 'Invoice', CN: 'Credit note', DN: 'Debit note' } as const;

function SaleStatusPill({ s }: { s: SaleDocStatus }) {
  return <span className={`inline-block whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-semibold ${SALE_STATUS_TONE[s]}`}>{SALE_STATUS_LABEL[s]}</span>;
}

function Empty({ children }: { children: React.ReactNode }) {
  return <div className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">{children}</div>;
}

export function useSales() {
  return useQuery({ queryKey: ['gst-hub', 'sales'], queryFn: () => api<SalesResp>('/gst-hub/sales'), staleTime: 30_000 });
}

const FILTERS: Array<{ key: 'PROBLEM' | 'ALL' | SaleDocStatus; label: string }> = [
  { key: 'PROBLEM', label: 'Problems' },
  { key: 'ALL', label: 'All' },
  { key: 'MANUAL_ENTRY', label: 'Type in GSTR-1' },
  { key: 'AUTO_EXPECTED', label: 'E-invoice (auto)' },
  { key: 'NOT_ON_PORTAL', label: 'Missing on portal' },
  { key: 'ON_PORTAL', label: 'On portal' },
  { key: 'OTHER_TABLE', label: 'Exempt / unregistered' },
];

const isProblem = (d: SaleDoc) => d.status === 'NOT_ON_PORTAL' || d.flags.length > 0;

// ── GSTR-1 check ────────────────────────────────────────────────────────────

export function SalesCheckTab({ sessionActive, goSettings }: { sessionActive: boolean; goSettings: () => void }) {
  const qc = useQueryClient();
  const { data, isLoading, isError, error } = useSales();
  const [period, setPeriod] = useState<string>('');
  const [filter, setFilter] = useState<(typeof FILTERS)[number]['key']>('PROBLEM');
  const p = period || data?.summary.period || data?.periods[0]?.period || '';

  const pull = useMutation({
    mutationFn: () =>
      api<{ mode: string; saved: boolean; invoices: number; notes: number }>('/gst-hub/sync-gstr1', { method: 'POST', body: { period: p }, timeoutMs: 120_000 }),
    onSuccess: (r) => {
      if (r.saved) toast.success(`GSTR-1 ${periodLabel(p)} downloaded: ${r.invoices} invoices, ${r.notes} credit/debit notes on the portal.`);
      else toast.success(`Sandbox test worked: GSTR-1 returned ${r.invoices} test invoices and ${r.notes} notes (not saved, they belong to TaxPro's test GSTIN).`);
      void qc.invalidateQueries({ queryKey: ['gst-hub'] });
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const inPeriod = useMemo(() => (data?.docs ?? []).filter((d) => d.period === p), [data, p]);
  const rows = useMemo(
    () => inPeriod.filter((d) => (filter === 'ALL' ? true : filter === 'PROBLEM' ? isProblem(d) : d.status === filter)),
    [inPeriod, filter],
  );
  const extra = (data?.extraOnPortal ?? []).filter((d) => d.period === p);
  const row = data?.periods.find((r) => r.period === p);
  const flagCounts = useMemo(() => {
    const m = new Map<SaleFlag, number>();
    for (const d of inPeriod) for (const f of d.flags) m.set(f, (m.get(f) ?? 0) + 1);
    return [...m.entries()];
  }, [inPeriod]);

  if (isLoading) return <div className="p-8 text-center text-sm text-muted-foreground">Loading…</div>;
  if (isError) return <Empty>{getErrorMessage(error)}</Empty>;
  if (!data || data.periods.length === 0) return <Empty>No sale invoices since 1 Apr 2026.</Empty>;

  const pulled = row?.pulled.B2B;
  const problems = inPeriod.filter(isProblem).length + extra.length;

  return (
    <div className="space-y-5">
      <Explainer>
        <b>GSTR-1</b> is RVP's own sales return, due on the <b>11th</b> of the next month. Every invoice with an e-invoice (IRN) is copied into it by the
        portal automatically; invoices without one have to be typed in. Your buyers can only claim the GST on what is in your GSTR-1, so a mistake here
        becomes their problem, and then yours when they hold back payment. This page checks every invoice and credit note for free from the books, and
        after you press <b>Download GSTR-1</b> (about 2 TaxPro credits) it compares them one by one with what is really on the portal.
      </Explainer>

      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1.5">
          <label htmlFor="gstr1-period" className="text-sm font-medium">Month</label>
          <select id="gstr1-period" value={p} onChange={(e) => setPeriod(e.target.value)} className="block h-9 rounded-md border bg-background px-3 text-sm">
            {data.periods.map((r) => (
              <option key={r.period} value={r.period}>{periodLabel(r.period)} ({r.docs})</option>
            ))}
          </select>
        </div>
        <Button onClick={() => pull.mutate()} disabled={pull.isPending || !sessionActive}>
          <RefreshCw className={`h-4 w-4 ${pull.isPending ? 'animate-spin' : ''}`} /> Download GSTR-1
        </Button>
        {!sessionActive && (
          <span className="text-sm text-muted-foreground">
            Log in to the GST portal first in <button className="text-primary hover:underline" onClick={goSettings}>Login & Settings</button>.
          </span>
        )}
      </div>

      {row && (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <Tile label={`Due ${shortDate(row.due)}`} value={`${row.docs} documents`} hint={`Taxable ${rupees(row.taxable)}, GST ${rupees(row.gst)}`} icon={FileSearch} />
          <Tile
            label="Portal comparison"
            value={pulled ? `${row.onPortal} of ${row.b2b} found` : 'Not downloaded'}
            hint={pulled ? `Downloaded ${shortDate(pulled)}` : 'Press Download GSTR-1 to compare'}
            icon={pulled ? CheckCircle2 : Info}
            tone={pulled ? (row.notOnPortal ? 'rose' : 'forest') : undefined}
          />
          <Tile label="To type in by hand" value={`${row.manual}`} hint="No e-invoice, so the portal won't add them" icon={ListOrdered} tone={row.manual ? 'gold' : undefined} />
          <Tile label="Problems" value={`${problems}`} hint={problems ? 'Fix before the 11th' : 'Nothing to fix'} icon={AlertTriangle} tone={problems ? 'rose' : 'forest'} />
        </div>
      )}

      {flagCounts.length > 0 && (
        <div className="space-y-2 rounded-xl border border-rose-200 bg-rose-50/60 p-4 dark:bg-rose-950/20">
          <div className="font-semibold">What to fix in {periodLabel(p)}</div>
          <ul className="space-y-1.5 text-sm">
            {flagCounts.map(([f, n]) => (
              <li key={f}>
                <b>{SALE_FLAG_LABEL[f]} ({n})</b>: <span className="text-muted-foreground">{SALE_FLAG_FIX[f]}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        {FILTERS.map((f) => {
          const n = f.key === 'ALL' ? inPeriod.length : f.key === 'PROBLEM' ? inPeriod.filter(isProblem).length : inPeriod.filter((d) => d.status === f.key).length;
          return (
            <Button key={f.key} size="sm" variant={filter === f.key ? 'default' : 'outline'} onClick={() => setFilter(f.key)}>
              {f.label} <span className="ml-1 opacity-70">{n}</span>
            </Button>
          );
        })}
      </div>

      {rows.length === 0 ? (
        <Empty>{filter === 'PROBLEM' ? `No problems found in ${periodLabel(p)}.` : 'Nothing here.'}</Empty>
      ) : (
        <div className="overflow-x-auto rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Document</TableHead>
                <TableHead>Buyer</TableHead>
                <TableHead className="text-right">Taxable</TableHead>
                <TableHead className="text-right">GST</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Portal</TableHead>
                <TableHead>Problems</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((d) => (
                <TableRow key={`${d.kind}-${d.id}`}>
                  <TableCell className="whitespace-nowrap">
                    <div className="font-medium">{d.number}</div>
                    <div className="text-xs text-muted-foreground">{KIND_LABEL[d.kind]} · {shortDate(d.date)}{d.product ? ` · ${d.product}` : ''}</div>
                  </TableCell>
                  <TableCell>
                    <div>{d.partyName}</div>
                    {d.flags.includes('BAD_GSTIN') || d.flags.includes('GSTIN_TYPO') ? (
                      <div className="mt-1"><GstinEditor partyId={d.partyId} current={d.gstin} /></div>
                    ) : (
                      <div className="font-mono text-xs text-muted-foreground">{d.gstin ?? 'no GSTIN'}</div>
                    )}
                  </TableCell>
                  <TableCell className="text-right whitespace-nowrap">{rupees(d.kind === 'CN' ? -d.taxable : d.taxable)}</TableCell>
                  <TableCell className="text-right whitespace-nowrap">{rupees(d.kind === 'CN' ? -d.gst : d.gst)}</TableCell>
                  <TableCell><SaleStatusPill s={d.status} /></TableCell>
                  <TableCell className="text-xs whitespace-nowrap">
                    {d.portal ? (
                      <>
                        <div>{rupees(d.portal.taxable)} + {rupees(d.portal.tax)}</div>
                        <div className="text-muted-foreground">{d.portal.source === 'e-Invoice' ? 'from e-invoice' : 'typed in'}</div>
                      </>
                    ) : (
                      <span className="text-muted-foreground">-</span>
                    )}
                  </TableCell>
                  <TableCell className="text-xs">
                    {d.flags.length ? (
                      <div className="flex flex-wrap gap-1">
                        {d.flags.map((f) => (
                          <span key={f} title={SALE_FLAG_FIX[f]} className="rounded bg-rose-600/12 px-1.5 py-0.5 font-semibold text-rose-700 dark:text-rose-400">
                            {SALE_FLAG_LABEL[f]}
                          </span>
                        ))}
                      </div>
                    ) : d.status === 'NOT_ON_PORTAL' ? (
                      <span className="text-rose-600">Add it in GSTR-1 before filing</span>
                    ) : (
                      <span className="text-muted-foreground">-</span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      {extra.length > 0 && (
        <div className="space-y-2">
          <h3 className="font-semibold">On the portal but not in the ERP ({extra.length})</h3>
          <div className="overflow-x-auto rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Number</TableHead>
                  <TableHead>GSTIN</TableHead>
                  <TableHead className="text-right">Taxable</TableHead>
                  <TableHead className="text-right">GST</TableHead>
                  <TableHead>Likely reason</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {extra.map((d) => (
                  <TableRow key={`${d.kind}-${d.number}-${d.ctin}`}>
                    <TableCell className="whitespace-nowrap font-medium">{d.number}<div className="text-xs text-muted-foreground">{d.date ? shortDate(d.date) : ''}</div></TableCell>
                    <TableCell className="font-mono text-xs">{d.ctin}</TableCell>
                    <TableCell className="text-right">{rupees(d.taxable)}</TableCell>
                    <TableCell className="text-right">{rupees(d.tax)}</TableCell>
                    <TableCell className="text-xs">{d.reason}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      )}

      <NumberingCard data={data} />
    </div>
  );
}

function NumberingCard({ data }: { data: SalesResp }) {
  if (!data.numbering.length) return null;
  return (
    <div className="space-y-3 rounded-xl border p-5">
      <h3 className="flex items-center gap-2 font-semibold"><ListOrdered className="h-4 w-4" /> Invoice numbering (GSTR-1 table 13, Documents Issued)</h3>
      <p className="text-sm text-muted-foreground">
        GSTR-1 asks for the first and last invoice number of the year and how many were cancelled. A number that was skipped and never issued must also be
        reported as cancelled, or the portal shows fewer invoices than your range.
      </p>
      <div className="overflow-x-auto rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Series</TableHead>
              <TableHead>Year</TableHead>
              <TableHead>Range</TableHead>
              <TableHead className="text-right">Total</TableHead>
              <TableHead>Withdrawn in the ERP</TableHead>
              <TableHead>Missing numbers</TableHead>
              <TableHead className="text-right">Report as cancelled</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.numbering.map((n) => (
              <TableRow key={`${n.series}-${n.fy}`}>
                <TableCell className="font-semibold">{n.series}</TableCell>
                <TableCell>{n.fy}</TableCell>
                <TableCell className="whitespace-nowrap">{n.series}/{String(n.from).padStart(2, '0')} to {n.series}/{String(n.to).padStart(2, '0')}</TableCell>
                <TableCell className="text-right">{n.issued}</TableCell>
                <TableCell className="text-xs">{n.voided.length ? n.voided.join(', ') : '-'}</TableCell>
                <TableCell className={`text-xs ${n.gaps.length ? 'font-semibold text-rose-600' : ''}`}>{n.gaps.length ? n.gaps.join(', ') : 'none'}</TableCell>
                <TableCell className="text-right font-semibold">{n.voided.length + n.gaps.length}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

const TONES = {
  rose: 'border-rose-200 bg-rose-50/60 dark:bg-rose-950/20',
  forest: 'border-emerald-200 bg-emerald-50/60 dark:bg-emerald-950/20',
  gold: 'border-amber-200 bg-amber-50/60 dark:bg-amber-950/20',
} as const;

function Tile({ label, value, hint, icon: Icon, tone }: { label: string; value: string; hint: string; icon: typeof Info; tone?: keyof typeof TONES }) {
  return (
    <div className={`rounded-xl border p-4 ${tone ? TONES[tone] : ''}`}>
      <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground"><Icon className="h-4 w-4" /> {label}</div>
      <div className="mt-1 text-xl font-bold">{value}</div>
      <div className="text-xs text-muted-foreground">{hint}</div>
    </div>
  );
}

// ── Buyer health ────────────────────────────────────────────────────────────

type Buyer = {
  partyId: string;
  partyName: string;
  gstin: string | null;
  invoices: number;
  urs: number;
  taxable: number;
  gst: number;
  lastInvoice: string;
  flagged: number;
  unregistered: boolean;
  score: number | null;
  grade: string | null;
  reasons: string[];
  checkedDaysAgo: number | null;
  health: null | {
    registration: string | null;
    legalName: string | null;
    cancelledOn: string | null;
    gstr1Filed12: number;
    gstr3bFiled12: number;
    periodsChecked: number;
    checkedAt: string;
  };
};

const GRADE_TONE: Record<string, string> = {
  A: 'bg-emerald-600 text-white',
  B: 'bg-sky-600 text-white',
  C: 'bg-orange-500 text-white',
  D: 'bg-rose-600 text-white',
};

export function BuyersTab() {
  const qc = useQueryClient();
  const { data, isLoading } = useQuery({ queryKey: ['gst-hub', 'buyers'], queryFn: () => api<{ buyers: Buyer[] }>('/gst-hub/buyers') });
  const [showUrs, setShowUrs] = useState(false);
  const check = useMutation({
    mutationFn: ({ partyId, statusOnly }: { partyId: string; statusOnly: boolean }) =>
      api(`/gst-hub/parties/${partyId}/check`, { method: 'POST', body: { statusOnly } }),
    onSuccess: () => {
      toast.success('Checked on the GST portal');
      void qc.invalidateQueries({ queryKey: ['gst-hub'] });
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  if (isLoading) return <div className="p-8 text-center text-sm text-muted-foreground">Loading…</div>;
  const all = data?.buyers ?? [];
  const list = showUrs ? all : all.filter((b) => !b.unregistered);
  const hidden = all.length - all.filter((b) => !b.unregistered).length;
  return (
    <div className="space-y-4">
      <Explainer>
        A report card for each buyer you've invoiced since April, riskiest first. <b>GSTIN guard</b>: a cancelled or mistyped GSTIN means the buyer
        can't claim the GST on your invoice and will try to hold it back, so <b>Check status</b> (1 credit) before a big order.
        The same warning appears in the <b>Raise Invoice</b> dialog. <b>Filing check</b> (2 credits) also reads their returns this year: a buyer
        who skips GSTR-3B is often short of cash and a slow payer.
      </Explainer>
      {hidden > 0 && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" className="h-4 w-4" checked={showUrs} onChange={(e) => setShowUrs(e.target.checked)} />
          Show {hidden} unregistered (URS) buyer{hidden === 1 ? '' : 's'}
        </label>
      )}
      {list.length === 0 ? (
        <Empty>No invoiced buyers yet.</Empty>
      ) : (
        <div className="overflow-x-auto rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Grade</TableHead>
                <TableHead>Buyer</TableHead>
                <TableHead className="text-right">Invoices</TableHead>
                <TableHead className="text-right">Sales</TableHead>
                <TableHead>Portal</TableHead>
                <TableHead>Why</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.map((b) => {
                const canCheck = !!b.gstin && b.score !== null;
                return (
                  <TableRow key={b.partyId}>
                    <TableCell>
                      {b.grade ? (
                        <span className={`inline-flex h-8 w-8 items-center justify-center rounded-full font-bold ${GRADE_TONE[b.grade]}`} title={`Score ${b.score}`}>{b.grade}</span>
                      ) : (
                        <span className="text-xs text-muted-foreground">-</span>
                      )}
                    </TableCell>
                    <TableCell>
                      <div className="font-medium">{b.partyName}</div>
                      {b.unregistered ? (
                        <div className="text-xs text-muted-foreground">unregistered</div>
                      ) : b.score === null || b.score === 0 ? (
                        <div className="mt-1"><GstinEditor partyId={b.partyId} current={b.gstin} /></div>
                      ) : (
                        <div className="font-mono text-xs text-muted-foreground">{b.gstin}</div>
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      {b.invoices}
                      <div className="text-xs text-muted-foreground">last {shortDate(b.lastInvoice)}</div>
                    </TableCell>
                    <TableCell className="text-right whitespace-nowrap">
                      {rupees(b.taxable)}
                      <div className="text-xs text-muted-foreground">GST {rupees(b.gst)}</div>
                    </TableCell>
                    <TableCell className="text-xs">
                      {b.health ? (
                        <>
                          <div className={/^active/i.test(b.health.registration ?? '') ? 'text-emerald-700' : 'font-semibold text-rose-600'}>{b.health.registration ?? '?'}</div>
                          {b.health.periodsChecked > 0 && (
                            <div>3B {b.health.gstr3bFiled12}/{b.health.periodsChecked} · GSTR-1 {b.health.gstr1Filed12}/{b.health.periodsChecked}</div>
                          )}
                          <div className="text-muted-foreground">checked {shortDate(b.health.checkedAt)}</div>
                        </>
                      ) : (
                        <span className="text-muted-foreground">not checked</span>
                      )}
                    </TableCell>
                    <TableCell className="text-xs">{b.reasons.length ? b.reasons.join(' · ') : 'No problems found'}</TableCell>
                    <TableCell>
                      <div className="flex flex-col gap-1.5">
                        <Button size="sm" variant="outline" disabled={!canCheck || check.isPending} onClick={() => check.mutate({ partyId: b.partyId, statusOnly: true })}>
                          <ShieldCheck className="h-4 w-4" /> Check status
                        </Button>
                        <Button size="sm" variant="ghost" disabled={!canCheck || check.isPending} onClick={() => check.mutate({ partyId: b.partyId, statusOnly: false })}>
                          + filing check
                        </Button>
                      </div>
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

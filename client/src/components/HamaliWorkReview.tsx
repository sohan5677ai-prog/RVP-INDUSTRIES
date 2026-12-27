import { Fragment, useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Check, ClipboardList, Loader2, RotateCcw, X } from 'lucide-react';
import { api, getErrorMessage } from '@/lib/api';
import { promptDialog } from '@/lib/confirm';
import { rupees, shortDate } from '@/lib/format';
import type { ManualHamaliType } from '@/lib/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Segmented } from '@/components/ui/segmented';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription } from '@/components/ui/dialog';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

/**
 * Owner review of the hamali crew's daily work entries (entered on the
 * unloading-bay QR page → Daily work). Reviewed day by day: pending lines
 * grouped by work date, each with an editable count and rate; approve a row,
 * a whole day, or everything at once. Approving books a Manual Hamali charge (Dr 50020 / Cr 20200).
 */

export interface HamaliWorkEntry {
  id: string; date: string; type: ManualHamaliType; bags: number | null; weightKg: number | null;
  toLocation: string | null; lorryNumber: string | null; note: string | null; enteredBy: string | null;
  status: 'PENDING' | 'APPROVED' | 'REJECTED'; rejectReason: string | null; reviewedAt: string | null;
  manualHamaliCostId: string | null; createdAt: string;
  /** Bags already approved for the same work and day - this line is only the extra. */
  approvedBags: number;
}
interface ListResponse { entries: HamaliWorkEntry[]; suggestedRates: Record<string, number | null> }

const LABEL: Partial<Record<ManualHamaliType, string>> = {
  BAG_CUTTING_NORMAL: 'Bag Cutting (Place A)',
  BAG_CUTTING_DISTANCE: 'Bag Cutting (Place B)',
  PAPPU_NET: 'Pappu Net',
  TPS_BROKENS_PACKING: 'TPS Brokens Packing',
  TAMARIND_PRECLEANER: 'Tamarind Pre-cleaner',
  PRECLEANER_DUST: 'Pre-cleaner Dust',
  TAMARIND_BYPRODUCTS_PACKING: 'Tamarind Byproducts Packing',
  PAPPU_TRANSFER: 'Pappu Transfer (RVP → Storage)',
};
const isTransfer = (t: string) => t === 'PAPPU_TRANSFER';

type Draft = { qty: string; rate: string };

/** Header button with the pending count; opens the review dialog. */
export function HamaliWorkReviewButton() {
  // The owner's WhatsApp nudge links to ?crew=1 - open straight into the review.
  const [open, setOpen] = useState(() => new URLSearchParams(window.location.search).get('crew') === '1');
  const { data } = useQuery({
    queryKey: ['hamali-work', 'PENDING'],
    queryFn: () => api<ListResponse>('/hamali-work?status=PENDING'),
    refetchInterval: 60_000,
  });
  const pending = data?.entries.length ?? 0;
  return (
    <>
      <Button variant={pending ? 'default' : 'outline'} onClick={() => setOpen(true)} className={pending ? 'bg-orange-600 hover:bg-orange-700' : ''}>
        <ClipboardList className="h-4 w-4" /> Crew entries
        {pending > 0 && <span className="ml-1 rounded-full bg-white/25 px-1.5 text-xs font-bold tabular-nums">{pending}</span>}
      </Button>
      {open && <HamaliWorkReviewDialog open={open} onOpenChange={setOpen} />}
    </>
  );
}

function HamaliWorkReviewDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const qc = useQueryClient();
  const [status, setStatus] = useState<'PENDING' | 'APPROVED' | 'REJECTED'>('PENDING');
  const { data, isLoading } = useQuery({
    queryKey: ['hamali-work', status],
    queryFn: () => api<ListResponse>(`/hamali-work?status=${status}`),
  });
  const entries = data?.entries ?? [];
  const suggested = data?.suggestedRates ?? {};

  // Per-row editable count + rate, seeded from the crew's count and the suggested rate.
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  useEffect(() => {
    if (status !== 'PENDING' || !data) return;
    setDrafts((prev) => {
      const next: Record<string, Draft> = {};
      for (const e of data.entries) {
        next[e.id] = prev[e.id] ?? {
          // Transfers are bags too now; older kg-only entries convert at 50 kg a bag.
          qty: String(e.bags ?? (isTransfer(e.type) && e.weightKg ? Math.round(e.weightKg / 50) : '')),
          rate: suggested[e.type] != null ? String(suggested[e.type]) : '',
        };
      }
      return next;
    });
  }, [data, status, suggested]);

  const setDraft = (id: string, patch: Partial<Draft>) => setDrafts((d) => ({ ...d, [id]: { ...d[id], ...patch } }));
  // Changing one rate fills the same rate into every other pending row of that type
  // that is still blank - TPS packing has no standard rate.
  const setRate = (e: HamaliWorkEntry, rate: string) =>
    setDrafts((d) => {
      const next = { ...d, [e.id]: { ...d[e.id], rate } };
      for (const o of entries) if (o.id !== e.id && o.type === e.type && !next[o.id]?.rate) next[o.id] = { ...next[o.id], rate };
      return next;
    });

  const amountOf = (e: HamaliWorkEntry) => {
    const d = drafts[e.id];
    if (!d) return 0;
    const q = Number(d.qty) || 0;
    const r = Number(d.rate) || 0;
    return Math.round((isTransfer(e.type) ? ((q * 50) / 1000) * r : q * r) * 100) / 100;
  };
  const valid = (e: HamaliWorkEntry) => Number(drafts[e.id]?.qty) > 0 && Number(drafts[e.id]?.rate) > 0;

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['hamali-work'] });
    qc.invalidateQueries({ queryKey: ['manual-hamali-costs'] });
    qc.invalidateQueries({ queryKey: ['accounts'] });
    qc.invalidateQueries({ queryKey: ['journal-entries'] });
    qc.invalidateQueries({ queryKey: ['pappu-stock'] });
  };

  const approve = useMutation({
    mutationFn: (rows: HamaliWorkEntry[]) =>
      api<{ approved: string[]; failed: { id: string; error: string }[] }>('/hamali-work/approve', {
        method: 'POST',
        body: {
          items: rows.map((e) => ({
            id: e.id,
            rate: Number(drafts[e.id].rate),
            bags: Math.round(Number(drafts[e.id].qty)),
          })),
        },
      }),
    onSuccess: (r) => {
      invalidate();
      if (r.failed.length) toast.warning(`${r.approved.length} approved, ${r.failed.length} failed: ${r.failed[0].error}`);
      else toast.success(`${r.approved.length} entr${r.approved.length === 1 ? 'y' : 'ies'} approved and recorded`);
    },
    // The crew may have corrected the line while this was open - show the new count.
    onError: (e: Error) => { invalidate(); toast.error(getErrorMessage(e)); },
  });

  const reject = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string | null }) =>
      api(`/hamali-work/${id}/reject`, { method: 'POST', body: { reason } }),
    onSuccess: () => { invalidate(); toast.success('Entry rejected'); },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const reopen = useMutation({
    mutationFn: (id: string) => api(`/hamali-work/${id}/reopen`, { method: 'POST' }),
    onSuccess: () => { invalidate(); toast.success('Moved back to pending'); },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  // Day groups, newest day first (the server already sorts by date desc).
  const days = useMemo(() => {
    const m = new Map<string, HamaliWorkEntry[]>();
    for (const e of entries) {
      const d = e.date.slice(0, 10);
      if (!m.has(d)) m.set(d, []);
      m.get(d)!.push(e);
    }
    return [...m.entries()];
  }, [entries]);
  const dayLabel = (ymd: string) =>
    new Date(`${ymd}T00:00:00Z`).toLocaleDateString('en-IN', { timeZone: 'UTC', weekday: 'long', day: '2-digit', month: 'short', year: 'numeric' });

  const ready = entries.filter(valid);
  const readyTotal = ready.reduce((s, e) => s + amountOf(e), 0);

  // Summary by work type for the sit-down.
  const summary = useMemo(() => {
    const m = new Map<string, { qty: number; amount: number; n: number }>();
    for (const e of entries) {
      const cur = m.get(e.type) ?? { qty: 0, amount: 0, n: 0 };
      const q = status === 'PENDING' ? Number(drafts[e.id]?.qty) || 0 : e.bags ?? (e.weightKg ? Math.round(e.weightKg / 50) : 0);
      cur.qty += q; cur.n += 1; cur.amount += status === 'PENDING' ? amountOf(e) : 0;
      m.set(e.type, cur);
    }
    return [...m.entries()];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries, drafts, status]);

  const qtyText = (type: string, q: number) => (isTransfer(type) ? `${q} bags (${((q * 50) / 1000).toFixed(2)} t)` : `${q} bags`);
  const busy = approve.isPending || reject.isPending || reopen.isPending;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-5xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Hamali crew entries</DialogTitle>
          <DialogDescription>
            Daily work the crew entered from the unloading-bay QR (Daily work tab), grouped by the day it was done. Check the count, set the rate, approve the day - it is recorded on the Hamali Report under that date.
          </DialogDescription>
        </DialogHeader>

        <Segmented
          value={status}
          onValueChange={(v) => setStatus(v)}
          options={[
            { label: 'Pending', value: 'PENDING' },
            { label: 'Approved', value: 'APPROVED' },
            { label: 'Rejected', value: 'REJECTED' },
          ]}
        />

        {summary.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {summary.map(([type, s]) => (
              <div key={type} className="rounded-lg border bg-muted/40 px-3 py-1.5 text-xs">
                <span className="font-semibold">{LABEL[type as ManualHamaliType] ?? type}</span>
                <span className="ml-2 tabular-nums text-muted-foreground">{qtyText(type, s.qty)} · {s.n} entr{s.n === 1 ? 'y' : 'ies'}</span>
                {status === 'PENDING' && s.amount > 0 && <span className="ml-2 font-semibold tabular-nums">{rupees(s.amount)}</span>}
              </div>
            ))}
          </div>
        )}

        {isLoading ? (
          <div className="flex justify-center py-10"><Loader2 className="h-6 w-6 animate-spin text-primary" /></div>
        ) : entries.length === 0 ? (
          <p className="py-10 text-center text-sm text-muted-foreground">
            {status === 'PENDING' ? 'Nothing waiting - the crew has no new entries.' : 'No entries.'}
          </p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>Work</TableHead>
                <TableHead className="text-right">{status === 'PENDING' ? 'Bags' : 'Qty'}</TableHead>
                {status === 'PENDING' && <TableHead className="text-right">Rate</TableHead>}
                {status === 'PENDING' && <TableHead className="text-right">Amount</TableHead>}
                <TableHead className="text-right">{status === 'PENDING' ? '' : 'Status'}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {days.map(([day, rows]) => {
                const dayReady = rows.filter(valid);
                const dayTotal = dayReady.reduce((s, e) => s + amountOf(e), 0);
                return (
                <Fragment key={day}>
                <TableRow className="bg-muted/50 hover:bg-muted/50">
                  <TableCell colSpan={status === 'PENDING' ? 5 : 3} className="py-2 font-semibold">
                    {dayLabel(day)}
                    <span className="ml-2 text-xs font-normal text-muted-foreground">{rows.length} entr{rows.length === 1 ? 'y' : 'ies'}</span>
                    {status === 'PENDING' && dayTotal > 0 && <span className="ml-2 tabular-nums">{rupees(dayTotal)}</span>}
                  </TableCell>
                  <TableCell className="py-2 text-right">
                    {status === 'PENDING' && (
                      <Button size="sm" className="h-8 bg-emerald-600 hover:bg-emerald-700" disabled={busy || dayReady.length === 0}
                        onClick={() => approve.mutate(dayReady)}>
                        <Check className="h-4 w-4" /> Approve day
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              {rows.map((e) => (
                <TableRow key={e.id}>
                  <TableCell className="whitespace-nowrap text-xs text-muted-foreground">{shortDate(e.date)}</TableCell>
                  <TableCell>
                    <div className="font-medium">{LABEL[e.type] ?? e.type}</div>
                    <div className="text-xs text-muted-foreground">
                      {[e.toLocation ? `→ ${e.toLocation}` : null, e.lorryNumber, e.note, e.rejectReason ? `Rejected: ${e.rejectReason}` : null].filter(Boolean).join(' · ')}
                    </div>
                    {e.approvedBags > 0 && (
                      <div className="text-xs font-medium text-orange-700">
                        Extra: {e.approvedBags} bags already approved for this day, crew now says {e.approvedBags + (e.bags ?? 0)}
                      </div>
                    )}
                  </TableCell>
                  {status === 'PENDING' ? (
                    <>
                      <TableCell className="text-right">
                        <Input className="ml-auto h-8 w-24 text-right tabular-nums" inputMode="numeric" value={drafts[e.id]?.qty ?? ''}
                          onChange={(ev) => setDraft(e.id, { qty: ev.target.value.replace(/[^\d]/g, '') })} />
                        <div className="mt-0.5 text-xs text-muted-foreground">{isTransfer(e.type) ? `bags · ${(((Number(drafts[e.id]?.qty) || 0) * 50) / 1000).toFixed(2)} t` : 'bags'}</div>
                      </TableCell>
                      <TableCell className="text-right">
                        <Input className="ml-auto h-8 w-20 text-right tabular-nums" inputMode="decimal" value={drafts[e.id]?.rate ?? ''}
                          placeholder="₹" onChange={(ev) => setRate(e, ev.target.value.replace(/[^\d.]/g, ''))} />
                        <div className="mt-0.5 text-xs text-muted-foreground">{isTransfer(e.type) ? '₹/tonne' : '₹/bag'}</div>
                      </TableCell>
                      <TableCell className="text-right font-semibold tabular-nums">{valid(e) ? rupees(amountOf(e)) : '-'}</TableCell>
                      <TableCell className="text-right whitespace-nowrap">
                        <Button size="sm" variant="outline" className="h-8 text-emerald-700" disabled={busy || !valid(e)}
                          onClick={() => approve.mutate([e])} title="Approve and record">
                          <Check className="h-4 w-4" />
                        </Button>
                        <Button size="sm" variant="outline" className="ml-1 h-8 text-rose-700" disabled={busy}
                          onClick={async () => { const r = await promptDialog({ title: 'Reject this entry?', label: 'Reason, shown to the crew (optional)', confirmLabel: 'Reject' }); if (r !== null) reject.mutate({ id: e.id, reason: r.trim() || null }); }}
                          title="Reject">
                          <X className="h-4 w-4" />
                        </Button>
                      </TableCell>
                    </>
                  ) : (
                    <>
                      <TableCell className="text-right tabular-nums">{qtyText(e.type, e.bags ?? (e.weightKg ? Math.round(e.weightKg / 50) : 0))}</TableCell>
                      <TableCell className="text-right whitespace-nowrap">
                        {e.status === 'APPROVED'
                          ? <Badge className="bg-emerald-100 text-emerald-800 hover:bg-emerald-100">Recorded</Badge>
                          : (
                            <Button size="sm" variant="outline" className="h-8" disabled={busy} onClick={() => reopen.mutate(e.id)}>
                              <RotateCcw className="h-3.5 w-3.5" /> Reopen
                            </Button>
                          )}
                      </TableCell>
                    </>
                  )}
                </TableRow>
              ))}
                </Fragment>
                );
              })}
            </TableBody>
          </Table>
        )}

        {status === 'PENDING' && entries.length > 0 && (
          <DialogFooter className="items-center gap-3 sm:justify-between">
            <span className="text-sm text-muted-foreground">
              {ready.length} of {entries.length} ready{ready.length < entries.length ? ' - rows without a rate are skipped' : ''}
            </span>
            <Button disabled={busy || ready.length === 0} onClick={() => approve.mutate(ready)} className="bg-emerald-600 hover:bg-emerald-700">
              {approve.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
              Approve all {ready.length} · {rupees(readyTotal)}
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}

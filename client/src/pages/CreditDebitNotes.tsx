import { activateOnKey } from '@/lib/a11y';
import { useMemo, useState, useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Plus, Mail, FileText, FileMinus2, ReceiptText, Trash2, QrCode, Ban } from 'lucide-react';
import { api, getErrorMessage, authFetch } from '@/lib/api';
import { usePagedRows } from '@/lib/usePagedRows';
import { PaginationBar } from '@/components/ui/pagination-bar';
import { PageHeader } from '@/components/PageHeader';
import { StatCard } from '@/components/StatCard';
import { rupees, shortDate } from '@/lib/format';
import type { CreditNote, DebitNote, Party, SaleOrder, PendingCreditNote } from '@/lib/types';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Combobox } from '@/components/ui/combobox';
import { WhatsAppIcon } from '@/components/icons/WhatsAppIcon';
import { confirmDialog } from '@/lib/confirm';

type NoteKind = 'CREDIT' | 'DEBIT';

/** Fetch a note PDF with the auth header and open it in a new tab (window.open
 * with a raw path would miss the Authorization header this API requires). */
async function openNotePdf(kind: NoteKind, id: string) {
  const res = await authFetch(`/${kind === 'CREDIT' ? 'credit-notes' : 'debit-notes'}/${id}/pdf`);
  if (!res.ok) { toast.error('Failed to load PDF'); return; }
  const blob = await res.blob();
  window.open(URL.createObjectURL(blob), '_blank');
}

function NotesTable({
  kind,
  notes,
  isLoading,
  onSend,
  sendingId,
  onWhatsapp,
  waSendingId,
  onDelete,
  deletingId,
  onGenerateIrn,
  generatingIrnId,
  onOpenCancelModal,
}: {
  kind: NoteKind;
  notes: (CreditNote | DebitNote)[];
  isLoading: boolean;
  onSend: (id: string) => void;
  sendingId: string | null;
  onWhatsapp: (id: string) => void;
  waSendingId: string | null;
  onDelete: (id: string, noteNumber: string) => void;
  deletingId: string | null;
  onGenerateIrn: (id: string) => void;
  generatingIrnId: string | null;
  onOpenCancelModal: (note: CreditNote | DebitNote) => void;
}) {
  const { page, setPage, pageSize, setPageSize, totalPages, total, pageRows = [] } = usePagedRows(notes, 50);

  return (
    <div className="rounded-lg border bg-card overflow-x-auto">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Note No.</TableHead>
            <TableHead>Date</TableHead>
            <TableHead>Party</TableHead>
            <TableHead>Reason</TableHead>
            <TableHead className="text-right">Taxable</TableHead>
            <TableHead className="text-right">GST</TableHead>
            <TableHead className="text-right">Total</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>e-Invoice</TableHead>
            <TableHead className="text-right">Actions</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {isLoading && (
            <TableRow><TableCell colSpan={10} className="text-center text-muted-foreground">Loading…</TableCell></TableRow>
          )}
          {!isLoading && notes.length === 0 && (
            <TableRow><TableCell colSpan={10} className="text-center text-muted-foreground">No {kind === 'CREDIT' ? 'credit' : 'debit'} notes yet.</TableCell></TableRow>
          )}
          {pageRows.map((n) => (
            <TableRow key={n.id}>
              <TableCell className="font-mono text-sm font-semibold">{n.noteNumber}</TableCell>
              <TableCell>{shortDate(n.noteDate)}</TableCell>
              <TableCell className="font-medium">{n.party?.name ?? '-'}</TableCell>
              <TableCell className="max-w-xs truncate text-muted-foreground">{n.reason}</TableCell>
              <TableCell className="text-right">{rupees(n.taxableValue)}</TableCell>
              <TableCell className="text-right">{rupees(n.gstAmount)}</TableCell>
              <TableCell className="text-right font-bold">{rupees(n.totalAmount)}</TableCell>
              <TableCell>
                <Badge variant={n.status === 'CANCELLED' ? 'destructive' : 'success'}>{n.status}</Badge>
              </TableCell>
              <TableCell>
                {n.irnStatus === 'GENERATED' ? (
                  <div className="flex flex-col items-start gap-0.5">
                    <Badge variant="success" className="gap-1 text-xs font-normal py-0">
                      <QrCode className="h-3 w-3" /> IRN Active
                    </Badge>
                    <span
                      role="button"
                      tabIndex={0}
                      onKeyDown={activateOnKey}
                      className="font-mono text-xs text-muted-foreground cursor-pointer hover:text-foreground hover:underline"
                      title={`Ack No: ${n.irnAckNo ?? '-'}\nAck Date: ${n.irnAckDate ? shortDate(n.irnAckDate) : '-'}\nClick to copy IRN:\n${n.irn}`}
                      onClick={() => {
                        if (n.irn) {
                          navigator.clipboard.writeText(n.irn);
                          toast.success('IRN copied to clipboard');
                        }
                      }}
                    >
                      {n.irn ? `${n.irn.slice(0, 7)}…${n.irn.slice(-5)}` : ''}
                    </span>
                  </div>
                ) : n.irnStatus === 'CANCELLED' ? (
                  <Badge variant="destructive" className="gap-1 text-xs font-normal py-0">
                    <Ban className="h-3 w-3" /> Cancelled
                  </Badge>
                ) : n.party?.gstin ? (
                  <span className="text-xs text-muted-foreground">Pending</span>
                ) : (
                  <span className="text-xs text-muted-foreground italic" title="Party has no GSTIN on file">
                    Unregistered
                  </span>
                )}
              </TableCell>
              <TableCell className="text-right space-x-1.5 whitespace-nowrap">
                {n.irnStatus === 'GENERATED' ? (
                  <Button
                    size="sm"
                    variant="outline"
                    className="border-amber-200 text-amber-700 hover:bg-amber-50"
                    onClick={() => onOpenCancelModal(n)}
                  >
                    <Ban className="h-3.5 w-3.5 mr-1" /> Cancel IRN
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="outline"
                    className="border-emerald-200 text-emerald-700 hover:bg-emerald-50"
                    disabled={
                      generatingIrnId === n.id ||
                      !n.party?.gstin ||
                      n.status === 'CANCELLED' ||
                      n.irnStatus === 'CANCELLED'
                    }
                    title={
                      n.status === 'CANCELLED'
                        ? 'Note is cancelled'
                        : n.irnStatus === 'CANCELLED'
                        ? 'IRN was cancelled'
                        : !n.party?.gstin
                        ? 'Party has no GSTIN on file'
                        : 'Generate government e-Invoice (IRN)'
                    }
                    onClick={() => onGenerateIrn(n.id)}
                  >
                    {generatingIrnId === n.id ? (
                      <span className="animate-spin mr-1">⏳</span>
                    ) : (
                      <QrCode className="h-3.5 w-3.5 mr-1" />
                    )}
                    e-Invoice
                  </Button>
                )}
                <Button size="sm" variant="outline" onClick={() => openNotePdf(kind, n.id)}>
                  <FileText className="h-3.5 w-3.5 mr-1.5" /> PDF
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  title={n.party?.email ? undefined : 'Add an email in Parties first'}
                  disabled={!n.party?.email || sendingId === n.id}
                  onClick={() => onSend(n.id)}
                >
                  <Mail className="h-3.5 w-3.5 mr-1.5" /> Send
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  title={n.party?.phone || n.party?.phone2 ? 'Send the note PDF on WhatsApp' : 'Add a phone number in Parties first'}
                  disabled={!(n.party?.phone || n.party?.phone2) || waSendingId === n.id}
                  onClick={() => onWhatsapp(n.id)}
                >
                  <WhatsAppIcon className="h-3.5 w-3.5 mr-1.5" /> WhatsApp
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  className="text-destructive hover:text-destructive hover:bg-destructive/10"
                  disabled={deletingId === n.id || n.irnStatus === 'GENERATED'}
                  title={
                    n.irnStatus === 'GENERATED'
                      ? 'Cancel the active e-Invoice IRN before deleting'
                      : undefined
                  }
                  onClick={async () => {
                    if (await confirmDialog(`Are you sure you want to delete ${kind === 'CREDIT' ? 'credit' : 'debit'} note ${n.noteNumber}?`)) {
                      onDelete(n.id, n.noteNumber);
                    }
                  }}
                >
                  <Trash2 className="h-3.5 w-3.5 mr-1.5" /> Delete
                </Button>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <PaginationBar page={page} setPage={setPage} pageSize={pageSize} setPageSize={setPageSize} totalPages={totalPages} total={total} />
    </div>
  );
}

function PendingShortagesCard({
  items,
  isLoading,
  onRaise,
}: {
  items: PendingCreditNote[];
  isLoading: boolean;
  onRaise: (item: PendingCreditNote) => void;
}) {
  if (!isLoading && items.length === 0) return null;

  return (
    <div className="rounded-lg border bg-card overflow-x-auto">
      <div className="px-4 py-3 border-b">
        <h3 className="text-sm font-semibold flex items-center gap-1.5"><ReceiptText className="h-4 w-4" /> Recorded Shortages Awaiting a Credit Note</h3>
        <p className="text-xs text-muted-foreground mt-0.5">Already posted to the party ledger - raise a formal note to send to the buyer.</p>
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Invoice</TableHead>
            <TableHead>Date</TableHead>
            <TableHead>Party</TableHead>
            <TableHead>Shortage</TableHead>
            <TableHead className="text-right">Taxable</TableHead>
            <TableHead className="text-right">GST</TableHead>
            <TableHead className="text-right">Total</TableHead>
            <TableHead className="text-right">Actions</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {isLoading && (
            <TableRow><TableCell colSpan={8} className="text-center text-muted-foreground">Loading…</TableCell></TableRow>
          )}
          {items.map((item) => (
            <TableRow key={item.saleDispatchId}>
              <TableCell className="font-mono text-sm">{item.invoiceNumber ?? '-'}</TableCell>
              <TableCell>{shortDate(item.date)}</TableCell>
              <TableCell className="font-medium">{item.partyName}</TableCell>
              <TableCell className="text-muted-foreground">
                {item.shortageKg ? `${item.shortageKg} kg` : '-'}
                {item.shortageKgDerived && item.shortageKg ? (
                  <span className="ml-1 text-xs text-amber-600 dark:text-amber-400" title="No buyer kata slip on this shipment - quantity worked back from the shortage amount at the sale rate. Verify before sending.">
                    approx
                  </span>
                ) : null}
              </TableCell>
              <TableCell className="text-right font-mono tabular-nums">{rupees(item.taxableValue)}</TableCell>
              <TableCell className="text-right font-mono tabular-nums text-muted-foreground">
                {rupees(item.gstAmount)}
                <span className="ml-1 text-xs">({item.gstRate}%)</span>
              </TableCell>
              <TableCell className="text-right font-semibold">
                {rupees(item.totalAmount)}
                {item.ledgerAmount != null && Math.abs(item.ledgerAmount - item.totalAmount) > 1 ? (
                  <div
                    className="text-xs font-normal text-amber-600 dark:text-amber-400"
                    title={`The party ledger was deducted ${rupees(item.ledgerAmount)} for this shortage, but at the sale rate excluding GST it works out to ${rupees(item.totalAmount)}. The stored deduction is likely wrong - check it before sending this note.`}
                  >
                    ledger {rupees(item.ledgerAmount)}
                  </div>
                ) : null}
              </TableCell>
              <TableCell className="text-right">
                <Button size="sm" onClick={() => onRaise(item)}>
                  <Plus className="h-3.5 w-3.5 mr-1.5" /> Raise Note
                </Button>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

export default function CreditDebitNotes() {
  const qc = useQueryClient();
  const [tab, setTab] = useState<NoteKind>('CREDIT');
  const [open, setOpen] = useState(false);

  const { data: creditNotes, isLoading: loadingCredit } = useQuery({
    queryKey: ['credit-notes'],
    queryFn: () => api<CreditNote[]>('/credit-notes'),
  });
  const { data: debitNotes, isLoading: loadingDebit } = useQuery({
    queryKey: ['debit-notes'],
    queryFn: () => api<DebitNote[]>('/debit-notes'),
  });
  const { data: parties } = useQuery({ queryKey: ['parties'], queryFn: () => api<Party[]>('/parties') });
  const { data: saleOrders } = useQuery({
    queryKey: ['sale-orders', { all: true }],
    queryFn: () => api<SaleOrder[]>('/sale-orders?all=true'),
  });
  const { data: pendingCreditNotes, isLoading: loadingPending } = useQuery({
    queryKey: ['credit-notes-pending'],
    queryFn: () => api<PendingCreditNote[]>('/credit-notes/pending'),
  });

  const buyers = parties?.filter((p) => p.type === 'BUYER' || p.type === 'BOTH') ?? [];

  // Form state
  const [partyId, setPartyId] = useState('');
  const [saleDispatchId, setSaleDispatchId] = useState('');
  const [reason, setReason] = useState('');
  const [quantity, setQuantity] = useState('');
  const [rate, setRate] = useState('');
  const [taxableValue, setTaxableValue] = useState('');
  const [gstRate, setGstRate] = useState('5');
  const [noteDate, setNoteDate] = useState(() => new Date().toISOString().slice(0, 10));

  const dispatchOptions = useMemo(() => {
    if (!partyId || !saleOrders) return [];
    return saleOrders
      .filter((o) => o.buyerId === partyId)
      .flatMap((o) => (o.dispatches ?? []).filter((d) => d.invoiceNumber).map((d) => ({ id: d.id, label: `${d.invoiceNumber} · ${shortDate(d.dispatchDate)}` })));
  }, [partyId, saleOrders]);

  useEffect(() => {
    const q = Number(quantity);
    const r = Number(rate);
    if (q > 0 && r > 0) {
      setTaxableValue(Math.round(q * r).toString());
    }
  }, [quantity, rate]);

  function resetForm() {
    setPartyId('');
    setSaleDispatchId('');
    setReason('');
    setQuantity('');
    setRate('');
    setTaxableValue('');
    setGstRate('5');
    setNoteDate(new Date().toISOString().slice(0, 10));
  }

  const createMutation = useMutation({
    mutationFn: () =>
      api(tab === 'CREDIT' ? '/credit-notes' : '/debit-notes', {
        method: 'POST',
        body: {
          partyId,
          saleDispatchId: saleDispatchId || undefined,
          noteDate,
          reason,
          quantity: Number(quantity) || undefined,
          rate: Number(rate) || undefined,
          taxableValue: Number(taxableValue) || 0,
          gstRate: Number(gstRate) || 0,
        },
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: [tab === 'CREDIT' ? 'credit-notes' : 'debit-notes'] });
      if (tab === 'CREDIT') qc.invalidateQueries({ queryKey: ['credit-notes-pending'] });
      qc.invalidateQueries({ queryKey: ['party-ledger'] });
      qc.invalidateQueries({ queryKey: ['party-ledgers'] });
      qc.invalidateQueries({ queryKey: ['profit-loss'] });
      qc.invalidateQueries({ queryKey: ['husk-pnl'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
      toast.success(`${tab === 'CREDIT' ? 'Credit' : 'Debit'} note created`);
      setOpen(false);
      resetForm();
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const [sendingId, setSendingId] = useState<string | null>(null);
  const sendMutation = useMutation({
    mutationFn: ({ id, kind }: { id: string; kind: NoteKind }) =>
      api(`/${kind === 'CREDIT' ? 'credit-notes' : 'debit-notes'}/${id}/email`, { method: 'POST' }),
    onMutate: ({ id }) => setSendingId(id),
    onSuccess: () => toast.success('Note emailed to party'),
    onError: (e: Error) => toast.error(getErrorMessage(e)),
    onSettled: () => setSendingId(null),
  });

  const [waSendingId, setWaSendingId] = useState<string | null>(null);
  const waMutation = useMutation({
    mutationFn: ({ id, kind }: { id: string; kind: NoteKind }) =>
      api<{ ok: boolean; skipped?: boolean; error?: string }>(`/${kind === 'CREDIT' ? 'credit-notes' : 'debit-notes'}/${id}/whatsapp`, { method: 'POST' }),
    onMutate: ({ id }) => setWaSendingId(id),
    onSuccess: (r) => (r.ok ? toast.success('Note sent on WhatsApp') : toast.info(r.error ?? 'WhatsApp send skipped')),
    onError: (e: Error) => toast.error(getErrorMessage(e)),
    onSettled: () => setWaSendingId(null),
  });

  const [deletingId, setDeletingId] = useState<string | null>(null);
  const deleteMutation = useMutation({
    mutationFn: ({ id, kind }: { id: string; kind: NoteKind }) =>
      api(`/${kind === 'CREDIT' ? 'credit-notes' : 'debit-notes'}/${id}`, { method: 'DELETE' }),
    onMutate: ({ id }) => setDeletingId(id),
    onSuccess: (_, vars) => {
      qc.invalidateQueries({ queryKey: [vars.kind === 'CREDIT' ? 'credit-notes' : 'debit-notes'] });
      if (vars.kind === 'CREDIT') qc.invalidateQueries({ queryKey: ['credit-notes-pending'] });
      qc.invalidateQueries({ queryKey: ['party-ledger'] });
      qc.invalidateQueries({ queryKey: ['party-ledgers'] });
      qc.invalidateQueries({ queryKey: ['profit-loss'] });
      qc.invalidateQueries({ queryKey: ['husk-pnl'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
      toast.success(`${vars.kind === 'CREDIT' ? 'Credit' : 'Debit'} note deleted`);
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
    onSettled: () => setDeletingId(null),
  });

  const [generatingIrnId, setGeneratingIrnId] = useState<string | null>(null);
  const generateIrnMutation = useMutation({
    mutationFn: ({ id, kind }: { id: string; kind: NoteKind }) =>
      api<{ updated: CreditNote | DebitNote; message: string }>(
        `/${kind === 'CREDIT' ? 'credit-notes' : 'debit-notes'}/${id}/einvoice`,
        { method: 'POST' }
      ),
    onMutate: ({ id }) => setGeneratingIrnId(id),
    onSuccess: (res, vars) => {
      qc.invalidateQueries({ queryKey: [vars.kind === 'CREDIT' ? 'credit-notes' : 'debit-notes'] });
      qc.invalidateQueries({ queryKey: ['taxpro-report'] });
      toast.success(res.message || 'e-Invoice IRN generated successfully');
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
    onSettled: () => setGeneratingIrnId(null),
  });

  const [cancelTarget, setCancelTarget] = useState<{ note: CreditNote | DebitNote; kind: NoteKind } | null>(null);
  const [cancelReason, setCancelReason] = useState('1');
  const [cancelRemarks, setCancelRemarks] = useState('Cancelled from ERP');

  const cancelIrnMutation = useMutation({
    mutationFn: () =>
      api<{ updated: CreditNote | DebitNote; message: string }>(
        `/${cancelTarget!.kind === 'CREDIT' ? 'credit-notes' : 'debit-notes'}/${cancelTarget!.note.id}/einvoice/cancel`,
        {
          method: 'POST',
          body: { cancelReason, cancelRemarks },
        }
      ),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: [cancelTarget!.kind === 'CREDIT' ? 'credit-notes' : 'debit-notes'] });
      qc.invalidateQueries({ queryKey: ['taxpro-report'] });
      toast.success(res.message || 'e-Invoice IRN cancelled successfully');
      setCancelTarget(null);
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  function raiseNote(item: PendingCreditNote) {
    setTab('CREDIT');
    setPartyId(item.partyId);
    setSaleDispatchId(item.saleDispatchId);
    // Never state a bogus "0 kg" - fall back to a quantity-free reason when the
    // shipment carries neither a kata slip nor a rate to work the weight back from.
    const qty = item.shortageKg ? `Shortage of ${item.shortageKg} kg` : 'Weight shortage';
    setReason(`${qty}${item.invoiceNumber ? ` on invoice ${item.invoiceNumber}` : ''}`);
    setTaxableValue(String(item.taxableValue));
    setGstRate(String(item.gstRate));
    setNoteDate(new Date().toISOString().slice(0, 10));
    setOpen(true);
  }

  const gstAmount = (Number(taxableValue) || 0) * (Number(gstRate) || 0) / 100;
  const totalAmount = (Number(taxableValue) || 0) + gstAmount;
  const isValid = partyId && reason.trim() && Number(taxableValue) > 0;

  const creditTotal = (creditNotes ?? []).reduce((s, n) => s + Number(n.totalAmount), 0);
  const debitTotal = (debitNotes ?? []).reduce((s, n) => s + Number(n.totalAmount), 0);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Credit / Debit Notes"
        description="Raise and email GST-aware credit and debit notes to sale-side parties."
        icon={FileMinus2}
        actions={
          <Button onClick={() => { resetForm(); setOpen(true); }}>
            <Plus className="h-4 w-4" /> New {tab === 'CREDIT' ? 'Credit' : 'Debit'} Note
          </Button>
        }
      />

      <div className="grid grid-cols-2 gap-4 sm:grid-cols-2">
        <StatCard label="Total Credit Notes" value={rupees(creditTotal)} tone="rose" icon={FileMinus2} hint={`${creditNotes?.length ?? 0} note(s)`} />
        <StatCard label="Total Debit Notes" value={rupees(debitTotal)} tone="forest" icon={FileMinus2} hint={`${debitNotes?.length ?? 0} note(s)`} />
      </div>

      <Tabs value={tab} onValueChange={(v) => setTab(v as NoteKind)}>
        <TabsList className="bg-card border shadow-sm">
          <TabsTrigger value="CREDIT">Credit Notes</TabsTrigger>
          <TabsTrigger value="DEBIT">Debit Notes</TabsTrigger>
        </TabsList>

        <TabsContent value="CREDIT" className="space-y-4">
          <PendingShortagesCard
            items={pendingCreditNotes ?? []}
            isLoading={loadingPending}
            onRaise={raiseNote}
          />
          <NotesTable
            kind="CREDIT"
            notes={creditNotes ?? []}
            isLoading={loadingCredit}
            sendingId={sendingId}
            onSend={(id) => sendMutation.mutate({ id, kind: 'CREDIT' })}
            waSendingId={waSendingId}
            onWhatsapp={(id) => waMutation.mutate({ id, kind: 'CREDIT' })}
            onDelete={(id) => deleteMutation.mutate({ id, kind: 'CREDIT' })}
            deletingId={deletingId}
            onGenerateIrn={(id) => generateIrnMutation.mutate({ id, kind: 'CREDIT' })}
            generatingIrnId={generatingIrnId}
            onOpenCancelModal={(note) => {
              setCancelReason('1');
              setCancelRemarks('Cancelled from ERP');
              setCancelTarget({ note, kind: 'CREDIT' });
            }}
          />
        </TabsContent>
        <TabsContent value="DEBIT">
          <NotesTable
            kind="DEBIT"
            notes={debitNotes ?? []}
            isLoading={loadingDebit}
            sendingId={sendingId}
            onSend={(id) => sendMutation.mutate({ id, kind: 'DEBIT' })}
            waSendingId={waSendingId}
            onWhatsapp={(id) => waMutation.mutate({ id, kind: 'DEBIT' })}
            onDelete={(id) => deleteMutation.mutate({ id, kind: 'DEBIT' })}
            deletingId={deletingId}
            onGenerateIrn={(id) => generateIrnMutation.mutate({ id, kind: 'DEBIT' })}
            generatingIrnId={generatingIrnId}
            onOpenCancelModal={(note) => {
              setCancelReason('1');
              setCancelRemarks('Cancelled from ERP');
              setCancelTarget({ note, kind: 'DEBIT' });
            }}
          />
        </TabsContent>
      </Tabs>

      {/* Cancel IRN Dialog */}
      <Dialog open={!!cancelTarget} onOpenChange={(open) => !open && setCancelTarget(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Cancel e-Invoice IRN</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <p className="text-sm text-muted-foreground">
              Cancel active IRN for {cancelTarget?.kind === 'CREDIT' ? 'Credit' : 'Debit'} Note{' '}
              <strong className="text-foreground">{cancelTarget?.note.noteNumber}</strong>.
            </p>
            <div className="p-3 bg-muted rounded-md text-xs space-y-1">
              <div><span className="text-muted-foreground">Party:</span> {cancelTarget?.note.party?.name}</div>
              <div><span className="text-muted-foreground">Total:</span> {cancelTarget ? rupees(cancelTarget.note.totalAmount) : ''}</div>
              <div className="font-mono break-all"><span className="text-muted-foreground">IRN:</span> {cancelTarget?.note.irn}</div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="credit-debit-notes-cancellation-reason">Cancellation Reason</Label>
              <Select value={cancelReason} onValueChange={setCancelReason}>
                <SelectTrigger id="credit-debit-notes-cancellation-reason">
                  <SelectValue placeholder="Select reason" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="1">1 - Duplicate</SelectItem>
                  <SelectItem value="2">2 - Data Entry Mistake</SelectItem>
                  <SelectItem value="3">3 - Order Cancelled</SelectItem>
                  <SelectItem value="4">4 - Others</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="credit-debit-notes-remarks">Remarks</Label>
              <Input id="credit-debit-notes-remarks"
                placeholder="Reason for cancellation"
                value={cancelRemarks}
                onChange={(e) => setCancelRemarks(e.target.value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCancelTarget(null)}>
              Dismiss
            </Button>
            <Button
              variant="destructive"
              disabled={cancelIrnMutation.isPending}
              onClick={() => cancelIrnMutation.mutate()}
            >
              {cancelIrnMutation.isPending ? 'Cancelling…' : 'Cancel IRN'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>New {tab === 'CREDIT' ? 'Credit' : 'Debit'} Note</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="credit-debit-notes-party">Party</Label>
              <Combobox id="credit-debit-notes-party"
                options={buyers.map(p => ({ value: p.id, label: p.name }))}
                value={partyId}
                onChange={(v) => { setPartyId(v); setSaleDispatchId(''); }}
                placeholder="Search party…"
              />
            </div>

            {dispatchOptions.length > 0 && (
              <div className="space-y-2">
                <Label htmlFor="credit-debit-notes-reference-invoice-optional">Reference Invoice (optional)</Label>
                <Select value={saleDispatchId} onValueChange={setSaleDispatchId}>
                  <SelectTrigger id="credit-debit-notes-reference-invoice-optional"><SelectValue placeholder="None" /></SelectTrigger>
                  <SelectContent>
                    {dispatchOptions.map((d) => (
                      <SelectItem key={d.id} value={d.id}>{d.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-2">
                <Label htmlFor="note-date">Date</Label>
                <Input id="note-date" type="date" value={noteDate} onChange={(e) => setNoteDate(e.target.value)} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="gst-rate">GST %</Label>
                <Input id="gst-rate" type="number" step="0.01" value={gstRate} onChange={(e) => setGstRate(e.target.value)} />
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="reason">Reason</Label>
              <Input id="reason" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Rate correction, quality shortfall" />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-2">
                <Label htmlFor="quantity">Quantity (optional)</Label>
                <Input id="quantity" type="number" step="0.01" value={quantity} onChange={(e) => setQuantity(e.target.value)} placeholder="e.g. 50" />
              </div>
              <div className="space-y-2">
                <Label htmlFor="rate">Rate (optional)</Label>
                <Input id="rate" type="number" step="0.01" value={rate} onChange={(e) => setRate(e.target.value)} placeholder="e.g. 24.50" />
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="taxable-value">Taxable Value (₹)</Label>
              <Input id="taxable-value" type="number" step="0.01" value={taxableValue} onChange={(e) => setTaxableValue(e.target.value)} />
            </div>

            <div className="rounded-md border bg-muted/30 p-3 text-sm space-y-1">
              <div className="flex justify-between"><span className="text-muted-foreground">GST Amount</span><span>{rupees(gstAmount)}</span></div>
              <div className="flex justify-between font-semibold"><span>Total</span><span>{rupees(totalAmount)}</span></div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
            <Button disabled={!isValid || createMutation.isPending} onClick={() => createMutation.mutate()}>
              {createMutation.isPending ? 'Creating…' : 'Create'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

import { invalidatePayments } from '@/lib/invalidatePayments';
import { PageHeader } from '@/components/PageHeader';
import { postPaymentWithAdvanceCheck } from '@/lib/unfixedPayment';
import { useState, useMemo, useEffect } from 'react';
import { useQuery, useMutation, useQueryClient, keepPreviousData } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Wallet, Plus, Pencil, Trash2 } from 'lucide-react';
import { api, getErrorMessage } from '@/lib/api';
import { PaginationBar } from '@/components/ui/pagination-bar';
import { ScreenshotUpload, nameKey, type ExtractedTransaction } from '@/components/ScreenshotUpload';
import { ExportButtons } from '@/components/ExportButtons';
import { SearchInput } from '@/components/ui/search-input';
import type { ExportColumn } from '@/lib/export';
import type { Payment, Party, Broker, PaymentType, CompanyProfile } from '@/lib/types';
import { rupees, shortDate } from '@/lib/format';
import { findCompanyVehicle, companyVehicleNumbers } from '@/lib/calc';
import { Button } from '@/components/ui/button';
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from '@/components/ui/table';
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue,
} from '@/components/ui/select';
import { Combobox } from '@/components/ui/combobox';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { SetOffsRegister } from '@/components/SetOffsRegister';
import { GstHoldbackNotice } from '@/components/GstHoldbackNotice';
import { WhatsAppIcon } from '@/components/icons/WhatsAppIcon';
import { LorryPaymentShareDialog } from '@/components/LorryPaymentShareDialog';
import type { LorryPaymentData } from '@/lib/lorryPaymentTemplate';

// Types you can record directly from this page. Gunny Bags, Electricity,
// Maintenance and Drawings are entered on their own detail pages (which auto-post
// a linked Payment here), so they are intentionally absent from this form.
const PAYMENT_TYPE_GROUPS: { label: string; items: { value: PaymentType; label: string }[] }[] = [
  {
    label: 'Suppliers & Counterparties',
    items: [
      { value: 'SUPPLIER', label: 'Supplier Payment' },
      { value: 'TRANSPORTER_INWARD', label: 'Transporter Freight (Inward)' },
      { value: 'TRANSPORTER_OUTWARD', label: 'Transporter Freight (Outward)' },
      { value: 'BROKER', label: 'Broker Commission' },
      { value: 'HAMALI', label: 'Hamali Payment' },
    ],
  },
  {
    label: 'Expenses',
    items: [
      { value: 'TRANSPORT', label: 'Transport Fee' },
      { value: 'OTHER', label: 'Other Expense' },
    ],
  },
];

// Full label map for rendering ANY payment in the table, including the ones
// auto-created from detail pages (which aren't offered in the form above).
const PAYMENT_TYPES: { value: PaymentType; label: string }[] = [
  ...PAYMENT_TYPE_GROUPS.flatMap((g) => g.items),
  { value: 'GUNNY_BAGS', label: 'Gunny Bags' },
  { value: 'ELECTRICITY', label: 'Electricity' },
  { value: 'MAINTENANCE', label: 'Repairs & Maintenance' },
  { value: 'DRAWINGS', label: 'Drawings' },
];

// Types that settle a specific counterparty (they have their own picker below).
// Everything else is a direct-cash expense/drawing that uses the free-text payee.
const COUNTERPARTY_TYPES: PaymentType[] = ['SUPPLIER', 'TRANSPORTER_INWARD', 'TRANSPORTER_OUTWARD', 'BROKER', 'HAMALI'];

// Payments created from a detail page (Gunny Bags / Electricity / Maintenance /
// Drawings). They're read-only here - edit or delete them on their own page so
// both sides stay in sync.
const MANAGED_ELSEWHERE: Partial<Record<PaymentType, string>> = {
  GUNNY_BAGS: 'Gunny Bags page',
  ELECTRICITY: 'Electricity page',
  MAINTENANCE: 'Maintenance page',
  DRAWINGS: 'Drawings page',
};

function paymentTypeLabel(p: Payment): string {
  return PAYMENT_TYPES.find((t) => t.value === p.type)?.label ?? p.type;
}

function paymentPaidTo(p: Payment): string {
  if (p.type === 'SUPPLIER' || p.type === 'HAMALI') return p.party?.name ?? '-';
  if (p.type === 'BROKER') return p.broker?.name ?? '-';
  if (p.type === 'TRANSPORTER_INWARD' || p.type === 'TRANSPORTER_OUTWARD') {
    return p.lorryNumber ? `Transporter (Lorry ${p.lorryNumber})` : 'Transporter';
  }
  return p.payee || paymentTypeLabel(p);
}

const PAYMENT_EXPORT_COLUMNS: ExportColumn<Payment>[] = [
  { header: 'Date', value: (p) => shortDate(p.date) },
  { header: 'Type', value: (p) => paymentTypeLabel(p) },
  { header: 'Paid To', value: (p) => paymentPaidTo(p) },
  { header: 'Ref / Cheque', value: (p) => p.reference ?? '' },
  { header: 'Description', value: (p) => p.description ?? '' },
  { header: 'Amount', value: (p) => rupees(p.amount), excel: (p) => Number(p.amount), numFmt: '#,##0.00', align: 'right' },
];

export default function PaymentsPage() {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  // The payment being corrected, or null when recording a fresh one. The same
  // dialog serves both.
  const [editing, setEditing] = useState<Payment | null>(null);
  const [sharePaymentTarget, setSharePaymentTarget] = useState<LorryPaymentData | null>(null);
  // The payment being cancelled, and the reason being typed for it. A proper
  // in-app dialog rather than window.prompt(), which the desktop shell blocks.
  const [cancelFor, setCancelFor] = useState<Payment | null>(null);
  const [cancelReason, setCancelReason] = useState('');

  // Server-side pagination: only the visible page is fetched, so opening the page
  // stays fast no matter how long the payment history grows. "All" (Infinity) and
  // the Export button still pull the full set on demand.
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(50);
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(search);
      setPage(1);
    }, 250);
    return () => clearTimeout(t);
  }, [search]);
  useEffect(() => { setPage(1); }, [pageSize]);

  const searchParam = debouncedSearch.trim() ? `&search=${encodeURIComponent(debouncedSearch.trim())}` : '';

  const { data: pageData, isLoading } = useQuery<{ rows: Payment[]; total: number }>({
    queryKey: ['payments', { page, pageSize, search: debouncedSearch }],
    queryFn: ({ signal }) =>
      pageSize === Infinity
        // Register view: set-off legs are excluded server-side (no cash moved),
        // so the "All" page and the export below match the paged view.
        ? api<Payment[]>(`/payments?all=true&excludeSetOffs=true${searchParam}`, { signal }).then((rows) => ({ rows, total: rows.length }))
        : api<{ rows: Payment[]; total: number }>(`/payments?skip=${(page - 1) * pageSize}&take=${pageSize}${searchParam}`, { signal }),
    // Keep the previous page on screen while the next loads, so paging doesn't flash.
    placeholderData: keepPreviousData,
  });
  const visiblePayments: Payment[] = pageData?.rows ?? [];
  const total = pageData?.total ?? 0;
  const totalPages = pageSize === Infinity ? 1 : Math.max(1, Math.ceil(total / pageSize));

  const { data: parties } = useQuery({
    queryKey: ['parties'],
    queryFn: () => api<Party[]>('/parties'),
  });

  const { data: brokers } = useQuery({
    queryKey: ['brokers'],
    queryFn: () => api<Broker[]>('/brokers'),
  });

  const { data: company } = useQuery({
    queryKey: ['company'],
    queryFn: () => api<CompanyProfile>('/settings/company'),
  });

  const suppliers = useMemo(() => parties?.filter((p) => p.type !== 'BUYER' && p.type !== 'HAMALI_TEAM') ?? [], [parties]);
  const hamaliTeams = useMemo(() => parties?.filter((p) => p.type === 'HAMALI_TEAM') ?? [], [parties]);

  // Form State
  const [date, setDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [amount, setAmount] = useState('');
  const [type, setType] = useState<Payment['type']>('SUPPLIER');
  const [partyId, setPartyId] = useState('');
  const [brokerId, setBrokerId] = useState('');
  const [lorryNumber, setLorryNumber] = useState('');
  const [payee, setPayee] = useState('');
  const [reference, setReference] = useState('');
  const [description, setDescription] = useState('');
  // Retained so the proof screenshot is stored with the payment and WhatsApp'd
  // to the party.
  const [screenshotFile, setScreenshotFile] = useState<File | null>(null);

  function resetForm() {
    setDate(new Date().toISOString().slice(0, 10));
    setAmount('');
    setType('SUPPLIER');
    setPartyId('');
    setBrokerId('');
    setLorryNumber('');
    setPayee('');
    setReference('');
    setDescription('');
    setScreenshotFile(null);
  }

  /** Load a recorded payment back into the dialog so it can be corrected. */
  function openEdit(p: Payment) {
    setEditing(p);
    setDate(p.date.slice(0, 10));
    setAmount(String(Math.round(Number(p.amount))));
    setType(p.type);
    setPartyId(p.partyId ?? '');
    setBrokerId(p.brokerId ?? '');
    setLorryNumber(p.lorryNumber ?? '');
    setPayee(p.payee ?? '');
    setReference(p.reference ?? '');
    setDescription(p.description ?? '');
    setScreenshotFile(null);
    setOpen(true);
  }

  /** Pre-fill the form from a payment screenshot read by the server OCR. */
  function applyExtracted(data: ExtractedTransaction) {
    const filled: string[] = [];
    if (data.amount) { setAmount(String(data.amount)); filled.push('amount'); }
    if (data.date) { setDate(data.date.slice(0, 10)); filled.push('date'); }
    if (data.reference) { setReference(data.reference); filled.push('reference'); }
    if (data.description) { setDescription(data.description); filled.push('note'); }

    // Match the counterparty (whoever we paid) to a supplier first, then a broker.
    const matchName = data.matchedPartyName ?? data.counterpartyName;
    if (matchName) {
      const key = nameKey(matchName);
      const looseEq = (n: string) => { const k = nameKey(n); return k !== '' && (k === key || k.includes(key) || key.includes(k)); };
      const supplier = suppliers.find((s) => nameKey(s.name) === key) ?? suppliers.find((s) => looseEq(s.name));
      if (supplier) {
        setType('SUPPLIER'); setPartyId(supplier.id); setBrokerId('');
        filled.push(supplier.name);
      } else {
        const broker = brokers?.find((b) => nameKey(b.name) === key) ?? brokers?.find((b) => looseEq(b.name));
        if (broker) {
          setType('BROKER'); setBrokerId(broker.id); setPartyId('');
          filled.push(broker.name);
        } else {
          // Unknown recipient → keep it as a free-text payee on an expense payment.
          setPayee(matchName);
          filled.push(matchName);
        }
      }
    }

    if (filled.length) toast.success(`Read: ${filled.join(', ')}. Verify and record.`);
    else toast.message('Could not read the screenshot. Enter details manually.');
  }

  const mutation = useMutation({
    mutationFn: () => {
      const fields = {
        date,
        amount: Number(amount) || 0,
        type,
        partyId: (type === 'SUPPLIER' || type === 'HAMALI') ? partyId || null : null,
        brokerId: type === 'BROKER' ? brokerId || null : null,
        lorryNumber: (type === 'TRANSPORTER_INWARD' || type === 'TRANSPORTER_OUTWARD') ? lorryNumber || null : null,
        payee: !COUNTERPARTY_TYPES.includes(type) ? payee || null : null,
        reference: reference || null,
        description: description || null,
      };
      // Correcting an existing payment: the server re-posts its journal entry
      // from these values. The stored proof screenshot is left as it was.
      if (editing) {
        return api<Payment>(`/payments/${editing.id}`, { method: 'PATCH', body: fields });
      }
      // With a proof screenshot the create goes multipart so the server can
      // persist the file and WhatsApp it to the party; otherwise plain JSON.
      // Null = the user declined an unfixed contract's over-advance warning.
      return postPaymentWithAdvanceCheck<Payment>(fields, screenshotFile);
    },
    onSuccess: (saved) => {
      if (!saved) return;
      void invalidatePayments(qc);
      toast.success(editing ? 'Payment updated' : 'Payment recorded successfully');
      setOpen(false);
      setEditing(null);
      resetForm();
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const deleteMutation = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) =>
      api(`/payments/${id}`, { method: 'DELETE', body: { reason } }),
    onSuccess: () => {
      void invalidatePayments(qc);
      toast.success('Payment reversed');
      setCancelFor(null);
      setCancelReason('');
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const isValid =
    Number(amount) > 0 &&
    (type !== 'SUPPLIER' || partyId) &&
    (type !== 'HAMALI' || partyId) &&
    (type !== 'BROKER' || brokerId);

  return (
    <div className="space-y-6">
      <PageHeader
        icon={Wallet}
        title="Payments"
        description="Record cash or bank payments to suppliers, transporters, brokers, or other expenses. Automatically generates general ledger postings."
      />

      {/* Money that left the bank, and knock-offs that settled bills without it.
          Kept as separate registers on purpose - a set-off is not a payment. */}
      <Tabs defaultValue="payments" className="space-y-4">
        <TabsList>
          <TabsTrigger value="payments">Payments</TabsTrigger>
          <TabsTrigger value="set-offs">Set-offs</TabsTrigger>
        </TabsList>

        <TabsContent value="payments" className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <SearchInput
              value={search}
              onValueChange={setSearch}
              placeholder="Search party, broker, lorry, ref no, description…"
              containerClassName="w-full sm:w-80"
              className="h-9"
            />
            <div className="flex items-center gap-2">
              <ExportButtons
                filename="Payments"
                title="Payments Register"
                subtitle={`${total} payment(s)`}
                columns={PAYMENT_EXPORT_COLUMNS}
                rows={() => api<Payment[]>(`/payments?all=true&excludeSetOffs=true${searchParam}`)}
              />
              <Button onClick={() => { setEditing(null); resetForm(); setOpen(true); }}>
                <Plus className="h-4 w-4" /> Record Payment
              </Button>
            </div>
          </div>

          <div className="rounded-lg border bg-card overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Date</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Paid To</TableHead>
                  <TableHead>Ref / Cheque</TableHead>
                  <TableHead>Description</TableHead>
                  <TableHead className="text-right">Amount</TableHead>
                  <TableHead className="w-24 text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading && (
                  <TableRow><TableCell colSpan={7} className="text-center text-muted-foreground py-8">Loading…</TableCell></TableRow>
                )}
                {!isLoading && total === 0 && (
                  <TableRow>
                    <TableCell colSpan={7} className="text-center text-muted-foreground py-8">
                      {debouncedSearch.trim() ? `No payments found matching "${debouncedSearch.trim()}".` : 'No payments recorded yet.'}
                    </TableCell>
                  </TableRow>
                )}
                {visiblePayments.map((p) => {
                  const typeLabel = PAYMENT_TYPES.find((t) => t.value === p.type)?.label ?? p.type;
                  const managedIn = MANAGED_ELSEWHERE[p.type];
                  let paidToText = '-';
                  if (p.type === 'SUPPLIER' || p.type === 'HAMALI') {
                    paidToText = p.party?.name ?? '-';
                  } else if (p.type === 'BROKER') {
                    paidToText = p.broker?.name ?? '-';
                  } else if (p.type === 'TRANSPORTER_INWARD' || p.type === 'TRANSPORTER_OUTWARD') {
                    paidToText = p.lorryNumber ? `Transporter (Lorry ${p.lorryNumber})` : 'Transporter';
                  } else {
                    paidToText = p.payee || typeLabel;
                  }
    
                  return (
                    <TableRow key={p.id}>
                      <TableCell>{shortDate(p.date)}</TableCell>
                      <TableCell className="font-semibold text-xs text-muted-foreground">
                        {typeLabel}
                        {managedIn && <span className="ml-1.5 font-normal italic text-xs">· via {managedIn}</span>}
                      </TableCell>
                      <TableCell className="font-medium">{paidToText}</TableCell>
                      <TableCell className="font-mono text-xs">{p.reference ?? '-'}</TableCell>
                      <TableCell className="max-w-xs truncate text-muted-foreground">{p.description ?? '-'}</TableCell>
                      <TableCell className="text-right font-bold text-rose-600 dark:text-rose-400">{rupees(p.amount)}</TableCell>
                      <TableCell className="text-right">
                        {managedIn ? (
                          <span className="text-xs text-muted-foreground pr-1" title={`Edit or delete this on the ${managedIn}`}>-</span>
                        ) : (
                          <div className="flex items-center justify-end gap-1">
                            {p.lorryNumber && (
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-8 w-8 text-emerald-600 dark:text-emerald-400 hover:text-emerald-700 hover:bg-emerald-50 dark:hover:bg-emerald-950/40"
                                title="Share Lorry Freight Payment Receipt via WhatsApp (EN/TE/HI/TA)"
                                onClick={() => {
                                  const cv = findCompanyVehicle(p.lorryNumber, company?.companyVehicles);
                                  const knmList = companyVehicleNumbers(company?.companyVehicles);
                                  const isKnm = Boolean(
                                    (p.lorryNumber && knmList.includes(p.lorryNumber.trim().toLowerCase())) ||
                                    (p.payee && /knm/i.test(p.payee))
                                  );
                                  setSharePaymentTarget({
                                    date: p.date,
                                    lorryNumber: p.lorryNumber!,
                                    driverPhone: isKnm ? '9440416639' : (cv?.driverPhone || null),
                                    driverName: isKnm ? 'KNM Transport (Reddy)' : (cv?.driverName || null),
                                    ownerPhone: company?.ownerWhatsappNumber || null,
                                    destination: '-',
                                    grossFreight: Number(p.amount),
                                    kata: 0,
                                    hamali: 0,
                                    otherDeductions: 0,
                                    netPayable: Number(p.amount),
                                    amountPaid: Number(p.amount),
                                    reference: p.reference ?? null,
                                    balance: 0,
                                    isKnm,
                                  });
                                }}
                              >
                                <WhatsAppIcon className="h-4 w-4 fill-emerald-600 dark:fill-emerald-400" />
                              </Button>
                            )}
                            <Button
                              variant="ghost"
                              size="icon"
                              title="Edit this payment"
                              onClick={() => openEdit(p)}
                            >
                              <Pencil className="h-4 w-4 text-muted-foreground" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              title="Reverse this payment"
                              onClick={() => {
                                setCancelReason('');
                                setCancelFor(p);
                              }}
                            >
                              <Trash2 className="h-4 w-4 text-destructive" />
                            </Button>
                          </div>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
            <PaginationBar page={page} setPage={setPage} pageSize={pageSize} setPageSize={setPageSize} totalPages={totalPages} total={total} />
          </div>
        </TabsContent>

        <TabsContent value="set-offs">
          <SetOffsRegister parties={parties} />
        </TabsContent>
      </Tabs>

      <Dialog open={open} onOpenChange={(o) => { setOpen(o); if (!o) setEditing(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{editing ? 'Edit Payment' : 'Record Payment'}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            {editing ? (
              <p className="rounded-md bg-muted/60 px-3 py-2 text-xs text-muted-foreground">
                Saving re-posts this payment's ledger entry from the corrected values. The proof screenshot
                already on file is kept, and no new WhatsApp notification is sent.
              </p>
            ) : (
              <ScreenshotUpload
                endpoint="/payments/extract"
                hint="Drop a payment screenshot to auto-fill"
                onExtracted={applyExtracted}
                onFile={setScreenshotFile}
              />
            )}

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-2">
                <Label htmlFor="date">Payment Date</Label>
                <Input id="date" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="amount">Amount (₹)</Label>
                <Input id="amount" type="number" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="e.g. 50000" />
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="payments-payment-type">Payment Type</Label>
              <Select value={type} onValueChange={(val: any) => { setType(val); setPartyId(''); setBrokerId(''); setLorryNumber(''); setPayee(''); }}>
                <SelectTrigger id="payments-payment-type"><SelectValue placeholder="Select type" /></SelectTrigger>
                <SelectContent>
                  {PAYMENT_TYPE_GROUPS.map((g) => (
                    <SelectGroup key={g.label}>
                      <SelectLabel>{g.label}</SelectLabel>
                      {g.items.map((t) => (
                        <SelectItem key={t.value} value={t.value}>{t.label}</SelectItem>
                      ))}
                    </SelectGroup>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {(type === 'SUPPLIER' || type === 'HAMALI') && (
              <div className="space-y-2">
                <Label htmlFor="payments-field">{type === 'HAMALI' ? 'Hamali Team' : 'Supplier'}</Label>
                <Combobox id="payments-field"
                  options={(type === 'HAMALI' ? hamaliTeams : suppliers).map(s => ({ value: s.id, label: s.name }))}
                  value={partyId}
                  onChange={setPartyId}
                  placeholder={type === 'HAMALI' ? 'Search hamali team…' : 'Search supplier…'}
                />
              </div>
            )}

            {type === 'SUPPLIER' && partyId && <GstHoldbackNotice partyId={partyId} amount={Number(amount) || 0} />}

            {type === 'BROKER' && (
              <div className="space-y-2">
                <Label htmlFor="payments-broker">Broker</Label>
                <Combobox id="payments-broker"
                  options={brokers?.map(b => ({ value: b.id, label: b.name })) ?? []}
                  value={brokerId}
                  onChange={setBrokerId}
                  placeholder="Search broker…"
                />
              </div>
            )}

            {type === 'TRANSPORT' && (
              <div className="space-y-2">
                <Label htmlFor="lorry">Lorry / Vehicle Number</Label>
                <Input id="lorry" value={lorryNumber} onChange={(e) => setLorryNumber(e.target.value)} placeholder="e.g. AP02AB1234" />
                <p className="text-xs text-muted-foreground">Required to match freight charges to the corresponding vehicle.</p>
              </div>
            )}

            {!COUNTERPARTY_TYPES.includes(type) && (
              <div className="space-y-2">
                <Label htmlFor="payee">Paid To / Payee</Label>
                <Input id="payee" value={payee} onChange={(e) => setPayee(e.target.value)} placeholder="e.g. Shabri Reddy, APSPDCL, labour contractor" />
                <p className="text-xs text-muted-foreground">Optional - the person or party who received this payment.</p>
              </div>
            )}

            <div className="space-y-2">
              <Label htmlFor="ref">Reference (Cheque / UTR / Cash)</Label>
              <Input id="ref" value={reference} onChange={(e) => setReference(e.target.value)} placeholder="e.g. UTR123456789" />
            </div>

            <div className="space-y-2">
              <Label htmlFor="desc">Description</Label>
              <Input id="desc" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Optional comments" />
            </div>

            <DialogFooter>
              <Button onClick={() => mutation.mutate()} disabled={!isValid || mutation.isPending}>
                {mutation.isPending ? 'Saving…' : editing ? 'Save Changes' : 'Record Payment'}
              </Button>
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>

      {/* Lorry Freight Payment Receipt WhatsApp Dialog */}
      <LorryPaymentShareDialog
        open={sharePaymentTarget !== null}
        onOpenChange={(o) => { if (!o) setSharePaymentTarget(null); }}
        data={sharePaymentTarget}
        initialPhone={sharePaymentTarget?.driverPhone}
      />

      {/* Cancel-a-payment dialog. The server keeps the row and posts a reversing
          journal entry, so a reason is required and recorded. */}
      <Dialog open={cancelFor !== null} onOpenChange={(o) => { if (!o) setCancelFor(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Reverse this payment?</DialogTitle>
          </DialogHeader>
          {cancelFor && (
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">
                Reversing the payment of{' '}
                <span className="font-semibold text-foreground">{rupees(cancelFor.amount)}</span>{' '}
                to {paymentPaidTo(cancelFor)}. The payment is kept on record and a reversing
                ledger entry is posted so the books net to zero.
              </p>
              <div className="space-y-2">
                <Label htmlFor="cancel-reason">Reason for cancelling</Label>
                <Input
                  id="cancel-reason"
                  autoFocus
                  value={cancelReason}
                  onChange={(e) => setCancelReason(e.target.value)}
                  placeholder="e.g. entered twice, wrong amount"
                  onKeyDown={(e) => {
                    if (
                      e.key === 'Enter' &&
                      cancelReason.trim().length >= 3 &&
                      !deleteMutation.isPending
                    ) {
                      deleteMutation.mutate({ id: cancelFor.id, reason: cancelReason.trim() });
                    }
                  }}
                />
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setCancelFor(null)}>
              Keep payment
            </Button>
            <Button
              variant="destructive"
              disabled={cancelReason.trim().length < 3 || deleteMutation.isPending}
              onClick={() => {
                if (cancelFor) {
                  deleteMutation.mutate({ id: cancelFor.id, reason: cancelReason.trim() });
                }
              }}
            >
              {deleteMutation.isPending ? 'Reversing…' : 'Reverse payment'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

import { invalidatePayments } from '@/lib/invalidatePayments';
import { useState, useMemo } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api } from '@/lib/api';
import { postPaymentWithAdvanceCheck } from '@/lib/unfixedPayment';
import type { Party, Purchase, Payment, DustPurchase } from '@/lib/types';
import { rupees, shortDate, toTonnes } from '@/lib/format';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { TrendingDown, Loader2, ChevronRight, Undo2, IndianRupee, ArrowLeftRight, AlertTriangle } from 'lucide-react';
import { Fragment } from 'react';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Segmented } from '@/components/ui/segmented';
import { PaginationBar } from '@/components/ui/pagination-bar';
import { SearchInput } from '@/components/ui/search-input';
import { usePagedRows } from '@/lib/usePagedRows';
import { ExportButtons } from '@/components/ExportButtons';
import { PageHeader } from '@/components/PageHeader';
import { ScreenshotUpload } from '@/components/ScreenshotUpload';
import { SetOffDialog } from '@/components/SetOffDialog';
import { ExpandPanel, PanelLabel, PanelStack, PanelCard, PanelTitle, PanelMeta, Figure, PanelEmpty } from '@/components/ExpandPanel';
import { cn } from '@/lib/utils';
import type { ExportColumn } from '@/lib/export';
import { confirmDialog } from '@/lib/confirm';

// Payment-status tabs. "Unpaid" catches anything with even ₹1 still outstanding
// (i.e. both fully-unpaid and partially-paid bills).
type PayFilter = 'ALL' | 'PAID' | 'UNPAID';

const PAY_FILTERS: { value: PayFilter; label: string }[] = [
  { value: 'ALL', label: 'All' },
  { value: 'PAID', label: 'Paid' },
  { value: 'UNPAID', label: 'Unpaid' },
];

type PurchaseRow = Purchase & {
  stockIn?: {
    arrivalDate?: string;
    lorryNumber: string;
    invoiceNumber: string;
    purchaseOrder: {
      partyId: string;
    };
  };
};

interface OutstandingPurchase {
  id: string;
  // GRAIN = a verified stock-in purchase (FIFO-matched to payments).
  // DUST  = a pre-cleaner dust / tamarind byproduct purchase (matched to
  //         payments only by a direct DUST:<id>:<mode> reference - never FIFO).
  // UNFIXED = the price difference booked when an unfixed-price contract was
  //         fixed (FIFO-matched like grain, dated on the fix date).
  kind: 'GRAIN' | 'DUST' | 'UNFIXED';
  /** Open unfixed contract this lorry belongs to - its bill is held, not due. */
  unfixed?: { contractNo: string; fixDeadline: string } | null;
  partyId: string;
  purchaseDate: Date;
  partyName: string;
  invoiceNumber: string | null;
  pricePerKg: string;
  tonnageKg: number;
  lorryNumber: string | null;
  dueAge: number;
  amount: number;
  totalAmount: number;
  status: string;
  appliedPayments: { date: string; amount: number; mode: string }[];
  deletablePaymentIds: string[];
}

/** The slice of /unfixed-contracts this page reads. */
interface UnfixedListRow {
  id: string;
  contractNo: string;
  status: string;
  fixDate: string | null;
  finalRate: number | null;
  fixedNetKg: number | null;
  upliftAmount: number | null;
  upliftGst: number | null;
  suppInvoiceNo: string | null;
  party: { id: string };
}

interface PayDialogState {
  bill: OutstandingPurchase;
  date: string;
  amount: string;
  mode: string;
}

const PURCHASE_DUES_COLUMNS: ExportColumn<OutstandingPurchase>[] = [
  { header: 'Date Purchased', value: (b) => shortDate(b.purchaseDate.toISOString()) },
  { header: 'Party (Supplier)', value: (b) => b.partyName },
  { header: 'Invoice No', value: (b) => b.invoiceNumber ?? '' },
  { header: 'Price/kg', value: (b) => rupees(b.pricePerKg), excel: (b) => Number(b.pricePerKg), numFmt: '#,##0.00', align: 'right' },
  { header: 'Tonnage (t)', value: (b) => toTonnes(b.tonnageKg).toFixed(2), excel: (b) => toTonnes(b.tonnageKg), numFmt: '#,##0.00', align: 'right' },
  { header: 'Vehicle No', value: (b) => b.lorryNumber ?? '' },
  { header: 'Total Amount', value: (b) => rupees(b.totalAmount), excel: (b) => b.totalAmount, numFmt: '#,##0.00', align: 'right' },
  { header: 'Outstanding', value: (b) => rupees(b.amount), excel: (b) => b.amount, numFmt: '#,##0.00', align: 'right' },
  { header: 'Status', value: (b) => b.status, align: 'center' },
  { header: 'Due Age (days)', value: (b) => (b.status === 'Paid' ? '' : b.dueAge), align: 'center' },
];

export default function PurchaseDuesPage() {
  const qc = useQueryClient();
  const [payDialog, setPayDialog] = useState<PayDialogState | null>(null);
  // Optional proof screenshot stored against the payment (no AI read here -
  // the amount and party are already known from the bill being settled).
  const [payProof, setPayProof] = useState<File | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  // Knock-off against the same party's open sale invoices. `undefined` = closed;
  // a party id opens it pre-filled from the row that asked for it.
  const [setOffParty, setSetOffParty] = useState<string | undefined>();
  const [setOffOpen, setSetOffOpen] = useState(false);
  const [payFilter, setPayFilter] = useState<PayFilter>('ALL');
  const [search, setSearch] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  const { data: parties, isLoading: loadingParties } = useQuery({
    queryKey: ['parties'],
    queryFn: () => api<Party[]>('/parties'),
  });

  const { data: purchases, isLoading: loadingPurchases } = useQuery({
    queryKey: ['purchases'],
    queryFn: () => api<PurchaseRow[]>('/purchases?all=true'),
  });

  const { data: payments, isLoading: loadingPayments } = useQuery({
    // Must fetch the FULL payment history (not the default latest-100). FIFO
    // allocation runs across every payment; capping it makes older fully-paid
    // bills reappear as unpaid and massively overstates Net Outstanding.
    queryKey: ['payments', { all: true }],
    queryFn: () => api<Payment[]>('/payments?all=true'),
  });

  // Pre-cleaner dust / tamarind byproduct purchases live in their own table and
  // raise a real supplier payable, but they never flow through the StockIn →
  // Purchase → verification chain the grain list is built from. Pull them in so
  // they show as dues too.
  const { data: dustPurchases, isLoading: loadingDust } = useQuery({
    queryKey: ['dust-purchases'],
    queryFn: () => api<DustPurchase[]>('/dust-purchases'),
  });

  // Unfixed-price contracts: the fixed price differences are bills too, and a
  // lorry on an OPEN contract shows as "held" (not due until the party fixes).
  const { data: unfixed, isLoading: loadingUnfixed } = useQuery({
    queryKey: ['unfixed-contracts'],
    queryFn: () => api<{ contracts: UnfixedListRow[] }>('/unfixed-contracts'),
  });
  const { data: unfixedFlags } = useQuery({
    queryKey: ['unfixed-flags'],
    queryFn: () => api<{ byPurchaseId: Record<string, { contractNo: string; fixDeadline: string }> }>('/unfixed-contracts/flags'),
  });

  const payMutation = useMutation({
    // With a proof screenshot the create goes multipart so the server can
    // persist the file against the payment; otherwise plain JSON. A payment
    // past an unfixed contract's advance share asks for confirmation first.
    mutationFn: ({ file, ...fields }: {
      date: string; amount: number; type: string; partyId: string;
      purchaseId?: string; reference?: string; unfixedContractId?: string; file: File | null;
    }) => postPaymentWithAdvanceCheck(fields, file),
    onSuccess: (res) => {
      if (res === null) return; // declined the over-advance warning
      void qc.invalidateQueries({ queryKey: ['unfixed-contracts'] });
      toast.success('Payment recorded');
      void invalidatePayments(qc);
      setPayProof(null);
      setPayDialog(null);
    },
    onError: () => toast.error('Failed to record payment'),
  });

  const undoMutation = useMutation({
    mutationFn: async (ids: string[]) => {
      for (const id of ids) {
        await api(`/payments/${id}`, { method: 'DELETE' });
      }
    },
    onSuccess: () => {
      toast.success('Payment removed');
      void invalidatePayments(qc);
    },
    onError: () => toast.error('Failed to remove payment'),
  });

  const isLoading = loadingParties || loadingPurchases || loadingPayments || loadingDust || loadingUnfixed;

  // FIFO allocation across every supplier/purchase/payment - O(n²)-ish and must
  // be memoized so it doesn't recompute on every render (e.g. each keystroke in
  // the payment dialog, which only touches unrelated state).
  // Suppliers list: non-buyers, non-hamali
  const suppliers = useMemo(() => parties?.filter((p) => p.type !== 'BUYER' && p.type !== 'HAMALI_TEAM') ?? [], [parties]);

  // FIFO allocation across every supplier/purchase/payment - pre-indexed maps for O(N) performance
  const { outstandingPurchases, totalBillingAll, totalPaymentsAll, unallocatedAdvancesBySupplier, supplierOpeningById } = useMemo(() => {
    const isDustRef = (ref?: string | null) => !!ref && ref.startsWith('DUST:');

    // Pre-index purchases by partyId
    const purchasesByParty = new Map<string, typeof purchases>();
    for (const p of purchases ?? []) {
      const partyId = p.stockIn?.purchaseOrder?.partyId;
      if (!partyId || !p.verification) continue;
      let arr = purchasesByParty.get(partyId);
      if (!arr) { arr = []; purchasesByParty.set(partyId, arr); }
      arr.push(p);
    }

    // Pre-index payments by partyId
    const paymentsByParty = new Map<string, typeof payments>();
    for (const pay of payments ?? []) {
      if (pay.type !== 'SUPPLIER' || !pay.partyId) continue;
      let arr = paymentsByParty.get(pay.partyId);
      if (!arr) { arr = []; paymentsByParty.set(pay.partyId, arr); }
      arr.push(pay);
    }

    // Pre-index dust purchases by partyId
    const dustByParty = new Map<string, typeof dustPurchases>();
    for (const d of dustPurchases ?? []) {
      let arr = dustByParty.get(d.partyId);
      if (!arr) { arr = []; dustByParty.set(d.partyId, arr); }
      arr.push(d);
    }

    const rows: OutstandingPurchase[] = [];
    const unallocatedAdvancesBySupplier = new Map<string, { partyId: string; partyName: string; amount: number; count: number }>();
    const supplierOpeningById = new Map<string, number>();

    let totalBillingAll = 0;
    let totalPaymentsAll = 0;

    suppliers.forEach((s) => {
      const rawOpening = Number(s.openingBalance || 0);
      const isCr = s.openingBalanceType === 'CR' || (s.openingBalanceType !== 'DR' && s.type !== 'BUYER');
      const signedOpening = rawOpening ? (isCr ? rawOpening : -rawOpening) : 0;
      if (signedOpening) supplierOpeningById.set(s.id, signedOpening);

      // Fixed unfixed-contract price differences join the grain FIFO queue as
      // synthetic bills shaped like a purchase row.
      const fixedDiffs = (unfixed?.contracts ?? [])
        .filter((c) => c.status === 'FIXED' && c.party.id === s.id)
        .map((c) => ({
          id: `UFX-${c.id}`,
          createdAt: c.fixDate ?? new Date().toISOString(),
          netWeightKg: c.fixedNetKg ?? 0,
          stockIn: { arrivalDate: c.fixDate ?? undefined, lorryNumber: '', invoiceNumber: c.suppInvoiceNo ?? c.contractNo, purchaseOrder: { partyId: s.id } },
          verification: {
            totalAmount: String(Math.round(Number(c.upliftAmount ?? 0) + Number(c.upliftGst ?? 0))),
            pricePerKg: String(c.finalRate ?? 0),
            finalWeightKg: c.fixedNetKg ?? 0,
            billingWeightKg: c.fixedNetKg ?? 0,
          },
          __unfixedContractNo: c.contractNo,
        }))
        .filter((d) => Number(d.verification.totalAmount) > 0) as unknown as PurchaseRow[];

      const rawActive = [...(purchasesByParty.get(s.id) ?? []), ...fixedDiffs];
      const activePurchases = rawActive
        .map((p) => {
          const arrTime = new Date(p.stockIn?.arrivalDate || p.createdAt).getTime();
          const total = p.verification ? Math.round(Number(p.verification.totalAmount)) : 0;
          return {
            ...p,
            arrTime,
            totalAmount: total,
            remainingAmount: total,
            appliedPayments: [] as OutstandingPurchase['appliedPayments'],
            deletablePaymentIds: [] as string[],
          };
        })
        .sort((a, b) => a.arrTime - b.arrTime);

      activePurchases.forEach((p) => { totalBillingAll += p.totalAmount; });

      const rawPartyPayments = paymentsByParty.get(s.id) ?? [];
      const partyPayments = rawPartyPayments
        .map((p) => ({
          ...p,
          payTime: new Date(p.date).getTime(),
        }))
        .sort((a, b) => a.payTime - b.payTime);

      const totalPaid = partyPayments.reduce((sum, p) => sum + Number(p.amount), 0);
      totalPaymentsAll += totalPaid;

      // Apply direct payments first
      activePurchases.forEach((p) => {
        const directPayments = partyPayments.filter((pay) => pay.purchaseId === p.id);
        directPayments.forEach((pay) => {
          p.deletablePaymentIds.push(pay.id);
          const amt = Number(pay.amount);
          if (p.remainingAmount > 0) {
            const applied = Math.min(amt, p.remainingAmount);
            p.remainingAmount -= applied;
            p.appliedPayments.push({
              date: pay.date,
              amount: applied,
              mode: pay.reference || 'Manual',
            });
          }
        });
      });

      // Grain FIFO pool = floating (non-bill-linked) general payments
      const floatingPayments = partyPayments
        .filter((p) => !p.purchaseId && !isDustRef(p.reference))
        .map((p) => ({
          ...p,
          available: Number(p.amount),
        }));

      floatingPayments.forEach((payment) => {
        if (payment.available <= 0) return;

        // Eligible purchases: unpaid purchases with purchaseDate <= paymentDate
        const eligiblePurchases = activePurchases
          .filter((p) => p.remainingAmount > 0 && p.arrTime <= payment.payTime);

        for (const p of eligiblePurchases) {
          if (payment.available <= 0) break;
          const applied = Math.min(payment.available, p.remainingAmount);
          payment.available -= applied;
          p.remainingAmount -= applied;

          if (!p.deletablePaymentIds.includes(payment.id)) {
            p.deletablePaymentIds.push(payment.id);
          }

          p.appliedPayments.push({
            date: payment.date,
            amount: applied,
            mode: payment.reference || 'Manual',
          });
        }

        // If the floating payment still has unused amount (advance payment), apply to remaining open purchases
        if (payment.available > 0) {
          const upcomingPurchases = activePurchases.filter((p) => p.remainingAmount > 0);

          for (const p of upcomingPurchases) {
            if (payment.available <= 0) break;
            const applied = Math.min(payment.available, p.remainingAmount);
            payment.available -= applied;
            p.remainingAmount -= applied;

            if (!p.deletablePaymentIds.includes(payment.id)) {
              p.deletablePaymentIds.push(payment.id);
            }

            p.appliedPayments.push({
              date: payment.date,
              amount: applied,
              mode: payment.reference || 'Manual',
            });
          }
        }
      });

      // Track any unallocated advance payments remaining after FIFO application
      let supplierUnallocatedAdvance = 0;
      let unallocatedCount = 0;
      floatingPayments.forEach((payment) => {
        if (payment.available > 0.01) {
          supplierUnallocatedAdvance += payment.available;
          unallocatedCount += 1;
        }
      });
      if (supplierUnallocatedAdvance > 0.01) {
        unallocatedAdvancesBySupplier.set(s.id, {
          partyId: s.id,
          partyName: s.name,
          amount: Math.round(supplierUnallocatedAdvance),
          count: unallocatedCount,
        });
      }

      const today = new Date();
      activePurchases.forEach((p) => {
        let status = 'Unpaid';
        if (p.remainingAmount <= 0.01) status = 'Paid';
        else if (p.remainingAmount < p.totalAmount - 0.01) status = 'Partially Paid';

        const purchaseDate = new Date(p.stockIn?.arrivalDate || p.createdAt);
        const diffTime = today.getTime() - purchaseDate.getTime();
        const dueAge = Math.max(0, Math.ceil(diffTime / (1000 * 60 * 60 * 24)));

        const ufxNo = (p as unknown as { __unfixedContractNo?: string }).__unfixedContractNo;
        rows.push({
          id: p.id,
          kind: ufxNo ? 'UNFIXED' : 'GRAIN',
          unfixed: ufxNo ? null : (unfixedFlags?.byPurchaseId[p.id] ?? null),
          partyId: s.id,
          purchaseDate,
          partyName: s.name,
          invoiceNumber: p.stockIn?.invoiceNumber ?? null,
          pricePerKg: p.verification?.pricePerKg ?? '0',
          tonnageKg: p.verification?.finalWeightKg ?? p.verification?.billingWeightKg ?? p.netWeightKg,
          lorryNumber: ufxNo ? `Price fixed · ${ufxNo}` : (p.stockIn?.lorryNumber ?? null),
          dueAge,
          amount: p.remainingAmount,
          totalAmount: p.totalAmount,
          status,
          appliedPayments: p.appliedPayments,
          deletablePaymentIds: p.deletablePaymentIds,
        });
      });

      // ── Dust / tamarind byproduct purchases for this supplier ────────────────
      const supplierDust = dustByParty.get(s.id) ?? [];
      supplierDust.forEach((d) => {
        const total = Math.round(Number(d.amount));
        totalBillingAll += total;

        const tag = `DUST:${d.id}:`;
        const linked = partyPayments.filter((pay) => pay.reference?.startsWith(tag));
        const paid = linked.reduce((sum, pay) => sum + Number(pay.amount), 0);
        const remaining = Math.max(0, total - paid);

        let status = 'Unpaid';
        if (remaining <= 0.01) status = 'Paid';
        else if (paid > 0.01) status = 'Partially Paid';

        const purchaseDate = new Date(d.purchaseDate);
        const diffTime = today.getTime() - purchaseDate.getTime();
        const dueAge = Math.max(0, Math.ceil(diffTime / (1000 * 60 * 60 * 24)));

        rows.push({
          id: d.id,
          kind: 'DUST',
          partyId: s.id,
          purchaseDate,
          partyName: s.name,
          invoiceNumber: d.invoiceNumber ?? null,
          pricePerKg: d.pricePerKg,
          tonnageKg: d.weightKg,
          lorryNumber: d.lorryNumber ?? null,
          dueAge,
          amount: remaining,
          totalAmount: total,
          status,
          appliedPayments: linked.map((pay) => ({
            date: pay.date,
            amount: Number(pay.amount),
            mode: pay.reference?.split(':')[2] || 'Manual',
          })),
          deletablePaymentIds: linked.map((pay) => pay.id),
        });
      });
    });

    rows.sort((a, b) => a.purchaseDate.getTime() - b.purchaseDate.getTime());
    return {
      outstandingPurchases: rows,
      totalBillingAll,
      totalPaymentsAll,
      unallocatedAdvancesBySupplier,
      supplierOpeningById,
    };
  }, [suppliers, purchases, payments, dustPurchases, unfixed, unfixedFlags]);

  // Payment tab: All shows everything (incl. fully paid), Paid shows settled
  // bills, Unpaid shows anything still carrying a balance (partial or none).
  const paidCount = outstandingPurchases.filter((b) => b.status === 'Paid').length;
  const unpaidCount = outstandingPurchases.length - paidCount;

  // Both bounds parsed as LOCAL midnight - `new Date('2026-08-01')` is UTC
  // midnight, which in IST is 05:30 and would drop a bill dated that morning.
  const query = search.trim().toLowerCase();
  const fromTime = fromDate ? new Date(`${fromDate}T00:00:00`).getTime() : null;
  const toTime = toDate ? new Date(`${toDate}T23:59:59.999`).getTime() : null;
  const filtersActive = !!query || !!fromDate || !!toDate;

  const shownPurchases = outstandingPurchases.filter((b) => {
    if (payFilter === 'PAID' && b.status !== 'Paid') return false;
    if (payFilter === 'UNPAID' && b.status === 'Paid') return false;
    if (query && !(
      b.partyName.toLowerCase().includes(query) ||
      (b.invoiceNumber ?? '').toLowerCase().includes(query)
    )) return false;
    const purchaseTime = b.purchaseDate.getTime();
    if (fromTime !== null && purchaseTime < fromTime) return false;
    if (toTime !== null && purchaseTime > toTime) return false;
    return true;
  });
  const { page, setPage, pageSize, setPageSize, totalPages, total, pageRows } = usePagedRows(shownPurchases, 50);

  const totalOutstandingBills = shownPurchases.reduce((sum, item) => sum + item.amount, 0);

  // For the currently filtered suppliers:
  const activeSupplierIds = useMemo(() => {
    if (filtersActive) {
      return new Set(shownPurchases.map((b) => b.partyId));
    }
    return new Set(suppliers.map((s) => s.id));
  }, [filtersActive, shownPurchases, suppliers]);

  const visibleOpeningTotal = useMemo(() => {
    let sum = 0;
    activeSupplierIds.forEach((id) => {
      sum += supplierOpeningById.get(id) ?? 0;
    });
    return sum;
  }, [activeSupplierIds, supplierOpeningById]);

  const visibleUnallocatedAdvances = useMemo(() => {
    let sum = 0;
    activeSupplierIds.forEach((id) => {
      sum += unallocatedAdvancesBySupplier.get(id)?.amount ?? 0;
    });
    return sum;
  }, [activeSupplierIds, unallocatedAdvancesBySupplier]);

  const unallocatedSupplierList = useMemo(() => {
    const list: Array<{ partyId: string; partyName: string; amount: number; count: number }> = [];
    activeSupplierIds.forEach((id) => {
      const item = unallocatedAdvancesBySupplier.get(id);
      if (item && item.amount > 0) list.push(item);
    });
    return list.sort((a, b) => b.amount - a.amount);
  }, [activeSupplierIds, unallocatedAdvancesBySupplier]);

  // Reconciled net payable (matches Party Ledger: Bills - Unallocated Advances + Opening Balance)
  const reconciledLedgerPayable = totalOutstandingBills - visibleUnallocatedAdvances + visibleOpeningTotal;

  function openPayDialog(bill: OutstandingPurchase) {
    const today = new Date().toISOString().slice(0, 10);
    setPayDialog({ bill, date: today, amount: String(Math.round(bill.amount)), mode: 'NEFT' });
  }

  function submitPay() {
    if (!payDialog) return;
    const amt = parseFloat(payDialog.amount);
    if (!payDialog.date || isNaN(amt) || amt <= 0) {
      toast.error('Please enter a valid date and amount');
      return;
    }
    const { bill } = payDialog;
    payMutation.mutate({
      date: payDialog.date,
      amount: amt,
      type: 'SUPPLIER',
      partyId: bill.partyId,
      // Dust/byproduct bills carry no Purchase row to link to, so instead of a
      // purchaseId we tag the payment with the bill's id + mode. The dues memo
      // settles the bill against payments carrying this exact tag (no FIFO).
      ...(bill.kind === 'DUST'
        ? { reference: `DUST:${bill.id}:${payDialog.mode}` }
        : bill.kind === 'UNFIXED'
          // The price-difference bill has no Purchase row: pay it against its contract.
          ? { unfixedContractId: bill.id.replace(/^UFX-/, ''), reference: payDialog.mode }
          : { purchaseId: bill.id, reference: payDialog.mode }),
      file: payProof,
    });
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Purchase Dues"
        description="Black seed and dust bills still to be paid. A payment not tied to a bill is set against that supplier's oldest bill first."
        icon={TrendingDown}
        actions={
          <div className="flex items-center gap-2">
            {/* For parties we both buy from and sell to: square the two off
                instead of paying cash and leaving the sale invoice open. */}
            <Button variant="outline" onClick={() => { setSetOffParty(undefined); setSetOffOpen(true); }}>
              <ArrowLeftRight className="h-4 w-4" /> Set off vs Sales
            </Button>
            <ExportButtons
            filename="Purchase_Dues"
            title="Purchase Dues (Aging)"
            subtitle={[
              PAY_FILTERS.find((f) => f.value === payFilter)?.label,
              // Spell out any narrowing on the sheet itself, so nobody reads a
              // filtered export as the full dues list.
              ...(fromDate || toDate ? [`Purchased ${fromDate || 'start'} to ${toDate || 'today'}`] : []),
              ...(query ? [`Search "${search.trim()}"`] : []),
              `${shownPurchases.length} bill(s)`,
            ].join(' · ')}
            columns={PURCHASE_DUES_COLUMNS}
            rows={shownPurchases}
            />
          </div>
        }
      />

      <div className="flex flex-wrap items-center gap-3">
        <Segmented
          options={PAY_FILTERS.map((f) => ({
            ...f,
            count: f.value === 'PAID' ? paidCount : f.value === 'UNPAID' ? unpaidCount : undefined,
          }))}
          value={payFilter}
          onValueChange={setPayFilter}
          size="sm"
        />
        {/* Find one bill: by supplier or invoice number, and/or within a date window. */}
        <SearchInput
          value={search}
          onValueChange={setSearch}
          placeholder="Search supplier or invoice no…"
          containerClassName="w-full sm:w-80"
          className="h-9"
        />
        <div className="flex flex-wrap items-center gap-2">
          <Label htmlFor="purchase-from" className="text-xs font-semibold uppercase tracking-wider text-muted-foreground whitespace-nowrap">
            Purchase Date
          </Label>
          <Input
            id="purchase-from"
            type="date"
            value={fromDate}
            max={toDate || undefined}
            onChange={(e) => setFromDate(e.target.value)}
            className="h-9 w-[150px]"
          />
          <span className="text-xs text-muted-foreground">to</span>
          <Input
            id="purchase-to"
            type="date"
            value={toDate}
            min={fromDate || undefined}
            onChange={(e) => setToDate(e.target.value)}
            className="h-9 w-[150px]"
          />
        </div>
        {filtersActive && (
          <Button
            variant="ghost"
            size="sm"
            className="h-9 px-2 text-xs"
            onClick={() => { setSearch(''); setFromDate(''); setToDate(''); }}
          >
            Clear
          </Button>
        )}
        <span className="ml-auto text-xs text-muted-foreground">
          Showing {shownPurchases.length} of {outstandingPurchases.length} bills
        </span>
      </div>

      {isLoading ? (
        <div className="flex items-center justify-center h-48">
          <Loader2 className="h-8 w-8 animate-spin text-primary" />
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <Card className="bg-card/50 border shadow-sm">
              <CardHeader className="pb-2">
                <CardTitle className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Total Verified Purchases</CardTitle>
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-bold">{rupees(totalBillingAll)}</div>
                <div className="mt-1 text-xs text-muted-foreground">Across {shownPurchases.length} bills</div>
              </CardContent>
            </Card>
            <Card className="bg-card/50 border shadow-sm">
              <CardHeader className="pb-2">
                <CardTitle className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Total Payments Made</CardTitle>
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-bold text-emerald-600 dark:text-emerald-400">{rupees(totalPaymentsAll)}</div>
                <div className="mt-1 text-xs text-muted-foreground">Paid against bills, oldest first</div>
              </CardContent>
            </Card>
            <Card className="bg-card/50 border shadow-sm">
              <CardHeader className="pb-2 flex flex-row items-center justify-between">
                <CardTitle className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Bills Outstanding</CardTitle>
                <TrendingDown className="h-4 w-4 text-rose-500" />
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-bold text-rose-600 dark:text-rose-400">{rupees(totalOutstandingBills)}</div>
                <div className="mt-1 text-xs text-muted-foreground">Unpaid bill balances</div>
              </CardContent>
            </Card>
            <Card className="bg-card/50 border shadow-sm">
              <CardHeader className="pb-2 flex flex-row items-center justify-between">
                <CardTitle className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Reconciled Ledger Balance</CardTitle>
                <IndianRupee className="h-4 w-4 text-indigo-500" />
              </CardHeader>
              <CardContent>
                <div className={cn('text-2xl font-bold', reconciledLedgerPayable >= 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400')}>
                  {rupees(Math.abs(reconciledLedgerPayable))} {reconciledLedgerPayable >= 0 ? 'CR' : 'DR'}
                </div>
                <div className="mt-1 text-xs text-muted-foreground truncate" title={`Matches Party Ledger: Bills (${rupees(totalOutstandingBills)}) ${visibleUnallocatedAdvances > 0 ? `- Advances (${rupees(visibleUnallocatedAdvances)})` : ''} ${visibleOpeningTotal !== 0 ? `± Opening (${rupees(Math.abs(visibleOpeningTotal))} ${visibleOpeningTotal >= 0 ? 'CR' : 'DR'})` : ''}`}>
                  Matches Party Ledger {visibleUnallocatedAdvances > 0 ? `· Less ${rupees(visibleUnallocatedAdvances)} advance` : ''}
                </div>
              </CardContent>
            </Card>
          </div>

          {unallocatedSupplierList.length > 0 && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 px-5 py-4 dark:border-amber-900 dark:bg-amber-950/30">
              <div className="flex items-start gap-3">
                <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" />
                <div className="space-y-1">
                  <p className="text-sm font-semibold text-amber-800 dark:text-amber-300">
                    {rupees(visibleUnallocatedAdvances)} paid in advance or unallocated to purchase bills
                  </p>
                  <p className="text-xs text-amber-700 dark:text-amber-400">
                    These supplier payments reduced the ledger balance without being absorbed by past verified bills.
                    They stand as advance credit against future arrivals or pending weight verifications.
                  </p>
                  <ul className="pt-1 text-xs text-amber-800 dark:text-amber-300">
                    {unallocatedSupplierList.map((p) => (
                      <li key={p.partyId}>
                        <span className="font-medium">{p.partyName}</span> · {rupees(p.amount)}
                        {p.count > 1 ? ` (${p.count} payments)` : ''}
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            </div>
          )}

          <div className="rounded-lg border bg-card overflow-auto max-h-[70vh]">
            <div className="px-5 py-4 border-b font-semibold text-sm">Purchase Aging List</div>
            <Table>
              <TableHeader className="[&_th]:sticky [&_th]:top-0 [&_th]:z-10 [&_th]:bg-muted [&_th]:shadow-[0_1px_0_0] [&_th]:shadow-border">
                <TableRow>
                  <TableHead>Date (Purchased)</TableHead>
                  <TableHead>Party (Supplier)</TableHead>
                  <TableHead>Invoice No</TableHead>
                  <TableHead className="text-right">Price</TableHead>
                  <TableHead className="text-right">Tonnage</TableHead>
                  <TableHead>Vehicle No</TableHead>
                  <TableHead className="text-right">Outstanding Amount</TableHead>
                  <TableHead className="text-center">Status</TableHead>
                  <TableHead className="text-center">Due Age (days)</TableHead>
                  <TableHead className="text-center">Action</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {shownPurchases.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={10} className="text-center text-muted-foreground py-8">
                      {filtersActive ? 'No bills match this search or date range.' : 'No purchase dues found.'}
                    </TableCell>
                  </TableRow>
                ) : (
                  (pageRows ?? []).map((bill) => (
                    <Fragment key={bill.id}>
                      <TableRow
                        className={cn('cursor-pointer transition-colors', expandedId === bill.id ? 'bg-accent/40' : 'hover:bg-accent/30')}
                        onClick={() => setExpandedId(expandedId === bill.id ? null : bill.id)}
                      >
                        <TableCell className="font-medium">
                          <div className="flex items-center gap-2">
                            <ChevronRight className={cn('h-4 w-4 text-muted-foreground transition-transform duration-200', expandedId === bill.id && 'rotate-90 text-primary')} />
                            {shortDate(bill.purchaseDate.toISOString())}
                          </div>
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-col">
                            <div className="flex items-center gap-2">
                              {bill.partyName}
                              {bill.kind === 'DUST' && (
                                <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold uppercase tracking-wide text-amber-700 dark:bg-amber-950 dark:text-amber-300">
                                  Dust / Byproduct
                                </span>
                              )}
                              {bill.kind === 'UNFIXED' && (
                                <span className="rounded-full bg-rose-100 px-2 py-0.5 text-xs font-semibold uppercase tracking-wide text-rose-700 dark:bg-rose-950 dark:text-rose-300">
                                  Price fixed
                                </span>
                              )}
                              {bill.unfixed && bill.status !== 'Paid' && (
                                <span
                                  className="rounded-full bg-sky-100 px-2 py-0.5 text-xs font-semibold uppercase tracking-wide text-sky-700 dark:bg-sky-950 dark:text-sky-300"
                                  title={`Unfixed contract ${bill.unfixed.contractNo}: the balance is held until the party fixes (deadline ${shortDate(bill.unfixed.fixDeadline)})`}
                                >
                                  Unfixed · held
                                </span>
                              )}
                            </div>
                            {unallocatedAdvancesBySupplier.has(bill.partyId) && (
                              <div className="text-xs text-amber-600 dark:text-amber-400 font-medium">
                                Advance: {rupees(unallocatedAdvancesBySupplier.get(bill.partyId)!.amount)}
                              </div>
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="font-sans text-xs font-medium text-foreground/80">{bill.invoiceNumber ?? '-'}</TableCell>
                        <TableCell className="text-right">{rupees(bill.pricePerKg)}/kg</TableCell>
                        <TableCell className="text-right font-semibold">{toTonnes(bill.tonnageKg).toFixed(2)} t</TableCell>
                        <TableCell className="font-sans text-xs font-medium text-foreground/80">{bill.lorryNumber ?? '-'}</TableCell>
                        <TableCell className="text-right font-bold text-rose-600 dark:text-rose-400">
                          {rupees(bill.amount)}
                        </TableCell>
                        <TableCell className="text-center">
                          <span className={`font-semibold ${bill.status === 'Paid' ? 'text-emerald-600 dark:text-emerald-400' : bill.status === 'Unpaid' ? 'text-rose-600 dark:text-rose-400' : 'text-amber-600 dark:text-amber-400'}`}>
                            {bill.status}
                          </span>
                        </TableCell>
                        <TableCell className="text-center">
                          {bill.status !== 'Paid' ? (
                            <span className="text-rose-600 dark:text-rose-400 font-bold">{bill.dueAge} days</span>
                          ) : (
                            <span className="text-muted-foreground">-</span>
                          )}
                        </TableCell>
                        <TableCell className="text-center">
                          <div className="flex items-center justify-center gap-2">
                            {bill.status !== 'Paid' && (
                              <>
                                <Button size="sm" variant="outline" onClick={(e) => { e.stopPropagation(); openPayDialog(bill); }}>
                                  Paid
                                </Button>
                                {/* Settle it against this party's own open sale
                                    invoices instead of paying cash. */}
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  className="text-sky-600 hover:text-sky-700 dark:text-sky-400"
                                  title="Set off against this party's sale invoices"
                                  onClick={(e) => { e.stopPropagation(); setSetOffParty(bill.partyId); setSetOffOpen(true); }}
                                >
                                  <ArrowLeftRight className="h-3.5 w-3.5 mr-1" /> Set off
                                </Button>
                              </>
                            )}
                            {bill.deletablePaymentIds.length > 0 && (
                              <Button
                                size="sm"
                                variant="ghost"
                                className="text-rose-600 hover:text-rose-700 dark:text-rose-400"
                                disabled={undoMutation.isPending}
                                onClick={async (e) => {
                                  e.stopPropagation();
                                  if (await confirmDialog(`Undo payment for ${bill.partyName}${bill.invoiceNumber ? ` (${bill.invoiceNumber})` : ''}? This deletes the payment and its ledger entry.`)) {
                                    undoMutation.mutate(bill.deletablePaymentIds);
                                  }
                                }}
                              >
                                <Undo2 className="h-3.5 w-3.5 mr-1" /> Undo
                              </Button>
                            )}
                          </div>
                        </TableCell>
                      </TableRow>
                      {expandedId === bill.id && (
                        <ExpandPanel colSpan={10}>
                          <PanelLabel>Allocated Payments · {bill.appliedPayments.length}</PanelLabel>
                          {bill.appliedPayments.length > 0 ? (
                            <PanelStack>
                              {bill.appliedPayments.map((ap, idx) => (
                                <PanelCard
                                  key={`${ap.date}-${ap.amount}-${idx}`}
                                  icon={IndianRupee}
                                  identity={
                                    <>
                                      <PanelTitle>
                                        <span className="font-mono text-sm font-semibold">{ap.mode}</span>
                                      </PanelTitle>
                                      <PanelMeta>
                                        <span>{shortDate(new Date(ap.date).toISOString())}</span>
                                      </PanelMeta>
                                    </>
                                  }
                                  figures={<Figure label="Amount paid" value={rupees(ap.amount)} valueClass="text-emerald-600 dark:text-emerald-400" />}
                                />
                              ))}
                            </PanelStack>
                          ) : (
                            <PanelEmpty>No payments have been allocated to this purchase yet.</PanelEmpty>
                          )}
                        </ExpandPanel>
                      )}
                    </Fragment>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
          <PaginationBar page={page} setPage={setPage} pageSize={pageSize} setPageSize={setPageSize} totalPages={totalPages} total={total} />
        </>
      )}

      <SetOffDialog
        open={setOffOpen}
        onOpenChange={setSetOffOpen}
        parties={parties}
        initialPartyId={setOffParty}
      />

      {/* Pay dialog */}
      <Dialog open={!!payDialog} onOpenChange={(open) => { if (!open) { setPayProof(null); setPayDialog(null); } }}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Record Payment</DialogTitle>
          </DialogHeader>
          {payDialog && (
            <div className="space-y-4 py-2">
              <p className="text-sm text-muted-foreground">
                {payDialog.bill.partyName} · {payDialog.bill.invoiceNumber ?? 'No invoice'}
              </p>
              <div className="space-y-1">
                <Label htmlFor="pay-date">Payment Date</Label>
                <Input
                  id="pay-date"
                  type="date"
                  value={payDialog.date}
                  onChange={(e) => setPayDialog((d) => d && ({ ...d, date: e.target.value }))}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="pay-amount">Amount Paid (₹)</Label>
                <Input
                  id="pay-amount"
                  type="number"
                  step="0.01"
                  value={payDialog.amount}
                  onChange={(e) => setPayDialog((d) => d && ({ ...d, amount: e.target.value }))}
                />
                <p className="text-xs text-muted-foreground">Outstanding: {rupees(payDialog.bill.amount)}</p>
              </div>
              <div className="space-y-1">
                <Label htmlFor="purchase-dues-mode-of-payment">Mode of Payment</Label>
                <Select value={payDialog.mode} onValueChange={(val) => setPayDialog((d) => d && ({ ...d, mode: val }))}>
                  <SelectTrigger id="purchase-dues-mode-of-payment">
                    <SelectValue placeholder="Select mode" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="RTGS">RTGS</SelectItem>
                    <SelectItem value="NEFT">NEFT</SelectItem>
                    <SelectItem value="IMPS">IMPS</SelectItem>
                    <SelectItem value="UPI">UPI</SelectItem>
                    <SelectItem value="Cheque">Cheque</SelectItem>
                    <SelectItem value="Cash">Cash</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <ScreenshotUpload
                label="Payment proof (optional)"
                hint="Drop the payment screenshot"
                filePrefix="payment-proof"
                onFile={setPayProof}
              />
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => { setPayProof(null); setPayDialog(null); }}>Cancel</Button>
            <Button onClick={submitPay} disabled={payMutation.isPending}>
              {payMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Confirm Payment'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

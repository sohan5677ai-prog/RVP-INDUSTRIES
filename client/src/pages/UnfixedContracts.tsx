import { showPdfPlaceholder } from '@/lib/pdfPlaceholder';
import { Fragment, lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  AlarmClock, BadgeCheck, ChevronRight, FileSignature, Link2, Loader2, Lock, Pencil, Plus, RotateCcw,
  FileText, Scale, Trash2, TrendingUp, Truck, Undo2, Wallet, X,
} from 'lucide-react';
import { api, apiBlob, getErrorMessage } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { rupees, shortDate } from '@/lib/format';
import { invalidatePayments } from '@/lib/invalidatePayments';
import { postPaymentWithAdvanceCheck } from '@/lib/unfixedPayment';
import type { Party } from '@/lib/types';
import { PageHeader } from '@/components/PageHeader';
import { StatCard } from '@/components/StatCard';
import { WhatsAppIcon } from '@/components/icons/WhatsAppIcon';
import { ExpandPanel, PanelCard, PanelLabel, PanelMeta, PanelStack, PanelTitle, PanelEmpty } from '@/components/ExpandPanel';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { FieldCaption, Label } from '@/components/ui/label';
import { Combobox } from '@/components/ui/combobox';
import { Segmented } from '@/components/ui/segmented';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ScheduleEditor, TermsEditor, type ContractClause, type ContractSchedule, type TermsTemplate } from '@/components/ContractTermsEditor';
import { cn } from '@/lib/utils';
import { confirmDialog } from '@/lib/confirm';

// Rate history chart, what-if table and year-end provision - own chunk (recharts).
const UnfixedInsights = lazy(() => import('./UnfixedInsights'));

// ── Types (mirror unfixedContract.controller.ts → summarize) ────────────────

type Status = 'OPEN' | 'DELIVERY_COMPLETE' | 'FIXED';
type PriceBasis = 'BASE' | 'DELIVERY';
const BASIS_LABEL: Record<PriceBasis, string> = { BASE: 'Base (at supplier)', DELIVERY: 'Delivery (at our location)' };
/** "Base rate" or "Delivery rate" - the contract's agreed rate, named after its basis. */
const rateLabel = (b: PriceBasis) => (b === 'BASE' ? 'Base rate' : 'Delivery rate');

interface ContractLorry {
  purchaseId: string;
  netKg: number;
  billedRatePerKg: number;
  billedAmount: number;
  hasGst: boolean;
  poNumber: string | null;
  lorryNumber: string;
  arrivalDate: string;
  invoiceNumber: string;
  rateMismatch: boolean;
}

interface FixHistoryRow {
  fixDate: string | null;
  quotedRate: number | null;
  finalRate: number | null;
  upliftAmount: number | null;
  upliftGst: number | null;
  suppInvoiceNo: string | null;
  fixedBy: string | null;
  cancelledAt: string;
  cancelledBy: string | null;
  reason: string;
}

interface Contract {
  id: string;
  contractNo: string;
  party: { id: string; name: string; phone: string | null };
  dealDate: string;
  agreedQtyKg: number;
  baseRate: number;
  priceType: PriceBasis;
  advancePct: number;
  /** Fixed rupee advance limit (replaces the %), or null. */
  advanceAmount: number | null;
  advanceLabel: string;
  fixDeadline: string;
  notes: string | null;
  status: Status;
  deliveryCompletedAt: string | null;
  deliveryCompletedBy: string | null;
  fixDate: string | null;
  quotedRate: number | null;
  finalRate: number | null;
  fixedAtDeadline: boolean;
  fixedNetKg: number | null;
  upliftAmount: number | null;
  upliftGst: number | null;
  suppInvoiceNo: string | null;
  suppInvoiceDate: string | null;
  fixedBy: string | null;
  fixedAt: string | null;
  fixHistory: FixHistoryRow[];
  createdBy: string | null;
  arrivedKg: number;
  lorryCount: number;
  billedValue: number;
  paid: number;
  advanceCap: number;
  overAdvance: boolean;
  heldAtBase: number;
  totalValue: number;
  balance: number;
  daysLeft: number;
  deadlinePassed: boolean;
  /** Deadline passed but the nightly auto-fix cannot book it - and why. */
  autoFixBlocker?: string | null;
  exposure: number;
  worstCaseRate: number | null;
  lorries: ContractLorry[];
  awaitingVerification: { poNumber: string | null; lorryNumber: string; arrivalDate: string }[];
  notArrived: { id: string; poNumber: string | null; tonnageKg: number }[];
  payments: { id: string; date: string; amount: number; reference: string | null; purchaseId: string | null; description: string | null }[];
}

interface ListResponse {
  contracts: Contract[];
  market: { rate: number | null; at: string | null; source: 'ENTERED' | 'LATEST_PO' | 'NONE' };
  summary: {
    openCount: number;
    openArrivedKg: number;
    openBilledValue: number;
    totalExposure: number;
    deadlinePassedCount: number;
    dueSoonCount: number;
    fixedUpliftTotal: number;
  };
}

interface LinkablePo {
  id: string;
  poNumber: string | null;
  poDate: string;
  pricePerKg: number;
  tonnageKg: number;
  status: string;
  hasGst: boolean;
  stockIns: { rvpKataKg: number; lorryNumber: string }[];
}

interface FixPreview {
  finalRate: number;
  floorApplied: boolean;
  netKg: number;
  billedValue: number;
  upliftAmount: number;
  suggestedGst: number;
  paid: number;
  totalValue: number;
  balance: number;
}

type Filter = 'OPEN' | 'FIXED' | 'ALL';

const today = () => new Date().toISOString().slice(0, 10);
const ymd = (iso: string | null | undefined) => (iso ? new Date(iso).toISOString().slice(0, 10) : '');
const tonnes = (kg: number) => (kg / 1000).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 3 });
const rate4 = (n: number | null | undefined) =>
  n == null ? '-' : `₹${Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
const PAY_MODES = ['NEFT', 'RTGS', 'IMPS', 'UPI', 'CHEQUE', 'CASH'] as const;

const STATUS_BADGE: Record<Status, { label: string; variant: 'warning' | 'soft' | 'success' }> = {
  OPEN: { label: 'Lorries arriving', variant: 'warning' },
  DELIVERY_COMPLETE: { label: 'Awaiting fix', variant: 'soft' },
  FIXED: { label: 'Fixed', variant: 'success' },
};

/** A labelled figure. `strong` = the number the reader is looking for. */
function Figure({ label, value, strong }: { label: string; value: React.ReactNode; strong?: boolean }) {
  return (
    <div className="min-w-0">
      <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{label}</div>
      <div className={cn('mt-0.5 font-mono text-sm tabular-nums', strong ? 'font-bold text-foreground' : 'font-medium')}>{value}</div>
    </div>
  );
}

function DeadlineBadge({ c }: { c: Contract }) {
  if (c.status === 'FIXED') return <span className="text-xs text-muted-foreground">{shortDate(c.fixDeadline)}</span>;
  const tone =
    c.daysLeft < 0 ? 'bg-destructive/12 text-destructive' :
    c.daysLeft <= 7 ? 'bg-warning/15 text-warning' : 'bg-muted text-muted-foreground';
  const label = c.daysLeft < 0 ? 'Deadline passed' : c.daysLeft === 0 ? 'Today' : `${c.daysLeft}d left`;
  return (
    <div className="flex flex-col items-start gap-0.5">
      <span className="font-mono text-xs tabular-nums">{shortDate(c.fixDeadline)}</span>
      <span className={cn('rounded-full px-2 py-0.5 text-xs font-semibold', tone)}>{label}</span>
    </div>
  );
}

export default function UnfixedContractsPage() {
  const qc = useQueryClient();
  const { user } = useAuth();
  const isAdmin = user?.role === 'ADMIN' || user?.role === 'DEVELOPER';

  const { data, isLoading } = useQuery({
    queryKey: ['unfixed-contracts'],
    queryFn: () => api<ListResponse>('/unfixed-contracts'),
  });
  const { data: parties } = useQuery({
    queryKey: ['parties'],
    queryFn: () => api<Party[]>('/parties'),
  });
  const suppliers = useMemo(
    () => (parties ?? []).filter((p) => p.type !== 'BUYER' && p.type !== 'HAMALI_TEAM'),
    [parties]
  );

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['unfixed-contracts'] });
    void qc.invalidateQueries({ queryKey: ['unfixed-flags'] });
  };

  const [filter, setFilter] = useState<Filter>('OPEN');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });

  const contracts = data?.contracts ?? [];
  const shown = contracts.filter((c) =>
    filter === 'ALL' ? true : filter === 'FIXED' ? c.status === 'FIXED' : c.status !== 'FIXED'
  );
  const summary = data?.summary;
  const market = data?.market;

  // ── Market rate ──
  const [marketInput, setMarketInput] = useState('');
  useEffect(() => {
    if (market?.source === 'ENTERED' && market.rate != null) setMarketInput(String(market.rate));
  }, [market?.source, market?.rate]);
  const marketMutation = useMutation({
    mutationFn: (rate: number | null) => api('/unfixed-contracts/market-rate', { method: 'PUT', body: { rate } }),
    onSuccess: () => { toast.success('Market rate saved'); refresh(); },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  // ── Create / edit ──
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<Contract | null>(null);
  const emptyForm = { partyId: '', dealDate: today(), agreedTonnes: '', baseRate: '', priceType: 'DELIVERY' as PriceBasis, advancePct: '80', advanceMode: 'PCT' as 'PCT' | 'AMOUNT', advanceAmount: '', fixDeadline: '', notes: '' };
  const [form, setForm] = useState(emptyForm);
  // Contract wording (schedule lines + numbered clauses), edited in the dialog's tabs.
  const [formTab, setFormTab] = useState<'deal' | 'schedule' | 'terms'>('deal');
  const [termsDraft, setTermsDraft] = useState<ContractClause[]>([]);
  const [scheduleDraft, setScheduleDraft] = useState<ContractSchedule | null>(null);
  const [termsDirty, setTermsDirty] = useState(false);
  const [saveAsDefault, setSaveAsDefault] = useState(false);
  const [loadingTerms, setLoadingTerms] = useState(false);
  const { data: template } = useQuery({
    queryKey: ['unfixed-terms-template'],
    queryFn: () => api<TermsTemplate>('/unfixed-contracts/terms-template'),
    enabled: formOpen,
    staleTime: 60_000,
  });
  async function loadWording(contractId: string | null) {
    setLoadingTerms(true);
    setTermsDirty(false);
    setSaveAsDefault(false);
    try {
      const w = contractId
        ? await api<{ terms: ContractClause[]; schedule: ContractSchedule }>(`/unfixed-contracts/${contractId}/terms`)
        : await qc.fetchQuery({ queryKey: ['unfixed-terms-template'], queryFn: () => api<TermsTemplate>('/unfixed-contracts/terms-template') });
      setTermsDraft(w.terms);
      setScheduleDraft(w.schedule);
    } catch (e) {
      toast.error(getErrorMessage(e));
    } finally {
      setLoadingTerms(false);
    }
  }
  const editTerms = (t: ContractClause[]) => { setTermsDraft(t); setTermsDirty(true); };
  const editSchedule = (s: ContractSchedule) => { setScheduleDraft(s); setTermsDirty(true); };

  function openCreate() {
    setEditing(null);
    setForm(emptyForm);
    setFormTab('deal');
    void loadWording(null);
    setFormOpen(true);
  }
  function openEdit(c: Contract, tab: 'deal' | 'schedule' | 'terms' = 'deal') {
    setEditing(c);
    setFormTab(c.status === 'FIXED' ? 'terms' : tab);
    void loadWording(c.id);
    setForm({
      partyId: c.party.id,
      dealDate: ymd(c.dealDate),
      agreedTonnes: String(c.agreedQtyKg / 1000),
      baseRate: String(c.baseRate),
      priceType: c.priceType,
      advancePct: String(c.advancePct),
      advanceMode: c.advanceAmount != null ? 'AMOUNT' : 'PCT',
      advanceAmount: c.advanceAmount != null ? String(c.advanceAmount) : '',
      fixDeadline: ymd(c.fixDeadline),
      notes: c.notes ?? '',
    });
    setFormOpen(true);
  }
  const saveMutation = useMutation({
    mutationFn: async () => {
      const wording = termsDirty ? { terms: termsDraft, schedule: scheduleDraft, saveAsDefault } : {};
      // A fixed contract's money terms are locked; only its wording can change.
      if (editing?.status === 'FIXED') {
        if (termsDirty) await api(`/unfixed-contracts/${editing.id}/terms`, { method: 'PUT', body: wording });
        return;
      }
      const body = {
        partyId: form.partyId,
        dealDate: form.dealDate,
        agreedQtyKg: Math.round(Number(form.agreedTonnes) * 1000),
        baseRate: Number(form.baseRate),
        priceType: form.priceType,
        advancePct: Number(form.advancePct),
        // A fixed amount replaces the % as the limit; switching back to % clears it.
        advanceAmount: form.advanceMode === 'AMOUNT' ? Number(form.advanceAmount) : null,
        fixDeadline: form.fixDeadline,
        notes: form.notes || null,
      };
      if (!editing) {
        await api('/unfixed-contracts', { method: 'POST', body: { ...body, ...wording } });
        return;
      }
      await api(`/unfixed-contracts/${editing.id}`, { method: 'PUT', body });
      if (termsDirty) await api(`/unfixed-contracts/${editing.id}/terms`, { method: 'PUT', body: wording });
    },
    onSuccess: () => {
      if (saveAsDefault && termsDirty) void qc.invalidateQueries({ queryKey: ['unfixed-terms-template'] });
      toast.success(editing ? 'Contract updated' : 'Contract created');
      setFormOpen(false);
      refresh();
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });
  const formValid =
    !!form.partyId && !!form.dealDate && Number(form.agreedTonnes) > 0 && Number(form.baseRate) > 0 &&
    !!form.fixDeadline &&
    (form.advanceMode === 'AMOUNT'
      ? Number(form.advanceAmount) > 0
      : Number(form.advancePct) >= 0 && Number(form.advancePct) <= 100);

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/unfixed-contracts/${id}`, { method: 'DELETE' }),
    onSuccess: () => { toast.success('Contract deleted'); refresh(); },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  // ── Link lorries ──
  const [linkFor, setLinkFor] = useState<Contract | null>(null);
  const [linkSel, setLinkSel] = useState<Set<string>>(new Set());
  const { data: linkable, isLoading: loadingLinkable } = useQuery({
    queryKey: ['unfixed-linkable', linkFor?.id],
    queryFn: () => api<LinkablePo[]>(`/unfixed-contracts/${linkFor!.id}/linkable-pos`),
    enabled: !!linkFor,
  });
  const linkMutation = useMutation({
    mutationFn: () => api(`/unfixed-contracts/${linkFor!.id}/link-pos`, { method: 'POST', body: { poIds: [...linkSel] } }),
    onSuccess: () => {
      toast.success(`${linkSel.size} PO${linkSel.size === 1 ? '' : 's'} linked`);
      setLinkFor(null);
      setLinkSel(new Set());
      refresh();
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });
  const unlinkMutation = useMutation({
    mutationFn: ({ id, poId }: { id: string; poId: string }) => api(`/unfixed-contracts/${id}/pos/${poId}`, { method: 'DELETE' }),
    onSuccess: () => { toast.success('PO removed from the contract'); refresh(); },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  // ── Delivery ──
  const deliveryMutation = useMutation({
    mutationFn: ({ id, reopen }: { id: string; reopen: boolean }) =>
      api(`/unfixed-contracts/${id}/${reopen ? 'reopen-delivery' : 'delivery-complete'}`, { method: 'POST' }),
    onSuccess: (_d, v) => { toast.success(v.reopen ? 'Delivery re-opened' : 'Delivery marked complete'); refresh(); },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  // ── Payment ──
  const [payFor, setPayFor] = useState<Contract | null>(null);
  const [pay, setPay] = useState({ date: today(), amount: '', mode: 'NEFT', note: '' });
  function openPay(c: Contract) {
    setPayFor(c);
    const suggested = c.status === 'FIXED' ? c.balance : Math.max(0, c.advanceCap - c.paid);
    setPay({ date: today(), amount: suggested > 0 ? String(Math.round(suggested)) : '', mode: 'NEFT', note: '' });
  }
  const payMutation = useMutation({
    mutationFn: () =>
      postPaymentWithAdvanceCheck({
        date: pay.date,
        amount: Number(pay.amount),
        type: 'SUPPLIER',
        partyId: payFor!.party.id,
        unfixedContractId: payFor!.id,
        reference: pay.mode,
        description: pay.note || `Unfixed contract ${payFor!.contractNo}`,
      }),
    onSuccess: (res) => {
      if (res === null) return; // user declined the over-advance warning
      toast.success('Payment recorded');
      setPayFor(null);
      void invalidatePayments(qc);
      refresh();
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  // ── Fixing ──
  const [fixFor, setFixFor] = useState<Contract | null>(null);
  const [fix, setFix] = useState({ rate: '', date: today(), atDeadline: false, gst: '', gstTouched: false, suppNo: '', suppDate: '', skipWhatsapp: false });
  function openFix(c: Contract) {
    setFixFor(c);
    setFix({
      rate: market?.rate != null ? String(market.rate) : '',
      date: c.deadlinePassed ? ymd(c.fixDeadline) : today(),
      atDeadline: c.deadlinePassed,
      gst: '', gstTouched: false, suppNo: '', suppDate: '', skipWhatsapp: false,
    });
  }
  const fixRate = Number(fix.rate);
  const { data: preview, isFetching: previewLoading } = useQuery({
    queryKey: ['unfixed-fix-preview', fixFor?.id, fixRate],
    queryFn: () => api<FixPreview>(`/unfixed-contracts/${fixFor!.id}/fix-preview?rate=${fixRate}`),
    enabled: !!fixFor && fixRate > 0,
  });
  useEffect(() => {
    if (preview && !fix.gstTouched) setFix((f) => ({ ...f, gst: String(preview.suggestedGst) }));
  }, [preview, fix.gstTouched]);
  const gstValue = fix.gst === '' ? preview?.suggestedGst ?? 0 : Number(fix.gst) || 0;
  const fixTotal = preview ? preview.billedValue + preview.upliftAmount + gstValue : 0;
  const fixBalance = preview ? fixTotal - preview.paid : 0;
  const fixMutation = useMutation({
    mutationFn: () =>
      api(`/unfixed-contracts/${fixFor!.id}/fix`, {
        method: 'POST',
        body: {
          rate: fixRate,
          fixDate: fix.atDeadline ? undefined : fix.date,
          atDeadline: fix.atDeadline,
          gstAmount: gstValue,
          suppInvoiceNo: fix.suppNo || null,
          suppInvoiceDate: fix.suppDate || null,
          skipWhatsapp: fix.skipWhatsapp,
        },
      }),
    onSuccess: () => {
      toast.success('Price fixed - the difference is booked to the party');
      setFixFor(null);
      void invalidatePayments(qc);
      refresh();
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const [cancelFor, setCancelFor] = useState<Contract | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const cancelMutation = useMutation({
    mutationFn: () => api(`/unfixed-contracts/${cancelFor!.id}/cancel-fix`, { method: 'POST', body: { reason: cancelReason } }),
    onSuccess: () => {
      toast.success('Fixing cancelled - a reversing entry was posted');
      setCancelFor(null);
      setCancelReason('');
      void invalidatePayments(qc);
      refresh();
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const statementMutation = useMutation({
    mutationFn: (id: string) => api<{ ok: boolean; skipped?: boolean; error?: string }>(`/unfixed-contracts/${id}/send-statement`, { method: 'POST' }),
    onSuccess: (r) => (r.ok ? toast.success('Statement sent on WhatsApp') : toast.info(r.error ?? 'WhatsApp send skipped')),
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const confirmationMutation = useMutation({
    mutationFn: (id: string) => api<{ ok: boolean; skipped?: boolean; error?: string }>(`/unfixed-contracts/${id}/send-confirmation`, { method: 'POST' }),
    onSuccess: (r) => (r.ok ? toast.success('Contract confirmation sent on WhatsApp') : toast.info(r.error ?? 'WhatsApp send skipped')),
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const counts = {
    OPEN: contracts.filter((c) => c.status !== 'FIXED').length,
    FIXED: contracts.filter((c) => c.status === 'FIXED').length,
    ALL: contracts.length,
  };

  const COLS = 10;

  return (
    <div className="space-y-8">
      <PageHeader
        title="Unfixed Contracts"
        description="Black-seed deals bought at a base rate whose final price the party fixes later. The whole arrived quantity is re-priced at the fixed rate, never below base."
        icon={FileSignature}
        actions={<Button onClick={openCreate}><Plus className="h-4 w-4" /> New contract</Button>}
      />

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4 stagger">
        <StatCard label="Open contracts" value={summary?.openCount ?? 0} icon={FileSignature} tone="amber"
          hint={summary ? `${tonnes(summary.openArrivedKg)} t arrived` : undefined} />
        <StatCard label="Billed at base (open)" value={rupees(summary?.openBilledValue ?? 0)} icon={Scale} tone="taupe" />
        <StatCard label="If fixed today" value={rupees(summary?.totalExposure ?? 0)} icon={TrendingUp} tone="rose"
          hint={market?.rate != null ? `at ${rate4(market.rate)}/kg` : 'enter today’s market rate'} />
        <StatCard label="Deadlines" value={`${summary?.deadlinePassedCount ?? 0} passed`} icon={AlarmClock} tone="gold"
          hint={`${summary?.dueSoonCount ?? 0} due within 7 days`} />
      </div>

      {/* Market rate */}
      <div className="glass flex flex-wrap items-end gap-4 rounded-2xl p-4">
        <div className="space-y-1.5">
          <Label htmlFor="ufx-market">Today’s black-seed market rate (₹/kg)</Label>
          <div className="flex items-center gap-2">
            <Input id="ufx-market" type="number" step="0.0001" min="0" className="w-40 font-mono"
              placeholder={market?.source === 'LATEST_PO' && market.rate != null ? String(market.rate) : '0.0000'}
              value={marketInput} onChange={(e) => setMarketInput(e.target.value)} />
            <Button variant="outline" disabled={!(Number(marketInput) > 0) || marketMutation.isPending}
              onClick={() => marketMutation.mutate(Number(marketInput))}>Save</Button>
            {market?.source === 'ENTERED' && (
              <Button variant="ghost" size="sm" onClick={() => { setMarketInput(''); marketMutation.mutate(null); }}>
                <X className="h-3.5 w-3.5" /> Clear
              </Button>
            )}
          </div>
        </div>
        <p className="max-w-xl pb-1 text-xs text-muted-foreground">
          {market?.source === 'ENTERED' && market.at
            ? `Entered ${shortDate(market.at)}. `
            : market?.source === 'LATEST_PO'
              ? 'Not entered - using the latest PO price for now. '
              : ''}
          Drives “if fixed today” here, on the Order Planner and in the fix dialog. Each day's rate is kept in the history below.
        </p>
      </div>

      <Suspense fallback={<div className="glass flex h-24 items-center justify-center rounded-2xl"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>}>
        <UnfixedInsights contracts={contracts} marketRate={market?.rate ?? null} isAdmin={isAdmin} onChanged={refresh} />
      </Suspense>

      <div className="glass overflow-hidden rounded-2xl">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/60 px-4 py-3">
          <h2 className="text-sm font-semibold">Contracts</h2>
          <Segmented<Filter>
            size="sm"
            value={filter}
            onValueChange={setFilter}
            options={[
              { label: 'Open', value: 'OPEN', count: counts.OPEN },
              { label: 'Fixed', value: 'FIXED', count: counts.FIXED },
              { label: 'All', value: 'ALL', count: counts.ALL },
            ]}
          />
        </div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-8" />
              <TableHead>Contract</TableHead>
              <TableHead>Party</TableHead>
              <TableHead className="text-right">Rate</TableHead>
              <TableHead className="text-right">Agreed / Arrived (t)</TableHead>
              <TableHead className="text-right">Billed</TableHead>
              <TableHead className="text-right">Paid</TableHead>
              <TableHead className="text-right">Balance</TableHead>
              <TableHead>Deadline</TableHead>
              <TableHead>Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading && (
              <TableRow><TableCell colSpan={COLS} className="py-10 text-center text-muted-foreground">
                <Loader2 className="mr-2 inline h-4 w-4 animate-spin" /> Loading…
              </TableCell></TableRow>
            )}
            {!isLoading && shown.length === 0 && (
              <TableRow><TableCell colSpan={COLS} className="py-10 text-center text-muted-foreground">
                {contracts.length === 0 ? 'No unfixed contracts yet. Create one with “New contract”.' : 'Nothing in this view.'}
              </TableCell></TableRow>
            )}
            {shown.map((c) => {
              const open = expanded.has(c.id);
              const badge = STATUS_BADGE[c.status];
              return (
                <Fragment key={c.id}>
                  <TableRow className="cursor-pointer" onClick={() => toggle(c.id)}>
                    <TableCell>
                      <ChevronRight className={cn('h-4 w-4 text-muted-foreground transition-transform', open && 'rotate-90')} />
                    </TableCell>
                    <TableCell>
                      <div className="font-medium">{c.contractNo}</div>
                      <div className="text-xs text-muted-foreground">{shortDate(c.dealDate)}</div>
                    </TableCell>
                    <TableCell className="font-medium">{c.party.name}</TableCell>
                    <TableCell className="text-right font-mono tabular-nums">
                      {rate4(c.baseRate)}
                      <div className="text-xs font-sans text-muted-foreground">{c.priceType === 'BASE' ? 'Base' : 'Delivery'}</div>
                      {c.status === 'FIXED' && (
                        <div className="text-xs text-forest">→ {rate4(c.finalRate)}</div>
                      )}
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums">
                      {tonnes(c.agreedQtyKg)} / {tonnes(c.arrivedKg)}
                      <div className="text-xs text-muted-foreground">{c.lorryCount} lorr{c.lorryCount === 1 ? 'y' : 'ies'}</div>
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums">{rupees(c.status === 'FIXED' ? c.totalValue : c.billedValue)}</TableCell>
                    <TableCell className="text-right font-mono tabular-nums">
                      {rupees(c.paid)}
                      {c.overAdvance && <div className="text-xs font-semibold text-warning">over {c.advanceAmount != null ? 'advance limit' : `${c.advancePct}%`}</div>}
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums">
                      {c.status === 'FIXED' ? (
                        <span className={c.balance > 0.5 ? 'font-semibold text-foreground' : 'text-forest'}>{c.balance > 0.5 ? rupees(c.balance) : 'Settled'}</span>
                      ) : (
                        <span className="text-muted-foreground" title="Still owed at base - not due until the price is fixed">
                          {rupees(c.heldAtBase)} <span className="text-xs">held</span>
                        </span>
                      )}
                      {c.status !== 'FIXED' && c.exposure > 0 && (
                        <div className="text-xs text-rose-700 dark:text-rose-400">+{rupees(c.exposure)} if fixed today</div>
                      )}
                    </TableCell>
                    <TableCell><DeadlineBadge c={c} /></TableCell>
                    <TableCell>
                      <Badge variant={c.deadlinePassed ? 'destructive' : badge.variant} title={c.deadlinePassed ? c.autoFixBlocker ?? undefined : undefined}>
                        {c.deadlinePassed ? 'Enter deadline rate' : badge.label}
                      </Badge>
                    </TableCell>
                  </TableRow>

                  {open && (
                    <ExpandPanel colSpan={COLS}>
                      <ContractDetail
                        c={c}
                        isAdmin={isAdmin}
                        onEdit={() => openEdit(c)}
                        onDelete={async () => { if (await confirmDialog(`Delete ${c.contractNo}? The lorries stay; they are simply un-linked.`)) deleteMutation.mutate(c.id); }}
                        onLink={() => { setLinkFor(c); setLinkSel(new Set()); }}
                        onUnlink={async (poId, poNumber) => { if (await confirmDialog(`Remove ${poNumber ?? 'this PO'} from ${c.contractNo}?`)) unlinkMutation.mutate({ id: c.id, poId }); }}
                        onDelivery={async (reopen) => {
                          const msg = reopen
                            ? `Re-open delivery on ${c.contractNo}? Lorries can be added again, and fixing is blocked until it is marked complete.`
                            : `Mark delivery complete on ${c.contractNo}? ${tonnes(c.arrivedKg)} t across ${c.lorryCount} lorries will be re-priced when the party fixes.`;
                          if (await confirmDialog(msg)) deliveryMutation.mutate({ id: c.id, reopen });
                        }}
                        onPay={() => openPay(c)}
                        onFix={() => openFix(c)}
                        onCancelFix={() => { setCancelFor(c); setCancelReason(''); }}
                        onStatement={() => statementMutation.mutate(c.id)}
                        onConfirmation={() => confirmationMutation.mutate(c.id)}
                        busy={deliveryMutation.isPending || unlinkMutation.isPending || statementMutation.isPending || confirmationMutation.isPending}
                      />
                    </ExpandPanel>
                  )}
                </Fragment>
              );
            })}
          </TableBody>
        </Table>
      </div>

      {/* ── Create / edit ── */}
      <Dialog open={formOpen} onOpenChange={setFormOpen}>
        <DialogContent className="sm:max-w-3xl">
          <DialogHeader><DialogTitle>{editing ? `Edit ${editing.contractNo}` : 'New unfixed contract'}</DialogTitle></DialogHeader>
          <Tabs value={formTab} onValueChange={(v) => setFormTab(v as typeof formTab)}>
            <TabsList>
              <TabsTrigger value="deal">Deal</TabsTrigger>
              <TabsTrigger value="schedule">Schedule wording</TabsTrigger>
              <TabsTrigger value="terms">Terms &amp; conditions{termsDraft.length ? ` · ${termsDraft.length}` : ''}</TabsTrigger>
            </TabsList>
            <div className="mt-4 max-h-[62vh] overflow-y-auto pr-1">
          <TabsContent value="deal">
          {editing?.status === 'FIXED' && (
            <p className="mb-3 rounded-xl bg-muted/50 p-3 text-xs text-muted-foreground">
              The price is fixed, so the deal figures are locked. The schedule wording and the terms can still be edited.
            </p>
          )}
          <fieldset disabled={editing?.status === 'FIXED'} className="grid grid-cols-2 gap-4">
            <div className="col-span-2 space-y-1.5">
              <Label htmlFor="unfixed-contracts-party-supplier">Party (supplier)</Label>
              <Combobox id="unfixed-contracts-party-supplier"
                disabled={!!editing}
                options={suppliers.map((p) => ({ value: p.id, label: p.name }))}
                value={form.partyId}
                onChange={(v) => setForm((f) => ({ ...f, partyId: v }))}
                placeholder="Select supplier…"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ufx-deal">Deal date</Label>
              <Input id="ufx-deal" type="date" value={form.dealDate} onChange={(e) => setForm((f) => ({ ...f, dealDate: e.target.value }))} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ufx-deadline">Fix deadline</Label>
              <Input id="ufx-deadline" type="date" value={form.fixDeadline} onChange={(e) => setForm((f) => ({ ...f, fixDeadline: e.target.value }))} />
            </div>
            <div className="col-span-2 space-y-1.5">
              <Label htmlFor="unfixed-contracts-price-basis">Price basis</Label>
              <Select value={form.priceType} onValueChange={(v) => setForm((f) => ({ ...f, priceType: v as PriceBasis }))}>
                <SelectTrigger id="unfixed-contracts-price-basis"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="DELIVERY">{BASIS_LABEL.DELIVERY}</SelectItem>
                  <SelectItem value="BASE">{BASIS_LABEL.BASE}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ufx-qty">Agreed quantity (t)</Label>
              <Input id="ufx-qty" type="number" step="0.001" min="0" className="font-mono" value={form.agreedTonnes}
                onChange={(e) => setForm((f) => ({ ...f, agreedTonnes: e.target.value }))} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ufx-base">{rateLabel(form.priceType)} (₹/kg)</Label>
              <Input id="ufx-base" type="number" step="0.0001" min="0" className="font-mono" value={form.baseRate}
                onChange={(e) => setForm((f) => ({ ...f, baseRate: e.target.value }))} />
              <p className="text-xs text-muted-foreground">The floor - the fixed price never goes below this.</p>
            </div>
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="ufx-adv">Advance before fixing</Label>
                <Segmented<'PCT' | 'AMOUNT'>
                  size="sm"
                  value={form.advanceMode}
                  onValueChange={(v) => setForm((f) => ({ ...f, advanceMode: v }))}
                  options={[{ label: '%', value: 'PCT' }, { label: '₹ amount', value: 'AMOUNT' }]}
                />
              </div>
              {(() => {
                const dealValue = (Number(form.agreedTonnes) || 0) * 1000 * (Number(form.baseRate) || 0);
                if (form.advanceMode === 'AMOUNT') {
                  const amt = Number(form.advanceAmount) || 0;
                  return (
                    <>
                      <Input id="ufx-adv" type="number" step="1" min="0" className="font-mono" placeholder="e.g. 10000000"
                        value={form.advanceAmount} onChange={(e) => setForm((f) => ({ ...f, advanceAmount: e.target.value }))} />
                      <p className="text-xs text-muted-foreground">
                        {amt > 0 && dealValue > 0
                          ? <>{rupees(amt)} = {((amt / dealValue) * 100).toFixed(2)}% of the deal value; {rupees(Math.max(0, dealValue - amt))} held until fixing.{amt > dealValue ? ' (More than the whole deal value.)' : ''}</>
                          : 'A fixed rupee limit on what is paid before the price is fixed.'}
                      </p>
                    </>
                  );
                }
                const pct = Number(form.advancePct) || 0;
                return (
                  <>
                    <Input id="ufx-adv" type="number" step="0.01" min="0" max="100" className="font-mono" value={form.advancePct}
                      onChange={(e) => setForm((f) => ({ ...f, advancePct: e.target.value }))} />
                    {dealValue > 0 && (
                      <p className="text-xs text-muted-foreground">
                        = {rupees((dealValue * pct) / 100)}; {rupees((dealValue * (100 - pct)) / 100)} held until fixing.
                      </p>
                    )}
                  </>
                );
              })()}
            </div>
            <div className="space-y-1.5">
              <FieldCaption>Deal value (quantity × rate)</FieldCaption>
              <div className="flex h-9 items-center font-mono text-sm tabular-nums">
                {rupees((Number(form.agreedTonnes) || 0) * 1000 * (Number(form.baseRate) || 0))}
              </div>
              <p className="text-xs text-muted-foreground">Before fixing. The final value is the arrived quantity × the fixed rate.</p>
            </div>
            <div className="col-span-2 space-y-1.5">
              <Label htmlFor="ufx-notes">Notes</Label>
              <Input id="ufx-notes" value={form.notes} onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))} placeholder="Optional" />
            </div>
            <p className="col-span-2 text-xs text-muted-foreground">
              Raise the lorries as normal purchase orders at the base rate and pick this contract in the PO form, or link existing POs afterwards.
              No brokerage is charged on unfixed deals.
            </p>
          </fieldset>
          </TabsContent>
          <TabsContent value="schedule">
            {loadingTerms || !scheduleDraft
              ? <div className="py-8 text-center text-sm text-muted-foreground"><Loader2 className="mr-2 inline h-4 w-4 animate-spin" />Loading…</div>
              : <ScheduleEditor schedule={scheduleDraft} onChange={editSchedule} />}
          </TabsContent>
          <TabsContent value="terms">
            {loadingTerms
              ? <div className="py-8 text-center text-sm text-muted-foreground"><Loader2 className="mr-2 inline h-4 w-4 animate-spin" />Loading…</div>
              : (
                <TermsEditor
                  terms={termsDraft}
                  onChange={editTerms}
                  placeholders={template?.placeholders ?? []}
                  hasHouse={template?.isHouseTemplate}
                  onUseHouse={() => { if (template) { editTerms(template.terms); editSchedule(template.schedule); } }}
                  onResetStandard={async () => {
                    if (template && await confirmDialog('Replace these terms and the schedule wording with the standard ones?')) {
                      editTerms(template.standard.terms);
                      editSchedule(template.standard.schedule);
                    }
                  }}
                />
              )}
          </TabsContent>
            </div>
          </Tabs>
          {termsDirty && (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={saveAsDefault} onChange={(e) => setSaveAsDefault(e.target.checked)} />
              Also save this wording as my default for new contracts
            </label>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setFormOpen(false)}>Cancel</Button>
            <Button
              disabled={(editing?.status === 'FIXED' ? !termsDirty : !formValid) || termsDraft.length === 0 || saveMutation.isPending}
              onClick={() => saveMutation.mutate()}
            >
              {saveMutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />} {editing ? 'Save' : 'Create'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Link POs ── */}
      <Dialog open={!!linkFor} onOpenChange={(o) => !o && setLinkFor(null)}>
        <DialogContent className="max-w-2xl">
          <DialogHeader><DialogTitle>Link lorries to {linkFor?.contractNo}</DialogTitle></DialogHeader>
          <p className="text-sm text-muted-foreground">{linkFor?.party.name}’s purchase orders that are not on any unfixed contract.</p>
          <div className="max-h-[50vh] overflow-y-auto rounded-xl border border-border/60">
            {loadingLinkable && <div className="p-6 text-center text-sm text-muted-foreground"><Loader2 className="mr-2 inline h-4 w-4 animate-spin" />Loading…</div>}
            {!loadingLinkable && (linkable ?? []).length === 0 && <div className="p-6 text-center text-sm text-muted-foreground">No purchase orders to link.</div>}
            {(linkable ?? []).map((po) => {
              const net = po.stockIns.reduce((s, si) => s + si.rvpKataKg, 0);
              const checked = linkSel.has(po.id);
              const mismatch = linkFor && Math.abs(po.pricePerKg - linkFor.baseRate) >= 0.01;
              return (
                <label key={po.id} className="flex cursor-pointer items-center gap-3 border-b border-border/40 px-3 py-2 text-sm last:border-0 hover:bg-muted/40">
                  <input type="checkbox" checked={checked} onChange={() => setLinkSel((s) => {
                    const n = new Set(s); if (n.has(po.id)) n.delete(po.id); else n.add(po.id); return n;
                  })} />
                  <span className="w-36 font-medium">{po.poNumber ?? '-'}</span>
                  <span className="w-24 text-muted-foreground">{shortDate(po.poDate)}</span>
                  <span className={cn('w-24 text-right font-mono', mismatch && 'text-warning')}>{rate4(po.pricePerKg)}</span>
                  <span className="w-28 text-right font-mono">{net ? `${tonnes(net)} t in` : `${tonnes(po.tonnageKg)} t ord.`}</span>
                  <Badge variant="outline" className="ml-auto">{po.status}</Badge>
                </label>
              );
            })}
          </div>
          {linkFor && [...linkSel].some((id) => Math.abs((linkable ?? []).find((p) => p.id === id)!.pricePerKg - linkFor.baseRate) >= 0.01) && (
            <p className="text-xs text-warning">Some selected POs are priced differently from the base rate. The fixing still works - the difference is measured from what each lorry was actually billed at.</p>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setLinkFor(null)}>Cancel</Button>
            <Button disabled={linkSel.size === 0 || linkMutation.isPending} onClick={() => linkMutation.mutate()}>
              <Link2 className="h-4 w-4" /> Link {linkSel.size || ''}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Payment ── */}
      <Dialog open={!!payFor} onOpenChange={(o) => !o && setPayFor(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>Payment - {payFor?.contractNo}</DialogTitle></DialogHeader>
          {payFor && (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-3 rounded-xl bg-muted/40 p-3 text-sm">
                <Figure label="Paid so far" value={rupees(payFor.paid)} />
                {payFor.status === 'FIXED'
                  ? <Figure label="Balance" value={rupees(payFor.balance)} strong />
                  : <Figure label={payFor.advanceLabel} value={rupees(payFor.advanceCap)} />}
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="ufx-pay-date">Date</Label>
                  <Input id="ufx-pay-date" type="date" value={pay.date} onChange={(e) => setPay((p) => ({ ...p, date: e.target.value }))} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="ufx-pay-amt">Amount (₹)</Label>
                  <Input id="ufx-pay-amt" type="number" min="0" className="font-mono" value={pay.amount} onChange={(e) => setPay((p) => ({ ...p, amount: e.target.value }))} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="unfixed-contracts-mode">Mode</Label>
                  <Select value={pay.mode} onValueChange={(v) => setPay((p) => ({ ...p, mode: v }))}>
                    <SelectTrigger id="unfixed-contracts-mode"><SelectValue /></SelectTrigger>
                    <SelectContent>{PAY_MODES.map((m) => <SelectItem key={m} value={m}>{m}</SelectItem>)}</SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="ufx-pay-note">Note</Label>
                  <Input id="ufx-pay-note" value={pay.note} onChange={(e) => setPay((p) => ({ ...p, note: e.target.value }))} placeholder="Advance / UTR…" />
                </div>
              </div>
              <p className="text-xs text-muted-foreground">
                Lorry-by-lorry payments from Purchase Dues count towards this contract automatically.
              </p>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setPayFor(null)}>Cancel</Button>
            <Button disabled={!(Number(pay.amount) > 0) || !pay.date || payMutation.isPending} onClick={() => payMutation.mutate()}>
              {payMutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />} Record payment
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Fix price ── */}
      <Dialog open={!!fixFor} onOpenChange={(o) => !o && setFixFor(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader><DialogTitle>Fix price - {fixFor?.contractNo}</DialogTitle></DialogHeader>
          {fixFor && (
            <div className="space-y-4">
              {fixFor.deadlinePassed && (
                <div className="rounded-xl border border-destructive/30 bg-destructive/8 p-3 text-sm">
                  The deadline ({shortDate(fixFor.fixDeadline)}) has passed without the party fixing. Enter the <b>market rate on the deadline day</b>.
                  {fixFor.autoFixBlocker && (
                    <div className="mt-1 text-xs text-muted-foreground">Not auto-fixed: {fixFor.autoFixBlocker}</div>
                  )}
                </div>
              )}
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="ufx-fix-rate">{fix.atDeadline ? 'Deadline market rate (₹/kg)' : 'Agreed rate (₹/kg)'}</Label>
                  <Input id="ufx-fix-rate" type="number" step="0.0001" min="0" className="font-mono" autoFocus value={fix.rate}
                    onChange={(e) => setFix((f) => ({ ...f, rate: e.target.value }))} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="ufx-fix-date">Fix date</Label>
                  <Input id="ufx-fix-date" type="date" disabled={fix.atDeadline} value={fix.atDeadline ? ymd(fixFor.fixDeadline) : fix.date}
                    max={ymd(fixFor.fixDeadline)} onChange={(e) => setFix((f) => ({ ...f, date: e.target.value }))} />
                </div>
              </div>
              {!fixFor.deadlinePassed && (
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={fix.atDeadline} onChange={(e) => setFix((f) => ({ ...f, atDeadline: e.target.checked }))} />
                  The party did not choose - fix at the deadline market rate
                </label>
              )}

              <div className="rounded-xl bg-muted/40 p-3">
                {!preview || fixRate <= 0 ? (
                  <p className="text-sm text-muted-foreground">{previewLoading ? 'Calculating…' : 'Enter a rate to see the figures.'}</p>
                ) : (
                  <div className="grid grid-cols-2 gap-x-6 gap-y-2 text-sm">
                    <Figure label="Final rate" value={rate4(preview.finalRate)} strong />
                    <Figure label="Quantity (RVP net)" value={`${tonnes(preview.netKg)} t`} />
                    <Figure label="Billed so far at base" value={rupees(preview.billedValue)} />
                    <Figure label="Price difference" value={rupees(preview.upliftAmount)} strong />
                    <Figure label="Total contract value" value={rupees(fixTotal)} />
                    <Figure label="Paid so far" value={rupees(preview.paid)} />
                    <div className="col-span-2 border-t border-border/60 pt-2">
                      <Figure label={fixBalance >= 0 ? 'Balance to pay now' : 'Overpaid - party owes back'} value={rupees(Math.abs(fixBalance))} strong />
                    </div>
                    {preview.floorApplied && (
                      <p className="col-span-2 text-xs text-warning">
                        {rate4(fixRate)} is below the base rate - the floor applies and the contract settles at {rate4(fixFor.baseRate)}.
                      </p>
                    )}
                  </div>
                )}
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="ufx-fix-gst">GST (₹)</Label>
                  <Input id="ufx-fix-gst" type="number" min="0" className="font-mono" value={fix.gst}
                    onChange={(e) => setFix((f) => ({ ...f, gst: e.target.value, gstTouched: true }))} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="ufx-fix-supp">Supp. invoice no.</Label>
                  <Input id="ufx-fix-supp" value={fix.suppNo} onChange={(e) => setFix((f) => ({ ...f, suppNo: e.target.value }))} placeholder="Optional" />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="ufx-fix-suppdate">Invoice date</Label>
                  <Input id="ufx-fix-suppdate" type="date" value={fix.suppDate} onChange={(e) => setFix((f) => ({ ...f, suppDate: e.target.value }))} />
                </div>
              </div>
              <p className="text-xs text-muted-foreground">
                GST is suggested at 5% on the difference for the GST lorries only ({preview ? rupees(preview.suggestedGst) : '-'}). Change it to whatever the party’s supplementary invoice shows, or 0 if there is none.
              </p>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={fix.skipWhatsapp} onChange={(e) => setFix((f) => ({ ...f, skipWhatsapp: e.target.checked }))} />
                Don’t send the WhatsApp statement to the party
              </label>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setFixFor(null)}>Cancel</Button>
            <Button disabled={!preview || fixRate <= 0 || fixMutation.isPending}
              onClick={async () => {
                if (await confirmDialog(`Fix ${fixFor!.contractNo} at ${rate4(preview!.finalRate)}/kg? This books ${rupees(preview!.upliftAmount + gstValue)} to ${fixFor!.party.name}.`)) fixMutation.mutate();
              }}>
              {fixMutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />} <Lock className="h-4 w-4" /> Fix price
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Cancel fixing ── */}
      <Dialog open={!!cancelFor} onOpenChange={(o) => !o && setCancelFor(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>Cancel fixing - {cancelFor?.contractNo}</DialogTitle></DialogHeader>
          <p className="text-sm text-muted-foreground">
            A reversing journal entry is posted, the price difference leaves the party’s ledger, and the contract goes back to “Awaiting fix”. The cancelled fixing stays in the contract’s history.
          </p>
          <div className="space-y-1.5">
            <Label htmlFor="ufx-cancel">Reason</Label>
            <Input id="ufx-cancel" value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} placeholder="e.g. wrong rate entered" />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCancelFor(null)}>Keep it</Button>
            <Button variant="destructive" disabled={cancelReason.trim().length < 3 || cancelMutation.isPending} onClick={() => cancelMutation.mutate()}>
              {cancelMutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />} Cancel fixing
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Fetch the contract PDF with the auth header and open it in a new tab. */
async function openContractPdf(c: Contract) {
  // Open the tab synchronously so the browser treats it as user-initiated.
  const win = window.open('', '_blank');
  showPdfPlaceholder(win, c.contractNo);
  try {
    const blob = await apiBlob(`/unfixed-contracts/${c.id}/pdf`);
    const url = URL.createObjectURL(blob);
    if (win) win.location.href = url;
    else window.location.assign(url);
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } catch (e) {
    win?.close();
    toast.error(getErrorMessage(e));
  }
}

// ── Expanded row ─────────────────────────────────────────────────────────────

function ContractDetail({
  c, isAdmin, busy, onEdit, onDelete, onLink, onUnlink, onDelivery, onPay, onFix, onCancelFix, onStatement, onConfirmation,
}: {
  c: Contract;
  isAdmin: boolean;
  busy: boolean;
  onEdit: () => void;
  onDelete: () => void;
  onLink: () => void;
  onUnlink: (poId: string, poNumber: string | null) => void;
  onDelivery: (reopen: boolean) => void;
  onPay: () => void;
  onFix: () => void;
  onCancelFix: () => void;
  onStatement: () => void;
  onConfirmation: () => void;
}) {
  return (
    <div className="space-y-6">
      {c.deadlinePassed && c.autoFixBlocker && (
        <div className="rounded-xl border border-destructive/30 bg-destructive/8 p-3 text-sm">
          <b>Deadline passed - not auto-fixed.</b> {c.autoFixBlocker}
        </div>
      )}
      {c.status !== 'FIXED' && !c.deadlinePassed && (
        <p className="text-xs text-muted-foreground">
          If the party has not fixed by {shortDate(c.fixDeadline)}, the ERP fixes it that night at the deadline day's rate in the rate history.
        </p>
      )}
      {/* Actions */}
      <div className="flex flex-wrap gap-2">
        {c.status === 'OPEN' && (
          <>
            <Button size="sm" variant="outline" onClick={onLink}><Link2 className="h-4 w-4" /> Link lorries</Button>
            <Button size="sm" variant="forest" disabled={busy} onClick={() => onDelivery(false)}>
              <BadgeCheck className="h-4 w-4" /> Mark delivery complete
            </Button>
          </>
        )}
        {c.status === 'DELIVERY_COMPLETE' && (
          <>
            {isAdmin ? (
              <Button size="sm" onClick={onFix}><Lock className="h-4 w-4" /> {c.deadlinePassed ? 'Enter deadline market rate' : 'Fix price'}</Button>
            ) : (
              <span className="self-center text-xs text-muted-foreground">Only an admin can fix the price.</span>
            )}
            <Button size="sm" variant="outline" disabled={busy} onClick={() => onDelivery(true)}><RotateCcw className="h-4 w-4" /> Re-open delivery</Button>
          </>
        )}
        <Button size="sm" variant="outline" onClick={onPay}><Wallet className="h-4 w-4" /> Record payment</Button>
        <Button size="sm" variant="outline" onClick={() => void openContractPdf(c)}><FileText className="h-4 w-4" /> Contract PDF</Button>
        {c.status !== 'FIXED' && (
          <Button size="sm" variant="outline" disabled={busy} onClick={onConfirmation}><WhatsAppIcon className="h-4 w-4" /> Send confirmation</Button>
        )}
        {c.status === 'FIXED' && (
          <>
            <Button size="sm" variant="outline" disabled={busy} onClick={onStatement}><WhatsAppIcon className="h-4 w-4" /> Send statement</Button>
            {isAdmin && <Button size="sm" variant="outline" onClick={onCancelFix}><Undo2 className="h-4 w-4" /> Cancel fixing</Button>}
          </>
        )}
        <Button size="sm" variant="ghost" onClick={onEdit}>
          <Pencil className="h-4 w-4" /> {c.status === 'FIXED' ? 'Edit terms' : 'Edit contract & terms'}
        </Button>
        {c.status !== 'FIXED' && (
          <Button size="sm" variant="ghost" className="text-destructive" onClick={onDelete}><Trash2 className="h-4 w-4" /> Delete</Button>
        )}
      </div>

      {/* Fixing summary */}
      {c.status === 'FIXED' && (
        <div>
          <PanelLabel>Fixing</PanelLabel>
          <PanelCard
            icon={Lock}
            identity={
              <>
                <PanelTitle>Fixed at {rate4(c.finalRate)}/kg {c.fixedAtDeadline && <Badge variant="outline" className="ml-1">deadline rate</Badge>}</PanelTitle>
                <PanelMeta>
                  {c.fixDate ? shortDate(c.fixDate) : ''}{c.fixedBy ? ` · by ${c.fixedBy}` : ''}
                  {c.quotedRate != null && c.finalRate != null && c.quotedRate < c.finalRate ? ` · quoted ${rate4(c.quotedRate)}, floor applied` : ''}
                  {c.suppInvoiceNo ? ` · supp. inv ${c.suppInvoiceNo}` : ''}
                </PanelMeta>
              </>
            }
            figures={
              <>
                <Figure label="Qty" value={`${tonnes(c.fixedNetKg ?? c.arrivedKg)} t`} />
                <Figure label="Difference" value={rupees(c.upliftAmount)} />
                <Figure label="GST" value={rupees(c.upliftGst)} />
                <Figure label="Total value" value={rupees(c.totalValue)} strong />
                <Figure label="Balance" value={rupees(c.balance)} strong />
              </>
            }
          />
        </div>
      )}

      {c.status !== 'FIXED' && (
        <div className="grid max-w-2xl grid-cols-2 gap-3 rounded-xl bg-card/60 p-3 text-sm sm:grid-cols-4">
          <Figure label={c.advanceLabel} value={rupees(c.advanceCap)} />
          <Figure label="Paid" value={rupees(c.paid)} />
          <Figure label="Held (at base)" value={rupees(c.heldAtBase)} />
          <Figure label="If fixed today" value={c.worstCaseRate != null ? `${rupees(c.exposure)} @ ${rate4(c.worstCaseRate)}` : '-'} />
        </div>
      )}

      {(c.awaitingVerification.length > 0 || c.notArrived.length > 0) && (
        <div className="max-w-2xl rounded-xl border border-warning/30 bg-warning/8 p-3 text-sm">
          {c.awaitingVerification.length > 0 && (
            <div>Arrived, not yet verified: {c.awaitingVerification.map((l) => l.lorryNumber).join(', ')}</div>
          )}
          {c.notArrived.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              Not arrived: {c.notArrived.map((p) => (
                <span key={p.id} className="inline-flex items-center gap-1 rounded-md bg-card px-1.5 py-0.5">
                  {p.poNumber ?? '-'}
                  {c.status === 'OPEN' && (
                    <Button type="button" aria-label={`Remove ${p.poNumber ?? 'PO'}`} variant="ghost" size="icon-xs" className="text-muted-foreground hover:text-destructive" onClick={() => onUnlink(p.id, p.poNumber)}>
                      <X className="h-3 w-3" />
                    </Button>
                  )}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="grid gap-6 xl:grid-cols-2">
        <div>
          <PanelLabel>Lorries · {c.lorries.length}</PanelLabel>
          <PanelStack>
            {c.lorries.length === 0 && <PanelEmpty>No verified lorries yet. Link the contract’s POs, or pick this contract when raising a PO.</PanelEmpty>}
            {c.lorries.map((l) => (
              <PanelCard
                key={l.purchaseId}
                icon={Truck}
                identity={
                  <>
                    <PanelTitle>{l.lorryNumber} {l.hasGst && <Badge variant="outline" className="ml-1">GST</Badge>}</PanelTitle>
                    <PanelMeta>{l.poNumber ?? '-'} · {shortDate(l.arrivalDate)} · inv {l.invoiceNumber}</PanelMeta>
                  </>
                }
                figures={
                  <>
                    <Figure label="RVP net" value={`${tonnes(l.netKg)} t`} />
                    <Figure label="Billed @" value={<span className={l.rateMismatch ? 'text-warning' : undefined}>{rate4(l.billedRatePerKg)}</span>} />
                    <Figure label="Bill" value={rupees(l.billedAmount)} />
                  </>
                }
              />
            ))}
          </PanelStack>
        </div>
        <div>
          <PanelLabel>Payments · {c.payments.length}</PanelLabel>
          <PanelStack>
            {c.payments.length === 0 && <PanelEmpty>No payments against this contract yet.</PanelEmpty>}
            {c.payments.map((p) => (
              <PanelCard
                key={p.id}
                icon={Wallet}
                identity={
                  <>
                    <PanelTitle>{shortDate(p.date)}</PanelTitle>
                    <PanelMeta>{p.reference ?? 'Manual'}{p.purchaseId ? ' · against a lorry' : ''}{p.description ? ` · ${p.description}` : ''}</PanelMeta>
                  </>
                }
                figures={<Figure label="Amount" value={rupees(p.amount)} strong />}
              />
            ))}
          </PanelStack>
        </div>
      </div>

      {c.fixHistory.length > 0 && (
        <div>
          <PanelLabel>Cancelled fixings</PanelLabel>
          <PanelStack>
            {c.fixHistory.map((h, i) => (
              <PanelCard
                key={`${h.cancelledAt}-${i}`}
                icon={Undo2}
                className="opacity-75"
                identity={
                  <>
                    <PanelTitle>{rate4(h.finalRate)}/kg on {h.fixDate ? shortDate(h.fixDate) : '-'}</PanelTitle>
                    <PanelMeta>Cancelled {shortDate(h.cancelledAt)}{h.cancelledBy ? ` by ${h.cancelledBy}` : ''} · {h.reason}</PanelMeta>
                  </>
                }
                figures={<Figure label="Difference" value={rupees(h.upliftAmount)} />}
              />
            ))}
          </PanelStack>
        </div>
      )}

      <div className="text-xs text-muted-foreground">
        {c.createdBy ? `Created by ${c.createdBy}. ` : ''}
        {c.deliveryCompletedAt ? `Delivery marked complete ${shortDate(c.deliveryCompletedAt)}${c.deliveryCompletedBy ? ` by ${c.deliveryCompletedBy}` : ''}. ` : ''}
        {c.notes ? `Note: ${c.notes}` : ''}
      </div>
    </div>
  );
}

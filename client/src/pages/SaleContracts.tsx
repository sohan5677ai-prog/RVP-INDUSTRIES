import { showPdfPlaceholder } from '@/lib/pdfPlaceholder';
import { Fragment, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  CalendarRange, ChevronRight, FileSignature, FileText, Link2, Loader2, Lock, Pencil, Plus, RotateCcw,
  Scale, Target, Trash2, TrendingDown, Truck, X,
} from 'lucide-react';
import { api, apiBlob, getErrorMessage } from '@/lib/api';
import { rupees, shortDate } from '@/lib/format';
import type { Party } from '@/lib/types';
import { PageHeader } from '@/components/PageHeader';
import { StatCard } from '@/components/StatCard';
import { WhatsAppIcon } from '@/components/icons/WhatsAppIcon';
import { ExpandPanel, PanelCard, PanelEmpty, PanelLabel, PanelMeta, PanelStack, PanelTitle } from '@/components/ExpandPanel';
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
import { TermsEditor, type ContractClause } from '@/components/ContractTermsEditor';
import { cn } from '@/lib/utils';
import { confirmDialog } from '@/lib/confirm';
import { Textarea } from '@/components/ui/textarea';

// ── Types (mirror saleContract.controller.ts → summarize) ──────────────────

type Status = 'ACTIVE' | 'COMPLETED' | 'CANCELLED';
type PriceBasis = 'BASE' | 'DELIVERY';
type MonthState = 'DONE' | 'SHORT' | 'AHEAD' | 'CURRENT' | 'UPCOMING' | 'CARRY';

interface ScheduleRow {
  month: string;
  index: number;
  quotaKg: number;
  carriedInKg: number;
  targetKg: number;
  liftedKg: number;
  closingKg: number;
  state: MonthState;
}

interface ContractOrder {
  id: string;
  orderNumber: string | null;
  saleDate: string;
  contractMonth: string | null;
  tonnageKg: number;
  ratePerKg: number;
  dispatchedKg: number;
  status: string;
  closedAt: string | null;
  closeReason: string | null;
  lorries: { id: string; dispatchDate: string; weightKg: number; vehicleNumber: string | null; invoiceNumber: string | null; status: string }[];
}

interface Contract {
  id: string;
  contractNo: string;
  buyer: { id: string; name: string; phone: string | null };
  broker: { id: string; name: string } | null;
  product: string;
  productLabel: string;
  dealDate: string;
  startMonth: string;
  endMonth: string;
  months: number;
  totalQtyKg: number;
  monthlyQtyKg: number;
  ratePerKg: number;
  priceType: PriceBasis;
  gstExempt: boolean;
  brokerageRatePerKg: number;
  dueDays: number | null;
  buyerAddressId: string | null;
  notes: string | null;
  status: Status;
  closedAt: string | null;
  closedBy: string | null;
  closeReason: string | null;
  createdBy: string | null;
  hasCustomTerms: boolean;
  contractValue: number;
  liftedKg: number;
  liftedValue: number;
  balanceKg: number;
  excessKg: number;
  progressPct: number;
  dueToDateKg: number;
  behindKg: number;
  aheadKg: number;
  currentMonth: string;
  current: (ScheduleRow & { remainingKg: number; orderId: string | null; orderNumber: string | null }) | null;
  notStarted: boolean;
  schedule: ScheduleRow[];
  orders: ContractOrder[];
}

interface ListResponse {
  contracts: Contract[];
  summary: {
    activeCount: number;
    activeBalanceKg: number;
    activeBalanceValue: number;
    thisMonthTargetKg: number;
    thisMonthLiftedKg: number;
    behindCount: number;
    behindKg: number;
  };
}

interface LinkableOrder {
  id: string;
  orderNumber: string | null;
  saleDate: string;
  tonnageKg: number;
  ratePerKg: number;
  status: string;
  closedAt: string | null;
  dispatchedKg: number;
}

type Filter = 'ACTIVE' | 'CLOSED' | 'ALL';

const PRODUCTS: { value: string; label: string }[] = [
  { value: 'HUSK', label: 'Husk' },
  { value: 'SHELL', label: 'Tamarind Shell' },
  { value: 'WASTE', label: 'Tamarind Waste' },
  { value: 'TPS', label: 'TPS (Brokens)' },
  { value: 'PRECLEANER_DUST', label: 'Pre Cleaner Dust' },
  { value: 'NALLA_POKKULU', label: 'Nalla Pokkulu' },
  { value: 'NALLA_CHINTAPANDU', label: 'Nalla Chintapandu' },
  { value: 'PAPPU', label: 'Pappu' },
];

const SALE_TERMS_PLACEHOLDERS = [
  { key: 'buyer', meaning: 'Buyer’s name' },
  { key: 'company', meaning: 'Your company name' },
  { key: 'product', meaning: 'Commodity, e.g. Husk' },
  { key: 'qty', meaning: 'Total quantity, e.g. 600.000 MT' },
  { key: 'monthly', meaning: 'Quantity per month' },
  { key: 'rate', meaning: 'Fixed rate, e.g. ₹ 8.50' },
  { key: 'start', meaning: 'First month' },
  { key: 'end', meaning: 'Last scheduled month' },
  { key: 'months', meaning: 'Number of months' },
  { key: 'gst', meaning: '“plus GST as applicable” / “without GST”' },
  { key: 'freightTerms', meaning: 'Freight & risk sentence for the basis' },
  { key: 'payTerms', meaning: 'Payment-days sentence' },
];

// ── Helpers ─────────────────────────────────────────────────────────────────

const today = () => new Date().toISOString().slice(0, 10);
const ymd = (iso: string | null | undefined) => (iso ? new Date(iso).toISOString().slice(0, 10) : '');
const thisMonth = () => new Date().toISOString().slice(0, 7);
const tonnes = (kg: number) => (kg / 1000).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 3 });
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthName = (key: string) => {
  const [y, m] = key.split('-').map(Number);
  return `${MONTHS[m - 1]} ${y}`;
};

const STATUS_BADGE: Record<Status, { label: string; variant: 'warning' | 'soft' | 'success' | 'destructive' }> = {
  ACTIVE: { label: 'Active', variant: 'warning' },
  COMPLETED: { label: 'Completed', variant: 'success' },
  CANCELLED: { label: 'Cancelled', variant: 'destructive' },
};

const STATE_STYLE: Record<MonthState, { label: string; cls: string }> = {
  DONE: { label: 'Done', cls: 'bg-forest/12 text-forest' },
  SHORT: { label: 'Short', cls: 'bg-destructive/12 text-destructive' },
  AHEAD: { label: 'Ahead', cls: 'bg-primary/12 text-primary' },
  CURRENT: { label: 'This month', cls: 'bg-warning/15 text-warning' },
  UPCOMING: { label: 'Upcoming', cls: 'bg-muted text-muted-foreground' },
  CARRY: { label: 'Carry', cls: 'bg-muted text-muted-foreground' },
};

function Figure({ label, value, strong }: { label: string; value: React.ReactNode; strong?: boolean }) {
  return (
    <div className="min-w-0">
      <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{label}</div>
      <div className={cn('mt-0.5 font-mono text-sm tabular-nums', strong ? 'font-bold text-foreground' : 'font-medium')}>{value}</div>
    </div>
  );
}

function Progress({ pct }: { pct: number }) {
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
      <div className="h-full rounded-full bg-primary" style={{ width: `${Math.min(100, pct)}%` }} />
    </div>
  );
}

async function openPdf(c: Contract) {
  const win = window.open('', '_blank');
  showPdfPlaceholder(win, c.contractNo);
  try {
    const blob = await apiBlob(`/sale-contracts/${c.id}/pdf`);
    const url = URL.createObjectURL(blob);
    if (win) win.location.href = url;
    else window.location.assign(url);
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } catch (e) {
    win?.close();
    toast.error(getErrorMessage(e));
  }
}

// ── Page ────────────────────────────────────────────────────────────────────

export default function SaleContractsPage() {
  const qc = useQueryClient();
  const { data, isLoading } = useQuery({
    queryKey: ['sale-contracts'],
    queryFn: () => api<ListResponse>('/sale-contracts'),
  });
  const { data: parties } = useQuery({ queryKey: ['parties'], queryFn: () => api<Party[]>('/parties') });
  const { data: brokers } = useQuery({ queryKey: ['brokers'], queryFn: () => api<{ id: string; name: string }[]>('/brokers') });
  const buyers = useMemo(
    () => (parties ?? []).filter((p) => p.type !== 'SUPPLIER' && p.type !== 'HAMALI_TEAM'),
    [parties]
  );

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['sale-contracts'] });
    void qc.invalidateQueries({ queryKey: ['sale-orders'] });
  };

  const [filter, setFilter] = useState<Filter>('ACTIVE');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });

  const contracts = data?.contracts ?? [];
  const shown = contracts.filter((c) => (filter === 'ALL' ? true : filter === 'ACTIVE' ? c.status === 'ACTIVE' : c.status !== 'ACTIVE'));
  const summary = data?.summary;

  // ── Create / edit ──
  const emptyForm = {
    buyerId: '', product: 'HUSK', dealDate: today(), startMonth: thisMonth(), totalTonnes: '', monthlyTonnes: '',
    rate: '', priceType: 'BASE' as PriceBasis, gstExempt: false, brokerId: '', brokerage: '0', dueDays: '', notes: '',
  };
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<Contract | null>(null);
  const [form, setForm] = useState(emptyForm);
  const [formTab, setFormTab] = useState<'deal' | 'terms'>('deal');
  const [terms, setTerms] = useState<ContractClause[]>([]);
  const [standardTerms, setStandardTerms] = useState<ContractClause[]>([]);
  const [termsDirty, setTermsDirty] = useState(false);
  const set = <K extends keyof typeof emptyForm>(k: K, v: (typeof emptyForm)[K]) => setForm((f) => ({ ...f, [k]: v }));

  function openCreate() {
    setEditing(null);
    setForm(emptyForm);
    setFormTab('deal');
    setTerms([]);
    setTermsDirty(false);
    setFormOpen(true);
    api<{ terms: ContractClause[]; standard: ContractClause[] }>('/sale-contracts/standard-terms')
      .then((w) => { setTerms(w.terms); setStandardTerms(w.standard); })
      .catch((e) => toast.error(getErrorMessage(e)));
  }
  async function openEdit(c: Contract, tab: 'deal' | 'terms' = 'deal') {
    setEditing(c);
    setFormTab(tab);
    setTerms([]);
    setTermsDirty(false);
    setForm({
      buyerId: c.buyer.id, product: c.product, dealDate: ymd(c.dealDate), startMonth: c.startMonth,
      totalTonnes: String(c.totalQtyKg / 1000), monthlyTonnes: String(c.monthlyQtyKg / 1000), rate: String(c.ratePerKg),
      priceType: c.priceType, gstExempt: c.gstExempt, brokerId: c.broker?.id ?? '', brokerage: String(c.brokerageRatePerKg),
      dueDays: c.dueDays != null ? String(c.dueDays) : '', notes: c.notes ?? '',
    });
    setFormOpen(true);
    try {
      const w = await api<{ terms: ContractClause[]; standard: ContractClause[] }>(`/sale-contracts/${c.id}/terms`);
      setTerms(w.terms);
      setStandardTerms(w.standard);
    } catch (e) {
      toast.error(getErrorMessage(e));
    }
  }

  const totalKg = Math.round(Number(form.totalTonnes) * 1000);
  const monthlyKg = Math.round(Number(form.monthlyTonnes) * 1000);
  const monthCount = totalKg > 0 && monthlyKg > 0 ? Math.ceil(totalKg / monthlyKg) : 0;
  const formValid = !!form.buyerId && totalKg > 0 && monthlyKg > 0 && monthlyKg <= totalKg && Number(form.rate) > 0 && /^\d{4}-\d{2}$/.test(form.startMonth);
  const lifted = (editing?.liftedKg ?? 0) > 0;

  const saveMutation = useMutation({
    mutationFn: async () => {
      const body = {
        buyerId: form.buyerId,
        product: form.product,
        dealDate: form.dealDate,
        startMonth: form.startMonth,
        totalQtyKg: totalKg,
        monthlyQtyKg: monthlyKg,
        ratePerKg: Number(form.rate),
        priceType: form.priceType,
        gstExempt: form.gstExempt,
        brokerId: form.brokerId || null,
        brokerageRatePerKg: Number(form.brokerage) || 0,
        dueDays: form.dueDays === '' ? null : Number(form.dueDays),
        notes: form.notes || null,
      };
      if (!editing) {
        const created = await api<{ id: string }>('/sale-contracts', { method: 'POST', body });
        if (termsDirty) await api(`/sale-contracts/${created.id}/terms`, { method: 'PUT', body: { terms } });
        return;
      }
      await api(`/sale-contracts/${editing.id}`, { method: 'PUT', body });
      if (termsDirty) await api(`/sale-contracts/${editing.id}/terms`, { method: 'PUT', body: { terms } });
    },
    onSuccess: () => {
      toast.success(editing ? 'Contract updated' : 'Contract created - this month’s order is booked');
      setFormOpen(false);
      refresh();
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/sale-contracts/${id}`, { method: 'DELETE' }),
    onSuccess: () => { toast.success('Contract deleted'); refresh(); },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  // ── Close / reopen / book ──
  const [closeFor, setCloseFor] = useState<Contract | null>(null);
  const [closeOutcome, setCloseOutcome] = useState<'COMPLETED' | 'CANCELLED'>('COMPLETED');
  const [closeReason, setCloseReason] = useState('');
  const closeMutation = useMutation({
    mutationFn: () => api(`/sale-contracts/${closeFor!.id}/close`, { method: 'POST', body: { outcome: closeOutcome, reason: closeReason || null } }),
    onSuccess: () => { toast.success(closeOutcome === 'CANCELLED' ? 'Contract cancelled' : 'Contract closed'); setCloseFor(null); refresh(); },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });
  const reopenMutation = useMutation({
    mutationFn: (id: string) => api(`/sale-contracts/${id}/reopen`, { method: 'POST' }),
    onSuccess: () => { toast.success('Contract re-opened'); refresh(); },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });
  const bookMutation = useMutation({
    mutationFn: (id: string) => api(`/sale-contracts/${id}/book-month`, { method: 'POST' }),
    onSuccess: () => { toast.success('Order booked for this month'); refresh(); },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });
  const waMutation = useMutation({
    mutationFn: (id: string) => api<{ ok: boolean; skipped?: boolean; error?: string }>(`/sale-contracts/${id}/send-whatsapp`, { method: 'POST' }),
    onSuccess: (r) => (r.ok ? toast.success('Sent on WhatsApp') : toast.info(r.error ?? 'WhatsApp send skipped')),
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });
  const confirmMutation = useMutation({
    mutationFn: (id: string) => api<{ ok: boolean; skipped?: boolean; error?: string }>(`/sale-contracts/${id}/send-confirmation`, { method: 'POST' }),
    onSuccess: (r) => (r.ok ? toast.success('Contract confirmation sent on WhatsApp') : toast.info(r.error ?? 'WhatsApp send skipped')),
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  // ── Link existing orders ──
  const [linkFor, setLinkFor] = useState<Contract | null>(null);
  const [linkSel, setLinkSel] = useState<Set<string>>(new Set());
  const { data: linkable, isLoading: loadingLinkable } = useQuery({
    queryKey: ['sale-contract-linkable', linkFor?.id],
    queryFn: () => api<LinkableOrder[]>(`/sale-contracts/${linkFor!.id}/linkable-orders`),
    enabled: !!linkFor,
  });
  const linkMutation = useMutation({
    mutationFn: () => api(`/sale-contracts/${linkFor!.id}/link-orders`, { method: 'POST', body: { orderIds: [...linkSel] } }),
    onSuccess: () => { toast.success(`${linkSel.size} order${linkSel.size === 1 ? '' : 's'} linked`); setLinkFor(null); setLinkSel(new Set()); refresh(); },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });
  const unlinkMutation = useMutation({
    mutationFn: ({ id, orderId }: { id: string; orderId: string }) => api(`/sale-contracts/${id}/orders/${orderId}`, { method: 'DELETE' }),
    onSuccess: () => { toast.success('Order removed from the contract'); refresh(); },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const counts = {
    ACTIVE: contracts.filter((c) => c.status === 'ACTIVE').length,
    CLOSED: contracts.filter((c) => c.status !== 'ACTIVE').length,
    ALL: contracts.length,
  };
  const COLS = 9;

  return (
    <div className="space-y-8">
      <PageHeader
        title="Sale Contracts"
        description="Fixed-price husk (and byproduct) contracts: a total quantity at one rate, lifted month by month. Each month gets its own sale order; a shortfall carries into the next month and an excess counts ahead."
        icon={FileSignature}
        actions={<Button onClick={openCreate}><Plus className="h-4 w-4" /> New contract</Button>}
      />

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4 stagger">
        <StatCard label="Active contracts" value={summary?.activeCount ?? 0} icon={FileSignature} tone="amber" />
        <StatCard label="Still to lift" value={`${tonnes(summary?.activeBalanceKg ?? 0)} t`} icon={Scale} tone="taupe"
          hint={summary ? rupees(summary.activeBalanceValue) : undefined} />
        <StatCard label="This month" value={`${tonnes(summary?.thisMonthLiftedKg ?? 0)} / ${tonnes(summary?.thisMonthTargetKg ?? 0)} t`}
          icon={Target} tone="forest" hint="lifted / due (carry-forward included)" />
        <StatCard label="Behind schedule" value={`${summary?.behindCount ?? 0}`} icon={TrendingDown} tone="rose"
          hint={summary?.behindKg ? `${tonnes(summary.behindKg)} t short from earlier months` : 'all on track'} />
      </div>

      <div className="glass overflow-hidden rounded-2xl">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/60 px-4 py-3">
          <h2 className="text-sm font-semibold">Contracts</h2>
          <Segmented<Filter>
            size="sm"
            value={filter}
            onValueChange={setFilter}
            options={[
              { label: 'Active', value: 'ACTIVE', count: counts.ACTIVE },
              { label: 'Closed', value: 'CLOSED', count: counts.CLOSED },
              { label: 'All', value: 'ALL', count: counts.ALL },
            ]}
          />
        </div>
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-8" />
                <TableHead>Contract</TableHead>
                <TableHead>Buyer</TableHead>
                <TableHead className="text-right">Rate</TableHead>
                <TableHead className="text-right">Total / Lifted (t)</TableHead>
                <TableHead>Period</TableHead>
                <TableHead className="text-right">This month (t)</TableHead>
                <TableHead className="text-right">Schedule</TableHead>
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
                  {contracts.length === 0 ? 'No sale contracts yet. Create one with “New contract”.' : 'Nothing in this view.'}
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
                        <div className="text-xs text-muted-foreground">{c.productLabel} · {shortDate(c.dealDate)}</div>
                      </TableCell>
                      <TableCell className="font-medium">{c.buyer.name}</TableCell>
                      <TableCell className="text-right font-mono tabular-nums">
                        ₹{c.ratePerKg.toFixed(2)}
                        <div className="text-xs font-sans text-muted-foreground">{c.priceType === 'BASE' ? 'Ex-factory' : 'Delivered'}{c.gstExempt ? ' · no GST' : ''}</div>
                      </TableCell>
                      <TableCell className="text-right font-mono tabular-nums">
                        {tonnes(c.totalQtyKg)} / {tonnes(c.liftedKg)}
                        <div className="mt-1 ml-auto w-24"><Progress pct={c.progressPct} /></div>
                      </TableCell>
                      <TableCell className="text-xs">
                        {monthName(c.startMonth)} - {monthName(c.endMonth)}
                        <div className="text-muted-foreground">{tonnes(c.monthlyQtyKg)} t / month</div>
                      </TableCell>
                      <TableCell className="text-right font-mono tabular-nums">
                        {c.status !== 'ACTIVE' ? <span className="text-muted-foreground">-</span>
                          : c.notStarted ? <span className="text-xs text-muted-foreground">from {monthName(c.startMonth)}</span>
                          : c.current ? (
                            <>
                              {tonnes(c.current.liftedKg)} / {tonnes(c.current.targetKg)}
                              {c.current.carriedInKg > 0 && <div className="text-xs text-destructive">incl. {tonnes(c.current.carriedInKg)} carried</div>}
                              {c.current.carriedInKg < 0 && <div className="text-xs text-primary">{tonnes(-c.current.carriedInKg)} lifted ahead</div>}
                            </>
                          ) : '-'}
                      </TableCell>
                      <TableCell className="text-right text-xs">
                        {c.behindKg > 0 ? <span className="font-semibold text-destructive">{tonnes(c.behindKg)} t behind</span>
                          : c.aheadKg > 0 ? <span className="font-semibold text-primary">{tonnes(c.aheadKg)} t ahead</span>
                          : <span className="text-forest">On track</span>}
                      </TableCell>
                      <TableCell><Badge variant={badge.variant}>{badge.label}</Badge></TableCell>
                    </TableRow>
                    {open && (
                      <ExpandPanel colSpan={COLS}>
                        <ContractDetail
                          c={c}
                          busy={bookMutation.isPending || reopenMutation.isPending || waMutation.isPending || confirmMutation.isPending || unlinkMutation.isPending}
                          onEdit={() => void openEdit(c)}
                          onTerms={() => void openEdit(c, 'terms')}
                          onDelete={async () => { if (await confirmDialog(`Delete ${c.contractNo}? Its empty monthly orders are deleted too.`)) deleteMutation.mutate(c.id); }}
                          onClose={() => { setCloseFor(c); setCloseOutcome('COMPLETED'); setCloseReason(''); }}
                          onReopen={() => reopenMutation.mutate(c.id)}
                          onBook={() => bookMutation.mutate(c.id)}
                          onWhatsapp={() => waMutation.mutate(c.id)}
                          onConfirmation={() => confirmMutation.mutate(c.id)}
                          onLink={() => { setLinkFor(c); setLinkSel(new Set()); }}
                          onUnlink={async (o) => { if (await confirmDialog(`Remove ${o.orderNumber ?? 'this order'} from ${c.contractNo}? The order itself stays.`)) unlinkMutation.mutate({ id: c.id, orderId: o.id }); }}
                        />
                      </ExpandPanel>
                    )}
                  </Fragment>
                );
              })}
            </TableBody>
          </Table>
        </div>
      </div>

      {/* ── Create / edit ── */}
      <Dialog open={formOpen} onOpenChange={setFormOpen}>
        <DialogContent className="sm:max-w-3xl">
          <DialogHeader><DialogTitle>{editing ? `Edit ${editing.contractNo}` : 'New sale contract'}</DialogTitle></DialogHeader>
          <Tabs value={formTab} onValueChange={(v) => setFormTab(v as typeof formTab)}>
            <TabsList>
              <TabsTrigger value="deal">Deal</TabsTrigger>
              <TabsTrigger value="terms">Terms &amp; conditions{terms.length ? ` · ${terms.length}` : ''}</TabsTrigger>
            </TabsList>
            <div className="mt-4 max-h-[62vh] overflow-y-auto pr-1">
              <TabsContent value="deal">
                {lifted && (
                  <p className="mb-3 rounded-xl bg-muted/50 p-3 text-xs text-muted-foreground">
                    Lorries have already been lifted, so the product, rate, price basis, GST and start month are locked. Quantities and payment terms can still change.
                  </p>
                )}
                <div className="grid grid-cols-2 gap-4">
                  <div className="col-span-2 space-y-1.5">
                    <Label htmlFor="sale-contracts-buyer">Buyer</Label>
                    <Combobox id="sale-contracts-buyer"
                      disabled={!!editing}
                      options={buyers.map((p) => ({ value: p.id, label: p.name }))}
                      value={form.buyerId}
                      onChange={(v) => set('buyerId', v)}
                      placeholder="Select buyer…"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="sale-contracts-product">Product</Label>
                    <Select value={form.product} onValueChange={(v) => set('product', v)} disabled={lifted}>
                      <SelectTrigger id="sale-contracts-product"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {PRODUCTS.map((p) => <SelectItem key={p.value} value={p.value}>{p.label}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="sc-deal">Contract date</Label>
                    <Input id="sc-deal" type="date" value={form.dealDate} onChange={(e) => set('dealDate', e.target.value)} />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="sc-total">Total quantity (t)</Label>
                    <Input id="sc-total" type="number" step="0.001" min="0" className="font-mono" value={form.totalTonnes}
                      onChange={(e) => set('totalTonnes', e.target.value)} />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="sc-monthly">Quantity per month (t)</Label>
                    <Input id="sc-monthly" type="number" step="0.001" min="0" className="font-mono" value={form.monthlyTonnes}
                      onChange={(e) => set('monthlyTonnes', e.target.value)} />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="sc-start">First month of supply</Label>
                    <Input id="sc-start" type="month" value={form.startMonth} disabled={lifted} onChange={(e) => set('startMonth', e.target.value)} />
                  </div>
                  <div className="space-y-1.5">
                    <FieldCaption>Schedule</FieldCaption>
                    <div className="flex h-9 items-center text-sm">
                      {monthCount > 0 && /^\d{4}-\d{2}$/.test(form.startMonth) ? (
                        <span>{monthCount} month{monthCount === 1 ? '' : 's'} · {monthName(form.startMonth)} to {(() => {
                          const [y, m] = form.startMonth.split('-').map(Number);
                          const idx = y * 12 + (m - 1) + monthCount - 1;
                          return monthName(`${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, '0')}`);
                        })()}</span>
                      ) : <span className="text-muted-foreground">Enter the quantities</span>}
                    </div>
                    {monthlyKg > totalKg && totalKg > 0 && <p className="text-xs text-destructive">Monthly cannot exceed the total.</p>}
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="sc-rate">Fixed rate (₹/kg)</Label>
                    <Input id="sc-rate" type="number" step="0.01" min="0" className="font-mono" value={form.rate} disabled={lifted}
                      onChange={(e) => set('rate', e.target.value)} />
                  </div>
                  <div className="space-y-1.5">
                    <FieldCaption>Contract value</FieldCaption>
                    <div className="flex h-9 items-center font-mono text-sm tabular-nums">{rupees(totalKg * (Number(form.rate) || 0))}</div>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="sale-contracts-price-basis">Price basis</Label>
                    <Select value={form.priceType} onValueChange={(v) => set('priceType', v as PriceBasis)} disabled={lifted}>
                      <SelectTrigger id="sale-contracts-price-basis"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="BASE">Ex-factory (buyer’s lorry)</SelectItem>
                        <SelectItem value="DELIVERY">Delivered (we pay freight)</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="sale-contracts-gst">GST</Label>
                    <Select value={form.gstExempt ? 'NO' : 'YES'} onValueChange={(v) => set('gstExempt', v === 'NO')} disabled={lifted}>
                      <SelectTrigger id="sale-contracts-gst"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="YES">With GST</SelectItem>
                        <SelectItem value="NO">Without GST</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="sc-due">Payment due (days after delivery)</Label>
                    <Input id="sc-due" type="number" min="0" className="font-mono" value={form.dueDays} placeholder="e.g. 15"
                      onChange={(e) => set('dueDays', e.target.value)} />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="sale-contracts-broker-optional">Broker (optional)</Label>
                    <Combobox id="sale-contracts-broker-optional"
                      options={[{ value: '', label: 'No broker' }, ...(brokers ?? []).map((b) => ({ value: b.id, label: b.name }))]}
                      value={form.brokerId}
                      onChange={(v) => set('brokerId', v)}
                      placeholder="No broker"
                    />
                  </div>
                  {form.brokerId && (
                    <div className="space-y-1.5">
                      <Label htmlFor="sc-brk">Brokerage (₹/kg)</Label>
                      <Input id="sc-brk" type="number" step="0.01" min="0" className="font-mono" value={form.brokerage}
                        onChange={(e) => set('brokerage', e.target.value)} />
                    </div>
                  )}
                  <div className="col-span-2 space-y-1.5">
                    <Label htmlFor="sc-notes">Special conditions (printed on the contract)</Label>
                    <Textarea id="sc-notes" rows={3} className="w-full"
                      value={form.notes} onChange={(e) => set('notes', e.target.value)} />
                  </div>
                </div>
                {!editing && (
                  <p className="mt-4 text-xs text-muted-foreground">
                    Saving books this month’s sale order (from the first month of supply) at the contract rate. Each new month the ERP books the next one,
                    carrying any shortfall forward.
                  </p>
                )}
              </TabsContent>
              <TabsContent value="terms">
                {terms.length > 0 && (
                  <TermsEditor
                    terms={terms}
                    onChange={(t) => { setTerms(t); setTermsDirty(true); }}
                    placeholders={SALE_TERMS_PLACEHOLDERS}
                    onResetStandard={() => { setTerms(standardTerms); setTermsDirty(true); }}
                  />
                )}
              </TabsContent>
            </div>
          </Tabs>
          <DialogFooter>
            <Button variant="outline" onClick={() => setFormOpen(false)}>Cancel</Button>
            <Button disabled={!formValid || saveMutation.isPending} onClick={() => saveMutation.mutate()}>
              {saveMutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />} {editing ? 'Save' : 'Create contract'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Close ── */}
      <Dialog open={!!closeFor} onOpenChange={(o) => !o && setCloseFor(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>Close {closeFor?.contractNo}</DialogTitle></DialogHeader>
          <div className="space-y-4 text-sm">
            {closeFor && closeFor.balanceKg > 0 && (
              <p className="rounded-xl bg-warning/10 p-3 text-xs">
                {tonnes(closeFor.balanceKg)} t is still unlifted. Closing stops the monthly orders; this month’s order is closed (or deleted if nothing went).
              </p>
            )}
            <Segmented<'COMPLETED' | 'CANCELLED'>
              size="sm"
              value={closeOutcome}
              onValueChange={setCloseOutcome}
              options={[{ label: 'Complete', value: 'COMPLETED' }, { label: 'Cancel (write off balance)', value: 'CANCELLED' }]}
            />
            <div className="space-y-1.5">
              <Label htmlFor="sc-close-reason">Reason (optional)</Label>
              <Input id="sc-close-reason" value={closeReason} onChange={(e) => setCloseReason(e.target.value)} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCloseFor(null)}>Back</Button>
            <Button variant={closeOutcome === 'CANCELLED' ? 'destructive' : 'default'} disabled={closeMutation.isPending} onClick={() => closeMutation.mutate()}>
              {closeOutcome === 'CANCELLED' ? 'Cancel contract' : 'Close contract'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Link existing orders ── */}
      <Dialog open={!!linkFor} onOpenChange={(o) => !o && setLinkFor(null)}>
        <DialogContent className="max-w-2xl">
          <DialogHeader><DialogTitle>Link existing orders to {linkFor?.contractNo}</DialogTitle></DialogHeader>
          <p className="text-xs text-muted-foreground">
            {linkFor?.buyer.name}’s {linkFor?.productLabel.toLowerCase()} orders not on any contract. Each counts in the month of its sale date - one order per month.
          </p>
          <div className="max-h-[50vh] overflow-y-auto">
            {loadingLinkable && <div className="py-6 text-center text-muted-foreground"><Loader2 className="mr-2 inline h-4 w-4 animate-spin" />Loading…</div>}
            {!loadingLinkable && (linkable ?? []).length === 0 && <div className="py-6 text-center text-sm text-muted-foreground">No orders to link.</div>}
            {(linkable ?? []).map((o) => (
              <label key={o.id} className="flex cursor-pointer items-center gap-3 border-b border-border/50 px-2 py-2 text-sm hover:bg-muted/40">
                <input type="checkbox" checked={linkSel.has(o.id)} onChange={(e) => setLinkSel((s) => {
                  const n = new Set(s);
                  if (e.target.checked) n.add(o.id); else n.delete(o.id);
                  return n;
                })} />
                <span className="w-40 font-medium">{o.orderNumber ?? '-'}</span>
                <span className="w-24 text-muted-foreground">{shortDate(o.saleDate)}</span>
                <span className="flex-1 font-mono tabular-nums">{tonnes(o.dispatchedKg)} / {tonnes(o.tonnageKg)} t @ ₹{o.ratePerKg.toFixed(2)}</span>
                <Badge variant="outline">{o.closedAt ? 'Closed' : o.status}</Badge>
              </label>
            ))}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setLinkFor(null)}>Cancel</Button>
            <Button disabled={linkSel.size === 0 || linkMutation.isPending} onClick={() => linkMutation.mutate()}>Link {linkSel.size || ''}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// ── Detail ──────────────────────────────────────────────────────────────────

function ContractDetail({
  c, busy, onEdit, onTerms, onDelete, onClose, onReopen, onBook, onWhatsapp, onConfirmation, onLink, onUnlink,
}: {
  c: Contract;
  busy: boolean;
  onEdit: () => void;
  onTerms: () => void;
  onDelete: () => void;
  onClose: () => void;
  onReopen: () => void;
  onBook: () => void;
  onWhatsapp: () => void;
  onConfirmation: () => void;
  onLink: () => void;
  onUnlink: (o: ContractOrder) => void;
}) {
  const active = c.status === 'ACTIVE';
  const canBook = active && !c.notStarted && c.current && !c.current.orderId && c.balanceKg > 0;
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap gap-2">
        {canBook && <Button size="sm" disabled={busy} onClick={onBook}><Truck className="h-4 w-4" /> Book an order this month</Button>}
        <Button size="sm" variant="outline" onClick={() => void openPdf(c)}><FileText className="h-4 w-4" /> Contract PDF</Button>
        {active && <Button size="sm" variant="outline" disabled={busy} onClick={onConfirmation}><WhatsAppIcon className="h-4 w-4" /> Send confirmation</Button>}
        {active && <Button size="sm" variant="outline" disabled={busy} onClick={onWhatsapp}><WhatsAppIcon className="h-4 w-4" /> Send month’s quantity</Button>}
        {active && <Button size="sm" variant="outline" onClick={onLink}><Link2 className="h-4 w-4" /> Link existing orders</Button>}
        <Button size="sm" variant="ghost" onClick={onEdit}><Pencil className="h-4 w-4" /> Edit</Button>
        <Button size="sm" variant="ghost" onClick={onTerms}><FileSignature className="h-4 w-4" /> Terms</Button>
        {active ? (
          <Button size="sm" variant="ghost" onClick={onClose}><Lock className="h-4 w-4" /> Close contract</Button>
        ) : (
          <Button size="sm" variant="ghost" disabled={busy} onClick={onReopen}><RotateCcw className="h-4 w-4" /> Re-open</Button>
        )}
        {c.liftedKg === 0 && <Button size="sm" variant="ghost" className="text-destructive" onClick={onDelete}><Trash2 className="h-4 w-4" /> Delete</Button>}
      </div>

      {!active && c.closeReason && (
        <p className="text-xs text-muted-foreground">
          {STATUS_BADGE[c.status].label} {c.closedAt ? shortDate(c.closedAt) : ''}{c.closedBy ? ` by ${c.closedBy}` : ''} · {c.closeReason}
        </p>
      )}
      {active && c.current && !c.current.orderId && c.current.targetKg === 0 && (
        <p className="rounded-xl bg-primary/8 p-3 text-xs">
          Nothing is due in {monthName(c.currentMonth)} - the buyer has lifted ahead. Use “Book an order this month” if they want another lorry anyway.
        </p>
      )}

      <div className="grid max-w-3xl grid-cols-2 gap-3 rounded-xl bg-card/60 p-3 text-sm sm:grid-cols-5">
        <Figure label="Contract value" value={rupees(c.contractValue)} />
        <Figure label="Lifted value" value={rupees(c.liftedValue)} />
        <Figure label="Due to date" value={`${tonnes(c.dueToDateKg)} t`} />
        <Figure label="Lifted" value={`${tonnes(c.liftedKg)} t`} strong />
        <Figure label="Balance" value={`${tonnes(c.balanceKg)} t`} strong />
      </div>

      <div className="grid gap-6 xl:grid-cols-2">
        <div>
          <PanelLabel>Monthly schedule</PanelLabel>
          <div className="overflow-x-auto rounded-xl border border-border/60">
            <Table className="w-full text-sm">
              <TableHeader className="bg-muted/40 text-xs uppercase tracking-wider text-muted-foreground">
                <TableRow>
                  <TableHead className="px-3 py-2 text-left">Month</TableHead>
                  <TableHead className="px-3 py-2 text-right">Quota</TableHead>
                  <TableHead className="px-3 py-2 text-right">Carried</TableHead>
                  <TableHead className="px-3 py-2 text-right">Due</TableHead>
                  <TableHead className="px-3 py-2 text-right">Lifted</TableHead>
                  <TableHead className="px-3 py-2 text-left">State</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {c.schedule.map((r) => {
                  const st = STATE_STYLE[r.state];
                  return (
                    <TableRow key={r.month} className={cn('border-t border-border/50', r.state === 'CURRENT' && 'bg-warning/5')}>
                      <TableCell className="px-3 py-1.5 font-medium">{monthName(r.month)}</TableCell>
                      <TableCell className="px-3 py-1.5 text-right font-mono tabular-nums">{r.quotaKg ? tonnes(r.quotaKg) : '-'}</TableCell>
                      <TableCell className={cn('px-3 py-1.5 text-right font-mono tabular-nums', r.carriedInKg > 0 ? 'text-destructive' : r.carriedInKg < 0 ? 'text-primary' : 'text-muted-foreground')}>
                        {r.carriedInKg === 0 ? '-' : r.carriedInKg > 0 ? `+${tonnes(r.carriedInKg)}` : `−${tonnes(-r.carriedInKg)}`}
                      </TableCell>
                      <TableCell className="px-3 py-1.5 text-right font-mono tabular-nums">{tonnes(r.targetKg)}</TableCell>
                      <TableCell className="px-3 py-1.5 text-right font-mono tabular-nums">{r.state === 'UPCOMING' ? '-' : tonnes(r.liftedKg)}</TableCell>
                      <TableCell className="px-3 py-1.5"><span className={cn('rounded-full px-2 py-0.5 text-xs font-semibold', st.cls)}>{st.label}</span></TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">Carried: + shortfall brought in, − lifted ahead. Due = quota + carried.</p>
        </div>

        <div>
          <PanelLabel>Monthly orders · {c.orders.length}</PanelLabel>
          <PanelStack>
            {c.orders.length === 0 && <PanelEmpty>{c.notStarted ? `The first order is booked in ${monthName(c.startMonth)}.` : 'No orders yet.'}</PanelEmpty>}
            {[...c.orders].reverse().map((o) => (
              <PanelCard
                key={o.id}
                icon={CalendarRange}
                identity={
                  <>
                    <PanelTitle>
                      {o.contractMonth ? monthName(o.contractMonth) : shortDate(o.saleDate)} · {o.orderNumber ?? '-'}
                      {o.closedAt && <Badge variant="outline" className="ml-1">closed</Badge>}
                    </PanelTitle>
                    <PanelMeta>
                      {o.lorries.length} lorr{o.lorries.length === 1 ? 'y' : 'ies'}
                      {o.lorries.length ? ` · ${o.lorries.map((l) => l.vehicleNumber ?? '-').join(', ')}` : ''}
                      {o.closeReason ? ` · ${o.closeReason}` : ''}
                    </PanelMeta>
                  </>
                }
                figures={
                  <>
                    <Figure label="Ordered" value={`${tonnes(o.tonnageKg)} t`} />
                    <Figure label="Lifted" value={`${tonnes(o.dispatchedKg)} t`} strong />
                    {active && (
                      <Button type="button" aria-label="Remove from contract" title="Remove from contract"
                        variant="ghost" size="icon-xs" className="text-muted-foreground self-center hover:text-destructive" onClick={() => onUnlink(o)}>
                        <X className="h-4 w-4" />
                      </Button>
                    )}
                  </>
                }
              />
            ))}
          </PanelStack>
          <p className="mt-2 text-xs text-muted-foreground">Dispatch lorries from Sale Orders as usual - the contract counts them here.</p>
        </div>
      </div>

      <div className="text-xs text-muted-foreground">
        {c.createdBy ? `Created by ${c.createdBy}. ` : ''}
        {c.broker ? `Broker ${c.broker.name}. ` : ''}
        {c.dueDays != null ? `Payment ${c.dueDays} days. ` : ''}
        {c.hasCustomTerms ? 'Custom terms. ' : ''}
        {c.excessKg > 0 ? `${tonnes(c.excessKg)} t lifted beyond the contract total.` : ''}
      </div>
    </div>
  );
}

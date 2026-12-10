import { useState, useMemo, useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api, getErrorMessage } from '@/lib/api';
import { usePagedRows } from '@/lib/usePagedRows';
import { PaginationBar } from '@/components/ui/pagination-bar';
import { ExportButtons } from '@/components/ExportButtons';
import type { ExportColumn } from '@/lib/export';
import type { Purchase, SaleOrder, HamaliRate, StockTransfer, ShellTransfer, HuskTransfer, ManualHamaliCost, ManualHamaliType, HamaliVerification, CompanyProfile, Payment, Party, LedgerKind } from '@/lib/types';
import { kg, rupees, shortDate, toYMD } from '@/lib/format';
import { hamaliSplit, pappuLoadingHamali, calcHamali, customLoadingHamali, isVehicleExempt } from '@/lib/calc';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Combobox, type ComboOption } from '@/components/ui/combobox';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { Segmented } from '@/components/ui/segmented';
import {
  Loader2, Coins, TrendingUp, TrendingDown, Scale, Truck, Plus, Trash2,
  ShieldCheck, Lock, CheckCircle2, ReceiptText, Users, Phone, Landmark,
  Calculator, RotateCcw, Copy, Check, FileText, Search, Wallet,
} from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger, PopoverClose } from '@/components/ui/popover';
import { openPartyStatement } from '@/lib/partyStatement';
import { WhatsAppIcon } from '@/components/icons/WhatsAppIcon';
import { PAPPU_STORAGES } from './PappuStock';
import { HamaliWorkReviewButton } from '@/components/HamaliWorkReview';

/* ------------------------------------------------------------------ helpers */

function CopyBtn({ value }: { value: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      onClick={() => { navigator.clipboard.writeText(value); setDone(true); setTimeout(() => setDone(false), 1200); }}
      className="opacity-0 group-hover:opacity-100 transition-opacity text-muted-foreground hover:text-foreground"
      title="Copy"
    >
      {done ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
    </button>
  );
}

function Info({ label, value, mono, copy }: { label: string; value: string; mono?: boolean; copy?: boolean }) {
  return (
    <div className="flex items-center justify-between gap-2 group">
      <span className="text-muted-foreground text-xs">{label}</span>
      <span className={`flex items-center gap-1.5 ${mono ? 'font-mono' : ''}`}>
        {value}
        {copy && <CopyBtn value={value} />}
      </span>
    </div>
  );
}

function BalanceCell({ value, muted }: { value: number; muted?: boolean }) {
  if (value === 0) return <span className="text-muted-foreground tabular-nums">0.00</span>;
  const isCr = value > 0;
  return (
    <span className={`inline-flex items-baseline gap-1.5 tabular-nums ${muted ? 'text-muted-foreground' : `font-semibold ${isCr ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}`}`}>
      {rupees(Math.abs(value))}
      <span className={`text-[9px] font-bold px-1 py-0.5 rounded leading-none ${isCr ? 'bg-rose-500/10 text-rose-600 dark:text-rose-400' : 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'}`}>
        {isCr ? 'CR' : 'DR'}
      </span>
    </span>
  );
}

function SummaryStat({ label, value, tone }: { label: string; value: string; tone?: 'emerald' | 'rose' }) {
  return (
    <div className="px-5 py-3.5 text-center">
      <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">{label}</div>
      <div className={`text-base font-bold tabular-nums mt-0.5 ${tone ? TONE_RING[tone] : ''}`}>{value}</div>
    </div>
  );
}

type Tone = 'neutral' | 'emerald' | 'rose' | 'blue' | 'amber';
const TONE_RING: Record<Tone, string> = {
  neutral: 'text-muted-foreground',
  emerald: 'text-emerald-600 dark:text-emerald-400',
  rose: 'text-rose-600 dark:text-rose-400',
  blue: 'text-blue-600 dark:text-blue-400',
  amber: 'text-amber-600 dark:text-amber-400',
};

function KpiCard({ icon: Icon, label, value, hint, sub, tone = 'neutral' }: {
  icon: React.ComponentType<{ className?: string }>;
  label: string; value: string; hint?: string; sub?: string; tone?: Tone;
}) {
  return (
    <Card className="border shadow-sm">
      <CardContent className="p-4">
        <div className="flex items-center justify-between mb-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{label}</span>
          <Icon className={`h-4 w-4 ${TONE_RING[tone]}`} />
        </div>
        <div className={`text-xl font-bold ${tone === 'neutral' ? '' : TONE_RING[tone]}`}>
          {value}{sub && <span className="text-xs font-semibold ml-1">{sub}</span>}
        </div>
        {hint && <p className="text-[10px] text-muted-foreground mt-1">{hint}</p>}
      </CardContent>
    </Card>
  );
}

const LEDGER_KIND_FILTERS: { value: 'ALL' | 'DUES' | 'PAYMENT'; label: string }[] = [
  { value: 'ALL', label: 'All' },
  { value: 'DUES', label: 'Dues' },
  { value: 'PAYMENT', label: 'Payments' },
];

function getRoundOptions(amount: number): { label: string; value: number }[] {
  if (!amount || isNaN(amount)) return [];
  const rawOpts: { label: string; value: number }[] = [
    { label: 'Nearest 10', value: Math.round(amount / 10) * 10 },
    { label: 'Nearest 50', value: Math.round(amount / 50) * 50 },
    { label: 'Nearest 100', value: Math.round(amount / 100) * 100 },
    { label: 'Nearest 1,000', value: Math.round(amount / 1000) * 1000 },
    { label: 'Round Down 100', value: Math.floor(amount / 100) * 100 },
    { label: 'Round Up 100', value: Math.ceil(amount / 100) * 100 },
    { label: 'Round Down 1,000', value: Math.floor(amount / 1000) * 1000 },
    { label: 'Round Up 1,000', value: Math.ceil(amount / 1000) * 1000 },
    { label: 'Exact Integer', value: Math.round(amount) },
  ];

  const seen = new Set<number>();
  const unique: { label: string; value: number }[] = [];
  for (const opt of rawOpts) {
    if (opt.value > 0 && !seen.has(opt.value)) {
      seen.add(opt.value);
      unique.push(opt);
    }
  }
  return unique.sort((a, b) => b.value - a.value);
}

// Manual hamali charge categories the crew is paid for but that can't be derived
// from purchases/sales. Per-bag types compute amount = bags × rate; flat types
// take a direct amount. Default per-bag rates match the mill's standard charges.
const MANUAL_TYPES: { value: ManualHamaliType; label: string; perBag: boolean; perTonne?: boolean; defaultRate?: number; recordElsewhere?: boolean; legacy?: boolean }[] = [
  { value: 'BAG_CUTTING_NORMAL', label: 'Bag Cutting (Place A)', perBag: true, defaultRate: 3 },
  { value: 'BAG_CUTTING_DISTANCE', label: 'Bag Cutting (Place B)', perBag: true, defaultRate: 6 },
  { value: 'PAPPU_NET', label: 'Pappu Net', perBag: true, defaultRate: 3 },
  { value: 'TPS_BROKENS_PACKING', label: 'TPS Brokens Packing', perBag: true },
  { value: 'TAMARIND_PRECLEANER', label: 'Tamarind Pre-cleaner', perBag: true, defaultRate: 20 },
  { value: 'PRECLEANER_DUST', label: 'Pre-cleaner Dust', perBag: true, defaultRate: 10 },
  // Split into the two above (Dec 2026); kept so older rows still show and filter.
  { value: 'TAMARIND_BYPRODUCTS_PACKING', label: 'Tamarind Byproducts Packing', perBag: true, legacy: true },
  // Pappu loads shifted mill (RVP) → storage; rate from Settings → Hamali Rates.
  // Also recordable on Stock → Pappu Stock (it is the stock movement too); either
  // place captures the destination + lorry and feeds Pappu stock-in.
  { value: 'PAPPU_TRANSFER', label: 'Pappu Transfer (RVP → Storage)', perBag: false, perTonne: true, defaultRate: 270 },
  { value: 'TARBAL_FEE', label: 'Tarbal Fee', perBag: false },
  { value: 'MISC', label: 'Hamali Miscellaneous', perBag: false },
  { value: 'PAID', label: 'Paid to Hamali', perBag: false },
  { value: 'ADVANCE', label: 'Advance Given', perBag: false },
];
const manualTypeMeta = (t: ManualHamaliType) => MANUAL_TYPES.find((m) => m.value === t)!;
const isManualDeduction = (t: ManualHamaliType) => t === 'PAID' || t === 'ADVANCE';

type PurchaseRow = Purchase & {
  stockIn?: {
    arrivalDate: string;
    invoiceNumber: string;
    lorryNumber: string;
    billingWeightKg: number;
    partyKataKg: number;
    purchaseOrder: {
      poNumber: string;
      pricePerKg: string;
      partyId: string;
      party: {
        name: string;
      };
    };
  };
};

// A unified hamali entry - from a purchase (inward unloading) or from the
// loading hamali deducted out of a sale's outward lorry freight. Both post to
// GL 20200 (crew) and 40030 (company margin → P/L).
interface HamaliEntry {
  id: string;
  date: string;
  source: 'PURCHASE' | 'SALE' | 'TRANSFER';
  label?: string;
  partyId: string | null;
  partyName: string;
  lorryNumber: string | null;
  reference: string;
  netWeightKg: number;
  fullCharge: number;
  ourShare: number;
  lorryShare: number;
  crew: number;
  pl: number;
}

// A single row of the combined "Hamali Disbursements & Charges" table - either a
// derived HamaliEntry (purchase/sale/transfer) or a manually recorded charge,
// normalized to one shape so both kinds can share one sorted, paginated table.
interface UnifiedRow {
  id: string;
  kind: 'ENTRY' | 'MANUAL';
  date: string;
  typeLabel: string;
  badgeVariant: 'default' | 'secondary' | 'outline';
  party: string;
  lorryOrBags: string;
  referenceOrNote: string;
  netWeightKg: number | null;
  fullCharge: number | null;
  ourShare: number | null;
  lorryShare: number | null;
  amount: number;
  isPaidOut: boolean;
  pl: number | null;
  entry?: HamaliEntry;
  manual?: ManualHamaliCost;
}

// A squared-off period surfaced in the Payables tab: its window, snapshot amount
// due, how much has been settled, and the derived settlement status.
interface PayableRow {
  v: HamaliVerification;
  from: string; // yyyy-mm-dd (inclusive)
  to: string;   // yyyy-mm-dd (inclusive)
  days: number;
  payable: number;
  paid: number;
  outstanding: number;
  status: 'PAID' | 'PARTIAL' | 'UNPAID';
}

interface LedgerLine {
  id: string;
  date: string;
  kind: 'DUES' | 'PAYMENT';
  particulars: string;
  period: string | null;
  reference: string | null;
  debit: number;
  credit: number;
}

export default function HamaliLedger() {
  const [view, setView] = useState<'company' | 'hamali' | 'payables' | 'ledger'>('company');
  const [partyType, setPartyType] = useState<'ALL' | 'BUYER' | 'SUPPLIER'>('ALL');
  const [search, setSearch] = useState<string>('');
  const [startDate, setStartDate] = useState<string>('');
  const [endDate, setEndDate] = useState<string>('');

  const qc = useQueryClient();

  const { data: serverRoundedValues } = useQuery({
    queryKey: ['hamali-rounded-values'],
    queryFn: () => api<Record<string, number>>('/hamali-verifications/rounded-values'),
    staleTime: 3 * 60 * 1000,
    refetchOnWindowFocus: false,
  });

  const roundedValues = useMemo(() => serverRoundedValues ?? {}, [serverRoundedValues]);

  // One-time migration of any local browser round-offs to the backend database
  useEffect(() => {
    try {
      const saved = localStorage.getItem('hamali_rounded_values');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
          api('/hamali-verifications/rounded-values/bulk', {
            method: 'POST',
            body: { values: parsed },
          })
            .then(() => {
              localStorage.removeItem('hamali_rounded_values');
              qc.invalidateQueries({ queryKey: ['hamali-rounded-values'] });
              qc.invalidateQueries({ queryKey: ['husk-pnl'] });
              qc.invalidateQueries({ queryKey: ['dashboard'] });
            })
            .catch((err) => console.error('Failed to sync local hamali rounded values', err));
        }
      }
    } catch (e) {
      console.error('Error reading localStorage for hamali rounded values', e);
    }
  }, [qc]);

  const saveRoundedValueMutation = useMutation({
    mutationFn: ({ id, amount }: { id: string; amount: number }) =>
      api('/hamali-verifications/rounded-values', {
        method: 'POST',
        body: { id, amount },
      }),
    onMutate: async ({ id, amount }) => {
      await qc.cancelQueries({ queryKey: ['hamali-rounded-values'] });
      const previous = qc.getQueryData<Record<string, number>>(['hamali-rounded-values']);
      qc.setQueryData<Record<string, number>>(['hamali-rounded-values'], (old = {}) => ({
        ...old,
        [id]: amount,
      }));
      return { previous };
    },
    onError: (_err, _vars, context) => {
      if (context?.previous) {
        qc.setQueryData(['hamali-rounded-values'], context.previous);
      }
      toast.error('Failed to save rounded value');
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ['hamali-rounded-values'] });
      qc.invalidateQueries({ queryKey: ['husk-pnl'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
    },
  });

  const deleteRoundedValueMutation = useMutation({
    mutationFn: (id: string) =>
      api(`/hamali-verifications/rounded-values/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),
    onMutate: async (id) => {
      await qc.cancelQueries({ queryKey: ['hamali-rounded-values'] });
      const previous = qc.getQueryData<Record<string, number>>(['hamali-rounded-values']);
      qc.setQueryData<Record<string, number>>(['hamali-rounded-values'], (old = {}) => {
        const next = { ...old };
        delete next[id];
        return next;
      });
      return { previous };
    },
    onError: (_err, _vars, context) => {
      if (context?.previous) {
        qc.setQueryData(['hamali-rounded-values'], context.previous);
      }
      toast.error('Failed to reset rounded value');
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ['hamali-rounded-values'] });
      qc.invalidateQueries({ queryKey: ['husk-pnl'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
    },
  });

  const { data: purchases, isLoading: loadingPurchases } = useQuery({
    queryKey: ['purchases', 'hamali'],
    queryFn: () => api<PurchaseRow[]>('/purchases?view=hamali'),
    staleTime: 3 * 60 * 1000,
    refetchOnWindowFocus: false,
  });

  const { data: saleOrders, isLoading: loadingSales } = useQuery({
    // Full history - /sale-orders is capped at the latest 100 by default, which
    // would drop older dispatches (and their loading hamali) off this ledger.
    queryKey: ['sale-orders', { all: true }],
    queryFn: () => api<SaleOrder[]>('/sale-orders?all=true'),
    staleTime: 3 * 60 * 1000,
    refetchOnWindowFocus: false,
  });

  const { data: hamaliRates } = useQuery({
    queryKey: ['hamali-rates'],
    queryFn: () => api<HamaliRate[]>('/settings/hamali-rates'),
    staleTime: 10 * 60 * 1000,
    refetchOnWindowFocus: false,
  });

  const { data: companyProfile } = useQuery({
    queryKey: ['company'],
    queryFn: () => api<CompanyProfile>('/settings/company'),
    staleTime: 10 * 60 * 1000,
    refetchOnWindowFocus: false,
  });

  const { data: stockTransfers, isLoading: loadingStockTransfers } = useQuery({
    queryKey: ['stock-transfers'],
    queryFn: () => api<StockTransfer[]>('/stock-transfers'),
    staleTime: 3 * 60 * 1000,
    refetchOnWindowFocus: false,
  });

  const { data: shellTransfers, isLoading: loadingShellTransfers } = useQuery({
    queryKey: ['shell-transfers'],
    queryFn: () => api<ShellTransfer[]>('/shell-transfers'),
    staleTime: 3 * 60 * 1000,
    refetchOnWindowFocus: false,
  });

  const { data: huskTransfers, isLoading: loadingHuskTransfers } = useQuery({
    queryKey: ['husk-transfers'],
    queryFn: () => api<HuskTransfer[]>('/husk-transfers'),
    staleTime: 3 * 60 * 1000,
    refetchOnWindowFocus: false,
  });

  const { data: manualCosts } = useQuery({
    queryKey: ['manual-hamali-costs'],
    queryFn: () => api<ManualHamaliCost[]>('/manual-hamali-costs'),
    staleTime: 3 * 60 * 1000,
    refetchOnWindowFocus: false,
  });

  const { data: verifications } = useQuery({
    queryKey: ['hamali-verifications'],
    queryFn: () => api<HamaliVerification[]>('/hamali-verifications'),
    staleTime: 3 * 60 * 1000,
    refetchOnWindowFocus: false,
  });

  // Crew-settlement payments (type HAMALI) - drive the Payables status and the
  // debit side of the crew ledger. Fetch the full history (?all=true) so older
  // settlements aren't dropped by the server's default 100-row cap.
  const { data: payments } = useQuery({
    queryKey: ['payments', { all: true }],
    queryFn: () => api<Payment[]>('/payments?all=true'),
    staleTime: 3 * 60 * 1000,
    refetchOnWindowFocus: false,
  });

  // The single "Bikash and Team" hamali party crew payments are booked against
  // (find-or-created server-side on first read).
  const { data: teamParty } = useQuery({
    queryKey: ['hamali-team-party'],
    queryFn: () => api<Party>('/hamali-verifications/team-party'),
    staleTime: 10 * 60 * 1000,
    refetchOnWindowFocus: false,
  });

  // Square-off (reconciliation checkpoint) state
  const [squareStartDate, setSquareStartDate] = useState('');
  const [squareDate, setSquareDate] = useState('');
  const [squareNote, setSquareNote] = useState('');

  // Payables tab: pay-out dialog + crew-ledger dialog state
  const [payOpen, setPayOpen] = useState(false);
  const [payDate, setPayDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [payAmount, setPayAmount] = useState('');
  const [payRef, setPayRef] = useState('');

  // Record-charge dialog state
  const [recordOpen, setRecordOpen] = useState(false);
  const [mDate, setMDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [mType, setMType] = useState<ManualHamaliType>('BAG_CUTTING_NORMAL');
  const [mBags, setMBags] = useState('');
  const [mRate, setMRate] = useState('3');
  const [mAmount, setMAmount] = useState('');
  const [mWeightKg, setMWeightKg] = useState('');
  const [mNote, setMNote] = useState('');
  // Pappu Transfer (per-tonne) only: destination storage + lorry, so the charge
  // doubles as the mill → storage stock movement that feeds Pappu Stock.
  const [mToLocation, setMToLocation] = useState<string>(PAPPU_STORAGES[0]);
  const [mLorry, setMLorry] = useState('');

  // Recorded-charges table filter: searchable type picker + free-text note search
  const [chargeFilter, setChargeFilter] = useState<string>('ALL');
  const [chargeSearch, setChargeSearch] = useState('');

  const mMeta = manualTypeMeta(mType);
  const pappuTransferRate =
    Number(hamaliRates?.find((r) => r.key === 'PAPPU_TRANSFER')?.ratePerTonne) || manualTypeMeta('PAPPU_TRANSFER').defaultRate!;
  const mComputed = mMeta.perBag
    ? (Number(mBags) || 0) * (Number(mRate) || 0)
    : mMeta.perTonne
      ? Math.round(((Number(mWeightKg) || 0) / 1000) * (Number(mRate) || 0) * 100) / 100
      : Number(mAmount) || 0;

  function resetRecord() {
    setMDate(new Date().toISOString().slice(0, 10));
    setMType('BAG_CUTTING_NORMAL');
    setMBags('');
    setMRate('3');
    setMAmount('');
    setMWeightKg('');
    setMNote('');
    setMToLocation(PAPPU_STORAGES[0]);
    setMLorry('');
  }

  function onTypeChange(t: ManualHamaliType) {
    setMType(t);
    const meta = manualTypeMeta(t);
    if (meta.perBag) setMRate(String(meta.defaultRate ?? ''));
    else if (meta.perTonne) {
      setMRate(String(pappuTransferRate));
      setMToLocation(PAPPU_STORAGES[0]);
      setMLorry('');
    }
  }

  const createManual = useMutation({
    mutationFn: () =>
      api<ManualHamaliCost>('/manual-hamali-costs', {
        method: 'POST',
        body: mMeta.perBag
          ? { date: mDate, type: mType, bags: Number(mBags), ratePerBag: Number(mRate), note: mNote || null }
          : mMeta.perTonne
            ? { date: mDate, type: mType, weightKg: Math.round(Number(mWeightKg)), ratePerTonne: Number(mRate), toLocation: mToLocation.trim() || null, lorryNumber: mLorry || null, note: mNote || null }
            : { date: mDate, type: mType, amount: Number(mAmount), note: mNote || null },
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['manual-hamali-costs'] });
      qc.invalidateQueries({ queryKey: ['accounts'] });
      qc.invalidateQueries({ queryKey: ['journal-entries'] });
      toast.success('Charge recorded');
      setRecordOpen(false);
      resetRecord();
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const deleteManual = useMutation({
    mutationFn: (id: string) => api(`/manual-hamali-costs/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['manual-hamali-costs'] });
      qc.invalidateQueries({ queryKey: ['accounts'] });
      qc.invalidateQueries({ queryKey: ['journal-entries'] });
      qc.invalidateQueries({ queryKey: ['pappu-stock'] });
      toast.success('Charge removed');
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const createVerification = useMutation({
    mutationFn: (body: { asOfDate: string; periodStart: string | null; crewTotal: number; note: string | null }) =>
      api<HamaliVerification>('/hamali-verifications', { method: 'POST', body }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['hamali-verifications'] });
      toast.success('Squared off - data cross-verified with crew');
      setSquareStartDate('');
      setSquareDate('');
      setSquareNote('');
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const deleteVerification = useMutation({
    mutationFn: (id: string) => api(`/hamali-verifications/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['hamali-verifications'] });
      toast.success('Checkpoint removed');
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  // Record a crew-settlement payment. Books Dr Hamali payable (20200) / Cr Bank,
  // and shows up on the Payments page and the crew ledger.
  const payCrew = useMutation({
    mutationFn: () =>
      api<Payment>('/payments', {
        method: 'POST',
        body: {
          date: payDate,
          amount: Number(payAmount),
          type: 'HAMALI',
          partyId: teamParty?.id ?? null,
          reference: payRef || null,
          description: 'Hamali crew settlement',
        },
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['payments'] });
      qc.invalidateQueries({ queryKey: ['hamali-verifications'] });
      qc.invalidateQueries({ queryKey: ['accounts'] });
      qc.invalidateQueries({ queryKey: ['journal-entries'] });
      toast.success('Crew payment recorded');
      setPayOpen(false);
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const manualValid = mMeta.perBag
    ? Number(mBags) > 0 && Number(mRate) > 0
    : mMeta.perTonne
      ? Number(mWeightKg) > 0 && Number(mRate) > 0 && mToLocation.trim() !== ''
      : Number(mAmount) > 0;

  const isLoading = loadingPurchases || loadingSales || loadingStockTransfers || loadingShellTransfers || loadingHuskTransfers;

  // The three hamali entry arrays below are derived purely from fetched data and
  // are the heavy part of this page (saleEntries does a double flatMap + per-row
  // rate lookups). Memoize them so typing in the search box or the manual-hamali
  // record dialog doesn't rebuild every entry on each keystroke.
  const { purchaseEntries, saleEntries, transferEntries } = useMemo(() => {
  // Purchase (inward) hamali - funding split inventory/lorry, usage crew/margin.
  const purchaseEntries: HamaliEntry[] = (purchases ?? []).map((p) => {
    // Company (KNM) transport vehicles have no external lorry to recover from, so
    // the company bears the whole charge: lorry share = 0, our share = full charge.
    // Mirror the GL posting (LedgerService.postPurchaseVerification), which already
    // splits with this flag.
    const isCompanyVehicle = isVehicleExempt(p.stockIn?.lorryNumber, companyProfile?.companyVehicles);
    const s = hamaliSplit(Number(p.hamaliCharge), isCompanyVehicle);
    return {
      id: `PUR-${p.id}`,
      date: p.stockIn?.arrivalDate ?? p.createdAt,
      source: 'PURCHASE',
      label: 'Black Seed Unloading',
      partyId: p.stockIn?.purchaseOrder?.partyId ?? null,
      partyName: p.stockIn?.purchaseOrder?.party?.name ?? '-',
      lorryNumber: p.stockIn?.lorryNumber ?? null,
      reference: `Inv ${p.stockIn?.invoiceNumber ?? '-'}`,
      netWeightKg: p.netWeightKg,
      fullCharge: s.total,
      ourShare: s.inventory,
      lorryShare: s.lorry,
      crew: s.crew,
      pl: s.margin,
    };
  });

  // Sale (outward) loading hamali (rates from Settings → Hamali Rates):
  //   - Pappu: split our share / lorry share, crew / P/L margin.
  //   - Husk / Waste: 100% company-borne - shown even with no freight (lifted ex-works).
  //   - TPS / others: flat, fully off the lorry's freight.
  const customRates = (hamaliRates ?? []).filter((x) => x.isCustom);
  const rateByKey = new Map((hamaliRates ?? []).map((r) => [r.key, r]));

  const saleEntries: HamaliEntry[] = (saleOrders ?? [])
    .flatMap((o) => (o.dispatches ?? []).map((d) => ({ o, d })))
    .flatMap(({ o, d }) => {
      const base = {
        date: d.dispatchDate,
        partyId: o.buyerId,
        partyName: o.buyer?.name ?? '-',
        lorryNumber: d.vehicleNumber ?? null,
        reference: d.invoiceNumber ?? '-',
        netWeightKg: d.weightKg,
      };
      
      const entries: HamaliEntry[] = [];

      if (o.product === 'PAPPU') {
        const r = rateByKey.get('PAPPU_LOADING') || { ratePerTonne: 200, lorryPerTonne: 80, marginPerTonne: 10 };
        const lh = pappuLoadingHamali(d.weightKg, false, Number(r.ratePerTonne), Number(r.lorryPerTonne), Number(r.marginPerTonne));
        
        entries.push({ ...base, id: `SALE-${d.id}-LOAD`, source: 'SALE' as const, label: 'Pappu Loading', fullCharge: lh.total, ourShare: lh.company, lorryShare: lh.lorry, crew: lh.crew, pl: lh.margin });
        
        // Custom costs (e.g. Roasting)
        for (const c of customRates) {
           const ch = customLoadingHamali(d.weightKg, Number(c.ratePerTonne), Number(c.lorryPerTonne), Number(c.marginPerTonne));
           entries.push({ ...base, id: `SALE-${d.id}-${c.key}`, source: 'SALE' as const, label: `Pappu ${c.label}`, fullCharge: ch.total, ourShare: ch.company, lorryShare: ch.lorry, crew: ch.crew, pl: ch.margin });
        }
      } else if (o.product === 'HUSK' || o.product === 'WASTE') {
        const key = o.product === 'HUSK' ? 'HUSK_LOADING' : 'WASTE_LOADING';
        const fallback = o.product === 'HUSK' ? 333 : 150;
        const r = rateByKey.get(key) || { ratePerTonne: fallback, lorryPerTonne: 0, marginPerTonne: 0 };
        const lh = customLoadingHamali(d.weightKg, Number(r.ratePerTonne), Number(r.lorryPerTonne), Number(r.marginPerTonne));
        const label = `${o.product === 'HUSK' ? 'Husk' : 'Waste'} Loading`;
        entries.push({ ...base, id: `SALE-${d.id}-LOAD`, source: 'SALE' as const, label, fullCharge: lh.total, ourShare: lh.company, lorryShare: lh.lorry, crew: lh.crew, pl: lh.margin });
      } else if (o.product === 'TPS') {
        const r = rateByKey.get('TPS_LOADING') || { ratePerTonne: 160, lorryPerTonne: 160, marginPerTonne: 0 };
        const lh = customLoadingHamali(d.weightKg, Number(r.ratePerTonne), Number(r.lorryPerTonne), Number(r.marginPerTonne));
        entries.push({ ...base, id: `SALE-${d.id}-LOAD`, source: 'SALE' as const, label: 'TPS Loading', fullCharge: lh.total, ourShare: lh.company, lorryShare: lh.lorry, crew: lh.crew, pl: lh.margin });
      } else {
        const full = calcHamali(d.weightKg);
        entries.push({ ...base, id: `SALE-${d.id}-LOAD`, source: 'SALE' as const, label: `${o.product} Loading`, fullCharge: full, ourShare: 0, lorryShare: full, crew: full, pl: 0 });
      }
      
      return entries;
    });

  const transferEntries: HamaliEntry[] = [
    ...(stockTransfers ?? []).map((t) => {
      const fullCharge = Number(t.loadingHamali) + Number(t.unloadingHamali);
      const pl = Number(t.hamaliMargin || 0);
      return {
        id: `TX-STOCK-${t.id}`,
        date: t.transferDate || t.createdAt,
        source: 'TRANSFER' as const,
        label: 'Stock Transfer',
        partyId: null,
        partyName: 'Internal (Storage → Process)',
        lorryNumber: t.lorryNumber ?? null,
        reference: `${t.fromLocation} → ${t.toLocation}`,
        netWeightKg: t.weightKg,
        fullCharge,
        ourShare: fullCharge,
        lorryShare: 0,
        crew: fullCharge - pl,
        pl,
      };
    }),
    ...(shellTransfers ?? []).map((t) => {
      const fullCharge = Number(t.hamaliCharge);
      return {
        id: `TX-SHELL-${t.id}`,
        date: t.transferDate || t.createdAt,
        source: 'TRANSFER' as const,
        label: 'Shell Transfer',
        partyId: null,
        partyName: 'Internal (Process → Rampalli)',
        lorryNumber: t.lorryNumber ?? null,
        reference: `${t.fromLocation} → ${t.toLocation}`,
        netWeightKg: t.weightKg,
        fullCharge,
        ourShare: fullCharge,
        lorryShare: 0,
        crew: fullCharge,
        pl: 0,
      };
    }),
    ...(huskTransfers ?? []).map((t) => {
      const fullCharge = Number(t.hamaliCharge);
      return {
        id: `TX-HUSK-${t.id}`,
        date: t.transferDate || t.createdAt,
        source: 'TRANSFER' as const,
        label: 'Husk Transfer',
        partyId: null,
        partyName: 'Internal (Factory → Storage)',
        lorryNumber: t.lorryNumber ?? null,
        reference: `${t.fromLocation} → ${t.toLocation}`,
        netWeightKg: t.weightKg,
        fullCharge,
        ourShare: fullCharge,
        lorryShare: 0,
        crew: fullCharge,
        pl: 0,
      };
    }),
  ];

  return { purchaseEntries, saleEntries, transferEntries };
  }, [purchases, saleOrders, hamaliRates, companyProfile, stockTransfers, shellTransfers, huskTransfers]);

  const allHamaliEntries = useMemo(
    () => [...purchaseEntries, ...saleEntries, ...transferEntries],
    [purchaseEntries, saleEntries, transferEntries]
  );

  const chargeTypeOptions = useMemo<ComboOption[]>(() => {
    const options: ComboOption[] = [{ value: 'ALL', label: 'All charge types' }];
    const seen = new Set<string>(['ALL']);

    // Standard derived operations
    const standardDerived: { value: string; label: string; hint: string }[] = [
      { value: 'Black Seed Unloading', label: 'Black Seed Unloading', hint: 'Purchase' },
      { value: 'Pappu Loading', label: 'Pappu Loading', hint: 'Sale' },
      { value: 'Pappu Roasting', label: 'Pappu Roasting', hint: 'Sale' },
      { value: 'Husk Loading', label: 'Husk Loading', hint: 'Sale' },
      { value: 'TPS Loading', label: 'TPS Loading', hint: 'Sale' },
      { value: 'Waste Loading', label: 'Waste Loading', hint: 'Sale' },
      { value: 'Stock Transfer', label: 'Stock Transfer', hint: 'Transfer' },
      { value: 'Shell Transfer', label: 'Shell Transfer', hint: 'Transfer' },
      { value: 'Husk Transfer', label: 'Husk Transfer', hint: 'Transfer' },
    ];

    for (const item of standardDerived) {
      if (!seen.has(item.value)) {
        seen.add(item.value);
        options.push(item);
      }
    }

    // Dynamic custom rates from settings
    if (hamaliRates) {
      for (const r of hamaliRates) {
        if (r.isCustom && r.label) {
          const customLabel = `Pappu ${r.label}`;
          if (!seen.has(customLabel)) {
            seen.add(customLabel);
            options.push({ value: customLabel, label: customLabel, hint: 'Sale (Custom)' });
          }
        }
      }
    }

    // Any other dynamic labels in derived entries
    for (const e of allHamaliEntries) {
      const label = e.label || (e.source === 'SALE' ? 'Sale Loading' : e.source === 'TRANSFER' ? 'Transfer' : 'Purchase');
      if (label && !seen.has(label)) {
        seen.add(label);
        const hint = e.source === 'PURCHASE' ? 'Purchase' : e.source === 'SALE' ? 'Sale' : 'Transfer';
        options.push({ value: label, label, hint });
      }
    }

    // Manual charge categories
    for (const m of MANUAL_TYPES) {
      if (!seen.has(m.label)) {
        seen.add(m.label);
        const hint = isManualDeduction(m.value) ? 'Payout' : 'Manual';
        options.push({ value: m.label, label: m.label, hint });
      }
    }

    return options;
  }, [allHamaliEntries, hamaliRates]);

  const dayOf = (d: string) => toYMD(d);

  const q = search.trim().toLowerCase();
  const chargeNote = chargeSearch.trim().toLowerCase();

  const filtered = useMemo(() => {
    return allHamaliEntries
      .filter((e) => {
        // Purchases are supplier-side hamali, sale loading is buyer-side.
        if (partyType === 'SUPPLIER' && e.source !== 'PURCHASE') return false;
        if (partyType === 'BUYER' && e.source !== 'SALE') return false;
        if (q && !e.partyName.toLowerCase().includes(q)) return false;

        const entryLabel = e.label || (e.source === 'SALE' ? 'Sale Loading' : e.source === 'TRANSFER' ? 'Transfer' : 'Purchase');
        if (chargeFilter !== 'ALL' && entryLabel !== chargeFilter) return false;

        if (chargeNote && !(`${e.reference} ${entryLabel} ${e.partyName}`.toLowerCase().includes(chargeNote))) return false;
        const d = dayOf(e.date);
        if (startDate && d < startDate) return false;
        if (endDate && d > endDate) return false;
        return true;
      })
      .sort((a, b) => {
        const dayB = dayOf(b.date);
        const dayA = dayOf(a.date);
        if (dayB !== dayA) return dayB.localeCompare(dayA);
        return new Date(b.date).getTime() - new Date(a.date).getTime();
      });
  }, [allHamaliEntries, partyType, q, chargeFilter, chargeNote, startDate, endDate]);

  // Metrics
  const totalPl = filtered.reduce((acc, e) => acc + e.pl, 0);
  const totalTons = filtered.reduce((acc, e) => acc + e.netWeightKg, 0) / 1000;

  // Manual costs - charges accrue what we owe the crew; PAID entries settle it.
  const manualSorted = useMemo(
    () =>
      [...(manualCosts ?? [])].sort((a, b) => {
        const dayB = dayOf(b.date);
        const dayA = dayOf(a.date);
        if (dayB !== dayA) return dayB.localeCompare(dayA);
        return new Date(b.date).getTime() - new Date(a.date).getTime();
      }),
    [manualCosts]
  );

  // Rows shown in the Recorded Charges table + their own header totals honor the
  // type/search filter, party filters, and date range filters.
  const manualFiltered = useMemo(() => {
    // If party filter is active (BUYER / SUPPLIER) or party search is typed,
    // manual charges (mill crew charges without a party) should not appear
    if (partyType !== 'ALL' || q !== '') return [];

    const needle = chargeSearch.trim().toLowerCase();
    return manualSorted.filter((c) => {
      const meta = manualTypeMeta(c.type);
      const manualLabel = meta?.label;
      if (chargeFilter !== 'ALL' && manualLabel !== chargeFilter && c.type !== chargeFilter) return false;
      if (needle && !(`${c.note ?? ''} ${manualLabel ?? ''}`.toLowerCase().includes(needle))) return false;
      const d = dayOf(c.date);
      if (startDate && d < startDate) return false;
      if (endDate && d > endDate) return false;
      return true;
    });
  }, [manualSorted, chargeFilter, chargeSearch, partyType, q, startDate, endDate]);

  // Combined "Hamali Disbursements & Charges" table - derived entries and
  // manually recorded charges merged into one list, sorted by date, so the
  // page shows a single section instead of two separate tables.
  const unifiedRows: UnifiedRow[] = useMemo(() => {
    const entryRows: UnifiedRow[] = filtered.map((e) => ({
      id: e.id,
      kind: 'ENTRY' as const,
      date: e.date,
      typeLabel: e.label || (e.source === 'SALE' ? 'Sale Loading' : e.source === 'TRANSFER' ? 'Transfer' : 'Purchase'),
      badgeVariant: (e.source === 'SALE' ? 'default' : e.source === 'TRANSFER' ? 'secondary' : 'outline') as UnifiedRow['badgeVariant'],
      party: e.partyName,
      lorryOrBags: e.lorryNumber ?? '-',
      referenceOrNote: e.reference,
      netWeightKg: e.netWeightKg,
      fullCharge: e.fullCharge,
      ourShare: e.ourShare,
      lorryShare: e.lorryShare,
      amount: roundedValues[e.id] !== undefined ? roundedValues[e.id] : e.crew,
      isPaidOut: false,
      pl: e.pl,
      entry: e,
    }));
    const manualRows: UnifiedRow[] = manualFiltered.map((c) => ({
      id: `MANUAL-${c.id}`,
      kind: 'MANUAL' as const,
      date: c.date,
      typeLabel: manualTypeMeta(c.type).label,
      badgeVariant: (isManualDeduction(c.type) ? 'default' : 'outline') as UnifiedRow['badgeVariant'],
      party: '-',
      lorryOrBags: c.bags != null ? String(c.bags) : '-',
      referenceOrNote: c.type === 'PAPPU_TRANSFER'
        ? [c.toLocation ? `→ ${c.toLocation}` : null, c.lorryNumber, c.note].filter(Boolean).join(' · ') || '-'
        : (c.note ?? '-'),
      netWeightKg: c.weightKg ?? null,
      fullCharge: null,
      ourShare: null,
      lorryShare: null,
      amount: Number(c.amount),
      isPaidOut: isManualDeduction(c.type),
      pl: null,
      manual: c,
    }));
    return [...entryRows, ...manualRows].sort((a, b) => {
      const dayB = dayOf(b.date);
      const dayA = dayOf(a.date);
      if (dayB !== dayA) return dayB.localeCompare(dayA);
      return new Date(b.date).getTime() - new Date(a.date).getTime();
    });
  }, [filtered, manualFiltered, roundedValues]);

  const tableCharged = useMemo(() => {
    return unifiedRows
      .filter((r) => !r.isPaidOut)
      .reduce((s, r) => s + (view === 'company' && r.fullCharge != null ? r.fullCharge : r.amount), 0);
  }, [unifiedRows, view]);

  const tablePaid = useMemo(() => {
    return unifiedRows
      .filter((r) => r.isPaidOut)
      .reduce((s, r) => s + r.amount, 0);
  }, [unifiedRows]);

  const tableOutstanding = tableCharged - tablePaid;
  const chargeFilterActive = chargeFilter !== 'ALL' || chargeSearch.trim() !== '';

  const { page, setPage, pageSize, setPageSize, totalPages, total, pageRows: visible = [] } = usePagedRows(unifiedRows, 50);

  // --- Reconciliation checkpoints (Hamali view) ---
  // Checkpoints represent verified date ranges [from, to]. Entries within any
  // verified range are locked; unverified entries (including historical/backdated
  // windows) can be squared off in custom date windows.
  const verifAsc = useMemo(
    () => [...(verifications ?? [])].sort((a, b) => new Date(a.asOfDate).getTime() - new Date(b.asOfDate).getTime()),
    [verifications]
  );
  const verifSorted = useMemo(
    () => [...(verifications ?? [])].sort((a, b) => new Date(b.asOfDate).getTime() - new Date(a.asOfDate).getTime()),
    [verifications]
  );
  const verifiedThroughDay = verifSorted[0] ? dayOf(verifSorted[0].asOfDate) : null;

  const addDay = (day: string) => {
    const d = new Date(day + 'T00:00:00');
    d.setDate(d.getDate() + 1);
    return toYMD(d.toISOString());
  };
  const daysInclusive = (from: string, to: string) =>
    Math.max(1, Math.round((new Date(to).getTime() - new Date(from).getTime()) / 86_400_000) + 1);

  // Earliest dated crew due (for the first period's "from", when nothing precedes it).
  const allDatedCrew = useMemo(
    () => [...allHamaliEntries.map((e) => dayOf(e.date)), ...manualSorted.map((c) => dayOf(c.date))],
    [allHamaliEntries, manualSorted]
  );
  const earliestCrewDay = allDatedCrew.length ? allDatedCrew.reduce((m, d) => (d < m ? d : m)) : null;

  // Calculate explicit [from, to] interval for each verification checkpoint
  const verifiedIntervals = useMemo(() => {
    return verifAsc.map((v, i) => {
      const to = dayOf(v.asOfDate);
      const from = v.periodStart
        ? dayOf(v.periodStart)
        : i > 0
          ? addDay(dayOf(verifAsc[i - 1].asOfDate))
          : earliestCrewDay ?? to;
      return { id: v.id, from, to };
    });
  }, [verifAsc, earliestCrewDay]);

  const isVerified = (dateIso: string) => {
    const d = dayOf(dateIso);
    return verifiedIntervals.some((p) => d >= p.from && d <= p.to);
  };

  // The default period start for a NEW square-off = day after the last checkpoint, else
  // the earliest crew due (so the first period spans from the very beginning).
  const nextPeriodStart = verifiedThroughDay ? addDay(verifiedThroughDay) : earliestCrewDay;

  const currentSquareStart = squareStartDate || startDate || nextPeriodStart || '';
  const currentSquareEnd = squareDate || endDate || dayOf(new Date().toISOString());

  // Amount pending verification for the picked square-off date window: unverified crew dues
  // that fall within [currentSquareStart, currentSquareEnd].
  const inSquareWindow = (dateIso: string) => {
    const d = dayOf(dateIso);
    if (isVerified(dateIso)) return false;
    if (currentSquareStart && d < currentSquareStart) return false;
    if (currentSquareEnd && d > currentSquareEnd) return false;
    return true;
  };
  const pendingCrewFromEntries = allHamaliEntries
    .filter((e) => inSquareWindow(e.date))
    .reduce((s, e) => s + (roundedValues[e.id] !== undefined ? roundedValues[e.id] : e.crew), 0);
  const pendingCrewFromManual = manualSorted
    .filter((c) => inSquareWindow(c.date))
    .reduce((s, c) => s + (isManualDeduction(c.type) ? -Number(c.amount) : Number(c.amount)), 0);
  const pendingCrewTotal = Math.round((pendingCrewFromEntries + pendingCrewFromManual) * 100) / 100;
  const squareValid =
    Boolean(currentSquareStart && currentSquareEnd) &&
    currentSquareEnd >= currentSquareStart &&
    pendingCrewTotal > 0;

  // Crew payable across the currently filtered rows (Hamali view metric).
  const includeManualInTile = partyType === 'ALL' && q === '';
  const manualNetInWindow = manualFiltered
    .reduce((s, c) => s + (isManualDeduction(c.type) ? -Number(c.amount) : Number(c.amount)), 0);
  const totalCrew = filtered.reduce((acc, e) => acc + (roundedValues[e.id] !== undefined ? roundedValues[e.id] : e.crew), 0) + manualNetInWindow;

  // Total Hamali Charge (Company tile) - purchases/sale loading plus the
  // Recorded Charges (bag cutting, pappu net, packing, tarbal, misc) that the
  // crew is also paid for. PAID / ADVANCE entries settle or reduce a charge rather than being one,
  // so they're excluded here (unlike totalCrew, which nets them off dues).
  const manualChargedInWindow = manualFiltered
    .filter((c) => !isManualDeduction(c.type))
    .reduce((s, c) => s + Number(c.amount), 0);
  const totalHamali = filtered.reduce((acc, e) => acc + e.fullCharge, 0) + manualChargedInWindow;

  // ── Payables tab: one row per squared-off period (FIFO settled) ───────────
  // Crew-settlement payments (HAMALI) settle squared-off periods in FIFO order
  // (oldest periods settled first, excess rolls forward).
  const hamaliPayments = useMemo(() => {
    return (payments ?? []).filter((p) => p.type === 'HAMALI' || (teamParty && p.partyId === teamParty.id));
  }, [payments, teamParty]);

  const totalCrewPaid = useMemo(() => {
    return hamaliPayments.reduce((s, p) => s + Number(p.amount), 0);
  }, [hamaliPayments]);

  const payableRows: PayableRow[] = useMemo(() => {
    let unallocatedPayment = totalCrewPaid;
    return verifAsc
      .map((v, i) => {
        const to = dayOf(v.asOfDate);
        const from = v.periodStart
          ? dayOf(v.periodStart)
          : i > 0
            ? addDay(dayOf(verifAsc[i - 1].asOfDate))
            : earliestCrewDay ?? to;
        const payable = Number(v.crewTotal);
        const paid = Math.min(payable, Math.max(0, unallocatedPayment));
        unallocatedPayment = Math.max(0, unallocatedPayment - paid);
        const outstanding = Math.max(0, payable - paid);
        const status: PayableRow['status'] = paid >= payable - 0.5 ? 'PAID' : paid > 0 ? 'PARTIAL' : 'UNPAID';
        return { v, from, to, days: daysInclusive(from, to), payable, paid, outstanding, status };
      })
      .reverse(); // most-recent period first
  }, [verifAsc, earliestCrewDay, totalCrewPaid]);

  const payablesTotal = useMemo(() => payableRows.reduce((s, r) => s + r.payable, 0), [payableRows]);
  const payablesPaid = totalCrewPaid;
  const payablesOutstanding = Math.max(0, payablesTotal - payablesPaid);

  // ── Crew ledger (Ledger tab) - a party-ledger-style account statement for the
  // hamali crew. Credits are the SQUARED-OFF periods (one line per checkpoint, with
  // its date range) - NOT the individual loading/unloading rows. Debits are the
  // settlement payments. Running balance is what we still owe the crew (CR).
  const ledgerLines: (LedgerLine & { balance: number })[] = useMemo(() => {
    const lines: LedgerLine[] = [];
    // One credit per squared-off period, dated at the period-end (asOfDate).
    for (const r of payableRows) {
      lines.push({
        id: `V-${r.v.id}`,
        date: r.to,
        kind: 'DUES',
        particulars: 'Crew dues squared off',
        period: `${shortDate(r.from)} – ${shortDate(r.to)}`,
        reference: r.v.note || null,
        debit: 0,
        credit: r.payable,
      });
    }
    // One debit per crew-settlement payment.
    for (const p of hamaliPayments) {
      lines.push({
        id: `PY-${p.id}`,
        date: dayOf(p.date),
        kind: 'PAYMENT',
        particulars: 'Payment to crew',
        period: null,
        reference: p.reference || (p.description && p.description !== 'Hamali crew settlement' ? p.description : null),
        debit: Number(p.amount),
        credit: 0,
      });
    }
    lines.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime() || a.id.localeCompare(b.id));
    let running = 0;
    return lines.map((l) => { running += l.credit - l.debit; return { ...l, balance: Math.round(running * 100) / 100 }; });
  }, [payableRows, hamaliPayments]);

  const [ledgerKind, setLedgerKind] = useState<'ALL' | 'DUES' | 'PAYMENT'>('ALL');
  const [ledgerQ, setLedgerQ] = useState('');
  const [ledgerFrom, setLedgerFrom] = useState('');
  const [ledgerTo, setLedgerTo] = useState('');
  const [waDialogOpen, setWaDialogOpen] = useState(false);

  const filteredLedgerLines = useMemo(() => {
    let list = ledgerLines;
    if (ledgerKind !== 'ALL') {
      list = list.filter((l) => l.kind === ledgerKind);
    }
    if (ledgerFrom) {
      list = list.filter((l) => l.date >= ledgerFrom);
    }
    if (ledgerTo) {
      list = list.filter((l) => l.date <= ledgerTo);
    }
    const term = ledgerQ.trim().toLowerCase();
    if (term) {
      list = list.filter((l) =>
        [l.particulars, l.period, l.reference].some((f) => f?.toLowerCase().includes(term))
      );
    }
    return list;
  }, [ledgerLines, ledgerKind, ledgerFrom, ledgerTo, ledgerQ]);

  const ledgerCredit = ledgerLines.reduce((s, l) => s + l.credit, 0);
  const ledgerDebit = ledgerLines.reduce((s, l) => s + l.debit, 0);
  const ledgerBalance = Math.round((ledgerCredit - ledgerDebit) * 100) / 100;

  const ledgerFilteredDebit = filteredLedgerLines.reduce((s, l) => s + l.debit, 0);
  const ledgerFilteredCredit = filteredLedgerLines.reduce((s, l) => s + l.credit, 0);
  const ledgerOpening = filteredLedgerLines.length
    ? filteredLedgerLines[0].balance - filteredLedgerLines[0].credit + filteredLedgerLines[0].debit
    : 0;
  const ledgerClosing = filteredLedgerLines.length
    ? filteredLedgerLines[filteredLedgerLines.length - 1].balance
    : 0;
  const ledgerPeriodText = filteredLedgerLines.length
    ? `${shortDate(filteredLedgerLines[0].date)} – ${shortDate(filteredLedgerLines[filteredLedgerLines.length - 1].date)}`
    : '';

  const LEDGER_EXPORT_COLUMNS: ExportColumn<LedgerLine & { balance: number }>[] = [
    { header: 'Date', value: (l) => shortDate(l.date) },
    { header: 'Type', value: (l) => (l.kind === 'DUES' ? 'Dues' : 'Payment') },
    { header: 'Particulars', value: (l) => l.particulars },
    { header: 'Reference', value: (l) => (l.period ? `Period: ${l.period}` : (l.reference ?? '')) },
    { header: 'Debit (Paid)', value: (l) => (l.debit ? rupees(l.debit) : ''), excel: (l) => l.debit || null, numFmt: '#,##0.00', align: 'right' },
    { header: 'Credit (Dues)', value: (l) => (l.credit ? rupees(l.credit) : ''), excel: (l) => l.credit || null, numFmt: '#,##0.00', align: 'right' },
    { header: 'Balance', value: (l) => `${rupees(Math.abs(l.balance))} ${l.balance >= 0 ? 'CR' : 'DR'}`, align: 'right' },
  ];

  function openPay() {
    setPayDate(new Date().toISOString().slice(0, 10));
    setPayAmount(payablesOutstanding > 0 ? String(Math.round(payablesOutstanding)) : '');
    setPayRef('');
    setPayOpen(true);
  }

  const unifiedExportColumns: ExportColumn<UnifiedRow>[] = [
    { header: 'Date', value: (r) => shortDate(r.date) },
    { header: 'Type', value: (r) => r.typeLabel },
    { header: 'Party', value: (r) => r.party },
    { header: 'Lorry No / Bags', value: (r) => r.lorryOrBags },
    { header: 'Reference / Note', value: (r) => r.referenceOrNote },
    { header: 'Net Weight (kg)', value: (r) => r.netWeightKg ?? '', numFmt: '#,##0', align: 'right' },
    { header: 'Full Charge', value: (r) => (r.fullCharge != null ? rupees(r.fullCharge) : ''), excel: (r) => r.fullCharge ?? null, numFmt: '#,##0.00', align: 'right' },
    ...(view === 'company' ? [
      { header: 'Our Share', value: (r: UnifiedRow) => (r.ourShare != null ? rupees(r.ourShare) : ''), excel: (r: UnifiedRow) => r.ourShare ?? null, numFmt: '#,##0.00', align: 'right' as const },
      { header: 'Lorry Share', value: (r: UnifiedRow) => (r.lorryShare != null ? rupees(r.lorryShare) : ''), excel: (r: UnifiedRow) => r.lorryShare ?? null, numFmt: '#,##0.00', align: 'right' as const },
    ] : []),
    { header: 'Crew / Amount', value: (r) => `${r.isPaidOut ? '−' : ''}${rupees(r.amount)}`, excel: (r) => (r.isPaidOut ? -r.amount : r.amount), numFmt: '#,##0.00', align: 'right' },
    ...(view === 'company'
      ? [{ header: 'Company P/L', value: (r: UnifiedRow) => (r.pl != null ? rupees(r.pl) : ''), excel: (r: UnifiedRow) => r.pl ?? null, numFmt: '#,##0.00', align: 'right' as const }]
      : [{ header: 'Status', value: (r: UnifiedRow) => (isVerified(r.date) ? 'Verified' : 'Current') }]),
  ];

  // Crew dues accrued that are not yet verified (through today) - the standing
  // "not yet verified" figure, independent of the square-off date picker.
  const todayDay = new Date().toISOString().slice(0, 10);
  const sinceCheckpoint = (dateIso: string) => {
    const d = dayOf(dateIso);
    if (isVerified(dateIso)) return false;
    return d <= todayDay;
  };
  const currentPeriodCrew =
    Math.round(
      (allHamaliEntries
        .filter((e) => sinceCheckpoint(e.date))
        .reduce((s, e) => s + (roundedValues[e.id] !== undefined ? roundedValues[e.id] : e.crew), 0) +
        manualSorted
          .filter((c) => sinceCheckpoint(c.date))
          .reduce((s, c) => s + (isManualDeduction(c.type) ? -Number(c.amount) : Number(c.amount)), 0)) *
        100,
    ) / 100;

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold">Hamali Report</h1>
          <p className="text-muted-foreground">
            {view === 'company'
              ? 'Unloading & loading labor charges from purchases and outward sale freight'
              : view === 'payables'
                ? 'Squared-off crew dues - pay each verified period and track what is settled'
                : view === 'ledger'
                  ? 'Account statement for the hamali crew - squared-off dues vs settlements'
                  : 'Crew-facing view - what the hamali crew is owed, cross-verified and squared off periodically'}
          </p>
        </div>
        <div className="flex items-center gap-3">
          <Segmented
            value={view}
            onValueChange={(v) => setView(v)}
            options={[
              { label: 'Company', value: 'company' },
              { label: 'Hamali', value: 'hamali' },
              { label: 'Payables', value: 'payables' },
              { label: 'Ledger', value: 'ledger' },
            ]}
          />
          <HamaliWorkReviewButton />
          {(view === 'company' || view === 'hamali') && (
            <Button onClick={() => { resetRecord(); setRecordOpen(true); }}>
              <Plus className="h-4 w-4" /> Record
            </Button>
          )}
        </div>
      </div>

      {/* Filters Bar (only for the transaction-level Company / Hamali views) */}
      {(view === 'company' || view === 'hamali') && (
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 bg-muted/40 p-4 rounded-lg border">
        <div className="space-y-1.5">
          <Label className="text-xs font-semibold">Filter by Party Type</Label>
          <Select value={partyType} onValueChange={(v) => setPartyType(v as typeof partyType)}>
            <SelectTrigger className="bg-card">
              <SelectValue placeholder="All Parties" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="ALL">All Parties</SelectItem>
              <SelectItem value="BUYER">Buyers</SelectItem>
              <SelectItem value="SUPPLIER">Suppliers</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="search" className="text-xs font-semibold">Search Party</Label>
          <Input id="search" type="text" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search party name…" className="bg-card" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="start" className="text-xs font-semibold">From Date</Label>
          <Input id="start" type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} className="bg-card" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="end" className="text-xs font-semibold">To Date</Label>
          <Input id="end" type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} className="bg-card" />
        </div>
      </div>
      )}

      {isLoading ? (
        <div className="flex items-center justify-center h-48">
          <Loader2 className="h-8 w-8 animate-spin text-primary" />
        </div>
      ) : (
        <div className="grid gap-6">
          {/* Summary Cards (the Ledger view has its own profile header instead) */}
          {view !== 'ledger' && (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {view === 'payables' ? (
              <>
                <Card className="bg-card border shadow-sm">
                  <CardHeader className="flex flex-row items-center justify-between pb-2">
                    <CardTitle className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Total Squared-off</CardTitle>
                    <Coins className="h-4 w-4 text-primary" />
                  </CardHeader>
                  <CardContent>
                    <div className="text-2xl font-bold text-primary">{rupees(payablesTotal)}</div>
                    <p className="text-[10px] text-muted-foreground mt-1">Crew dues across {payableRows.length} verified period(s)</p>
                  </CardContent>
                </Card>
                <Card className="bg-card border shadow-sm">
                  <CardHeader className="flex flex-row items-center justify-between pb-2">
                    <CardTitle className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Paid to Crew</CardTitle>
                    <CheckCircle2 className="h-4 w-4 text-emerald-500" />
                  </CardHeader>
                  <CardContent>
                    <div className="text-2xl font-bold text-emerald-600 dark:text-emerald-400">{rupees(payablesPaid)}</div>
                    <p className="text-[10px] text-muted-foreground mt-1">Settled via crew payments</p>
                  </CardContent>
                </Card>
                <Card className="bg-card border shadow-sm">
                  <CardHeader className="flex flex-row items-center justify-between pb-2">
                    <CardTitle className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Outstanding</CardTitle>
                    <ShieldCheck className="h-4 w-4 text-amber-500" />
                  </CardHeader>
                  <CardContent>
                    <div className={`text-2xl font-bold ${payablesOutstanding > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}`}>{rupees(payablesOutstanding)}</div>
                    <p className="text-[10px] text-muted-foreground mt-1">Squared-off but not yet fully paid</p>
                  </CardContent>
                </Card>
              </>
            ) : (
            <>
            {view === 'company' ? (
              <Card className="bg-card border shadow-sm">
                <CardHeader className="flex flex-row items-center justify-between pb-2">
                  <CardTitle className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Total Hamali Charge</CardTitle>
                  <Coins className="h-4 w-4 text-primary" />
                </CardHeader>
                <CardContent>
                  <div className="text-2xl font-bold text-primary">{rupees(totalHamali)}</div>
                  <p className="text-[10px] text-muted-foreground mt-1">
                    Full charge across purchases &amp; sale loading{includeManualInTile ? ', incl. recorded charges' : ''}
                  </p>
                </CardContent>
              </Card>
            ) : (
              <Card className="bg-card border shadow-sm">
                <CardHeader className="flex flex-row items-center justify-between pb-2">
                  <CardTitle className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Crew Payable (shown)</CardTitle>
                  <Coins className="h-4 w-4 text-primary" />
                </CardHeader>
                <CardContent>
                  <div className="text-2xl font-bold text-primary">{rupees(totalCrew)}</div>
                  <p className="text-[10px] text-muted-foreground mt-1">
                    Crew share across the shown rows{includeManualInTile ? ', incl. recorded charges' : ''}
                  </p>
                </CardContent>
              </Card>
            )}
            {view === 'company' ? (
              <Card className="bg-card border shadow-sm">
                <CardHeader className="flex flex-row items-center justify-between pb-2">
                  <CardTitle className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Company P/L (Hamali Margin)</CardTitle>
                  <TrendingUp className="h-4 w-4 text-emerald-500" />
                </CardHeader>
                <CardContent>
                  <div className="text-2xl font-bold text-emerald-600 dark:text-emerald-400">{rupees(totalPl)}</div>
                  <p className="text-[10px] text-muted-foreground mt-1">Margin retained from hamali → P/L</p>
                </CardContent>
              </Card>
            ) : (
              <Card className="bg-card border shadow-sm">
                <CardHeader className="flex flex-row items-center justify-between pb-2">
                  <CardTitle className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Pending Verification</CardTitle>
                  <ShieldCheck className="h-4 w-4 text-amber-500" />
                </CardHeader>
                <CardContent>
                  <div className="text-2xl font-bold text-amber-600 dark:text-amber-400">{rupees(currentPeriodCrew)}</div>
                  <p className="text-[10px] text-muted-foreground mt-1">
                    Crew dues not yet squared off (across unverified dates)
                  </p>
                </CardContent>
              </Card>
            )}
            <Card className="bg-card border shadow-sm">
              <CardHeader className="flex flex-row items-center justify-between pb-2">
                <CardTitle className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Total Weight Handled</CardTitle>
                <Truck className="h-4 w-4 text-primary" />
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-bold">{(totalTons).toFixed(2)} tonnes</div>
                <p className="text-[10px] text-muted-foreground mt-1">Equal to {kg(totalTons * 1000)} net weight</p>
              </CardContent>
            </Card>
            </>
            )}
          </div>
          )}

          {/* Square-off / reconciliation checkpoint (Hamali view only) */}
          {view === 'hamali' && (
            <div className="rounded-lg border bg-card">
              <div className="px-5 py-4 border-b flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <ShieldCheck className="h-4 w-4 text-primary" />
                  <span className="font-semibold text-sm">Cross-verify with crew</span>
                </div>
                <div className="text-xs text-muted-foreground">
                  {verifiedThroughDay
                    ? <>Latest verified through <b className="text-emerald-600 dark:text-emerald-400">{shortDate(verifiedThroughDay)}</b></>
                    : 'Nothing verified yet'}
                </div>
              </div>
              <div className="p-5 flex flex-wrap items-end gap-4">
                <div className="space-y-1.5">
                  <Label htmlFor="square-start-date" className="text-xs font-semibold">Period from</Label>
                  <Input
                    id="square-start-date"
                    type="date"
                    value={currentSquareStart}
                    onChange={(e) => setSquareStartDate(e.target.value)}
                    className="bg-card"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="square-date" className="text-xs font-semibold">Checked &amp; verified through</Label>
                  <Input
                    id="square-date"
                    type="date"
                    value={currentSquareEnd}
                    min={currentSquareStart || undefined}
                    onChange={(e) => setSquareDate(e.target.value)}
                    className="bg-card"
                  />
                </div>
                <div className="space-y-1.5 flex-1 min-w-[180px]">
                  <Label htmlFor="square-note" className="text-xs font-semibold">Note (optional)</Label>
                  <Input id="square-note" value={squareNote} onChange={(e) => setSquareNote(e.target.value)} placeholder="e.g. verified with Ramesh, week 27" className="bg-card" />
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs font-semibold">Crew dues in this window</Label>
                  <div className="h-9 flex items-center font-bold text-primary">{rupees(pendingCrewTotal)}</div>
                </div>
                <Button
                  onClick={() => createVerification.mutate({ asOfDate: currentSquareEnd, periodStart: currentSquareStart || null, crewTotal: pendingCrewTotal, note: squareNote || null })}
                  disabled={!squareValid || createVerification.isPending}
                >
                  <CheckCircle2 className="h-4 w-4" /> {createVerification.isPending ? 'Squaring off…' : 'Square off'}
                </Button>
              </div>
            </div>
          )}

          {/* Payables tab: squared-off periods to settle + crew ledger */}
          {view === 'payables' && (
            <div className="rounded-lg border bg-card overflow-x-auto">
              <div className="px-5 py-4 border-b flex flex-wrap items-center justify-between gap-3">
                <div>
                  <span className="font-semibold text-sm">Crew Payables - Squared-off Periods</span>
                  <p className="text-[11px] text-muted-foreground mt-0.5">
                    {teamParty ? <>Settled against <b>{teamParty.name}</b> · Payments reduce balance across periods</> : 'Loading crew party…'}
                  </p>
                </div>
                <Button
                  size="sm"
                  disabled={!teamParty}
                  onClick={openPay}
                  className="gap-1.5"
                >
                  <Coins className="h-4 w-4" /> Pay Crew
                </Button>
              </div>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Period (From – To)</TableHead>
                    <TableHead>Squared-off</TableHead>
                    <TableHead className="text-right">Days</TableHead>
                    <TableHead className="text-right">Total Payable</TableHead>
                    <TableHead className="text-right">Paid</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {payableRows.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={7} className="text-center text-muted-foreground py-8">
                        No squared-off periods yet. Square off a window in the <b>Hamali</b> tab to create one.
                      </TableCell>
                    </TableRow>
                  ) : (
                    payableRows.map((r) => (
                      <TableRow key={r.v.id}>
                        <TableCell className="font-medium">{shortDate(r.from)} – {shortDate(r.to)}</TableCell>
                        <TableCell className="text-muted-foreground">{shortDate(r.v.createdAt)}</TableCell>
                        <TableCell className="text-right">{r.days}</TableCell>
                        <TableCell className="text-right font-bold text-primary">{rupees(r.payable)}</TableCell>
                        <TableCell className="text-right text-emerald-600 dark:text-emerald-400">{rupees(r.paid)}</TableCell>
                        <TableCell>
                          {r.status === 'PAID' ? (
                            <Badge className="text-[10px] gap-1 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border-emerald-500/30"><CheckCircle2 className="h-3 w-3" /> Paid</Badge>
                          ) : r.status === 'PARTIAL' ? (
                            <Badge variant="outline" className="text-[10px] border-amber-500/40 text-amber-600 dark:text-amber-400">Partial ({rupees(r.outstanding)} left)</Badge>
                          ) : (
                            <Badge variant="outline" className="text-[10px] border-rose-500/40 text-rose-600 dark:text-rose-400">Unpaid</Badge>
                          )}
                        </TableCell>
                        <TableCell className="text-right">
                          <Button
                            variant="ghost"
                            size="icon"
                            title="Undo this checkpoint (reopens the period)"
                            onClick={() => { if (confirm('Remove this checkpoint and reopen the period? Any recorded payments remain in the ledger.')) deleteVerification.mutate(r.v.id); }}
                          >
                            <Trash2 className="h-4 w-4 text-destructive" />
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </div>
          )}

          {/* Ledger tab - party-ledger-style account statement for the crew */}
          {view === 'ledger' && (
            <div className="space-y-6">
              {/* toolbar */}
              <div className="flex items-center justify-between gap-3 print:hidden">
                <div>
                  <h2 className="text-xl font-bold tracking-tight">{teamParty?.name ?? 'Hamali Team'}</h2>
                  <p className="text-xs text-muted-foreground">Account statement, squared-off dues &amp; settlement history.</p>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    disabled={!teamParty}
                    onClick={openPay}
                    className="gap-1.5"
                  >
                    <Coins className="h-4 w-4" /> Pay Crew
                  </Button>
                  <ExportButtons
                    filename={`${(teamParty?.name ?? 'Hamali_Team').replace(/\s+/g, '_')}_Ledger`}
                    title={`Hamali Crew Ledger - ${teamParty?.name ?? 'Hamali Team'}`}
                    subtitle={ledgerPeriodText}
                    columns={LEDGER_EXPORT_COLUMNS}
                    rows={filteredLedgerLines}
                    showPdf={false}
                    showPrint={false}
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    className="gap-1.5"
                    onClick={() => {
                      try {
                        const effectiveParty: Party = teamParty ?? {
                          id: 'hamali',
                          name: 'Hamali Team',
                          type: 'SUPPLIER',
                          phone: null,
                          address: null,
                          state: null,
                          gstin: null,
                          destination: null,
                          openingBalance: '0',
                          openingBalanceType: 'CR',
                          bankAccountNumber: null,
                          bankIfsc: null,
                          bankName: null,
                          commodities: [],
                          createdAt: new Date().toISOString(),
                        };
                        openPartyStatement({
                          company: companyProfile,
                          party: effectiveParty,
                          summary: {
                            totalDebit: ledgerFilteredDebit,
                            totalCredit: ledgerFilteredCredit,
                            balance: Math.abs(ledgerClosing),
                            balanceType: ledgerClosing >= 0 ? 'CR' : 'DR',
                            totalBusiness: ledgerFilteredCredit,
                            purchaseTotal: ledgerFilteredCredit,
                            saleTotal: 0,
                            paidTotal: ledgerFilteredDebit,
                            receivedTotal: 0,
                            setOffTotal: 0,
                            transactionCount: filteredLedgerLines.length,
                            lastTxnDate: filteredLedgerLines.length ? filteredLedgerLines[filteredLedgerLines.length - 1].date : null,
                            pendingCount: 0,
                          },
                          transactions: filteredLedgerLines.map((l) => ({
                            id: l.id,
                            partyId: teamParty?.id ?? 'hamali',
                            date: l.date,
                            kind: (l.credit > 0 ? 'PURCHASE' : 'PAYMENT') as LedgerKind,
                            particulars: l.particulars,
                            invoiceNumber: null,
                            vehicleNumber: null,
                            utr: l.reference ?? null,
                            reference: l.period ? `Period: ${l.period}` : (l.reference ?? null),
                            weightKg: null,
                            ratePerKg: null,
                            debit: l.debit,
                            credit: l.credit,
                            runningBalance: -l.balance,
                            product: null,
                            transferredDate: l.date,
                            status: 'VERIFIED' as const,
                          })),
                          filterNote: ledgerKind === 'ALL' ? undefined : (ledgerKind === 'DUES' ? 'Crew dues only' : 'Payments only'),
                          fromDate: ledgerFrom || undefined,
                          toDate: ledgerTo || undefined,
                        });
                      } catch (e) {
                        toast.error(e instanceof Error ? e.message : 'Could not open the statement.');
                      }
                    }}
                  >
                    <FileText className="h-4 w-4" /> Statement (PDF)
                  </Button>
                  <Button
                    size="sm"
                    className="gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-medium shadow-sm"
                    onClick={() => setWaDialogOpen(true)}
                  >
                    <WhatsAppIcon className="h-4 w-4 fill-white" /> WhatsApp Ledger
                  </Button>
                </div>
              </div>

              {/* Profile header (name / contact / bank) - mirrors the Party Ledger */}
              <div className="rounded-xl border bg-gradient-to-br from-primary/5 via-card to-card overflow-hidden">
                <div className="p-6 flex flex-col lg:flex-row lg:items-start gap-6">
                  <div className="flex items-start gap-4 flex-1">
                    <div className="h-14 w-14 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0">
                      <Users className="h-7 w-7" />
                    </div>
                    <div className="space-y-2">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h2 className="text-2xl font-bold tracking-tight">{teamParty?.name ?? 'Hamali Team'}</h2>
                        <Badge variant="outline" className="font-medium">Hamali Team</Badge>
                      </div>
                      <div className="flex flex-wrap gap-x-6 gap-y-1.5 text-sm text-muted-foreground">
                        {teamParty?.phone && (
                          <span className="inline-flex items-center gap-1.5">
                            <Phone className="h-3.5 w-3.5" /> {teamParty.phone}
                          </span>
                        )}
                        {!teamParty?.phone && <span className="italic">Add phone &amp; bank details in Parties</span>}
                      </div>
                    </div>
                  </div>
                  <div className="lg:w-80 shrink-0 rounded-lg border bg-background/60 p-4 space-y-2.5">
                    <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      <Landmark className="h-3.5 w-3.5" /> Bank Details
                    </div>
                    {teamParty?.bankAccountNumber || teamParty?.bankName || teamParty?.bankIfsc ? (
                      <div className="space-y-1.5 text-sm">
                        {teamParty?.bankName && <Info label="Bank" value={teamParty.bankName} />}
                        {teamParty?.bankAccountNumber && <Info label="A/C No" value={teamParty.bankAccountNumber} mono copy />}
                        {teamParty?.bankIfsc && <Info label="IFSC" value={teamParty.bankIfsc} mono copy />}
                      </div>
                    ) : (
                      <p className="text-sm text-muted-foreground italic">No bank details on file.</p>
                    )}
                  </div>
                </div>
              </div>

              {/* KPI cards - 4 cards matching Party Ledger */}
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                <KpiCard
                  icon={TrendingDown}
                  label="Payable (we owe)"
                  value={ledgerBalance > 0 ? rupees(ledgerBalance) : 'Settled'}
                  sub={ledgerBalance > 0 ? 'CR' : undefined}
                  tone={ledgerBalance === 0 ? 'neutral' : ledgerBalance > 0 ? 'rose' : 'emerald'}
                  hint="Owed by us to the crew"
                />
                <KpiCard
                  icon={Scale}
                  label="Total Dues Squared Off"
                  value={rupees(ledgerCredit)}
                  tone="neutral"
                  hint={`${payableRows.length} verified period(s)`}
                />
                <KpiCard
                  icon={Wallet}
                  label="Total Paid to Crew"
                  value={rupees(ledgerDebit)}
                  tone="neutral"
                  hint={`${hamaliPayments.length} settlement payment(s)`}
                />
                <KpiCard
                  icon={ShieldCheck}
                  label="Pending Verification"
                  value={rupees(currentPeriodCrew)}
                  tone={currentPeriodCrew > 0 ? 'amber' : 'neutral'}
                  hint="Dues not yet squared off"
                />
              </div>

              {/* filters strip - matching Party Ledger */}
              <div className="flex flex-col lg:flex-row gap-3 print:hidden">
                <div className="inline-flex rounded-lg border bg-card p-1 self-start">
                  {LEDGER_KIND_FILTERS.map((f) => (
                    <button
                      key={f.value}
                      onClick={() => setLedgerKind(f.value)}
                      className={`px-3 py-1.5 text-sm rounded-md font-medium transition-colors ${
                        ledgerKind === f.value
                          ? 'bg-primary text-primary-foreground'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
                <div className="relative flex-1">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                  <Input
                    value={ledgerQ}
                    onChange={(e) => setLedgerQ(e.target.value)}
                    placeholder="Search particulars, period, reference, UTR…"
                    className="pl-9"
                  />
                </div>
                <div className="flex items-center gap-2">
                  <Input
                    type="date"
                    value={ledgerFrom}
                    onChange={(e) => setLedgerFrom(e.target.value)}
                    className="w-40"
                    title="From date"
                  />
                  <span className="text-muted-foreground text-sm">–</span>
                  <Input
                    type="date"
                    value={ledgerTo}
                    onChange={(e) => setLedgerTo(e.target.value)}
                    className="w-40"
                    title="To date"
                  />
                </div>
              </div>

              {/* Account statement */}
              <div className="rounded-xl border bg-card shadow-sm overflow-hidden">
                {/* statement header band */}
                <div className="px-5 py-4 border-b bg-gradient-to-r from-primary/[0.07] via-card to-card flex items-end justify-between gap-4 flex-wrap">
                  <div>
                    <div className="flex items-center gap-2">
                      <ReceiptText className="h-4 w-4 text-primary" />
                      <span className="font-semibold tracking-tight">Account Statement</span>
                    </div>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      {ledgerPeriodText
                        ? `${teamParty?.name ?? 'Hamali Team'} · ${ledgerPeriodText}`
                        : (teamParty?.name ?? 'Hamali Team')}
                    </p>
                  </div>
                  <div className="text-right">
                    <div className="text-[11px] uppercase tracking-wider text-muted-foreground font-semibold">Closing Balance</div>
                    <div className={`text-lg font-bold tabular-nums ${ledgerClosing === 0 ? '' : ledgerClosing > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
                      {ledgerClosing === 0 ? 'Settled' : <>{rupees(Math.abs(ledgerClosing))} <span className="text-xs font-semibold">{ledgerClosing >= 0 ? 'CR' : 'DR'}</span></>}
                    </div>
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow className="hover:bg-transparent">
                        <TableHead className="w-28">Date</TableHead>
                        <TableHead className="min-w-[260px]">Particulars</TableHead>
                        <TableHead>Reference</TableHead>
                        <TableHead className="text-right border-l border-border/60 bg-secondary">Debit</TableHead>
                        <TableHead className="text-right bg-secondary">Credit</TableHead>
                        <TableHead className="text-right border-l border-border/60 bg-secondary">Balance</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {filteredLedgerLines.length === 0 ? (
                        <TableRow>
                          <TableCell colSpan={6} className="h-28 text-center text-muted-foreground">
                            No transactions match the selected filters.
                          </TableCell>
                        </TableRow>
                      ) : (
                        <>
                          {/* opening balance */}
                          <TableRow className="bg-muted/30 hover:bg-muted/30">
                            <TableCell className="text-xs text-muted-foreground whitespace-nowrap">
                              {ledgerFrom ? shortDate(ledgerFrom) : shortDate(filteredLedgerLines[0].date)}
                            </TableCell>
                            <TableCell className="text-xs font-medium text-muted-foreground italic" colSpan={2}>
                              Opening Balance
                            </TableCell>
                            <TableCell className="text-right border-l border-border/60 bg-muted/20 text-xs tabular-nums font-medium">
                              {ledgerOpening < 0 ? rupees(Math.abs(ledgerOpening)) : ''}
                            </TableCell>
                            <TableCell className="text-right bg-muted/20 text-xs tabular-nums font-medium">
                              {ledgerOpening > 0 ? rupees(ledgerOpening) : ''}
                            </TableCell>
                            <TableCell className="text-right border-l border-border/60 bg-muted/20">
                              <BalanceCell value={ledgerOpening} muted />
                            </TableCell>
                          </TableRow>

                          {filteredLedgerLines.map((l, i) => (
                            <TableRow key={l.id} className={i % 2 === 1 ? 'bg-muted/[0.18]' : undefined}>
                              <TableCell className="align-top text-sm whitespace-nowrap text-muted-foreground">
                                {shortDate(l.date)}
                              </TableCell>
                              <TableCell className="align-top">
                                <div className="flex items-center gap-2">
                                  {l.kind === 'DUES' ? (
                                    <Badge variant="outline" className="text-[10px] font-semibold bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/20">
                                      Dues
                                    </Badge>
                                  ) : (
                                    <Badge variant="outline" className="text-[10px] font-semibold bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/20">
                                      Payment
                                    </Badge>
                                  )}
                                </div>
                                <div className="text-[13px] text-foreground/90 mt-1.5 leading-snug whitespace-normal">
                                  {l.particulars}
                                </div>
                                {l.period && (
                                  <div className="text-[11px] text-muted-foreground mt-0.5">
                                    Period: {l.period}
                                  </div>
                                )}
                              </TableCell>
                              <TableCell className="align-top">
                                {l.period || l.reference ? (
                                  <div className="space-y-0.5">
                                    {l.period && (
                                      <div className="flex items-baseline gap-1.5 text-[11px]">
                                        <span className="text-muted-foreground w-10 shrink-0">Period</span>
                                        <span className="font-mono text-foreground/80 break-all">{l.period}</span>
                                      </div>
                                    )}
                                    {l.reference && (
                                      <div className="flex items-baseline gap-1.5 text-[11px]">
                                        <span className="text-muted-foreground w-7 shrink-0">Ref</span>
                                        <span className="font-mono text-foreground/80 break-all">{l.reference}</span>
                                      </div>
                                    )}
                                    <div className="flex items-baseline gap-1.5 text-[11px]">
                                      <span className="text-muted-foreground w-7 shrink-0">Dt</span>
                                      <span className="text-muted-foreground">{shortDate(l.date)}</span>
                                    </div>
                                  </div>
                                ) : (
                                  <span className="text-muted-foreground text-xs">-</span>
                                )}
                              </TableCell>
                              <TableCell className="align-top text-right tabular-nums border-l border-border/60">
                                {l.debit > 0 ? <span className="font-semibold text-foreground">{rupees(l.debit)}</span> : <span className="text-muted-foreground/50">-</span>}
                              </TableCell>
                              <TableCell className="align-top text-right tabular-nums">
                                {l.credit > 0 ? <span className="font-semibold text-foreground">{rupees(l.credit)}</span> : <span className="text-muted-foreground/50">-</span>}
                              </TableCell>
                              <TableCell className="align-top text-right border-l border-border/60">
                                <BalanceCell value={l.balance} />
                              </TableCell>
                            </TableRow>
                          ))}

                          {/* closing balance */}
                          <TableRow className="bg-primary/[0.06] hover:bg-primary/[0.06] border-t-2 border-border">
                            <TableCell className="text-xs text-muted-foreground whitespace-nowrap font-medium">
                              {ledgerTo ? shortDate(ledgerTo) : shortDate(filteredLedgerLines[filteredLedgerLines.length - 1].date)}
                            </TableCell>
                            <TableCell className="text-sm font-semibold" colSpan={2}>
                              Closing Balance
                            </TableCell>
                            <TableCell className="text-right border-l border-border/60 font-semibold tabular-nums">
                              {ledgerFilteredDebit > 0 ? rupees(ledgerFilteredDebit) : ''}
                            </TableCell>
                            <TableCell className="text-right font-semibold tabular-nums">
                              {ledgerFilteredCredit > 0 ? rupees(ledgerFilteredCredit) : ''}
                            </TableCell>
                            <TableCell className="text-right border-l border-border/60">
                              <BalanceCell value={ledgerClosing} />
                            </TableCell>
                          </TableRow>
                        </>
                      )}
                    </TableBody>
                  </Table>
                </div>

                {filteredLedgerLines.length > 0 && (
                  <div className="grid grid-cols-3 divide-x divide-border border-t bg-muted/20 text-center">
                    <SummaryStat label="Total Debit (Paid)" value={rupees(ledgerFilteredDebit)} />
                    <SummaryStat label="Total Credit (Dues)" value={rupees(ledgerFilteredCredit)} />
                    <SummaryStat
                      label="Net Balance"
                      value={ledgerClosing === 0 ? 'Settled' : `${rupees(Math.abs(ledgerClosing))} ${ledgerClosing >= 0 ? 'CR' : 'DR'}`}
                      tone={ledgerClosing === 0 ? undefined : ledgerClosing > 0 ? 'rose' : 'emerald'}
                    />
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Hamali Disbursements & Charges - combined into one table so derived
              entries (purchase/sale/transfer) and manually recorded charges
              (bag cutting, pappu net, misc, paid) live in a single section. */}
          {(view === 'company' || view === 'hamali') && (
          <div className="rounded-lg border bg-card overflow-x-auto">
            <div className="px-5 py-4 border-b flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-sm">Hamali Disbursements &amp; Charges</span>
                <Combobox
                  className="h-9 w-60"
                  ariaLabel="Filter by charge type"
                  placeholder="All charge types"
                  searchPlaceholder="Search charge type…"
                  value={chargeFilter}
                  onChange={(v) => setChargeFilter(v)}
                  options={chargeTypeOptions}
                />
                <Input
                  className="h-9 w-44"
                  placeholder="Search note…"
                  value={chargeSearch}
                  onChange={(e) => setChargeSearch(e.target.value)}
                />
                {chargeFilterActive && (
                  <Button variant="ghost" size="sm" className="h-9" onClick={() => { setChargeFilter('ALL'); setChargeSearch(''); }}>Clear</Button>
                )}
              </div>
              <div className="flex items-center gap-4">
                <div className="flex gap-4 text-xs">
                  <span className="text-muted-foreground">Charged: <b className="text-primary">{rupees(tableCharged)}</b></span>
                  <span className="text-muted-foreground">Paid: <b className="text-emerald-600 dark:text-emerald-400">{rupees(tablePaid)}</b></span>
                  <span className="text-muted-foreground">Outstanding: <b className={tableOutstanding > 0 ? 'text-rose-600 dark:text-rose-400' : ''}>{rupees(tableOutstanding)}</b></span>
                </div>
                <ExportButtons
                  filename={`Hamali_Report_${view === 'company' ? 'Company' : 'Crew'}`}
                  title={`Hamali Report (${view === 'company' ? 'Company' : 'Crew'})`}
                  subtitle={`${unifiedRows.length} entry(s)`}
                  columns={unifiedExportColumns}
                  rows={unifiedRows}
                />
              </div>
            </div>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Date</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Party</TableHead>
                  <TableHead>Lorry No / Bags</TableHead>
                  <TableHead>Reference / Note</TableHead>
                  <TableHead className="text-right">Net Weight (kg)</TableHead>
                  <TableHead className="text-right">Full Charge</TableHead>
                  {view === 'company' && <TableHead className="text-right">Our Share</TableHead>}
                  {view === 'company' && <TableHead className="text-right">Lorry Share</TableHead>}
                  <TableHead className="text-right">Crew / Amount</TableHead>
                  {view === 'hamali' && <TableHead className="text-right min-w-[210px]">Rounded Off</TableHead>}
                  {view === 'company' && <TableHead className="text-right">Company P/L</TableHead>}
                  {view === 'hamali' && <TableHead>Status</TableHead>}
                  <TableHead className="w-12" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {unifiedRows.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={13} className="text-center text-muted-foreground py-8">
                      No hamali transactions or charges match selected filters.
                    </TableCell>
                  </TableRow>
                ) : (
                  visible.map((r) => (
                    <TableRow key={r.id} className={view === 'hamali' && isVerified(r.date) ? 'bg-muted/20' : undefined}>
                      <TableCell>{shortDate(r.date)}</TableCell>
                      <TableCell>
                        <Badge variant={r.badgeVariant} className="text-[10px]">{r.typeLabel}</Badge>
                      </TableCell>
                      <TableCell className="font-semibold">{r.party}</TableCell>
                      <TableCell>{r.lorryOrBags}</TableCell>
                      <TableCell className="text-xs">{r.referenceOrNote}</TableCell>
                      <TableCell className="text-right font-medium">{r.netWeightKg != null ? kg(r.netWeightKg) : '-'}</TableCell>
                      <TableCell className="text-right font-bold text-primary">{r.fullCharge != null ? rupees(r.fullCharge) : '-'}</TableCell>
                      {view === 'company' && <TableCell className="text-right font-semibold text-amber-600">{r.ourShare != null ? rupees(r.ourShare) : '-'}</TableCell>}
                      {view === 'company' && <TableCell className="text-right text-muted-foreground">{r.lorryShare != null ? rupees(r.lorryShare) : '-'}</TableCell>}
                      <TableCell className={`text-right font-bold ${r.isPaidOut ? 'text-emerald-600 dark:text-emerald-400' : ''}`}>
                        {r.isPaidOut ? '−' : ''}{rupees(r.amount)}
                      </TableCell>
                      {view === 'hamali' && (
                        <TableCell className="text-right">
                          {r.kind === 'ENTRY' && r.entry ? (
                            <div className="flex items-center justify-end gap-1.5">
                              <Input
                                type="number"
                                step="1"
                                className="w-28 h-8 text-right font-semibold text-xs bg-card"
                                placeholder={rupees(r.entry.crew)}
                                value={roundedValues[r.entry.id] !== undefined ? roundedValues[r.entry.id] : ''}
                                onChange={(evt) => {
                                  const valStr = evt.target.value;
                                  const entryId = r.entry!.id;
                                  if (valStr === '') {
                                    deleteRoundedValueMutation.mutate(entryId);
                                  } else {
                                    const parsedNum = Number(valStr);
                                    if (!isNaN(parsedNum)) {
                                      saveRoundedValueMutation.mutate({ id: entryId, amount: parsedNum });
                                    }
                                  }
                                }}
                              />
                              <Popover>
                                <PopoverTrigger asChild>
                                  <Button variant="outline" size="sm" className="h-8 px-2 text-xs gap-1 shrink-0">
                                    <Calculator className="h-3.5 w-3.5 text-primary" />
                                    Round Off
                                  </Button>
                                </PopoverTrigger>
                                <PopoverContent className="w-64 p-3" align="end">
                                  <div className="text-xs font-semibold mb-2 text-muted-foreground flex items-center justify-between border-b pb-1.5">
                                    <span>Round Off Options</span>
                                    <span className="font-mono text-[11px] text-primary">{rupees(r.entry.crew)}</span>
                                  </div>
                                  <div className="space-y-1">
                                    {getRoundOptions(r.entry.crew).map((opt) => (
                                      <PopoverClose asChild key={opt.label}>
                                        <Button
                                          variant="ghost"
                                          size="sm"
                                          className="w-full justify-between h-8 text-xs font-normal hover:bg-primary/10"
                                          onClick={() => {
                                            const entryId = r.entry!.id;
                                            saveRoundedValueMutation.mutate({ id: entryId, amount: opt.value });
                                          }}
                                        >
                                          <span className="font-semibold text-primary">{rupees(opt.value)}</span>
                                          <span className="text-[10px] text-muted-foreground">{opt.label}</span>
                                        </Button>
                                      </PopoverClose>
                                    ))}
                                    {roundedValues[r.entry.id] !== undefined && (
                                      <PopoverClose asChild>
                                        <Button
                                          variant="ghost"
                                          size="sm"
                                          className="w-full justify-center h-7 text-[11px] text-destructive hover:text-destructive hover:bg-destructive/10 border-t mt-1 pt-1"
                                          onClick={() => {
                                            const entryId = r.entry!.id;
                                            deleteRoundedValueMutation.mutate(entryId);
                                          }}
                                        >
                                          <RotateCcw className="h-3 w-3 mr-1" /> Reset to Original ({rupees(r.entry.crew)})
                                        </Button>
                                      </PopoverClose>
                                    )}
                                  </div>
                                </PopoverContent>
                              </Popover>
                            </div>
                          ) : (
                            <span className="text-muted-foreground">-</span>
                          )}
                        </TableCell>
                      )}
                      {view === 'company' && <TableCell className="text-right font-semibold text-emerald-600 dark:text-emerald-400">{r.pl != null ? rupees(r.pl) : '-'}</TableCell>}
                      {view === 'hamali' && (
                        <TableCell>
                          {isVerified(r.date) ? (
                            <Badge variant="secondary" className="text-[10px] gap-1"><Lock className="h-3 w-3" /> Verified</Badge>
                          ) : (
                            <Badge variant="outline" className="text-[10px]">Current</Badge>
                          )}
                        </TableCell>
                      )}
                      <TableCell className="text-right">
                        {r.kind === 'MANUAL' && r.manual && (
                          <Button
                            variant="ghost"
                            size="icon"
                            onClick={() => { if (confirm('Remove this charge and reverse its ledger posting?')) deleteManual.mutate(r.manual!.id); }}
                          >
                            <Trash2 className="h-4 w-4 text-destructive" />
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
            <PaginationBar page={page} setPage={setPage} pageSize={pageSize} setPageSize={setPageSize} totalPages={totalPages} total={total} />
          </div>
          )}
        </div>
      )}

      <Dialog open={recordOpen} onOpenChange={setRecordOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Record Hamali Charge</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-2">
                <Label htmlFor="m-date">Date</Label>
                <Input id="m-date" type="date" value={mDate} onChange={(e) => setMDate(e.target.value)} />
              </div>
              <div className="space-y-2">
                <Label>Charge Type</Label>
                <Select value={mType} onValueChange={(v) => onTypeChange(v as ManualHamaliType)}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {MANUAL_TYPES.filter((m) => !m.recordElsewhere && !m.legacy).map((m) => (
                      <SelectItem key={m.value} value={m.value}>{m.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            {mMeta.perBag ? (
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-2">
                  <Label htmlFor="m-bags">No. of Bags</Label>
                  <Input id="m-bags" type="number" min="0" value={mBags} onChange={(e) => setMBags(e.target.value)} placeholder="e.g. 200" />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="m-rate">Rate / Bag (₹)</Label>
                  <Input id="m-rate" type="number" step="0.01" value={mRate} onChange={(e) => setMRate(e.target.value)} />
                </div>
              </div>
            ) : mMeta.perTonne ? (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-2">
                    <Label htmlFor="m-weight">Weight (kg)</Label>
                    <Input id="m-weight" type="number" min="0" value={mWeightKg} onChange={(e) => setMWeightKg(e.target.value)} placeholder="e.g. 25000" />
                    {Number(mWeightKg) > 0 && (
                      <p className="text-xs text-muted-foreground">{(Number(mWeightKg) / 1000).toFixed(3)} t</p>
                    )}
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="m-rate">Rate / Tonne (₹)</Label>
                    <Input id="m-rate" type="number" step="0.01" value={mRate} onChange={(e) => setMRate(e.target.value)} />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-2">
                    <Label htmlFor="m-loc">Storage (destination)</Label>
                    <Input id="m-loc" list="hamali-pappu-storages" value={mToLocation} onChange={(e) => setMToLocation(e.target.value)} placeholder="Pick or type" />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="m-lorry">Lorry No.</Label>
                    <Input id="m-lorry" value={mLorry} onChange={(e) => setMLorry(e.target.value)} placeholder="Optional" />
                  </div>
                </div>
                <datalist id="hamali-pappu-storages">
                  {PAPPU_STORAGES.map((s) => <option key={s} value={s} />)}
                </datalist>
                <p className="text-[11px] text-muted-foreground">
                  This records the Pappu move from the mill (RVP) to storage — it also shows up on <b>Stock → Pappu Stock</b> as stock-in, so record each transfer in one place only.
                </p>
              </>
            ) : (
              <div className="space-y-2">
                <Label htmlFor="m-amount">Amount (₹)</Label>
                <Input id="m-amount" type="number" step="0.01" value={mAmount} onChange={(e) => setMAmount(e.target.value)} placeholder="e.g. 1500" />
              </div>
            )}

            <div className="space-y-2">
              <Label htmlFor="m-note">Note</Label>
              <Input id="m-note" value={mNote} onChange={(e) => setMNote(e.target.value)} placeholder="Optional (place, vehicle, remark…)" />
            </div>

            <div className="rounded-md bg-muted/50 px-3 py-2 text-sm flex items-center justify-between">
              <span className="text-muted-foreground">Total</span>
              <span className="font-bold text-primary">{rupees(mComputed)}</span>
            </div>

            <DialogFooter>
              <Button onClick={() => createManual.mutate()} disabled={!manualValid || createManual.isPending}>
                {createManual.isPending ? 'Saving…' : 'Record Charge'}
              </Button>
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>

      {/* Pay Hamali Crew Dialog */}
      <Dialog open={payOpen} onOpenChange={setPayOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Pay Hamali Crew</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="rounded-md bg-muted/50 px-3.5 py-2.5 text-sm space-y-1.5 border">
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">Crew Party</span>
                <span className="font-semibold text-foreground">{teamParty?.name ?? 'Hamali Team'}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">Total Squared-off Dues</span>
                <span className="font-medium">{rupees(payablesTotal)}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">Total Paid to Date</span>
                <span className="font-medium text-emerald-600 dark:text-emerald-400">{rupees(payablesPaid)}</span>
              </div>
              <div className="flex items-center justify-between border-t pt-1.5">
                <span className="text-muted-foreground font-medium">Outstanding Balance</span>
                <span className={`font-bold ${payablesOutstanding > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
                  {payablesOutstanding > 0 ? rupees(payablesOutstanding) : 'Settled'}
                </span>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-2">
                <Label htmlFor="pay-date">Payment Date</Label>
                <Input id="pay-date" type="date" value={payDate} onChange={(e) => setPayDate(e.target.value)} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="pay-amount">Amount (₹)</Label>
                <Input id="pay-amount" type="number" step="1" min="0" value={payAmount} onChange={(e) => setPayAmount(e.target.value)} placeholder="e.g. 5000" />
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="pay-ref">Reference (UTR / Cheque / Cash)</Label>
              <Input id="pay-ref" value={payRef} onChange={(e) => setPayRef(e.target.value)} placeholder="Optional" />
            </div>
            <p className="text-[11px] text-muted-foreground">
              Records a payment to <b>{teamParty?.name ?? 'the hamali crew'}</b> and posts Dr crew payable (20200) / Cr bank (10400). It settles dues in FIFO order and appears on the Payments page and crew ledger.
            </p>

            <DialogFooter>
              <Button
                onClick={() => payCrew.mutate()}
                disabled={!teamParty || !(Number(payAmount) > 0) || payCrew.isPending}
              >
                {payCrew.isPending ? 'Recording…' : `Pay ${rupees(Number(payAmount) || 0)}`}
              </Button>
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>

      <SendHamaliLedgerWhatsAppDialog
        open={waDialogOpen}
        onOpenChange={setWaDialogOpen}
        party={teamParty}
        initialFrom={ledgerFrom}
        initialTo={ledgerTo}
        ledgerLines={ledgerLines}
        company={companyProfile}
      />
    </div>
  );
}

/* =================================================== WhatsApp Send Dialog */

function SendHamaliLedgerWhatsAppDialog({
  open,
  onOpenChange,
  party,
  initialFrom,
  initialTo,
  ledgerLines,
  company,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  party: Party | null | undefined;
  initialFrom: string;
  initialTo: string;
  ledgerLines: (LedgerLine & { balance: number })[];
  company: CompanyProfile | null | undefined;
}) {
  const [fromDate, setFromDate] = useState(initialFrom);
  const [toDate, setToDate] = useState(initialTo || new Date().toISOString().slice(0, 10));
  const [phone, setPhone] = useState(party?.phone || party?.phone2 || '');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (open) {
      setFromDate(initialFrom);
      setToDate(initialTo || new Date().toISOString().slice(0, 10));
      setPhone(party?.phone || party?.phone2 || '');
    }
  }, [open, initialFrom, initialTo, party]);

  const periodLines = useMemo(() => {
    let t = ledgerLines;
    if (fromDate) t = t.filter((x) => x.date >= fromDate);
    if (toDate) t = t.filter((x) => x.date <= toDate);
    return t;
  }, [ledgerLines, fromDate, toDate]);

  const opening = periodLines.length ? periodLines[0].balance - (periodLines[0].credit - periodLines[0].debit) : 0;
  const closing = periodLines.length ? periodLines[periodLines.length - 1].balance : 0;
  const totalDebit = periodLines.reduce((s, x) => s + x.debit, 0);
  const totalCredit = periodLines.reduce((s, x) => s + x.credit, 0);

  const teamName = party?.name || 'Hamali Team';

  const handleSendApi = async () => {
    if (!party?.id) {
      toast.error('Crew party not loaded');
      return;
    }
    if (!phone.trim()) {
      toast.error('Please enter a valid phone number');
      return;
    }
    setLoading(true);
    try {
      const res = await api<{ ok: boolean; message: string; summaryText: string; transactionCount: number }>(
        `/whatsapp/parties/${party.id}/send-ledger`,
        {
          method: 'POST',
          body: { fromDate, toDate, phone: phone.trim() },
        }
      );
      if (!res.ok) {
        toast.error(res.message || 'WhatsApp send failed');
        return;
      }
      toast.success(res.message || 'Hamali ledger statement sent!');
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to send WhatsApp message');
    } finally {
      setLoading(false);
    }
  };

  const handleOpenWhatsAppWeb = () => {
    const rawNumber = phone.trim() || party?.phone || party?.phone2 || '';
    let num = rawNumber.replace(/\D/g, '');
    if (num.length === 10) num = `91${num}`;

    const fromStr = fromDate || (periodLines.length ? periodLines[0].date : 'Start');
    const toStr = toDate || (periodLines.length ? periodLines[periodLines.length - 1].date : 'Today');

    const msg = `*ACCOUNT STATEMENT - ${teamName.toUpperCase()}*\nPeriod: ${fromStr} to ${toStr}\nOpening Bal: ₹${Math.abs(opening).toLocaleString('en-IN')} ${opening >= 0 ? 'Cr' : 'Dr'}\nTotal Debits (Paid): ₹${totalDebit.toLocaleString('en-IN')}\nTotal Credits (Dues): ₹${totalCredit.toLocaleString('en-IN')}\n*Closing Bal: ₹${Math.abs(closing).toLocaleString('en-IN')} ${closing >= 0 ? 'Cr' : 'Dr'}*\n\nThank you,\n*${company?.name || 'RVP INDUSTRIES'}*`;

    window.open(`https://wa.me/${num}?text=${encodeURIComponent(msg)}`, '_blank');
  };

  const handleOpenPdf = () => {
    const effectiveParty: Party = party ?? {
      id: 'hamali',
      name: teamName,
      type: 'SUPPLIER',
      phone: null,
      address: null,
      state: null,
      gstin: null,
      destination: null,
      openingBalance: '0',
      openingBalanceType: 'CR',
      bankAccountNumber: null,
      bankIfsc: null,
      bankName: null,
      commodities: [],
      createdAt: new Date().toISOString(),
    };
    openPartyStatement({
      company,
      party: effectiveParty,
      summary: {
        totalDebit,
        totalCredit,
        balance: Math.abs(closing),
        balanceType: closing >= 0 ? 'CR' : 'DR',
        totalBusiness: totalCredit,
        purchaseTotal: totalCredit,
        saleTotal: 0,
        paidTotal: totalDebit,
        receivedTotal: 0,
        setOffTotal: 0,
        transactionCount: periodLines.length,
        lastTxnDate: periodLines.length ? periodLines[periodLines.length - 1].date : null,
        pendingCount: 0,
      },
      transactions: periodLines.map((l) => ({
        id: l.id,
        partyId: party?.id ?? 'hamali',
        date: l.date,
        kind: (l.credit > 0 ? 'PURCHASE' : 'PAYMENT') as LedgerKind,
        particulars: l.particulars,
        invoiceNumber: null,
        vehicleNumber: null,
        utr: l.reference ?? null,
        reference: l.period ? `Period: ${l.period}` : (l.reference ?? null),
        weightKg: null,
        ratePerKg: null,
        debit: l.debit,
        credit: l.credit,
        runningBalance: -l.balance,
        product: null,
        transferredDate: l.date,
        status: 'VERIFIED' as const,
      })),
      fromDate: fromDate || undefined,
      toDate: toDate || undefined,
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-emerald-600">
            <WhatsAppIcon className="h-5 w-5 fill-emerald-600" />
            Send Hamali Ledger via WhatsApp
          </DialogTitle>
        </DialogHeader>

        <div className="space-y-4 py-2">
          <div className="rounded-lg border bg-muted/30 p-3 space-y-1">
            <div className="font-semibold text-sm">{teamName}</div>
            <div className="text-xs text-muted-foreground">Select period and confirm recipient phone number below.</div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-muted-foreground">From Date</label>
              <Input type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-muted-foreground">To Date</label>
              <Input type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} />
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-muted-foreground">Recipient WhatsApp Mobile</label>
            <Input
              type="text"
              placeholder="e.g. 9876543210"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
            />
          </div>

          {/* Statement Summary Preview */}
          <div className="rounded-lg border bg-emerald-500/5 p-3 space-y-2 text-xs">
            <div className="font-semibold text-emerald-700 dark:text-emerald-400 uppercase tracking-wider text-[11px]">
              Statement Summary ({periodLines.length} entries)
            </div>
            <div className="grid grid-cols-2 gap-2 text-muted-foreground">
              <div>Opening: <span className="font-medium text-foreground">₹{Math.abs(opening).toLocaleString('en-IN')} {opening >= 0 ? 'Cr' : 'Dr'}</span></div>
              <div>Closing: <span className="font-bold text-foreground">₹{Math.abs(closing).toLocaleString('en-IN')} {closing >= 0 ? 'Cr' : 'Dr'}</span></div>
              <div>Debits (Paid): <span className="font-medium text-foreground">₹{totalDebit.toLocaleString('en-IN')}</span></div>
              <div>Credits (Dues): <span className="font-medium text-foreground">₹{totalCredit.toLocaleString('en-IN')}</span></div>
            </div>
          </div>

          <div className="flex flex-col gap-2 pt-2">
            <Button
              onClick={handleSendApi}
              disabled={loading}
              className="w-full gap-2 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold"
            >
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <WhatsAppIcon className="h-4 w-4 fill-white" />}
              Send Statement PDF on WhatsApp
            </Button>
            <p className="text-[11px] text-muted-foreground text-center -mt-0.5">
              Attaches the full statement for this period as a PDF.
            </p>
            <div className="grid grid-cols-2 gap-2">
              <Button variant="outline" size="sm" onClick={handleOpenWhatsAppWeb} className="gap-1.5">
                <WhatsAppIcon className="h-3.5 w-3.5 fill-emerald-600" /> WhatsApp Web
              </Button>
              <Button variant="outline" size="sm" onClick={handleOpenPdf} className="gap-1.5">
                <FileText className="h-3.5 w-3.5" /> View/Print PDF
              </Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

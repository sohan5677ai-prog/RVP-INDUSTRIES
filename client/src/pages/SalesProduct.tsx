import { useId, Fragment, useEffect, useMemo, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import { Truck, PackageCheck, Upload, Loader2, FileText, Printer, ScrollText, ChevronRight, ShoppingCart, CalendarClock, IndianRupee, Undo2, TrendingUp, TrendingDown, Mail, Pencil, Eye, CheckCheck, AlertTriangle, Clock, Scale } from 'lucide-react';
import { WhatsAppIcon } from '@/components/icons/WhatsAppIcon';
import { api, getErrorMessage } from '@/lib/api';
import type { SaleOrder, SaleStatus, SaleProduct, SaleDispatch, Party, Broker, Transport, CompanyProfile, ProductTaxInfo, LorryConfirmation, InternalWeightRecord, PappuStockResponse } from '@/lib/types';
import { rupees, shortDate, toTonnes } from '@/lib/format';
import {
  saleCloseToleranceKg,
  DEFAULT_SALE_CLOSE_TOLERANCE_PCT,
  DEFAULT_SALE_CLOSE_TOLERANCE_BYPRODUCT_PCT,
} from '@/lib/calc';
import { findCompanyVehicle, clean10DigitPhone } from '@/lib/calc';
import { settledByDispatch, isDispatchPaid, saleDisplayStatus, dispatchShortage, SALE_STATUS_VARIANT, saleStatusLabel, type SaleDisplayStatus } from '@/lib/saleStatus';
import { shortageGst, shortageWithGst, saleTds } from '@/lib/receiptCalc';
import { invalidateReceiptQueries } from '@/lib/receiptCache';
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from '@/components/ui/table';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { FieldCaption, Label } from '@/components/ui/label';
import { PageHeader } from '@/components/PageHeader';
import { Segmented } from '@/components/ui/segmented';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Combobox } from '@/components/ui/combobox';
import { ExportButtons } from '@/components/ExportButtons';
import type { ExportColumn } from '@/lib/export';
import { cn } from '@/lib/utils';
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from '@/components/ui/dialog';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { PaginationBar } from '@/components/ui/pagination-bar';
import { InvoiceDocument, InvoiceStyles, parseInvoiceLayout } from '@/components/InvoiceDocument';
import { usePagedRows } from '@/lib/usePagedRows';
import { useWeighbridgeMatch } from '@/lib/useWeighbridgeMatch';
import ScaleCaptureButton from '@/components/ScaleCaptureButton';
import { BuyerGstGuard } from '@/components/BuyerGstGuard';
import { NativeSelect } from '@/components/ui/native-select';
import { Textarea } from '@/components/ui/textarea';

const GST_RATE = 0.05;
const round2 = (n: number) => Math.round(n * 100) / 100;
const BYPRODUCT_STORAGES = ['PGR COLD', 'Murugan', 'KNM Multi'] as const;

/** Per-order pappu profit/loss, from the date-aware seed allocation (server). */
interface PappuMargin {
  orderId: string;
  committedPappuKg: number;
  ratePerKg: number;
  revenue: number;
  freight: number;
  freightPerKg: number;
  seedKg: number;
  seedCost: number;
  seedWacPerKg: number;
  seedCostPerPappuKg: number;
  netRealization: number;
  margin: number;
  marginPerKg: number;
  marginPct: number;
  seedBands: { price: number; seedKg: number; cost: number }[];
  /** Pappu already dispatched as XS (excess out) - drew no seed. */
  excessOutKg: number;
  /** Committed pappu with no black seed behind it; drives the XS dispatch gate. */
  unbackedPappuKg: number;
}

const PRODUCT_META: Record<SaleProduct, { title: string; noun: string }> = {
  PAPPU: { title: 'Pappu Sales', noun: 'Pappu' },
  HUSK: { title: 'Husk Sales', noun: 'Husk' },
  WASTE: { title: 'Tamarind Waste Sales', noun: 'Tamarind Waste' },
  TPS: { title: 'TPS (Brokens) Sales', noun: 'TPS (Brokens)' },
  SHELL: { title: 'Tamarind Shell Sales', noun: 'Tamarind Shell' },
  PRECLEANER_DUST: { title: 'Pre Cleaner Dust Sales', noun: 'Pre Cleaner Dust' },
  NALLA_POKKULU: { title: 'Nalla Pokkulu Sales', noun: 'Nalla Pokkulu' },
  NALLA_CHINTAPANDU: { title: 'Nalla Chintapandu Sales', noun: 'Nalla Chintapandu' },
};

const statusVariant: Record<SaleStatus, 'soft' | 'warning' | 'success' | 'outline'> = {
  PENDING: 'warning',
  PARTIAL: 'outline',
  DISPATCHED: 'soft',
  DELIVERED: 'success',
};

const STATUS_FILTERS: ('ALL' | SaleDisplayStatus)[] = ['ALL', 'PENDING', 'DISPATCHED', 'DELIVERED', 'PAID'];
const NO_BROKER = '__none__';

/**
 * Per-recipient outcome of a dispatch WhatsApp send (buyer / broker / driver).
 * `na` means the leg didn't apply at all - e.g. no broker on the order. `error`
 * carries why a leg was skipped/failed (missing phone, template not approved).
 */
type WhatsAppLegResult = {
  status: 'sent' | 'skipped' | 'failed' | 'na';
  error: string | null;
};

type DispatchWhatsAppResult = {
  ok: boolean;
  party: WhatsAppLegResult;
  broker: WhatsAppLegResult;
  driver: WhatsAppLegResult;
  internal?: WhatsAppLegResult; // optional: a server not yet redeployed omits it
};

/**
 * One toast covering every leg. Each is sent independently server-side, so `ok`
 * alone would hide a driver leg that was skipped for a missing phone - name each
 * applicable leg, with the reason for any that didn't land.
 * Shared by the manual WhatsApp button and the auto-send after IRN + EWB.
 */
function notifyWhatsAppResult(r: DispatchWhatsAppResult) {
  const legs = ([['Buyer', r.party], ['Broker', r.broker], ['Driver', r.driver], ['Internal', r.internal ?? { status: 'na', error: null }]] as const)
    .filter(([, l]) => l.status !== 'na');
  const summary = legs.map(([name, l]) => `${name} ${l.status}`).join(' · ');
  const reasons = legs
    .filter(([, l]) => l.error)
    .map(([name, l]) => `${name}: ${l.error}`)
    .join('\n');
  const statuses = legs.map(([, l]) => l.status);
  const notify = !r.ok || statuses.includes('failed')
    ? toast.error
    : statuses.includes('skipped')
      ? toast.warning
      : toast.success;
  notify(`WhatsApp - ${summary}`, reasons ? { description: reasons } : undefined);
}

const titleCase = (s: string) => s.charAt(0) + s.slice(1).toLowerCase();

/** Due date = deliveredDate + dueDays. Null until both are known. */
function dueDateIso(deliveredDate: string | null | undefined, dueDays: number | null | undefined): string | null {
  if (!deliveredDate || dueDays == null) return null;
  const d = new Date(deliveredDate);
  d.setDate(d.getDate() + dueDays);
  return d.toISOString();
}

function isDueSoon(iso: string | null): boolean {
  if (!iso) return false;
  const diff = (new Date(iso).getTime() - Date.now()) / 86400000;
  return diff >= 0 && diff <= 7;
}

function isOverdue(iso: string | null): boolean {
  if (!iso) return false;
  return new Date(iso).getTime() < Date.now();
}

/** Dispatched (sum of shipments) - falls back to summing if the server field is absent. */
function dispatchedKgOf(o: SaleOrder): number {
  if (o.dispatchedKg != null) return o.dispatchedKg;
  return (o.dispatches ?? []).reduce((s, d) => s + d.weightKg, 0);
}
/** Still to ship. A closed order has no balance left, whatever the arithmetic says. */
function remainingKgOf(o: SaleOrder): number {
  if (o.closedAt) return 0;
  if (o.remainingKg != null) return o.remainingKg;
  return Math.max(0, o.tonnageKg - dispatchedKgOf(o));
}

/** The unshipped gap on a closed order - 0 while it is still open. */
function shortKgOf(o: SaleOrder): number {
  if (!o.closedAt) return 0;
  if (o.shortKg != null) return o.shortKg;
  return Math.max(0, o.tonnageKg - dispatchedKgOf(o));
}


export default function SalesProduct({ product, hideHeader }: { product: SaleProduct; hideHeader?: boolean }) {
  const fieldId = useId();
  const meta = PRODUCT_META[product];
  const navigate = useNavigate();
  const qc = useQueryClient();

  const hasBroker = !['WASTE', 'TPS', 'SHELL', 'PRECLEANER_DUST', 'NALLA_POKKULU', 'NALLA_CHINTAPANDU'].includes(product);
  const isPappu = product === 'PAPPU';
  // Byproducts only (not Pappu/TPS): these get moved between locations via
  // StockTransfer/ShellTransfer/HuskTransfer, so a shipment can be sold either
  // straight off the factory or out of one of those transferred lots.
  // Pappu too: lorries lifted from a storage draw down Stock → Pappu Stock.
  const offerFromTransfer = product !== 'TPS';
  // Order row: ⌄ Date · Shipments · Party · [Broker] · Destination · Ordered ·
  // Dispatched · Remaining · Price · Status · Actions. Per-shipment detail lives
  // in the expandable panel.
  const colCount = 10 + (hasBroker ? 1 : 0);

  const [statusFilter, setStatusFilter] = useState<'ALL' | SaleDisplayStatus>('ALL');
  const [brokerFilter, setBrokerFilter] = useState<string>('ALL');
  const [partyFilter, setPartyFilter] = useState<string>('ALL');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const toggleRow = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  const { data: orders, isLoading: loadingOrders } = useQuery({
    queryKey: ['sale-orders', product],
    queryFn: () => api<SaleOrder[]>(`/sale-orders?product=${product}&all=true`),
  });
  const { data: parties, isLoading: loadingParties } = useQuery({ queryKey: ['parties'], queryFn: () => api<Party[]>('/parties') });
  const { data: brokers, isLoading: loadingBrokers } = useQuery({ queryKey: ['brokers'], queryFn: () => api<Broker[]>('/brokers') });
  const { data: transportsList } = useQuery({ queryKey: ['transports'], queryFn: () => api<Transport[]>('/transports') });

  // Per-order profit/loss margin (Pappu only), keyed by order id.
  const { data: margins } = useQuery({
    queryKey: ['pappu-margins'],
    queryFn: () => api<PappuMargin[]>('/inventory/pappu-margins'),
    enabled: isPappu,
  });
  const marginById = useMemo(() => new Map((margins ?? []).map((m) => [m.orderId, m])), [margins]);

  // Cleared amount per shipment (from its embedded buyer receipts and credit notes) → drives the
  // Paid vs Mark Paid action on each delivered dispatch.
  const settled = useMemo(
    () =>
      settledByDispatch(
        (orders ?? []).flatMap((o) => o.dispatches ?? []).flatMap((d) => d.receipts ?? []),
        (orders ?? []).flatMap((o) => o.dispatches ?? []).flatMap((d) => d.creditNotes ?? []),
      ),
    [orders],
  );

  const visible = useMemo(() => (orders ?? []).filter((o) => {
    if (statusFilter !== 'ALL' && saleDisplayStatus(o, settled) !== statusFilter) return false;
    if (brokerFilter !== 'ALL') {
      if (brokerFilter === NO_BROKER && o.brokerId) return false;
      if (brokerFilter !== NO_BROKER && o.brokerId !== brokerFilter) return false;
    }
    if (partyFilter !== 'ALL' && o.buyerId !== partyFilter) return false;
    const d = o.saleDate.slice(0, 10);
    if (fromDate && d < fromDate) return false;
    if (toDate && d > toDate) return false;
    return true;
  }), [orders, settled, statusFilter, brokerFilter, partyFilter, fromDate, toDate]);

  const isLoading = loadingOrders || loadingParties || loadingBrokers;

  // ── Dispatch dialog ────────────────────────────────────────────────────────
  const [dispatchOrder, setDispatchOrder] = useState<SaleOrder | null>(null);
  const [kataFile, setKataFile] = useState<File | null>(null);
  const [vehicleNumber, setVehicleNumber] = useState('');
  const [driverName, setDriverName] = useState('');
  const [driverPhone, setDriverPhone] = useState('');
  // The WhatsApp booking this lorry number matched, once one is found.
  const [matchedBooking, setMatchedBooking] = useState<LorryConfirmation | null>(null);
  const [dispatchTonnes, setDispatchTonnes] = useState('');
  const [internalWeightTonnes, setInternalWeightTonnes] = useState('');
  const [dispatchDate, setDispatchDate] = useState(new Date().toISOString().slice(0, 10));
  const [extractingKata, setExtractingKata] = useState(false);
  const [selectedTransportId, setSelectedTransportId] = useState<string>('');
  const [transportProvider, setTransportProvider] = useState<string>('SURYA');
  const [customRetention, setCustomRetention] = useState('');
  // Set the moment the user picks a transport by hand. The agency auto-resolved
  // off the lorry's WhatsApp booking must never overwrite a deliberate choice -
  // the office knows when a lorry has been swapped between agencies.
  const [transportTouched, setTransportTouched] = useState(false);
  // Tonnes of the current lorry declared as XS (excess out). Blank until the
  // user opts in; pre-filled with the shortfall so the common case is one click.
  const [excessOutTonnes, setExcessOutTonnes] = useState('');
  // "This is the final lorry" - closes the order despite an unshipped balance.
  const [finalDispatch, setFinalDispatch] = useState(false);
  // Byproducts only: this lorry is being sold out of transferred stock rather
  // than straight off the factory. Pure reporting tag.
  const [fromTransfer, setFromTransfer] = useState(false);
  const [transferMode, setTransferMode] = useState<'ALL' | 'SPLIT'>('ALL');
  const [transferTonnes, setTransferTonnes] = useState('');
  const [transferLocation, setTransferLocation] = useState<string>('PGR COLD');
  // Pappu storages = the usual three plus any other name used on Stock → Pappu Stock.
  const { data: pappuStock } = useQuery({
    queryKey: ['pappu-stock'],
    queryFn: () => api<PappuStockResponse>('/pappu-stock'),
    enabled: isPappu,
    staleTime: 60 * 1000,
  });
  const storageOptions: readonly string[] = isPappu
    ? [...new Set([...BYPRODUCT_STORAGES, ...(pappuStock?.transfers ?? []).map((t) => t.toLocation).filter((l) => l !== 'Unassigned')])]
    : BYPRODUCT_STORAGES;

  const { data: linkedKataTicket, isFetching: isMatchingKata } = useWeighbridgeMatch({
    date: dispatchOrder ? dispatchDate : undefined,
    partyName: dispatchOrder?.buyer?.name,
    vehicleNumber: dispatchOrder ? vehicleNumber : undefined,
  });

  useEffect(() => {
    if (linkedKataTicket?.status === 'COMPLETED' && linkedKataTicket.netWeightKg) {
      setDispatchTonnes(String(linkedKataTicket.netWeightKg / 1000));
    }
  }, [linkedKataTicket]);

  const cleanVehicleNumber = vehicleNumber.trim();
  const { data: matchedInternalRecord } = useQuery<InternalWeightRecord | null>({
    queryKey: ['internal-weight-match', cleanVehicleNumber, dispatchOrder?.buyer?.name],
    queryFn: () => api<InternalWeightRecord | null>(
      `/weighbridge/internal-weight/match?vehicleNumber=${encodeURIComponent(cleanVehicleNumber)}`
      + (dispatchOrder?.buyer?.name ? `&partyName=${encodeURIComponent(dispatchOrder.buyer.name)}` : ''),
    ),
    enabled: Boolean(isPappu && cleanVehicleNumber.length >= 4),
    staleTime: 10_000,
  });

  useEffect(() => {
    if (matchedInternalRecord?.weightKg) {
      setInternalWeightTonnes((matchedInternalRecord.weightKg / 1000).toFixed(3));
    }
  }, [matchedInternalRecord]);

  const dispatchRemaining = dispatchOrder ? remainingKgOf(dispatchOrder) : 0;
  const dispatchTonnesNum = Number(dispatchTonnes) || 0;
  const dispatchOverflow = dispatchOrder ? Math.round(dispatchTonnesNum * 1000) > dispatchRemaining : false;

  // Default internal weight (tonnes) applying moisture gain reduction if PAPPU
  const internalWeightDefaultTonnes = useMemo(() => {
    if (!isPappu) return 0;
    const wKg = Math.round(dispatchTonnesNum * 1000);
    if (wKg <= 0) return 0;
    if (wKg >= 35000) return (wKg - 250) / 1000;
    if (wKg >= 30000) return (wKg - 200) / 1000;
    if (wKg >= 25000) return (wKg - 150) / 1000;
    if (wKg >= 15000) return (wKg - 50) / 1000;
    return wKg / 1000;
  }, [dispatchTonnesNum, isPappu]);

  // Pappu with no black seed behind it. Available pappu is derived (remaining
  // seed × 60%), so this can be > 0 while the surplus physically exists in the
  // godown - the user asserts that with the XS tick rather than us guessing.
  // Mirrors the server gate in dispatchSaleOrder: only the tonnage beyond the
  // seed-backed headroom needs the tick, so a lorry that fits inside what seed
  // covers goes out unchallenged even on a partially-short order.
  const dispatchBackedHeadroomKg = useMemo(() => {
    if (!isPappu || !dispatchOrder) return Infinity;
    const m = marginById.get(dispatchOrder.id);
    if (!m || m.unbackedPappuKg <= 0) return Infinity;
    const backedKg = Math.max(0, m.committedPappuKg - m.unbackedPappuKg);
    const seedBackedOutKg = (dispatchOrder.dispatches ?? []).reduce(
      (s, d) => s + d.weightKg - Math.min(Math.max(d.excessOutKg ?? 0, 0), d.weightKg),
      0,
    );
    return Math.max(0, backedKg - seedBackedOutKg);
  }, [isPappu, dispatchOrder, marginById]);

  // How much of THIS lorry has no seed behind it - the minimum that must be
  // declared XS. Mirrors the server gate in dispatchSaleOrder.
  const dispatchShortfallKg = Number.isFinite(dispatchBackedHeadroomKg)
    ? Math.max(0, Math.round(dispatchTonnesNum * 1000) - dispatchBackedHeadroomKg)
    : 0;
  const needsExcessOut = dispatchShortfallKg > 0;
  const excessOutKg = Math.round((Number(excessOutTonnes) || 0) * 1000);

  const transferTonnesNum = Number(transferTonnes) || 0;
  const isSplitTransfer = offerFromTransfer && fromTransfer && transferMode === 'SPLIT';
  const invalidSplitTransfer =
    isSplitTransfer &&
    (transferTonnesNum <= 0 ||
      (dispatchTonnesNum > 0 && transferTonnesNum >= dispatchTonnesNum));
  const rvpMillTonnes = Math.max(0, dispatchTonnesNum - transferTonnesNum);

  const dispatchBlocked =
    (needsExcessOut && excessOutKg < dispatchShortfallKg) || invalidSplitTransfer;

  /** Put a transport into the dispatch form (select, code and retention). */
  function applyTransport(t: Transport) {
    setSelectedTransportId(t.id);
    setTransportProvider(t.code || t.name);
    setCustomRetention(String(Number(t.defaultRetention || 0)));
  }

  /**
   * Which agency a lorry belongs to, from the WhatsApp booking that announced
   * it. The booking carries no transport id - what it carries is the number the
   * message came FROM, which is the transporter's own WhatsApp, so the agency
   * is resolved on that phone (either of the two the directory holds), and on
   * the agency name where a lookup gave one instead.
   */
  function findTransportByPhone(phone: string | null | undefined): Transport | null {
    const want = clean10DigitPhone(phone);
    if (want.length < 10) return null;
    return (
      (transportsList ?? []).find(
        (t) => clean10DigitPhone(t.phone) === want || clean10DigitPhone(t.phone2) === want
      ) ?? null
    );
  }

  function findTransportByName(name: string | null | undefined): Transport | null {
    const want = (name || '').trim().toLowerCase();
    if (!want) return null;
    const list = transportsList ?? [];
    return (
      list.find((t) => t.name.trim().toLowerCase() === want) ??
      list.find((t) => (t.code || '').trim().toLowerCase() === want) ??
      list.find((t) => t.name.toLowerCase().includes(want) || want.includes(t.name.toLowerCase())) ??
      null
    );
  }

  /**
   * Fill the driver in from the lorry's WhatsApp booking as the number is typed.
   *
   * The transporter messages the lorry, driver and phone the day before it
   * loads; the register holds that WAITING. Re-typing the driver off the phone
   * at dispatch time is exactly the step this removes - so the lookup runs on
   * the number alone, debounced, and only fills fields the user has left blank
   * (anything typed by hand wins, since the office may know better than the
   * message did).
   */
  useEffect(() => {
    if (!dispatchOrder) return;
    const key = vehicleNumber.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (key.length < 6) {
      setMatchedBooking(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      api<LorryConfirmation | null>(`/whatsapp/transport-confirmations/lookup?lorryNumber=${encodeURIComponent(key)}`)
        .then((booking) => {
          if (cancelled) return;
          setMatchedBooking(booking);
          if (booking) {
            if (booking.driverName) setDriverName((cur) => cur.trim() || booking.driverName!);
            if (booking.driverPhone) setDriverPhone((cur) => cur.trim() || clean10DigitPhone(booking.driverPhone));
            // The agency that sent the booking, unless the user has already
            // picked one by hand. The dialog opens on a Surya default, so this
            // is replacing a guess, not a decision.
            const agency =
              (booking.transportId
                ? (transportsList ?? []).find((t) => t.id === booking.transportId)
                : null) ??
              findTransportByName(booking.transportName) ??
              findTransportByPhone(booking.fromPhone);
            if (agency && !transportTouched) applyTransport(agency);
          } else {
            // Fallback: If no active waiting confirmation, check past dispatches, tickets, or used bookings via contact-info
            api<{
              driverName?: string | null;
              driverPhone?: string | null;
              transporterName?: string | null;
              transporterPhone?: string | null;
              source?: string | null;
            }>(`/whatsapp/lorry/contact-info?lorryNumber=${encodeURIComponent(key)}`)
              .then((info) => {
                if (cancelled || !info) return;
                if (info.driverName) setDriverName((cur) => cur.trim() || info.driverName!);
                if (info.driverPhone) setDriverPhone((cur) => cur.trim() || clean10DigitPhone(info.driverPhone));
                // Same agency fill from the wider lookup: a KNM lorry, a
                // single-owner fleet, or simply the agency this lorry last ran
                // a dispatch under.
                const agency =
                  findTransportByName(info.transporterName) ?? findTransportByPhone(info.transporterPhone);
                if (agency && !transportTouched) applyTransport(agency);
              })
              .catch(() => {});
          }
        })
        // A miss is normal and a failed lookup must never block a dispatch, so
        // there is nothing to report here - the fields simply stay as typed.
        .catch(() => { if (!cancelled) setMatchedBooking(null); });
    }, 400);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [vehicleNumber, dispatchOrder, transportsList, transportTouched]);

  function openDispatch(o: SaleOrder) {
    setDispatchOrder(o);
    setKataFile(null);
    setVehicleNumber('');
    setDriverName('');
    setDriverPhone('');
    setMatchedBooking(null);
    setDispatchTonnes(String(remainingKgOf(o) / 1000));
    setInternalWeightTonnes('');
    setDispatchDate(new Date().toISOString().slice(0, 10));
    setTransportTouched(false);
    const defaultTransport = (transportsList ?? []).find((t) => t.code === 'SURYA' || t.name.toLowerCase().includes('surya')) || (transportsList ?? [])[0];
    if (defaultTransport) {
      setSelectedTransportId(defaultTransport.id);
      setTransportProvider(defaultTransport.code || defaultTransport.name);
      setCustomRetention(String(Number(defaultTransport.defaultRetention || 0)));
    } else {
      setSelectedTransportId('');
      setTransportProvider('SURYA');
      setCustomRetention('3000');
    }
    setExcessOutTonnes(''); // never sticky - each XS claim must be deliberate
    setFinalDispatch(false); // closing an order short must be deliberate too
    setFromTransfer(false); // never sticky - each dispatch must say so explicitly
    setTransferMode('ALL');
    setTransferTonnes('');
    setTransferLocation('PGR COLD');
  }

  async function extractKata(file: File) {
    setExtractingKata(true);
    try {
      const fd = new FormData();
      fd.append('document', file);
      fd.append('kind', 'kata');
      const data = await api<{ invoiceNumber: string | null; vehicleNumber: string | null; tonnageKg: number | null }>(
        '/sale-orders/extract', { method: 'POST', body: fd, multipart: true }
      );
      if (data.vehicleNumber) setVehicleNumber(data.vehicleNumber);
      if (data.tonnageKg) setDispatchTonnes(String(data.tonnageKg / 1000));
      toast.success('Read kata slip - fields pre-filled');
    } catch (e) {
      toast.error(getErrorMessage(e));
    } finally {
      setExtractingKata(false);
    }
  }

  const dispatchMutation = useMutation({
    mutationFn: () => {
      const fd = new FormData();
      if (kataFile) fd.append('kata', kataFile);
      fd.append('vehicleNumber', vehicleNumber);
      if (driverName) fd.append('driverName', driverName);
      if (driverPhone) fd.append('driverPhone', driverPhone);
      fd.append('tonnageKg', String(Math.round((Number(dispatchTonnes) || 0) * 1000)));
      if (isPappu) {
        const internalWeightNum = Number(internalWeightTonnes);
        if (internalWeightTonnes.trim() !== '' && !isNaN(internalWeightNum) && internalWeightNum > 0) {
          fd.append('internalWeightKg', String(Math.round(internalWeightNum * 1000)));
        }
      }
      if (dispatchDate) fd.append('dispatchDate', new Date(dispatchDate).toISOString());
      if (selectedTransportId) fd.append('transportId', selectedTransportId);
      fd.append('transportProvider', transportProvider);
      if (customRetention.trim() !== '') fd.append('customRetention', customRetention);
      if (excessOutKg > 0) fd.append('excessOutKg', String(excessOutKg));
      if (finalDispatch) fd.append('finalDispatch', 'true');
      if (offerFromTransfer && fromTransfer) {
        fd.append('fromTransfer', 'true');
        if (transferMode === 'SPLIT') {
          const splitKg = Math.round((Number(transferTonnes) || 0) * 1000);
          if (splitKg > 0) fd.append('transferWeightKg', String(splitKg));
        } else {
          const totalKg = Math.round((Number(dispatchTonnes) || 0) * 1000);
          if (totalKg > 0) fd.append('transferWeightKg', String(totalKg));
        }
        if (transferLocation) fd.append('transferLocation', transferLocation);
      }
      return api(`/sale-orders/${dispatchOrder!.id}/dispatch`, { method: 'POST', body: fd, multipart: true });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['sale-orders'] });
      qc.invalidateQueries({ queryKey: ['black-seed-stock'] });
      qc.invalidateQueries({ queryKey: ['pappu-margins'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
      qc.invalidateQueries({ queryKey: ['internal-weight-match'] });
      qc.invalidateQueries({ queryKey: ['internal-weights'] });
      qc.invalidateQueries({ queryKey: ['husk-transfers'] });
      qc.invalidateQueries({ queryKey: ['shell-transfers'] });
      qc.invalidateQueries({ queryKey: ['pappu-stock'] });
      toast.success('Dispatched - raise the invoice when ready');
      setDispatchOrder(null);
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  // ── Undo dispatch (mistaken dispatch) ───────────────────────────────────────
  const [undoTarget, setUndoTarget] = useState<{ dispatch: SaleDispatch; order: SaleOrder } | null>(null);

  /**
   * A shipment can be undone while it's DISPATCHED or DELIVERED (delivery adds no
   * postings of its own) - but not once it's paid or carries an active IRN / EWB.
   * Returns why the undo is blocked, or null when it's allowed. The button stays
   * visible either way (disabled + tooltip), so a mistaken dispatch never looks
   * un-fixable - the tooltip names the one thing to reverse first.
   */
  function undoBlockedReason(d: SaleDispatch, o: SaleOrder): string | null {
    if (d.status !== 'DISPATCHED' && d.status !== 'DELIVERED') {
      return 'Only a dispatched or delivered shipment can be undone.';
    }
    if (d.irn && d.irnStatus !== 'CANCELLED') {
      return 'Cancel the E-Invoice (IRN) before undoing this dispatch.';
    }
    if (d.ewbNumber && d.ewbStatus !== 'CANCELLED') {
      return 'Cancel the E-Way Bill before undoing this dispatch.';
    }
    if (isDispatchPaid(d, Number(o.ratePerKg), settled)) {
      return 'This shipment is paid - undo the receipt on Sale Dues before undoing this dispatch.';
    }
    return null;
  }

  const undoMutation = useMutation({
    mutationFn: () => api(`/sale-dispatches/${undoTarget!.dispatch.id}/undo`, { method: 'POST' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['sale-orders'] });
      qc.invalidateQueries({ queryKey: ['black-seed-stock'] });
      qc.invalidateQueries({ queryKey: ['pappu-margins'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
      qc.invalidateQueries({ queryKey: ['internal-weight-match'] });
      qc.invalidateQueries({ queryKey: ['internal-weights'] });
      qc.invalidateQueries({ queryKey: ['husk-transfers'] });
      qc.invalidateQueries({ queryKey: ['shell-transfers'] });
      qc.invalidateQueries({ queryKey: ['pappu-stock'] });
      toast.success('Dispatch undone - stock and ledger reversed');
      setUndoTarget(null);
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  // ── Raise Invoice (per dispatch) ────────────────────────────────────────────
  const [invoiceDispatch, setInvoiceDispatch] = useState<{ dispatch: SaleDispatch; order: SaleOrder } | null>(null);
  // Un-Registered Sale: generates a "URS/01/26-27" number instead of the regular
  // registered "RVP/01/26-27" series.
  const [invoiceUnregistered, setInvoiceUnregistered] = useState(false);
  const [invoiceActionLoading, setInvoiceActionLoading] = useState<'normal' | 'irn' | 'both' | null>(null);
  // What the server says the E-Way Bill's approx distance will be: 'loading'
  // while it works it out, 'none' when it couldn't.
  type DistanceHint = { distance: number | null; source: string | null; detail: string | null };
  const [distanceHint, setDistanceHint] = useState<DistanceHint | 'loading' | 'none'>('none');

  function openInvoice(dispatch: SaleDispatch, order: SaleOrder) {
    setInvoiceUnregistered(false);
    setInvoicePreview(false);
    setInvoiceDispatch({ dispatch, order });
    prefillDistance(dispatch.id);
  }

  // ── Invoice preview (Tally-style: see the bill before the number is taken) ──
  const [invoicePreview, setInvoicePreview] = useState(false);

  // The invoice page needs the letterhead + HSN/GST master, same as the printed view.
  // Letterhead + HSN/GST master for the invoice view; also the sale-order close
  // tolerance the dispatch dialog needs, so it loads for that dialog too.
  const { data: company } = useQuery({
    queryKey: ['company'],
    queryFn: () => api<CompanyProfile>('/settings/company'),
    enabled: invoicePreview || !!dispatchOrder,
  });

  /**
   * Fill the driver in from the KNM vehicle directory (Settings > Company) as
   * the lorry number is typed.
   *
   * Own lorries carry the same driver trip after trip, so the office should not
   * be retyping it - the directory is the record of who drives what. Unlike the
   * WhatsApp booking lookup above this needs no network round-trip, so it runs
   * on the keystroke; it fills only blank fields, and only when the driver is
   * actually recorded against the vehicle. Anything typed by hand wins, and so
   * does a booking that arrives first, since both are trip-specific and the
   * directory is only the usual case.
   */
  const matchedCompanyVehicle = useMemo(
    () => findCompanyVehicle(vehicleNumber, company?.companyVehicles),
    [vehicleNumber, company?.companyVehicles],
  );
  useEffect(() => {
    if (!dispatchOrder || !matchedCompanyVehicle) return;
    if (matchedCompanyVehicle.driverName) setDriverName((cur) => cur.trim() || matchedCompanyVehicle.driverName);
    const knmPhone = matchedCompanyVehicle.driverPhone ? clean10DigitPhone(matchedCompanyVehicle.driverPhone) : '9440416639';
    setDriverPhone((cur) => cur.trim() || knmPhone);
  }, [matchedCompanyVehicle, dispatchOrder]);

  const { data: productTax } = useQuery({
    queryKey: ['product-tax'],
    queryFn: () => api<ProductTaxInfo[]>('/settings/product-tax'),
  });

  const getProductGstRate = (product: SaleProduct) => {
    const row = productTax?.find((t) => t.product === product);
    return row?.gstRate != null ? Number(row.gstRate) : 5;
  };

  // ── Short close ────────────────────────────────────────────────────────────
  // How much of the booked tonnage this lorry would leave unshipped, and whether
  // that gap is small enough for the server to close the order on its own. Only
  // a wider gap needs the user to tick "final lorry" - the everyday kata
  // variance (24.87 t on a 25 t husk order) never asks anything.
  const closeTolerancePct = Number(
    (isPappu ? company?.saleCloseTolerancePct : company?.saleCloseToleranceByproductPct) ??
      (isPappu ? DEFAULT_SALE_CLOSE_TOLERANCE_PCT : DEFAULT_SALE_CLOSE_TOLERANCE_BYPRODUCT_PCT),
  );
  const dispatchShortKg = dispatchOrder
    ? Math.max(0, dispatchOrder.tonnageKg - (dispatchedKgOf(dispatchOrder) + Math.round(dispatchTonnesNum * 1000)))
    : 0;
  const dispatchAutoCloses = dispatchOrder
    ? dispatchShortKg <= saleCloseToleranceKg(dispatchOrder.tonnageKg, closeTolerancePct)
    : false;
  const offerFinalDispatch = dispatchShortKg > 0 && !dispatchAutoCloses;

  // Short-close an order the buyer stopped lifting (too wide a gap to auto-close).
  const [closeTarget, setCloseTarget] = useState<SaleOrder | null>(null);
  const [closeReason, setCloseReason] = useState('');
  const closeMutation = useMutation({
    mutationFn: () =>
      api(`/sale-orders/${closeTarget!.id}/close`, { method: 'POST', body: { reason: closeReason || null } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['sale-orders'] });
      qc.invalidateQueries({ queryKey: ['pappu-margins'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
      toast.success('Order closed - the unshipped balance is off the books');
      setCloseTarget(null);
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const reopenMutation = useMutation({
    mutationFn: (id: string) => api(`/sale-orders/${id}/reopen`, { method: 'POST' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['sale-orders'] });
      qc.invalidateQueries({ queryKey: ['pappu-margins'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
      toast.success('Order reopened - the balance is back');
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });
  // The number this shipment WOULD take - peeked, never consumed, so previewing
  // (or abandoning a preview) leaves no gap in the series.
  const { data: previewMeta } = useQuery({
    queryKey: ['invoice-number-preview', invoiceDispatch?.dispatch.id, invoiceUnregistered],
    queryFn: () => api<{ invoiceNumber: string; invoiceDate: string; raised: boolean }>(
      `/sale-dispatches/${invoiceDispatch!.dispatch.id}/invoice/preview?unregistered=${invoiceUnregistered}`,
    ),
    enabled: invoicePreview && !!invoiceDispatch,
  });
  const previewLayout = useMemo(() => parseInvoiceLayout(company?.invoiceLayout), [company?.invoiceLayout]);

  // Only the invoice sheet should reach the printer while the preview is up.
  useEffect(() => {
    document.body.classList.toggle('rvp-inv-preview', invoicePreview);
    return () => document.body.classList.remove('rvp-inv-preview');
  }, [invoicePreview]);

  /**
   * The E-Way Bill's approx distance is worked out server-side - reused from
   * this buyer's last bill, or routed from the dispatch-from PIN code to the
   * buyer's - so nothing is asked for here. We only fetch it to SHOW what is
   * about to be filed, and to warn on the rare route that can't be resolved.
   */
  async function prefillDistance(dispatchId: string) {
    setTransDistance('');
    setDistanceHint('loading');
    try {
      const hint = await api<{ distance: number | null; source: string | null; detail: string | null }>(
        `/sale-dispatches/${dispatchId}/ewaybill/distance-hint`,
      );
      setDistanceHint(hint.distance ? hint : 'none');
    } catch {
      setDistanceHint('none');
    }
  }

  // Option 1: Normal Invoice
  async function handleRaiseNormalInvoice() {
    if (!invoiceDispatch) return;
    setInvoiceActionLoading('normal');
    try {
      const saved = await api<SaleDispatch>(`/sale-dispatches/${invoiceDispatch.dispatch.id}/invoice`, {
        method: 'POST',
        body: { unregistered: invoiceUnregistered },
      });
      qc.invalidateQueries({ queryKey: ['sale-orders'] });
      toast.success(`Normal Invoice ${saved.invoiceNumber} generated`);
      setInvoiceDispatch(null);
      if (saved?.id) {
        navigate(`/sale-dispatches/${saved.id}/invoice`);
      }
    } catch (e: any) {
      toast.error(getErrorMessage(e));
    } finally {
      setInvoiceActionLoading(null);
    }
  }

  // Option 2: Generate IRN Only
  async function handleGenerateIrnOnly() {
    if (!invoiceDispatch) return;
    setInvoiceActionLoading('irn');
    try {
      let dispatchId = invoiceDispatch.dispatch.id;
      if (!invoiceDispatch.dispatch.invoiceNumber) {
        const saved = await api<SaleDispatch>(`/sale-dispatches/${dispatchId}/invoice`, {
          method: 'POST',
          body: { unregistered: invoiceUnregistered },
        });
        dispatchId = saved.id;
      }
      const res = await api<{ updated: SaleDispatch; message: string }>(`/sale-dispatches/${dispatchId}/einvoice`, {
        method: 'POST',
      });
      qc.invalidateQueries({ queryKey: ['sale-orders'] });
      toast.success(res.message || 'E-Invoice IRN generated');
      setInvoiceDispatch(null);
      if (dispatchId) {
        navigate(`/sale-dispatches/${dispatchId}/einvoice-print`);
      }
    } catch (e: any) {
      toast.error(getErrorMessage(e));
    } finally {
      setInvoiceActionLoading(null);
    }
  }

  // Option 3: Generate IRN & E-Way Bill Simultaneously
  async function handleRaiseIrnAndEwb() {
    if (!invoiceDispatch) return;
    setInvoiceActionLoading('both');
    try {
      const dispatchId = invoiceDispatch.dispatch.id;
      let savedInvoiceNumber = invoiceDispatch.dispatch.invoiceNumber;
      
      // Step 1: Raise normal invoice if not already raised
      if (!savedInvoiceNumber) {
        const saved = await api<SaleDispatch>(`/sale-dispatches/${dispatchId}/invoice`, {
          method: 'POST',
          body: { unregistered: invoiceUnregistered },
        });
        savedInvoiceNumber = saved.invoiceNumber;
      }

      // Step 2: Generate IRN if not already generated
      if (!invoiceDispatch.dispatch.irn) {
        await api<{ updated: SaleDispatch; message: string }>(`/sale-dispatches/${dispatchId}/einvoice`, {
          method: 'POST',
        });
      }

      // Step 3: Generate the E-Way Bill, and once it exists send the combined
      // invoice+EWB bundle out on WhatsApp (buyer, and the broker if any). The
      // send happens server-side so closing the tab mid-flow can't drop it; a
      // send failure never fails the EWB.
      const ewbRes = await api<{ updated: SaleDispatch; message: string; whatsapp: DispatchWhatsAppResult | null }>(`/sale-dispatches/${dispatchId}/ewaybill`, {
        method: 'POST',
        body: {
          transporterId,
          transporterName,
          // Omitted - the server calculates it. Only the E-Way Bill dialog sends
          // a value, and only when the operator overrides it.
          transDistance: undefined,
          transMode: transMode || '1',
          vehicleNumber: invoiceDispatch.dispatch.vehicleNumber || ewbVehicleNo || '',
          vehicleType: vehicleType || 'R',
          transDocNo,
          transDocDt,
          notifyWhatsApp: true,
        },
      });

      qc.invalidateQueries({ queryKey: ['sale-orders'] });
      toast.success(ewbRes.message || `IRN & E-Way Bill generated successfully for ${savedInvoiceNumber}`);
      if (ewbRes.whatsapp) notifyWhatsAppResult(ewbRes.whatsapp);
      setInvoiceDispatch(null);
      navigate(`/sale-dispatches/${dispatchId}/ewaybill`);
    } catch (e: any) {
      qc.invalidateQueries({ queryKey: ['sale-orders'] });
      toast.error(`Error generating IRN / E-Way Bill: ${getErrorMessage(e)}`);
      setInvoiceDispatch(null);
    } finally {
      setInvoiceActionLoading(null);
    }
  }

  const invoiceBase = invoiceDispatch ? invoiceDispatch.dispatch.weightKg * Number(invoiceDispatch.order.ratePerKg) : 0;
  const invoiceGst = invoiceDispatch?.order.gstExempt ? 0 : Math.round(invoiceBase * GST_RATE * 100) / 100;

  // ── Mark Delivered dialog (captures buyer kata + shortage) ───────────────────
  const [deliverDispatch, setDeliverDispatch] = useState<{ dispatch: SaleDispatch; order: SaleOrder } | null>(null);
  const [deliverKataFile, setDeliverKataFile] = useState<File | null>(null);
  const [buyerKataTonnes, setBuyerKataTonnes] = useState('');
  const [deliverDate, setDeliverDate] = useState(new Date().toISOString().slice(0, 10));

  function openDeliver(dispatch: SaleDispatch, order: SaleOrder) {
    setDeliverDispatch({ dispatch, order });
    setDeliverKataFile(null);
    // When editing an already-delivered dispatch, pre-fill with existing values
    if (dispatch.status === 'DELIVERED') {
      setBuyerKataTonnes(dispatch.buyerKataKg != null ? String(dispatch.buyerKataKg / 1000) : String(dispatch.weightKg / 1000));
      setDeliverDate(dispatch.deliveredDate ? new Date(dispatch.deliveredDate).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10));
    } else {
      setBuyerKataTonnes(String(dispatch.weightKg / 1000));
      setDeliverDate(new Date().toISOString().slice(0, 10));
    }
  }

  const buyerKataKg = Math.round((Number(buyerKataTonnes) || 0) * 1000);
  const deliverShortageKg = deliverDispatch ? Math.max(0, deliverDispatch.dispatch.weightKg - buyerKataKg) : 0;
  const deliverExcessKg = deliverDispatch ? Math.max(0, buyerKataKg - deliverDispatch.dispatch.weightKg) : 0;
  const deliverDateTooEarly = deliverDispatch && deliverDate
    ? deliverDate < new Date(deliverDispatch.dispatch.dispatchDate).toISOString().slice(0, 10)
    : false;

  const deliverMutation = useMutation({
    mutationFn: () => {
      const fd = new FormData();
      if (deliverKataFile) fd.append('kata', deliverKataFile);
      if (buyerKataKg > 0) fd.append('buyerKataKg', String(buyerKataKg));
      if (deliverDate) fd.append('deliveredDate', new Date(deliverDate).toISOString());
      return api(`/sale-dispatches/${deliverDispatch!.dispatch.id}/deliver`, { method: 'POST', body: fd, multipart: true });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['sale-orders'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
      toast.success(deliverDispatch?.dispatch.status === 'DELIVERED' ? 'Delivery details updated' : 'Shipment marked as Delivered');
      setDeliverDispatch(null);
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  // ── Mark Paid dialog (captures TDS + receipt amount) ───────────────────
  const [payDispatch, setPayDispatch] = useState<{ dispatch: SaleDispatch; order: SaleOrder } | null>(null);
  const [payDate, setPayDate] = useState(new Date().toISOString().slice(0, 10));
  const [payAmount, setPayAmount] = useState('');
  const [payTds, setPayTds] = useState('');
  const [payTdsEnabled, setPayTdsEnabled] = useState(false);
  const [payShortage, setPayShortage] = useState('');

  // Shortage BASE is valued at kgs × rate (goods value, GST excluded). The 5% GST
  // on the shortage is added on top when it deducts from the (GST-inclusive) bill.
  function shortageValue(dispatch: SaleDispatch, order: SaleOrder) {
    return round2((Number(dispatch.shortageKg) || 0) * Number(order.ratePerKg));
  }

  // TDS (0.1%) is charged on the sale value EXCLUDING GST (the invoice base).
  function tdsValue(dispatch: SaleDispatch, order: SaleOrder) {
    return saleTds(dispatch.weightKg * Number(order.ratePerKg));
  }

  // Recompute the expected amount received = invoice total − shortage(base+GST) − TDS.
  function recomputePayAmount(shortageBase: string, tdsEnabled: boolean) {
    if (!payDispatch) return;
    const { dispatch, order } = payDispatch;
    const invoiceBase = dispatch.weightKg * Number(order.ratePerKg);
    const invoiceGst = order.gstExempt ? 0 : Math.round(invoiceBase * GST_RATE * 100) / 100;
    const invoiceTotal = invoiceBase + invoiceGst;
    const shortageTotal = shortageWithGst(Number(shortageBase) || 0, order.gstExempt);
    const tds = tdsEnabled ? tdsValue(dispatch, order) : 0;
    setPayTds(tds ? String(tds) : '');
    setPayAmount(String(round2(invoiceTotal - shortageTotal - tds)));
  }

  function openPaymentDialog(dispatch: SaleDispatch, order: SaleOrder) {
    setPayDispatch({ dispatch, order });
    setPayDate(new Date().toISOString().slice(0, 10));

    // Auto calculate defaults
    const invoiceBase = dispatch.weightKg * Number(order.ratePerKg);
    const invoiceGst = order.gstExempt ? 0 : Math.round(invoiceBase * GST_RATE * 100) / 100;
    const invoiceTotal = invoiceBase + invoiceGst;
    const shortageBase = shortageValue(dispatch, order);
    const shortageTotal = shortageWithGst(shortageBase, order.gstExempt);
    const tdsEnabled = Number(dispatch.tdsAmount) > 0;
    const tds = tdsEnabled ? tdsValue(dispatch, order) : 0;
    const expectedNet = round2(invoiceTotal - shortageTotal - tds);

    setPayAmount(String(expectedNet));
    setPayTdsEnabled(tdsEnabled);
    setPayTds(tds ? String(tds) : '');
    setPayShortage(shortageBase > 0 ? String(shortageBase) : '');
  }

  // Recalculate the expected amount if the user edits the shortage manually.
  function handlePayShortageChange(v: string) {
    setPayShortage(v);
    recomputePayAmount(v, payTdsEnabled);
  }

  // Toggle TDS on/off - auto-fills 0.1% of the GST-excluded sale value.
  function handleTdsToggle(enabled: boolean) {
    setPayTdsEnabled(enabled);
    recomputePayAmount(payShortage, enabled);
  }

  const payMutation = useMutation({
    mutationFn: () => api(`/sale-dispatches/${payDispatch!.dispatch.id}/mark-paid`, {
      method: 'POST',
      body: {
        date: new Date(payDate).toISOString(),
        amount: Number(payAmount),
        tdsAmount: Number(payTds) || 0,
        // Shortage clears the GST-inclusive invoice, so send base + 5% GST on it.
        shortageAmount: shortageWithGst(Number(payShortage) || 0, payDispatch!.order.gstExempt),
      },
    }),
    onSuccess: () => {
      invalidateReceiptQueries(qc);
      toast.success('Payment recorded successfully');
      setPayDispatch(null);
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  // ── E-Invoice / E-Way Bill (TaxPro GSP) actions ───────────────────────────
  const [ewbDispatch, setEwbDispatch] = useState<{ dispatch: SaleDispatch; order: SaleOrder } | null>(null);
  const [transporterId, setTransporterId] = useState('');
  const [transporterName, setTransporterName] = useState('');
  const [transDistance, setTransDistance] = useState('0');
  const [transMode, setTransMode] = useState('1');
  const [ewbVehicleNo, setEwbVehicleNo] = useState('');
  const [vehicleType, setVehicleType] = useState('R');
  const [transDocNo, setTransDocNo] = useState('');
  const [transDocDt, setTransDocDt] = useState('');

  const [cancelTarget, setCancelTarget] = useState<{ dispatch: SaleDispatch; type: 'einvoice' | 'ewaybill' } | null>(null);
  const [cancelReason, setCancelReason] = useState('2'); // default "2"
  const [cancelRemarks, setCancelRemarks] = useState('Cancelled from ERP');
  const [cancelCascade, setCancelCascade] = useState(false);

  // Update Vehicle (VEHEWB) state
  const [updateVehTarget, setUpdateVehTarget] = useState<{ dispatch: SaleDispatch; order: SaleOrder } | null>(null);
  const [newVehicleNo, setNewVehicleNo] = useState('');
  const [vehFromPlace, setVehFromPlace] = useState('');
  const [vehFromState, setVehFromState] = useState<number>(28);
  const [vehReasonCode, setVehReasonCode] = useState('1'); // 1-Break down, 2-Transshipment, 3-Others, 4-First time
  const [vehReasonRem, setVehReasonRem] = useState('');

  // Extend Validity (EXTENDVALIDITY) state
  const [extendValTarget, setExtendValTarget] = useState<{ dispatch: SaleDispatch; order: SaleOrder } | null>(null);
  const [extRemainingDist, setExtRemainingDist] = useState<number>(50);
  const [extFromPincode, setExtFromPincode] = useState<number>(517247);
  const [extFromPlace, setExtFromPlace] = useState('');
  const [extFromState, setExtFromState] = useState<number>(28);
  const [extRsnCode, setExtRsnCode] = useState<number>(1); // 1-Natural Calamity, 2-Law & Order, 3-Transshipment, 4-Accident, 5-Others
  const [extRemarks, setExtRemarks] = useState('');

  const generateIrnMutation = useMutation({
    mutationFn: (id: string) => api<{ updated: SaleDispatch; message: string }>(`/sale-dispatches/${id}/einvoice`, { method: 'POST' }),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['sale-orders'] });
      toast.success(res.message);
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const cancelIrnMutation = useMutation({
    mutationFn: () => api<{ updated: SaleDispatch; message: string }>(`/sale-dispatches/${cancelTarget!.dispatch.id}/einvoice/cancel`, {
      method: 'POST',
      body: { cancelReason, cancelRemarks, forceCascade: cancelCascade },
    }),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['sale-orders'] });
      toast.success(res.message);
      setCancelTarget(null);
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const generateEwbMutation = useMutation({
    mutationFn: async () => {
      const dispatchId = ewbDispatch!.dispatch.id;
      if (!ewbDispatch!.dispatch.irn) {
        await api<{ updated: SaleDispatch; message: string }>(`/sale-dispatches/${dispatchId}/einvoice`, { method: 'POST' });
      }
      return api<{ updated: SaleDispatch; message: string; whatsapp: DispatchWhatsAppResult | null }>(`/sale-dispatches/${dispatchId}/ewaybill`, {
        method: 'POST',
        body: {
          transporterId,
          transporterName,
          // Blank = let the server calculate it.
          transDistance: transDistance === '' ? undefined : Number(transDistance),
          transMode,
          vehicleNumber: ewbVehicleNo,
          vehicleType,
          transDocNo,
          transDocDt,
          notifyWhatsApp: true,
        },
      });
    },
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['sale-orders'] });
      toast.success(res.message || 'E-Way Bill generated successfully');
      if (res.whatsapp) notifyWhatsAppResult(res.whatsapp);
      setEwbDispatch(null);
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const cancelEwbMutation = useMutation({
    mutationFn: () => api<{ updated: SaleDispatch; message: string }>(`/sale-dispatches/${cancelTarget!.dispatch.id}/ewaybill/cancel`, {
      method: 'POST',
      body: { cancelReason, cancelRemarks },
    }),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['sale-orders'] });
      toast.success(res.message);
      setCancelTarget(null);
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const updateVehMutation = useMutation({
    mutationFn: () => api<{ updated: SaleDispatch; message: string }>(`/sale-dispatches/${updateVehTarget!.dispatch.id}/ewaybill/update-vehicle`, {
      method: 'POST',
      body: {
        vehicleNumber: newVehicleNo,
        fromPlace: vehFromPlace,
        fromState: vehFromState,
        reasonCode: vehReasonCode,
        reasonRem: vehReasonRem || 'Vehicle updated from ERP',
      },
    }),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['sale-orders'] });
      toast.success(res.message || 'Lorry updated on E-Way Bill successfully');
      setUpdateVehTarget(null);
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const extendValMutation = useMutation({
    mutationFn: () => api<{ updated: SaleDispatch; message: string }>(`/sale-dispatches/${extendValTarget!.dispatch.id}/ewaybill/extend-validity`, {
      method: 'POST',
      body: {
        vehicleNumber: extendValTarget!.dispatch.vehicleNumber || '',
        fromPlace: extFromPlace,
        fromState: extFromState,
        fromPincode: extFromPincode,
        remainingDistance: extRemainingDist,
        extnRsnCode: extRsnCode,
        extnRemarks: extRemarks || 'Extended from ERP',
      },
    }),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['sale-orders'] });
      toast.success(res.message || 'E-Way Bill validity extended successfully');
      setExtendValTarget(null);
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const sendEmailBundleMutation = useMutation({
    mutationFn: (id: string) => api(`/sale-dispatches/${id}/einvoice/email`, { method: 'POST' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['sale-orders'] });
      toast.success('Document bundle emailed to buyer (CC broker, BCC company)');
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  // Invoice + EWB + driver details → buyer (and the broker too, when the order
  // came through a real one). The driver's own message went out at dispatch time;
  // its outcome is reported back in the result but nothing is re-sent to him.
  const sendWhatsAppMutation = useMutation({
    mutationFn: (id: string) =>
      api<DispatchWhatsAppResult>(`/whatsapp/dispatches/${id}/send`, { method: 'POST' }),
    onSuccess: notifyWhatsAppResult,
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  // Re-send just the driver's message - normally fires once when the invoice is raised.
  // Also doubles as the way to test a template fix against Settings -> WhatsApp's
  // test number without creating a new dispatch.
  const resendDriverWhatsAppMutation = useMutation({
    mutationFn: (id: string) =>
      api<WhatsAppLegResult>(`/whatsapp/dispatches/${id}/resend-driver`, { method: 'POST' }),
    onSuccess: (r) => {
      if (r.status === 'sent') toast.success('Driver message sent');
      else toast.error(`Driver message ${r.status}${r.error ? ` - ${r.error}` : ''}`);
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  function openEwb(dispatch: SaleDispatch, order: SaleOrder) {
    setEwbDispatch({ dispatch, order });
    setTransporterId('');
    setTransporterName('');
    prefillDistance(dispatch.id);
    setTransMode('1');
    setEwbVehicleNo(dispatch.vehicleNumber || '');
    setVehicleType('R');
    setTransDocNo('');
    setTransDocDt('');
  }

  // Transporter GSTIN is optional, but if entered it must be a valid 15-char GSTIN
  // (NIC rejects the whole request otherwise, error 5002 "Transin").
  const transporterIdNorm = transporterId.trim().toUpperCase();
  const transporterIdInvalid = transporterIdNorm.length > 0 && !/^[0-9]{2}[A-Z0-9]{13}$/.test(transporterIdNorm);

  function openCancel(dispatch: SaleDispatch, type: 'einvoice' | 'ewaybill') {
    setCancelTarget({ dispatch, type });
    setCancelReason(type === 'einvoice' ? '2' : '3');
    setCancelRemarks('Cancelled from ERP');
    setCancelCascade(false);
  }

  function openUpdateVeh(dispatch: SaleDispatch, order: SaleOrder) {
    setUpdateVehTarget({ dispatch, order });
    setNewVehicleNo(dispatch.vehicleNumber || '');
    setVehFromPlace(company?.dispatchFromPlace || company?.stateName || 'Punganur');
    setVehFromState(Number(company?.gstin?.slice(0, 2)) || 28);
    setVehReasonCode('1');
    setVehReasonRem('Vehicle broken down');
  }

  function openExtendVal(dispatch: SaleDispatch, order: SaleOrder) {
    setExtendValTarget({ dispatch, order });
    setExtRemainingDist(dispatch.ewbDistance ? Math.max(20, Math.round(dispatch.ewbDistance * 0.3)) : 50);
    setExtFromPincode(Number(company?.dispatchFromPincode || company?.pincode) || 517247);
    setExtFromPlace(company?.dispatchFromPlace || company?.stateName || 'Punganur');
    setExtFromState(Number(company?.gstin?.slice(0, 2)) || 28);
    setExtRsnCode(1);
    setExtRemarks('Transit delayed due to breakdown/calamity');
  }

  const [searchParams] = useSearchParams();
  const paramExpand = searchParams.get('expand') || searchParams.get('orderId') || searchParams.get('id');

  useEffect(() => {
    if (!paramExpand || !visible.length) return;
    const match = visible.find(
      (o) =>
        o.id === paramExpand ||
        (o.dispatches ?? []).some(
          (d) =>
            d.id === paramExpand ||
            (d.invoiceNumber && d.invoiceNumber.toLowerCase() === paramExpand.toLowerCase()),
        ),
    );
    if (match) {
      setExpanded((prev) => new Set([...prev, match.id]));
    }
  }, [paramExpand, visible]);

  // ── Full workflow view ────────────────────────────────────────────────
  const filtersActive = statusFilter !== 'ALL' || partyFilter !== 'ALL' || brokerFilter !== 'ALL' || !!fromDate || !!toDate;

  // ── Metrics ─────────────────────────────────────────────────────────────
  // Revenue figures are shown GST-exclusive (base sales value).
  // Weighted-avg price is the ex-GST ₹/kg rate.
  const totalSoldKg = visible.reduce((sum, o) => sum + o.tonnageKg, 0);
  const totalDispatchedKg = visible.reduce((sum, o) => sum + dispatchedKgOf(o), 0);
  const totalRevenue = visible.reduce((sum, o) => sum + (o.tonnageKg * Number(o.ratePerKg)), 0);
  const wacPrice = totalSoldKg > 0 ? totalRevenue / totalSoldKg : 0;
  const dispatchedPct = totalSoldKg > 0 ? (totalDispatchedKg / totalSoldKg) * 100 : 0;
  const { page, setPage, pageSize, setPageSize, totalPages, total, pageRows } = usePagedRows(visible, 50);

  // ── Shortage exposure ───────────────────────────────────────────────────────
  // The buyer's weighbridge slip at delivery gives an ESTIMATE only. It becomes a
  // real cost the day the money lands and we see whether the buyer cut it - that
  // locked figure is what the Husk Pool / P&L absorb as an operating expense.
  const shortageTotals = useMemo(() => {
    let estimated = 0, locked = 0, estimatedKg = 0, pendingShipments = 0, lockedKg = 0, lockedShipments = 0;
    for (const o of visible) {
      for (const d of o.dispatches ?? []) {
        const s = dispatchShortage(d, Number(o.ratePerKg), o.gstExempt);
        if (s.state === 'ESTIMATED') { estimated += s.estimated; estimatedKg += s.kg; pendingShipments++; }
        else if (s.state === 'LOCKED') { locked += s.locked; lockedKg += s.kg; lockedShipments++; }
      }
    }
    return { estimated: round2(estimated), locked: round2(locked), estimatedKg, pendingShipments, lockedKg, lockedShipments };
  }, [visible]);

  const exportColumns: ExportColumn<SaleOrder>[] = [
    { header: 'Date', value: (o) => shortDate(o.saleDate) },
    { header: 'PO No.', value: (o) => o.poNumber ?? '' },
    { header: 'Party', value: (o) => o.buyer?.name ?? '' },
    ...(hasBroker ? [{ header: 'Broker', value: (o: SaleOrder) => o.broker?.name ?? '' }] : []),
    { header: 'Destination', value: (o) => o.destination ?? '' },
    { header: 'Shipments', value: (o) => (o.dispatches ?? []).length, align: 'right' },
    { header: 'Ordered (t)', value: (o) => toTonnes(o.tonnageKg).toFixed(2), excel: (o) => toTonnes(o.tonnageKg), numFmt: '#,##0.00', align: 'right' },
    { header: 'Dispatched (t)', value: (o) => toTonnes(dispatchedKgOf(o)).toFixed(2), excel: (o) => toTonnes(dispatchedKgOf(o)), numFmt: '#,##0.00', align: 'right' },
    { header: 'Remaining (t)', value: (o) => toTonnes(remainingKgOf(o)).toFixed(2), excel: (o) => toTonnes(remainingKgOf(o)), numFmt: '#,##0.00', align: 'right' },
    { header: 'Price/kg', value: (o) => rupees(o.ratePerKg), excel: (o) => Number(o.ratePerKg), numFmt: '#,##0.00', align: 'right' },
    { header: 'Revenue (excl. GST)', value: (o) => rupees(o.tonnageKg * Number(o.ratePerKg)), excel: (o) => o.tonnageKg * Number(o.ratePerKg), numFmt: '#,##0.00', align: 'right' },
  ];

  return (
    <div className="space-y-6">
      {!hideHeader && (
        <PageHeader
          icon={ShoppingCart}
          title={meta.title}
          description={`Manage the full ${meta.noun.toLowerCase()} lifecycle - dispatch lorries against each order, invoice every shipment, and mark delivered.`}
        />
      )}

      {/* Metrics Dashboard */}
      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 2xl:grid-cols-5 gap-4">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Total {meta.noun} Sold</CardTitle>
            <PackageCheck className="h-4 w-4 text-emerald-500" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold text-emerald-600">{toTonnes(totalSoldKg).toFixed(2)} MT</div>
            <p className="text-xs text-muted-foreground mt-1">Total ordered tonnage</p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Total Dispatched</CardTitle>
            <Truck className="h-4 w-4 text-indigo-500" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold text-indigo-600">{toTonnes(totalDispatchedKg).toFixed(2)} MT</div>
            <p className="text-xs text-muted-foreground mt-1">{dispatchedPct.toFixed(0)}% of ordered tonnage</p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Wt Avg Price</CardTitle>
            <IndianRupee className="h-4 w-4 text-primary" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold text-primary">{rupees(wacPrice)}/kg</div>
            <p className="text-xs text-muted-foreground mt-1">Weighted average rate</p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Revenue Pipeline</CardTitle>
            <IndianRupee className="h-4 w-4 text-sky-500" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold text-sky-600">{rupees(totalRevenue)}</div>
            <p className="text-xs text-muted-foreground mt-1">Total revenue · excl. GST</p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Locked Shortage</CardTitle>
            <TrendingDown className="h-4 w-4 text-amber-500" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold text-amber-600">{rupees(shortageTotals.locked)}</div>
            <p className="text-xs text-muted-foreground mt-1">
              {toTonnes(shortageTotals.lockedKg).toFixed(2)} t over {shortageTotals.lockedShipments} shipment{shortageTotals.lockedShipments === 1 ? '' : 's'}
              {' · '}
              <span className="text-red-600 dark:text-red-400">{rupees(shortageTotals.estimated)} estimated</span>
            </p>
          </CardContent>
        </Card>
      </div>

      {/* Filters */}
      <div className="glass rounded-2xl p-3 flex flex-wrap items-center gap-2.5">
        <Segmented
          options={STATUS_FILTERS.map((s) => ({ label: s === 'ALL' ? 'All' : titleCase(s), value: s }))}
          value={statusFilter}
          onValueChange={setStatusFilter}
          size="sm"
        />
        <Combobox
          options={[{ value: 'ALL', label: 'All parties' }, ...(parties ?? []).filter((p) => p.type !== 'SUPPLIER' && p.type !== 'HAMALI_TEAM').map((p) => ({ value: p.id, label: p.name }))]}
          value={partyFilter}
          onChange={setPartyFilter}
          placeholder="All parties"
          searchPlaceholder="Search party…"
          ariaLabel="Filter by party"
          className="w-52"
        />
        {hasBroker && (
          <Combobox
            options={[{ value: 'ALL', label: 'All brokers' }, { value: NO_BROKER, label: 'No broker' }, ...(brokers ?? []).map((b) => ({ value: b.id, label: b.name }))]}
            value={brokerFilter}
            onChange={setBrokerFilter}
            placeholder="All brokers"
            searchPlaceholder="Search broker…"
            ariaLabel="Filter by broker"
            className="w-44"
          />
        )}
        <div className="flex flex-wrap items-center gap-1.5">
          <Input aria-label="From date" type="date" value={fromDate} max={toDate || undefined} onChange={(e) => setFromDate(e.target.value)} className="w-40" />
          <span className="text-muted-foreground text-xs">→</span>
          <Input aria-label="To date" type="date" value={toDate} min={fromDate || undefined} onChange={(e) => setToDate(e.target.value)} className="w-40" />
        </div>
        <div className="ml-auto flex items-center gap-3">
          {filtersActive && (
            <Button type="button" onClick={() => { setStatusFilter('ALL'); setPartyFilter('ALL'); setBrokerFilter('ALL'); setFromDate(''); setToDate(''); }}
              variant="link" size="inline" className="text-xs font-medium text-muted-foreground hover:text-foreground">Clear filters</Button>
          )}
          <ExportButtons
            filename={`${meta.noun}_Sales`}
            title={`${meta.title}`}
            subtitle={`${visible.length} order(s)`}
            columns={exportColumns}
            rows={visible}
          />
        </div>
      </div>

      {/* Table */}
      <div className="glass rounded-2xl overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Date</TableHead>
              <TableHead>Shipments</TableHead>
              <TableHead>Party</TableHead>
              {hasBroker && <TableHead>Broker</TableHead>}
              <TableHead>Destination</TableHead>
              <TableHead className="text-right">Ordered</TableHead>
              <TableHead className="text-right">Dispatched</TableHead>
              <TableHead className="text-right">Remaining</TableHead>
              <TableHead className="text-right">Price/kg</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="w-32 text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading && <TableRow><TableCell colSpan={colCount} className="h-24 text-center text-muted-foreground">Loading…</TableCell></TableRow>}
            {!isLoading && visible.length === 0 && (
              <TableRow><TableCell colSpan={colCount} className="h-28 text-center text-muted-foreground">No {meta.noun.toLowerCase()} sales matching filters.</TableCell></TableRow>
            )}
            {(pageRows ?? []).map((o) => {
              const dispatchedKg = dispatchedKgOf(o);
              const remainingKg = remainingKgOf(o);
              const shortKg = shortKgOf(o);
              const dispatches = o.dispatches ?? [];
              const isOpen = expanded.has(o.id);
              const margin = isPappu ? marginById.get(o.id) : undefined;
              return (
                <Fragment key={o.id}>
                  {/* Order row - click to expand its shipments */}
                  <TableRow
                    className={cn('cursor-pointer transition-colors', isOpen ? 'bg-accent/40' : 'hover:bg-accent/30')}
                    onClick={() => toggleRow(o.id)}
                  >
                    <TableCell>
                      <div className="flex items-center gap-2">
                        <ChevronRight className={cn('h-4 w-4 text-muted-foreground transition-transform duration-200', isOpen && 'rotate-90 text-primary')} />
                        <span className="text-muted-foreground">{shortDate(o.saleDate)}</span>
                      </div>
                    </TableCell>
                    <TableCell>
                      {dispatches.length > 0
                        ? <Badge variant="soft">{dispatches.length} shipment{dispatches.length > 1 ? 's' : ''}</Badge>
                        : <span className="text-xs text-muted-foreground">none yet</span>}
                    </TableCell>
                    <TableCell className="font-medium text-foreground">
                      <div>{o.buyer?.name ?? '-'}</div>
                      {o.poNumber && (
                        <div className="text-xs text-muted-foreground font-sans mt-0.5 font-normal">
                          PO: <span className="font-semibold text-foreground">{o.poNumber}</span>
                          {o.poDate && <span className="text-xs text-muted-foreground ml-1">({shortDate(o.poDate)})</span>}
                        </div>
                      )}
                    </TableCell>
                    {hasBroker && <TableCell className="text-muted-foreground">{o.broker?.name ?? '-'}</TableCell>}
                    <TableCell className="text-muted-foreground">{o.destination ?? '-'}</TableCell>
                    <TableCell className="text-right font-mono tabular-nums font-medium">{toTonnes(o.tonnageKg).toFixed(2)} t</TableCell>
                    <TableCell className="text-right font-mono tabular-nums">
                      {toTonnes(dispatchedKg).toFixed(2)} t
                      {!!o.qtyAdjustKg && (
                        <div className="text-xs font-sans text-muted-foreground" title={o.qtyAdjustNote ?? undefined}>
                          incl. {o.qtyAdjustKg > 0 ? '+' : '−'}{toTonnes(Math.abs(o.qtyAdjustKg)).toFixed(2)} t adj.
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums">
                      {remainingKg > 0
                        ? <span className="text-amber-600 dark:text-amber-400">{toTonnes(remainingKg).toFixed(2)} t</span>
                        : <span className="text-emerald-600 dark:text-emerald-400">0.00 t</span>}
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums">
                      {rupees(o.ratePerKg)}
                      {o.gstExempt && (
                        <span className="block text-xs font-medium text-amber-600 dark:text-amber-400">
                          Exempt
                        </span>
                      )}
                      {margin && (
                        <span className={cn('block text-xs font-medium', margin.margin >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400')}>
                          {margin.margin >= 0 ? '▲' : '▼'} {rupees(Math.abs(margin.marginPerKg))}/kg
                        </span>
                      )}
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {(() => {
                          const ds = saleDisplayStatus(o, settled);
                          return <Badge variant={SALE_STATUS_VARIANT[ds]}>{saleStatusLabel(ds)}</Badge>;
                        })()}
                        {shortKg > 0 && (
                          <Badge variant="warning" title={o.closeReason ?? undefined}>
                            Short {toTonnes(shortKg).toFixed(2)}t
                          </Badge>
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-1.5" onClick={(e) => e.stopPropagation()}>
                        {remainingKg > 0 ? (
                          <>
                            <Button size="sm" variant="outline" onClick={() => openDispatch(o)}><Truck className="h-3.5 w-3.5" /> Dispatch</Button>
                            {dispatches.length > 0 && (
                              <Button
                                size="sm"
                                variant="ghost"
                                className="text-muted-foreground"
                                title="Finish this order and take the unshipped balance off the books"
                                onClick={() => { setCloseTarget(o); setCloseReason(''); }}
                              >
                                Close
                              </Button>
                            )}
                          </>
                        ) : shortKg > 0 ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            className="text-muted-foreground"
                            title={o.closeReason ?? 'Put the unshipped balance back on this order'}
                            disabled={reopenMutation.isPending}
                            onClick={() => reopenMutation.mutate(o.id)}
                          >
                            <Undo2 className="h-3.5 w-3.5" /> Reopen
                          </Button>
                        ) : dispatches.length > 0 ? <Badge variant="success">Fully dispatched</Badge> : null}
                      </div>
                    </TableCell>
                  </TableRow>

                  {/* Expanded shipments panel */}
                  {isOpen && (
                    <TableRow className="hover:bg-transparent">
                      <TableCell colSpan={colCount} className="p-0">
                        <div className="border-t border-border/60 bg-muted/25 px-5 py-4">

                          <div className="mb-3 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                            Shipments · {dispatches.length}
                          </div>
                          {dispatches.length === 0 ? (
                            <div className="rounded-xl border border-dashed border-border py-6 text-center text-sm text-muted-foreground">
                              No shipments yet. Use <span className="font-medium text-foreground">Dispatch</span> to ship a lorry against this order.
                            </div>
                          ) : (
                            <div className="space-y-2.5">
                              {dispatches.map((d) => {
                                const netDue = (d.weightKg * Number(o.ratePerKg) * (o.gstExempt ? 1 : 1 + GST_RATE));
                                const shortage = dispatchShortage(d, Number(o.ratePerKg), o.gstExempt);
                                const dueIso = dueDateIso(d.deliveredDate, o.dueDays);
                                const overdue = isOverdue(dueIso);
                                const soon = isDueSoon(dueIso);
                                return (
                                  <div key={d.id} className="glass rounded-xl p-3.5">
                                    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
                                      {/* identity */}
                                      <div className="flex min-w-0 items-center gap-3">
                                        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
                                          <Truck className="h-5 w-5" />
                                        </div>
                                        <div className="min-w-0">
                                          <div className="flex flex-wrap items-center gap-2">
                                            <span className="font-mono text-sm font-semibold">
                                              {d.invoiceNumber ?? <span className="font-sans text-xs font-medium text-amber-600 dark:text-amber-400">Invoice not raised</span>}
                                            </span>
                                            <Badge variant={statusVariant[d.status]}>{titleCase(d.status)}</Badge>
                                            {d.fromTransfer && (
                                              d.transferWeightKg != null && d.transferWeightKg < d.weightKg ? (
                                                <Badge
                                                  variant="outline"
                                                  className="border-amber-500/50 bg-amber-500/10 text-amber-700 dark:text-amber-300 font-medium"
                                                  title={`Mixed source: ${toTonnes(d.transferWeightKg).toFixed(2)} t from ${d.transferLocation || 'transfers'}, ${toTonnes(d.weightKg - d.transferWeightKg).toFixed(2)} t from RVP Mill.`}
                                                >
                                                  Transfer: {toTonnes(d.transferWeightKg).toFixed(2)} t{d.transferLocation ? ` (${d.transferLocation})` : ''} · RVP: {toTonnes(d.weightKg - d.transferWeightKg).toFixed(2)} t
                                                </Badge>
                                              ) : (
                                                <Badge
                                                  variant="outline"
                                                  title={`Sold out of stock moved to ${d.transferLocation || 'a storage location'}, rather than straight off the factory.`}
                                                >
                                                  From Transfer{d.transferLocation ? ` (${d.transferLocation})` : ''}
                                                </Badge>
                                              )
                                            )}
                                            {(d.excessOutKg ?? 0) > 0 && (
                                              <Badge
                                                variant="warning"
                                                title={`${toTonnes(d.excessOutKg!).toFixed(2)} t dispatched from yield surplus above the assumed 60% out-turn. That tonnage drew no black seed and carries no seed cost.`}
                                              >
                                                XS {toTonnes(d.excessOutKg!).toFixed(2)}t
                                              </Badge>
                                            )}
                                            {shortage.state === 'ESTIMATED' && (
                                              <Badge
                                                variant="warning"
                                                title={`Buyer's kata came ${shortage.kg} kg light. Estimated only - the deduction is confirmed when the payment is received, and only then does it become a cost.`}
                                              >
                                                Est. short {shortage.kg} kg · {rupees(shortage.estimated)}
                                              </Badge>
                                            )}
                                            {shortage.state === 'LOCKED' && (
                                              <Badge
                                                variant="destructive"
                                                title={`Buyer cut ${rupees(shortage.locked)} at payment. Locked - booked to the Husk Pool / P&L as a shortage expense.`}
                                              >
                                                Short {rupees(shortage.locked)} locked
                                              </Badge>
                                            )}
                                            {shortage.state === 'WAIVED' && (
                                              <Badge
                                                variant="success"
                                                title={`Buyer's kata was ${shortage.kg} kg light but the shipment was paid in full - nothing was cut.`}
                                              >
                                                Shortage waived
                                              </Badge>
                                            )}
                                          </div>
                                          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                                            <span title="Dispatched">{shortDate(d.dispatchDate)}</span><span className="opacity-40">·</span>
                                            {d.deliveredDate && (
                                              <>
                                                <span className="text-forest" title="Delivered">Delivered {shortDate(d.deliveredDate)}</span>
                                                <span className="opacity-40">·</span>
                                              </>
                                            )}
                                            <span>{d.vehicleNumber ?? 'no vehicle'}</span><span className="opacity-40">·</span>
                                            <span className="font-mono">{toTonnes(d.weightKg).toFixed(2)} t</span>
                                            {isPappu && d.internalWeightKg != null && (
                                              <>
                                                <span className="opacity-40">·</span>
                                                <span className="font-mono text-muted-foreground" title="Internal weight (internal reference only, without moisture gain)">
                                                  Int: {toTonnes(d.internalWeightKg).toFixed(2)} t
                                                </span>
                                              </>
                                            )}
                                            {d.buyerKataKg != null && d.buyerKataKg !== d.weightKg && (
                                              <>
                                                <span className="opacity-40">·</span>
                                                <span className="font-mono text-muted-foreground" title="Buyer's weighbridge weight (delivered)">
                                                  Buyer: {toTonnes(d.buyerKataKg).toFixed(2)} t
                                                </span>
                                              </>
                                            )}
                                            {d.kataFileUrl && <a onClick={(e) => e.stopPropagation()} href={d.kataFileUrl} target="_blank" rel="noreferrer" className="text-primary hover:underline">Dispatch kata</a>}
                                            {d.buyerKataFileUrl && <a onClick={(e) => e.stopPropagation()} href={d.buyerKataFileUrl} target="_blank" rel="noreferrer" className="text-primary hover:underline">Buyer kata</a>}
                                          </div>
                                          {/* E-Invoice and E-Way Bill Status Info */}
                                          {d.invoiceNumber && (
                                            <div className="mt-2 flex flex-wrap gap-2 text-xs">
                                              {d.irn ? (
                                                <div className={cn(
                                                  "px-2 py-0.5 rounded flex items-center gap-1.5 border font-mono text-xs",
                                                  d.irnStatus === 'CANCELLED' 
                                                    ? "bg-rose-50 border-rose-200 text-rose-700 dark:bg-rose-950/20 dark:border-rose-900" 
                                                    : "bg-indigo-50 border-indigo-200 text-indigo-700 dark:bg-indigo-950/20 dark:border-indigo-900"
                                                )}>
                                                  <span className="font-semibold font-sans">E-Invoice:</span>
                                                  <span>{d.irn.slice(0, 8)}...{d.irn.slice(-6)}</span>
                                                  <Badge variant="outline" className={cn("text-xs px-1 py-0 h-5", d.irnStatus === 'CANCELLED' ? "text-rose-600 border-rose-200" : "text-indigo-600 border-indigo-200")}>
                                                    {d.irnStatus}
                                                  </Badge>
                                                </div>
                                              ) : (
                                                <span className="text-muted-foreground text-xs italic">E-Invoice not generated</span>
                                              )}
                                              {d.ewbNumber && (
                                                <div className={cn(
                                                  "px-2 py-0.5 rounded flex items-center gap-1.5 border font-mono text-xs",
                                                  d.ewbStatus === 'CANCELLED' 
                                                    ? "bg-rose-50 border-rose-200 text-rose-700 dark:bg-rose-950/20 dark:border-rose-900" 
                                                    : "bg-emerald-50 border-emerald-200 text-emerald-700 dark:bg-emerald-950/20 dark:border-emerald-900"
                                                )}>
                                                  <span className="font-semibold font-sans">E-Way Bill:</span>
                                                  <span>{d.ewbNumber}</span>
                                                  <Badge variant="outline" className={cn("text-xs px-1 py-0 h-5", d.ewbStatus === 'CANCELLED' ? "text-rose-600 border-rose-200" : "text-emerald-600 border-emerald-200")}>
                                                    {d.ewbStatus}
                                                  </Badge>
                                                </div>
                                              )}
                                            </div>
                                          )}
                                        </div>
                                      </div>
                                      {/* figures */}
                                      <div className="flex items-center gap-5">
                                        <Figure label="Net due" value={rupees(netDue)} valueClass="text-forest" />
                                        {shortage.state === 'ESTIMATED' && (
                                          <Figure label="Est. shortage" value={rupees(shortage.estimated)} valueClass="text-amber-600 dark:text-amber-400" />
                                        )}
                                        {shortage.state === 'LOCKED' && (
                                          <Figure label="Shortage" value={rupees(shortage.locked)} valueClass="text-rose-600 dark:text-rose-400" />
                                        )}
                                        <div className="text-right">
                                          <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Due</div>
                                          <div className="mt-0.5 flex items-center justify-end gap-1 text-sm font-medium">
                                            {dueIso ? (
                                              <span className={overdue ? 'text-destructive' : soon ? 'text-amber-600 dark:text-amber-400' : ''}>
                                                {overdue && <CalendarClock className="mr-0.5 inline h-3.5 w-3.5" />}
                                                {shortDate(dueIso)}{o.dueDays != null ? ` · ${o.dueDays}d` : ''}
                                              </span>
                                            ) : <span className="text-muted-foreground">-</span>}
                                          </div>
                                        </div>
                                      </div>
                                      {/* actions */}
                                      <div className="flex items-center gap-1.5 flex-wrap justify-end max-w-sm">
                                        {d.invoiceNumber ? (
                                          <>
                                            <Button size="sm" variant="outline" onClick={() => navigate(`/sale-dispatches/${d.id}/invoice`)}>
                                              <Printer className="h-3.5 w-3.5" /> Invoice
                                            </Button>
                                            
                                            {/* E-Invoice Action Buttons */}
                                            {!d.irn && (
                                              <Button size="sm" variant="outline" className="border-indigo-200 text-indigo-700 hover:bg-indigo-50" onClick={() => generateIrnMutation.mutate(d.id)} disabled={generateIrnMutation.isPending}>
                                                {generateIrnMutation.isPending ? 'IRN...' : 'Gen IRN'}
                                              </Button>
                                            )}
                                            {d.irn && (
                                              <Button size="sm" variant="outline" className="border-indigo-200 text-indigo-700 hover:bg-indigo-50" onClick={() => navigate(`/sale-dispatches/${d.id}/einvoice-print`)}>
                                                <Printer className="h-3.5 w-3.5 mr-1" /> e-Invoice
                                              </Button>
                                            )}
                                            {d.irn && d.irnStatus !== 'CANCELLED' && (
                                              <Button size="sm" variant="outline" className="border-rose-200 text-rose-700 hover:bg-rose-50" onClick={() => openCancel(d, 'einvoice')}>
                                                Cancel IRN
                                              </Button>
                                            )}
                                            {d.irn && (
                                              <>
                                                {(() => {
                                                  const emailLog = d.emailLogs?.find((l) => l.documentType === 'INVOICE' || l.documentType === 'EWB');
                                                  if (emailLog && emailLog.status === 'SENT') {
                                                    return (
                                                      <span
                                                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-xs font-medium bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800"
                                                        title={`Email delivered to ${emailLog.recipientEmail}`}
                                                      >
                                                        <CheckCheck className="h-3 w-3 text-emerald-600" /> Email Sent
                                                      </span>
                                                    );
                                                  }
                                                  return null;
                                                })()}
                                                <Button
                                                  size="sm"
                                                  variant="outline"
                                                  title={o.buyer?.email ? 'Email combined invoice, E-Way Bill & LR bundle to buyer (CC broker, BCC company)' : 'Add an email in Parties first'}
                                                  disabled={!o.buyer?.email || sendEmailBundleMutation.isPending}
                                                  onClick={() => sendEmailBundleMutation.mutate(d.id)}
                                                >
                                                  <Mail className="h-3.5 w-3.5" /> {d.emailLogs?.some((l) => l.documentType === 'INVOICE' || l.documentType === 'EWB') ? 'Resend Email' : 'Send Email'}
                                                </Button>
                                              </>
                                            )}

                                            {/* E-Way Bill Action Buttons */}
                                            {d.irn && d.irnStatus !== 'CANCELLED' && (!d.ewbNumber || d.ewbStatus === 'CANCELLED') && (
                                              <Button size="sm" variant="outline" className="border-emerald-200 text-emerald-700 hover:bg-emerald-50" onClick={() => openEwb(d, o)}>
                                                {d.ewbStatus === 'CANCELLED' ? 'Re-gen EWB' : 'Gen EWB'}
                                              </Button>
                                            )}
                                            {d.ewbNumber && d.ewbStatus !== 'CANCELLED' && (
                                              <>
                                                <Button size="sm" variant="outline" className="border-emerald-200 text-emerald-700 hover:bg-emerald-50" onClick={() => navigate(`/sale-dispatches/${d.id}/ewaybill`)}>
                                                  <Printer className="h-3.5 w-3.5 mr-1" /> EWB
                                                </Button>
                                                <Button size="sm" variant="outline" className="border-sky-200 text-sky-700 hover:bg-sky-50" onClick={() => openUpdateVeh(d, o)} title="Change vehicle/driver on active E-Way Bill without cancelling">
                                                  <Truck className="h-3.5 w-3.5 mr-1" /> Update Lorry
                                                </Button>
                                                <Button size="sm" variant="outline" className="border-amber-200 text-amber-700 hover:bg-amber-50" onClick={() => openExtendVal(d, o)} title="Extend validity if transit is delayed">
                                                  <Clock className="h-3.5 w-3.5 mr-1" /> Extend
                                                </Button>
                                                <Button size="sm" variant="outline" className="border-rose-200 text-rose-700 hover:bg-rose-50" onClick={() => openCancel(d, 'ewaybill')}>
                                                  Cancel EWB
                                                </Button>
                                              </>
                                            )}
                                            {/* WhatsApp bundle: invoice PDF + EWB (+ lorry receipt, for buyers switched on
                                                for it) → broker/buyer, buyer details → driver */}
                                            <Button
                                              size="sm"
                                              className="bg-[#00a884] hover:bg-[#008f70] text-white border-none rounded-full px-3.5 font-medium shadow-xs"
                                              disabled={sendWhatsAppMutation.isPending}
                                              onClick={() => sendWhatsAppMutation.mutate(d.id)}
                                            >
                                              {sendWhatsAppMutation.isPending
                                                ? <Loader2 className="h-3.5 w-3.5 animate-spin text-white" />
                                                : <WhatsAppIcon className="h-3.5 w-3.5 text-white fill-current" />} WhatsApp
                                            </Button>
                                            {d.driverPhone && (
                                              <Button
                                                size="sm"
                                                variant="outline"
                                                className="border-[#00a884]/40 text-[#00a884] hover:bg-[#00a884]/10 rounded-full px-3.5 font-medium"
                                                title="Re-send the lorry/location message to the driver (also lands on the Settings -> WhatsApp test number, if test mode is on)"
                                                disabled={resendDriverWhatsAppMutation.isPending}
                                                onClick={() => resendDriverWhatsAppMutation.mutate(d.id)}
                                              >
                                                {resendDriverWhatsAppMutation.isPending
                                                  ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                                  : <WhatsAppIcon className="h-3.5 w-3.5 fill-current" />} Resend driver
                                              </Button>
                                            )}
                                          </>
                                        ) : (
                                          <Button size="sm" variant="outline" onClick={() => openInvoice(d, o)}>
                                            <FileText className="h-3.5 w-3.5" /> Raise invoice
                                          </Button>
                                        )}
                                        {/* Transporter's lorry receipt (GC). Raised when the lorry
                                            leaves, so it does not wait on the invoice. Only buyers
                                            switched on for it in Parties ship on a GC note. */}
                                        {o.buyer?.lorryReceiptEnabled && (
                                          <Button
                                            size="sm"
                                            variant="outline"
                                            className="border-amber-200 text-amber-700 hover:bg-amber-50"
                                            title="Print the Surya Road Lines lorry receipt (GC) for this lorry"
                                            onClick={() => navigate(`/sale-dispatches/${d.id}/lorry-receipt`)}
                                          >
                                            <ScrollText className="h-3.5 w-3.5 mr-1" /> Lorry Receipt
                                          </Button>
                                        )}
                                        {d.status === 'DISPATCHED' && d.invoiceNumber && (
                                          <Button size="sm" variant="forest" onClick={() => openDeliver(d, o)}>
                                            <PackageCheck className="h-3.5 w-3.5" /> Mark delivered
                                          </Button>
                                        )}
                                        {d.status === 'DELIVERED' && (
                                          isDispatchPaid(d, Number(o.ratePerKg), settled) ? (
                                            <Badge variant="default"><IndianRupee className="h-3.5 w-3.5" /> Paid</Badge>
                                          ) : (
                                            <Button size="sm" variant="outline" className="border-emerald-200 text-emerald-700 hover:bg-emerald-50" onClick={() => openPaymentDialog(d, o)}>
                                              <IndianRupee className="h-3.5 w-3.5" /> Mark Paid
                                            </Button>
                                          )
                                        )}
                                        {d.status === 'DELIVERED' && <Badge variant="success">Delivered</Badge>}
                                        {d.status === 'DELIVERED' && !isDispatchPaid(d, Number(o.ratePerKg), settled) && (
                                          <Button size="sm" variant="ghost" className="text-blue-600 hover:bg-blue-50 hover:text-blue-700" onClick={() => openDeliver(d, o)}>
                                            <Pencil className="h-3.5 w-3.5" /> Edit
                                          </Button>
                                        )}
                                        {(() => {
                                          const blocked = undoBlockedReason(d, o);
                                          // The tooltip lives on the wrapper: a disabled button gets
                                          // `pointer-events-none`, so its own title would never show.
                                          return (
                                            <span title={blocked ?? 'Undo this dispatch - reverses stock and the ledger'}>
                                              <Button
                                                size="sm"
                                                variant="ghost"
                                                className="text-rose-600 hover:bg-rose-50 hover:text-rose-700"
                                                disabled={!!blocked}
                                                onClick={() => setUndoTarget({ dispatch: d, order: o })}
                                              >
                                                <Undo2 className="h-3.5 w-3.5" /> Undo
                                              </Button>
                                            </span>
                                          );
                                        })()}
                                      </div>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  )}
                </Fragment>
              );
            })}
          </TableBody>
        </Table>
        <PaginationBar page={page} setPage={setPage} pageSize={pageSize} setPageSize={setPageSize} totalPages={totalPages} total={total} />
      </div>

      {/* Dispatch dialog */}
      <Dialog open={!!dispatchOrder} onOpenChange={(v) => !v && setDispatchOrder(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>Dispatch - {dispatchOrder?.buyer?.name}{dispatchOrder?.poNumber ? ` (PO: ${dispatchOrder.poNumber})` : ''}</DialogTitle></DialogHeader>
          <div className="space-y-4">
            <div className="rounded-lg border bg-muted/40 p-3 text-sm flex justify-between">
              <span className="text-muted-foreground">Remaining on this order</span>
              <span className="font-semibold">{dispatchOrder ? toTonnes(dispatchRemaining).toFixed(2) : 0} t</span>
            </div>
            <p className="text-sm text-muted-foreground">Drop the kata slip. We'll read the vehicle no and weight - edit if needed, then dispatch this lorry against the order.</p>
            <div className="space-y-1.5">
              <FieldCaption className="text-xs">Kata slip {extractingKata && <Loader2 className="inline h-3 w-3 animate-spin" />}</FieldCaption>
              <label className="flex items-center gap-2 cursor-pointer rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground hover:bg-accent">
                <Upload className="h-3.5 w-3.5" /> {kataFile ? kataFile.name.slice(0, 28) : 'Drop kata slip'}
                <input type="file" accept="image/*,application/pdf" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) { setKataFile(f); extractKata(f); } }} />
              </label>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${fieldId}-vehicle-no`} className="text-xs">Vehicle No</Label>
              <Input id={`${fieldId}-vehicle-no`} value={vehicleNumber} onChange={(e) => setVehicleNumber(e.target.value)} placeholder="e.g. GJ05AB1234" />
              {/* The lorry's WhatsApp booking, matched on the number typed above. */}
              {matchedBooking && (
                <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-md bg-green-50 dark:bg-green-950/30 px-2 py-1.5 text-xs text-green-700 dark:text-green-400">
                  <WhatsAppIcon className="h-3.5 w-3.5 shrink-0" />
                  <span className="font-medium">Booked on WhatsApp</span>
                  {matchedBooking.messageDate && <span>· {shortDate(matchedBooking.messageDate)}</span>}
                  {matchedBooking.tonnageKg != null && <span>· {(matchedBooking.tonnageKg / 1000).toFixed(2)} t</span>}
                  {matchedBooking.freightAmount != null && <span>· {rupees(Number(matchedBooking.freightAmount))} quoted</span>}
                  {matchedBooking.transportName && <span>· {matchedBooking.transportName}</span>}
                </p>
              )}
              {/* Our own lorry, matched against the KNM vehicle directory in Settings. */}
              {matchedCompanyVehicle && (
                <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-md bg-sky-50 dark:bg-sky-950/30 px-2 py-1.5 text-xs text-sky-700 dark:text-sky-400">
                  <Truck className="h-3.5 w-3.5 shrink-0" />
                  <span className="font-medium">KNM vehicle</span>
                  {matchedCompanyVehicle.driverName && <span>· driver {matchedCompanyVehicle.driverName}</span>}
                  {matchedCompanyVehicle.driverPhone && <span>· {matchedCompanyVehicle.driverPhone}</span>}
                </p>
              )}
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5"><Label htmlFor={`${fieldId}-driver-name`} className="text-xs">Driver Name</Label><Input id={`${fieldId}-driver-name`} value={driverName} onChange={(e) => setDriverName(e.target.value)} placeholder="e.g. Moula" /></div>
              <div className="space-y-1.5"><Label htmlFor={`${fieldId}-driver-phone`} className="text-xs">Driver Phone</Label><Input id={`${fieldId}-driver-phone`} value={driverPhone} onChange={(e) => setDriverPhone(e.target.value)} placeholder="e.g. 7207012803" /></div>
            </div>
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <Label htmlFor={`${fieldId}-transport`} className="text-xs">Transport</Label>
                {selectedTransportId && (
                  <span className="text-xs text-muted-foreground font-mono">
                    Default Retention: {rupees(Number((transportsList ?? []).find((t) => t.id === selectedTransportId)?.defaultRetention || 0))}
                  </span>
                )}
              </div>
              <Select
                value={selectedTransportId || transportProvider}
                onValueChange={(val) => {
                  setTransportTouched(true);
                  const t = (transportsList ?? []).find((x) => x.id === val);
                  if (t) {
                    applyTransport(t);
                  } else {
                    setSelectedTransportId('');
                    setTransportProvider(val);
                    setCustomRetention('');
                  }
                }}
              >
                <SelectTrigger id={`${fieldId}-transport`} className="w-full">
                  <SelectValue placeholder="Select transport" />
                </SelectTrigger>
                <SelectContent>
                  {(transportsList ?? []).filter((t) => t.active).map((t) => (
                    <SelectItem key={t.id} value={t.id}>
                      {t.name} {Number(t.defaultRetention) > 0 ? `(${rupees(t.defaultRetention)} retention)` : ''}
                    </SelectItem>
                  ))}
                  <SelectItem value="OTHER">Other / Unlisted Transport</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${fieldId}-retention-amount`} className="text-xs">Retention Amount (₹)</Label>
              <Input id={`${fieldId}-retention-amount`}
                type="number"
                step="1"
                value={customRetention}
                onChange={(e) => setCustomRetention(e.target.value)}
                placeholder="0"
              />
              <p className="text-xs text-muted-foreground">Amount held back from lorry freight as transport retention.</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${fieldId}-dispatch-date`} className="text-xs">Dispatch date</Label>
              <Input id={`${fieldId}-dispatch-date`} type="date" value={dispatchDate} max={new Date().toISOString().slice(0, 10)} onChange={(e) => setDispatchDate(e.target.value)} />
              <p className="text-xs text-muted-foreground">The date this lorry was actually dispatched.</p>
            </div>
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <Label htmlFor={`${fieldId}-tonnage-from-kata-tonnes`} className="text-xs">Tonnage from kata (tonnes)</Label>
                <ScaleCaptureButton
                  unit="tonnes"
                  tonnesDecimals={3}
                  onCapture={(_val, formatted) => setDispatchTonnes(formatted)}
                />
              </div>
              <Input id={`${fieldId}-tonnage-from-kata-tonnes`} type="number" step="0.001" value={dispatchTonnes} onChange={(e) => setDispatchTonnes(e.target.value)} />
              {isMatchingKata && <p className="text-xs text-muted-foreground">Checking the ticket register…</p>}
              {linkedKataTicket?.status === 'COMPLETED' && linkedKataTicket.netWeightKg && (
                <p className="text-xs font-medium text-emerald-600 dark:text-emerald-400">
                  Sale weight auto-filled from Kata ticket #{linkedKataTicket.ticketNo} ({linkedKataTicket.netWeightKg.toLocaleString('en-IN')} kg)
                </p>
              )}
              <p className="text-xs text-muted-foreground">
                {isPappu
                  ? 'This actual weight bills the sale and depletes the black-seed pool.'
                  : product === 'HUSK'
                    ? 'This actual weight bills the sale and depletes the husk pool.'
                    : 'This actual weight bills the sale.'}
              </p>
              {dispatchOverflow && (
                <p className="text-xs text-amber-600 dark:text-amber-400">Over the {toTonnes(dispatchRemaining).toFixed(2)} t remaining - dispatching the extra is allowed and will bill the full weight.</p>
              )}
              {dispatchShortKg > 0 && dispatchAutoCloses && (
                <p className="text-xs text-emerald-600 dark:text-emerald-400">
                  {dispatchShortKg} kg under the booked tonnage - inside the {closeTolerancePct}% tolerance, so this closes the order.
                </p>
              )}
            </div>
            {isPappu && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <Label htmlFor={`${fieldId}-internal-weight-tonnes-inter`} className="text-xs">
                    Internal weight (tonnes) <span className="font-normal text-muted-foreground">(internal purpose only)</span>
                  </Label>
                  <div className="flex items-center gap-2">
                    <ScaleCaptureButton
                      unit="tonnes"
                      tonnesDecimals={3}
                      onCapture={(_val, formatted) => setInternalWeightTonnes(formatted)}
                    />
                    {matchedInternalRecord?.weightKg ? (
                      <Button
                        type="button"
                        variant="link" size="inline" className="text-xs text-amber-600 dark:text-amber-400 font-medium"
                        onClick={() => setInternalWeightTonnes((matchedInternalRecord.weightKg / 1000).toFixed(3))}
                      >
                        Kata recorded: {(matchedInternalRecord.weightKg / 1000).toFixed(3)} t
                      </Button>
                    ) : (
                      internalWeightDefaultTonnes > 0 && (
                        <Button
                          type="button"
                          variant="link" size="inline" className="text-xs"
                          onClick={() => setInternalWeightTonnes(String(internalWeightDefaultTonnes))}
                        >
                          Auto-fill: {internalWeightDefaultTonnes.toFixed(3)} t
                        </Button>
                      )
                    )}
                  </div>
                </div>
                <Input id={`${fieldId}-internal-weight-tonnes-inter`}
                  type="number"
                  step="0.001"
                  value={internalWeightTonnes}
                  onChange={(e) => setInternalWeightTonnes(e.target.value)}
                  placeholder={
                    matchedInternalRecord?.weightKg
                      ? `Kata recorded: ${(matchedInternalRecord.weightKg / 1000).toFixed(3)} t`
                      : internalWeightDefaultTonnes > 0
                        ? `Auto-calculated default: ${internalWeightDefaultTonnes.toFixed(3)} t`
                        : 'e.g. 24.85'
                  }
                />
                {matchedInternalRecord ? (
                  <p className="text-xs text-amber-600 dark:text-amber-400 flex items-center gap-1 font-medium">
                    <Scale className="h-3 w-3" />
                    Auto-filled from Kata recorded weight: {(matchedInternalRecord.weightKg / 1000).toFixed(3)} t ({matchedInternalRecord.vehicleNumber})
                  </p>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    Internal weight before moisture gain. Leave blank to auto-calculate (tiered moisture scale). Never sent to parties or on invoices.
                  </p>
                )}
              </div>
            )}
            {offerFromTransfer && (
              <div className="space-y-3 rounded-lg border bg-muted/30 p-3.5">
                <label className="flex cursor-pointer items-start gap-2.5">
                  <input
                    type="checkbox"
                    className="mt-0.5 h-4 w-4 accent-primary"
                    checked={fromTransfer}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      setFromTransfer(checked);
                      if (!checked) {
                        setTransferMode('ALL');
                        setTransferTonnes('');
                      }
                    }}
                  />
                  <span className="space-y-0.5">
                    <span className="block text-sm font-medium">Dispatch from Transfers</span>
                    <span className="block text-xs text-muted-foreground">
                      Tick this if this lorry is being sold out of stock moved to a storage location, rather than straight off the factory.
                    </span>
                  </span>
                </label>

                {fromTransfer && (
                  <div className="space-y-3 border-t pt-3 pl-6">
                    <div className="space-y-1.5">
                      <Label htmlFor={`${fieldId}-storage-location`} className="text-xs font-medium">Storage Location</Label>
                      <Select value={transferLocation} onValueChange={setTransferLocation}>
                        <SelectTrigger id={`${fieldId}-storage-location`} className="h-8 text-xs bg-background">
                          <SelectValue placeholder="Select storage location" />
                        </SelectTrigger>
                        <SelectContent>
                          {storageOptions.map((loc) => (
                            <SelectItem key={loc} value={loc} className="text-xs">
                              {loc}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="space-y-1.5">
                      <FieldCaption className="text-xs font-medium">Stock Source Breakdown</FieldCaption>
                      <div className="grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          className={cn(
                            "flex flex-col items-center justify-center rounded-md border p-2 text-xs transition-colors text-center",
                            transferMode === 'ALL'
                              ? "border-primary bg-primary/10 text-primary font-medium shadow-xs"
                              : "border-input bg-background hover:bg-muted/50 text-muted-foreground"
                          )}
                          onClick={() => setTransferMode('ALL')}
                        >
                          <span className="font-semibold">Full Lorry ({dispatchTonnesNum > 0 ? `${dispatchTonnesNum.toFixed(2)} t` : '100%'})</span>
                          <span className="text-xs opacity-75">All from {transferLocation}</span>
                        </button>
                        <button
                          type="button"
                          className={cn(
                            "flex flex-col items-center justify-center rounded-md border p-2 text-xs transition-colors text-center",
                            transferMode === 'SPLIT'
                              ? "border-primary bg-primary/10 text-primary font-medium shadow-xs"
                              : "border-input bg-background hover:bg-muted/50 text-muted-foreground"
                          )}
                          onClick={() => {
                            setTransferMode('SPLIT');
                            if (!transferTonnes && dispatchTonnesNum > 0) {
                              setTransferTonnes((dispatchTonnesNum / 2).toFixed(2));
                            }
                          }}
                        >
                          <span className="font-semibold">Partial / Split</span>
                          <span className="text-xs opacity-75">From {transferLocation} + RVP Mill</span>
                        </button>
                      </div>
                    </div>

                    {transferMode === 'SPLIT' && (
                      <div className="space-y-2.5 rounded-md border border-amber-500/30 bg-amber-500/5 p-3 text-xs">
                        <div className="flex items-center justify-between gap-3">
                          <Label htmlFor={`${fieldId}-from-transfers`} className="text-xs font-medium whitespace-nowrap">From Transfers ({transferLocation}):</Label>
                          <div className="flex items-center gap-1.5">
                            <Input id={`${fieldId}-from-transfers`}
                              type="number"
                              step="0.001"
                              min="0.001"
                              max={dispatchTonnesNum > 0 ? String(dispatchTonnesNum - 0.001) : undefined}
                              className="h-8 w-24 text-right font-mono text-xs bg-background"
                              placeholder="e.g. 10.00"
                              value={transferTonnes}
                              onChange={(e) => setTransferTonnes(e.target.value)}
                            />
                            <span className="text-xs text-muted-foreground font-medium">t</span>
                          </div>
                        </div>

                        <div className="rounded border bg-background/90 p-2.5 space-y-1.5 text-xs">
                          <div className="flex justify-between">
                            <span className="text-muted-foreground">📦 From Transfers ({transferLocation}):</span>
                            <span className="font-mono font-medium">{transferTonnesNum.toFixed(2)} t</span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-muted-foreground">🏭 From RVP Mill:</span>
                            <span className="font-mono font-medium text-forest font-semibold">{rvpMillTonnes.toFixed(2)} t</span>
                          </div>
                          <div className="flex justify-between border-t pt-1.5 font-semibold">
                            <span>🚚 Total Lorry (Billed to buyer):</span>
                            <span className="font-mono">{dispatchTonnesNum.toFixed(2)} t</span>
                          </div>
                        </div>

                        {transferTonnesNum <= 0 && (
                          <p className="text-xs text-destructive font-medium">
                            Enter the tonnage taken from {transferLocation}.
                          </p>
                        )}
                        {dispatchTonnesNum > 0 && transferTonnesNum >= dispatchTonnesNum && (
                          <p className="text-xs text-amber-600 dark:text-amber-400 font-medium">
                            Transfer tonnage equals or exceeds total lorry weight. Switch to "Full Lorry" if everything is from storage.
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
            {offerFinalDispatch && (
              <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border bg-muted/40 p-3">
                <input
                  type="checkbox"
                  className="mt-0.5 h-4 w-4 accent-primary"
                  checked={finalDispatch}
                  onChange={(e) => setFinalDispatch(e.target.checked)}
                />
                <span className="space-y-1">
                  <span className="block text-sm font-medium">Final lorry for this order</span>
                  <span className="block text-xs text-muted-foreground">
                    Leaves {toTonnes(dispatchShortKg).toFixed(2)} t of the booked {toTonnes(dispatchOrder?.tonnageKg ?? 0).toFixed(2)} t
                    unshipped - too much to close by itself. Tick this if the buyer is not sending
                    another lorry, and the order finishes here instead of carrying the balance forever.
                  </span>
                </span>
              </label>
            )}
            {needsExcessOut && (
              <div className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3">
                <p className="text-sm font-medium text-amber-700 dark:text-amber-400">
                  No black seed backs {toTonnes(dispatchShortfallKg).toFixed(2)} t of this lorry
                </p>
                <p className="text-xs text-muted-foreground">
                  Only {toTonnes(dispatchBackedHeadroomKg).toFixed(2)} t of this order has seed behind
                  it. Available pappu is worked out as remaining black seed × 60%, so if the mill
                  out-turned better than that, the surplus is real but invisible here. Declare the
                  surplus portion below - the rest of the lorry still draws seed normally.
                </p>
                <div className="space-y-1.5">
                  <div className="flex items-center gap-2">
                    <Label htmlFor={`${fieldId}-xs-pappu-excess-out`} className="text-xs whitespace-nowrap">XS Pappu (excess out)</Label>
                    <Input id={`${fieldId}-xs-pappu-excess-out`}
                      type="number"
                      step="0.001"
                      min="0"
                      className="h-8 w-28"
                      placeholder="tonnes"
                      value={excessOutTonnes}
                      onChange={(e) => setExcessOutTonnes(e.target.value)}
                    />
                    <span className="text-xs text-muted-foreground">t</span>
                    {excessOutKg < dispatchShortfallKg && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-8"
                        onClick={() => setExcessOutTonnes(String(dispatchShortfallKg / 1000))}
                      >
                        Use {toTonnes(dispatchShortfallKg).toFixed(2)} t
                      </Button>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    This tonnage draws no black seed and carries no seed cost, so its margin is fixed
                    and incoming seed at RVP won't be consumed against it. Must be at least{' '}
                    {toTonnes(dispatchShortfallKg).toFixed(2)} t to dispatch.
                  </p>
                </div>
              </div>
            )}
            <DialogFooter>
              <Button onClick={() => dispatchMutation.mutate()} disabled={dispatchTonnesNum <= 0 || dispatchMutation.isPending || dispatchBlocked}>
                {dispatchMutation.isPending ? 'Dispatching…' : 'Confirm Dispatch'}
              </Button>
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>

      {/* Short-close confirmation */}
      <Dialog open={!!closeTarget} onOpenChange={(v) => !v && setCloseTarget(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>Close order - {closeTarget?.buyer?.name}{closeTarget?.poNumber ? ` (PO: ${closeTarget.poNumber})` : ''}</DialogTitle></DialogHeader>
          <div className="space-y-4">
            <div className="rounded-lg border bg-muted/40 p-3 text-sm space-y-1">
              <div className="flex justify-between">
                <span className="text-muted-foreground">Booked</span>
                <span className="font-mono">{toTonnes(closeTarget?.tonnageKg ?? 0).toFixed(2)} t</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Dispatched</span>
                <span className="font-mono">{toTonnes(closeTarget ? dispatchedKgOf(closeTarget) : 0).toFixed(2)} t</span>
              </div>
              <div className="flex justify-between border-t pt-1 font-medium">
                <span>Left unshipped</span>
                <span className="font-mono text-amber-600 dark:text-amber-400">
                  {toTonnes(closeTarget ? remainingKgOf(closeTarget) : 0).toFixed(2)} t
                </span>
              </div>
            </div>
            <p className="text-sm text-muted-foreground">
              Marks the order complete and takes that balance out of the pending pipeline. The booked
              tonnage is kept as it was, so the shortfall stays on record{isPappu ? ' and the seed cost is frozen at what actually shipped' : ''}.
              Nothing already invoiced changes. You can reopen the order later if another lorry does go.
            </p>
            <div className="space-y-1.5">
              <Label htmlFor={`${fieldId}-reason-optional`} className="text-xs">Reason (optional)</Label>
              <Input id={`${fieldId}-reason-optional`}
                value={closeReason}
                onChange={(e) => setCloseReason(e.target.value)}
                placeholder="e.g. buyer stopped lifting"
              />
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setCloseTarget(null)}>Cancel</Button>
              <Button onClick={() => closeMutation.mutate()} disabled={closeMutation.isPending}>
                {closeMutation.isPending ? 'Closing…' : 'Close order'}
              </Button>
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>

      {/* Undo dispatch confirmation */}
      <Dialog open={!!undoTarget} onOpenChange={(v) => !v && setUndoTarget(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>Undo dispatch - {undoTarget?.order.buyer?.name}{undoTarget?.order.poNumber ? ` (PO: ${undoTarget.order.poNumber})` : ''}</DialogTitle></DialogHeader>
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">
              This reverses a dispatch made by mistake. The {undoTarget ? toTonnes(undoTarget.dispatch.weightKg).toFixed(2) : 0} t shipment will be removed,
              its sale posting reversed, and the stock it consumed returned. The order goes back to its earlier state so you can dispatch again correctly.
            </p>
            <div className="rounded-lg border bg-muted/40 p-3 text-sm space-y-1.5">
              <div className="flex justify-between"><span className="text-muted-foreground">Vehicle</span><span className="font-medium">{undoTarget?.dispatch.vehicleNumber ?? '-'}</span></div>
              <div className="flex justify-between"><span className="text-muted-foreground">Dispatched</span><span className="font-medium">{undoTarget ? shortDate(undoTarget.dispatch.dispatchDate) : ''} · {undoTarget ? toTonnes(undoTarget.dispatch.weightKg).toFixed(2) : 0} t</span></div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setUndoTarget(null)}>Keep dispatch</Button>
              <Button variant="destructive" onClick={() => undoMutation.mutate()} disabled={undoMutation.isPending}>
                <Undo2 className="h-4 w-4" /> {undoMutation.isPending ? 'Undoing…' : 'Undo dispatch'}
              </Button>
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>

      {/* Raise Invoice dialog */}
      <Dialog open={!!invoiceDispatch} onOpenChange={(v) => !v && !invoiceActionLoading && setInvoiceDispatch(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>Raise Invoice - {invoiceDispatch?.order.buyer?.name}{invoiceDispatch?.order.poNumber ? ` (PO: ${invoiceDispatch.order.poNumber})` : ''}</DialogTitle></DialogHeader>
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">
              {invoiceUnregistered
                ? 'An Un-Registered Sale invoice will be generated under the separate URS series (e.g. URS/01/26-27).'
                : 'Select an option to raise normal tax invoice, generate IRN e-invoice, or perform both simultaneously.'}
            </p>
            <label className="flex items-start gap-2.5 rounded-lg border bg-muted/40 p-3 cursor-pointer hover:bg-muted/60">
              <input
                type="checkbox"
                className="mt-0.5 h-4 w-4 accent-forest"
                checked={invoiceUnregistered}
                onChange={(e) => setInvoiceUnregistered(e.target.checked)}
                disabled={!!invoiceActionLoading}
              />
              <span className="text-sm">
                <span className="font-medium">Un Registered Sale (URS)</span>
                <span className="block text-xs text-muted-foreground">Numbers under the URS series instead of the registered RVP series.</span>
              </span>
            </label>
            {invoiceDispatch?.order.buyerId && <BuyerGstGuard partyId={invoiceDispatch.order.buyerId} unregistered={invoiceUnregistered} />}
            <div className="rounded-lg border bg-muted/40 p-3 text-sm space-y-1.5">
              <div className="flex justify-between"><span className="text-muted-foreground">Base ({invoiceDispatch ? toTonnes(invoiceDispatch.dispatch.weightKg).toFixed(2) : 0} t × {rupees(invoiceDispatch?.order.ratePerKg ?? 0)})</span><span className="font-medium">{rupees(invoiceBase)}</span></div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">
                  {invoiceDispatch?.order.gstExempt ? 'GST (Exempt)' : `GST (${getProductGstRate(invoiceDispatch?.order.product ?? 'PAPPU')}% IGST)`}
                </span>
                <span className="font-medium">
                  {invoiceDispatch?.order.gstExempt ? '₹0.00 (Exempt)' : rupees(invoiceGst)}
                </span>
              </div>
              <div className="flex justify-between border-t pt-1.5">
                <span className="font-semibold text-muted-foreground">
                  {invoiceDispatch?.order.gstExempt ? 'Invoice value (Exempt)' : 'Invoice value (incl. GST)'}
                </span>
                <span className="font-bold text-emerald-600">{rupees(invoiceBase + invoiceGst)}</span>
              </div>
            </div>

            {/* The E-Way Bill's approx distance is worked out for you - reused
                from this buyer's last bill or routed from the PIN codes - and is
                shown here only so you can see what's about to be filed. */}
            <div className="rounded-lg border bg-muted/40 p-3 text-sm flex items-start justify-between gap-3">
              <span className="text-muted-foreground">E-Way Bill distance</span>
              {distanceHint === 'loading' ? (
                <span className="text-muted-foreground animate-pulse">calculating…</span>
              ) : distanceHint === 'none' ? (
                <span className="max-w-[62%] text-right text-xs text-amber-600">
                  Couldn't be calculated - add the buyer's PIN code in Parties, or enter the distance in the E-Way Bill dialog.
                </span>
              ) : (
                <span className="text-right">
                  <span className="font-semibold">{distanceHint.distance} km</span>
                  <span className="block text-xs text-muted-foreground">{distanceHint.detail}</span>
                </span>
              )}
            </div>

            <Button
              variant="outline"
              className="w-full justify-start gap-2.5 text-left h-auto py-2.5 border-amber-200 bg-amber-50/50 hover:bg-amber-100/60 dark:bg-amber-950/20 dark:border-amber-900"
              onClick={() => setInvoicePreview(true)}
              disabled={!!invoiceActionLoading}
            >
              <Eye className="h-4 w-4 text-amber-600 shrink-0" />
              <div>
                <div className="font-medium text-xs text-amber-800 dark:text-amber-300">Preview invoice</div>
                <div className="text-xs text-amber-700/80 dark:text-amber-400/80 font-normal">See the printed bill before the number is taken</div>
              </div>
            </Button>

            <div className="space-y-2 pt-1">
              <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Select Option</div>
              <div className="grid grid-cols-1 gap-2">
                <Button
                  variant="outline"
                  className="w-full justify-start gap-2.5 text-left h-auto py-2.5 border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800"
                  onClick={handleRaiseNormalInvoice}
                  disabled={!!invoiceActionLoading}
                >
                  {invoiceActionLoading === 'normal' ? (
                    <Loader2 className="h-4 w-4 animate-spin text-slate-600 shrink-0" />
                  ) : (
                    <FileText className="h-4 w-4 text-slate-600 shrink-0" />
                  )}
                  <div>
                    <div className="font-medium text-xs text-slate-900 dark:text-slate-100">Normal Invoice</div>
                    <div className="text-xs text-muted-foreground font-normal">Generate normal tax invoice only</div>
                  </div>
                </Button>

                <Button
                  variant="outline"
                  className="w-full justify-start gap-2.5 text-left h-auto py-2.5 border-indigo-200 bg-indigo-50/40 hover:bg-indigo-100/60 dark:bg-indigo-950/30 dark:border-indigo-800"
                  onClick={handleGenerateIrnOnly}
                  disabled={!!invoiceActionLoading}
                >
                  {invoiceActionLoading === 'irn' ? (
                    <Loader2 className="h-4 w-4 animate-spin text-indigo-600 shrink-0" />
                  ) : (
                    <Printer className="h-4 w-4 text-indigo-600 shrink-0" />
                  )}
                  <div>
                    <div className="font-medium text-xs text-indigo-700 dark:text-indigo-300">Generate IRN</div>
                    <div className="text-xs text-indigo-600/80 dark:text-indigo-400 font-normal">Generate e-Invoice IRN only</div>
                  </div>
                </Button>

                <Button
                  className="w-full justify-start gap-2.5 text-left h-auto py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white"
                  onClick={handleRaiseIrnAndEwb}
                  disabled={!!invoiceActionLoading}
                >
                  {invoiceActionLoading === 'both' ? (
                    <Loader2 className="h-4 w-4 animate-spin shrink-0" />
                  ) : (
                    <Truck className="h-4 w-4 shrink-0" />
                  )}
                  <div>
                    <div className="font-medium text-xs">Generate IRN and E-Way Bill</div>
                    <div className="text-xs text-emerald-100 font-normal">Generate e-Invoice IRN &amp; E-Way Bill simultaneously</div>
                  </div>
                </Button>
              </div>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Invoice preview - the exact sheet that will print, before the number is assigned */}
      <Dialog open={invoicePreview && !!invoiceDispatch} onOpenChange={(v) => !v && setInvoicePreview(false)}>
        {/* Inline width: the dialog's default max-width would squeeze the A4 sheet. */}
        <DialogContent
          className="rvp-inv-preview-dialog p-0 gap-0"
          style={{ width: 'min(96vw, 900px)', maxWidth: 'min(96vw, 900px)' }}
          showCloseButton={false}
        >
          <DialogHeader className="inv-no-print border-b px-5 py-3">
            <DialogTitle className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span>Invoice preview</span>
              <span className="text-xs font-normal text-muted-foreground">
                {previewMeta?.invoiceNumber
                  ? `Will be raised as ${previewMeta.invoiceNumber}`
                  : 'Fetching the next invoice number…'}
              </span>
            </DialogTitle>
          </DialogHeader>

          {/* "Print draft" must send only the sheet to the printer - hide the app
              behind the dialog and let the invoice flow onto the page normally. */}
          <style>{`
            @media print {
              body.rvp-inv-preview * { visibility: hidden !important; }
              body.rvp-inv-preview .rvp-inv-print-area,
              body.rvp-inv-preview .rvp-inv-print-area * { visibility: visible !important; }
              body.rvp-inv-preview .rvp-inv-preview-dialog {
                position: static !important; transform: none !important; display: block !important;
                width: auto !important; max-width: none !important; max-height: none !important;
                overflow: visible !important; background: #fff !important;
                box-shadow: none !important; border: 0 !important; padding: 0 !important; margin: 0 !important;
              }
              body.rvp-inv-preview .rvp-inv-print-area {
                position: absolute !important; left: 0 !important; top: 0 !important; width: 100% !important;
                max-height: none !important; overflow: visible !important; background: #fff !important;
                padding: 0 !important; margin: 0 !important;
              }
              body.rvp-inv-preview .inv-no-print { display: none !important; }
            }
          `}</style>

          <div className="rvp-inv-print-area max-h-[70vh] overflow-auto bg-muted/40 px-4 py-5">
            {invoiceDispatch && company ? (
              <div className="flex w-max min-w-full justify-center">
                <InvoiceStyles paperSize={previewLayout.paperSize} />
                <InvoiceDocument
                  dispatch={invoiceDispatch.dispatch}
                  order={invoiceDispatch.order}
                  company={company}
                  taxRows={productTax}
                  layout={previewLayout}
                  preview
                  previewNumber={previewMeta?.invoiceNumber ?? ''}
                  previewDate={previewMeta?.invoiceDate ?? null}
                />
              </div>
            ) : (
              <div className="py-16 text-center text-sm text-muted-foreground">Loading preview…</div>
            )}
          </div>

          <DialogFooter className="inv-no-print items-center border-t px-5 py-3">
            <span className="mr-auto text-xs text-muted-foreground">
              Draft only - nothing is saved and no number is used until you raise it.
            </span>
            <Button variant="outline" size="sm" onClick={() => window.print()}>
              <Printer className="h-4 w-4" /> Print draft
            </Button>
            <Button variant="outline" size="sm" onClick={() => setInvoicePreview(false)}>Back</Button>
            <Button
              size="sm"
              onClick={async () => { await handleRaiseNormalInvoice(); setInvoicePreview(false); }}
              disabled={!!invoiceActionLoading}
            >
              {invoiceActionLoading === 'normal' ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileText className="h-4 w-4" />}
              Raise this invoice
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Mark Delivered dialog (buyer kata + shortage) */}
      <Dialog open={!!deliverDispatch} onOpenChange={(v) => !v && setDeliverDispatch(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>{deliverDispatch?.dispatch.status === 'DELIVERED' ? 'Edit Delivery' : 'Mark as Delivered'} - {deliverDispatch?.order.buyer?.name}{deliverDispatch?.order.poNumber ? ` (PO: ${deliverDispatch.order.poNumber})` : ''}</DialogTitle></DialogHeader>
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">
              Confirm the buyer received this shipment. Enter the buyer's kata weight to auto-calculate any shortage &amp; credit note. The payment due date is calculated from the delivered date below.
            </p>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <FieldCaption className="text-xs">Dispatched Weight</FieldCaption>
                <div className="text-sm font-semibold">{deliverDispatch ? toTonnes(deliverDispatch.dispatch.weightKg).toFixed(2) : 0} tonnes</div>
              </div>
              <div className="space-y-1.5">
                <FieldCaption className="text-xs">Invoice Rate</FieldCaption>
                <div className="text-sm font-medium">
                  {deliverDispatch ? rupees(deliverDispatch.order.ratePerKg) : 0}/kg
                  {deliverDispatch && (deliverDispatch.order.gstExempt || Number(deliverDispatch.dispatch.gstAmount) === 0
                    ? ' (GST Exempt)'
                    : ` + ${getProductGstRate(deliverDispatch.order.product)}% GST`)}
                </div>
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${fieldId}-delivered-date`} className="text-xs">Delivered date</Label>
              <Input id={`${fieldId}-delivered-date`}
                type="date"
                value={deliverDate}
                min={deliverDispatch ? new Date(deliverDispatch.dispatch.dispatchDate).toISOString().slice(0, 10) : undefined}
                max={new Date().toISOString().slice(0, 10)}
                onChange={(e) => setDeliverDate(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">The date the buyer received it. Payment due date counts from here.</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${fieldId}-buyer-s-kata-weight-tonnes`} className="text-xs">Buyer's Kata Weight (tonnes)</Label>
              <Input id={`${fieldId}-buyer-s-kata-weight-tonnes`} type="number" step="0.001" value={buyerKataTonnes} onChange={(e) => setBuyerKataTonnes(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <FieldCaption className="text-xs">Buyer's Kata Slip (optional)</FieldCaption>
              <label className="flex items-center gap-2 cursor-pointer rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground hover:bg-accent">
                <Upload className="h-3.5 w-3.5" /> {deliverKataFile ? deliverKataFile.name.slice(0, 25) : 'Drop kata slip'}
                <input type="file" accept="image/*,application/pdf" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) setDeliverKataFile(f); }} />
              </label>
            </div>
            {deliverShortageKg > 0 && (
              <div className="rounded-lg border bg-amber-50/50 dark:bg-amber-950/20 p-3 text-sm space-y-1.5">
                <div className="font-semibold text-amber-700 mb-2">Shortage Recorded</div>
                <div className="flex justify-between text-amber-600"><span>Weight difference:</span><span className="font-medium">−{deliverShortageKg} kg</span></div>
                <div className="text-xs text-amber-600/80 mt-1">Shortages are saved but will not reduce the invoice value automatically. Adjust them at the time of payment receipt.</div>
              </div>
            )}
            {deliverShortageKg === 0 && deliverExcessKg === 0 && buyerKataKg > 0 && (
              <div className="rounded-lg border bg-emerald-50/50 p-3 text-sm text-emerald-700 font-medium text-center">Weights match. No credit note needed.</div>
            )}
            {deliverExcessKg > 0 && (
              <div className="rounded-lg border bg-sky-50/70 border-sky-200 dark:bg-sky-950/20 dark:border-sky-900 p-3 text-sm space-y-1">
                <div className="font-semibold text-sky-800 dark:text-sky-300">Higher Weight Recorded (+{deliverExcessKg} kg)</div>
                <div className="text-xs text-sky-700/90 dark:text-sky-400">
                  Buyer's kata is higher (e.g. moisture gain in transit / scale variance). Shortage is 0 kg. Billing remains for dispatched weight ({deliverDispatch ? toTonnes(deliverDispatch.dispatch.weightKg).toFixed(2) : 0} tonnes) as per invoice.{isPappu ? ' Recorded for internal weight tracking.' : ''}
                </div>
              </div>
            )}
            {deliverDateTooEarly && (
              <div className="rounded-lg border bg-rose-50/50 p-3 text-sm text-rose-700 font-medium text-center">Delivered date cannot be before the dispatch date.</div>
            )}
            <DialogFooter>
              <Button onClick={() => deliverMutation.mutate()} disabled={deliverMutation.isPending || deliverDateTooEarly} variant="forest">
                <PackageCheck className="h-4 w-4" /> {deliverMutation.isPending ? 'Saving…' : deliverDispatch?.dispatch.status === 'DELIVERED' ? 'Update Delivery' : 'Confirm Delivered'}
              </Button>
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>

      {/* E-Way Bill Dialog */}
      <Dialog open={!!ewbDispatch} onOpenChange={(v) => !v && setEwbDispatch(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Generate E-Way Bill - {ewbDispatch?.order.buyer?.name}{ewbDispatch?.order.poNumber ? ` (PO: ${ewbDispatch.order.poNumber})` : ''}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="rounded-lg border bg-muted/40 p-3 text-sm flex flex-col gap-1">
              <div className="flex justify-between"><span className="text-muted-foreground">IRN Ack No</span><span className="font-semibold text-indigo-600 font-mono">{ewbDispatch?.dispatch.irnAckNo || 'ACTIVE'}</span></div>
              <div className="flex justify-between"><span className="text-muted-foreground">Vehicle Number</span><span className="font-semibold">{ewbDispatch?.dispatch.vehicleNumber || 'Not specified'}</span></div>
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor={`${fieldId}-transport-mode`} className="text-xs">Transport Mode *</Label>
                <NativeSelect id={`${fieldId}-transport-mode`} className="h-10 w-full" value={transMode} onChange={(e) => setTransMode(e.target.value)}>
                  <option value="1">Road</option>
                  <option value="2">Rail</option>
                  <option value="3">Air</option>
                  <option value="4">Ship</option>
                </NativeSelect>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${fieldId}-distance-km`} className="text-xs">Distance (km)</Label>
                <Input id={`${fieldId}-distance-km`} type="number" min="1" max="4000" value={transDistance} onChange={(e) => setTransDistance(e.target.value)} placeholder={distanceHint === 'loading' ? 'calculating…' : distanceHint === 'none' ? 'e.g. 250' : `auto: ${distanceHint.distance} km`} />
                <p className="text-xs text-muted-foreground">
                  {distanceHint === 'none'
                    ? "Couldn't be calculated automatically - enter the distance in km."
                    : 'Leave blank to use the calculated distance.'}
                </p>
              </div>

              {transMode === '1' ? (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor={`${fieldId}-vehicle-number`} className="text-xs">Vehicle Number *</Label>
                    <Input id={`${fieldId}-vehicle-number`} value={ewbVehicleNo} onChange={(e) => setEwbVehicleNo(e.target.value)} placeholder="e.g. AP03XX1234" />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={`${fieldId}-vehicle-type`} className="text-xs">Vehicle Type *</Label>
                    <NativeSelect id={`${fieldId}-vehicle-type`} className="h-10 w-full" value={vehicleType} onChange={(e) => setVehicleType(e.target.value)}>
                      <option value="R">Regular</option>
                      <option value="O">Over Dimensional Cargo</option>
                    </NativeSelect>
                  </div>
                </>
              ) : (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor={`${fieldId}-transport-document-no`} className="text-xs">Transport Document No *</Label>
                    <Input id={`${fieldId}-transport-document-no`} value={transDocNo} onChange={(e) => setTransDocNo(e.target.value)} placeholder="LR / RR / Airway bill no" />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={`${fieldId}-transport-document-date`} className="text-xs">Transport Document Date *</Label>
                    <Input id={`${fieldId}-transport-document-date`} type="date" value={transDocDt} onChange={(e) => setTransDocDt(e.target.value)} />
                  </div>
                </>
              )}

              <div className="space-y-1.5">
                <Label htmlFor={`${fieldId}-transporter-gstin-id-optiona`} className="text-xs">Transporter GSTIN/ID (optional)</Label>
                <Input id={`${fieldId}-transporter-gstin-id-optiona`}
                  value={transporterId}
                  onChange={(e) => setTransporterId(e.target.value.toUpperCase())}
                  placeholder="e.g. 27AAAAA1111A1Z1"
                  className={transporterIdInvalid ? 'border-destructive' : undefined}
                />
                {transporterIdInvalid && (
                  <p className="text-xs text-destructive">Must be a valid 15-character GSTIN, or leave blank.</p>
                )}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${fieldId}-transporter-name-optional`} className="text-xs">Transporter Name (optional)</Label>
                <Input id={`${fieldId}-transporter-name-optional`} value={transporterName} onChange={(e) => setTransporterName(e.target.value)} placeholder="Surya Roadlines" />
              </div>
            </div>

            <DialogFooter>
              <Button
                onClick={() => generateEwbMutation.mutate()}
                disabled={
                  generateEwbMutation.isPending ||
                  // Blank is fine - the server calculates it. Only a distance
                  // that was typed and is nonsense blocks the button.
                  (transDistance !== '' && !(Number(transDistance) > 0)) ||
                  (distanceHint === 'none' && transDistance === '') ||
                  transporterIdInvalid ||
                  (transMode === '1' ? !ewbVehicleNo.trim() : (!transDocNo.trim() || !transDocDt))
                }
              >
                {generateEwbMutation.isPending ? 'Generating...' : 'Generate E-Way Bill'}
              </Button>
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>

      {/* Cancel Dialog (Shared for IRN and EWB) */}
      <Dialog open={!!cancelTarget} onOpenChange={(v) => !v && setCancelTarget(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Cancel {cancelTarget?.type === 'einvoice' ? 'E-Invoice (IRN)' : 'E-Way Bill'}</DialogTitle>
          </DialogHeader>
          {cancelTarget && (() => {
            const d = cancelTarget.dispatch;
            const isIrn = cancelTarget.type === 'einvoice';
            const dateRef = isIrn ? d.irnAckDate : d.ewbDate;
            const elapsedHours = dateRef ? (Date.now() - new Date(dateRef).getTime()) / (1000 * 60 * 60) : 0;
            const remainingHours = Math.max(0, 24 - elapsedHours);
            const isLapsed = elapsedHours > 24;
            const hasActiveLinkedEwb = Boolean(isIrn && d.ewbNumber && d.ewbStatus !== 'CANCELLED');

            return (
              <div className="space-y-4">
                {isLapsed ? (
                  <div className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300 space-y-1.5">
                    <div className="font-semibold flex items-center gap-1.5 text-sm">
                      <AlertTriangle className="h-4 w-4 text-rose-600 shrink-0" /> Government 24-Hour Cutoff Passed
                    </div>
                    <p>
                      More than 24 hours have passed since this {isIrn ? 'IRN' : 'E-Way Bill'} was generated ({elapsedHours.toFixed(1)}h ago). The NIC portal will reject direct cancellation.
                    </p>
                    <p className="font-medium">
                      Under GST law, you must issue a <strong>Credit Note (GSTR-1 adjustment)</strong> to adjust or cancel this sale.
                    </p>
                  </div>
                ) : (
                  <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-2.5 text-xs text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300 flex items-center justify-between">
                    <span className="flex items-center gap-1.5 font-medium">
                      <Clock className="h-3.5 w-3.5 text-emerald-600" /> 24-Hour Portal Window:
                    </span>
                    <span className="font-semibold">{remainingHours.toFixed(1)} hours left to cancel</span>
                  </div>
                )}

                {hasActiveLinkedEwb && (
                  <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200 space-y-2">
                    <div className="font-semibold flex items-center gap-1.5 text-sm text-amber-800 dark:text-amber-300">
                      <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0" /> Active E-Way Bill Attached (#{d.ewbNumber})
                    </div>
                    <p>
                      Under GST regulations, an E-Invoice cannot be cancelled while an active E-Way Bill is attached. The E-Way Bill must be cancelled first.
                    </p>
                    <label className="flex items-center gap-2 cursor-pointer font-medium p-1 rounded bg-amber-100/70 dark:bg-amber-900/40">
                      <input
                        type="checkbox"
                        className="h-4 w-4 accent-amber-600 rounded"
                        checked={cancelCascade}
                        onChange={(e) => setCancelCascade(e.target.checked)}
                      />
                      <span>Cancel linked E-Way Bill (#{d.ewbNumber}) together with this invoice</span>
                    </label>
                  </div>
                )}

                <div className="space-y-1.5">
                  <Label htmlFor={`${fieldId}-cancellation-reason-code`} className="text-xs">Cancellation Reason Code</Label>
                  <NativeSelect id={`${fieldId}-cancellation-reason-code`}
                    className="h-10 w-full"
                    value={cancelReason}
                    onChange={(e) => setCancelReason(e.target.value)}
                  >
                    {isIrn ? (
                      <>
                        <option value="1">1 - Duplicate</option>
                        <option value="2">2 - Data Entry Mistake</option>
                        <option value="3">3 - Order Cancelled</option>
                        <option value="4">4 - Others</option>
                      </>
                    ) : (
                      <>
                        <option value="1">1 - Duplicate</option>
                        <option value="2">2 - Order Cancelled</option>
                        <option value="3">3 - Mistake in EWB</option>
                        <option value="4">4 - Others</option>
                      </>
                    )}
                  </NativeSelect>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={`${fieldId}-cancellation-remarks`} className="text-xs">Cancellation Remarks</Label>
                  <Textarea id={`${fieldId}-cancellation-remarks`}
                    value={cancelRemarks}
                    onChange={(e) => setCancelRemarks(e.target.value)}
                    rows={2}
                    className="w-full"
                    placeholder="Explain the reason for cancellation..."
                  />
                </div>

                <DialogFooter className="gap-2 sm:gap-0">
                  {isLapsed ? (
                    <Button
                      variant="outline"
                      className="border-indigo-200 text-indigo-700 hover:bg-indigo-50"
                      onClick={() => {
                        setCancelTarget(null);
                        navigate('/credit-debit-notes');
                      }}
                    >
                      Open Credit Notes
                    </Button>
                  ) : (
                    <Button
                      variant="destructive"
                      onClick={() => (isIrn ? cancelIrnMutation.mutate() : cancelEwbMutation.mutate())}
                      disabled={
                        cancelIrnMutation.isPending ||
                        cancelEwbMutation.isPending ||
                        (hasActiveLinkedEwb && !cancelCascade)
                      }
                    >
                      {cancelIrnMutation.isPending || cancelEwbMutation.isPending
                        ? 'Cancelling on Portal...'
                        : hasActiveLinkedEwb && cancelCascade
                          ? 'Cancel Both (EWB + IRN)'
                          : `Confirm ${isIrn ? 'IRN' : 'EWB'} Cancellation`}
                    </Button>
                  )}
                </DialogFooter>
              </div>
            );
          })()}
        </DialogContent>
      </Dialog>

      {/* Update Vehicle Dialog (VEHEWB) */}
      <Dialog open={!!updateVehTarget} onOpenChange={(v) => !v && setUpdateVehTarget(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Update Lorry / Part-B Details</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <p className="text-xs text-muted-foreground">
              Update the lorry number on active E-Way Bill <strong>#{updateVehTarget?.dispatch.ewbNumber}</strong> on the government portal without cancelling the bill.
            </p>
            <div className="space-y-1.5">
              <Label htmlFor={`${fieldId}-new-vehicle-number`} className="text-xs">New Vehicle Number *</Label>
              <Input id={`${fieldId}-new-vehicle-number`}
                value={newVehicleNo}
                onChange={(e) => setNewVehicleNo(e.target.value.toUpperCase())}
                placeholder="e.g. AP04TT1234"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor={`${fieldId}-from-place`} className="text-xs">From Place *</Label>
                <Input id={`${fieldId}-from-place`} value={vehFromPlace} onChange={(e) => setVehFromPlace(e.target.value)} placeholder="Town name" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${fieldId}-from-state-code`} className="text-xs">From State Code *</Label>
                <Input id={`${fieldId}-from-state-code`} type="number" value={vehFromState} onChange={(e) => setVehFromState(Number(e.target.value))} />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${fieldId}-reason-for-vehicle-change`} className="text-xs">Reason for Vehicle Change</Label>
              <NativeSelect id={`${fieldId}-reason-for-vehicle-change`}
                className="h-10 w-full"
                value={vehReasonCode}
                onChange={(e) => setVehReasonCode(e.target.value)}
              >
                <option value="1">1 - Due to Breakdown</option>
                <option value="2">2 - Due to Transshipment</option>
                <option value="3">3 - Others</option>
                <option value="4">4 - First Time Part-B</option>
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${fieldId}-reason-remarks`} className="text-xs">Reason Remarks</Label>
              <Input id={`${fieldId}-reason-remarks`}
                value={vehReasonRem}
                onChange={(e) => setVehReasonRem(e.target.value)}
                placeholder="e.g. Lorry punctured / engine problem"
              />
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setUpdateVehTarget(null)}>Cancel</Button>
              <Button
                className="bg-sky-600 hover:bg-sky-700 text-white"
                onClick={() => updateVehMutation.mutate()}
                disabled={updateVehMutation.isPending || !newVehicleNo.trim() || !vehFromPlace.trim()}
              >
                {updateVehMutation.isPending ? 'Updating on NIC...' : 'Update Lorry on NIC'}
              </Button>
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>

      {/* Extend Validity Dialog (EXTENDVALIDITY) */}
      <Dialog open={!!extendValTarget} onOpenChange={(v) => !v && setExtendValTarget(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Extend E-Way Bill Validity</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <p className="text-xs text-muted-foreground">
              Extend validity for E-Way Bill <strong>#{extendValTarget?.dispatch.ewbNumber}</strong> due to road delay, mechanical trouble, or weather.
            </p>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor={`${fieldId}-current-vehicle-no`} className="text-xs">Current Vehicle No</Label>
                <Input id={`${fieldId}-current-vehicle-no`} value={extendValTarget?.dispatch.vehicleNumber || ''} disabled className="bg-muted/50" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${fieldId}-remaining-distance-km`} className="text-xs">Remaining Distance (KM) *</Label>
                <Input id={`${fieldId}-remaining-distance-km`}
                  type="number"
                  min="1"
                  max="4000"
                  value={extRemainingDist}
                  onChange={(e) => setExtRemainingDist(Number(e.target.value))}
                />
              </div>
            </div>
            <div className="grid grid-cols-3 gap-3">
              <div className="space-y-1.5 col-span-2">
                <Label htmlFor={`${fieldId}-current-location-town`} className="text-xs">Current Location (Town) *</Label>
                <Input id={`${fieldId}-current-location-town`} value={extFromPlace} onChange={(e) => setExtFromPlace(e.target.value)} placeholder="Town name" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${fieldId}-pin-code`} className="text-xs">PIN Code *</Label>
                <Input id={`${fieldId}-pin-code`} type="number" value={extFromPincode} onChange={(e) => setExtFromPincode(Number(e.target.value))} />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${fieldId}-extension-reason`} className="text-xs">Extension Reason</Label>
              <NativeSelect id={`${fieldId}-extension-reason`}
                className="h-10 w-full"
                value={extRsnCode}
                onChange={(e) => setExtRsnCode(Number(e.target.value))}
              >
                <option value={1}>1 - Natural Calamity / Weather</option>
                <option value={2}>2 - Law and Order / Strike</option>
                <option value={3}>3 - Transshipment Delay</option>
                <option value={4}>4 - Accident / Mechanical Trouble</option>
                <option value={5}>5 - Others</option>
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${fieldId}-extension-remarks`} className="text-xs">Extension Remarks</Label>
              <Input id={`${fieldId}-extension-remarks`}
                value={extRemarks}
                onChange={(e) => setExtRemarks(e.target.value)}
                placeholder="e.g. Highway traffic jam / tyre replacement"
              />
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setExtendValTarget(null)}>Cancel</Button>
              <Button
                className="bg-amber-600 hover:bg-amber-700 text-white"
                onClick={() => extendValMutation.mutate()}
                disabled={extendValMutation.isPending || !(extRemainingDist > 0) || !extFromPlace.trim()}
              >
                {extendValMutation.isPending ? 'Extending on NIC...' : 'Extend Validity on NIC'}
              </Button>
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>

      {/* Payment Dialog */}
      <Dialog open={!!payDispatch} onOpenChange={(v) => !v && setPayDispatch(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Mark as Paid - {payDispatch?.order.buyer?.name}{payDispatch?.order.poNumber ? ` (PO: ${payDispatch.order.poNumber})` : ''}</DialogTitle>
          </DialogHeader>
          
          {payDispatch && (() => {
            const d = payDispatch.dispatch;
            const o = payDispatch.order;
            const invoiceBase = d.weightKg * Number(o.ratePerKg);
            const invoiceGst = o.gstExempt ? 0 : Math.round(invoiceBase * GST_RATE * 100) / 100;
            const invoiceTotal = invoiceBase + invoiceGst;
            const shortageBase = Number(payShortage) || 0;
            const shortageGstAmt = shortageGst(shortageBase, o.gstExempt);
            const tdsAmt = payTdsEnabled ? (Number(payTds) || 0) : 0;
            const netDue = invoiceTotal - shortageBase - shortageGstAmt - tdsAmt;

            return (
              <div className="space-y-4">
                <div className="rounded-lg border bg-muted/30 p-3 space-y-1.5 text-sm">
                  <div className="flex justify-between text-muted-foreground">
                    <span>Invoice Total</span>
                    <span className="font-medium text-foreground">{rupees(invoiceTotal)}</span>
                  </div>
                  {shortageBase > 0 && (
                    <>
                      <div className="flex justify-between text-amber-600 dark:text-amber-500">
                        <span>Shortage Deduction</span>
                        <span>-{rupees(shortageBase)}</span>
                      </div>
                      {shortageGstAmt > 0 && (
                        <div className="flex justify-between text-amber-600 dark:text-amber-500">
                          <span>GST on Shortage (5%)</span>
                          <span>-{rupees(shortageGstAmt)}</span>
                        </div>
                      )}
                    </>
                  )}
                  {payTdsEnabled && Number(payTds) > 0 && (
                    <div className="flex justify-between text-amber-600 dark:text-amber-500">
                      <span>TDS (0.1%)</span>
                      <span>-{rupees(Number(payTds))}</span>
                    </div>
                  )}
                  <div className="flex justify-between font-semibold border-t pt-1.5 border-border">
                    <span>Net Due</span>
                    <span>{rupees(netDue)}</span>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-1.5">
                    <Label htmlFor={`${fieldId}-payment-date`}>Payment Date</Label>
                    <Input id={`${fieldId}-payment-date`} type="date" value={payDate} onChange={(e) => setPayDate(e.target.value)} />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={`${fieldId}-amount-received`}>Amount Received</Label>
                    <div className="relative">
                      <div className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">₹</div>
                      <Input id={`${fieldId}-amount-received`} type="number" step="0.01" className="pl-7" value={payAmount} onChange={(e) => setPayAmount(e.target.value)} />
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-1.5">
                    <Label htmlFor={`${fieldId}-shortage-deduction`}>Shortage Deduction</Label>
                    <div className="relative">
                      <div className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">₹</div>
                      <Input id={`${fieldId}-shortage-deduction`} type="number" step="0.01" className="pl-7" value={payShortage} onChange={(e) => handlePayShortageChange(e.target.value)} placeholder="0" />
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {o.gstExempt
                        ? "Goods value of the buyer's shortage/kata claim (GST exempt)."
                        : "Goods value of the buyer's shortage/kata claim. 5% GST is added on top."}
                    </p>
                  </div>
                  <div className="space-y-1.5">
                    <label className="flex cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        className="h-4 w-4 accent-primary"
                        checked={payTdsEnabled}
                        onChange={(e) => handleTdsToggle(e.target.checked)}
                      />
                      <span className="text-sm font-medium">Deduct TDS (0.1%)</span>
                    </label>
                    <div className="relative">
                      <div className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">₹</div>
                      <Input type="number" step="0.01" className="pl-7" value={payTds} disabled={!payTdsEnabled} onChange={(e) => setPayTds(e.target.value)} placeholder="0" />
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {o.gstExempt
                        ? "0.1% of sale value. Tick to auto-calculate."
                        : "0.1% of sale value (excluding GST). Tick to auto-calculate."}
                    </p>
                  </div>
                </div>
              </div>
            );
          })()}
          
          <DialogFooter>
            <Button variant="outline" onClick={() => setPayDispatch(null)}>Cancel</Button>
            <Button onClick={() => payMutation.mutate()} disabled={payMutation.isPending || !payAmount}>
              {payMutation.isPending ? 'Saving...' : 'Record Payment'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Label + mono value (+ optional sub-line) used in the profitability breakdown. */
/**
 * Rich per-order Pappu P/L panel shown inside the expanded row: a P/L headline,
 * a "where the revenue goes" composition bar, accent-bordered cost tiles, and the
 * date-aware black-seed allocation chips.
 */
export function PappuMarginPanel({ margin }: { margin: PappuMargin }) {
  const isProfit = margin.margin >= 0;
  const pnlText = isProfit ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400';

  // Bar denominator = whichever is larger, so both profit and loss orders fill it.
  const costs = margin.freight + margin.seedCost;
  const denom = Math.max(margin.revenue, costs, 1);
  const width = (v: number) => `${(v / denom) * 100}%`;

  const segments = [
    { key: 'seed', label: 'Black seed', value: margin.seedCost, color: 'bg-amber-500' },
    { key: 'freight', label: 'Freight', value: margin.freight, color: 'bg-slate-400' },
    ...(isProfit ? [{ key: 'margin', label: 'Margin', value: margin.margin, color: 'bg-emerald-500' }] : []),
  ].filter((s) => s.value > 0);

  return (
    <div className="mb-4 overflow-hidden rounded-2xl border border-border/70 bg-card/70 shadow-sm">
      {/* Headline */}
      <div className={cn('flex flex-wrap items-center justify-between gap-3 border-b border-border/60 px-4 py-3', isProfit ? 'bg-emerald-500/[0.06]' : 'bg-rose-500/[0.06]')}>
        <div className="flex items-center gap-3">
          <div className={cn('flex h-10 w-10 items-center justify-center rounded-xl', isProfit ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400' : 'bg-rose-500/15 text-rose-600 dark:text-rose-400')}>
            {isProfit ? <TrendingUp className="h-5 w-5" /> : <TrendingDown className="h-5 w-5" />}
          </div>
          <div>
            <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{isProfit ? 'Profit' : 'Loss'} · this order</div>
            <div className={cn('font-mono text-xl font-extrabold leading-tight tabular-nums', pnlText)}>{isProfit ? '+' : ''}{rupees(margin.margin)}</div>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <div className="rounded-lg border border-border/60 bg-background/70 px-3 py-1.5 text-center">
            <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Margin</div>
            <div className={cn('font-mono text-sm font-bold tabular-nums', pnlText)}>{margin.marginPct}%</div>
          </div>
          <div className="rounded-lg border border-border/60 bg-background/70 px-3 py-1.5 text-center">
            <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Per kg</div>
            <div className={cn('font-mono text-sm font-bold tabular-nums', pnlText)}>{rupees(margin.marginPerKg)}</div>
          </div>
        </div>
      </div>

      {/* Composition bar */}
      <div className="px-4 pt-4">
        <div className="mb-2 flex items-center justify-between">
          <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Where the revenue goes</span>
          <span className="font-mono text-xs font-semibold tabular-nums text-foreground/70">{rupees(margin.revenue)} revenue</span>
        </div>
        <div className="flex h-3.5 w-full gap-0.5 overflow-hidden rounded-full bg-muted">
          {segments.map((s) => (
            <div key={s.key} className={cn('h-full', s.color)} style={{ width: width(s.value) }} title={`${s.label}: ${rupees(s.value)}`} />
          ))}
        </div>
        <div className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1.5">
          {segments.map((s) => (
            <div key={s.key} className="flex items-center gap-1.5">
              <span className={cn('h-2 w-2 rounded-full', s.color)} />
              <span className="text-xs font-medium text-muted-foreground">{s.label}</span>
              <span className="font-mono text-xs font-semibold tabular-nums text-foreground/80">{rupees(s.value)}</span>
            </div>
          ))}
        </div>
      </div>

      {/* Cost tiles */}
      <div className="grid grid-cols-2 gap-2.5 px-4 py-4 sm:grid-cols-3 lg:grid-cols-4">
        <PnlTile accent="bg-sky-500" label="Sale price" value={`${rupees(margin.ratePerKg)}/kg`} sub={`${rupees(margin.revenue)} · incl. freight`} />
        <PnlTile accent="bg-slate-400" label="− Freight" value={`${rupees(margin.freightPerKg)}/kg`} sub={`${rupees(margin.freight)} netted out`} />
        <PnlTile accent="bg-indigo-500" label="= Net realisation" value={rupees(margin.netRealization)} emphasis />
        <PnlTile accent="bg-amber-500" label="− Black seed cost" value={`${rupees(margin.seedCostPerPappuKg)}/kg`} sub={`${rupees(margin.seedCost)} · WAC ${rupees(margin.seedWacPerKg)}/kg`} />
        <PnlTile accent={isProfit ? 'bg-emerald-500' : 'bg-rose-500'} label={isProfit ? 'Net margin' : 'Net loss'} value={rupees(margin.margin)} sub={`${margin.marginPct}% · ${rupees(margin.marginPerKg)}/kg`} emphasis valueClass={pnlText} />
      </div>

      {/* Date-aware seed allocation */}
      {margin.seedBands.length > 0 && (
        <div className="border-t border-border/60 bg-muted/30 px-4 py-3">
          <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Black seed allocated · date-aware (dearest available at sale date)</span>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {margin.seedBands.map((b, i) => (
              <span key={`${b.price}-${i}`} className="inline-flex items-center gap-1.5 rounded-lg border border-amber-200/70 bg-amber-50 px-2.5 py-1 font-mono text-xs text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-300">
                <span className="font-semibold">{toTonnes(b.seedKg).toFixed(2)}t</span>
                <span className="opacity-60">@</span>
                {rupees(b.price)}/kg
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/** Accent-bordered figure tile used in the Pappu P/L panel. */
function PnlTile({ accent, label, value, sub, emphasis, valueClass }: { accent: string; label: string; value: string; sub?: string; emphasis?: boolean; valueClass?: string }) {
  return (
    <div className={cn('relative overflow-hidden rounded-xl border p-3', emphasis ? 'border-border bg-background shadow-sm' : 'border-border/60 bg-background/60')}>
      <span className={cn('absolute inset-y-0 left-0 w-1', accent)} />
      <div className="pl-1.5">
        <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{label}</div>
        <div className={cn('mt-1 font-mono text-sm font-bold tabular-nums', valueClass)}>{value}</div>
        {sub && <div className="mt-0.5 font-mono text-xs text-muted-foreground">{sub}</div>}
      </div>
    </div>
  );
}

/** Compact label + mono figure used inside the shipment panel. */
function Figure({ label, value, valueClass }: { label: string; value: string; valueClass?: string }) {
  return (
    <div className="text-right">
      <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{label}</div>
      <div className={cn('mt-0.5 font-mono text-sm font-semibold tabular-nums', valueClass)}>{value}</div>
    </div>
  );
}

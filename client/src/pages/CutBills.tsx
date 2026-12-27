import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Ban, ChevronDown, FileText, Loader2, Pencil, Plus, Printer, Scissors, Sparkles, Stamp, Truck, Wallet, XCircle } from 'lucide-react';
import { WhatsAppIcon } from '@/components/icons/WhatsAppIcon';
import { api, getErrorMessage } from '@/lib/api';
import { kg, rupees, shortDate } from '@/lib/format';
import { findCompanyVehicle } from '@/lib/calc';
import type { CompanyProfile, Party } from '@/lib/types';
import { usePagedRows } from '@/lib/usePagedRows';
import { renderEwbCountdown } from '@/pages/Reports/IrnEwbReport';
import { helperProblemOf, isActive as permitActive, openPdf, type HelperStatus, type Permit, type Sources, type Status as PermitStatus } from '@/components/ApmcPermitParts';
import { CutBillPermitDialog, requestCutBillPermit, type PermitExtras } from '@/components/CutBillPermitDialog';
import { PageHeader } from '@/components/PageHeader';
import { StatCard } from '@/components/StatCard';
import { PaginationBar } from '@/components/ui/pagination-bar';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { FieldCaption, Label } from '@/components/ui/label';
import { Combobox } from '@/components/ui/combobox';
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SearchInput } from '@/components/ui/search-input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { confirmDialog } from '@/lib/confirm';
import { Switch } from '@/components/ui/switch';
import { NativeSelect } from '@/components/ui/native-select';

// Cut Bill: RVP's purchase invoice (+ inward E-Way Bill) for a farmer (URP)
// purchase, on the approximate weight/price known when the lorry leaves the
// farm. Nil-rated Bill of Supply, like the old Tally bills. Not linked to Stock
// In; the difference is settled later with a credit/debit note. Shows in the
// GST report as nil-rated inward supplies (GSTR-3B table 5).

export interface CutBill {
  id: string;
  billNumber: string;
  billFy: string;
  billDate: string;
  partyId: string | null;
  farmerName: string;
  farmerPhone: string | null;
  driverName: string | null;
  driverPhone: string | null;
  farmerAddress: string;
  farmerPlace: string;
  farmerPincode: number;
  farmerStateCode: number;
  weightKg: number;
  ratePerKg: string;
  totalValue: string;
  vehicleNumber: string | null;
  distanceKm: number;
  ewbNumber: string | null;
  ewbValidUpto: string | null;
  ewbStatus: string | null;
  status: 'ACTIVE' | 'CANCELLED';
  /** Automatic WhatsApp copies also go to the party. */
  whatsappParty?: boolean;
  /** A WhatsApp copy is waiting for the E-Way Bill. */
  whatsappHeld?: boolean;
  /** The APMC permit made from this bill, if any (list only). */
  apmc?: { id: string; status: PermitStatus; portalPermitId: string | null; validUntil: string | null; hasPdf: boolean } | null;
}

type SaveResult = { bill: CutBill; ewbNumber?: string; ewbError?: string; whatsappQueued?: boolean; whatsappHeld?: boolean };
type WaResult = { ok: boolean; skipped?: boolean; error?: string };

const STATES: [number, string][] = [
  [37, 'Andhra Pradesh'], [33, 'Tamil Nadu'], [29, 'Karnataka'], [36, 'Telangana'], [27, 'Maharashtra'],
  [32, 'Kerala'], [21, 'Odisha'], [22, 'Chhattisgarh'], [23, 'Madhya Pradesh'], [24, 'Gujarat'],
  [8, 'Rajasthan'], [9, 'Uttar Pradesh'], [10, 'Bihar'], [19, 'West Bengal'], [20, 'Jharkhand'],
  [30, 'Goa'], [34, 'Puducherry'], [7, 'Delhi'], [6, 'Haryana'], [3, 'Punjab'],
];

const STATE_OPTIONS = STATES.map(([c, n]) => ({ value: String(c), label: n, hint: String(c).padStart(2, '0') }));

/** State from the first two digits of an Indian PIN code (postal circles). */
function stateFromPin(pin: string): number | null {
  if (!/^\d{6}$/.test(pin)) return null;
  const p = Number(pin.slice(0, 2));
  if (pin.startsWith('403')) return 30; // Goa
  if (p >= 60 && p <= 66) return 33; // Tamil Nadu
  if (p >= 67 && p <= 69) return 32; // Kerala
  if (p === 50) return 36; // Telangana
  if (p >= 51 && p <= 53) return 37; // Andhra Pradesh
  if (p >= 56 && p <= 59) return 29; // Karnataka
  if (p >= 40 && p <= 44) return 27; // Maharashtra
  if (p >= 75 && p <= 77) return 21; // Odisha
  if (p === 49) return 22; // Chhattisgarh
  if (p >= 45 && p <= 48) return 23; // Madhya Pradesh
  if (p >= 36 && p <= 39) return 24; // Gujarat
  if (p >= 30 && p <= 34) return 8; // Rajasthan
  if (p >= 20 && p <= 28) return 9; // Uttar Pradesh
  if (p >= 80 && p <= 85) return 10; // Bihar / Jharkhand (Bihar default)
  if (p >= 70 && p <= 74) return 19; // West Bengal
  if (p === 11) return 7; // Delhi
  if (p >= 12 && p <= 13) return 6; // Haryana
  if (p >= 14 && p <= 16) return 3; // Punjab
  return null;
}

const today = () => new Date().toISOString().slice(0, 10);
const EMPTY = {
  invoiceNo: '',
  billDate: today(),
  partyId: '',
  farmerName: '',
  farmerPhone: '',
  farmerAddress: '',
  farmerPlace: '',
  farmerPincode: '',
  farmerStateCode: '37',
  weightKg: '',
  ratePerKg: '',
  vehicleNumber: '',
  distanceKm: '',
  driver: '',
  driverMobile: '',
};
type Form = typeof EMPTY;

/** Inside AP a market fee is due, which only the portal itself can take. */
const AP_CODE = 37;

/** Blank is fine; otherwise a 10-digit Indian mobile, with or without +91. */
const phoneOk = (v: string) => !v.trim() || /^(91|0)?[6-9]\d{9}$/.test(v.replace(/\D/g, ''));
const copiesTo = (b: CutBill) => [b.farmerPhone, b.driverPhone].filter(Boolean).join(' and ');
/** Who gets a copy without pressing Send: the party only when switched on. */
const autoCopiesTo = (b: CutBill) => [b.whatsappParty ? b.farmerPhone : null, b.driverPhone].filter(Boolean).join(' and ');

const ewbActive = (b: CutBill) => !!b.ewbNumber && b.ewbStatus !== 'CANCELLED';

/** Print what the lorry carries: everything raised so far in one PDF, or one document alone. */
function PrintButtons({ bill: b }: { bill: CutBill }) {
  const docs: [string, string][] = [
    ['Invoice', `/cut-bills/${b.id}/pdf`],
    ...(ewbActive(b) ? [['E-Way Bill', `/cut-bills/${b.id}/ewb/pdf`] as [string, string]] : []),
    ...(b.apmc?.hasPdf ? [['APMC permit', `/apmc-permits/${b.apmc.id}/pdf`] as [string, string]] : []),
  ];
  if (docs.length === 1) {
    return (
      <Button size="sm" variant="outline" title="Print invoice" onClick={() => void openPdf(docs[0][1])}>
        <Printer className="h-3.5 w-3.5" /> Invoice
      </Button>
    );
  }
  const all = docs.map(([name]) => name).join(' + ');
  return (
    <div className="flex">
      <Button size="sm" variant="outline" className="rounded-r-none" title={`${all}, in one PDF`} onClick={() => void openPdf(`/cut-bills/${b.id}/pack/pdf`)}>
        <Printer className="h-3.5 w-3.5" /> Print all {docs.length}
      </Button>
      <Popover>
        <PopoverTrigger asChild>
          <Button size="sm" variant="outline" className="rounded-l-none border-l-0 px-1.5" aria-label="Print one document" title="Print one document">
            <ChevronDown className="h-3.5 w-3.5" />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-44 p-1">
          {docs.map(([name, path]) => (
            <PopoverClose asChild key={name}>
              <Button size="sm" variant="ghost" className="w-full justify-start" onClick={() => void openPdf(path)}>{name} only</Button>
            </PopoverClose>
          ))}
        </PopoverContent>
      </Popover>
    </div>
  );
}

export default function CutBills() {
  const qc = useQueryClient();
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ACTIVE' | 'CANCELLED' | ''>('ACTIVE');
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<CutBill | null>(null);
  const [form, setForm] = useState<Form>(EMPTY);
  const [waParty, setWaParty] = useState(false);
  const [busy, setBusy] = useState<'invoice' | 'both' | 'all' | null>(null);
  const [ewbFor, setEwbFor] = useState<CutBill | null>(null);
  const [ewbVehicle, setEwbVehicle] = useState('');
  const [ewbDistance, setEwbDistance] = useState('');
  const [permitFor, setPermitFor] = useState<CutBill | null>(null);
  const [permitExtras, setPermitExtras] = useState<PermitExtras | undefined>();
  const [sendFor, setSendFor] = useState<CutBill | null>(null);
  const [sendParty, setSendParty] = useState('');
  const [sendDriver, setSendDriver] = useState('');
  const [cancelEwbFor, setCancelEwbFor] = useState<CutBill | null>(null);
  const [cancelReason, setCancelReason] = useState('3');
  const [cancelRemarks, setCancelRemarks] = useState('Data entry mistake');

  const { data: bills = [], isLoading } = useQuery({
    queryKey: ['cut-bills', statusFilter],
    queryFn: () => api<CutBill[]>(`/cut-bills${statusFilter ? `?status=${statusFilter}` : ''}`),
    // Follow a permit that is still being made.
    refetchInterval: (q) => (q.state.data?.some((b) => b.apmc && permitActive(b.apmc)) ? 5_000 : false),
  });
  const { data: parties = [] } = useQuery({ queryKey: ['parties'], queryFn: () => api<Party[]>('/parties') });
  const partyOptions = useMemo(
    () => parties.filter((p) => p.type === 'SUPPLIER' || p.type === 'BOTH').map((p) => ({ value: p.id, label: p.name, hint: p.city ?? undefined })),
    [parties],
  );

  // Next invoice number for the chosen date's FY (new bills only).
  const nextNo = useQuery({
    queryKey: ['cut-bills', 'next', form.billDate],
    queryFn: () => api<{ fy: string; next: number }>(`/cut-bills/next-number?date=${form.billDate}`),
    enabled: formOpen && !editing,
  });
  useEffect(() => {
    if (formOpen && !editing && nextNo.data) setForm((f) => ({ ...f, invoiceNo: String(nextNo.data.next) }));
  }, [nextNo.data, formOpen, editing]);

  // Approx distance farmer PIN -> RVP, worked out like a sale's E-Way Bill
  // (earlier bill from the same PIN, else official NIC, else road routing).
  const [distanceTyped, setDistanceTyped] = useState(false);
  const pinReady = /^\d{6}$/.test(form.farmerPincode);
  const distanceQ = useQuery({
    queryKey: ['cut-bills', 'distance', form.farmerPincode],
    queryFn: () => api<{ km: number | null; source: string | null; detail: string | null }>(`/cut-bills/distance?pincode=${form.farmerPincode}`, { timeoutMs: 30_000 }),
    enabled: formOpen && pinReady,
    staleTime: (q) => (q.state.data?.km ? Infinity : 0),
  });
  useEffect(() => {
    if (formOpen && !distanceTyped && distanceQ.data?.km) setForm((f) => ({ ...f, distanceKm: String(distanceQ.data!.km) }));
  }, [distanceQ.data, formOpen, distanceTyped]);

  // Same lookup for the "E-Way Bill later" dialog, when the bill has no distance yet.
  const [ewbDistanceTyped, setEwbDistanceTyped] = useState(false);
  const ewbPin = ewbFor ? String(ewbFor.farmerPincode) : '';
  const ewbDistanceQ = useQuery({
    queryKey: ['cut-bills', 'distance', ewbPin],
    queryFn: () => api<{ km: number | null; source: string | null; detail: string | null }>(`/cut-bills/distance?pincode=${ewbPin}`, { timeoutMs: 30_000 }),
    enabled: !!ewbFor && !ewbFor.distanceKm,
    // A failed lookup is asked again next time; a found distance is kept.
    staleTime: (q) => (q.state.data?.km ? Infinity : 0),
  });
  const ewbAutoKm = ewbFor?.distanceKm || ewbDistanceQ.data?.km || 0;
  const ewbDistanceShown = ewbDistanceTyped ? ewbDistance : ewbAutoKm ? String(ewbAutoKm) : '';

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return bills;
    return bills.filter((b) =>
      [b.billNumber, b.farmerName, b.farmerPlace, b.vehicleNumber ?? '', b.ewbNumber ?? ''].some((s) => s.toLowerCase().includes(q)),
    );
  }, [bills, search]);

  const stats = useMemo(() => {
    const active = filtered.filter((b) => b.status === 'ACTIVE');
    return {
      count: active.length,
      weight: active.reduce((a, b) => a + b.weightKg, 0),
      value: active.reduce((a, b) => a + Number(b.totalValue), 0),
      ewb: active.filter(ewbActive).length,
    };
  }, [filtered]);

  const { page, setPage, pageSize, setPageSize, totalPages, total, pageRows = [] } = usePagedRows(filtered, 50);
  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ['cut-bills'] });
    void qc.invalidateQueries({ queryKey: ['gst-report'] });
  };

  // For "Invoice + E-Way Bill + APMC": can a permit be made, and the usual driver.
  const apmcStatus = useQuery({
    queryKey: ['apmc-permits', 'status'],
    queryFn: () => api<HelperStatus>('/apmc-permits/status'),
    enabled: formOpen && !editing,
  });
  const apmcSources = useQuery({
    queryKey: ['apmc-permits', 'sources'],
    queryFn: () => api<Sources>('/apmc-permits/sources'),
    enabled: formOpen && !editing,
  });
  const lastPermit = apmcSources.data?.last;
  const helperProblem = helperProblemOf(apmcStatus.data);
  const apmcBlocked =
    Number(form.farmerStateCode) === AP_CODE ? 'Farmer inside AP: permit is made on the portal'
    : !apmcStatus.data ? 'Checking the APMC helper'
    : !apmcStatus.data.keySet ? 'APMC helper is not set up yet'
    : helperProblem ? 'APMC helper is not answering now'
    : null;

  const openPermit = (b: CutBill, extras?: PermitExtras) => { setPermitExtras(extras); setPermitFor(b); };

  /** The E-Way Bill is done, so the APMC permit is next, with the same details. */
  const permitNext = async (b: CutBill) => {
    if (b.apmc?.portalPermitId) return;
    if (b.farmerStateCode === AP_CODE) {
      toast.info('APMC permit: this farmer is inside Andhra Pradesh, where a market fee is due. Make that permit on the portal.', { duration: 10_000 });
      return;
    }
    const st = await api<HelperStatus>('/apmc-permits/status').catch(() => null);
    if (st && !st.keySet) {
      toast.info('The APMC permit is next, but the APMC helper is not set up yet. Use the APMC button on the row once it is.', { duration: 10_000 });
      return;
    }
    openPermit(b);
  };

  const genEwb = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) =>
      api<{ message: string; ewbNumber: string; cutBill: CutBill; whatsappQueued?: boolean }>(`/cut-bills/${id}/ewb`, { method: 'POST', body, timeoutMs: 90_000 }),
    onSuccess: (r) => { toast.success(`E-Way Bill ${r.ewbNumber} generated`); if (r.whatsappQueued) toast.info(`Sending the document on WhatsApp to ${autoCopiesTo(r.cutBill)}`); setEwbFor(null); invalidate(); void permitNext({ ...r.cutBill, apmc: ewbFor?.apmc }); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  const cancelEwb = useMutation({
    mutationFn: (id: string) =>
      api(`/cut-bills/${id}/ewb/cancel`, { method: 'POST', body: { cancelReason, cancelRemarks }, timeoutMs: 90_000 }),
    onSuccess: () => { toast.success('E-Way Bill cancelled'); setCancelEwbFor(null); invalidate(); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  const cancelBill = useMutation({
    mutationFn: (id: string) => api(`/cut-bills/${id}/cancel`, { method: 'POST' }),
    onSuccess: () => { toast.success('Cut bill cancelled'); invalidate(); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const sendWa = useMutation({
    mutationFn: ({ id, ...body }: { id: string; phone: string | null; driverPhone: string | null }) =>
      api<WaResult>(`/cut-bills/${id}/whatsapp`, { method: 'POST', body, timeoutMs: 90_000 }),
    onSuccess: (r) => {
      setSendFor(null);
      if (r.ok) toast.success('Cut bill sent on WhatsApp');
      else toast.info(`Not sent: ${r.error ?? 'the WhatsApp template is not approved yet'}`);
      invalidate();
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const openSend = (b: CutBill) => { setSendFor(b); setSendParty(b.farmerPhone ?? ''); setSendDriver(b.driverPhone ?? ''); };
  const sendCopies = () => {
    if (!sendFor) return;
    if (!sendParty.trim() && !sendDriver.trim()) return toast.error('Enter the party or the driver number');
    if (!phoneOk(sendParty) || !phoneOk(sendDriver)) return toast.error('Enter 10-digit mobile numbers');
    sendWa.mutate({ id: sendFor.id, phone: sendParty.trim() || null, driverPhone: sendDriver.trim() || null });
  };

  const set = (k: keyof Form, v: string) => setForm((f) => ({ ...f, [k]: v }));

  const openNew = () => { setEditing(null); setDistanceTyped(false); setKnmFilled(''); setWaParty(false); setForm({ ...EMPTY, billDate: today() }); setFormOpen(true); };
  const openEdit = (b: CutBill) => {
    setEditing(b);
    setWaParty(!!b.whatsappParty);
    setDistanceTyped(b.distanceKm > 0);
    setForm({
      invoiceNo: b.billNumber,
      billDate: b.billDate.slice(0, 10),
      partyId: b.partyId ?? '',
      farmerName: b.farmerName,
      farmerPhone: b.farmerPhone ?? '',
      farmerAddress: b.farmerAddress,
      farmerPlace: b.farmerPlace,
      farmerPincode: String(b.farmerPincode),
      farmerStateCode: String(b.farmerStateCode),
      weightKg: String(b.weightKg),
      ratePerKg: String(Number(b.ratePerKg)),
      vehicleNumber: b.vehicleNumber ?? '',
      distanceKm: b.distanceKm ? String(b.distanceKm) : '',
      driver: b.driverName ?? '',
      driverMobile: b.driverPhone ?? '',
    });
    setKnmFilled('');
    setFormOpen(true);
  };

  // Our own (KNM) lorries: the driver comes from the vehicle list in Settings the
  // moment the number is complete. Changing to another lorry takes him out again,
  // so a bill never goes to the wrong driver.
  const { data: company } = useQuery({ queryKey: ['company'], queryFn: () => api<CompanyProfile>('/settings/company') });
  const [knmFilled, setKnmFilled] = useState('');
  const knmVehicle = findCompanyVehicle(form.vehicleNumber, company?.companyVehicles);
  const setVehicle = (v: string) => {
    const vehicleNumber = v.toUpperCase().replace(/\s+/g, '');
    const knm = findCompanyVehicle(vehicleNumber, company?.companyVehicles);
    if (knm) {
      setKnmFilled(knm.number);
      setForm((f) => ({ ...f, vehicleNumber, driver: knm.driverName, driverMobile: knm.driverPhone }));
    } else if (knmFilled) {
      setKnmFilled('');
      setForm((f) => ({ ...f, vehicleNumber, driver: '', driverMobile: '' }));
    } else set('vehicleNumber', vehicleNumber);
  };

  /** Picking a party fills the farmer's details from the Parties master. */
  const pickParty = (id: string) => {
    const p = parties.find((x) => x.id === id);
    if (!p) { set('partyId', ''); return; }
    const code = p.gstin && /^\d{2}/.test(p.gstin)
      ? Number(p.gstin.slice(0, 2))
      : STATES.find(([, n]) => n.toLowerCase() === (p.state ?? '').toLowerCase())?.[0];
    setForm((f) => ({
      ...f,
      partyId: id,
      farmerName: p.name,
      farmerPhone: p.phone ?? f.farmerPhone,
      farmerAddress: p.address ?? f.farmerAddress,
      farmerPlace: p.city ?? f.farmerPlace,
      farmerPincode: p.pincode ?? f.farmerPincode,
      farmerStateCode: code ? String(code) : f.farmerStateCode,
    }));
  };

  const weight = Number(form.weightKg) || 0;
  const rate = Number(form.ratePerKg) || 0;
  const amount = Math.round(weight * rate * 100) / 100;

  /** Third leg of "Invoice + E-Way Bill + APMC". The window shows its progress, or lets it be tried again. */
  const raisePermit = async (bill: CutBill) => {
    const extras: PermitExtras = {
      driver: form.driver,
      mobile: form.driverMobile,
      town: bill.farmerPlace,
      vehicleType: 'HMV',
      village: lastPermit?.destinationVillage ?? 'MPL',
      whatsappBill: !!autoCopiesTo(bill),
    };
    try {
      const p = await requestCutBillPermit(bill, extras);
      qc.setQueryData<Permit[]>(['apmc-permits', 'list'], (rows) => [p, ...(rows ?? [])]);
      void qc.invalidateQueries({ queryKey: ['apmc-permits'] });
      if (autoCopiesTo(bill)) toast.info(`WhatsApp to ${autoCopiesTo(bill)} goes once the APMC permit is ready, with all three documents`);
      openPermit({ ...bill, apmc: { id: p.id, status: p.status, portalPermitId: null, validUntil: null, hasPdf: false } }, extras);
    } catch (e) {
      toast.error(`The APMC permit was not started: ${getErrorMessage(e)}`, { duration: 12_000 });
      openPermit(bill, extras);
    }
  };

  const submit = async (mode: 'invoice' | 'both' | 'all') => {
    if (!form.farmerName.trim()) return toast.error('Farmer name is required');
    if (!form.farmerAddress.trim() || !form.farmerPlace.trim()) return toast.error('Village and town are required');
    if (!/^\d{6}$/.test(form.farmerPincode.trim())) return toast.error('Enter a 6-digit pincode');
    if (weight <= 0 || rate <= 0) return toast.error('Enter the weight and the rate');
    if (mode !== 'invoice' && !form.vehicleNumber.trim()) return toast.error('The E-Way Bill needs the vehicle number');
    if (waParty && (!editing || editing.whatsappHeld) && !form.farmerPhone.trim()) return toast.error('Enter the party phone, or switch off its WhatsApp copy');
    if (!phoneOk(form.farmerPhone)) return toast.error('Enter a 10-digit party number, or leave it blank');
    if (!phoneOk(form.driverMobile)) return toast.error('Enter a 10-digit driver number, or leave it blank');
    if (mode === 'all') {
      if (form.driver.trim().length < 2) return toast.error('The APMC permit needs the driver or transporter name');
      if (!form.driverMobile.trim()) return toast.error("The APMC permit needs the driver's 10-digit mobile number");
    }
    const body = {
      billDate: form.billDate,
      partyId: form.partyId || null,
      farmerName: form.farmerName,
      farmerPhone: form.farmerPhone.trim() || null,
      farmerAddress: form.farmerAddress,
      farmerPlace: form.farmerPlace,
      farmerPincode: Number(form.farmerPincode),
      farmerStateCode: Number(form.farmerStateCode),
      weightKg: Math.round(weight),
      ratePerKg: rate,
      vehicleNumber: form.vehicleNumber || null,
      driverName: form.driver.trim() || null,
      driverPhone: form.driverMobile.trim() || null,
      distanceKm: Number(form.distanceKm) || 0,
      withEwb: mode !== 'invoice',
      withApmc: mode === 'all',
      whatsappParty: waParty,
    };
    setBusy(mode);
    try {
      const r = editing
        ? await api<SaveResult>(`/cut-bills/${editing.id}`, { method: 'PUT', body })
        : await api<SaveResult>('/cut-bills', { method: 'POST', body, timeoutMs: 90_000 });
      if (editing) toast.success(`Invoice ${r.bill.billNumber} updated`);
      else if (r.ewbNumber) toast.success(`Invoice ${r.bill.billNumber} raised with E-Way Bill ${r.ewbNumber}`);
      else if (r.ewbError) toast.error(`Invoice ${r.bill.billNumber} raised, but the E-Way Bill failed: ${r.ewbError}. Retry from the E-Way Bill button on the row.${r.whatsappHeld ? ' No WhatsApp has been sent; it goes once the E-Way Bill is made.' : ''}`, { duration: 12_000 });
      else toast.success(`Invoice ${r.bill.billNumber} raised`);
      if (!editing && r.whatsappQueued) toast.info(`Sending the document on WhatsApp to ${autoCopiesTo(r.bill)}`);
      setFormOpen(false);
      invalidate();
      if (r.ewbNumber && mode === 'all') await raisePermit(r.bill);
      else if (r.ewbNumber) void permitNext(r.bill);
    } catch (e) {
      toast.error(getErrorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const openEwb = (b: CutBill) => { setEwbFor(b); setEwbVehicle(b.vehicleNumber ?? ''); setEwbDistance(''); setEwbDistanceTyped(false); };

  return (
    <div className="space-y-6">
      <PageHeader
        icon={Scissors}
        title="Cut Bill"
        description="Invoice, inward E-Way Bill and APMC permit for farmer (URP) purchases, on the approximate weight and price at loading. Separate from Stock In: settle the difference later with a credit/debit note."
        actions={<Button onClick={openNew}><Plus className="h-4 w-4" /> Raise Invoice</Button>}
      />

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4 stagger">
        <StatCard label="Invoices" value={String(stats.count)} icon={FileText} tone="amber" />
        <StatCard label="Billed weight" value={kg(stats.weight)} icon={Truck} tone="forest" />
        <StatCard label="Billed value" value={rupees(stats.value)} icon={Wallet} tone="taupe" />
        <StatCard label="Active E-Way Bills" value={String(stats.ewb)} icon={Sparkles} tone="gold" />
      </div>

      <div className="rounded-2xl border bg-card shadow-sm overflow-hidden">
        <div className="flex flex-wrap items-center gap-3 border-b p-3">
          <SearchInput value={search} onValueChange={setSearch} placeholder="Search invoice, farmer, place, vehicle, EWB…" className="w-72" />
          <div className="flex gap-1">
            {([['ACTIVE', 'Active'], ['CANCELLED', 'Cancelled'], ['', 'All']] as const).map(([v, l]) => (
              <Button key={l} size="sm" variant={statusFilter === v ? 'default' : 'outline'} onClick={() => setStatusFilter(v)}>{l}</Button>
            ))}
          </div>
        </div>
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Inv No.</TableHead>
                <TableHead>Date</TableHead>
                <TableHead>Farmer</TableHead>
                <TableHead className="text-right">Weight</TableHead>
                <TableHead className="text-right">Rate</TableHead>
                <TableHead className="text-right">Amount</TableHead>
                <TableHead>Vehicle</TableHead>
                <TableHead>E-Way Bill</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {isLoading && (
                <TableRow><TableCell colSpan={9} className="py-8 text-center text-muted-foreground">Loading…</TableCell></TableRow>
              )}
              {!isLoading && filtered.length === 0 && (
                <TableRow><TableCell colSpan={9} className="py-8 text-center text-muted-foreground">No invoices yet. Click "Raise Invoice".</TableCell></TableRow>
              )}
              {pageRows.map((b) => {
                const cancelled = b.status === 'CANCELLED';
                return (
                  <TableRow key={b.id} className={cancelled ? 'opacity-60' : ''}>
                    <TableCell className="whitespace-nowrap">
                      <span className="font-mono text-sm font-semibold">{b.billNumber}</span>
                      <span className="ml-1 text-xs text-muted-foreground">{b.billFy}</span>
                      {cancelled && <Badge variant="destructive" className="ml-2 text-xs">Cancelled</Badge>}
                    </TableCell>
                    <TableCell className="whitespace-nowrap">{shortDate(b.billDate)}</TableCell>
                    <TableCell>
                      <div className="font-medium">{b.farmerName}</div>
                      <div className="text-xs text-muted-foreground">{b.farmerAddress}, {b.farmerPlace}</div>
                    </TableCell>
                    <TableCell className="text-right font-mono">{kg(b.weightKg)}</TableCell>
                    <TableCell className="text-right font-mono">{Number(b.ratePerKg).toFixed(2)}</TableCell>
                    <TableCell className="text-right font-mono">{rupees(b.totalValue)}</TableCell>
                    <TableCell className="text-xs whitespace-nowrap">
                      <div>{b.vehicleNumber || '-'}</div>
                      <div className="text-muted-foreground">{b.distanceKm ? `${b.distanceKm} km` : ''}</div>
                    </TableCell>
                    <TableCell>
                      {b.ewbNumber ? (
                        <div className="flex flex-col gap-0.5">
                          <Badge variant={b.ewbStatus === 'CANCELLED' ? 'destructive' : 'success'} className="w-fit font-mono text-xs">
                            {b.ewbNumber}
                          </Badge>
                          {renderEwbCountdown(b.ewbValidUpto, b.ewbStatus === 'CANCELLED')}
                          {b.apmc?.portalPermitId && (
                            <Badge variant="success" className="w-fit font-mono text-xs">APMC {b.apmc.portalPermitId}</Badge>
                          )}
                        </div>
                      ) : (
                        <Badge variant="secondary" className="text-xs font-normal">No EWB</Badge>
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-1">
                        <PrintButtons bill={b} />
                        {!b.apmc?.hasPdf && !cancelled && ewbActive(b) && b.farmerStateCode !== AP_CODE && (
                          <Button size="sm" title="APMC permit with the same details" onClick={() => openPermit(b)}>
                            {b.apmc && permitActive(b.apmc) ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Stamp className="h-3.5 w-3.5" />} APMC
                          </Button>
                        )}
                        {!cancelled && (
                          <Button
                            size="sm"
                            variant="ghost"
                            title={copiesTo(b) ? `Send on WhatsApp to ${copiesTo(b)}` : 'Send on WhatsApp'}
                            aria-label={`Send cut bill ${b.billNumber} on WhatsApp`}
                            disabled={sendWa.isPending && sendWa.variables?.id === b.id}
                            onClick={() => openSend(b)}
                          >
                            {sendWa.isPending && sendWa.variables?.id === b.id
                              ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              : <WhatsAppIcon className="h-3.5 w-3.5 text-emerald-600" />}
                          </Button>
                        )}
                        {!cancelled && !ewbActive(b) && (
                          <>
                            <Button size="sm" onClick={() => openEwb(b)}><Sparkles className="h-3.5 w-3.5" /> E-Way Bill</Button>
                            <Button size="sm" variant="ghost" title="Edit" onClick={() => openEdit(b)}><Pencil className="h-3.5 w-3.5" /></Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              title="Cancel invoice"
                              disabled={cancelBill.isPending}
                              onClick={async () => {
                                if (await confirmDialog(`Cancel invoice ${b.billNumber}? The number is kept and it drops out of the GST report.`)) cancelBill.mutate(b.id);
                              }}
                            >
                              <Ban className="h-3.5 w-3.5 text-rose-600" />
                            </Button>
                          </>
                        )}
                        {ewbActive(b) && (
                          <Button size="sm" variant="ghost" title="Cancel E-Way Bill" onClick={() => setCancelEwbFor(b)}>
                            <XCircle className="h-3.5 w-3.5 text-rose-600" />
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
        <PaginationBar page={page} setPage={setPage} pageSize={pageSize} setPageSize={setPageSize} totalPages={totalPages} total={total} />
      </div>

      {/* Raise / edit invoice */}
      <Dialog open={formOpen} onOpenChange={(o) => !busy && setFormOpen(o)}>
        <DialogContent className="sm:max-w-5xl max-h-[92vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{editing ? `Edit Invoice ${editing.billNumber}` : 'Raise Invoice - Cut Bill'}</DialogTitle>
          </DialogHeader>

          <div className="space-y-6">
            <section className="grid gap-4 sm:grid-cols-3">
              <div className="space-y-1.5">
                <FieldCaption>Invoice No.</FieldCaption>
                <div className="flex h-9 items-center rounded-md border bg-muted/40 px-3 font-mono font-semibold">
                  {form.invoiceNo || '…'}
                  {!editing && nextNo.data && <span className="ml-2 text-xs font-normal text-muted-foreground">FY {nextNo.data.fy}, automatic</span>}
                </div>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="cut-bills-date">Date</Label>
                <Input id="cut-bills-date" type="date" value={form.billDate} onChange={(e) => set('billDate', e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="cut-bills-pick-from-parties-optional">Pick from Parties (optional)</Label>
                <Combobox id="cut-bills-pick-from-parties-optional" options={partyOptions} value={form.partyId} onChange={pickParty} placeholder="Or type the farmer below" searchPlaceholder="Search party…" className="w-full" />
              </div>
            </section>

            <section className="space-y-3">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Supplier (Bill from)</h3>
              <div className="grid gap-4 sm:grid-cols-3">
                <div className="space-y-1.5">
                  <Label htmlFor="cut-bills-farmer-name">Farmer name</Label>
                  <Input id="cut-bills-farmer-name" value={form.farmerName} onChange={(e) => set('farmerName', e.target.value)} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="cut-bills-village-dispatch-from">Village (dispatch from)</Label>
                  <Input id="cut-bills-village-dispatch-from" value={form.farmerAddress} onChange={(e) => set('farmerAddress', e.target.value)} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="cut-bills-town">Town</Label>
                  <Input id="cut-bills-town" value={form.farmerPlace} onChange={(e) => set('farmerPlace', e.target.value)} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="cut-bills-pincode">Pincode</Label>
                  <Input id="cut-bills-pincode"
                    inputMode="numeric"
                    maxLength={6}
                    value={form.farmerPincode}
                    onChange={(e) => {
                      const pin = e.target.value.replace(/\D/g, '');
                      const st = stateFromPin(pin);
                      setForm((f) => ({ ...f, farmerPincode: pin, ...(st ? { farmerStateCode: String(st) } : {}) }));
                    }}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="cut-bills-state">State</Label>
                  <Combobox id="cut-bills-state"
                    options={STATE_OPTIONS}
                    value={form.farmerStateCode}
                    onChange={(v) => v && set('farmerStateCode', v)}
                    placeholder="Select state"
                    searchPlaceholder="Search state…"
                    className="w-full"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="cb-party-phone">Party phone</Label>
                  <Input
                    id="cb-party-phone"
                    type="tel"
                    inputMode="tel"
                    placeholder="10-digit mobile, optional"
                    value={form.farmerPhone}
                    onChange={(e) => set('farmerPhone', e.target.value.replace(/[^\d+\s]/g, ''))}
                  />
                  {(!editing || editing.whatsappHeld) && (
                    <div className="flex items-center justify-between gap-3 pt-1">
                      <Label htmlFor="cb-wa-party" className="cursor-pointer">Send WhatsApp to party</Label>
                      <Switch
                        id="cb-wa-party"
                        checked={waParty}
                        onCheckedChange={() => setWaParty((v) => !v)}
                       />
                    </div>
                  )}
                  <p className="text-xs text-muted-foreground">
                    {editing && !editing.whatsappHeld
                      ? 'Saved on the bill. Use the WhatsApp button on the row to send.'
                      : waParty
                        ? 'Gets one PDF. If an E-Way Bill is asked for, it goes only after that is made.'
                        : 'Nothing is sent to the party.'}
                  </p>
                </div>
              </div>
            </section>

            <section className="space-y-3">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Tamarind Seed (HSN 1207, nil-rated)</h3>
              <div className="grid gap-4 sm:grid-cols-3">
                <div className="space-y-1.5">
                  <Label htmlFor="cut-bills-weight-kg">Weight (kg)</Label>
                  <Input id="cut-bills-weight-kg" inputMode="numeric" value={form.weightKg} onChange={(e) => set('weightKg', e.target.value.replace(/\D/g, ''))} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="cut-bills-rate-rs-kg">Rate (Rs/kg)</Label>
                  <Input id="cut-bills-rate-rs-kg" inputMode="decimal" value={form.ratePerKg} onChange={(e) => set('ratePerKg', e.target.value.replace(/[^\d.]/g, ''))} />
                </div>
                <div className="space-y-1.5">
                  <FieldCaption>Amount</FieldCaption>
                  <div className="flex h-9 items-center rounded-md border bg-muted/40 px-3 font-mono font-semibold">{rupees(amount)}</div>
                </div>
              </div>
            </section>

            <section className="space-y-3">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Lorry (needed for the E-Way Bill and APMC)</h3>
              <div className="grid gap-4 sm:grid-cols-3">
                <div className="space-y-1.5">
                  <Label htmlFor="cut-bills-vehicle-number">Vehicle number</Label>
                  <Input id="cut-bills-vehicle-number" value={form.vehicleNumber} onChange={(e) => setVehicle(e.target.value)} />
                  {knmVehicle && <p className="text-xs text-muted-foreground">{knmVehicle.driverPhone ? 'KNM lorry: driver filled in from Settings.' : 'KNM lorry, but Settings has no driver number for it.'}</p>}
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="cut-bills-distance-to-rvp-km">Distance to RVP (km)</Label>
                  <div className="relative">
                    <Input id="cut-bills-distance-to-rvp-km"
                      inputMode="numeric"
                      value={form.distanceKm}
                      onChange={(e) => { setDistanceTyped(true); set('distanceKm', e.target.value.replace(/\D/g, '')); }}
                      placeholder={pinReady ? (distanceQ.isFetching ? 'Working out…' : 'Automatic') : 'Fills in from the pincode'}
                    />
                    {distanceQ.isFetching && <Loader2 className="absolute right-2 top-2.5 h-4 w-4 animate-spin text-muted-foreground" />}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {distanceTyped
                      ? <>Typed by hand. <Button type="button" variant="link" size="inline" onClick={() => { setDistanceTyped(false); if (distanceQ.data?.km) set('distanceKm', String(distanceQ.data.km)); }}>Use automatic</Button></>
                      : distanceQ.data?.km
                        ? `Automatic: ${distanceQ.data.detail}`
                        : pinReady && !distanceQ.isFetching
                          ? 'Leave it blank. The E-Way Bill portal works it out from the pincode.'
                          : 'Worked out from the pincode, like on sales.'}
                  </p>
                </div>
                <div className="space-y-1.5 sm:col-start-1">
                  <Label htmlFor="cb-driver">Driver name</Label>
                  <Input id="cb-driver" value={form.driver} onChange={(e) => set('driver', e.target.value)} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="cb-driver-mobile">Driver phone (gets a WhatsApp copy)</Label>
                  <Input id="cb-driver-mobile" type="tel" inputMode="tel" value={form.driverMobile} placeholder="10-digit mobile, optional" onChange={(e) => set('driverMobile', e.target.value.replace(/[^\d+\s]/g, ''))} />
                </div>
              </div>
            </section>
          </div>

          <DialogFooter className="gap-2 sm:justify-between">
            <Button variant="outline" onClick={() => setFormOpen(false)} disabled={!!busy}>Close</Button>
            {editing ? (
              <Button onClick={() => void submit('invoice')} disabled={!!busy}>
                {busy && <Loader2 className="h-4 w-4 animate-spin" />} Save changes
              </Button>
            ) : (
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" className="h-auto py-2 text-left" onClick={() => void submit('invoice')} disabled={!!busy}>
                  {busy === 'invoice' ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileText className="h-4 w-4" />}
                  <div>
                    <div className="font-medium">Invoice only</div>
                    <div className="text-xs font-normal text-muted-foreground">E-Way Bill can be raised later</div>
                  </div>
                </Button>
                <Button className="h-auto py-2 text-left bg-emerald-600 hover:bg-emerald-700 text-white" onClick={() => void submit('both')} disabled={!!busy}>
                  {busy === 'both' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
                  <div>
                    <div className="font-medium">Invoice + E-Way Bill</div>
                    <div className="text-xs font-normal text-white/80">Raises both in one go</div>
                  </div>
                </Button>
                <Button className="h-auto py-2 text-left" onClick={() => void submit('all')} disabled={!!busy || !!apmcBlocked}>
                  {busy === 'all' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Stamp className="h-4 w-4" />}
                  <div>
                    <div className="font-medium">Invoice + E-Way Bill + APMC</div>
                    <div className="text-xs font-normal opacity-80">{apmcBlocked ?? 'All three, in one PDF'}</div>
                  </div>
                </Button>
              </div>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Generate EWB later */}
      <Dialog open={!!ewbFor} onOpenChange={(o) => !o && setEwbFor(null)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader><DialogTitle>E-Way Bill for Invoice {ewbFor?.billNumber}</DialogTitle></DialogHeader>
          {ewbFor && (
            <div className="space-y-4 text-sm">
              <p className="text-muted-foreground">
                Inward from {ewbFor.farmerName} (URP), {kg(ewbFor.weightKg)} worth {rupees(ewbFor.totalValue)}.
              </p>
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="cut-bills-vehicle-number-2">Vehicle number</Label>
                  <Input id="cut-bills-vehicle-number-2" value={ewbVehicle} onChange={(e) => setEwbVehicle(e.target.value.toUpperCase().replace(/\s+/g, ''))} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="ewb-distance">Distance to RVP (km)</Label>
                  <Input
                    id="ewb-distance"
                    inputMode="numeric"
                    value={ewbDistanceShown}
                    placeholder={ewbDistanceQ.isFetching ? 'Working out…' : 'Automatic'}
                    onChange={(e) => { setEwbDistanceTyped(true); setEwbDistance(e.target.value.replace(/\D/g, '')); }}
                  />
                  <p className="text-xs text-muted-foreground">
                    {ewbDistanceTyped
                      ? <>Typed by hand. <Button type="button" variant="link" size="inline" onClick={() => setEwbDistanceTyped(false)}>Use automatic</Button></>
                      : ewbAutoKm
                        ? `Filled in from pincode ${ewbPin}.`
                        : ewbDistanceQ.isFetching
                          ? `Working it out from pincode ${ewbPin}.`
                          : 'Leave it blank. The E-Way Bill portal works it out from the pincode.'}
                  </p>
                </div>
              </div>
              {ewbFor.whatsappHeld && autoCopiesTo(ewbFor) && (
                <p className="text-muted-foreground">The WhatsApp copy to {autoCopiesTo(ewbFor)} goes once this is generated.</p>
              )}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setEwbFor(null)}>Close</Button>
            <Button
              disabled={genEwb.isPending || !ewbVehicle.trim()}
              onClick={() => ewbFor && genEwb.mutate({ id: ewbFor.id, body: { vehicleNumber: ewbVehicle, transDistance: Number(ewbDistanceShown) || undefined, transMode: '1' } })}
            >
              {genEwb.isPending && <Loader2 className="h-4 w-4 animate-spin" />} Generate E-Way Bill
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {permitFor && (
        <CutBillPermitDialog key={permitFor.id} bill={permitFor} extras={permitExtras} onClose={() => { setPermitFor(null); invalidate(); }} />
      )}

      {/* Send on WhatsApp */}
      <Dialog open={!!sendFor} onOpenChange={(o) => !o && setSendFor(null)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader><DialogTitle>Send cut bill {sendFor?.billNumber} on WhatsApp</DialogTitle></DialogHeader>
          <form id="cb-send" className="grid gap-4 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); sendCopies(); }}>
            <div className="space-y-1.5">
              <Label htmlFor="cb-send-party">Party phone</Label>
              <Input id="cb-send-party" type="tel" inputMode="tel" value={sendParty} onChange={(e) => setSendParty(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cb-send-driver">Driver phone</Label>
              <Input id="cb-send-driver" type="tel" inputMode="tel" value={sendDriver} onChange={(e) => setSendDriver(e.target.value)} />
            </div>
            <p className="text-sm text-muted-foreground sm:col-span-2">
              Both get one PDF: the invoice{sendFor && ewbActive(sendFor) ? ', the E-Way Bill' : ''}{sendFor?.apmc?.hasPdf ? ', the APMC permit' : ''}. Leave a number blank to skip that person.
            </p>
          </form>
          <DialogFooter>
            <Button variant="outline" onClick={() => setSendFor(null)}>Close</Button>
            <Button type="submit" form="cb-send" disabled={sendWa.isPending}>
              {sendWa.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <WhatsAppIcon className="h-4 w-4" />} Send
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Cancel EWB */}
      <Dialog open={!!cancelEwbFor} onOpenChange={(o) => !o && setCancelEwbFor(null)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader><DialogTitle>Cancel E-Way Bill {cancelEwbFor?.ewbNumber}</DialogTitle></DialogHeader>
          <div className="space-y-4 text-sm">
            <p className="text-muted-foreground">An E-Way Bill can only be cancelled within 24 hours of generating it. The invoice stays; edit or cancel it afterwards.</p>
            <div className="space-y-1.5">
              <Label htmlFor="cut-bills-reason">Reason</Label>
              <NativeSelect id="cut-bills-reason" value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} className="h-9 w-full">
                <option value="1">Duplicate</option>
                <option value="2">Order cancelled</option>
                <option value="3">Data entry mistake</option>
                <option value="4">Others</option>
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cut-bills-remarks">Remarks</Label>
              <Input id="cut-bills-remarks" value={cancelRemarks} onChange={(e) => setCancelRemarks(e.target.value)} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCancelEwbFor(null)}>Close</Button>
            <Button variant="destructive" disabled={cancelEwb.isPending} onClick={() => cancelEwbFor && cancelEwb.mutate(cancelEwbFor.id)}>
              {cancelEwb.isPending && <Loader2 className="h-4 w-4 animate-spin" />} Cancel E-Way Bill
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

import React, { Fragment, useMemo, useRef, useState, useEffect, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Plus, FileText, Pencil, Trash2, Sparkles, Loader2, UploadCloud, ChevronRight, Truck, PackageCheck, Clock, ClipboardPaste, X, Ban, Compass, Scale } from 'lucide-react';
import { api, getErrorMessage } from '@/lib/api';
import { usePasteImage, readImageFromClipboard } from '@/lib/usePasteImage';
import type { OrderUpdate, PurchaseOrder, StockIn as StockInType } from '@/lib/types';
import { OrderBalancePrompt, announceOrderUpdate } from '@/components/OrderBalancePrompt';
import { kg, rupees, shortDate } from '@/lib/format';
import { PaginationBar } from '@/components/ui/pagination-bar';
import { usePagedRows } from '@/lib/usePagedRows';
import { Button } from '@/components/ui/button';
import { PageHeader } from '@/components/PageHeader';
import { StatCard } from '@/components/StatCard';
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from '@/components/ui/table';
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { FieldCaption, Label } from '@/components/ui/label';
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select';
import { Badge } from '@/components/ui/badge';
import { Segmented } from '@/components/ui/segmented';
import { Combobox } from '@/components/ui/combobox';
import { UrpStockInDialog } from '@/components/UrpStockInDialog';
import { ExportButtons } from '@/components/ExportButtons';
import ScaleCaptureButton from '@/components/ScaleCaptureButton';
import {
  ExpandPanel,
  Figure,
  PanelCard,
  PanelDot,
  PanelLabel,
  PanelMeta,
  PanelStack,
  PanelTitle,
} from '@/components/ExpandPanel';
import { cn } from '@/lib/utils';
import type { ExportColumn } from '@/lib/export';
import { useWeighbridgeMatch } from '@/lib/useWeighbridgeMatch';
import { confirmDialog } from '@/lib/confirm';

type StockInRow = StockInType;
type DocKind = 'invoice';

/**
 * Display labels for loading locations. The stored values stay the same (so
 * existing records keep working); only the text shown to the user changes.
 */
const LOCATION_LABELS: Record<string, string> = {
  'RVP': 'RVP',
  Rampalli: 'PGR Cold',
  Multi: 'KNM Multi',
};
const locationLabel = (v: string) => LOCATION_LABELS[v] ?? v;

const STOCKIN_EXPORT_COLUMNS: ExportColumn<StockInRow>[] = [
  { header: 'PO Number', value: (s) => s.purchaseOrder?.poNumber ?? '' },
  { header: 'Arrival Date', value: (s) => (s.arrivalDate ? shortDate(s.arrivalDate) : shortDate(s.createdAt)) },
  { header: 'Party', value: (s) => s.purchaseOrder?.party?.name ?? '' },
  { header: 'Invoice No', value: (s) => s.invoiceNumber ?? '' },
  { header: 'Lorry', value: (s) => s.lorryNumber ?? '' },
  { header: 'Location', value: (s) => locationLabel(s.loadingLocation ?? '') },
  { header: 'RVP First Wt (kg)', value: (s) => s.rvpFirstWeightKg ?? 0, numFmt: '#,##0', align: 'right' },
  { header: 'Billing (kg)', value: (s) => s.billingWeightKg ?? 0, numFmt: '#,##0', align: 'right' },
  { header: 'Party Kata (kg)', value: (s) => s.partyKataKg ?? 0, numFmt: '#,##0', align: 'right' },
  { header: 'Price/kg', value: (s) => (s.purchaseOrder?.pricePerKg ? rupees(s.purchaseOrder.pricePerKg) : ''), excel: (s) => (s.purchaseOrder?.pricePerKg ? Number(s.purchaseOrder.pricePerKg) : null), numFmt: '#,##0.00', align: 'right' },
  { header: 'Purchased', value: (s) => (s.purchase ? 'Yes' : 'Awaiting') },
];

interface Extracted {
  invoiceNumber?: string;
  lorryNumber?: string;
  arrivalDate?: string;
  billingWeightKg?: number;
  partyKataKg?: number;
  rvpFirstWeightKg?: number;
  partyName?: string;
  pricePerKg?: number;
  matchedPartyName?: string;
}

/** Loose name key for matching: lowercase, alphanumerics only. */
function nameKey(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * A single document zone that runs AI extraction on drop/select/paste. The
 * invoice is usually a phone screenshot, so Ctrl+V (or the Paste button) is the
 * quickest way in - see usePasteImage.
 */
function DropZone({
  title, hint, accept, busy, onPick, onClear,
}: {
  title: string;
  hint: string;
  accept: string;
  busy: boolean;
  onPick: (f: File) => void;
  onClear: () => void;
}) {
  const [dragOver, setDragOver] = useState(false);
  const [name, setName] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);

  function pick(f: File | null) {
    if (!f) return;
    setName(f.name);
    setPreview(f.type.startsWith('image/') ? URL.createObjectURL(f) : null);
    onPick(f);
  }

  usePasteImage(true, pick, 'invoice');

  async function pasteFromClipboard() {
    try {
      const file = await readImageFromClipboard('invoice');
      if (file) pick(file);
      else toast.message('No image on the clipboard. Take a screenshot first.');
    } catch {
      toast.error('Could not read the clipboard - press Ctrl+V instead.');
    }
  }

  function clear() {
    setName(null);
    setPreview(null);
    onClear();
    if (inputRef.current) inputRef.current.value = '';
  }

  return (
    <div className="space-y-1.5">
      <FieldCaption>{title}</FieldCaption>
      <div
        role="button"
        tabIndex={0}
        onClick={() => inputRef.current?.click()}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') inputRef.current?.click(); }}
        onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => { e.preventDefault(); setDragOver(false); pick(e.dataTransfer.files?.[0] ?? null); }}
        className={`flex min-h-[92px] cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border-2 border-dashed p-3 text-center transition-colors ${
          dragOver ? 'border-primary bg-primary/5' : 'border-input hover:border-primary/50'
        }`}
      >
        {busy ? (
          <>
            <Loader2 className="h-5 w-5 animate-spin text-primary" />
            <p className="text-xs text-muted-foreground">Reading with AI…</p>
          </>
        ) : name ? (
          <>
            {preview ? (
              <img src={preview} alt="" className="max-h-24 rounded border object-contain" />
            ) : (
              <FileText className="h-5 w-5 text-primary" />
            )}
            <p className="max-w-[140px] truncate text-xs font-medium">{name}</p>
            <p className="text-xs text-muted-foreground">Click to replace</p>
          </>
        ) : (
          <>
            <UploadCloud className="h-5 w-5 text-muted-foreground" />
            <p className="text-xs font-medium">{hint}</p>
            <p className="text-xs text-muted-foreground">or press Ctrl+V to paste a screenshot</p>
            <p className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <Sparkles className="h-2.5 w-2.5" /> AI auto-fill
            </p>
          </>
        )}
      </div>
      <div className="flex items-center gap-2">
        <Button type="button" variant="outline" size="sm" className="h-7 px-2 text-xs" disabled={busy} onClick={pasteFromClipboard}>
          <ClipboardPaste className="mr-1 h-3 w-3" /> Paste
        </Button>
        {name && (
          <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={clear}>
            <X className="mr-1 h-3 w-3" /> Remove
          </Button>
        )}
      </div>
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        className="hidden"
        onChange={(e) => pick(e.target.files?.[0] ?? null)}
      />
    </div>
  );
}


function StockInFormDialog({
  open,
  onOpenChange,
  editing,
  pendingPOs,
  initialPoId,
  onSuccess
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editing: StockInRow | null;
  pendingPOs: PurchaseOrder[] | undefined;
  /** Preselects a PO when the form is opened from a deep link (?record=<poId>). */
  initialPoId?: string;
  onSuccess: (orderUpdate?: OrderUpdate | null) => void;
}) {
  const [poId, setPoId] = useState('');
  const [arrivalDate, setArrivalDate] = useState(new Date().toISOString().slice(0, 10));
  const [lorryNumber, setLorryNumber] = useState('');
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [rvpFirstWeightKg, setRvpFirstWeightKg] = useState('');
  const [billingWeightKg, setBillingWeightKg] = useState('');
  const [partyKataKg, setPartyKataKg] = useState('');
  const [loadingLocation, setLoadingLocation] = useState<'RVP' | 'PGR COLD' | 'Murugan' | 'KNM Multi'>('RVP');
  const [freight, setFreight] = useState('0');
  const [selfVehicle, setSelfVehicle] = useState(false);
  // The party invoiced at a rate other than the PO price (typically their BASE
  // price while the PO is quoted DELIVERY). Moves the GST base only.
  const [billedAtDiffRate, setBilledAtDiffRate] = useState(false);
  const [billingRatePerKg, setBillingRatePerKg] = useState('');
  const [invoiceFile, setInvoiceFile] = useState<File | null>(null);
  const [extractingKind, setExtractingKind] = useState<DocKind | null>(null);
  const [weighbridgeTicketId, setWeighbridgeTicketId] = useState<string | null>(null);

  const [sharedFreight, setSharedFreight] = useState(false);
  const [totalLorryFreight, setTotalLorryFreight] = useState('');
  const [totalLorryWeight, setTotalLorryWeight] = useState('');

  useEffect(() => {
    if (open) {
      if (editing) {
        setPoId(editing.purchaseOrderId);
        setArrivalDate(editing.arrivalDate.slice(0, 10));
        setLorryNumber(editing.lorryNumber);
        setInvoiceNumber(editing.invoiceNumber);
        setRvpFirstWeightKg(String(editing.rvpFirstWeightKg));
        setBillingWeightKg(String(editing.billingWeightKg));
        setPartyKataKg(String(editing.partyKataKg));
        setLoadingLocation((editing.loadingLocation as any) ?? 'RVP');
        setFreight(String(editing.freightCharge ?? 0));
        setSelfVehicle(editing.selfVehicle ?? false);
        setBilledAtDiffRate(Number(editing.billingRatePerKg ?? 0) > 0);
        setBillingRatePerKg(editing.billingRatePerKg ? String(editing.billingRatePerKg) : '');
        setWeighbridgeTicketId(editing.weighbridgeTicketId ?? null);
        setInvoiceFile(null);
        setSharedFreight(false);
        setTotalLorryFreight('');
        setTotalLorryWeight('');
      } else {
        setPoId(initialPoId ?? '');
        setArrivalDate(new Date().toISOString().slice(0, 10));
        setLorryNumber('');
        setInvoiceNumber('');
        setRvpFirstWeightKg('');
        setBillingWeightKg('');
        setPartyKataKg('');
        setLoadingLocation('RVP');
        setFreight('0');
        setSelfVehicle(false);
        setBilledAtDiffRate(false);
        setBillingRatePerKg('');
        setWeighbridgeTicketId(null);
        setInvoiceFile(null);
        setSharedFreight(false);
        setTotalLorryFreight('');
        setTotalLorryWeight('');
      }
    }
  }, [open, editing, initialPoId]);

  const poOptions = useMemo(() => {
    return (pendingPOs ?? []).map((po) => ({
      value: po.id,
      label: `${po.poNumber} · ${po.party?.name} - ${shortDate(po.poDate)} - ${rupees(po.pricePerKg)}/kg`,
    }));
  }, [pendingPOs]);

  const computedProratedFreight = useMemo(() => {
    if (!sharedFreight || !totalLorryFreight || !totalLorryWeight || !rvpFirstWeightKg) return '0';
    const tf = Number(totalLorryFreight);
    const tw = Number(totalLorryWeight);
    const rvw = Number(rvpFirstWeightKg);
    if (tw <= 0) return '0';
    return (Math.round((tf * (rvw / tw)) * 100) / 100).toFixed(2);
  }, [sharedFreight, totalLorryFreight, totalLorryWeight, rvpFirstWeightKg]);

  function matchPendingPo(
    matchedPartyName: string | undefined,
    partyName: string | undefined,
    pricePerKg?: number,
  ): { status: 'matched'; po: PurchaseOrder } | { status: 'ambiguous' | 'none' } {
    const pos = pendingPOs ?? [];
    if (pos.length === 0) return { status: 'none' };

    const exactKey = matchedPartyName ? nameKey(matchedPartyName) : '';
    const looseKey = partyName ? nameKey(partyName) : '';

    let byName: PurchaseOrder[] = [];
    if (exactKey) byName = pos.filter((po) => nameKey(po.party?.name ?? '') === exactKey);
    if (byName.length === 0 && looseKey) {
      byName = pos.filter((po) => {
        const pk = nameKey(po.party?.name ?? '');
        return pk !== '' && (pk === looseKey || pk.includes(looseKey) || looseKey.includes(pk));
      });
    }

    if (byName.length === 0) return { status: 'none' };
    if (byName.length === 1) return { status: 'matched', po: byName[0] };

    const prices = new Set(byName.map((po) => Number(po.pricePerKg)));
    if (prices.size === 1) return { status: 'matched', po: byName[0] };

    if (pricePerKg && pricePerKg > 0) {
      const sorted = [...byName].sort(
        (a, b) =>
          Math.abs(Number(a.pricePerKg) - pricePerKg) - Math.abs(Number(b.pricePerKg) - pricePerKg),
      );
      const best = sorted[0];
      const tolerance = Math.max(1, pricePerKg * 0.02);
      if (Math.abs(Number(best.pricePerKg) - pricePerKg) <= tolerance) {
        return { status: 'matched', po: best };
      }
    }
    return { status: 'ambiguous' };
  }

  async function extractDoc(file: File, kind: DocKind) {
    setExtractingKind(kind);
    try {
      const fd = new FormData();
      fd.append('invoice', file);
      fd.append('kind', kind);
      const data = await api<Extracted>('/stock-in/extract', { method: 'POST', body: fd, multipart: true });

      const filled: string[] = [];
      if (data.invoiceNumber) { setInvoiceNumber(data.invoiceNumber); filled.push('invoice no'); }
      if (data.lorryNumber) {
        setLorryNumber(data.lorryNumber);
        filled.push('lorry no');
      }
      if (data.arrivalDate) { setArrivalDate(data.arrivalDate); filled.push('date'); }
      if (data.billingWeightKg) { setBillingWeightKg(String(data.billingWeightKg)); filled.push('billing weight'); }
      if (data.partyKataKg) { setPartyKataKg(String(data.partyKataKg)); filled.push('party kata'); }
      if (data.rvpFirstWeightKg) { setRvpFirstWeightKg(String(data.rvpFirstWeightKg)); filled.push('RVP first weight'); }

      // The rate printed on the invoice is the rate GST is actually charged on. When
      // it differs materially from the PO price, the party has base-billed us - tick
      // the option and prefill instead of relying on the operator to notice.
      if (kind === 'invoice' && data.pricePerKg && poPrice > 0) {
        const diff = Math.abs(data.pricePerKg - poPrice) / poPrice;
        if (diff > 0.01) {
          setBilledAtDiffRate(true);
          setBillingRatePerKg(String(data.pricePerKg));
          filled.push(`invoice rate ₹${data.pricePerKg}/kg (differs from PO price)`);
        }
      }

      if (kind === 'invoice' && !poId && (data.matchedPartyName || data.partyName)) {
        const match = matchPendingPo(data.matchedPartyName, data.partyName, data.pricePerKg);
        if (match.status === 'matched') {
          setPoId(match.po.id);
          filled.push(`PO ${match.po.poNumber} (${match.po.party?.name})`);
        }
      }

      if (filled.length) toast.success(`AI filled: ${filled.join(', ')}. Please verify.`);
      else toast.message('Could not read this document. Enter the values manually.');
    } catch (e) {
      toast.error(getErrorMessage(e as Error));
    } finally {
      setExtractingKind(null);
    }
  }

  const selectedPo = pendingPOs?.find((p) => p.id === poId);
  const linkedPartyName = editing?.purchaseOrder?.party?.name ?? selectedPo?.party?.name ?? '';
  const { data: linkedKataTicket, isFetching: isMatchingKata } = useWeighbridgeMatch({
    date: editing ? undefined : arrivalDate,
    partyName: editing ? undefined : linkedPartyName,
    vehicleNumber: editing ? undefined : lorryNumber,
  });

  useEffect(() => {
    if (!editing && linkedKataTicket) {
      if (linkedKataTicket.firstWeightKg) {
        setRvpFirstWeightKg(String(linkedKataTicket.firstWeightKg));
      }
      setWeighbridgeTicketId(linkedKataTicket.id);
    }
  }, [editing, linkedKataTicket]);

  const activeKataTicket = editing?.weighbridgeTicket ?? linkedKataTicket;

  const priceType = editing?.purchaseOrder?.priceType ?? selectedPo?.priceType;
  const isBase = priceType === 'BASE';

  // GST only matters when the PO was flagged as a GST invoice - with no tax there
  // is no tax base to move, so the billed-rate option stays hidden.
  const poHasGst = editing?.purchaseOrder?.hasGst ?? selectedPo?.hasGst ?? false;
  const poPrice = Number(editing?.purchaseOrder?.pricePerKg ?? selectedPo?.pricePerKg ?? 0);
  const billedRate = Number(billingRatePerKg) || 0;
  // GST basis: the billed rate when ticked, else the PO price.
  const gstRatePerKg = billedAtDiffRate && billedRate > 0 ? billedRate : poPrice;
  const gstTaxable = Math.round(Number(billingWeightKg) * gstRatePerKg * 100) / 100;
  const gstAmount = Math.round(gstTaxable * 0.05 * 100) / 100;

  // Earliest arrival the picker/guard will accept: the PO's own date. A same-day
  // arrival is fine, but an arrival before the order was placed is not.
  const poDateMin = (editing?.purchaseOrder?.poDate ?? selectedPo?.poDate)?.slice(0, 10);

  const mutation = useMutation({
    mutationFn: () => {
      const fd = new FormData();
      fd.append('purchaseOrderId', poId);
      fd.append('arrivalDate', arrivalDate);
      fd.append('lorryNumber', lorryNumber);
      fd.append('invoiceNumber', invoiceNumber);
      fd.append('rvpFirstWeightKg', rvpFirstWeightKg);
      fd.append('rvpSecondWeightKg', '0');
      fd.append('billingWeightKg', billingWeightKg);
      fd.append('partyKataKg', partyKataKg);
      fd.append('loadingLocation', loadingLocation);
      const finalFreight = isBase ? (sharedFreight ? computedProratedFreight : (freight || '0')) : '0';
      fd.append('freightCharge', finalFreight);
      fd.append('selfVehicle', selfVehicle ? 'true' : 'false');
      // Blank clears it server-side (back to "billed at the PO price").
      fd.append('billingRatePerKg', billedAtDiffRate && billedRate > 0 ? String(billedRate) : '');
      if (weighbridgeTicketId || linkedKataTicket?.id) {
        fd.append('weighbridgeTicketId', weighbridgeTicketId || linkedKataTicket?.id || '');
      }
      if (invoiceFile) fd.append('invoice', invoiceFile);

      const url = editing ? `/stock-in/${editing.id}` : '/stock-in';
      const method = editing ? 'PUT' : 'POST';
      return api<{ orderUpdate?: OrderUpdate | null }>(url, { method, body: fd, multipart: true });
    },
    onSuccess: (res) => {
      onSuccess(res?.orderUpdate);
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!poId) return toast.error('Select a purchase order');
    // Only new arrivals are held to the PO date. Editing an existing one may move it
    // anywhere, so historical entries can be corrected against the physical stock book.
    if (!editing && poDateMin && arrivalDate < poDateMin) {
      return toast.error('Arrival date cannot be before the purchase order date');
    }
    if ((Number(rvpFirstWeightKg) || 0) <= 0) return toast.error('RVP first weight must be positive');
    mutation.mutate();
  }

  return (
<Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-w-2xl">
          <DialogHeader><DialogTitle>{editing ? 'Edit Stock In' : 'Record Stock In'}</DialogTitle></DialogHeader>
          <form onSubmit={submit} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="stock-in-purchase-order">Purchase order</Label>
              {editing ? (
                <>
                  <Input id="stock-in-purchase-order"
                    disabled
                    value={`${editing.purchaseOrder?.poNumber ?? '-'} · ${editing.purchaseOrder?.party?.name ?? ''}${editing.purchaseOrder?.pricePerKg ? ` - ${rupees(editing.purchaseOrder.pricePerKg)}/kg` : ''}`}
                  />
                  {editing.purchase && (
                    <p className="text-xs text-amber-600">
                      Saving will roll back the recorded purchase{editing.purchase.verification ? ' & verification' : ''}; re-record it on the Purchases page afterward.
                    </p>
                  )}
                </>
              ) : (
                <Combobox
                  options={poOptions}
                  value={poId}
                  onChange={setPoId}
                  placeholder="Select a pending PO"
                  searchPlaceholder="Search POs..."
                  className="w-full"
                />
              )}
            </div>

            {/* AI document drop zone */}
            <DropZone
              title="Invoice (saved)"
              hint="Drop lorry invoice"
              accept="application/pdf,image/*"
              busy={extractingKind === 'invoice'}
              onPick={(f) => { setInvoiceFile(f); extractDoc(f, 'invoice'); }}
              onClear={() => setInvoiceFile(null)}
            />
            {invoiceFile && (
              <p className="text-xs text-muted-foreground">Invoice file to save: <span className="font-medium">{invoiceFile.name}</span></p>
            )}

             <div className="grid grid-cols-3 gap-4">
              <div className="space-y-2">
                <Label htmlFor="arrivalDate">Arrival date</Label>
                <Input id="arrivalDate" type="date" value={arrivalDate} min={editing ? undefined : poDateMin} onChange={(e) => setArrivalDate(e.target.value)} required />
                {editing && poDateMin && arrivalDate < poDateMin && (
                  <p className="text-xs text-amber-600">
                    Before the PO date ({shortDate(poDateMin)}) — allowed on an edit.
                  </p>
                )}
              </div>
              <div className="space-y-2">
                <Label htmlFor="lorry">Lorry number</Label>
                <Input id="lorry" value={lorryNumber} onChange={(e) => setLorryNumber(e.target.value)} placeholder="AP02AB1234" required />
              </div>
              <div className="space-y-2">
                <Label htmlFor="stock-in-loading-location">Loading Location</Label>
                <Select value={loadingLocation} onValueChange={(v: any) => setLoadingLocation(v)}>
                  <SelectTrigger id="stock-in-loading-location" className="bg-card">
                    <SelectValue placeholder="Select location" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="RVP">RVP</SelectItem>
                    <SelectItem value="PGR COLD">PGR Cold</SelectItem>
                    <SelectItem value="Murugan">Murugan</SelectItem>
                    <SelectItem value="KNM Multi">KNM Multi</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="invoiceNum">Invoice number</Label>
                <Input id="invoiceNum" value={invoiceNumber} onChange={(e) => setInvoiceNumber(e.target.value)} placeholder="69" required />
              </div>
              <div className="space-y-2">
                <Label htmlFor="party">Party kata (kg)</Label>
                <Input id="party" type="number" value={partyKataKg} onChange={(e) => setPartyKataKg(e.target.value)} required />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label htmlFor="rvpFirst">RVP first weight (kg)</Label>
                  <ScaleCaptureButton
                    unit="kg"
                    onCapture={(_val, formatted) => setRvpFirstWeightKg(formatted)}
                  />
                </div>
                <Input id="rvpFirst" type="number" value={rvpFirstWeightKg} onChange={(e) => setRvpFirstWeightKg(e.target.value)} required />
                {isMatchingKata && <p className="text-xs text-muted-foreground">Checking the ticket register…</p>}
                {linkedKataTicket?.firstWeightKg && (
                  <p className="text-xs font-medium text-emerald-600 dark:text-emerald-400">
                    Auto-filled from Kata ticket #{linkedKataTicket.ticketNo}
                  </p>
                )}
              </div>
              <div className="space-y-2">
                <Label htmlFor="billing">Billing weight (kg)</Label>
                <Input id="billing" type="number" value={billingWeightKg} onChange={(e) => setBillingWeightKg(e.target.value)} required />
              </div>
            </div>

            {activeKataTicket && (
              <div className="rounded-lg border border-emerald-300/70 bg-emerald-50/60 p-3 dark:border-emerald-800/70 dark:bg-emerald-950/30 text-xs space-y-1.5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5 font-semibold text-emerald-800 dark:text-emerald-300">
                    <Scale className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                    <span>Connected Kata Weighbridge Slip #{activeKataTicket.ticketNo}</span>
                  </div>
                  <Badge
                    variant="outline"
                    className={
                      activeKataTicket.status === 'COMPLETED'
                        ? 'bg-emerald-100 text-emerald-800 border-emerald-300 dark:bg-emerald-900/40 dark:text-emerald-300'
                        : 'bg-amber-100 text-amber-800 border-amber-300 dark:bg-amber-900/40 dark:text-amber-300'
                    }
                  >
                    {activeKataTicket.status === 'COMPLETED' ? '2nd Weight Done (Ready for Statement)' : '1st Weight Done (Pending Tare)'}
                  </Badge>
                </div>
                <div className="grid grid-cols-3 gap-2 text-muted-foreground pt-1.5 border-t border-emerald-200/60 dark:border-emerald-900/40">
                  <div>Gross (1st): <span className="font-semibold text-foreground">{kg(activeKataTicket.firstWeightKg)}</span></div>
                  <div>Tare (2nd): <span className="font-semibold text-foreground">{activeKataTicket.secondWeightKg ? kg(activeKataTicket.secondWeightKg) : 'Pending'}</span></div>
                  <div>Net Kata: <span className="font-semibold text-foreground">{activeKataTicket.netWeightKg ? kg(activeKataTicket.netWeightKg) : '—'}</span></div>
                </div>
                <p className="text-xs text-emerald-700/80 dark:text-emerald-400/80">
                  {activeKataTicket.status === 'COMPLETED'
                    ? 'Official stamped certificate with CCTV photos attached; will be rendered in the Purchase Statement PDF.'
                    : '2nd weight will automatically update this slip when recorded via Kata Cabin or Purchases screen.'}
                </p>
              </div>
            )}

            <label className="flex items-start gap-2.5 rounded-lg border bg-muted/30 px-4 py-3 cursor-pointer hover:border-primary/50 transition-colors">
              <input
                type="checkbox"
                className="mt-0.5 h-4 w-4 rounded border-input text-primary focus:ring-primary"
                checked={selfVehicle}
                onChange={(e) => setSelfVehicle(e.target.checked)}
              />
              <span className="text-sm">
                <span className="font-medium text-foreground">Self vehicle (party's own lorry)</span>
                <span className="block text-xs text-muted-foreground">
                  Deducts the ₹80/tonne lorry hamali from the party's net payable at verification.
                </span>
              </span>
            </label>

            {poHasGst && (
              <div className="space-y-3 rounded-lg border bg-muted/30 px-4 py-3">
                <label className="flex items-start gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    className="mt-0.5 h-4 w-4 rounded border-input text-primary focus:ring-primary"
                    checked={billedAtDiffRate}
                    onChange={(e) => {
                      setBilledAtDiffRate(e.target.checked);
                      // Start from the PO price so the operator only edits it down.
                      if (e.target.checked && !billingRatePerKg && poPrice > 0) setBillingRatePerKg(String(poPrice));
                      if (!e.target.checked) setBillingRatePerKg('');
                    }}
                  />
                  <span className="text-sm">
                    <span className="font-medium text-foreground">Invoice billed at a different rate (base price)</span>
                    <span className="block text-xs text-muted-foreground">
                      Tick when the party's GST invoice is raised at their base price while the PO is
                      at the delivery price. GST is then charged on the billed rate; we still pay the
                      full PO price.
                    </span>
                  </span>
                </label>

                {billedAtDiffRate && (
                  <div className="space-y-2">
                    <Label htmlFor="billingRate">Invoice rate (₹/kg)</Label>
                    <Input
                      id="billingRate"
                      type="number"
                      step="0.01"
                      value={billingRatePerKg}
                      onChange={(e) => setBillingRatePerKg(e.target.value)}
                      placeholder="rate printed on the invoice"
                    />
                    <div className="rounded-md bg-background/60 px-3 py-2 text-xs space-y-1">
                      <div className="flex justify-between">
                        <span className="text-muted-foreground">Taxable value ({kg(Number(billingWeightKg) || 0)} × {rupees(gstRatePerKg)})</span>
                        <span className="font-medium">{rupees(gstTaxable)}</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-muted-foreground">GST @ 5%</span>
                        <span className="font-medium">{rupees(gstAmount)}</span>
                      </div>
                      {billedRate > 0 && poPrice > 0 && (
                        <div className="flex justify-between text-muted-foreground">
                          <span>Payable stays at the PO price {rupees(poPrice)}/kg</span>
                          <span>difference {rupees(Math.round((poPrice - billedRate) * 100) / 100)}/kg</span>
                        </div>
                      )}
                      {billedRate > poPrice && poPrice > 0 && (
                        <p className="text-destructive">Billed rate is above the PO price - check the invoice.</p>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}

            {isBase && (
              <div className="space-y-2">
                <Label htmlFor="freight">Inward freight (₹) - base-priced PO</Label>
                <Input id="freight" type="number" step="0.01" value={freight} onChange={(e) => setFreight(e.target.value)} placeholder="freight to bring stock to our location" />
                <p className="text-xs text-muted-foreground">Captured here at arrival; carried into the purchase and posted to the purchase-freight ledger. DELIVERY-priced POs already include freight.</p>
              </div>
            )}

            <div className="rounded-lg border bg-muted/40 px-4 py-2 text-sm flex justify-between">
              <span className="text-muted-foreground">RVP First Weight (gross)</span>
              <span className={`font-semibold ${Number(rvpFirstWeightKg) > 0 ? '' : 'text-destructive'}`}>{Number(rvpFirstWeightKg) > 0 ? kg(Number(rvpFirstWeightKg)) : '-'}</span>
            </div>

            <DialogFooter>
              <Button type="submit" disabled={mutation.isPending || extractingKind !== null}>
                {mutation.isPending ? 'Saving…' : 'Save stock-in'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
  );
}




const StockInGroupRow = React.memo(({
  groupId, po, rows, isOpen, toggleGroup, openEdit, deleteMutationMutate, onOpenInwardEwb, onCancelInwardEwb
}: any) => {
  const totalRvp = rows.reduce((sum: number, r: any) => sum + r.rvpFirstWeightKg, 0);
  const totalBilling = rows.reduce((sum: number, r: any) => sum + r.billingWeightKg, 0);
  const totalParty = rows.reduce((sum: number, r: any) => sum + r.partyKataKg, 0);
  const purchasedCount = rows.filter((r: any) => r.purchase).length;
  const locations = [...new Set(rows.map((r: any) => r.loadingLocation))];
  const latestArrival = rows.reduce((d: any, r: any) => (r.arrivalDate > d ? r.arrivalDate : d), rows[0].arrivalDate);
  const poNums = rows.map((r: any) => r.purchaseOrder?.poNumber).filter(Boolean).sort() as string[];
  const poLabel = poNums.length === 0 ? '-' : poNums.length === 1 ? poNums[0] : `${poNums[0]} – ${poNums[poNums.length - 1]}`;

  return (
    <Fragment>
      <TableRow
        className={cn('cursor-pointer font-medium transition-colors', isOpen ? 'bg-accent/40' : 'hover:bg-accent/30')}
        onClick={() => toggleGroup(groupId)}
      >
        <TableCell>
          <div className="flex items-center gap-2">
            <ChevronRight className={cn('h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-200', isOpen && 'rotate-90 text-primary')} />
            <div>
              <span className="font-semibold tracking-tight tabular-nums">{poLabel}</span>
              <span className="block text-xs font-normal text-muted-foreground">
                latest {shortDate(latestArrival)}
              </span>
            </div>
          </div>
        </TableCell>
        <TableCell className="font-semibold">{po?.party?.name ?? '-'}</TableCell>
        <TableCell>
          <Badge variant="secondary">{rows.length} {rows.length === 1 ? 'lorry' : 'lorries'}</Badge>
        </TableCell>
        <TableCell>
          <span className="text-xs text-muted-foreground">{purchasedCount}/{rows.length} purchased</span>
        </TableCell>
        <TableCell>
          <div className="flex flex-wrap gap-1">
            {locations.map((l: any) => (
              <Badge key={l} variant="outline" className="text-xs">{locationLabel(l)}</Badge>
            ))}
          </div>
        </TableCell>
        <TableCell className="text-right font-semibold">{kg(totalRvp)}</TableCell>
        <TableCell className="text-right">{kg(totalBilling)}</TableCell>
        <TableCell className="text-right">{kg(totalParty)}</TableCell>
        <TableCell className="text-right">
          {po?.pricePerKg ? rupees(po.pricePerKg) : '-'}
          {po?.priceType && <span className="block text-xs font-normal text-muted-foreground">{po.priceType === 'BASE' ? 'Base' : 'Delivery'}</span>}
        </TableCell>
        <TableCell />
        <TableCell />
      </TableRow>

      {/* Individual lorry invoices for this PO */}
      {isOpen && (
        <ExpandPanel colSpan={11}>
          <PanelLabel>Lorries · {rows.length}</PanelLabel>
          <PanelStack>
            {rows.map((s: any) => (
              <PanelCard
                key={s.id}
                className="max-w-3xl"
                icon={Truck}
                identity={
                  <>
                    <PanelTitle>
                      <span className="font-sans text-xs font-semibold text-foreground/90">
                        {s.invoiceNumber || <span className="font-sans text-xs font-medium text-amber-600 dark:text-amber-400">No invoice no</span>}
                      </span>
                      {s.purchase
                        ? <Badge variant="success">Purchased</Badge>
                        : <Badge variant="warning">Awaiting</Badge>}
                      <Badge variant="outline">{locationLabel(s.loadingLocation)}</Badge>
                      {s.selfVehicle && <Badge variant="soft">Self vehicle</Badge>}
                      {s.weighbridgeTicket && (
                        <Badge
                          variant="outline"
                          className={`font-mono text-xs gap-1 ${
                            s.weighbridgeTicket.status === 'COMPLETED'
                              ? 'border-emerald-500/50 text-emerald-700 bg-emerald-50 dark:text-emerald-300 dark:bg-emerald-950/40'
                              : 'border-amber-500/50 text-amber-700 bg-amber-50 dark:text-amber-300 dark:bg-amber-950/40'
                          }`}
                        >
                          <Scale className="h-2.5 w-2.5" />
                          Kata #{s.weighbridgeTicket.ticketNo}
                        </Badge>
                      )}
                      {s.ewbNumber && (
                        <Badge
                          variant={s.ewbStatus === 'CANCELLED' ? 'destructive' : 'default'}
                          className={`font-mono text-xs ${s.ewbStatus === 'GENERATED' ? 'bg-emerald-600 text-white' : ''}`}
                        >
                          Inward EWB: {s.ewbNumber}
                        </Badge>
                      )}
                    </PanelTitle>
                    <PanelMeta>
                      <span>{shortDate(s.arrivalDate)}</span><PanelDot />
                      <span className="tabular-nums">{s.purchaseOrder?.poNumber ?? '-'}</span><PanelDot />
                      <span>{s.lorryNumber || 'no lorry no'}</span>
                      {s.weighbridgeTicket && (
                        <>
                          <PanelDot />
                          <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400 font-medium">
                            Kata #{s.weighbridgeTicket.ticketNo}
                            {s.weighbridgeTicket.secondWeightKg ? ` (${kg(s.weighbridgeTicket.firstWeightKg)} / ${kg(s.weighbridgeTicket.secondWeightKg)})` : ' (Pending 2nd Wt)'}
                          </span>
                        </>
                      )}
                      {s.invoiceFileUrl && (
                        <>
                          <PanelDot />
                          <a
                            href={s.invoiceFileUrl}
                            target="_blank"
                            rel="noreferrer"
                            onClick={(e) => e.stopPropagation()}
                            className="inline-flex items-center gap-1 text-primary hover:underline"
                          >
                            <FileText className="h-3 w-3" /> Invoice
                          </a>
                        </>
                      )}
                    </PanelMeta>
                  </>
                }
                figures={
                  <>
                    <Figure label="RVP first wt" value={kg(s.rvpFirstWeightKg)} />
                    <Figure label="Billing" value={kg(s.billingWeightKg)} />
                    <Figure label="Party kata" value={kg(s.partyKataKg)} />
                    <Figure label="Price/kg" value={s.purchaseOrder?.pricePerKg ? rupees(s.purchaseOrder.pricePerKg) : '-'} />
                    {/* Only shown when the invoice was raised at a different (base) rate - that
                        rate is what GST was charged on, while we still pay the price above. */}
                    {Number(s.billingRatePerKg ?? 0) > 0 && (
                      <Figure label="Billed @ (GST basis)" value={rupees(s.billingRatePerKg!)} />
                    )}
                  </>
                }
                actions={
                  <>
                    {!s.ewbNumber && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="text-primary hover:bg-primary/5 text-xs gap-1"
                        onClick={(e: any) => {
                          e.stopPropagation();
                          onOpenInwardEwb(s);
                        }}
                      >
                        <Sparkles className="h-3.5 w-3.5" /> Inward EWB
                      </Button>
                    )}
                    {s.ewbNumber && s.ewbStatus === 'GENERATED' && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-rose-600 hover:bg-rose-50 text-xs gap-1"
                        onClick={(e: any) => {
                          e.stopPropagation();
                          onCancelInwardEwb(s);
                        }}
                      >
                        <Ban className="h-3.5 w-3.5" /> Cancel EWB
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      title={s.purchase ? 'Edit - this will roll back the recorded purchase' : 'Edit stock-in'}
                      onClick={async (e: any) => {
                        e.stopPropagation();
                        if (s.purchase && !await confirmDialog('This lorry has already been purchased' + (s.purchase.verification ? ' and verified' : '') + '. Editing will roll back the purchase (reverting inventory & ledger) and you\'ll need to re-record it. Continue?')) return;
                        openEdit(s);
                      }}
                    >
                      <Pencil className="h-3.5 w-3.5" /> Edit
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-rose-600 hover:bg-rose-50 hover:text-rose-700"
                      title={s.purchase ? 'Delete - this will also roll back the recorded purchase' : 'Delete stock-in'}
                      onClick={async (e: any) => {
                        e.stopPropagation();
                        const msg = s.purchase
                          ? 'This lorry has already been purchased' + (s.purchase.verification ? ' and verified' : '') + '. Deleting will also roll back the purchase (reverting inventory & ledger). Delete anyway?'
                          : 'Delete this stock-in record?';
                        if (await confirmDialog(msg)) deleteMutationMutate(s.id);
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5" /> Delete
                    </Button>
                  </>
                }
              />
            ))}
          </PanelStack>
        </ExpandPanel>
      )}
    </Fragment>
  );
});

export default function StockIn() {

  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [urpOpen, setUrpOpen] = useState(false);
  const [editing, setEditing] = useState<StockInRow | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'AWAITING' | 'PURCHASED'>('ALL');
  const [partyFilter, setPartyFilter] = useState('ALL');

  // Inward E-Way Bill dialog states
  const [inwardEwbTarget, setInwardEwbTarget] = useState<StockInRow | null>(null);
  const [cancelInwardEwbTarget, setCancelInwardEwbTarget] = useState<StockInRow | null>(null);
  const [inwardVehicle, setInwardVehicle] = useState('');
  const [inwardDistance, setInwardDistance] = useState<number>(100);
  const [inwardTransporterId, setInwardTransporterId] = useState('');
  const [inwardTransporterName, setInwardTransporterName] = useState('');
  const [fetchingInwardDist, setFetchingInwardDist] = useState(false);
  const [cancelInwardReason, setCancelInwardReason] = useState('1');
  const [cancelInwardRemarks, setCancelInwardRemarks] = useState('Cancelled from ERP');

  const openInwardEwb = (s: StockInRow) => {
    setInwardEwbTarget(s);
    setInwardVehicle(s.lorryNumber || '');
    setInwardDistance(s.ewbDistance || 100);
    setInwardTransporterId('');
    setInwardTransporterName('');
  };

  const openCancelInwardEwb = (s: StockInRow) => {
    setCancelInwardEwbTarget(s);
    setCancelInwardReason('1');
    setCancelInwardRemarks('Cancelled from ERP');
  };

  const generateInwardEwbMutation = useMutation({
    mutationFn: ({ id, body }: { id: string; body: any }) =>
      api(`/stock-in/${id}/inward-ewb`, { method: 'POST', body }),
    onSuccess: (res: any) => {
      qc.invalidateQueries({ queryKey: ['stock-in'] });
      toast.success(res.message || 'Inward E-Way Bill generated');
      setInwardEwbTarget(null);
    },
    onError: (err) => toast.error(getErrorMessage(err) || 'Failed to generate Inward E-Way Bill'),
  });

  const cancelInwardEwbMutation = useMutation({
    mutationFn: ({ id, cancelReason, cancelRemarks }: { id: string; cancelReason: string; cancelRemarks: string }) =>
      api(`/stock-in/${id}/inward-ewb/cancel`, { method: 'POST', body: { cancelReason, cancelRemarks } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['stock-in'] });
      toast.success('Inward E-Way Bill cancelled');
      setCancelInwardEwbTarget(null);
    },
    onError: (err) => toast.error(getErrorMessage(err) || 'Failed to cancel Inward E-Way Bill'),
  });

  const handleAutoInwardDistance = async () => {
    const partyPin = inwardEwbTarget?.purchaseOrder?.party?.pincode || '560001';
    setFetchingInwardDist(true);
    try {
      const res = await api<any>(`/taxpro/distance?fromPin=${partyPin}&toPin=517247`);
      if (res?.distance && res.distance > 0) {
        setInwardDistance(res.distance);
        toast.success(`Official distance resolved: ${res.distance} km`);
      } else {
        toast.info('Could not auto-resolve distance. Please enter approx km.');
      }
    } catch {
      toast.info('Distance auto-lookup unavailable.');
    } finally {
      setFetchingInwardDist(false);
    }
  };

  const { data: items, isLoading } = useQuery({
    queryKey: ['stock-in'],
    queryFn: () => api<StockInRow[]>('/stock-in'),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const toggleGroup = useCallback((poId: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(poId)) next.delete(poId);
      else next.add(poId);
      return next;
    });
  }, []);

  // Party options for the filter combo, derived from the arrivals themselves.
  const partyOptions = useMemo(() => {
    const names = [...new Set((items ?? [])
      .map((s) => s.purchaseOrder?.party?.name)
      .filter((n): n is string => !!n))].sort();
    return [{ value: 'ALL', label: 'All parties' }, ...names.map((n) => ({ value: n, label: n }))];
  }, [items]);

  // Arrivals shown in the table, filtered by the status tabs and party combo, then
  // grouped under their logical order (per-lorry POs share a poGroupId) so each
  // order is one summary row that expands to its lorry invoices/weights. Stat
  // cards stay on the full data set; only the table is filtered.
  const visibleGroups = useMemo(() => {
    const map = new Map<string, { groupId: string; po: StockInRow['purchaseOrder']; rows: StockInRow[] }>();
    for (const s of items ?? []) {
      if (partyFilter !== 'ALL' && (s.purchaseOrder?.party?.name ?? '') !== partyFilter) continue;
      if (statusFilter === 'PURCHASED' && !s.purchase) continue;
      if (statusFilter === 'AWAITING' && s.purchase) continue;
      const key = s.purchaseOrder?.poGroupId ?? s.purchaseOrderId;
      if (!map.has(key)) map.set(key, { groupId: key, po: s.purchaseOrder, rows: [] });
      map.get(key)!.rows.push(s);
    }
    return [...map.values()];
  }, [items, partyFilter, statusFilter]);

  const [searchParams, setSearchParams] = useSearchParams();
  const paramPo = searchParams.get('po') || searchParams.get('poId') || searchParams.get('expanded');
  // ?record=<poId|poGroupId|poNumber> comes from the "PO awaiting arrival" login
  // reminder and means "open Record Stock In on this order", not just "show me
  // the page". Resolved against the pending POs so a group key still lands on a
  // real lorry.
  const paramRecord = searchParams.get('record');
  const [recordPoId, setRecordPoId] = useState<string | undefined>();
  const [balancePrompt, setBalancePrompt] = useState<OrderUpdate | null>(null);
  const recordHandled = useRef(false);

  useEffect(() => {
    if (!paramPo || !visibleGroups.length) return;
    const match = visibleGroups.find(
      (g) =>
        g.groupId === paramPo ||
        g.po?.id === paramPo ||
        g.po?.poGroupId === paramPo ||
        (g.po?.poNumber && g.po.poNumber.toLowerCase() === paramPo.toLowerCase())
    );
    if (match) {
      setExpanded((prev) => new Set([...prev, match.groupId]));
    }
  }, [paramPo, visibleGroups]);

  const filtersActive = statusFilter !== 'ALL' || partyFilter !== 'ALL';

  const { page, setPage, pageSize, setPageSize, totalPages, total, pageRows } = usePagedRows(visibleGroups, 50);

  // Pending POs are the ones awaiting a stock-in.
  const { data: pendingPOs } = useQuery({
    queryKey: ['purchase-orders', 'PENDING'],
    queryFn: () => api<PurchaseOrder[]>('/purchase-orders?status=PENDING&all=true'),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    if (!paramRecord || recordHandled.current || !pendingPOs) return;
    recordHandled.current = true;

    const match =
      pendingPOs.find((p) => p.id === paramRecord) ??
      pendingPOs.find((p) => p.poGroupId === paramRecord) ??
      pendingPOs.find((p) => p.poNumber?.toLowerCase() === paramRecord.toLowerCase());

    if (match) {
      setEditing(null);
      setRecordPoId(match.id);
      setOpen(true);
    } else {
      toast.info('That order has already been stocked in.');
    }

    const next = new URLSearchParams(searchParams);
    next.delete('record');
    setSearchParams(next, { replace: true });
  }, [paramRecord, pendingPOs]);

  const openCreate = useCallback(() => {
    setEditing(null);
    setRecordPoId(undefined);
    setOpen(true);
  }, []);

  const openEdit = useCallback((s: StockInRow) => {
    setEditing(s);
    setOpen(true);
  }, []);

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/stock-in/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      ['stock-in', 'purchase-orders', 'purchases', 'verifications', 'stock-by-price', 'pappu-margins', 'profit-loss', 'dashboard', 'silos'].forEach(
        (k) => qc.invalidateQueries({ queryKey: [k] }),
      );
      toast.success('Stock-in deleted');
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const allRows = items ?? [];
  const purchasedRows = allRows.filter((r) => r.purchase).length;

  return (
    <div className="space-y-8">
      <PageHeader
        icon={Truck}
        title="Stock In"
        description="RVP Kata weights and lorry invoice details captured on arrival, grouped per order."
        actions={
          <div className="flex gap-2">
            <ExportButtons
              filename="Stock_In"
              title="Stock In (Arrivals)"
              subtitle={`${visibleGroups.reduce((n, g) => n + g.rows.length, 0)} arrival(s)`}
              columns={STOCKIN_EXPORT_COLUMNS}
              rows={visibleGroups.flatMap((g) => g.rows)}
            />
            <Button onClick={() => setUrpOpen(true)} variant="secondary" className="gap-2">
              <Plus className="h-4 w-4" />
              Direct Inward (URP)
            </Button>
            <Button onClick={openCreate} className="gap-2">
              <Plus className="h-4 w-4" />
              Record Inward Lorry
            </Button>
          </div>
        }
      />

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4 mb-6">
        <StatCard label="Kata Entry" value={allRows.length} icon={Truck} tone="taupe" hint="arrivals unloaded" />
        <StatCard label="Inward" value={purchasedRows} icon={PackageCheck} tone="forest" hint={`of ${allRows.length} lorries`} />
        <StatCard label="Pending POs" value={pendingPOs?.length ?? 0} icon={Clock} tone="rose" hint="waiting arrival" />
      </div>

      {pendingPOs?.length === 0 && !editing && (
        <p className="-mt-4 text-sm text-muted-foreground">No pending purchase orders awaiting arrival.</p>
      )}

      <div className="glass rounded-2xl overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 border-b border-border/70">
          <h2 className="text-sm font-semibold text-foreground">Arrivals</h2>
          <div className="flex flex-wrap items-center gap-2.5">
            <Segmented
              options={[
                { label: 'All', value: 'ALL' },
                { label: 'Awaiting', value: 'AWAITING' },
                { label: 'Purchased', value: 'PURCHASED' },
              ]}
              value={statusFilter}
              onValueChange={setStatusFilter}
              size="sm"
            />
            <Combobox
              options={partyOptions}
              value={partyFilter}
              onChange={setPartyFilter}
              placeholder="All parties"
              searchPlaceholder="Search party…"
              ariaLabel="Filter by party"
              className="w-52"
            />
          </div>
        </div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>PO / Arrival</TableHead>
              <TableHead>Party</TableHead>
              <TableHead>Invoice No</TableHead>
              <TableHead>Lorry</TableHead>
              <TableHead>Location</TableHead>
              <TableHead className="text-right">RVP First Wt</TableHead>
              <TableHead className="text-right">Billing</TableHead>
              <TableHead className="text-right">Party kata</TableHead>
              <TableHead className="text-right">Price/kg</TableHead>
              <TableHead>Invoice</TableHead>
              <TableHead className="w-24 text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading && (
              <TableRow><TableCell colSpan={11} className="text-center text-muted-foreground">Loading…</TableCell></TableRow>
            )}
            {!isLoading && visibleGroups.length === 0 && (
              <TableRow><TableCell colSpan={11} className="text-center text-muted-foreground">{filtersActive ? 'No arrivals match the filters.' : 'No stock-ins yet.'}</TableCell></TableRow>
            )}
            {(pageRows ?? []).map(({ groupId, po, rows }) => (
              <StockInGroupRow
                key={groupId}
                groupId={groupId}
                po={po}
                rows={rows}
                isOpen={expanded.has(groupId)}
                toggleGroup={toggleGroup}
                openEdit={openEdit}
                deleteMutationMutate={deleteMutation.mutate}
                onOpenInwardEwb={openInwardEwb}
                onCancelInwardEwb={openCancelInwardEwb}
              />
            ))}
          </TableBody>
        </Table>
        <PaginationBar page={page} setPage={setPage} pageSize={pageSize} setPageSize={setPageSize} totalPages={totalPages} total={total} />
      </div>

      
      {open && <StockInFormDialog 
        open={open} 
        onOpenChange={setOpen} 
        editing={editing}
        pendingPOs={pendingPOs}
        initialPoId={recordPoId}
        onSuccess={(orderUpdate) => {
          ['stock-in', 'purchase-orders', 'purchases', 'verifications', 'stock-by-price', 'pappu-margins', 'profit-loss', 'dashboard', 'silos'].forEach(
            (k) => qc.invalidateQueries({ queryKey: [k] }),
          );
          toast.success(editing ? 'Stock-in updated' : 'Stock-in recorded');
          announceOrderUpdate(orderUpdate);
          if (orderUpdate?.askClose) setBalancePrompt(orderUpdate);
          setOpen(false);
          setEditing(null);
          setRecordPoId(undefined);
        }}
      />}

      
      <OrderBalancePrompt update={balancePrompt} onClose={() => setBalancePrompt(null)} />

      {urpOpen && <UrpStockInDialog open={urpOpen} onOpenChange={setUrpOpen} />}

      {/* Dialog: Generate Inward E-Way Bill */}
      <Dialog open={Boolean(inwardEwbTarget)} onOpenChange={(o) => !o && setInwardEwbTarget(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Generate Inward Purchase E-Way Bill</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="p-3 bg-muted/40 rounded-lg text-xs space-y-1">
              <div>
                Supplier:{' '}
                <span className="font-semibold text-foreground">
                  {inwardEwbTarget?.purchaseOrder?.party?.name || 'Unregistered Supplier'}
                </span>
              </div>
              <div>
                Invoice / Slip No:{' '}
                <span className="font-semibold text-foreground">{inwardEwbTarget?.invoiceNumber || '—'}</span>
              </div>
              <div>
                Arrived Weight:{' '}
                <span className="font-semibold text-foreground">
                  {kg(inwardEwbTarget?.rvpKataKg || inwardEwbTarget?.billingWeightKg || 0)}
                </span>
              </div>
            </div>

            <div>
              <Label htmlFor="stock-in-vehicle-number-lorry">Vehicle Number (Lorry)</Label>
              <Input id="stock-in-vehicle-number-lorry"
                placeholder="e.g. AP04TT1234"
                className="uppercase font-mono"
                value={inwardVehicle}
                onChange={(e) => setInwardVehicle(e.target.value.toUpperCase())}
              />
            </div>

            <div>
              <div className="flex items-center justify-between">
                <Label htmlFor="stock-in-distance-km">Distance (KM)</Label>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-5 text-xs gap-1 text-primary p-0"
                  disabled={fetchingInwardDist}
                  onClick={handleAutoInwardDistance}
                >
                  {fetchingInwardDist ? <Loader2 className="h-3 w-3 animate-spin" /> : <Compass className="h-3 w-3" />}
                  Official PIN Distance
                </Button>
              </div>
              <Input id="stock-in-distance-km"
                type="number"
                value={inwardDistance || ''}
                onChange={(e) => setInwardDistance(Number(e.target.value))}
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="stock-in-transporter-gstin-optional">Transporter GSTIN (Optional)</Label>
                <Input id="stock-in-transporter-gstin-optional"
                  placeholder="15-digit GSTIN"
                  value={inwardTransporterId}
                  onChange={(e) => setInwardTransporterId(e.target.value.toUpperCase())}
                />
              </div>
              <div>
                <Label htmlFor="stock-in-transporter-name-optional">Transporter Name (Optional)</Label>
                <Input id="stock-in-transporter-name-optional"
                  placeholder="Carrier Name"
                  value={inwardTransporterName}
                  onChange={(e) => setInwardTransporterName(e.target.value)}
                />
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setInwardEwbTarget(null)}>
              Cancel
            </Button>
            <Button
              disabled={generateInwardEwbMutation.isPending || !inwardVehicle}
              onClick={() => {
                if (inwardEwbTarget) {
                  generateInwardEwbMutation.mutate({
                    id: inwardEwbTarget.id,
                    body: {
                      vehicleNumber: inwardVehicle,
                      transDistance: inwardDistance,
                      transporterId: inwardTransporterId || undefined,
                      transporterName: inwardTransporterName || undefined,
                    },
                  });
                }
              }}
            >
              {generateInwardEwbMutation.isPending && <Loader2 className="h-4 w-4 animate-spin mr-2" />}
              Generate Inward EWB
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Dialog: Cancel Inward E-Way Bill */}
      <Dialog open={Boolean(cancelInwardEwbTarget)} onOpenChange={(o) => !o && setCancelInwardEwbTarget(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Cancel Inward E-Way Bill</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="p-3 bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900/40 rounded-lg text-xs space-y-1">
              <div className="font-semibold text-rose-800 dark:text-rose-300">
                Cancel Inward EWB {cancelInwardEwbTarget?.ewbNumber}
              </div>
              <div className="text-rose-700 dark:text-rose-400">
                Cancel on the government portal within 24 hours of generation.
              </div>
            </div>

            <div>
              <Label htmlFor="stock-in-cancellation-reason">Cancellation Reason</Label>
              <Select value={cancelInwardReason} onValueChange={setCancelInwardReason}>
                <SelectTrigger id="stock-in-cancellation-reason">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="1">1 - Duplicate E-Way Bill</SelectItem>
                  <SelectItem value="2">2 - Purchase Cancelled</SelectItem>
                  <SelectItem value="3">3 - Data Entry Mistake</SelectItem>
                  <SelectItem value="4">4 - Others</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div>
              <Label htmlFor="stock-in-remarks">Remarks</Label>
              <Input id="stock-in-remarks" value={cancelInwardRemarks} onChange={(e) => setCancelInwardRemarks(e.target.value)} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCancelInwardEwbTarget(null)}>
              Back
            </Button>
            <Button
              variant="destructive"
              disabled={cancelInwardEwbMutation.isPending}
              onClick={() => {
                if (cancelInwardEwbTarget) {
                  cancelInwardEwbMutation.mutate({
                    id: cancelInwardEwbTarget.id,
                    cancelReason: cancelInwardReason,
                    cancelRemarks: cancelInwardRemarks,
                  });
                }
              }}
            >
              {cancelInwardEwbMutation.isPending && <Loader2 className="h-4 w-4 animate-spin mr-2" />}
              Confirm Cancellation
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

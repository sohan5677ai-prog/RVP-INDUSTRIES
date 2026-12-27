import { activateOnKey } from '@/lib/a11y';
import { useId, useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  Scale,
  Printer,
  RotateCcw,
  Clock,
  Video,
  Search,
  Truck,
  FileText,
  Calendar,
  User,
  Package,
  CreditCard,
  Phone,
  CheckCircle2,
  RefreshCw,
  Pencil,
  Settings,
  ShieldCheck,
  Maximize2,
  Download,
  Cloud,
  CloudOff,
  IndianRupee,
  Trash2,
  Banknote,
  BadgeCheck,
  Warehouse,
  ArrowRight,
  Navigation,
  Target,
  QrCode,
} from 'lucide-react';
import { SERVER_ORIGIN } from '@/lib/apiBase';
import { KataClock } from '@/components/kata/KataClock';
import { SegmentedToggle } from '@/components/kata/SegmentedToggle';
import { KataActivityTimer } from '@/components/kata/KataActivityTimer';
import { WeightReadout } from '@/components/kata/WeightReadout';
import { OriginalWeightPanel } from '@/components/kata/OriginalWeightPanel';
import { EwbScanDialog } from '@/components/kata/EwbScanDialog';
import { parseTargetNet, projectTargetNet } from '@/lib/kataTarget';
import { api, ApiError, getErrorMessage, getScaleApiUrl } from '@/lib/api';
import { useCameraPreview } from '@/lib/useCameraPreview';
import { useAuth } from '@/lib/auth';
import { useScale } from '@/lib/scaleContext';
import type { Party, CompanyProfile, WeighbridgeTicket, InternalWeightRecord, WaLanguage } from '@/lib/types';
import { WA_LANGUAGE_LABELS } from '@/lib/types';
import { WhatsAppIcon } from '@/components/icons/WhatsAppIcon';
import { PageHeader } from '@/components/PageHeader';
import { StatCard } from '@/components/StatCard';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Combobox } from '@/components/ui/combobox';
import { FieldCaption, Label } from '@/components/ui/label';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import { shortDate } from '@/lib/format';
import { calcKataFee, isVehicleExempt, findCompanyVehicle, clean10DigitPhone, parseCompanyVehicles } from '@/lib/calc';
import WeighbridgeSlipModal, { triggerDirectPrint, formatTicketNo, captureKataSlipImage } from '@/components/WeighbridgeSlipModal';
import { ExportButtons } from '@/components/ExportButtons';
import type { ExportColumn } from '@/lib/export';
import './WeighbridgeScreen.css';
import { confirmDialog } from '@/lib/confirm';

export const KATA_WHATSAPP_LANGUAGES: { key: WaLanguage; label: string; native: string; badge: string }[] = [
  { key: 'TE', label: 'Telugu', native: 'తెలుగు', badge: 'AP / TS' },
  { key: 'TA', label: 'Tamil', native: 'தமிழ்', badge: 'TN' },
  { key: 'KN', label: 'Kannada', native: 'ಕನ್ನಡ', badge: 'KA' },
  { key: 'HI', label: 'Hindi', native: 'हिंदी', badge: 'North / Hamali' },
  { key: 'EN', label: 'English', native: 'English', badge: 'General' },
];

interface InwardEwbMatch {
  id: string;
  ewbNo: string;
  ewbDate: string | null;
  partyId: string | null;
  partyName: string | null;
  knownParty: boolean;
  supplierName: string | null;
  supplierGstin: string | null;
  docNo: string | null;
  quantityText: string | null;
  productName: string | null;
  totalValue: number | null;
  validUpto: string | null;
}

interface ScannedEwb extends InwardEwbMatch {
  source: 'EWB' | 'EINVOICE';
  vehicleNumber: string | null;
  usedByTicketNo: number | null;
  warning: string | null;
}

export function detectDriverLanguage(vehicleNumber?: string | null): WaLanguage {
  const v = (vehicleNumber || '').trim().toUpperCase();
  if (v.startsWith('TN')) return 'TA';
  if (v.startsWith('KA')) return 'KN';
  if (v.startsWith('AP') || v.startsWith('TS')) return 'TE';
  if (/^(NL|RJ|HR|UP|DL|MH|MP|PB|GJ|CG|BR|JH|OD|WB|AS)/i.test(v)) return 'HI';
  return 'TE';
}

const MATERIALS = [
  'TAMARIND SEED',
  'PAPPU',
  'HUSK',
  'T SHELL',
  'T WASTE',
  'PRE CLEANER DUST',
  'TPS BROKENS',
  'NALLA POKKULU',
  'NALLA CHINTAPANDU',
  'TAMARIND',
  'PLASTIC BAGS',
  'OTHERS',
];

const TRANSFER_MATERIALS = [
  'TAMARIND SEED',
  'HUSK',
  'T SHELL',
  'T WASTE',
  'PRE CLEANER DUST',
  'TPS BROKENS',
  'NALLA POKKULU',
  'NALLA CHINTAPANDU',
  'TAMARIND',
  'PLASTIC BAGS',
];

const STORAGE_LOCATIONS = [
  { value: 'PGR COLD', label: 'PGR COLD (Rampalli)' },
  { value: 'Murugan', label: 'Murugan' },
  { value: 'KNM Multi', label: 'KNM Multi' },
];

function transferDirectionForMaterial(material: string): 'STORAGE_TO_RVP' | 'RVP_TO_STORAGE' {
  const m = material.trim().toUpperCase();
  return m === 'TAMARIND SEED' || m === 'BLACK SEED' ? 'STORAGE_TO_RVP' : 'RVP_TO_STORAGE';
}

function ticketTransferRoute(ticket: WeighbridgeTicket): string {
  if (!ticket.isStorageTransfer || !ticket.storageLocation) return '';
  return ticket.transferDirection === 'STORAGE_TO_RVP'
    ? `${ticket.storageLocation} → RVP`
    : `RVP → ${ticket.storageLocation}`;
}

const VEHICLE_TYPES = [
  { value: 'LORRY', label: 'Lorry / Truck (10-14 Wheeler)' },
  { value: 'TRAILER', label: 'Heavy Trailer (18-22 Wheeler)' },
  { value: 'TRACTOR', label: 'Tractor / Trolley' },
  { value: 'TIPPER', label: 'Tipper' },
  { value: 'TEMPO', label: 'Tempo / 407 / Pickup' },
  { value: 'AUTO', label: 'Small Commercial (Auto / Ape)' },
  { value: 'TANKER', label: 'Liquid / Oil Tanker' },
  { value: 'OTHER', label: 'Other Vehicle' },
];

const TRIP_TYPE_OPTIONS = [
  { value: 'FIRST', label: '1st Weight (Gross / Inward)' },
  { value: 'SECOND', label: '2nd Weight (Tare / Net Final)' },
  { value: 'SINGLE', label: 'Single Direct Weight' },
];

const LOAD_TYPE_OPTIONS = [
  { value: 'LOAD', label: 'LOAD (Loaded Consignment)' },
  { value: 'EMPTY', label: 'EMPTY (Empty Tare Truck)' },
];

const BILL_TYPE_OPTIONS = [
  { value: 'CASH', label: 'Cash' },
  { value: 'CREDIT', label: 'Credit / Due' },
  { value: 'FREE', label: 'No Charge' },
];

type EditTicketDraft = {
  id: string;
  vehicleNumber: string;
  vehicleType: string;
  tripType: string;
  partyName: string;
  partyMobile: string;
  material: string;
  loadType: string;
  billType: string;
  firstWeightKg: string;
  secondWeightKg: string;
  remarks: string;
};

const TICKET_EXPORT_COLUMNS: ExportColumn<WeighbridgeTicket>[] = [
  { header: 'Ticket No', value: (t) => formatTicketNo(t.ticketNo), numFmt: '@', align: 'right' },
  { header: 'Date', value: (t) => shortDate(t.secondWeighedAt || t.createdAt) },
  { header: 'Time', value: (t) => new Date(t.secondWeighedAt || t.createdAt).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }) },
  { header: 'Vehicle No', value: (t) => t.vehicleNumber },
  { header: 'Party / Route', value: (t) => ticketTransferRoute(t) || t.partyName || '' },
  { header: 'Movement', value: (t) => t.isStorageTransfer ? 'STORAGE TRANSFER' : 'PARTY WEIGHMENT' },
  { header: 'Storage', value: (t) => t.storageLocation ?? '' },
  { header: 'Material', value: (t) => t.material ?? '' },
  { header: 'First Weight (kg)', value: (t) => t.firstWeightKg ?? '', excel: (t) => t.firstWeightKg, numFmt: '#,##0', align: 'right' },
  { header: 'Second Weight (kg)', value: (t) => t.secondWeightKg ?? '', excel: (t) => t.secondWeightKg, numFmt: '#,##0', align: 'right' },
  { header: 'Net Weight (kg)', value: (t) => t.netWeightKg ?? '', excel: (t) => t.netWeightKg, numFmt: '#,##0', align: 'right' },
  { header: 'Original Net (kg)', value: (t) => t.actualNetWeightKg ?? '', excel: (t) => t.actualNetWeightKg ?? null, numFmt: '#,##0', align: 'right' },
  { header: 'Charge', value: (t) => Number(t.amount || 0), numFmt: '#,##0.00', align: 'right' },
  { header: 'Status', value: (t) => t.status },
  { header: 'Operator', value: (t) => t.operatorName ?? '' },
  { header: 'Remarks', value: (t) => t.remarks ?? '' },
];

export function getCameraSnapshotUrl(camNumber: 1 | 2, ts: number = Date.now()): string {
  // Always route through the cloud server so the Kata is accessible from anywhere
  return getScaleApiUrl(`/weighbridge/cctv/snapshot?cam=${camNumber}&t=${ts}`);
}

export async function captureCamSnapshotBase64(camNumber: 1 | 2): Promise<string | null> {
  const url = getCameraSnapshotUrl(camNumber, Date.now());
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const resp = await fetch(url, { signal: ctrl.signal });
    clearTimeout(timer);
    if (resp.ok) {
      const blob = await resp.blob();
      if (blob && blob.size > 500) {
        return await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onloadend = () => resolve(reader.result as string);
          reader.onerror = reject;
          reader.readAsDataURL(blob);
        });
      }
    }
  } catch {}
  return null;
}

interface CctvLiveBoxProps {
  paused?: boolean;
  camNumber: 1 | 2;
  cameraIp: string;
  label: string;
  refreshTrigger?: number;
  onStatusChange?: (online: boolean, isLocal: boolean) => void;
  onExpand?: (camNumber: 1 | 2) => void;
  relayStatus?: CctvCameraStatus;
}

interface CctvCameraStatus {
  cam: number;
  online: boolean;
  /** Bridge alive, but no lorry on the scale and nobody watching remotely - the relay is deliberately off. */
  standby?: boolean;
  source: 'CLOUD_RELAY' | 'SERVER_LAN' | 'STANDBY' | 'OFFLINE';
  relayOnline: boolean;
  lastSeen: number | null;
  ageMs: number | null;
  sizeBytes: number;
}

interface CctvStatusResponse {
  checkedAt: number;
  cam1: CctvCameraStatus;
  cam2: CctvCameraStatus;
}

function CctvLiveBox({ paused = false, camNumber, cameraIp, label, refreshTrigger, onStatusChange, onExpand, relayStatus }: CctvLiveBoxProps) {
  const { frameUrl, onFrameSettled, onFrameError, usingLocalBridge } = useCameraPreview(camNumber, !paused, refreshTrigger);
  const [isOnline, setIsOnline] = useState<boolean>(true);
  const errCountRef = useRef<number>(0);

  return (
    <div 
      role="button" tabIndex={0} onKeyDown={activateOnKey} onClick={() => onExpand?.(camNumber)}
      title="Click to open Full Live View"
      className="on-dark kata-camera-frame relative flex h-48 cursor-pointer items-center justify-center overflow-hidden rounded-xl bg-stone-950 group"
    >
      <img
        src={frameUrl}
        alt={`Camera ${camNumber} - ${label}`}
        onLoad={() => {
          errCountRef.current = 0;
          setIsOnline(true);
          onStatusChange?.(true, false);
          onFrameSettled();
        }}
        onError={() => {
          errCountRef.current += 1;
          // Hand the local bridge back to the cloud before counting this as a
          // camera fault - a stopped bridge must not look like a dead camera.
          onFrameError();
          if (errCountRef.current >= 8) {
            setIsOnline(false);
            onStatusChange?.(false, false);
          }
          onFrameSettled();
        }}
        className={cn('w-full h-full object-cover transition-opacity duration-300', !isOnline && 'opacity-40')}
      />

      {!isOnline && (
        <div className="absolute inset-0 flex flex-col items-center justify-center p-3 text-center bg-stone-950/80 backdrop-blur-xs text-stone-400">
          <Video className="h-6 w-6 text-rose-500/70 mb-1.5 animate-pulse" />
          <span className="font-semibold text-xs text-stone-200">{label}</span>
          <span className="text-xs text-stone-400 font-mono mt-0.5">{cameraIp}</span>
          <span className="text-xs text-amber-400 font-mono mt-1">
            {relayStatus?.lastSeen == null ? 'Cabin relay has not sent a frame' : 'Reconnecting to camera relay...'}
          </span>
        </div>
      )}

      {/* Elegant OSD Overlay */}
      <div className="absolute top-2 left-2 right-2 flex items-center justify-between pointer-events-none z-10">
        <div className="flex items-center gap-1.5">
          <span className="bg-stone-900/80 backdrop-blur-xs text-xs font-mono font-bold text-amber-400 px-2 py-0.5 rounded-md border border-stone-700/60 shadow-xs">
            {label}
          </span>
          {/* Where this frame came from. LAN means the cabin bridge served it
              and it cost no Render bandwidth; CLOUD means it was relayed. */}
          <span
            title={
              usingLocalBridge
                ? 'Frames are coming from the cabin bridge on this PC - no cloud bandwidth used'
                : 'Frames are being pulled from the Render cloud relay - this uses billed bandwidth'
            }
            className={cn(
              'backdrop-blur-xs text-xs font-mono font-bold px-1.5 py-0.5 rounded-md border shadow-xs',
              usingLocalBridge
                ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
                : 'bg-stone-900/80 text-stone-400 border-stone-700/60'
            )}
          >
            {usingLocalBridge ? 'LAN' : 'CLOUD'}
          </span>
        </div>
        <div className="flex items-center gap-1.5 pointer-events-auto">
          <span className="bg-stone-900/80 backdrop-blur-xs text-xs font-mono font-medium text-stone-200 px-2 py-0.5 rounded-md border border-stone-700/60 shadow-xs">
            <KataClock part="time" />
          </span>
        </div>
      </div>

      {/* Hover to Expand indicator overlay */}
      <div className="absolute inset-0 bg-stone-950/50 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center gap-1.5 text-white font-medium text-xs backdrop-blur-2xs">
        <Maximize2 className="h-4 w-4 text-amber-400 animate-bounce" />
        <span className="text-stone-100 font-semibold">Click for Full Live View</span>
      </div>

      {/* Source & IP watermark pill */}
      <div className="absolute bottom-2 left-2 pointer-events-none flex items-center gap-1.5">
        <span className="text-xs font-mono text-stone-300 bg-stone-900/80 px-1.5 py-0.5 rounded border border-stone-800">
          {cameraIp}
        </span>
        <span className={cn(
          "text-xs font-mono px-1 py-0.2 rounded border font-semibold",
          relayStatus?.online ? "bg-blue-950/80 text-blue-300 border-blue-800/60" : "bg-rose-950/80 text-rose-300 border-rose-800/60"
        )}>
          {relayStatus?.standby
            ? 'CLOUD · STANDBY'
            : relayStatus?.online
            ? `CLOUD · ${Math.max(0, Math.round((relayStatus.ageMs || 0) / 1000))}s`
            : 'CLOUD OFFLINE'}
        </span>
      </div>

      {/* Bottom right expand icon hint */}
      <div className="absolute bottom-2 right-2 pointer-events-none opacity-80 group-hover:opacity-100 transition-opacity">
        <span className="bg-stone-900/80 backdrop-blur-xs text-stone-300 p-1 rounded border border-stone-800 flex items-center justify-center shadow-xs">
          <Maximize2 className="h-3 w-3 text-amber-400" />
        </span>
      </div>
    </div>
  );
}

interface CctvFullViewDialogProps {
  camNumber: 1 | 2 | null;
  onClose: () => void;
  onSelectCam: (camNumber: 1 | 2) => void;
}

function CctvFullViewDialog({ camNumber, onClose, onSelectCam }: CctvFullViewDialogProps) {
  // 'lg': the expanded view is a big box, so it gets the higher-quality encode.
  const { frameUrl, onFrameSettled, onFrameError } = useCameraPreview(camNumber, true, 0, 'lg');
  const [isOnline, setIsOnline] = useState<boolean>(true);
  const errCountRef = useRef<number>(0);
  useEffect(() => {
    errCountRef.current = 0;
    setIsOnline(true);
  }, [camNumber]);

  if (!camNumber) return null;

  const cameraIp = camNumber === 1 ? '192.168.1.101' : '192.168.1.102';
  const label = camNumber === 1 ? 'CAM 1: ENTRY' : 'CAM 2: EXIT';
  const handleDownloadSnapshot = () => {
    const a = document.createElement('a');
    a.href = getCameraSnapshotUrl(camNumber, Date.now());
    a.download = `WEIGHBRIDGE_${label.replace(/[^A-Za-z0-9]/g, '_')}_${Date.now()}.jpg`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    toast.success(`Downloaded ${label} snapshot`);
  };

  return (
    <Dialog open={camNumber !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-4xl p-0 overflow-hidden on-dark bg-stone-950 border-stone-800 text-stone-100 shadow-2xl">
        <DialogHeader className="p-4 pb-3 border-b border-stone-800/80 bg-stone-900/60">
          <div className="flex flex-wrap items-center justify-between gap-3 pr-6">
            <div className="flex items-center gap-2.5">
              <div className="h-8 w-8 rounded-lg bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-400">
                <Video className="h-4 w-4" />
              </div>
              <div>
                <DialogTitle className="text-base font-bold text-stone-100 flex items-center gap-2">
                  <span>{label}</span>
                  <span className="text-xs font-normal font-mono text-stone-400">({cameraIp})</span>
                </DialogTitle>
                <DialogDescription className="text-xs text-stone-400">
                  Camera preview · refreshes every 5 seconds
                </DialogDescription>
              </div>
            </div>

            {/* Quick Cam 1 / Cam 2 switcher buttons */}
            <div className="flex items-center bg-stone-950 border border-stone-800 rounded-lg p-0.5">
              <button
                type="button"
                onClick={() => onSelectCam(1)}
                className={cn(
                  "px-3 py-1 text-xs font-semibold rounded-md transition-all cursor-pointer",
                  camNumber === 1 
                    ? "bg-amber-500 text-stone-950 shadow-xs" 
                    : "text-stone-400 hover:text-stone-200"
                )}
              >
                CAM 1: ENTRY
              </button>
              <button
                type="button"
                onClick={() => onSelectCam(2)}
                className={cn(
                  "px-3 py-1 text-xs font-semibold rounded-md transition-all cursor-pointer",
                  camNumber === 2 
                    ? "bg-amber-500 text-stone-950 shadow-xs" 
                    : "text-stone-400 hover:text-stone-200"
                )}
              >
                CAM 2: EXIT
              </button>
            </div>
          </div>
        </DialogHeader>

        {/* Video Canvas Container */}
        <div className="relative aspect-video max-h-[68vh] w-full bg-black flex items-center justify-center overflow-hidden select-none">
          {frameUrl ? (
            <img
              key={`${camNumber}-cloud`}
              src={frameUrl}
              alt={label}
              onLoad={() => {
                errCountRef.current = 0;
                setIsOnline(true);
                onFrameSettled();
              }}
              onError={() => {
                errCountRef.current += 1;
                // Drop back to the cloud relay if the LAN bridge stopped.
                onFrameError();
                if (errCountRef.current >= 8) {
                  setIsOnline(false);
                }
                onFrameSettled();
              }}
              className={cn("w-full h-full object-contain transition-opacity duration-200", !isOnline && "opacity-40")}
            />
          ) : (
            <div className="flex flex-col items-center justify-center text-stone-400 gap-2">
              <RefreshCw className="h-6 w-6 animate-spin text-amber-400" />
              <span className="text-xs font-mono">Loading stream...</span>
            </div>
          )}

          {!isOnline && (
            <div className="absolute inset-0 flex flex-col items-center justify-center p-4 text-center bg-stone-950/85 backdrop-blur-xs text-stone-400">
              <Video className="h-8 w-8 text-rose-500/70 mb-2 animate-pulse" />
              <span className="font-semibold text-sm text-stone-200">{label}</span>
              <span className="text-xs text-stone-400 font-mono mt-0.5">{cameraIp}</span>
              <span className="text-xs text-amber-400 font-mono mt-1.5">Connecting to camera feed...</span>
            </div>
          )}

          {/* OSD Top Bar */}
          <div className="absolute top-3 left-3 right-3 flex items-center justify-between pointer-events-none">
            <div className="flex items-center gap-2 bg-stone-950/80 backdrop-blur-md px-2.5 py-1 rounded-md border border-stone-700/60 shadow-md">
              <span className="h-2.5 w-2.5 rounded-full bg-emerald-500 animate-pulse" />
              <span className="text-xs font-bold font-mono text-emerald-400 uppercase tracking-wider">LIVE FEED</span>
              <span className="text-xs font-mono px-1.5 py-0.5 rounded border font-semibold text-blue-300 bg-blue-950/60 border-blue-700/40">
                CLOUD RELAY
              </span>
            </div>

            <div className="bg-stone-950/80 backdrop-blur-md px-2.5 py-1 rounded-md border border-stone-700/60 text-xs font-mono font-medium text-stone-200 shadow-md">
              <KataClock part="time" />
            </div>
          </div>

          {/* OSD Bottom Bar */}
          <div className="absolute bottom-3 left-3 pointer-events-none flex items-center gap-2">
            <div className="bg-stone-950/85 backdrop-blur-md px-2.5 py-1 rounded-md border border-stone-700/60 text-xs font-mono text-stone-300 shadow-md">
              CP PLUS HD IP CAMERA • {cameraIp}:554
            </div>
          </div>
        </div>

        {/* Action Toolbar */}
        <div className="p-3 bg-stone-900/90 border-t border-stone-800 flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={handleDownloadSnapshot}
              className="bg-stone-800 border-stone-700 text-stone-200 hover:bg-stone-700 hover:text-white text-xs h-8 gap-1.5"
            >
              <Download className="h-3.5 w-3.5 text-amber-400" />
              <span>Save HD Snapshot</span>
            </Button>
          </div>

          <Button
            size="sm"
            onClick={onClose}
            className="bg-amber-500 hover:bg-amber-600 text-stone-950 font-semibold text-xs h-8 px-4"
          >
            Close Full View
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}


/**
 * An arriving purchase lorry, as /gps/arrivals returns it. Only the fields the
 * cabin needs - the full shape lives on the Vehicle Tracking page.
 */
interface ArrivingLorry {
  id: string;
  /**
   * PURCHASE: a loaded lorry arriving against a purchase order - weighed in on
   * its way to the pit. LOADING: an empty one the transporter sent to collect a
   * sale load - weighed for its tare before it goes under the spout. The ticket
   * the cabin opens differs in its load type and its material, so the strip has
   * to say which.
   */
  kind: 'PURCHASE' | 'LOADING';
  bookingId: string | null;
  slotId: string | null;
  requirementCode: string | null;
  lorryNumber: string | null;
  driverName: string | null;
  driverPhone: string | null;
  /** Supplier on a purchase arrival, buyer on a loading one. */
  counterparty: string;
  destination: string | null;
  kataMaterial: string;
  tonnageKg: number | null;
  distanceKm: number | null;
  etaAt: string | null;
  phase: 'BOOKED' | 'EN_ROUTE' | 'APPROACHING' | 'AT_GATE';
  /**
   * Due today or overdue with no live position. These belong on the strip as
   * much as the ones the board can see coming: a lorry whose tracker died is
   * still a lorry the operator is about to weigh.
   */
  awaitingAtMill: boolean;
}

interface ArrivalsFeed {
  rings: { approachKm: number; gateKm: number; alertsEnabled: boolean };
  arrivals: ArrivingLorry[];
}

export default function WeighbridgeScreen({ cabinMode = false }: { cabinMode?: boolean }) {
  const fieldId = useId();
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const scale = useScale();

  // Active view tab: entry -> pending second weight -> payment verification -> register
  const [activeTab, setActiveTab] = useState<'entry' | 'pending' | 'payment' | 'history'>('entry');

  // Form states
  const [vehicleNumber, setVehicleNumber] = useState<string>('');
  const [vehicleType, setVehicleType] = useState<string>('LORRY');
  const [tripType, setTripType] = useState<'FIRST' | 'SECOND' | 'SINGLE'>('FIRST');
  const [partyName, setPartyName] = useState<string>('');
  // Inward e-way bill that filled the party (sent with the ticket so it is not reused).
  const [inwardEwbId, setInwardEwbId] = useState<string | null>(null);
  // E-way bill read off the driver's paper by the QR scanner.
  const [scannedEwb, setScannedEwb] = useState<ScannedEwb | null>(null);
  const [ewbScanOpen, setEwbScanOpen] = useState(false);
  const [isStorageTransfer, setIsStorageTransfer] = useState<boolean>(false);
  const [storageLocation, setStorageLocation] = useState<string>('');
  const [material, setMaterial] = useState<string>('TAMARIND SEED');
  const [loadType, setLoadType] = useState<'LOAD' | 'EMPTY'>('LOAD');
  const [billType, setBillType] = useState<'CASH' | 'CREDIT' | 'FREE'>('CASH');
  const [charges, setCharges] = useState<string>('0');
  const [driverMobile, setDriverMobile] = useState<string>('');
  const [remarks, setRemarks] = useState<string>('');

  // Weight tracking states
  const [firstWeight, setFirstWeight] = useState<number | null>(null);
  const [manualWeightInput, setManualWeightInput] = useState<string>('');
  const [isManualOverride, setIsManualOverride] = useState<boolean>(false);
  const [pendingTicketId, setPendingTicketId] = useState<string | null>(null);
  // Target net (Pappu): entered on the first weight, applied on the second.
  const [targetNetInput, setTargetNetInput] = useState<string>('');

  const manualInputRef = useRef<HTMLInputElement>(null);

  // Operator's own "the indicator says NO DLC" flag, for when the ERP has not
  // picked it up. Lives for this page session only: a flag saved across
  // refreshes kept blocking scale weights long after the load cell was fixed.
  const [manualNoDls, setManualNoDls] = useState<boolean>(false);
  useEffect(() => {
    try {
      localStorage.removeItem('rvp_kata_manual_no_dlc'); // drop the old persisted flag
    } catch {}
  }, []);

  const toggleNoDlc = useCallback(() => {
    setManualNoDls((prev) => {
      const next = !prev;
      if (next) toast.warning('Scale flagged as NO DLC (load cell lost)');
      else toast.success('Scale returned to standard mode');
      return next;
    });
  }, []);

  // The fault comes only from the indicator's own frames (scale.fault). A
  // connection error is an OFFLINE scale and is handled as such below.
  const detectedFault = scale.fault;
  const isNoDls = manualNoDls || detectedFault !== null;

  const noDlcLabel = detectedFault ?? 'NO DLC';

  // Cameras & Snapshot triggers
  const [camRefreshTrigger, setCamRefreshTrigger] = useState<number>(0);
  const [activeSnapshots, setActiveSnapshots] = useState<{ cam1?: string; cam2?: string } | null>(null);
  const [showCamSettings, setShowCamSettings] = useState<boolean>(false);
  const [expandedCam, setExpandedCam] = useState<1 | 2 | null>(null);

  // Active Slip Modal
  const [slipModalTicket, setSlipModalTicket] = useState<WeighbridgeTicket | null>(null);

  // Search & Filter in History tab
  const [historySearch, setHistorySearch] = useState<string>('');
  const [historyMovement, setHistoryMovement] = useState<'ALL' | 'TRANSFER' | 'REGULAR'>('ALL');
  const [historyMaterial, setHistoryMaterial] = useState<string>('ALL');
  const [historyFromDate, setHistoryFromDate] = useState<string>('');
  const [historyToDate, setHistoryToDate] = useState<string>('');
  const [historySort, setHistorySort] = useState<'NEWEST' | 'OLDEST' | 'COMMODITY'>('NEWEST');
  const [editingTicket, setEditingTicket] = useState<EditTicketDraft | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<WeighbridgeTicket | null>(null);
  const [paymentTarget, setPaymentTarget] = useState<WeighbridgeTicket | null>(null);
  const [paymentReference, setPaymentReference] = useState<string>('CASH');
  const [paymentDriverMobile, setPaymentDriverMobile] = useState<string>('');
  const [paymentLanguage, setPaymentLanguage] = useState<WaLanguage>('TE');
  const [paymentSendWhatsapp, setPaymentSendWhatsapp] = useState<boolean>(true);

  // Dedicated Send WhatsApp Slip modal state
  const [sendSlipTarget, setSendSlipTarget] = useState<WeighbridgeTicket | null>(null);
  const [sendSlipMobile, setSendSlipMobile] = useState<string>('');
  const [sendSlipLanguage, setSendSlipLanguage] = useState<WaLanguage>('TE');

  // Fetch next ticket number
  const { data: ticketNumData } = useQuery({
    queryKey: ['weighbridge-next-ticket'],
    queryFn: async () => {
      try {
        return await api<{ nextTicketNo: number }>('/weighbridge/next-number');
      } catch {
        return await api<{ nextTicketNo: number }>('/weighbridge/tickets/next-number');
      }
    },
    // Refreshed on save and on window focus; no need to poll it.
    staleTime: 30_000,
    refetchOnWindowFocus: true,
  });

  const nextTicketNo = ticketNumData?.nextTicketNo ?? 1;

  /**
   * Lorries the transporter has booked against an open purchase order, with how
   * far out each one is.
   *
   * The cabin's whole reason for having this: a lorry inside the gate ring is
   * about to be on the weighbridge, and every field on its ticket is already
   * known - the plate from the transporter's message, the supplier from the
   * purchase order, the driver's phone from the booking. Typing them again at
   * the moment the lorry is sitting on the plate is the slowest part of the job.
   *
   * No ticket row is created here. WeighbridgeTicket.ticketNo is a unique
   * counter and the ticket book is an audited document: minting a number when a
   * lorry comes within three km would leave a cancelled ticket behind every
   * time one turned away or was diverted. The ticket is still created on the
   * first weighment, exactly as before - this only fills the form.
   */
  const { data: arrivalsFeed } = useQuery<ArrivalsFeed>({
    queryKey: ['gps-arrivals'],
    queryFn: () => api<ArrivalsFeed>('/gps/arrivals'),
    // The approach is the one thing on this screen that changes minute to
    // minute, and the payload is a handful of bookings.
    refetchInterval: 60_000,
    // A cabin with no GPS configured must not show an error strip all day.
    retry: false,
  });

  /**
   * Only what matters to someone standing at the kata: what the board can see
   * coming in, plus what is due and cannot be seen at all.
   *
   * That second group is not a nicety. A confirmed lorry whose tracker has been
   * off for a fortnight has no distance, so it never reaches APPROACHING and
   * never appeared here - on the day it was parked outside the cabin. The
   * operator went looking for it by hand instead.
   */
  const arrivingNow = useMemo(
    () =>
      (arrivalsFeed?.arrivals ?? []).filter(
        (a) => a.phase === 'AT_GATE' || a.phase === 'APPROACHING' || a.awaitingAtMill
      ),
    [arrivalsFeed]
  );

  /** Fill the entry form from a booking. One tap, then weigh. */
  const fillFromArrival = useCallback((a: ArrivingLorry) => {
    if (a.lorryNumber) setVehicleNumber(a.lorryNumber);
    setPartyName(a.counterparty === '-' ? '' : a.counterparty);
    if (a.driverPhone) setDriverMobile(a.driverPhone);
    setMaterial(a.kataMaterial);
    // A purchase lorry arrives loaded and is weighed on the way in; a lorry
    // coming to load arrives empty and this weighment is its tare. Either way
    // it is a first weighment, and neither is a storage transfer.
    setLoadType(a.kind === 'LOADING' ? 'EMPTY' : 'LOAD');
    setTripType('FIRST');
    setIsStorageTransfer(false);
    setActiveTab('entry');
    toast.success(`${a.lorryNumber ?? 'Lorry'} filled in - check the weight and save`);
  }, []);

  /**
   * Open the ticket by itself for the first lorry to reach the gate ring.
   *
   * The office asked for this: at two km out there is nothing left to decide,
   * and the operator should find the form already filled rather than hunting
   * the right card on the strip while a lorry waits on the plate.
   *
   * Three things keep it from fighting the operator. It only fires on the entry
   * tab with the form still untouched - an empty vehicle box is the test, so a
   * ticket already being typed is never overwritten. It fires once per lorry,
   * latched by the arrival id in a ref that survives the minute-by-minute
   * refetch. And it takes the nearest lorry only, so two arriving together do
   * not race: the second is one tap away on the strip, as before.
   */
  const autoOpenedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (activeTab !== 'entry') return;
    if (vehicleNumber.trim() !== '') return;
    const atGate = (arrivalsFeed?.arrivals ?? [])
      .filter((a) => a.phase === 'AT_GATE' && a.lorryNumber && !autoOpenedRef.current.has(a.id))
      .sort((x, y) => (x.distanceKm ?? 99) - (y.distanceKm ?? 99));
    const next = atGate[0];
    if (!next) return;
    autoOpenedRef.current.add(next.id);
    fillFromArrival(next);
  }, [arrivalsFeed, activeTab, vehicleNumber, fillFromArrival]);

  // Fetch pending trucks (awaiting second weight)
  const { data: rawPendingTickets = [], refetch: refetchPending } = useQuery<WeighbridgeTicket[]>({
    queryKey: ['weighbridge-pending'],
    queryFn: async () => {
      try {
        return await api<WeighbridgeTicket[]>('/weighbridge/pending');
      } catch {
        return await api<WeighbridgeTicket[]>('/weighbridge/tickets/pending');
      }
    },
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
  });

  // Fetch all tickets for history
  const { data: allTickets = [] } = useQuery<WeighbridgeTicket[]>({
    queryKey: ['weighbridge-tickets'],
    queryFn: () => api<WeighbridgeTicket[]>('/weighbridge/tickets?limit=100'),
  });

  // Newest weighment of any kind, so a typed-weight ticket also resets the idle timer.
  const lastTicketAt = useMemo(() => {
    let newest = 0;
    for (const t of [...allTickets, ...rawPendingTickets]) {
      for (const at of [t.firstWeighedAt, t.secondWeighedAt, t.createdAt]) {
        const ms = at ? Date.parse(at) : NaN;
        if (ms > newest) newest = ms;
      }
    }
    return newest || null;
  }, [allTickets, rawPendingTickets]);

  const historyQuery = useMemo(() => {
    const params = new URLSearchParams({ all: 'true', sort: historySort });
    if (historySearch.trim()) params.set('search', historySearch.trim());
    if (historyMovement !== 'ALL') params.set('movement', historyMovement);
    if (historyMaterial !== 'ALL') params.set('material', historyMaterial);
    if (historyFromDate) params.set('fromDate', historyFromDate);
    if (historyToDate) params.set('toDate', historyToDate);
    return params.toString();
  }, [historySearch, historyMovement, historyMaterial, historyFromDate, historyToDate, historySort]);

  const { data: registerTickets = [], refetch: refetchHistory } = useQuery<WeighbridgeTicket[]>({
    queryKey: ['weighbridge-ticket-register', historyQuery],
    queryFn: () => api<WeighbridgeTicket[]>(`/weighbridge/tickets?${historyQuery}`),
  });

  // Resilient pending tickets list: combines direct pending query with
  // any tickets in allTickets that have PENDING_SECOND status
  const pendingTickets = useMemo(() => {
    if (rawPendingTickets && rawPendingTickets.length > 0) {
      return rawPendingTickets;
    }
    return allTickets.filter((t) => t.status === 'PENDING_SECOND');
  }, [rawPendingTickets, allTickets]);

  const completedTickets = useMemo(
    () => allTickets.filter((ticket) => ticket.status === 'COMPLETED'),
    [allTickets],
  );
  const pendingPaymentCount = useMemo(
    () => completedTickets.filter((ticket) => Number(ticket.amount || 0) > 0 && !ticket.paidAt).length,
    [completedTickets],
  );

  // Fetch ERP parties for auto-complete suggestions
  const { data: parties = [] } = useQuery<Party[]>({
    queryKey: ['parties'],
    queryFn: () => api<Party[]>('/parties'),
  });

  // Fetch Company Profile for Print Header & Exemption
  const { data: companyProfile } = useQuery<CompanyProfile>({
    queryKey: ['company'],
    queryFn: () => api<CompanyProfile>('/settings/company'),
  });

  const isKnmVehicle = useCallback((vehNo?: string | null, party?: string | null) => {
    if (!vehNo && !party) return false;
    const cleanVeh = (vehNo ?? '').trim().toUpperCase();
    if (isVehicleExempt(cleanVeh, companyProfile?.companyVehicles)) return true;
    if (cleanVeh && /knm/i.test(cleanVeh)) return true;
    if (party && /knm/i.test(party)) return true;
    return false;
  }, [companyProfile?.companyVehicles]);

  const isTicketTransfer = useCallback((ticket: WeighbridgeTicket) => {
    return Boolean(
      ticket.isStorageTransfer ||
      ticket.storageLocation ||
      ticket.transferDirection ||
      (ticket.partyName && (ticket.partyName.includes('→') || ticket.partyName.includes('->') || /cold|storage|godown/i.test(ticket.partyName)))
    );
  }, []);

  const isTicketBuyerSale = useCallback((ticket: WeighbridgeTicket) => {
    if (!ticket.partyName) return false;
    const cleanName = ticket.partyName.trim().toLowerCase();
    const party = parties.find(p => p.name.trim().toLowerCase() === cleanName);
    return party?.type === 'BUYER';
  }, [parties]);

  const isEligibleForWhatsappSlip = useCallback((ticket: WeighbridgeTicket) => {
    // Release slip is ONLY for inward purchases
    // NOT for sales, NOT for transfers, and NOT for KNM company vehicles
    if (isKnmVehicle(ticket.vehicleNumber, ticket.partyName)) return false;
    if (isTicketTransfer(ticket)) return false;
    if (isTicketBuyerSale(ticket)) return false;
    return true;
  }, [isKnmVehicle, isTicketTransfer, isTicketBuyerSale]);

  const vehicleOptions = useMemo(() => {
    const latest = new Map<string, { value: string; label: string; hint?: string }>();

    // 1. All company vehicles (KNM vehicles & drivers)
    const companyList = parseCompanyVehicles(companyProfile?.companyVehicles);
    for (const cv of companyList) {
      const v = cv.number.trim().toUpperCase();
      if (v) {
        latest.set(v, {
          value: v,
          label: v,
          hint: `KNM · ${cv.driverName || 'Driver'}${cv.driverPhone ? ` (${clean10DigitPhone(cv.driverPhone)})` : ''}`,
        });
      }
    }

    // 2. Recent tickets
    for (const ticket of allTickets) {
      const value = ticket.vehicleNumber.trim().toUpperCase();
      if (value && !latest.has(value)) {
        latest.set(value, {
          value,
          label: value,
          hint: ticketTransferRoute(ticket) || ticket.partyName || ticket.material || (ticket.partyMobile ? `Ph: ${ticket.partyMobile}` : undefined),
        });
      }
    }

    return Array.from(latest.values());
  }, [allTickets, companyProfile?.companyVehicles]);

  const partyOptions = useMemo(() => {
    const names = new Map<string, string>();
    for (const party of parties) names.set(party.name.trim().toUpperCase(), party.name.trim());
    for (const ticket of allTickets) {
      if (ticket.partyName?.trim()) names.set(ticket.partyName.trim().toUpperCase(), ticket.partyName.trim());
    }
    return Array.from(names.values())
      .sort((a, b) => a.localeCompare(b))
      .map((name) => ({ value: name, label: name }));
  }, [parties, allTickets]);

  // Vehicle and party suggestions select only that field. A new carta must not
  // inherit transaction details or internal-transfer mode from an older ticket.
  const selectVehicle = useCallback((value: string) => {
    setVehicleNumber(value.toUpperCase());
  }, []);

  // Company driver details come from the vehicle master, not past cartas.
  useEffect(() => {
    const cv = findCompanyVehicle(vehicleNumber, companyProfile?.companyVehicles);
    if (cv) {
      setBillType('FREE');
      const phone = cv.driverPhone ? clean10DigitPhone(cv.driverPhone) : '9440416639';
      setDriverMobile((cur) => cur.trim() || phone);
    }
  }, [vehicleNumber, companyProfile?.companyVehicles]);

  const selectParty = useCallback((value: string) => {
    setPartyName(value);
  }, []);

  const { data: cctvStatus, refetch: refetchCctvStatus } = useQuery<CctvStatusResponse>({
    queryKey: ['weighbridge-cctv-status'],
    queryFn: async () => {
      const response = await fetch(getScaleApiUrl('/weighbridge/cctv/status'), {
        cache: 'no-store',
      });
      if (!response.ok) throw new Error('CCTV relay status unavailable');
      return response.json();
    },
    refetchInterval: 15_000,
    retry: false,
  });

  // Cabin print agent status
  const { data: printAgentStatus } = useQuery<{
    agentOnline: boolean;
    pendingCount: number;
    printerName?: string | null;
    printerReady?: boolean | null;
    printerError?: string | null;
  }>({
    queryKey: ['weighbridge-print-agent-status'],
    queryFn: () => api('/weighbridge/print-queue/status'),
    refetchInterval: 30_000,
    retry: false,
  });

  const locallySavedTicketTimestamps = useRef<Map<string, number>>(new Map());
  const lastLocalSaveAt = useRef(0);
  // The print agent on this PC is taking jobs, so this screen need not also ask.
  const printAgentHandlesQueue = useRef(false);
  printAgentHandlesQueue.current = Boolean(printAgentStatus?.agentOnline && printAgentStatus?.printerReady);

  // Cabin Browser Auto-Print Listener:
  // When running in Kata Cabin (/kata-cabin), automatically poll pending print jobs
  // from the cloud and print them directly through the browser!
  useEffect(() => {
    if (!cabinMode) return;

    let isPrinting = false;
    const interval = setInterval(async () => {
      if (isPrinting) return;
      // One checker at a time. The exception is just after a save here: that slip
      // was already printed on this PC, and its queued AUTO copy must be closed
      // below before the agent prints it a second time.
      if (printAgentHandlesQueue.current && Date.now() - lastLocalSaveAt.current > 20_000) return;
      try {
        const pendingJobs = await api<
          Array<{
            id: string;
            ticketId: string;
            ticketNo: number;
            requestedBy?: string;
            ticket?: WeighbridgeTicket;
          }>
        >('/weighbridge/print-queue/pending');

        if (pendingJobs && pendingJobs.length > 0) {
          isPrinting = true;
          for (const job of pendingJobs) {
            if (job.ticket) {
              const savedLocallyAt = locallySavedTicketTimestamps.current.get(job.ticket.id);
              // Only skip duplicate AUTO-prints if THIS cabin PC was the one that saved it within the last 15s
              const isDuplicateAutoPrint =
                job.requestedBy === 'AUTO' &&
                Boolean(savedLocallyAt && Date.now() - savedLocallyAt < 15000);

              if (!isDuplicateAutoPrint) {
                toast.info(`Cabin Printer: Printing Ticket #${formatTicketNo(job.ticketNo)}...`);
                await triggerDirectPrint(job.ticket);
              } else {
                console.log(`[Cabin] Skipped duplicate auto-print for Ticket #${formatTicketNo(job.ticketNo)} (already printed on save)`);
              }

              // Mark completed in cloud queue
              await api(`/weighbridge/print-queue/${job.id}/complete`, {
                method: 'PATCH',
                body: JSON.stringify({ status: 'COMPLETED' }),
              });
              queryClient.invalidateQueries({ queryKey: ['weighbridge-print-agent-status'] });
              queryClient.invalidateQueries({ queryKey: ['weighbridge-tickets'] });
              await new Promise((r) => setTimeout(r, 1500));
            }
          }
        }
      } catch {
        // Ignore network interruptions
      } finally {
        isPrinting = false;
      }
    }, 3500);

    return () => clearInterval(interval);
  }, [cabinMode, queryClient]);

  const bothCamerasOnline = Boolean(cctvStatus?.cam1.online && cctvStatus?.cam2.online);

  // Current weight from scale or manual input
  const currentLiveWeight = useMemo(() => {
    if (isManualOverride) {
      const parsed = parseFloat(manualWeightInput);
      return isNaN(parsed) ? 0 : parsed;
    }
    return scale.liveWeight ?? 0;
  }, [isManualOverride, manualWeightInput, scale.liveWeight]);

  // Net weight calculation
  const calculatedNetWeight = useMemo(() => {
    if (tripType === 'SECOND' && firstWeight != null) {
      return Math.abs(currentLiveWeight - firstWeight);
    }
    if (tripType === 'SINGLE') {
      return currentLiveWeight;
    }
    return null;
  }, [tripType, firstWeight, currentLiveWeight]);

  const targetNetKg = tripType === 'SINGLE' ? null : parseTargetNet(targetNetInput);
  // Pappu first weight cannot be saved without the buyer's target net
  // (storage transfers have no buyer, so they are exempt). Server enforces too.
  const targetNetRequired = tripType === 'FIRST' && material === 'PAPPU' && !isStorageTransfer;
  const targetProjection = useMemo(() => {
    if (tripType !== 'SECOND' || firstWeight == null || targetNetKg == null) return null;
    return projectTargetNet(firstWeight, currentLiveWeight, targetNetKg);
  }, [tripType, firstWeight, targetNetKg, currentLiveWeight]);
  // What the ticket will record: the target when applied, else the real net.
  const targetInForce = Boolean(targetProjection && !targetProjection.tooFar && currentLiveWeight > 0);
  const recordedNetWeight = targetInForce ? targetProjection!.recordedNetKg : calculatedNetWeight;
  const recordedSecondWeight = targetInForce ? targetProjection!.recordedSecondKg : currentLiveWeight;

  /**
   * Why Save is not allowed right now, or null. A scale weight needs a live,
   * settled reading; a typed weight needs a reason.
   */
  const weightBlockReason = useMemo<string | null>(() => {
    if (targetProjection?.tooFar && currentLiveWeight > 0) {
      return 'Target net is more than 15% away from the real net - check or clear the target';
    }
    if (isManualOverride) return null;
    if (isNoDls) return `Scale shows ${noDlcLabel} - use Manual override (F8)`;
    if (!scale.isScaleOnline) return 'Scale is not connected - use Manual override (F8)';
    if (!scale.isStable) return 'Weight is still moving - wait for STABLE';
    return null;
  }, [targetProjection, currentLiveWeight, isManualOverride, isNoDls, noDlcLabel, scale.isScaleOnline, scale.isStable]);

  const storageTransferDirection = transferDirectionForMaterial(material);

  const isCurrentVehicleExempt = useMemo(() => {
    return isKnmVehicle(vehicleNumber, partyName);
  }, [isKnmVehicle, vehicleNumber, partyName]);

  useEffect(() => {
    if (isCurrentVehicleExempt && billType !== 'FREE') {
      setBillType('FREE');
    }
  }, [isCurrentVehicleExempt, billType]);

  const calculatedKataFee = useMemo(() => {
    if (billType === 'FREE' || isCurrentVehicleExempt || recordedNetWeight == null || recordedNetWeight <= 0) return 0;
    return calcKataFee(
      recordedNetWeight,
      isCurrentVehicleExempt,
    );
  }, [billType, isCurrentVehicleExempt, recordedNetWeight]);

  useEffect(() => {
    setCharges(String(calculatedKataFee));
  }, [calculatedKataFee]);

  // Today's numbers come from the server for the whole IST day. They used to be
  // computed from the 100 newest tickets, so a busy day under-counted, and a
  // pending ticket's first weight was added into "net cargo weighed".
  const todayIst = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const { data: todayTickets = [] } = useQuery<WeighbridgeTicket[]>({
    queryKey: ['weighbridge-today', todayIst],
    queryFn: () => api<WeighbridgeTicket[]>(`/weighbridge/tickets?fromDate=${todayIst}&toDate=${todayIst}&all=true`),
    refetchInterval: 60_000,
    enabled: !cabinMode,
  });
  const stats = useMemo(() => {
    const live = todayTickets.filter((t) => t.status !== 'CANCELLED');
    const done = live.filter((t) => t.status === 'COMPLETED');
    const totalKg = done.reduce((sum, t) => sum + (t.netWeightKg || 0), 0);
    return {
      todayCount: live.length,
      todayTonnes: (totalKg / 1000).toFixed(2),
      pendingCount: pendingTickets.length,
      todayFees: done.reduce((sum, t) => sum + (Number(t.amount) || 0), 0),
    };
  }, [todayTickets, pendingTickets]);

  // Reset form
  const handleResetForm = useCallback(() => {
    setVehicleNumber('');
    setVehicleType('LORRY');
    setTripType('FIRST');
    setPartyName('');
    setInwardEwbId(null);
    setScannedEwb(null);
    setIsStorageTransfer(false);
    setStorageLocation('');
    setMaterial('PAPPU');
    setLoadType('LOAD');
    setBillType('CASH');
    setCharges('0');
    setDriverMobile('');
    setRemarks('');
    setFirstWeight(null);
    setManualWeightInput('');
    setIsManualOverride(false);
    setPendingTicketId(null);
    setTargetNetInput('');
    setActiveSnapshots(null);
  }, []);

  // Pick pending truck for 2nd weight
  const handleSelectPendingTruck = useCallback((ticket: WeighbridgeTicket) => {
    setPendingTicketId(ticket.id);
    setVehicleNumber(ticket.vehicleNumber);
    setVehicleType(ticket.vehicleType || 'LORRY');
    setTripType('SECOND');
    setPartyName(ticket.partyName || '');
    setIsStorageTransfer(Boolean(ticket.isStorageTransfer));
    setStorageLocation(ticket.storageLocation || '');
    setMaterial(ticket.material || 'TAMARIND SEED');
    setLoadType(ticket.loadType === 'LOAD' ? 'EMPTY' : 'LOAD');
    setFirstWeight(ticket.firstWeightKg);
    setBillType((ticket.billType as 'CASH' | 'CREDIT' | 'FREE') || 'CASH');
    setDriverMobile(ticket.partyMobile || '');
    setCharges('0');
    setRemarks(ticket.remarks || '');
    setTargetNetInput(ticket.targetNetKg ? String(ticket.targetNetKg) : '');
    setActiveTab('entry');
    toast.info(`Loaded truck ${ticket.vehicleNumber} (First Weight: ${ticket.firstWeightKg} Kg)`);
  }, []);

  /**
   * The trip type should not be a question. If the plate typed or picked has
   * exactly one open first-weight ticket, this is its second weight: load that
   * ticket. The operator can still choose "First" by hand - that choice is
   * remembered for the plate so it is not flipped back.
   */
  const declinedPairingRef = useRef<string>('');
  useEffect(() => {
    if (activeTab !== 'entry' || pendingTicketId || tripType !== 'FIRST') return;
    const norm = (v: string) => v.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const plate = norm(vehicleNumber);
    if (plate.length < 6 || declinedPairingRef.current === plate) return;
    const hits = pendingTickets.filter((t) => norm(t.vehicleNumber) === plate);
    if (hits.length === 1) {
      handleSelectPendingTruck(hits[0]);
    }
  }, [vehicleNumber, pendingTickets, pendingTicketId, tripType, activeTab, handleSelectPendingTruck]);

  /**
   * Inward e-way bill autofill. Suppliers' EWBs are pulled from NIC the day
   * after they are raised (NIC refuses today's list), so a lorry that took a
   * day or more on the road is already known by its Part-B vehicle number.
   * Typing the plate fills the party - only into an empty party box, so a name
   * the operator typed is never overwritten. Two EWBs on one lorry: a choice.
   */
  const ewbPlate = vehicleNumber.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const ewbLookupOn =
    activeTab === 'entry' && tripType === 'FIRST' && !pendingTicketId && !isStorageTransfer && loadType === 'LOAD' && ewbPlate.length >= 8;
  const { data: ewbMatches = [] } = useQuery<InwardEwbMatch[]>({
    queryKey: ['inward-ewb-match', ewbPlate],
    queryFn: () => api<InwardEwbMatch[]>(`/weighbridge/inward-ewb/match?vehicle=${encodeURIComponent(ewbPlate)}`),
    enabled: ewbLookupOn,
    staleTime: 60_000,
    retry: false,
  });
  const ewbScanCtx = activeTab === 'entry' && tripType === 'FIRST' && !pendingTicketId && !isStorageTransfer && loadType === 'LOAD';
  const activeEwbMatches = useMemo(() => {
    const scanned = ewbScanCtx && scannedEwb?.id && !scannedEwb.usedByTicketNo ? [scannedEwb] : [];
    const byPlate = ewbLookupOn ? ewbMatches.filter((m) => m.id !== scannedEwb?.id) : [];
    return [...scanned, ...byPlate];
  }, [ewbScanCtx, scannedEwb, ewbLookupOn, ewbMatches]);
  const selectedEwb = activeEwbMatches.find((m) => m.id === inwardEwbId) ?? null;

  const applyEwb = useCallback((m: InwardEwbMatch, announce: boolean) => {
    setInwardEwbId(m.id);
    if (m.partyName) setPartyName(m.partyName);
    if (announce) {
      toast.success(`Party filled from e-way bill ${m.ewbNo}${m.partyName ? `: ${m.partyName}` : ''}`);
    }
  }, []);

  const ewbAutoRef = useRef<string>('');
  useEffect(() => {
    if (!ewbLookupOn || activeEwbMatches.length !== 1) return;
    const m = activeEwbMatches[0];
    if (ewbAutoRef.current === `${ewbPlate}:${m.id}`) return;
    ewbAutoRef.current = `${ewbPlate}:${m.id}`;
    if (partyName.trim() && partyName.trim().toUpperCase() !== (m.partyName ?? '').toUpperCase()) {
      // Operator already typed a different party: link nothing, show the hint.
      return;
    }
    applyEwb(m, true);
  }, [ewbLookupOn, activeEwbMatches, ewbPlate, partyName, applyEwb]);

  /**
   * QR scanned off the driver's e-way bill: fill party, lorry (if the box is
   * empty) and put the EWB / invoice number into remarks so it prints on the
   * slip. A plate the operator already typed is never overwritten.
   */
  const scanMutation = useMutation({
    mutationFn: (code: string) => api<ScannedEwb>('/weighbridge/inward-ewb/scan', { method: 'POST', body: JSON.stringify({ code }) }),
    onSuccess: (r) => {
      setEwbScanOpen(false);
      setScannedEwb(r);
      if (r.partyName) setPartyName(r.partyName);
      if (r.source === 'EWB' && r.id && !r.usedByTicketNo) setInwardEwbId(r.id);
      if (r.vehicleNumber) {
        const typed = vehicleNumber.toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (!typed) setVehicleNumber(r.vehicleNumber);
        else if (typed !== r.vehicleNumber) toast.warning(`Lorry on the e-way bill is ${r.vehicleNumber}, but ${typed} is typed. Check the lorry.`);
      }
      const tag = [r.ewbNo && `EWB ${r.ewbNo}`, r.docNo && `Inv ${r.docNo}`].filter(Boolean).join(' / ');
      if (tag) setRemarks((prev) => (prev.includes(tag) ? prev : prev.trim() ? `${prev.trim()} | ${tag}` : tag));
      if (r.warning) toast.warning(r.warning, { duration: 8000 });
      toast.success(
        `Filled from ${r.source === 'EWB' ? `e-way bill ${r.ewbNo}` : 'e-invoice'}${r.partyName ? `: ${r.partyName}` : ''}${r.docNo ? ` · Inv ${r.docNo}` : ''}`,
      );
    },
    onError: (err) => toast.error(getErrorMessage(err)),
  });

  // A different lorry or a manual change of party drops the link.
  useEffect(() => {
    if (!inwardEwbId) return;
    const m = activeEwbMatches.find((x) => x.id === inwardEwbId);
    if (!m || (m.partyName ?? '').toUpperCase() !== partyName.trim().toUpperCase()) setInwardEwbId(null);
  }, [inwardEwbId, activeEwbMatches, partyName]);

  // Save ticket mutation
  const saveMutation = useMutation({
    mutationFn: async (opts: { forceDirection?: boolean } | void) => {
      if (!vehicleNumber.trim()) {
        throw new Error('Vehicle number is mandatory');
      }
      if (isStorageTransfer && !storageLocation) {
        throw new Error('Select the storage location for this transfer');
      }
      if (targetNetRequired && targetNetKg == null) {
        throw new Error('Enter the target net weight before saving the first weight');
      }
      if (currentLiveWeight <= 0) {
        throw new Error('Weight must be greater than 0 kg');
      }
      // The ticket records whatever weight is on screen at this instant, so a
      // reading that is still moving, or a dead scale, must not be saved.
      if (weightBlockReason) {
        throw new Error(weightBlockReason);
      }
      const weightSource: 'SCALE' | 'MANUAL' = isManualOverride ? 'MANUAL' : 'SCALE';

      // Capture live snapshots at the exact moment of kata (weighment)
      const [snap1Base64, snap2Base64] = await Promise.all([
        captureCamSnapshotBase64(1),
        captureCamSnapshotBase64(2),
      ]);
      if (!snap1Base64 || !snap2Base64) {
        toast.warning('One or more browser snapshots were unavailable. The server will use the freshest cabin relay frame.');
      }
      // No "live camera URL" fallback: a link to the live feed shows whatever is
      // in front of the camera when it is opened, not the lorry that was
      // weighed. Only a frame actually captured for this ticket is shown.
      const localSnap1 = snap1Base64 ?? undefined;
      const localSnap2 = snap2Base64 ?? undefined;
      const snapObj = { cam1: localSnap1, cam2: localSnap2 };
      setActiveSnapshots(snapObj);

      const activePendingId =
        pendingTicketId ||
        (tripType === 'SECOND'
          ? (() => {
              // Plate compared without spaces/dashes; if two open tickets share
              // it we do not guess - the server asks the operator to pick one.
              const norm = (v: string) => v.toUpperCase().replace(/[^A-Z0-9]/g, '');
              const hits = pendingTickets.filter((p) => norm(p.vehicleNumber) === norm(vehicleNumber));
              return hits.length === 1 ? hits[0].id : null;
            })()
          : null);

      if (tripType === 'SECOND' && activePendingId) {
        // Complete second weighment
        const res = await api<WeighbridgeTicket>(`/weighbridge/tickets/${activePendingId}/second-weight`, {
          method: 'PATCH',
          body: JSON.stringify({
            secondWeightKg: currentLiveWeight,
            secondWeight: currentLiveWeight,
            partyName: isStorageTransfer ? undefined : (partyName.trim() || undefined),
            partyMobile: driverMobile.trim() || undefined,
            material: material || undefined,
            isStorageTransfer,
            storageLocation: isStorageTransfer ? storageLocation : undefined,
            billType,
            loadType,
            remarks: remarks.trim() || undefined,
            weightSource,
            forceDirection: (opts ? opts.forceDirection : false) === true,
            // Always sent on a second weight so a cleared target is honoured.
            targetNetKg: targetNetKg ?? '',
            snapCam1: snap1Base64,
            snapCam2: snap2Base64,
          }),
        });
        return {
          ticket: res,
          snapshots: {
            cam1: res.secondCam1PhotoUrl || res.cam1PhotoUrl || snap1Base64 || localSnap1,
            cam2: res.secondCam2PhotoUrl || res.cam2PhotoUrl || snap2Base64 || localSnap2,
          },
        };
      } else {
        // Create initial ticket (First weight or Single weight)
        const res = await api<WeighbridgeTicket>('/weighbridge/tickets', {
          method: 'POST',
          body: JSON.stringify({
            vehicleNumber: vehicleNumber.trim().toUpperCase(),
            vehicleType,
            tripType,
            partyName: isStorageTransfer ? '' : partyName.trim(),
            material,
            isStorageTransfer,
            storageLocation: isStorageTransfer ? storageLocation : undefined,
            loadType,
            billType,
            firstWeightKg: tripType === 'SECOND' ? (firstWeight ?? currentLiveWeight) : currentLiveWeight,
            secondWeightKg: tripType === 'SECOND' ? currentLiveWeight : undefined,
            secondWeight: tripType === 'SECOND' ? currentLiveWeight : undefined,
            partyMobile: driverMobile.trim(),
            remarks: remarks.trim(),
            operatorName: user?.name || 'OPERATOR',
            weightSource,
            forceDirection: (opts ? opts.forceDirection : false) === true,
            targetNetKg: tripType === 'SINGLE' ? undefined : (targetNetKg ?? ''),
            snapCam1: snap1Base64,
            snapCam2: snap2Base64,
            inwardEwbId: !isStorageTransfer && tripType !== 'SECOND' ? inwardEwbId ?? undefined : undefined,
          }),
        });
        return {
          ticket: res,
          snapshots: {
            cam1: res.cam1PhotoUrl || snap1Base64 || localSnap1,
            cam2: res.cam2PhotoUrl || snap2Base64 || localSnap2,
          },
        };
      }
    },
    onSuccess: ({ ticket, snapshots }) => {
      if (ticket.actualNetWeightKg != null && ticket.netWeightKg != null) {
        toast.info(
          `Target applied: net recorded ${ticket.netWeightKg.toLocaleString('en-IN')} kg (original ${ticket.actualNetWeightKg.toLocaleString('en-IN')} kg)`,
          { duration: 8000 },
        );
      }
      const saveMsg = ticket.secondWeightKg != null
        ? `Ticket #${formatTicketNo(ticket.ticketNo)} saved & Kata sent to internal team on WhatsApp!`
        : `Ticket #${formatTicketNo(ticket.ticketNo)} saved successfully!`;
      toast.success(saveMsg);
      queryClient.invalidateQueries({ queryKey: ['weighbridge-today'] });
      if (!ticket.cam1PhotoUrl || !ticket.cam2PhotoUrl) {
        toast.warning(`Ticket #${formatTicketNo(ticket.ticketNo)} was saved WITHOUT a camera photo (${!ticket.cam1PhotoUrl ? 'Cam 1' : ''}${!ticket.cam1PhotoUrl && !ticket.cam2PhotoUrl ? ' + ' : ''}${!ticket.cam2PhotoUrl ? 'Cam 2' : ''}). Check the cameras.`, { duration: 10000 });
      }
      queryClient.invalidateQueries({ queryKey: ['weighbridge-next-ticket'] });
      queryClient.invalidateQueries({ queryKey: ['weighbridge-pending'] });
      queryClient.invalidateQueries({ queryKey: ['weighbridge-tickets'] });
      queryClient.invalidateQueries({ queryKey: ['weighbridge-ticket-register'] });
      queryClient.invalidateQueries({ queryKey: ['weighbridge-print-agent-status'] });
      if (ticket.isStorageTransfer && ticket.status === 'COMPLETED') {
        ['stock-transfers', 'husk-transfers', 'shell-transfers', 'black-seed-stock', 'silos', 'profit-loss', 'dashboard'].forEach(
          (key) => queryClient.invalidateQueries({ queryKey: [key] }),
        );
        toast.success(`Transfer posted automatically: ${ticketTransferRoute(ticket)} · ${(ticket.netWeightKg || 0).toLocaleString('en-IN')} kg`);
      }

      locallySavedTicketTimestamps.current.set(ticket.id, Date.now());
      lastLocalSaveAt.current = Date.now();

      if (cabinMode) {
        // Dedicated Kata Cabin PC: trigger immediate direct print to the cabin printer!
        toast.info(`Printing Ticket #${formatTicketNo(ticket.ticketNo)}...`, { duration: 3000 });
        triggerDirectPrint(ticket, undefined, snapshots).catch(() => {});
      } else {
        // Non-cabin office/laptop PC: do NOT popup browser print dialog!
        // The ticket is automatically queued in the cloud for the Kata Cabin Printer.
        toast.success(`Ticket #${formatTicketNo(ticket.ticketNo)} queued for Kata Cabin Printer.`);
        setSlipModalTicket(ticket);
        if (snapshots) {
          setActiveSnapshots(snapshots);
        }
      }

      if (ticket.status === 'COMPLETED') {
        setActiveTab('payment');
        toast.info(Number(ticket.amount || 0) > 0
          ? `Payment of ₹${Number(ticket.amount).toLocaleString('en-IN')} is awaiting verification.`
          : 'KNM/free vehicle: no Kata charge. Release the signed slip from Payment Verification.');
      }

      // Reset form
      handleResetForm();
    },
    onError: async (err) => {
      // A reading on the wrong side of the first weight is a warning, not a
      // dead end: the load condition on the first ticket may simply be wrong.
      if (err instanceof ApiError && err.status === 409 && /^Weight direction:/.test(err.message)) {
        const proceed = await confirmDialog(
          `${err.message.replace(/^Weight direction:\s*/, '')}\n\nThis usually means the wrong lorry or a wrong first ticket. Save anyway?`,
        );
        if (proceed) saveMutation.mutate({ forceDirection: true });
        return;
      }
      toast.error(getErrorMessage(err));
    },
  });

  const reminderMutation = useMutation({
    mutationFn: (ticket: WeighbridgeTicket) => api<{ sent: number; attempted: number }>(`/weighbridge/tickets/${ticket.id}/remind-second-weight`, { method: 'POST' }),
    onSuccess: (result) => {
      toast.success(`2nd weight reminder sent to ${result.sent} recipient(s) (Telugu to Driver, Hindi to Hamali).`);
      queryClient.invalidateQueries({ queryKey: ['weighbridge-pending'] });
      queryClient.invalidateQueries({ queryKey: ['weighbridge-tickets'] });
      queryClient.invalidateQueries({ queryKey: ['weighbridge-ticket-register'] });
    },
    onError: (err) => toast.error(getErrorMessage(err)),
  });

  const handleOpenPaymentModal = useCallback(
    (ticket: WeighbridgeTicket) => {
      const free = Number(ticket.amount || 0) === 0;
      const isExempt = isKnmVehicle(ticket.vehicleNumber, ticket.partyName);
      const isTransfer = isTicketTransfer(ticket);
      const eligibleForWa = isEligibleForWhatsappSlip(ticket);

      const companyDriver = findCompanyVehicle(ticket.vehicleNumber, companyProfile?.companyVehicles);

      let mobile = ticket.partyMobile ? clean10DigitPhone(ticket.partyMobile) : '';
      if (!mobile && companyDriver?.driverPhone) {
        mobile = clean10DigitPhone(companyDriver.driverPhone);
      } else if (!mobile && isExempt) {
        mobile = '9440416639';
      }

      setPaymentTarget(ticket);
      setPaymentReference(isExempt ? 'KNM_EXEMPT' : isTransfer ? 'INTERNAL_TRANSFER' : free ? 'FREE' : 'CASH');
      setPaymentDriverMobile(mobile);
      setPaymentLanguage(detectDriverLanguage(ticket.vehicleNumber));
      setPaymentSendWhatsapp(eligibleForWa);
    },
    [isKnmVehicle, isTicketTransfer, isTicketBuyerSale, companyProfile?.companyVehicles],
  );

  const handleOpenSendSlipModal = useCallback(
    (ticket: WeighbridgeTicket) => {
      if (isKnmVehicle(ticket.vehicleNumber, ticket.partyName)) {
        toast.info('KNM vehicles are exempt; WhatsApp release slips are not sent.');
        return;
      }
      if (isTicketTransfer(ticket)) {
        toast.info('Internal transfers are exempt; WhatsApp release slips are not sent.');
        return;
      }
      if (isTicketBuyerSale(ticket)) {
        toast.info('Driver release slips on WhatsApp are only sent for inward purchases.');
        return;
      }

      const companyDriver = findCompanyVehicle(ticket.vehicleNumber, companyProfile?.companyVehicles);

      let mobile = ticket.partyMobile ? clean10DigitPhone(ticket.partyMobile) : '';
      if (!mobile && companyDriver?.driverPhone) {
        mobile = clean10DigitPhone(companyDriver.driverPhone);
      }

      setSendSlipTarget(ticket);
      setSendSlipMobile(mobile);
      setSendSlipLanguage(detectDriverLanguage(ticket.vehicleNumber));
    },
    [isKnmVehicle, isTicketTransfer, isTicketBuyerSale, companyProfile?.companyVehicles],
  );

  const sendSlipWhatsappMutation = useMutation({
    mutationFn: async (payload: { ticket: WeighbridgeTicket; driverMobile?: string; language?: WaLanguage }) => {
      let slipImage: string | null = null;
      try {
        const snap = {
          cam1: payload.ticket.secondCam1PhotoUrl || payload.ticket.cam1PhotoUrl || activeSnapshots?.cam1,
          cam2: payload.ticket.secondCam2PhotoUrl || payload.ticket.cam2PhotoUrl || activeSnapshots?.cam2,
        };
        slipImage = await captureKataSlipImage(payload.ticket, snap);
      } catch (err) {
        console.warn('[weighbridge] captureKataSlipImage failed in sendSlipWhatsappMutation:', err);
      }

      return api<{ ok: boolean; whatsapp: { ok: boolean; skipped?: boolean; error?: string } }>(
        `/weighbridge/tickets/${payload.ticket.id}/send-whatsapp-slip`,
        {
          method: 'POST',
          body: JSON.stringify({
            driverMobile: payload.driverMobile?.trim() || undefined,
            language: payload.language || 'TE',
            slipImage: slipImage || undefined,
          }),
        },
      );
    },
    onSuccess: ({ whatsapp }, variables) => {
      if (whatsapp.ok) {
        toast.success(
          `Official stamped Kata certificate sent to driver in ${WA_LANGUAGE_LABELS[variables.language || 'TE'] || variables.language} on WhatsApp!`,
        );
        setSendSlipTarget(null);
      } else {
        toast.warning(whatsapp.error || 'Could not send WhatsApp Kata certificate.');
      }
      queryClient.invalidateQueries({ queryKey: ['weighbridge-tickets'] });
      queryClient.invalidateQueries({ queryKey: ['weighbridge-ticket-register'] });
    },
    onError: (err) => toast.error(getErrorMessage(err)),
  });

  const paymentMutation = useMutation({
    mutationFn: async (payload: {
      ticket: WeighbridgeTicket;
      amount: number;
      reference: string;
      driverMobile?: string;
      language?: WaLanguage;
      sendWhatsapp?: boolean;
    }) => {
      let slipImage: string | null = null;
      if (payload.sendWhatsapp) {
        try {
          const snap = {
            cam1: payload.ticket.secondCam1PhotoUrl || payload.ticket.cam1PhotoUrl || activeSnapshots?.cam1,
            cam2: payload.ticket.secondCam2PhotoUrl || payload.ticket.cam2PhotoUrl || activeSnapshots?.cam2,
          };
          slipImage = await captureKataSlipImage(payload.ticket, snap);
        } catch (err) {
          console.warn('[weighbridge] captureKataSlipImage failed in paymentMutation:', err);
        }
      }

      return api<{ ticket: WeighbridgeTicket; whatsapp: { ok: boolean; skipped?: boolean; error?: string } }>(
        `/weighbridge/tickets/${payload.ticket.id}/verify-payment`,
        {
          method: 'POST',
          body: JSON.stringify({
            amount: payload.amount,
            reference: payload.reference,
            driverMobile: payload.driverMobile?.trim() || undefined,
            language: payload.language || 'TE',
            sendWhatsapp: payload.sendWhatsapp !== false,
            slipImage: slipImage || undefined,
          }),
        },
      );
    },
    onSuccess: ({ ticket, whatsapp }, variables) => {
      toast.success(
        Number(ticket.amount || 0) > 0
          ? `Payment verified for Ticket #${formatTicketNo(ticket.ticketNo)}.`
          : `Ticket #${formatTicketNo(ticket.ticketNo)} released.`,
      );
      if (whatsapp.ok) {
        toast.success(
          `Official stamped Kata certificate sent to driver on WhatsApp in ${WA_LANGUAGE_LABELS[variables.language || 'TE'] || variables.language}.`,
        );
      } else if (!whatsapp.skipped) {
        toast.warning(whatsapp.error || 'Payment saved, but the WhatsApp slip could not be sent.');
      }
      setPaymentTarget(null);
      setPaymentReference('CASH');
      queryClient.invalidateQueries({ queryKey: ['weighbridge-tickets'] });
      queryClient.invalidateQueries({ queryKey: ['weighbridge-ticket-register'] });
    },
    onError: (err) => toast.error(getErrorMessage(err)),
  });

  const startEditingTicket = useCallback((ticket: WeighbridgeTicket) => {
    const isExempt = isKnmVehicle(ticket.vehicleNumber, ticket.partyName);
    setEditingTicket({
      id: ticket.id,
      vehicleNumber: ticket.vehicleNumber,
      vehicleType: ticket.vehicleType || 'LORRY',
      tripType: ticket.tripType || 'FIRST',
      partyName: ticket.partyName || '',
      partyMobile: ticket.partyMobile || '',
      material: ticket.material || 'TAMARIND SEED',
      loadType: ticket.loadType || 'LOAD',
      billType: isExempt ? 'FREE' : (ticket.billType || 'CASH'),
      firstWeightKg: ticket.firstWeightKg != null ? String(ticket.firstWeightKg) : '',
      secondWeightKg: ticket.secondWeightKg != null ? String(ticket.secondWeightKg) : '',
      remarks: ticket.remarks || '',
    });
  }, [isKnmVehicle]);

  const editMutation = useMutation({
    mutationFn: async (draft: EditTicketDraft) => api<WeighbridgeTicket>(`/weighbridge/tickets/${draft.id}`, {
      method: 'PATCH',
      body: JSON.stringify({
        vehicleNumber: draft.vehicleNumber,
        vehicleType: draft.vehicleType,
        tripType: draft.tripType,
        partyName: draft.partyName,
        partyMobile: draft.partyMobile,
        material: draft.material,
        loadType: draft.loadType,
        billType: draft.billType,
        firstWeightKg: draft.firstWeightKg || null,
        secondWeightKg: draft.secondWeightKg || null,
        remarks: draft.remarks,
      }),
    }),
    onSuccess: (ticket) => {
      const msg = ticket.secondWeightKg != null
        ? `Ticket #${formatTicketNo(ticket.ticketNo)} updated & Kata sent to internal team on WhatsApp.`
        : `Ticket #${formatTicketNo(ticket.ticketNo)} updated. Net weight and fee recalculated.`;
      toast.success(msg);
      setEditingTicket(null);
      queryClient.invalidateQueries({ queryKey: ['weighbridge-pending'] });
      queryClient.invalidateQueries({ queryKey: ['weighbridge-tickets'] });
      queryClient.invalidateQueries({ queryKey: ['weighbridge-ticket-register'] });
      setSlipModalTicket((current) => current?.id === ticket.id ? ticket : current);
    },
    onError: (err) => toast.error(getErrorMessage(err)),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api<void>(`/weighbridge/tickets/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      const ticketNo = deleteTarget?.ticketNo;
      setDeleteTarget(null);
      queryClient.invalidateQueries({ queryKey: ['weighbridge-pending'] });
      queryClient.invalidateQueries({ queryKey: ['weighbridge-tickets'] });
      queryClient.invalidateQueries({ queryKey: ['weighbridge-ticket-register'] });
      queryClient.invalidateQueries({ queryKey: ['weighbridge-next-ticket'] });
      toast.success(ticketNo ? `Ticket #${formatTicketNo(ticketNo)} deleted.` : 'Ticket deleted.');
    },
    onError: (err) => toast.error(getErrorMessage(err)),
  });

  const recordInternalWeightMutation = useMutation({
    mutationFn: async () => {
      if (currentLiveWeight <= 0) {
        throw new Error('Live weight must be greater than 0 kg');
      }
      if (!vehicleNumber.trim()) {
        throw new Error('Vehicle number is required');
      }
      const cleanVeh = vehicleNumber.trim().toUpperCase();
      const matchingPending = pendingTickets.find(
        (p) => p.vehicleNumber.toUpperCase() === cleanVeh
      );
      const effectiveFirstWeight = firstWeight ?? matchingPending?.firstWeightKg ?? null;
      // Record Net weight, not the 2nd weight alone
      let netWeight = currentLiveWeight;
      if (effectiveFirstWeight != null && effectiveFirstWeight > 0) {
        netWeight = Math.abs(currentLiveWeight - effectiveFirstWeight);
      }
      if (netWeight <= 0) {
        throw new Error('Calculated net weight must be greater than 0 kg');
      }

      return api<InternalWeightRecord>('/weighbridge/internal-weight', {
        method: 'POST',
        body: JSON.stringify({
          vehicleNumber: cleanVeh,
          partyName: isStorageTransfer ? undefined : (partyName.trim() || undefined),
          weightKg: netWeight,
          netWeightKg: netWeight,
          firstWeightKg: effectiveFirstWeight,
          material: material || 'PAPPU',
        }),
      });
    },
    onSuccess: (rec) => {
      toast.success(`Internal / Original Net weight recorded: ${rec.weightKg.toLocaleString('en-IN')} kg for ${rec.vehicleNumber}. (No ticket or fee created)`);
      queryClient.invalidateQueries({ queryKey: ['internal-weights'] });
      queryClient.invalidateQueries({ queryKey: ['internal-weight-match'] });
    },
    onError: (err) => toast.error(getErrorMessage(err)),
  });

  const exportTickets = useCallback(() => api<WeighbridgeTicket[]>(
    `/weighbridge/tickets?${historyQuery}`,
  ), [historyQuery]);

  const editPreview = useMemo(() => {
    if (!editingTicket) return { net: null as number | null, fee: 0, isExempt: false };
    const first = Number(editingTicket.firstWeightKg);
    const second = Number(editingTicket.secondWeightKg);
    let net: number | null = null;
    if (first > 0 && second > 0) net = Math.abs(first - second);
    else if (editingTicket.tripType === 'SINGLE' && first > 0) net = first;
    const isExempt = isKnmVehicle(editingTicket.vehicleNumber, editingTicket.partyName);
    const fee = (net && editingTicket.billType !== 'FREE' && !isExempt)
      ? calcKataFee(net, isExempt)
      : 0;
    return { net, fee, isExempt };
  }, [editingTicket, isKnmVehicle]);

  // Global Keyboard Shortcuts (F12 = Save, F4 = Pending, F8 = Override, Esc = Clear)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'F12') {
        if (slipModalTicket) return; // Prevent duplicate submit when viewing slip
        e.preventDefault();
        saveMutation.mutate();
      } else if (e.key === 'F4') {
        e.preventDefault();
        setActiveTab((prev) => (prev === 'pending' ? 'entry' : 'pending'));
      } else if (e.key === 'F8') {
        e.preventDefault();
        setIsManualOverride((prev) => {
          const next = !prev;
          if (next) {
            setManualWeightInput(String(scale.liveWeight || ''));
            setTimeout(() => manualInputRef.current?.focus(), 60);
          }
          return next;
        });
      } else if (e.key === 'Escape') {
        if (!slipModalTicket) {
          handleResetForm();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [saveMutation, slipModalTicket, handleResetForm, scale.liveWeight]);

  return (
    <div className={cn('kata-page space-y-5 pb-12', cabinMode && 'min-h-screen px-4 py-5 sm:px-6 lg:px-8')}>
      {/* Editorial Page Header matching ERP */}
      <PageHeader
        icon={Scale}
        title="Weighbridge (Kata)"
        description={cabinMode ? 'Cabin console · live scale, camera capture and ticket printing' : 'Weighment tickets, live scale and camera capture'}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {/* Universal Scale Network Hub Status Badge */}
            <div className="flex items-center gap-2">
              {scale.isScaleOnline ? (
                <div
                  className="flex items-center gap-2 h-9 px-3 rounded-lg border border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 text-xs font-mono font-medium shadow-sm"
                  title="Live Scale Stream active and broadcasted universally across network"
                >
                  <span className="relative flex h-2 w-2">
                    <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
                    <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500" />
                  </span>
                  <span>
                    Scale online · {scale.serverPort || 'COM4'}{scale.connectionMode === 'LOCAL_USB' ? ' · USB' : ' · NET'}
                  </span>
                </div>
              ) : (
                <div
                  className="flex items-center gap-2 h-9 px-3 rounded-lg border border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400 text-xs font-mono font-medium shadow-sm"
                  title="Scale not detected on USB or network"
                >
                  <span className="h-2 w-2 rounded-full bg-amber-500 animate-pulse" />
                  <span>Scale offline · {scale.serverPort || 'COM4'} not detected</span>
                </div>
              )}

              {/* Cabin Printer Status Badge */}
              <div
                className={cn(
                  'flex items-center gap-2 h-9 px-3 rounded-lg border text-xs font-mono font-medium shadow-sm',
                  (printAgentStatus?.pendingCount ?? 0) === 0
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                    : 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400'
                )}
                title="Cabin printer status · Browser direct printing enabled"
              >
                <Printer className="h-3.5 w-3.5" />
                <span>
                  {(printAgentStatus?.pendingCount ?? 0) > 0
                    ? `Cabin Printer: Printing queued (${printAgentStatus?.pendingCount})`
                    : `${printAgentStatus?.printerName || 'Cabin printer'}: ready`}
                </span>
              </div>
            </div>

          </div>
        }
      />

      {activeTab === 'entry' && (
        <section className="kata-operations-strip" aria-label="Live weighbridge status">
          <div className="kata-ops-brand">
            <span className="kata-eyebrow">Active weighment</span>
            <strong>Ticket #{formatTicketNo(nextTicketNo)}</strong>
          </div>
          <div className="kata-ops-cell">
            <Calendar className="h-4 w-4" />
            <KataClock part="date" />
            <b><KataClock part="time" /></b>
          </div>
          <KataActivityTimer
            weightKg={scale.liveWeight}
            downLabel={isNoDls ? noDlcLabel : scale.isScaleOnline ? null : 'Offline'}
            lastTicketAt={lastTicketAt}
          />
          <div className="kata-ops-cell">
            <Scale className="h-4 w-4" />
            <span>Scale link</span>
            <b className={scale.isScaleOnline ? 'text-emerald-700' : 'text-amber-700'}>
              {scale.isScaleOnline ? 'Online' : 'Offline · manual'}
            </b>
          </div>
          <button
            type="button"
            className="kata-ops-cell kata-relay-button"
            onClick={() => refetchCctvStatus()}
            title="Refresh cabin camera relay status"
          >
            {bothCamerasOnline ? <Cloud className="h-4 w-4" /> : <CloudOff className="h-4 w-4" />}
            <span>Remote cameras</span>
            <b className={bothCamerasOnline ? 'text-emerald-700' : 'text-rose-700'}>
              {bothCamerasOnline ? 'Relay healthy' : 'Relay attention'}
            </b>
          </button>
        </section>
      )}

      {/* ------------------------------------------------- arriving lorries */}
      {/* Above the KPI cards and above the form, because when a lorry is two km
          out this is the most important thing on the screen. Absent entirely
          when nothing is close - an empty panel on a screen that is open all
          day is just furniture. */}
      {activeTab === 'entry' && arrivingNow.length > 0 && (
        <section
          className="rounded-2xl border border-amber-500/30 bg-amber-500/[0.06] p-3"
          aria-label="Arriving lorries"
        >
          <div className="mb-2 flex items-center gap-2">
            <Navigation className="h-4 w-4 text-amber-600" />
            <h2 className="text-xs font-semibold uppercase tracking-[0.12em] text-amber-700 dark:text-amber-400">
              Arriving {arrivingNow.length > 1 && <span className="opacity-70">({arrivingNow.length})</span>}
            </h2>
            <span className="text-xs text-muted-foreground">
              purchase lorries arriving, and empty ones coming to load
            </span>
          </div>

          <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {arrivingNow.map((a) => (
              <div
                key={a.id}
                className="rounded-xl border border-border/60 bg-card/70 p-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-mono text-sm font-semibold">
                    {a.lorryNumber ?? 'No lorry number'}
                  </span>
                  <span
                    className={cn(
                      'shrink-0 rounded-full px-2 py-0.5 text-xs font-semibold tabular-nums',
                      a.phase === 'AT_GATE' || a.distanceKm === null
                        ? 'bg-rose-500/15 text-rose-600 dark:text-rose-400'
                        : 'bg-amber-500/15 text-amber-700 dark:text-amber-400'
                    )}
                  >
                    {a.distanceKm !== null ? `${a.distanceKm} km` : 'Due'}
                  </span>
                </div>

                <div className="mt-1 truncate text-xs text-muted-foreground">
                  {a.counterparty}
                  {a.tonnageKg ? ` · ${(a.tonnageKg / 1000).toFixed(2)} MT` : ''}
                </div>
                <div className="truncate text-xs font-medium text-muted-foreground">
                  {a.kind === 'LOADING'
                    ? `Empty · to load ${a.kataMaterial}${a.destination ? ` for ${a.destination}` : ''}`
                    : `Loaded · ${a.kataMaterial}`}
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 text-xs text-muted-foreground">
                  {a.requirementCode && <span className="font-mono">{a.requirementCode}</span>}
                  {a.driverPhone && (
                    <a href={`tel:${a.driverPhone}`} className="inline-flex items-center gap-1 font-mono hover:underline">
                      <Phone className="h-3 w-3" /> {a.driverPhone}
                    </a>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => fillFromArrival(a)}
                  className="mt-2 inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-amber-500/15 px-2 py-1.5 text-xs font-semibold text-amber-800 transition-colors hover:bg-amber-500/25 dark:text-amber-300"
                >
                  <ArrowRight className="h-3.5 w-3.5" /> Open ticket
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* KPI cards belong in the ERP report; the cabin stays focused on the active truck. */}
      {!cabinMode && <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <StatCard
          label="Today's Tickets"
          value={stats.todayCount}
          icon={FileText}
          tone="amber"
          hint="Total tickets generated today"
        />
        <StatCard
          label="Today's Weighment"
          value={`${stats.todayTonnes} MT`}
          icon={Scale}
          tone="forest"
          hint="Net cargo weighed today"
        />
        <StatCard
          label="Pending 2nd Weigh"
          value={stats.pendingCount}
          icon={Truck}
          tone="clay"
          hint="Trucks awaiting gross/tare"
        />
        <StatCard
          label="Kata Fees Collected"
          value={`₹ ${stats.todayFees.toLocaleString('en-IN')}`}
          icon={CreditCard}
          tone="gold"
          hint="Today's weighment charges"
        />
      </div>}

      {/* Navigation Tabs */}
      <div className="kata-tabs flex w-fit max-w-full items-center gap-1 rounded-xl bg-muted/60 p-1 ring-1 ring-border/60">
        <button
          type="button"
          onClick={() => setActiveTab('entry')}
          className={cn(
            'flex items-center gap-2 whitespace-nowrap rounded-lg px-4 py-2 text-[13px] font-semibold transition-all',
            activeTab === 'entry'
              ? 'bg-card text-foreground shadow-[var(--shadow-sm)] ring-1 ring-border/80'
              : 'text-muted-foreground hover:text-foreground'
          )}
        >
          <Scale className="h-4 w-4" />
          <span>Weighment Entry Screen (F2)</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('pending')}
          className={cn(
            'flex items-center gap-2 whitespace-nowrap rounded-lg px-4 py-2 text-[13px] font-semibold transition-all',
            activeTab === 'pending'
              ? 'bg-card text-foreground shadow-[var(--shadow-sm)] ring-1 ring-border/80'
              : 'text-muted-foreground hover:text-foreground'
          )}
        >
          <Truck className="h-4 w-4" />
          <span>Pending 2nd Weight Trucks (F4)</span>
          {pendingTickets.length > 0 && (
            <span className="px-1.5 py-0.2 text-xs font-bold rounded-full bg-amber-500/20 text-amber-700 dark:text-amber-400">
              {pendingTickets.length}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('payment')}
          className={cn(
            'flex items-center gap-2 whitespace-nowrap rounded-lg px-4 py-2 text-[13px] font-semibold transition-all',
            activeTab === 'payment'
              ? 'bg-card text-foreground shadow-[var(--shadow-sm)] ring-1 ring-border/80'
              : 'text-muted-foreground hover:text-foreground'
          )}
        >
          <Banknote className="h-4 w-4" />
          <span>Payment Verification</span>
          {pendingPaymentCount > 0 && (
            <span className="px-1.5 py-0.2 text-xs font-bold rounded-full bg-rose-500/15 text-rose-700 dark:text-rose-400">
              {pendingPaymentCount}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('history')}
          className={cn(
            'flex items-center gap-2 whitespace-nowrap rounded-lg px-4 py-2 text-[13px] font-semibold transition-all',
            activeTab === 'history'
              ? 'bg-card text-foreground shadow-[var(--shadow-sm)] ring-1 ring-border/80'
              : 'text-muted-foreground hover:text-foreground'
          )}
        >
          <Clock className="h-4 w-4" />
          <span>Ticket Register & Reprint</span>
        </button>
      </div>

      {/* ─────────────────────────────────────────────────────────────
          TAB 1: WEIGHMENT TRANSACTION ENTRY SCREEN
         ───────────────────────────────────────────────────────────── */}
      {activeTab === 'entry' && (
        <div className="kata-entry-grid grid grid-cols-1 gap-5 lg:grid-cols-12">
          {/* Main Transaction Entry Form */}
          <Card className="kata-form-card lg:col-span-5 overflow-hidden border-border">
            <CardHeader className="kata-card-heading pb-4 border-b border-border/60">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div className="h-9 w-9 rounded-xl bg-primary/10 text-primary flex items-center justify-center font-mono font-bold text-sm">
                    #{formatTicketNo(nextTicketNo)}
                  </div>
                  <div>
                    <CardTitle className="text-base font-bold text-foreground">
                      Transaction Entry Screen
                    </CardTitle>
                    <CardDescription className="text-xs">
                      {pendingTicketId
                        ? `Completing Second Weight for Ticket #${formatTicketNo(nextTicketNo)}`
                        : 'Capture vehicle weight, customer, and cargo details'}
                    </CardDescription>
                  </div>
                </div>

                <div className="flex items-center gap-2 text-xs font-mono text-muted-foreground bg-muted/40 px-2.5 py-1 rounded-lg border border-border/50">
                  <Calendar className="h-3.5 w-3.5 text-primary" />
                  <KataClock part="date" />
                  <span className="text-border">|</span>
                  <Clock className="h-3.5 w-3.5 text-primary" />
                  <KataClock part="time" className="font-semibold text-foreground" />
                </div>
              </div>
            </CardHeader>

            <CardContent className="pt-5 space-y-5">
              {/* Form Grid */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {/* Vehicle Number */}
                <div className="space-y-1.5 sm:col-span-2">
                  <div className="flex items-center justify-between gap-2">
                    <Label htmlFor={`${fieldId}-vehicle-number`} className="text-xs font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                      <Truck className="h-3.5 w-3.5 text-primary" />
                      Vehicle Number *
                    </Label>
                  </div>
                  <Combobox id={`${fieldId}-vehicle-number`}
                    options={vehicleOptions}
                    value={vehicleNumber}
                    onChange={selectVehicle}
                    placeholder="ENTER VEHICLE NUMBER"
                    searchPlaceholder="Search or enter vehicle number…"
                    emptyText="No saved vehicle found."
                    allowCustomValue
                    customValueLabel="Use vehicle"
                    ariaLabel="Vehicle number"
                    className="font-mono text-base font-bold tracking-wider uppercase h-11 bg-background"
                  />
                </div>

                {/* What this weighing is. Trip type is derived from the plate; the
                    toggle stays for the rare override. */}
                <div className="space-y-2 sm:col-span-2">
                  <div
                    className={cn(
                      'flex items-center gap-2 rounded-xl border px-3 py-2 text-xs',
                      tripType === 'SECOND'
                        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300'
                        : 'border-primary/20 bg-primary/5 text-foreground',
                    )}
                    role="status"
                  >
                    <Scale className="h-4 w-4 shrink-0" />
                    <span className="font-semibold">
                      {tripType === 'SECOND'
                        ? `Second weight${firstWeight != null ? ` · first was ${firstWeight.toLocaleString('en-IN')} kg` : ''}`
                        : tripType === 'SINGLE'
                          ? 'Single weighment · one reading is the net weight'
                          : 'First weight · the lorry will wait for its second weighing'}
                    </span>
                  </div>
                  <SegmentedToggle
                    ariaLabel="Trip type"
                    value={tripType}
                    onChange={(val) => {
                      if (val === 'FIRST') {
                        // Remember the refusal so the plate is not paired again.
                        declinedPairingRef.current = vehicleNumber.toUpperCase().replace(/[^A-Z0-9]/g, '');
                        setFirstWeight(null);
                        setPendingTicketId(null);
                      }
                      setTripType(val);
                    }}
                    options={[
                      { value: 'FIRST', label: 'First weight' },
                      { value: 'SECOND', label: 'Second weight' },
                      { value: 'SINGLE', label: 'Single' },
                    ]}
                  />
                </div>

                {/* Internal transfer mode */}
                <label className={cn(
                  'sm:col-span-2 flex cursor-pointer items-start gap-3 rounded-xl border p-3.5 transition-colors',
                  isStorageTransfer
                    ? 'border-amber-500/50 bg-amber-500/10'
                    : 'border-border bg-muted/25 hover:bg-muted/45',
                )}>
                  <input
                    type="checkbox"
                    checked={isStorageTransfer}
                    onChange={(event) => {
                      const checked = event.target.checked;
                      setIsStorageTransfer(checked);
                      if (checked) {
                        setPartyName('');
                        if (!TRANSFER_MATERIALS.includes(material)) setMaterial('TAMARIND SEED');
                      }
                      else setStorageLocation('');
                    }}
                    className="mt-0.5 h-4 w-4 shrink-0 accent-amber-600"
                    aria-label="Internal storage transfer"
                  />
                  <span className="min-w-0">
                    <span className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-foreground">
                      <Warehouse className="h-4 w-4 text-amber-600" />
                      Internal Storage Transfer
                    </span>
                    <span className="mt-1 block text-xs leading-4 text-muted-foreground">
                      Use for tamarind seed coming to RVP or husk and tamarind by-products going to storage.
                    </span>
                  </span>
                </label>

                {isStorageTransfer ? (
                  <div className="space-y-2 sm:col-span-2 rounded-xl border border-amber-500/30 bg-amber-500/5 p-3.5">
                    <Label htmlFor={`${fieldId}-storage-location-party-name`} className="text-xs font-semibold uppercase tracking-wider text-muted-foreground flex items-center justify-between">
                      <span className="flex items-center gap-1.5">
                        <Warehouse className="h-3.5 w-3.5 text-amber-600" />
                        Storage Location *
                      </span>
                      <span className="text-xs font-normal text-amber-700 dark:text-amber-300">Party name not required</span>
                    </Label>
                    <Combobox id={`${fieldId}-storage-location-party-name`}
                      options={STORAGE_LOCATIONS}
                      value={storageLocation}
                      onChange={setStorageLocation}
                      placeholder="Select storage"
                      searchPlaceholder="Search storage…"
                      ariaLabel="Storage location"
                      className="bg-background font-medium"
                    />
                    <div className="flex items-center gap-2 rounded-lg bg-background/80 px-3 py-2 text-xs font-semibold text-foreground ring-1 ring-border/60">
                      <span>{storageTransferDirection === 'STORAGE_TO_RVP' ? storageLocation || 'Storage' : 'RVP'}</span>
                      <ArrowRight className="h-3.5 w-3.5 text-amber-600" />
                      <span>{storageTransferDirection === 'STORAGE_TO_RVP' ? 'RVP' : storageLocation || 'Storage'}</span>
                      <Badge variant="outline" className="ml-auto border-amber-500/40 text-xs text-amber-700 dark:text-amber-300">
                        {storageTransferDirection === 'STORAGE_TO_RVP' ? 'INWARD' : 'OUTWARD'}
                      </Badge>
                    </div>
                  </div>
                ) : (
                  /* Party Name (with autocomplete) */
                  <div className="space-y-1.5 sm:col-span-2">
                    <Label htmlFor={`${fieldId}-customer-party-name`} className="text-xs font-semibold uppercase tracking-wider text-muted-foreground flex items-center justify-between">
                      <span className="flex items-center gap-1.5">
                        <User className="h-3.5 w-3.5 text-primary" />
                        Customer / Party Name
                      </span>
                      {tripType !== 'SECOND' && !pendingTicketId ? (
                        <Button type="button" variant="outline" size="sm" className="h-6 gap-1 px-2 text-xs normal-case tracking-normal"
                          onClick={() => setEwbScanOpen(true)} title="Scan the QR on the driver's e-way bill">
                          <QrCode className="h-3.5 w-3.5" /> Scan e-way bill
                        </Button>
                      ) : (
                        <span className="text-xs font-normal text-muted-foreground">Supplier or Buyer name</span>
                      )}
                    </Label>
                    <Combobox id={`${fieldId}-customer-party-name`} options={partyOptions} value={partyName} onChange={selectParty}
                      placeholder="Select customer or party" searchPlaceholder="Search or enter party name…"
                      emptyText="No saved party found." allowCustomValue customValueLabel="Use party"
                      ariaLabel="Customer or party name" className="bg-background uppercase" />
                    {scannedEwb && ewbScanCtx && (scannedEwb.source === 'EINVOICE' || scannedEwb.usedByTicketNo) && (
                      <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs leading-4 text-amber-800 dark:text-amber-300" role="status">
                        <span className="font-semibold">{scannedEwb.source === 'EINVOICE' ? 'E-invoice scanned' : `EWB ${scannedEwb.ewbNo}`}</span>
                        {scannedEwb.docNo && <span> · Inv {scannedEwb.docNo}</span>}
                        {scannedEwb.warning && <span> · {scannedEwb.warning}</span>}
                      </div>
                    )}
                    {activeEwbMatches.length > 0 && (
                      <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/5 px-3 py-2 text-xs leading-4" role="status">
                        <div className="flex items-center gap-1.5 font-semibold text-emerald-800 dark:text-emerald-300">
                          <FileText className="h-3.5 w-3.5" />
                          {activeEwbMatches.length === 1 ? 'E-way bill found for this lorry' : `${activeEwbMatches.length} e-way bills found for this lorry - pick one`}
                        </div>
                        <div className="mt-1.5 flex flex-col gap-1">
                          {activeEwbMatches.map((m) => {
                            const picked = selectedEwb?.id === m.id;
                            return (
                              <button
                                key={m.id}
                                type="button"
                                onClick={() => (picked ? setInwardEwbId(null) : applyEwb(m, false))}
                                className={cn(
                                  'flex w-full flex-wrap items-center gap-x-2 gap-y-0.5 rounded-md border px-2 py-1 text-left transition-colors',
                                  picked ? 'border-emerald-500/60 bg-emerald-500/15' : 'border-border bg-background hover:bg-muted/50',
                                )}
                              >
                                <span className="font-semibold uppercase text-foreground">{m.partyName || m.supplierGstin || 'Unknown supplier'}</span>
                                {!m.knownParty && (
                                  <Badge variant="outline" className="border-amber-500/40 text-xs text-amber-700 dark:text-amber-300">Not in party list</Badge>
                                )}
                                <span className="font-mono text-muted-foreground">EWB {m.ewbNo}</span>
                                {m.docNo && <span className="text-muted-foreground">Inv {m.docNo}</span>}
                                {m.quantityText && <span className="text-muted-foreground">{m.quantityText}</span>}
                                {m.ewbDate && (
                                  <span className="text-muted-foreground">{new Date(m.ewbDate).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}</span>
                                )}
                                <span className="ml-auto text-xs font-semibold text-emerald-700 dark:text-emerald-300">{picked ? 'Linked · tap to unlink' : 'Use'}</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Material Selection */}
                <div className="space-y-1.5">
                  <Label htmlFor={`${fieldId}-material-commodity`} className="text-xs font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                    <Package className="h-3.5 w-3.5 text-primary" />
                    Material / Commodity
                  </Label>
                  <Combobox id={`${fieldId}-material-commodity`} options={(isStorageTransfer ? TRANSFER_MATERIALS : MATERIALS).map((m) => ({ value: m, label: m }))} value={material} onChange={setMaterial}
                    placeholder="Select material" searchPlaceholder="Search material…" ariaLabel="Material" className="bg-background font-medium" />
                </div>

                {/* Load condition */}
                <div className="space-y-1.5">
                  <FieldCaption className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Lorry is
                  </FieldCaption>
                  <SegmentedToggle
                    ariaLabel="Load condition"
                    value={loadType}
                    onChange={setLoadType}
                    options={[
                      { value: 'LOAD', label: 'Loaded', tone: 'primary' },
                      { value: 'EMPTY', label: 'Empty', tone: 'slate' },
                    ]}
                  />
                </div>

                {/* Target net: the buyer's exact figure. Shown for Pappu, or once set. */}
                {tripType !== 'SINGLE' && (material === 'PAPPU' || targetNetInput !== '') && (
                  <div className="kata-target-field sm:col-span-2">
                    <div className="flex items-start gap-3">
                      <span className="kata-target-icon">
                        <Target className="h-4 w-4" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <Label htmlFor="kata-target-net" className="text-xs font-semibold uppercase tracking-wider text-foreground">
                          Target net weight
                          {targetNetRequired && <span className="ml-1 text-destructive">*</span>}
                        </Label>
                        <p className="mt-0.5 text-xs leading-4 text-muted-foreground">
                          {tripType === 'SECOND'
                            ? 'The second weight is recorded so the net equals this. The real reading stays on screen.'
                            : "Buyer's exact figure. On the second weight the net is recorded as this."}
                        </p>
                      </div>
                    </div>
                    <div className="mt-2.5 flex items-center gap-2">
                      <div className="relative flex-1">
                        <Input
                          id="kata-target-net"
                          type="number"
                          inputMode="numeric"
                          value={targetNetInput}
                          onChange={(e) => setTargetNetInput(e.target.value)}
                          placeholder="e.g. 35010"
                          className="h-11 bg-background pr-12 font-mono text-lg font-semibold tabular-nums"
                        />
                        <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 font-mono text-xs text-muted-foreground">kg</span>
                      </div>
                      <span className="w-24 text-right font-mono text-sm text-muted-foreground">
                        {targetNetKg != null ? `${(targetNetKg / 1000).toFixed(3)} MT` : '—'}
                      </span>
                      {targetNetInput !== '' && (
                        <Button type="button" variant="ghost" size="sm" className="h-9 text-xs" onClick={() => setTargetNetInput('')}>
                          Clear
                        </Button>
                      )}
                    </div>
                  </div>
                )}

                {/* Payment type (the fee itself is shown in the charge card below) */}
                <div className="space-y-1.5 sm:col-span-2">
                  <FieldCaption className="text-xs font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                    <CreditCard className="h-3.5 w-3.5 text-primary" />
                    Payment
                  </FieldCaption>
                  <SegmentedToggle
                    ariaLabel="Payment type"
                    value={billType}
                    onChange={setBillType}
                    disabled={isCurrentVehicleExempt}
                    options={[
                      { value: 'CASH', label: 'Cash', tone: 'emerald' },
                      { value: 'CREDIT', label: 'Credit', tone: 'amber' },
                      { value: 'FREE', label: 'Free', tone: 'slate' },
                    ]}
                  />
                </div>

                {/* Driver Mobile */}
                <div className="space-y-1.5">
                  <Label htmlFor={`${fieldId}-driver-mobile-no`} className="text-xs font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                    <Phone className="h-3.5 w-3.5 text-primary" />
                    Driver Mobile No
                  </Label>
                  <Input id={`${fieldId}-driver-mobile-no`}
                    type="tel"
                    value={driverMobile}
                    onChange={(e) => setDriverMobile(e.target.value)}
                    placeholder="10-digit mobile number"
                    className="h-10 bg-background font-mono"
                    maxLength={10}
                  />
                </div>

                {/* Rarely-changed fields stay out of the way */}
                <details className="group sm:col-span-2 rounded-xl border border-border/70 bg-muted/20" open={remarks.trim() !== '' || vehicleType !== 'LORRY'}>
                  <summary className="flex cursor-pointer list-none items-center justify-between px-3 py-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    <span>More details</span>
                    <span className="text-xs font-normal normal-case">vehicle type · remarks</span>
                  </summary>
                  <div className="grid grid-cols-1 gap-3 border-t border-border/60 p-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor={`${fieldId}-vehicle-type`} className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Vehicle type</Label>
                      <Combobox id={`${fieldId}-vehicle-type`} options={VEHICLE_TYPES} value={vehicleType} onChange={setVehicleType}
                        placeholder="Select vehicle type" searchPlaceholder="Search vehicle type…" ariaLabel="Vehicle type" className="bg-background" />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor={`${fieldId}-remarks`} className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Remarks</Label>
                      <Input id={`${fieldId}-remarks`}
                        value={remarks}
                        onChange={(e) => setRemarks(e.target.value)}
                        placeholder="e.g. Deliver to warehouse 2"
                        className="h-10 bg-background"
                      />
                    </div>
                  </div>
                </details>
              </div>

              <div className="kata-payment-display">
                <div className="kata-payment-icon">
                  <IndianRupee className="h-5 w-5" />
                </div>
                <div>
                  <span className="kata-eyebrow">Payment display</span>
                  <p>{recordedNetWeight == null
                    ? 'Charge after second weight'
                    : isCurrentVehicleExempt
                      ? 'KNM Company Vehicle (Exempt)'
                      : billType === 'FREE'
                        ? 'Complimentary weighment'
                        : billType === 'CREDIT'
                          ? 'Post to customer credit'
                          : 'Collect at counter'}</p>
                </div>
                <div className="kata-payment-amount">
                  <span>{isCurrentVehicleExempt ? 'EXEMPT' : billType}</span>
                  <strong>{recordedNetWeight == null ? 'Pending' : `₹${Number(charges || 0).toLocaleString('en-IN')}`}</strong>
                </div>
              </div>

              {/* Action Buttons Bar */}
              <div className="pt-4 border-t border-border flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={handleResetForm}
                    className="gap-1.5 text-xs h-10"
                  >
                    <RotateCcw className="h-3.5 w-3.5 text-muted-foreground" />
                    Clear (Esc)
                  </Button>

                  {pendingTickets.length > 0 && (
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => setActiveTab('pending')}
                      className="gap-1.5 text-xs h-10"
                    >
                      <Truck className="h-3.5 w-3.5" />
                      Pick Pending ({pendingTickets.length})
                    </Button>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  {(() => {
                    const cleanVeh = vehicleNumber.trim().toUpperCase();
                    const matchingPendingTruck = cleanVeh
                      ? pendingTickets.find((p) => p.vehicleNumber.toUpperCase() === cleanVeh)
                      : null;
                    const effectiveFirstWeight = firstWeight ?? matchingPendingTruck?.firstWeightKg ?? null;
                    const effectiveNet = effectiveFirstWeight != null && effectiveFirstWeight > 0 && currentLiveWeight > 0
                      ? Math.abs(currentLiveWeight - effectiveFirstWeight)
                      : null;

                    return (
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => recordInternalWeightMutation.mutate()}
                        disabled={recordInternalWeightMutation.isPending || currentLiveWeight <= 0 || !vehicleNumber.trim()}
                        className="h-11 px-4 font-semibold gap-2 text-xs border-amber-500/40 text-amber-700 dark:text-amber-300 hover:bg-amber-500/10 hover:border-amber-500 transition-colors"
                        title={effectiveNet != null
                          ? `Record calculated Net Weight (${effectiveNet.toLocaleString('en-IN')} kg) against vehicle without generating a ticket or fee`
                          : 'Record live weight against party & vehicle without generating a ticket, fee, or print slip'}
                      >
                        <Scale className="h-4 w-4 text-amber-500" />
                        <span>
                          {effectiveNet != null
                            ? `Record Internal Net Weight (${effectiveNet.toLocaleString('en-IN')} kg)`
                            : 'Record Original / Internal Weight'}
                        </span>
                      </Button>
                    );
                  })()}

                  <Button
                    type="button"
                    onClick={() => saveMutation.mutate()}
                    disabled={saveMutation.isPending || currentLiveWeight <= 0 || !vehicleNumber.trim() || (isStorageTransfer && !storageLocation) || weightBlockReason !== null}
                    title={weightBlockReason ?? undefined}
                    className="h-11 px-6 font-bold gap-2 text-sm bg-primary hover:bg-primary/90 text-primary-foreground shadow-md transition-transform active:scale-98"
                  >
                    <Printer className="h-4 w-4" />
                    <span>Save Ticket & Print (F12)</span>
                  </Button>
                </div>
                {weightBlockReason && (
                  <p className="basis-full text-right text-xs font-medium text-amber-700 dark:text-amber-400" role="status">
                    {weightBlockReason}
                  </p>
                )}
              </div>
            </CardContent>
          </Card>

          {/* Instrument console: live weight and dual cameras */}
          <div className="lg:col-span-7 space-y-5">
            {/* 1. Live weight */}
            <WeightReadout
              weightKg={currentLiveWeight}
              isManual={isManualOverride}
              onToggleManual={() => {
                setIsManualOverride((prev) => {
                  const next = !prev;
                  if (next) {
                    setManualWeightInput(String(scale.liveWeight || ''));
                    setTimeout(() => manualInputRef.current?.focus(), 60);
                  } else {
                    setManualWeightInput('');
                  }
                  return next;
                });
              }}
              manualInput={manualWeightInput}
              onManualInput={setManualWeightInput}
              inputRef={manualInputRef}
              scaleOnline={scale.isScaleOnline}
              stable={scale.isStable}
              recentFault={scale.recentFault}
              lastFaultTime={scale.lastFaultTime}
              faultLabel={isNoDls ? noDlcLabel : null}
              unreadableText={scale.unreadableText}
              faultFlaggedManually={manualNoDls}
              onToggleFault={toggleNoDlc}
              portLabel={scale.serverPort || 'COM4'}
              viaUsb={scale.connectionMode === 'LOCAL_USB'}
              canConnectUsb={!scale.isLocalConnected && scale.isSupported}
              onConnectUsb={async () => {
                try {
                  const ok = await scale.connect();
                  if (ok) toast.success('Scale connected');
                } catch (err: any) {
                  toast.error(err?.message || 'Could not connect the scale USB');
                }
              }}
              tripType={tripType}
              loadType={loadType}
              firstWeightKg={firstWeight}
              netKg={recordedNetWeight}
              recordedSecondKg={recordedSecondWeight}
              targetNetKg={targetInForce ? targetNetKg : null}
            />

            {targetProjection && firstWeight != null && targetNetKg != null && (
              <OriginalWeightPanel
                targetKg={targetNetKg}
                liveKg={currentLiveWeight}
                firstKg={firstWeight}
                projection={targetProjection}
              />
            )}

            {/* 2. CP PLUS Live Dual CCTV Cameras */}
            <Card className="kata-camera-card overflow-hidden border-border">
              <CardHeader className="kata-card-heading pb-3 border-b border-border/60">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Video className="h-4 w-4 text-primary" />
                    <CardTitle className="text-sm font-bold text-foreground">
                      CP PLUS Live Dual Cameras
                    </CardTitle>
                  </div>

                  <div className="flex items-center gap-2">
                    <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs font-semibold bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20">
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                      {bothCamerasOnline ? 'Relay healthy' : 'Relay attention'}
                    </span>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-6 w-6 text-muted-foreground hover:text-foreground"
                      onClick={() => {
                        setCamRefreshTrigger(Date.now());
                        refetchCctvStatus();
                      }}
                      title="Manual Camera Refresh"
                    >
                      <RefreshCw className="h-3 w-3" />
                    </Button>
                    {!cabinMode && <Button
                      variant="ghost"
                      size="icon"
                      className="h-6 w-6 text-muted-foreground hover:text-foreground"
                      onClick={() => setShowCamSettings(true)}
                      title="CCTV & RTSP Camera Configuration"
                    >
                      <Settings className="h-3 w-3" />
                    </Button>}
                  </div>
                </div>
              </CardHeader>

              <CardContent className="pt-4 space-y-3">
                {!bothCamerasOnline && (
                  <div className="kata-relay-warning">
                    <CloudOff className="h-4 w-4 shrink-0" />
                    <div>
                      <strong>Remote snapshot relay needs attention</strong>
                      <p>
                        {cctvStatus?.cam1.lastSeen == null && cctvStatus?.cam2.lastSeen == null
                          ? 'The cloud server has not received a camera frame. Start the cabin bridge and verify its relay key.'
                          : 'The latest frame is stale. Tickets can still be saved, but a current CCTV image cannot be guaranteed.'}
                      </p>
                    </div>
                  </div>
                )}
                <div className="grid grid-cols-2 gap-3">
                  <CctvLiveBox
                    paused={expandedCam !== null}
                    camNumber={1}
                    cameraIp="192.168.1.101"
                    label="CAM 1: ENTRY"
                    refreshTrigger={camRefreshTrigger}
                    onExpand={(cam) => setExpandedCam(cam)}
                    relayStatus={cctvStatus?.cam1}
                  />
                  <CctvLiveBox
                    paused={expandedCam !== null}
                    camNumber={2}
                    cameraIp="192.168.1.102"
                    label="CAM 2: EXIT"
                    refreshTrigger={camRefreshTrigger}
                    onExpand={(cam) => setExpandedCam(cam)}
                    relayStatus={cctvStatus?.cam2}
                  />
                </div>
                <p className="text-xs text-muted-foreground text-center font-mono">
                  Click either camera for full view · Every saved ticket uses the freshest relay frame and records its capture time
                </p>
              </CardContent>
            </Card>
          </div>
        </div>
      )}

      {/* ─────────────────────────────────────────────────────────────
          TAB 2: PENDING TRUCKS (Awaiting Second Weight)
         ───────────────────────────────────────────────────────────── */}
      {activeTab === 'pending' && (
        <Card className="border-border shadow-sm">
          <CardHeader className="border-b border-border/60">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <CardTitle className="text-base font-bold text-foreground">
                  Pending Trucks Awaiting Second Weighment
                </CardTitle>
                <CardDescription className="text-xs">
                  Trucks that completed initial weighment (Gross or Tare) and are currently in the yard.
                </CardDescription>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => refetchPending()}
                className="h-8 gap-1.5 text-xs"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Refresh List
              </Button>
            </div>
          </CardHeader>

          <CardContent className="p-0">
            {pendingTickets.length === 0 ? (
              <div className="p-12 text-center">
                <CheckCircle2 className="h-8 w-8 text-emerald-500 mx-auto mb-2" />
                <h3 className="font-semibold text-sm text-foreground">All Trucks Cleared</h3>
                <p className="text-xs text-muted-foreground mt-1">
                  No trucks are currently awaiting second weighment in the yard.
                </p>
              </div>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-20">Ticket #</TableHead>
                    <TableHead>Time</TableHead>
                    <TableHead>Vehicle No</TableHead>
                    <TableHead>Customer / Party</TableHead>
                    <TableHead>Material</TableHead>
                    <TableHead>Condition</TableHead>
                    <TableHead className="text-right">1st Weight</TableHead>
                    <TableHead className="text-right">Action</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {pendingTickets.map((t) => (
                    <TableRow key={t.id} className="hover:bg-muted/30">
                      <TableCell className="font-mono font-bold text-primary">
                        #{formatTicketNo(t.ticketNo)}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {(() => {
                          // A lorry that never came back for its second weight
                          // otherwise sits here forever and can be matched to
                          // the wrong visit. Age it, and flag the stale ones.
                          const ageMs = Date.now() - new Date(t.firstWeighedAt || t.createdAt).getTime();
                          const hours = Math.floor(ageMs / 3_600_000);
                          const stale = hours >= 12;
                          return (
                            <div className="space-y-0.5">
                              <div>
                                {new Date(t.createdAt).toLocaleString('en-IN', {
                                  day: hours >= 12 ? '2-digit' : undefined,
                                  month: hours >= 12 ? 'short' : undefined,
                                  hour: '2-digit',
                                  minute: '2-digit',
                                })}
                              </div>
                              <div className={stale ? 'font-semibold text-red-600' : ''}>
                                {hours < 1 ? `${Math.max(1, Math.floor(ageMs / 60_000))} min ago` : `${hours} h ago`}
                                {stale ? ' · STALE - verify or cancel' : ''}
                              </div>
                            </div>
                          );
                        })()}
                      </TableCell>
                      <TableCell className="font-mono font-bold text-foreground">
                        {t.vehicleNumber}
                      </TableCell>
                      <TableCell className="font-medium text-xs">
                        {ticketTransferRoute(t) || t.partyName || '-'}
                      </TableCell>
                      <TableCell className="text-xs">
                        <Badge variant="outline" className="font-normal text-xs">
                          {t.material || 'OTHERS'}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-xs">
                        <Badge
                          variant={t.loadType === 'LOAD' ? 'default' : 'secondary'}
                          className="text-xs"
                        >
                          {t.loadType}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right font-mono font-bold text-xs">
                        {t.firstWeightKg != null ? `${t.firstWeightKg.toLocaleString('en-IN')} Kg` : '-'}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex items-center justify-end gap-2">
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => reminderMutation.mutate(t)}
                            disabled={reminderMutation.isPending}
                            className="h-8 gap-1 text-xs font-semibold text-emerald-700"
                            title="WhatsApp the driver and Hamali Team"
                          >
                            <WhatsAppIcon className="h-3.5 w-3.5" />
                            Remind Driver + Hamali
                          </Button>
                          <Button
                            size="sm"
                            onClick={() => handleSelectPendingTruck(t)}
                            className="h-8 gap-1 text-xs font-semibold"
                          >
                            <Scale className="h-3.5 w-3.5" />
                            Complete 2nd Weight
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      )}

      {/* ─────────────────────────────────────────────────────────────
          TAB 3: PAYMENT VERIFICATION
         ───────────────────────────────────────────────────────────── */}
      {activeTab === 'payment' && (
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-3">
            <Card className="border-amber-500/20 bg-amber-500/5"><CardContent className="p-4">
              <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Awaiting collection</p>
              <p className="mt-1 font-mono text-2xl font-black">₹{completedTickets.filter((t) => Number(t.amount || 0) > 0 && !t.paidAt).reduce((sum, t) => sum + Number(t.amount || 0), 0).toLocaleString('en-IN')}</p>
              <p className="text-xs text-muted-foreground">{pendingPaymentCount} ticket(s) pending</p>
            </CardContent></Card>
            <Card className="border-emerald-500/20 bg-emerald-500/5"><CardContent className="p-4">
              <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Collected today</p>
              <p className="mt-1 font-mono text-2xl font-black text-emerald-700">₹{completedTickets.filter((t) => t.paidAt && new Date(t.paidAt).toDateString() === new Date().toDateString()).reduce((sum, t) => sum + Number(t.paidAmount || 0), 0).toLocaleString('en-IN')}</p>
              <p className="text-xs text-muted-foreground">Verified counter receipts</p>
            </CardContent></Card>
            <Card className="border-sky-500/20 bg-sky-500/5"><CardContent className="p-4">
              <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Free / KNM vehicles</p>
              <p className="mt-1 font-mono text-2xl font-black text-sky-700">{completedTickets.filter((t) => Number(t.amount || 0) === 0).length}</p>
              <p className="text-xs text-muted-foreground">₹0 Kata charge</p>
            </CardContent></Card>
          </div>

          <Card className="border-border shadow-sm">
            <CardHeader className="border-b border-border/60">
              <CardTitle className="text-base font-bold">Payment Verification &amp; Signed Slip Delivery</CardTitle>
              <CardDescription className="text-xs">Verify the counter amount after second weight. Once verified, the signed Kata certificate is sent to the driver on WhatsApp.</CardDescription>
            </CardHeader>
            <CardContent className="p-0">
              <Table>
                <TableHeader><TableRow>
                  <TableHead>Ticket</TableHead><TableHead>Vehicle</TableHead><TableHead>Driver mobile</TableHead><TableHead className="text-right">Net weight</TableHead><TableHead className="text-right">Kata charge</TableHead><TableHead>Payment</TableHead><TableHead>WhatsApp slip</TableHead><TableHead className="text-right">Action</TableHead>
                </TableRow></TableHeader>
                <TableBody>
                  {completedTickets.map((ticket) => {
                    const isExempt = isKnmVehicle(ticket.vehicleNumber, ticket.partyName);
                    const isTransfer = isTicketTransfer(ticket);
                    const isSale = isTicketBuyerSale(ticket);
                    const free = Number(ticket.amount || 0) === 0 || isExempt || isTransfer;
                    const verified = Boolean(ticket.paidAt) || isExempt || isTransfer;

                    return (
                      <TableRow key={ticket.id}>
                        <TableCell className="font-mono font-bold text-primary">#{formatTicketNo(ticket.ticketNo)}</TableCell>
                        <TableCell className="font-mono font-bold">
                          {ticket.vehicleNumber}
                          {isExempt && <Badge variant="outline" className="ml-2 border-emerald-500/30 bg-emerald-50 text-emerald-700 font-semibold">KNM</Badge>}
                          {isTransfer && <Badge variant="outline" className="ml-2 border-sky-500/30 bg-sky-50 text-sky-700 font-semibold">TRANSFER</Badge>}
                          {isSale && <Badge variant="outline" className="ml-2 border-purple-500/30 bg-purple-50 text-purple-700 font-semibold">SALE</Badge>}
                          {!isExempt && !isTransfer && !isSale && free && <Badge variant="outline" className="ml-2 border-sky-500/30 text-sky-700">FREE</Badge>}
                        </TableCell>
                        <TableCell className="font-mono text-xs">{ticket.partyMobile || <span className="text-muted-foreground italic">None</span>}</TableCell>
                        <TableCell className="text-right font-mono">{Number(ticket.netWeightKg || 0).toLocaleString('en-IN')} kg</TableCell>
                        <TableCell className="text-right font-mono font-bold">
                          {isExempt || isTransfer ? <span className="text-muted-foreground font-normal">₹0 (Exempt)</span> : `₹${Number(ticket.amount || 0).toLocaleString('en-IN')}`}
                        </TableCell>
                        <TableCell>
                          {isExempt ? (
                            <Badge className="bg-emerald-600/15 text-emerald-800 border-emerald-500/40 font-semibold">
                              <BadgeCheck className="mr-1 h-3 w-3" />KNM EXEMPT
                            </Badge>
                          ) : isTransfer ? (
                            <Badge className="bg-sky-600/15 text-sky-800 border-sky-500/40 font-semibold">
                              <BadgeCheck className="mr-1 h-3 w-3" />TRANSFER EXEMPT
                            </Badge>
                          ) : verified ? (
                            <Badge className="bg-emerald-600">
                              <BadgeCheck className="mr-1 h-3 w-3" />{free ? 'FREE VERIFIED' : 'PAID'}
                            </Badge>
                          ) : (
                            <Badge variant="secondary">
                              {ticket.billType === 'CREDIT' ? 'CREDIT' : 'PENDING'}
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell>
                          {isExempt ? (
                            <span className="text-xs text-muted-foreground italic flex items-center gap-1.5" title="KNM company vehicles are exempt from WhatsApp slips">
                              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                              Exempted (KNM)
                            </span>
                          ) : isTransfer ? (
                            <span className="text-xs text-muted-foreground italic flex items-center gap-1.5" title="Storage transfers do not send driver release slips">
                              <span className="h-1.5 w-1.5 rounded-full bg-sky-500" />
                              Internal transfer
                            </span>
                          ) : isSale ? (
                            <span className="text-xs text-muted-foreground italic flex items-center gap-1.5" title="Release slips are only for inward purchases">
                              <span className="h-1.5 w-1.5 rounded-full bg-purple-500" />
                              Sale (Inward only)
                            </span>
                          ) : ticket.slipWhatsappSentAt ? (
                            <div className="flex items-center gap-1">
                              <span className="text-xs font-semibold text-emerald-700 flex items-center gap-1">
                                <WhatsAppIcon className="h-3 w-3 text-emerald-600 shrink-0" />
                                Sent {new Date(ticket.slipWhatsappSentAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}
                              </span>
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => handleOpenSendSlipModal(ticket)}
                                className="h-6 w-6 p-0 text-muted-foreground hover:text-emerald-700"
                                title="Resend WhatsApp slip to driver"
                              >
                                <RotateCcw className="h-3 w-3" />
                              </Button>
                            </div>
                          ) : (
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => (verified ? handleOpenSendSlipModal(ticket) : handleOpenPaymentModal(ticket))}
                              className="h-6 gap-1 px-1 text-xs text-amber-700 hover:text-emerald-700 hover:bg-emerald-500/10"
                              title="Click to send signed Kata certificate via WhatsApp"
                            >
                              <WhatsAppIcon className="h-3 w-3 text-amber-600 shrink-0" />
                              Not sent
                            </Button>
                          )}
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="flex items-center justify-end gap-1.5">
                            {isExempt || isTransfer ? (
                              <Button variant="ghost" size="sm" onClick={() => setSlipModalTicket(ticket)} className="h-8 gap-1 text-xs">
                                <Printer className="h-3.5 w-3.5" />
                                View slip
                              </Button>
                            ) : isSale ? (
                              verified ? (
                                <Button variant="ghost" size="sm" onClick={() => setSlipModalTicket(ticket)} className="h-8 gap-1 text-xs">
                                  <Printer className="h-3.5 w-3.5" />
                                  View slip
                                </Button>
                              ) : (
                                <Button size="sm" onClick={() => handleOpenPaymentModal(ticket)} className="h-8 gap-1 text-xs">
                                  <Banknote className="h-3.5 w-3.5" />
                                  Pay ₹{Number(ticket.amount || 0).toLocaleString('en-IN')}
                                </Button>
                              )
                            ) : verified ? (
                              <>
                                <Button variant="ghost" size="sm" onClick={() => setSlipModalTicket(ticket)} className="h-8 gap-1 text-xs">
                                  <Printer className="h-3.5 w-3.5" />
                                  View slip
                                </Button>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  onClick={() => handleOpenSendSlipModal(ticket)}
                                  className="h-8 gap-1 text-xs border-emerald-500/30 text-emerald-700 hover:bg-emerald-500/10 font-medium"
                                  title="Send signed Kata certificate with photo to driver on WhatsApp"
                                >
                                  <WhatsAppIcon className="h-3.5 w-3.5 text-emerald-600" />
                                  {ticket.slipWhatsappSentAt ? 'Resend' : 'Send Slip'}
                                </Button>
                              </>
                            ) : (
                              <Button size="sm" onClick={() => handleOpenPaymentModal(ticket)} className="h-8 gap-1 text-xs">
                                <Banknote className="h-3.5 w-3.5" />
                                {free ? 'Release Free Slip' : `Pay ₹${Number(ticket.amount || 0).toLocaleString('en-IN')}`}
                              </Button>
                            )}
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </div>
      )}

      {/* ─────────────────────────────────────────────────────────────
          TAB 4: TICKET REGISTER & HISTORY
         ───────────────────────────────────────────────────────────── */}
      {activeTab === 'history' && (
        <Card className="border-border shadow-sm">
          <CardHeader className="border-b border-border/60">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <CardTitle className="text-base font-bold text-foreground">
                  Weighbridge Ticket Register
                </CardTitle>
                <CardDescription className="text-xs">
                  Search past tickets, view camera snapshots, and reprint weighment certificates.
                </CardDescription>
              </div>

              <div className="flex items-center gap-2">
                <ExportButtons
                  filename="weighbridge-ticket-register"
                  title="Weighbridge Ticket Register"
                  subtitle={`${registerTickets.length} filtered ticket(s)`}
                  columns={TICKET_EXPORT_COLUMNS}
                  rows={exportTickets}
                  showPrint={false}
                  size="sm"
                />
                <div className="relative w-64">
                  <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
                  <Input
                    value={historySearch}
                    onChange={(e) => setHistorySearch(e.target.value)}
                    placeholder="Search vehicle, ticket, party..."
                    className="h-9 pl-9 text-xs bg-background"
                  />
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => refetchHistory()}
                  className="h-9 gap-1 text-xs"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  Refresh
                </Button>
              </div>
            </div>

            <div className="mt-4 grid gap-3 border-t border-border/60 pt-4 sm:grid-cols-2 lg:grid-cols-6">
              <label className="space-y-1 text-xs font-bold uppercase tracking-wider text-muted-foreground">
                Ticket type
                <select
                  value={historyMovement}
                  onChange={(e) => setHistoryMovement(e.target.value as typeof historyMovement)}
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-xs font-medium normal-case tracking-normal text-foreground"
                >
                  <option value="ALL">All tickets</option>
                  <option value="TRANSFER">Transfers only</option>
                  <option value="REGULAR">Regular weighments</option>
                </select>
              </label>
              <label className="space-y-1 text-xs font-bold uppercase tracking-wider text-muted-foreground">
                Commodity
                <select
                  value={historyMaterial}
                  onChange={(e) => setHistoryMaterial(e.target.value)}
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-xs font-medium normal-case tracking-normal text-foreground"
                >
                  <option value="ALL">All commodities</option>
                  {MATERIALS.map((item) => <option key={item} value={item}>{item}</option>)}
                </select>
              </label>
              <label className="space-y-1 text-xs font-bold uppercase tracking-wider text-muted-foreground">
                From date
                <Input type="date" value={historyFromDate} onChange={(e) => setHistoryFromDate(e.target.value)} className="h-9 text-xs font-normal normal-case tracking-normal" />
              </label>
              <label className="space-y-1 text-xs font-bold uppercase tracking-wider text-muted-foreground">
                To date
                <Input type="date" value={historyToDate} onChange={(e) => setHistoryToDate(e.target.value)} className="h-9 text-xs font-normal normal-case tracking-normal" />
              </label>
              <label className="space-y-1 text-xs font-bold uppercase tracking-wider text-muted-foreground">
                Sort by
                <select
                  value={historySort}
                  onChange={(e) => setHistorySort(e.target.value as typeof historySort)}
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-xs font-medium normal-case tracking-normal text-foreground"
                >
                  <option value="NEWEST">Newest first</option>
                  <option value="OLDEST">Oldest first</option>
                  <option value="COMMODITY">Commodity A–Z</option>
                </select>
              </label>
              <div className="flex items-end">
                <Button
                  variant="outline"
                  size="sm"
                  className="h-9 w-full text-xs"
                  onClick={() => {
                    setHistoryMovement('ALL');
                    setHistoryMaterial('ALL');
                    setHistoryFromDate('');
                    setHistoryToDate('');
                    setHistorySort('NEWEST');
                    setHistorySearch('');
                  }}
                >
                  Clear filters
                </Button>
              </div>
            </div>
          </CardHeader>

          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-20">Ticket #</TableHead>
                  <TableHead>Date & Time</TableHead>
                  <TableHead>Vehicle No</TableHead>
                  <TableHead>Party / Route</TableHead>
                  <TableHead>Material</TableHead>
                  <TableHead className="text-right">1st (Kg)</TableHead>
                  <TableHead className="text-right">2nd (Kg)</TableHead>
                  <TableHead className="text-right">Net Weight</TableHead>
                  <TableHead className="text-right">Charge</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {registerTickets.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={11} className="h-28 text-center text-sm text-muted-foreground">
                      No tickets match these filters.
                    </TableCell>
                  </TableRow>
                )}
                {registerTickets.map((t) => (
                  <TableRow key={t.id} className="hover:bg-muted/30">
                    <TableCell className="font-mono font-bold text-primary">
                      #{formatTicketNo(t.ticketNo)}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {shortDate(t.secondWeighedAt || t.createdAt)}{' '}
                      <span className="text-xs">
                        {new Date(t.secondWeighedAt || t.createdAt).toLocaleTimeString('en-IN', {
                          timeZone: 'Asia/Kolkata',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </span>
                    </TableCell>
                    <TableCell className="font-mono font-bold text-foreground">
                      {t.vehicleNumber}
                    </TableCell>
                    <TableCell className="font-medium text-xs truncate max-w-[140px]">
                      {ticketTransferRoute(t) || t.partyName || '-'}
                      {t.isStorageTransfer && (
                        <Badge variant="outline" className="ml-2 border-amber-500/40 text-xs text-amber-700 dark:text-amber-300">
                          TRANSFER
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell className="text-xs">
                      <Badge variant="outline" className="text-xs font-normal">
                        {t.material || 'OTHERS'}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs">
                      {t.firstWeightKg?.toLocaleString('en-IN') || '-'}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs">
                      {t.secondWeightKg?.toLocaleString('en-IN') || '-'}
                    </TableCell>
                    <TableCell className="text-right font-mono font-bold text-xs text-emerald-600 dark:text-emerald-400">
                      {t.netWeightKg != null
                        ? `${t.netWeightKg.toLocaleString('en-IN')} Kg`
                        : `${t.firstWeightKg?.toLocaleString('en-IN') || 0} Kg`}
                      {t.actualNetWeightKg != null && (
                        <div
                          className="mt-0.5 text-xs font-medium text-amber-700 dark:text-amber-400"
                          title={`Target net applied. Real reading ${t.actualSecondWeightKg?.toLocaleString('en-IN')} kg, real net ${t.actualNetWeightKg.toLocaleString('en-IN')} kg`}
                        >
                          orig {t.actualNetWeightKg.toLocaleString('en-IN')}
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="text-right font-mono font-bold text-xs">
                      ₹{Number(t.amount || 0).toLocaleString('en-IN')}
                    </TableCell>
                    <TableCell>
                      <Badge
                        variant={t.status === 'COMPLETED' ? 'default' : 'secondary'}
                        className="text-xs"
                      >
                        {t.status}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex items-center justify-end gap-1">
                        <Button variant="ghost" size="sm" onClick={() => startEditingTicket(t)}
                          className="h-7 px-2 text-xs gap-1" title="Edit saved ticket">
                          <Pencil className="h-3.5 w-3.5 text-amber-600" />
                          Edit
                        </Button>
                        <Button variant="ghost" size="sm" onClick={() => setDeleteTarget(t)}
                          className="h-7 px-2 text-xs gap-1 text-destructive hover:text-destructive" title="Delete ticket">
                          <Trash2 className="h-3.5 w-3.5" />
                          Delete
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setSlipModalTicket(t);
                            // Resolve stored URLs to absolute cloud URLs for reliable reprint
                            const resolvePrintUrl = (url?: string | null) => {
                              if (!url) return undefined;
                              if (url.startsWith('data:') || url.startsWith('http://') || url.startsWith('https://')) return url;
                              if (url.startsWith('/api/')) return `${SERVER_ORIGIN}${url}`;
                              return url;
                            };
                            setActiveSnapshots({
                              cam1: resolvePrintUrl(t.secondCam1PhotoUrl || t.cam1PhotoUrl),
                              cam2: resolvePrintUrl(t.secondCam2PhotoUrl || t.cam2PhotoUrl),
                            });
                          }}
                          className="h-7 px-2 text-xs gap-1"
                          title="Print Weighment Certificate Slip"
                        >
                          <Printer className="h-3.5 w-3.5 text-primary" />
                          Slip
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      <Dialog open={editingTicket !== null} onOpenChange={(open) => !open && setEditingTicket(null)}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>Edit saved Kata ticket</DialogTitle>
            <DialogDescription>
              Correct either weight or any ticket detail. Net weight and the Kata charge are recalculated automatically.
            </DialogDescription>
          </DialogHeader>
          {editingTicket && (
            <div className="space-y-5 pt-2">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor={`${fieldId}-vehicle-number-2`}>Vehicle number</Label>
                  <Combobox id={`${fieldId}-vehicle-number-2`} options={vehicleOptions} value={editingTicket.vehicleNumber}
                    onChange={(value) => {
                      const clean = value.toUpperCase();
                      const isEx = isKnmVehicle(clean, editingTicket.partyName);
                      const cv = findCompanyVehicle(clean, companyProfile?.companyVehicles);
                      setEditingTicket((d) => d ? {
                        ...d,
                        vehicleNumber: clean,
                        ...(isEx ? { billType: 'FREE' } : {}),
                        ...(cv?.driverPhone && !d.partyMobile ? { partyMobile: cv.driverPhone } : {}),
                      } : d);
                    }}
                    searchPlaceholder="Search or enter vehicle…" allowCustomValue customValueLabel="Use vehicle" />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`${fieldId}-party-name`}>Party name</Label>
                  <Combobox id={`${fieldId}-party-name`} options={partyOptions} value={editingTicket.partyName}
                    onChange={(value) => {
                      const isEx = isKnmVehicle(editingTicket.vehicleNumber, value);
                      setEditingTicket((d) => d ? {
                        ...d,
                        partyName: value,
                        ...(isEx ? { billType: 'FREE' } : {}),
                      } : d);
                    }}
                    searchPlaceholder="Search or enter party…" allowCustomValue customValueLabel="Use party" />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`${fieldId}-first-weight-kg`}>First weight (kg)</Label>
                  <Input id={`${fieldId}-first-weight-kg`} type="number" min="1" value={editingTicket.firstWeightKg}
                    onChange={(e) => setEditingTicket((d) => d ? { ...d, firstWeightKg: e.target.value } : d)} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`${fieldId}-second-weight-kg`}>Second weight (kg)</Label>
                  <Input id={`${fieldId}-second-weight-kg`} type="number" min="1" value={editingTicket.secondWeightKg}
                    onChange={(e) => setEditingTicket((d) => d ? { ...d, secondWeightKg: e.target.value } : d)}
                    placeholder="Awaiting second weight" />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`${fieldId}-vehicle-type-2`}>Vehicle type</Label>
                  <Combobox id={`${fieldId}-vehicle-type-2`} options={VEHICLE_TYPES} value={editingTicket.vehicleType}
                    onChange={(value) => setEditingTicket((d) => d ? { ...d, vehicleType: value } : d)} searchPlaceholder="Search vehicle type…" />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`${fieldId}-trip-type`}>Trip type</Label>
                  <Combobox id={`${fieldId}-trip-type`} options={TRIP_TYPE_OPTIONS} value={editingTicket.tripType}
                    onChange={(value) => setEditingTicket((d) => d ? { ...d, tripType: value } : d)} searchPlaceholder="Search trip type…" />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`${fieldId}-material`}>Material</Label>
                  <Combobox id={`${fieldId}-material`} options={MATERIALS.map((m) => ({ value: m, label: m }))} value={editingTicket.material}
                    onChange={(value) => setEditingTicket((d) => d ? { ...d, material: value } : d)} searchPlaceholder="Search material…" />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`${fieldId}-load-condition`}>Load condition</Label>
                  <Combobox id={`${fieldId}-load-condition`} options={LOAD_TYPE_OPTIONS} value={editingTicket.loadType}
                    onChange={(value) => setEditingTicket((d) => d ? { ...d, loadType: value } : d)} searchPlaceholder="Search load condition…" />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`${fieldId}-payment-type`}>Payment type</Label>
                  <Combobox id={`${fieldId}-payment-type`} options={BILL_TYPE_OPTIONS} value={editingTicket.billType}
                    onChange={(value) => setEditingTicket((d) => d ? { ...d, billType: value } : d)} searchPlaceholder="Search payment type…" />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`${fieldId}-driver-mobile`}>Driver mobile</Label>
                  <Input id={`${fieldId}-driver-mobile`} value={editingTicket.partyMobile} maxLength={10}
                    onChange={(e) => setEditingTicket((d) => d ? { ...d, partyMobile: e.target.value } : d)} />
                </div>
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor={`${fieldId}-remarks-2`}>Remarks</Label>
                  <Input id={`${fieldId}-remarks-2`} value={editingTicket.remarks}
                    onChange={(e) => setEditingTicket((d) => d ? { ...d, remarks: e.target.value } : d)} />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3 rounded-xl border border-primary/20 bg-primary/5 p-4">
                <div>
                  <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Recalculated net weight</p>
                  <p className="mt-1 font-mono text-xl font-black">{editPreview.net == null ? 'Pending' : `${editPreview.net.toLocaleString('en-IN')} kg`}</p>
                </div>
                <div className="text-right">
                  <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    {editPreview.isExempt
                      ? 'KNM Company Vehicle (Exempt)'
                      : editingTicket.billType === 'FREE'
                        ? 'Complimentary (No charge)'
                        : editingTicket.billType === 'CREDIT'
                          ? 'Customer credit'
                          : 'Collect at counter'}
                  </p>
                  <p className="mt-1 font-mono text-xl font-black text-primary">₹{editPreview.fee.toLocaleString('en-IN')}</p>
                </div>
              </div>

              <div className="flex justify-end gap-2">
                <Button variant="outline" onClick={() => setEditingTicket(null)}>Cancel</Button>
                <Button onClick={() => editMutation.mutate(editingTicket)} disabled={editMutation.isPending || !editingTicket.vehicleNumber.trim() || !editingTicket.firstWeightKg}>
                  {editMutation.isPending ? 'Saving…' : 'Save corrections'}
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={deleteTarget !== null} onOpenChange={(open) => !open && setDeleteTarget(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Delete Kata ticket #{formatTicketNo(deleteTarget?.ticketNo)}?</DialogTitle>
            <DialogDescription>
              This permanently removes the ticket from the register. It will no longer be available for Stock In, Stock In Detail, or Dispatch auto-fill.
            </DialogDescription>
          </DialogHeader>
          <div className="rounded-lg border bg-muted/40 p-3 text-sm">
            <div className="flex justify-between gap-3"><span className="text-muted-foreground">Vehicle</span><span className="font-mono font-semibold">{deleteTarget?.vehicleNumber}</span></div>
            <div className="mt-1 flex justify-between gap-3"><span className="text-muted-foreground">Party / Route</span><span className="text-right font-medium">{deleteTarget ? (ticketTransferRoute(deleteTarget) || deleteTarget.partyName || '-') : '-'}</span></div>
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setDeleteTarget(null)} disabled={deleteMutation.isPending}>Cancel</Button>
            <Button variant="destructive" onClick={() => deleteTarget && deleteMutation.mutate(deleteTarget.id)} disabled={deleteMutation.isPending}>
              <Trash2 className="h-4 w-4" /> {deleteMutation.isPending ? 'Deleting…' : 'Delete ticket'}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={paymentTarget !== null} onOpenChange={(open) => !open && setPaymentTarget(null)}>
        <DialogContent className="max-w-md">
          {(() => {
            const isTargetExempt = paymentTarget ? isKnmVehicle(paymentTarget.vehicleNumber, paymentTarget.partyName) : false;
            const isTargetTransfer = paymentTarget ? isTicketTransfer(paymentTarget) : false;
            const isTargetSale = paymentTarget ? isTicketBuyerSale(paymentTarget) : false;
            const isTargetPurchase = !isTargetExempt && !isTargetTransfer && !isTargetSale;

            return (
              <>
                <DialogHeader>
                  <DialogTitle>
                    {isTargetExempt
                      ? `Release KNM Vehicle #${formatTicketNo(paymentTarget?.ticketNo)}`
                      : isTargetTransfer
                        ? `Release Internal Transfer #${formatTicketNo(paymentTarget?.ticketNo)}`
                        : Number(paymentTarget?.amount || 0) === 0
                          ? `Release Free Slip #${formatTicketNo(paymentTarget?.ticketNo)}`
                          : `Verify Payment #${formatTicketNo(paymentTarget?.ticketNo)}`}
                  </DialogTitle>
                  <DialogDescription>
                    {isTargetExempt
                      ? 'KNM company vehicles are automatically exempted from Kata fees and WhatsApp driver messages.'
                      : isTargetTransfer
                        ? 'Internal storage transfers are exempt from Kata fees and driver WhatsApp slips.'
                        : isTargetSale
                          ? 'Confirm payment for outward sale. Release slips on WhatsApp are reserved for inward purchases.'
                          : 'Confirm weighment fee receipt and send the official stamped Kata certificate to the driver via WhatsApp.'}
                  </DialogDescription>
                </DialogHeader>
                <div className="space-y-3 py-2 text-sm">
                  <div className="flex justify-between rounded-lg border bg-muted/40 p-3">
                    <span className="text-muted-foreground">Vehicle</span>
                    <span className="font-mono font-bold flex items-center gap-1.5">
                      {paymentTarget?.vehicleNumber}
                      {isTargetExempt && <Badge variant="outline" className="border-emerald-500/30 bg-emerald-50 text-emerald-700 text-xs">KNM</Badge>}
                      {isTargetTransfer && <Badge variant="outline" className="border-sky-500/30 bg-sky-50 text-sky-700 text-xs">TRANSFER</Badge>}
                      {isTargetSale && <Badge variant="outline" className="border-purple-500/30 bg-purple-50 text-purple-700 text-xs">SALE</Badge>}
                    </span>
                  </div>
                  <div className="flex justify-between rounded-lg border bg-muted/40 p-3">
                    <span className="text-muted-foreground">Kata Charge</span>
                    <span className="font-mono font-bold text-base text-primary">
                      {isTargetExempt || isTargetTransfer ? (
                        <span className="text-emerald-700">₹0 (Exempt)</span>
                      ) : (
                        `₹${Number(paymentTarget?.amount || 0).toLocaleString('en-IN')}`
                      )}
                    </span>
                  </div>

                  {Number(paymentTarget?.amount || 0) > 0 && !isTargetExempt && !isTargetTransfer && (
                    <div className="space-y-1.5">
                      <Label htmlFor={`${fieldId}-payment-mode-reference`}>Payment Mode / Reference</Label>
                      <Input id={`${fieldId}-payment-mode-reference`}
                        value={paymentReference}
                        onChange={(e) => setPaymentReference(e.target.value)}
                        placeholder="CASH / UPI / UTR"
                      />
                    </div>
                  )}

                  {/* WhatsApp delivery or exemption notification */}
                  {isTargetExempt ? (
                    <div className="rounded-lg border border-emerald-500/30 bg-emerald-50/60 p-3 text-xs text-emerald-800 dark:text-emerald-300">
                      <div className="flex items-center gap-1.5 font-bold">
                        <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" />
                        KNM Company Vehicle (Exempt)
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground leading-relaxed">
                        This is an official KNM company vehicle. Kata charge is ₹0 and no WhatsApp message is dispatched.
                      </p>
                    </div>
                  ) : isTargetTransfer ? (
                    <div className="rounded-lg border border-sky-500/30 bg-sky-50/60 p-3 text-xs text-sky-800 dark:text-sky-300">
                      <div className="flex items-center gap-1.5 font-bold">
                        <CheckCircle2 className="h-4 w-4 text-sky-600 shrink-0" />
                        Internal Storage Transfer (Exempt)
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground leading-relaxed">
                        Internal warehouse movement. Kata charge is ₹0 and no WhatsApp message is dispatched.
                      </p>
                    </div>
                  ) : isTargetSale ? (
                    <div className="rounded-lg border border-purple-500/30 bg-purple-50/60 p-3 text-xs text-purple-800 dark:text-purple-300">
                      <div className="flex items-center gap-1.5 font-bold">
                        <CheckCircle2 className="h-4 w-4 text-purple-600 shrink-0" />
                        Outward Sale Movement
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground leading-relaxed">
                        Driver release slips on WhatsApp are reserved only for inward purchases. No driver message will be sent.
                      </p>
                    </div>
                  ) : (
                    /* Inward Purchase: Official Stamped Kata Certificate via WhatsApp */
                    <>
                      {/* Driver WhatsApp Mobile Number */}
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between">
                          <Label htmlFor={`${fieldId}-driver-whatsapp-mobile`} className="flex items-center gap-1.5 text-xs font-semibold">
                            <WhatsAppIcon className="h-3.5 w-3.5 text-emerald-600" />
                            Driver WhatsApp Mobile
                          </Label>
                          {paymentDriverMobile && paymentDriverMobile.length === 10 ? (
                            <span className="text-xs text-emerald-700 font-mono font-medium flex items-center gap-1">
                              <CheckCircle2 className="h-3 w-3" /> Valid 10-digit
                            </span>
                          ) : (
                            <span className="text-xs text-amber-600 font-medium">
                              Required for WhatsApp delivery
                            </span>
                          )}
                        </div>
                        <div className="relative">
                          <span className="absolute left-3 top-2.5 text-xs text-muted-foreground font-mono">+91</span>
                          <Input id={`${fieldId}-driver-whatsapp-mobile`}
                            value={paymentDriverMobile}
                            onChange={(e) => setPaymentDriverMobile(clean10DigitPhone(e.target.value))}
                            placeholder="10-digit mobile number"
                            maxLength={10}
                            className="pl-11 font-mono text-sm font-semibold"
                          />
                        </div>
                      </div>

                      {/* Language Selection Option */}
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between">
                          <FieldCaption className="text-xs font-semibold">Driver WhatsApp Language</FieldCaption>
                          <span className="text-xs text-muted-foreground">
                            Template ID: {paymentLanguage === 'TE' ? '33505' : paymentLanguage === 'TA' ? '33508' : paymentLanguage === 'KN' ? '33507' : paymentLanguage === 'HI' ? '33506' : '33504'}
                          </span>
                        </div>
                        <div className="grid grid-cols-5 gap-1.5">
                          {KATA_WHATSAPP_LANGUAGES.map((lang) => {
                            const selected = paymentLanguage === lang.key;
                            return (
                              <button
                                key={lang.key}
                                type="button"
                                onClick={() => setPaymentLanguage(lang.key)}
                                className={cn(
                                  'flex flex-col items-center justify-center rounded-lg border p-1.5 transition-all text-center cursor-pointer',
                                  selected
                                    ? 'border-emerald-600 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300 font-bold shadow-xs'
                                    : 'border-border/70 hover:border-border hover:bg-muted/50 text-muted-foreground'
                                )}
                              >
                                <span className="text-xs font-bold leading-tight">{lang.native}</span>
                                <span className="text-xs opacity-75">{lang.label}</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      {/* WhatsApp delivery toggle */}
                      <div className="flex items-center justify-between rounded-lg border bg-emerald-500/5 border-emerald-500/20 p-2.5">
                        <div className="flex items-center gap-2">
                          <WhatsAppIcon className="h-4 w-4 text-emerald-600 shrink-0" />
                          <div className="text-xs">
                            <span className="font-semibold text-foreground">Send Stamped Kata Certificate via WhatsApp</span>
                            <p className="text-xs text-muted-foreground">Attaches certified Kata slip image with top-right RECEIVED stamp</p>
                          </div>
                        </div>
                        <input
                          type="checkbox"
                          checked={paymentSendWhatsapp}
                          onChange={(e) => setPaymentSendWhatsapp(e.target.checked)}
                          className="h-4 w-4 rounded accent-emerald-600 cursor-pointer"
                        />
                      </div>
                    </>
                  )}
                </div>
                <div className="flex justify-end gap-2">
                  <Button variant="outline" onClick={() => setPaymentTarget(null)} disabled={paymentMutation.isPending}>
                    Cancel
                  </Button>
                  <Button
                    onClick={() =>
                      paymentTarget &&
                      paymentMutation.mutate({
                        ticket: paymentTarget,
                        amount: Number(paymentTarget.amount || 0),
                        reference: isTargetExempt
                          ? 'KNM_EXEMPT'
                          : isTargetTransfer
                            ? 'INTERNAL_TRANSFER'
                            : paymentReference.trim() || (Number(paymentTarget.amount || 0) > 0 ? 'CASH' : 'FREE'),
                        driverMobile: paymentDriverMobile,
                        language: paymentLanguage,
                        sendWhatsapp: isTargetPurchase && paymentSendWhatsapp,
                      })
                    }
                    disabled={paymentMutation.isPending}
                    className={isTargetPurchase && paymentSendWhatsapp ? 'bg-emerald-700 hover:bg-emerald-800 text-white' : ''}
                  >
                    {isTargetPurchase && paymentSendWhatsapp ? <WhatsAppIcon className="h-4 w-4 mr-1 text-white" /> : <Banknote className="h-4 w-4 mr-1" />}
                    {paymentMutation.isPending
                      ? 'Verifying…'
                      : isTargetExempt
                        ? 'Confirm Exemption'
                        : isTargetTransfer
                          ? 'Confirm Transfer'
                          : isTargetPurchase && paymentSendWhatsapp
                            ? 'Confirm & Send Slip'
                            : 'Confirm & Release'}
                  </Button>
                </div>
              </>
            );
          })()}
        </DialogContent>
      </Dialog>

      {/* Dedicated Send / Resend WhatsApp Slip Modal */}
      <Dialog open={sendSlipTarget !== null} onOpenChange={(open) => !open && setSendSlipTarget(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <WhatsAppIcon className="h-5 w-5 text-emerald-600" />
              Send Stamped Kata Slip #{formatTicketNo(sendSlipTarget?.ticketNo)}
            </DialogTitle>
            <DialogDescription>
              Deliver the official stamped weighbridge certificate with top-right RECEIVED stamp to the driver via WhatsApp.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 py-2 text-sm">
            <div className="flex justify-between rounded-lg border bg-muted/40 p-3">
              <span className="text-muted-foreground">Vehicle</span>
              <span className="font-mono font-bold">{sendSlipTarget?.vehicleNumber}</span>
            </div>
            <div className="flex justify-between rounded-lg border bg-muted/40 p-3">
              <span className="text-muted-foreground">Net Weight</span>
              <span className="font-mono font-bold text-base text-emerald-700">
                {Number(sendSlipTarget?.netWeightKg || 0).toLocaleString('en-IN')} kg
              </span>
            </div>

            {/* Driver WhatsApp Mobile Field */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <Label htmlFor={`${fieldId}-driver-whatsapp-mobile-2`} className="flex items-center gap-1.5 text-xs font-semibold">
                  <WhatsAppIcon className="h-3.5 w-3.5 text-emerald-600" />
                  Driver WhatsApp Mobile
                </Label>
                {sendSlipMobile && sendSlipMobile.length === 10 ? (
                  <span className="text-xs text-emerald-700 font-mono font-medium flex items-center gap-1">
                    <CheckCircle2 className="h-3 w-3" /> Valid 10-digit
                  </span>
                ) : (
                  <span className="text-xs text-rose-600 font-medium">10-digit number required</span>
                )}
              </div>
              <div className="relative">
                <span className="absolute left-3 top-2.5 text-xs text-muted-foreground font-mono">+91</span>
                <Input id={`${fieldId}-driver-whatsapp-mobile-2`}
                  value={sendSlipMobile}
                  onChange={(e) => setSendSlipMobile(clean10DigitPhone(e.target.value))}
                  placeholder="10-digit mobile number"
                  maxLength={10}
                  className="pl-11 font-mono text-sm font-semibold"
                />
              </div>
            </div>

            {/* Language Selection Option */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <FieldCaption className="text-xs font-semibold">Driver WhatsApp Language</FieldCaption>
                <span className="text-xs text-muted-foreground">
                  Template ID: {sendSlipLanguage === 'TE' ? '33505' : sendSlipLanguage === 'TA' ? '33508' : sendSlipLanguage === 'KN' ? '33507' : sendSlipLanguage === 'HI' ? '33506' : '33504'}
                </span>
              </div>
              <div className="grid grid-cols-5 gap-1.5">
                {KATA_WHATSAPP_LANGUAGES.map((lang) => {
                  const selected = sendSlipLanguage === lang.key;
                  return (
                    <button
                      key={lang.key}
                      type="button"
                      onClick={() => setSendSlipLanguage(lang.key)}
                      className={cn(
                        'flex flex-col items-center justify-center rounded-lg border p-1.5 transition-all text-center cursor-pointer',
                        selected
                          ? 'border-emerald-600 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300 font-bold shadow-xs'
                          : 'border-border/70 hover:border-border hover:bg-muted/50 text-muted-foreground'
                      )}
                    >
                      <span className="text-xs font-bold leading-tight">{lang.native}</span>
                      <span className="text-xs opacity-75">{lang.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setSendSlipTarget(null)} disabled={sendSlipWhatsappMutation.isPending}>
              Cancel
            </Button>
            <Button
              onClick={() =>
                sendSlipTarget &&
                sendSlipWhatsappMutation.mutate({
                  ticket: sendSlipTarget,
                  driverMobile: sendSlipMobile,
                  language: sendSlipLanguage,
                })
              }
              disabled={sendSlipWhatsappMutation.isPending || !sendSlipMobile || sendSlipMobile.length < 10}
              className="bg-emerald-600 hover:bg-emerald-700 text-white"
            >
              <WhatsAppIcon className="h-4 w-4 mr-1.5 text-white" />
              {sendSlipWhatsappMutation.isPending ? 'Sending…' : 'Send WhatsApp Slip'}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <EwbScanDialog open={ewbScanOpen} onOpenChange={setEwbScanOpen} busy={scanMutation.isPending} onCode={(c) => scanMutation.mutate(c)} />

      {/* Official Printable Weighbridge Slip Modal */}
      <WeighbridgeSlipModal
        ticket={slipModalTicket}
        companyProfile={companyProfile}
        snapshots={activeSnapshots}
        cabinMode={cabinMode}
        onClose={() => setSlipModalTicket(null)}
        onSendWhatsapp={handleOpenSendSlipModal}
      />

      {/* Full Live View Camera Dialog */}
      <CctvFullViewDialog
        camNumber={expandedCam}
        onClose={() => setExpandedCam(null)}
        onSelectCam={(num) => setExpandedCam(num)}
      />

      {/* CCTV & RTSP Network Status & Configuration Dialog */}
      <Dialog open={showCamSettings} onOpenChange={setShowCamSettings}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <div className="flex items-center gap-2">
              <Video className="h-5 w-5 text-primary" />
              <DialogTitle>CP PLUS Dual Camera & RTSP Network Status</DialogTitle>
            </div>
            <DialogDescription>
              Configured for Kata Cabin weighbridge operations. Streams high-res video via RTSP over local Ethernet.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 pt-2">
            <div className={cn(
              'p-3 rounded-lg border text-xs flex items-start gap-2.5',
              bothCamerasOnline
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-800 dark:text-emerald-300'
                : 'bg-rose-500/10 border-rose-500/30 text-rose-800 dark:text-rose-300'
            )}>
              {bothCamerasOnline
                ? <ShieldCheck className="h-4 w-4 text-emerald-500 shrink-0 mt-0.5" />
                : <CloudOff className="h-4 w-4 text-rose-500 shrink-0 mt-0.5" />}
              <div>
                <span className="font-bold">{bothCamerasOnline ? 'CCTV cloud relay active:' : 'CCTV cloud relay offline:'}</span>{' '}
                {bothCamerasOnline
                  ? 'The cabin bridge is connected. Cameras send pictures to the cloud only while a lorry is on the weighbridge or someone is watching remotely, and stay on standby otherwise.'
                  : 'The cloud is not receiving fresh frames from both cameras. Check the cabin bridge status before relying on remote snapshots.'}
              </div>
            </div>

            <div className="space-y-3">
              {/* Cam 1 */}
              <div className="p-3 rounded-lg border border-border bg-card/60 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-xs flex items-center gap-2">
                    <span className={cn('h-2 w-2 rounded-full', cctvStatus?.cam1.online ? 'bg-emerald-500 animate-pulse' : 'bg-rose-500')} />
                    CAM 1: ENTRY (192.168.1.101)
                  </span>
                  <Badge variant="outline" className="text-xs bg-emerald-500/10 text-emerald-600 border-emerald-500/30">
                    {cctvStatus?.cam1.standby ? 'Standby - turns on when a lorry is on the scale' : cctvStatus?.cam1.online ? 'Cloud relay online' : 'Offline'}
                  </Badge>
                </div>
                <div className="space-y-1">
                  <div className="text-xs font-mono text-muted-foreground">RTSP Substream (Live Preview):</div>
                  <div className="p-1.5 rounded bg-muted/70 text-xs font-mono select-all break-all">
                    Configured locally in the signed Kata Cabin bridge
                  </div>
                </div>
                <div className="space-y-1">
                  <div className="text-xs font-mono text-muted-foreground">RTSP Mainstream (HD Ticket Photo):</div>
                  <div className="p-1.5 rounded bg-muted/70 text-xs font-mono select-all break-all">
                    Access is restricted to the cabin LAN
                  </div>
                </div>
              </div>

              {/* Cam 2 */}
              <div className="p-3 rounded-lg border border-border bg-card/60 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-xs flex items-center gap-2">
                    <span className={cn('h-2 w-2 rounded-full', cctvStatus?.cam2.online ? 'bg-emerald-500 animate-pulse' : 'bg-rose-500')} />
                    CAM 2: EXIT (192.168.1.102)
                  </span>
                  <Badge variant="outline" className="text-xs bg-emerald-500/10 text-emerald-600 border-emerald-500/30">
                    {cctvStatus?.cam2.standby ? 'Standby - turns on when a lorry is on the scale' : cctvStatus?.cam2.online ? 'Cloud relay online' : 'Offline'}
                  </Badge>
                </div>
                <div className="space-y-1">
                  <div className="text-xs font-mono text-muted-foreground">RTSP Substream (Live Preview):</div>
                  <div className="p-1.5 rounded bg-muted/70 text-xs font-mono select-all break-all">
                    Configured locally in the signed Kata Cabin bridge
                  </div>
                </div>
                <div className="space-y-1">
                  <div className="text-xs font-mono text-muted-foreground">RTSP Mainstream (HD Ticket Photo):</div>
                  <div className="p-1.5 rounded bg-muted/70 text-xs font-mono select-all break-all">
                    Access is restricted to the cabin LAN
                  </div>
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between pt-2">
              <span className="text-xs text-muted-foreground">
                Auto-starts on Kata Cabin startup via Windows service.
              </span>
              <Button
                size="sm"
                onClick={() => {
                  setCamRefreshTrigger(Date.now());
                  toast.success('Triggered camera snapshot refresh');
                }}
                className="gap-1 text-xs"
              >
                <RefreshCw className="h-3 w-3" />
                Test & Refresh
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

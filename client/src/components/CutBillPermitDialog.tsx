import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { CircleCheck, CircleX, FileText, Loader2, RotateCcw, Stamp } from 'lucide-react';
import { api, ApiError, getErrorMessage } from '@/lib/api';
import { kg } from '@/lib/format';
import type { CutBill } from '@/pages/CutBills';
import {
  ActiveJob, VILLAGES, dateTime, helperProblemOf, isActive, openPdf,
  type HelperStatus, type Permit, type Sources,
} from '@/components/ApmcPermitParts';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Combobox } from '@/components/ui/combobox';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { confirmDialog } from '@/lib/confirm';

/** What the permit needs that the bill does not know. */
export interface PermitExtras {
  driver: string;
  mobile: string;
  town: string;
  vehicleType: string;
  village: string;
  /** WhatsApp the party and driver all three documents once the permit is in. */
  whatsappBill?: boolean;
}

/** Ask for the permit of a cut bill whose E-Way Bill is done. */
export const requestCutBillPermit = (bill: CutBill, x: PermitExtras, confirmDuplicate = false) =>
  api<Permit>('/apmc-permits', {
    method: 'POST',
    body: {
      cutBillId: bill.id,
      supplierName: bill.farmerName,
      sourceTown: x.town,
      sourceState: '', // state, lorry, weight and rate are read off the bill by the server
      vehicleNumber: bill.vehicleNumber ?? '',
      weightKg: bill.weightKg,
      ratePerKg: Number(bill.ratePerKg),
      vehicleType: x.vehicleType,
      destinationVillage: x.village,
      transporterName: x.driver,
      transporterMobile: x.mobile,
      whatsappBill: !!x.whatsappBill,
      confirmDuplicate,
    },
  });

/**
 * The step after a Cut Bill's E-Way Bill: the APMC permit for the same lorry.
 * Farmer, lorry, weight and rate come off the bill (the server reads them
 * itself); only what the bill does not know is asked for here.
 */
export function CutBillPermitDialog({ bill, extras, onClose }: { bill: CutBill; extras?: PermitExtras; onClose: () => void }) {
  const qc = useQueryClient();
  const [permitId, setPermitId] = useState(bill.apmc?.id ?? null);
  const [town, setTown] = useState(extras?.town ?? bill.farmerPlace);
  const [driver, setDriver] = useState(extras?.driver ?? bill.driverName ?? '');
  const [mobile, setMobile] = useState(extras?.mobile ?? bill.driverPhone ?? '');
  const [vehicleType, setVehicleType] = useState('HMV');
  const [village, setVillage] = useState('MPL');

  const { data: status } = useQuery({
    queryKey: ['apmc-permits', 'status'],
    queryFn: () => api<HelperStatus>('/apmc-permits/status'),
    refetchInterval: (q) => (q.state.data?.active.length ? 2_000 : 30_000),
  });
  const { data: permits } = useQuery({
    queryKey: ['apmc-permits', 'list'],
    queryFn: () => api<Permit[]>('/apmc-permits'),
    refetchInterval: (q) => (q.state.data?.some(isActive) ? 2_000 : false),
  });
  const { data: sources } = useQuery({
    queryKey: ['apmc-permits', 'sources'],
    queryFn: () => api<Sources>('/apmc-permits/sources'),
  });

  // The usual driver/transporter and unloading place, from the last permit.
  const last = sources?.last;
  useEffect(() => {
    if (!last) return;
    // A driver named on the bill is never paired with someone else's number.
    if (!driver && !mobile) {
      setDriver(last.transporterName ?? '');
      setMobile(last.transporterMobile ?? '');
    }
    setVillage(last.destinationVillage);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the last permit arrives
  }, [last]);

  const permit = permits?.find((p) => p.id === permitId);
  // Asked for, but the list has not come back with it yet.
  const finding = !!permitId && !permits;
  const running = !!permit && isActive(permit);
  const made = !!permit?.portalPermitId && !running;
  const stopped = permit?.status === 'FAILED' || permit?.status === 'CANCELLED';
  // Whatever the helper is on now, even another lorry: its CAPTCHA blocks ours.
  const current = status?.active[0];
  const problem = helperProblemOf(status);
  const ready = !!status && !problem;

  const refresh = () => void qc.invalidateQueries({ queryKey: ['apmc-permits'] });

  const create = useMutation({
    mutationFn: (confirmDuplicate: boolean) =>
      requestCutBillPermit(
        bill,
        { driver, mobile, town, vehicleType, village, whatsappBill: extras?.whatsappBill || permit?.whatsappBill },
        confirmDuplicate,
      ),
    onSuccess: (p) => {
      // Shown as running straight away, before the list is fetched again.
      qc.setQueryData<Permit[]>(['apmc-permits', 'list'], (rows) => [p, ...(rows ?? [])]);
      setPermitId(p.id);
      refresh();
    },
    onError: async (e) => {
      if (e instanceof ApiError && e.status === 428) {
        if (await confirmDialog(e.message)) create.mutate(true);
      } else toast.error(getErrorMessage(e));
    },
  });
  const retry = useMutation({
    mutationFn: (id: string) => api<Permit>(`/apmc-permits/${id}/retry`, { method: 'POST' }),
    onSuccess: refresh,
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const details: [string, string][] = [
    ['Farmer', bill.farmerName],
    ['Vehicle', bill.vehicleNumber ?? '-'],
    ['Weight', kg(bill.weightKg)],
    ['Rate', `${Number(bill.ratePerKg).toFixed(2)} /kg`],
    ['E-Way Bill', bill.ewbNumber ?? '-'],
  ];

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader><DialogTitle>APMC permit for Invoice {bill.billNumber}</DialogTitle></DialogHeader>

        <dl className="grid grid-cols-2 gap-3 rounded-xl border bg-muted/40 p-3 text-sm sm:grid-cols-3">
          {details.map(([k, v]) => (
            <div key={k} className="min-w-0">
              <dt className="text-xs text-muted-foreground">{k}</dt>
              <dd className="break-words font-medium">{v}</dd>
            </div>
          ))}
        </dl>

        {problem && !made && (
          <div className="flex items-start gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
            <CircleX className="mt-0.5 h-4 w-4 shrink-0 text-amber-700 dark:text-amber-400" /> {problem}
          </div>
        )}

        {running && current && <ActiveJob job={current} onChange={refresh} />}
        {running && current && current.id !== permitId && (
          <p className="text-sm text-muted-foreground">{bill.vehicleNumber} is next, after this one.</p>
        )}
        {running && (
          <p className="text-sm text-muted-foreground">You can close this. The permit carries on, and the APMC button on the row brings it back.</p>
        )}

        {made && permit && (
          <div className="flex items-start gap-3 rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-3 text-sm">
            <CircleCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700 dark:text-emerald-400" />
            <div>
              <div className="font-semibold">Permit {permit.portalPermitId} is made</div>
              {permit.validUntil && <div>Valid until {dateTime(permit.validUntil)}</div>}
              {!permit.hasPdf && <div>Its PDF did not download. Press Get PDF.</div>}
            </div>
          </div>
        )}

        {stopped && !made && (
          <p className="text-sm text-destructive">
            {permit?.error ?? 'The last try was stopped.'}
            {permit?.portalPoId && ` Portal order ${permit.portalPoId} is already saved, so press Try again to continue it.`}
          </p>
        )}

        {!running && !made && !finding && (
          <form id="cut-bill-apmc" className="grid gap-4 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); create.mutate(false); }}>
            <div className="space-y-1.5">
              <Label htmlFor="cba-driver">Driver or transporter</Label>
              <Input id="cba-driver" value={driver} onChange={(e) => setDriver(e.target.value)} required />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cba-mobile">Mobile</Label>
              <Input id="cba-mobile" type="tel" inputMode="tel" value={mobile} onChange={(e) => setMobile(e.target.value)} required />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cba-town">Loading town</Label>
              <Input id="cba-town" value={town} onChange={(e) => setTown(e.target.value)} required />
              <p className="text-xs text-muted-foreground">The permit's validity is worked out from here to Punganur.</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cut-bill-permit-dialog-vehicle-type">Vehicle type</Label>
              <Combobox id="cut-bill-permit-dialog-vehicle-type" options={(sources?.vehicleTypes ?? []).map((t) => ({ value: t.code, label: t.label }))} value={vehicleType} onChange={setVehicleType} ariaLabel="Vehicle type" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cut-bill-permit-dialog-unloading-at">Unloading at</Label>
              <Combobox id="cut-bill-permit-dialog-unloading-at" options={VILLAGES} value={village} onChange={setVillage} ariaLabel="Unloading at" />
            </div>
          </form>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{made || running ? 'Close' : 'Later'}</Button>
          {made && permit?.hasPdf && (
            <Button onClick={() => void openPdf(`/cut-bills/${bill.id}/pack/pdf`)}><FileText className="h-4 w-4" /> Open invoice + E-Way Bill + APMC</Button>
          )}
          {permit && !running && !permit.hasPdf && (made || permit.portalPoId) && (
            <Button variant={made ? 'default' : 'outline'} disabled={!ready || retry.isPending} onClick={() => retry.mutate(permit.id)}>
              <RotateCcw className="h-4 w-4" /> {made ? 'Get PDF' : 'Try again'}
            </Button>
          )}
          {!running && !made && !finding && (
            <Button type="submit" form="cut-bill-apmc" disabled={!ready || create.isPending}>
              {create.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Stamp className="h-4 w-4" />} Generate permit
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

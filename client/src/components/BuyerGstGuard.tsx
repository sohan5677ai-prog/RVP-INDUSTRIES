import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ShieldAlert, ShieldCheck, ShieldQuestion, ShieldX } from 'lucide-react';
import { api, getErrorMessage } from '@/lib/api';
import { Button } from '@/components/ui/button';

type Guard = {
  enabled: boolean;
  partyName: string;
  gstin: string | null;
  verdict: 'OK' | 'WARN' | 'BLOCK' | 'UNKNOWN';
  notes: string[];
  registration: string | null;
  legalName: string | null;
  checkedAt: string | null;
};

const LOOK = {
  OK: { icon: ShieldCheck, cls: 'border-emerald-300 bg-emerald-50/70 text-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-200' },
  UNKNOWN: { icon: ShieldQuestion, cls: 'border-sky-300 bg-sky-50/70 text-sky-900 dark:bg-sky-950/30 dark:text-sky-200' },
  WARN: { icon: ShieldAlert, cls: 'border-amber-300 bg-amber-50/70 text-amber-900 dark:bg-amber-950/30 dark:text-amber-200' },
  BLOCK: { icon: ShieldX, cls: 'border-rose-300 bg-rose-50/70 text-rose-900 dark:bg-rose-950/30 dark:text-rose-200' },
} as const;

/**
 * GST Hub buyer GSTIN guard, shown in the Raise Invoice dialog. Reads only the
 * books and the cached portal check (free); "Check now" spends 1 TaxPro credit.
 * Advisory: it never stops the invoice. Hidden when the guard is switched off
 * or the user can't read the GST Hub.
 */
export function BuyerGstGuard({ partyId, unregistered }: { partyId: string; unregistered: boolean }) {
  const qc = useQueryClient();
  const { data } = useQuery({
    queryKey: ['gst-hub', 'guard', partyId],
    queryFn: () => api<Guard>(`/gst-hub/buyers/${partyId}/guard`),
    retry: false,
    staleTime: 60_000,
  });
  const check = useMutation({
    mutationFn: () => api(`/gst-hub/parties/${partyId}/check`, { method: 'POST', body: { statusOnly: true } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['gst-hub', 'guard', partyId] }),
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  // A URS invoice carries no GSTIN, so there is nothing to guard.
  if (!data || !data.enabled || unregistered) return null;
  const { icon: Icon, cls } = LOOK[data.verdict];
  const title =
    data.verdict === 'OK'
      ? `GSTIN ${data.gstin} is ${data.registration ?? 'active'} on the GST portal`
      : data.verdict === 'BLOCK'
        ? 'Stop: this buyer can\'t claim the GST on this invoice'
        : data.verdict === 'UNKNOWN'
          ? `GSTIN ${data.gstin} looks right but hasn't been checked recently`
          : 'Check the buyer\'s GSTIN';
  return (
    <div className={`flex items-start gap-2.5 rounded-lg border p-3 text-sm ${cls}`}>
      <Icon className="mt-0.5 h-4 w-4 shrink-0" />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="font-medium">{title}</div>
        {data.notes.map((n) => (
          <div key={n} className="text-xs opacity-90">{n}</div>
        ))}
        {data.legalName && data.verdict !== 'UNKNOWN' && <div className="text-xs opacity-75">Portal name: {data.legalName}</div>}
      </div>
      {data.gstin && data.verdict !== 'OK' && (
        <Button type="button" size="sm" variant="outline" className="h-7 shrink-0 text-xs" disabled={check.isPending} onClick={() => check.mutate()}>
          {check.isPending ? 'Checking…' : 'Check now'}
        </Button>
      )}
    </div>
  );
}

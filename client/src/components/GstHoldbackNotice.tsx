import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { ShieldAlert } from 'lucide-react';
import { api } from '@/lib/api';
import { rupees, shortDate } from '@/lib/format';

type HoldParty = {
  partyId: string;
  partyName: string;
  heldGst: number;
  outstanding: number;
  hold: number;
  bills: Array<{ stockInId: string; invoiceNumber: string; invoiceDate: string; gst: number; status: string }>;
};

/**
 * GST hold-back warning on a supplier payment: the GST on this supplier's
 * bills that are missing from RVP's GSTR-2B, capped at what is still owed.
 * Advisory - it never blocks the payment.
 */
export function GstHoldbackNotice({ partyId, amount }: { partyId: string; amount: number }) {
  const { data } = useQuery({
    queryKey: ['gst-hub', 'holdback', partyId],
    queryFn: () => api<{ enabled: boolean; parties: HoldParty[] }>(`/gst-hub/holdback?partyId=${encodeURIComponent(partyId)}`),
    enabled: !!partyId,
    staleTime: 60_000,
    retry: false,
  });
  const p = data?.enabled ? data.parties[0] : undefined;
  if (!p || p.hold <= 0) return null;
  const safeToPay = Math.max(0, p.outstanding - p.hold);
  const over = amount > safeToPay + 1;
  return (
    <div className={`rounded-lg border p-3 text-sm ${over ? 'border-rose-400 bg-rose-50 dark:bg-rose-950/30' : 'border-amber-300 bg-amber-50 dark:bg-amber-950/30'}`}>
      <div className="flex items-start gap-2">
        <ShieldAlert className={`h-4 w-4 mt-0.5 shrink-0 ${over ? 'text-rose-600' : 'text-amber-600'}`} />
        <div className="space-y-1 min-w-0">
          <div className="font-semibold">
            GST hold-back: {rupees(p.hold)} · pay up to {rupees(safeToPay)} now
          </div>
          <div className="text-muted-foreground">
            {p.bills.length} bill(s) from {p.partyName} are not in RVP's GSTR-2B, so the GST on them can't be claimed yet:{' '}
            {p.bills.slice(0, 4).map((b) => `${b.invoiceNumber} (${shortDate(b.invoiceDate)}, GST ${rupees(b.gst)})`).join(', ')}
            {p.bills.length > 4 ? ` and ${p.bills.length - 4} more` : ''}.
          </div>
          {over && <div className="font-medium text-rose-700 dark:text-rose-400">This amount includes GST that is on hold. You can still record it.</div>}
          <Link to="/gst-hub/itc?view=holdback" className="text-primary underline-offset-2 hover:underline">Open in GST Hub</Link>
        </div>
      </div>
    </div>
  );
}

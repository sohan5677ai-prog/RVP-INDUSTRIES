import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api, getErrorMessage } from '@/lib/api';
import type { OrderUpdate } from '@/lib/types';
import { toTonnes } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

const t = (kg: number) => `${toTonnes(kg).toFixed(2)} t`;
const pos = (n: number) => `${n} PO${n === 1 ? '' : 's'}`;

/** Say what the ERP did to the rest of the order after a lorry was weighed. */
export function announceOrderUpdate(u: OrderUpdate | null | undefined) {
  if (!u || (!u.closed && !u.reopened && !u.added)) return;
  const did = [
    u.closed && `${pos(u.closed)} closed`,
    u.reopened && `${pos(u.reopened)} brought back`,
    u.added && `${pos(u.added)} added`,
  ].filter(Boolean).join(', ');
  toast.info(
    u.openSlots === 0
      ? `Order filled: ${t(u.arrivedKg)} of ${t(u.orderedKg)} arrived. ${did}.`
      : `${t(u.balanceKg)} still to come on ${pos(u.openSlots)}. ${did}.`,
    { duration: 8000 },
  );
}

export function useCloseOrder(onDone?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (poId: string) => api<{ closed: number }>(`/purchase-orders/${poId}/close-order`, { method: 'POST' }),
    onSuccess: (r) => {
      ['purchase-orders', 'stock-in', 'stock-by-price', 'pappu-margins', 'profit-loss', 'dashboard'].forEach((k) =>
        qc.invalidateQueries({ queryKey: [k] }),
      );
      toast.success(`Order closed: ${pos(r.closed)} no longer pending`);
      onDone?.();
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });
}

/** A small balance is left: is another lorry coming, or is that the order done? */
export function OrderBalancePrompt({ update, onClose }: { update: OrderUpdate | null; onClose: () => void }) {
  const close = useCloseOrder(onClose);
  if (!update) return null;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t(update.balanceKg)} left on this order</DialogTitle>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">
          {t(update.arrivedKg)} of {t(update.orderedKg)} has arrived. Is one more lorry coming, or is this order done?
        </p>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={close.isPending}>Wait for one more lorry</Button>
          <Button onClick={() => close.mutate(update.purchaseOrderId)} disabled={close.isPending}>Close the order</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

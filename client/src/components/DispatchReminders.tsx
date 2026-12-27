import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Truck, X } from 'lucide-react';
import { api } from '@/lib/api';
import type { SaleOrder, SaleProduct } from '@/lib/types';
import { shortDate, toTonnes } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import ReminderDialog from '@/components/ReminderDialog';
import { useReminderSlot } from '@/components/ReminderQueue';

// Dispatch reminders surface from 3 days before an order's reminder date. Ignored
// reminders are remembered locally (keyed by order id + reminder date) so re-saving
// a new date re-arms the reminder.
const REMIND_WINDOW_DAYS = 3;
const DISMISS_KEY = 'dispatchReminders:dismissed';

// Where the dispatch flow lives for each commodity.
const DISPATCH_ROUTE: Record<SaleProduct, string> = {
  PAPPU: '/sales/pappu',
  TPS: '/sales/tps',
  HUSK: '/sales/husk',
  WASTE: '/sales/byproducts',
  SHELL: '/sales/byproducts',
  PRECLEANER_DUST: '/sales/byproducts',
  NALLA_POKKULU: '/sales/byproducts',
  NALLA_CHINTAPANDU: '/sales/byproducts',
};

const dayStart = (iso: string) => {
  const d = new Date(iso);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};
const daysUntil = (iso: string) => {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Math.round((dayStart(iso) - today.getTime()) / 86400000);
};

const reminderKey = (o: SaleOrder) => `${o.id}|${(o.reminderDate ?? '').slice(0, 10)}`;

function loadDismissed(): Set<string> {
  try {
    return new Set<string>(JSON.parse(localStorage.getItem(DISMISS_KEY) ?? '[]'));
  } catch {
    return new Set<string>();
  }
}

export default function DispatchReminders() {
  const navigate = useNavigate();
  const [dismissed, setDismissed] = useState<Set<string>>(() => loadDismissed());
  const [closed, setClosed] = useState(false);

  const { data: orders } = useQuery({
    queryKey: ['sale-orders', { status: 'PENDING', all: true }],
    queryFn: () => api<SaleOrder[]>('/sale-orders?status=PENDING&all=true'),
    enabled: !closed,
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
  });

  const due = useMemo(() => {
    return (orders ?? [])
      .filter((o) => {
        if (!o.reminderDate) return false;
        if (o.closedAt) return false;
        if (o.status === 'DISPATCHED' || o.status === 'DELIVERED') return false; // nothing left to dispatch
        if ((o.remainingKg ?? o.tonnageKg) <= 0) return false;
        if (daysUntil(o.reminderDate) > REMIND_WINDOW_DAYS) return false; // still too early
        if (dismissed.has(reminderKey(o))) return false;
        return true;
      })
      .sort((a, b) => dayStart(a.reminderDate!) - dayStart(b.reminderDate!));
  }, [orders, dismissed]);

  const slot = useReminderSlot('dispatch', due.length > 0);

  const close = () => {
    setClosed(true);
    slot.close();
  };

  if (closed || !slot.open || due.length === 0) return null;

  const ignore = (o: SaleOrder) => {
    const next = new Set(dismissed);
    next.add(reminderKey(o));
    setDismissed(next);
    localStorage.setItem(DISMISS_KEY, JSON.stringify([...next]));
  };

  const dispatch = (o: SaleOrder) => {
    close();
    navigate(DISPATCH_ROUTE[o.product] ?? '/sale-orders');
  };

  const late = due.filter((o) => daysUntil(o.reminderDate!) < 0).length;

  return (
    <ReminderDialog
      open
      onClose={close}
      icon={Truck}
      tone="amber"
      title="Upcoming dispatches"
      subtitle={late > 0 ? `${late} already past its dispatch date` : 'Due within the next few days'}
      count={due.length}
      step={slot.step}
      total={slot.total}
    >
      {due.map((o) => {
        const d = daysUntil(o.reminderDate!);
        const when = d < 0 ? `${Math.abs(d)}d overdue` : d === 0 ? 'Today' : d === 1 ? 'Tomorrow' : `In ${d} days`;
        return (
          <div key={o.id} className="rounded-lg border bg-card p-3 flex flex-wrap items-center gap-3">
            <div className="min-w-0 flex-1 basis-56">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-semibold truncate">{o.buyer?.name ?? '-'}</span>
                <Badge variant="outline" className="text-xs">{o.product}</Badge>
                <Badge variant={d < 0 ? 'destructive' : 'secondary'} className="text-xs">{when}</Badge>
              </div>
              <p className="text-xs text-muted-foreground mt-0.5">
                Dispatch by <b>{shortDate(o.reminderDate!)}</b> · {toTonnes(o.remainingKg ?? o.tonnageKg).toFixed(2)} t remaining
              </p>
            </div>
            <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
              <Button size="sm" onClick={() => dispatch(o)}>
                <Truck className="h-4 w-4" /> Dispatch
              </Button>
              <Button size="sm" variant="ghost" onClick={() => ignore(o)} title="Ignore this reminder">
                <X className="h-4 w-4" /> Ignore
              </Button>
            </div>
          </div>
        );
      })}
    </ReminderDialog>
  );
}

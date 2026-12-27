import { useId, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Zap, Users, Plus, Loader2, Trash2, Pencil, Repeat, Pause, Play, type LucideIcon } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Segmented } from '@/components/ui/segmented';
import { api, getErrorMessage } from '@/lib/api';
import { rupees, shortDate } from '@/lib/format';
import { StatCard } from '@/components/StatCard';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { FieldCaption, Label } from '@/components/ui/label';
import { ExportButtons } from '@/components/ExportButtons';
import type { ExportColumn } from '@/lib/export';
import { confirmDialog } from '@/lib/confirm';

type Kind = 'ELECTRICITY' | 'SALARY';

interface StorageEntry {
  id: string;
  date: string;
  kind: Kind;
  label: string | null;
  amount: string;
  note: string | null;
  recurrenceId?: string | null;
}

/** A salary that posts itself every month (server: SalaryRecurrence). */
interface SalaryRecurrence {
  id: string;
  employee: string;
  amount: string;
  payDay: number;
  enabled: boolean;
  startDate: string;
  generatedThrough: string | null;
  note: string | null;
}

type Freq = 'ONCE' | 'MONTHLY';

const ordinal = (n: number) => {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
};

/** Next pay date after the cursor, for display only (server decides what posts). */
function nextPayDate(r: SalaryRecurrence): Date {
  const IST = 330 * 60_000;
  const floor = r.generatedThrough ? new Date(r.generatedThrough).getTime() : new Date(r.startDate).getTime() - 1;
  const ist = new Date(floor + IST); // UTC fields of this = the IST calendar date
  let y = ist.getUTCFullYear();
  let m = ist.getUTCMonth();
  for (let i = 0; i < 3; i++) {
    const day = Math.min(r.payDay, new Date(Date.UTC(y, m + 1, 0)).getUTCDate());
    if (Date.UTC(y, m, day) - IST > floor) return new Date(Date.UTC(y, m, day));
    m++;
    if (m > 11) { m = 0; y++; }
  }
  return new Date(Date.UTC(y, m, r.payDay));
}

const today = () => new Date().toISOString().slice(0, 10);
const thisMonth = () => new Date().toISOString().slice(0, 7);

/** Storage-facility running costs. Two independent record-keeping sections. */
export default function StorageMaintenance() {
  return (
    <div className="space-y-8">
      <p className="text-sm text-muted-foreground">
        Storage godown running costs. Each entry is deducted from the husk recovery pool and posts to
        the Profit &amp; Loss as an operating expense.
      </p>
      <StorageSection
        kind="ELECTRICITY"
        title="Electricity Bill"
        labelField="Month"
        labelPlaceholder="e.g. 2026-07"
        labelType="month"
        defaultLabel={thisMonth()}
        icon={Zap}
      />
      <StorageSection
        kind="SALARY"
        title="Salaries"
        labelField="Employee / description"
        labelPlaceholder="e.g. Watchman (Nagaraja)"
        icon={Users}
        recurring
      />
    </div>
  );
}

function StorageSection({
  kind,
  title,
  labelField,
  labelPlaceholder,
  labelType = 'text',
  defaultLabel = '',
  icon: Icon,
  recurring = false,
}: {
  kind: Kind;
  title: string;
  labelField: string;
  labelPlaceholder: string;
  labelType?: 'text' | 'month';
  defaultLabel?: string;
  icon: LucideIcon;
  /** Offer "Every month" auto-posting alongside one-time entries (salaries). */
  recurring?: boolean;
}) {
  const fieldId = useId();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [freq, setFreq] = useState<Freq>('ONCE');
  const [payDay, setPayDay] = useState('1');
  const [form, setForm] = useState({ date: today(), label: defaultLabel, amount: '', note: '' });

  const columns: ExportColumn<StorageEntry>[] = [
    { header: 'Date', value: (r) => shortDate(r.date) },
    { header: labelField, value: (r) => r.label ?? '' },
    { header: 'Amount', value: (r) => rupees(r.amount), excel: (r) => Number(r.amount), numFmt: '#,##0.00', align: 'right' },
    { header: 'Note', value: (r) => r.note ?? '' },
  ];

  const { data: rows = [], isLoading } = useQuery({
    queryKey: ['storage-maintenance', kind],
    queryFn: () => api<StorageEntry[]>(`/storage-maintenance?kind=${kind}`),
  });

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['storage-maintenance', kind] });
    qc.invalidateQueries({ queryKey: ['salary-recurrences'] });
    qc.invalidateQueries({ queryKey: ['husk-pnl'] });
    qc.invalidateQueries({ queryKey: ['profit-loss'] });
    qc.invalidateQueries({ queryKey: ['payments'] });
    qc.invalidateQueries({ queryKey: ['accounts'] });
    qc.invalidateQueries({ queryKey: ['journal-entries'] });
  };

  const createMutation = useMutation({
    mutationFn: (body: any) => api('/storage-maintenance', { method: 'POST', body }),
    onSuccess: () => {
      toast.success(`${title} recorded`);
      invalidate();
      setOpen(false);
      setForm({ date: today(), label: defaultLabel, amount: '', note: '' });
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, body }: { id: string; body: any }) => api(`/storage-maintenance/${id}`, { method: 'PUT', body }),
    onSuccess: () => {
      toast.success(`${title} updated`);
      invalidate();
      setOpen(false);
      setEditingId(null);
      setForm({ date: today(), label: defaultLabel, amount: '', note: '' });
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/storage-maintenance/${id}`, { method: 'DELETE' }),
    onSuccess: () => { toast.success('Entry deleted'); invalidate(); },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const createRecurrence = useMutation({
    mutationFn: (body: any) => api<SalaryRecurrence & { generated: number }>('/storage-maintenance/salary-recurrences', { method: 'POST', body }),
    onSuccess: (r) => {
      toast.success(
        r.generated > 0
          ? `Monthly salary set up - ${r.generated} past month${r.generated === 1 ? '' : 's'} back-filled`
          : 'Monthly salary set up',
      );
      invalidate();
      setOpen(false);
      setForm({ date: today(), label: defaultLabel, amount: '', note: '' });
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  function submit() {
    const amount = parseFloat(form.amount);
    if (!form.date || !Number.isFinite(amount) || amount <= 0) {
      toast.error('Enter a valid date and amount');
      return;
    }
    if (recurring && freq === 'MONTHLY' && !editingId) {
      const day = parseInt(payDay, 10);
      if (!form.label.trim()) { toast.error('Enter the employee name'); return; }
      if (!Number.isInteger(day) || day < 1 || day > 31) { toast.error('Pay day must be 1-31'); return; }
      createRecurrence.mutate({ employee: form.label.trim(), amount, payDay: day, startDate: form.date, note: form.note || null });
      return;
    }
    const body = { date: form.date, kind, label: form.label.trim() || null, amount, note: form.note || null };
    if (editingId) updateMutation.mutate({ id: editingId, body });
    else createMutation.mutate(body);
  }

  function openEdit(r: StorageEntry) {
    setEditingId(r.id);
    setForm({ date: r.date.slice(0, 10), label: r.label ?? defaultLabel, amount: String(Number(r.amount)), note: r.note ?? '' });
    setOpen(true);
  }

  function openCreate() {
    setEditingId(null);
    setFreq('ONCE');
    setPayDay('1');
    setForm({ date: today(), label: defaultLabel, amount: '', note: '' });
    setOpen(true);
  }

  const total = rows.reduce((s, r) => s + Number(r.amount), 0);
  const monthly = recurring && freq === 'MONTHLY' && !editingId;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Icon className="h-5 w-5 text-primary" />
          <h3 className="font-display text-base font-semibold tracking-tight">{title}</h3>
        </div>
        <div className="flex items-center gap-2">
          <ExportButtons filename={`Storage_${title.replace(/\s+/g, '_')}`} title={`Storage ${title}`} columns={columns} rows={rows} />
          <Button onClick={openCreate}><Plus className="h-4 w-4 mr-1.5" /> Record</Button>
        </div>
      </div>

      <StatCard label={`Total ${title.toLowerCase()}`} value={rupees(total)} icon={Icon} tone="amber" hint="to husk pool & P&L" className="max-w-xs" />

      {recurring && <MonthlySalaries onChanged={invalidate} />}

      <div className="rounded-lg border bg-card overflow-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Date</TableHead>
              <TableHead>{labelField}</TableHead>
              <TableHead className="text-right">Amount</TableHead>
              <TableHead>Note</TableHead>
              <TableHead className="text-center w-16">Action</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              <TableRow><TableCell colSpan={5} className="text-center py-8"><Loader2 className="h-6 w-6 animate-spin text-primary inline" /></TableCell></TableRow>
            ) : rows.length === 0 ? (
              <TableRow><TableCell colSpan={5} className="text-center text-muted-foreground py-8">No {title.toLowerCase()} recorded yet.</TableCell></TableRow>
            ) : rows.map((r) => (
              <TableRow key={r.id}>
                <TableCell>{shortDate(r.date)}</TableCell>
                <TableCell className="font-medium">
                  {r.label ?? '-'}
                  {r.recurrenceId && <Badge variant="soft" className="ml-2 align-middle"><Repeat className="h-3 w-3" /> Auto</Badge>}
                </TableCell>
                <TableCell className="text-right font-mono tabular-nums">{rupees(r.amount)}</TableCell>
                <TableCell className="text-muted-foreground">{r.note ?? '-'}</TableCell>
                <TableCell className="text-center">
                  <div className="flex items-center justify-center gap-1">
                    <Button aria-label="Edit" size="icon" variant="ghost" onClick={() => openEdit(r)}>
                      <Pencil className="h-4 w-4" />
                    </Button>
                    <Button aria-label="Delete" size="icon" variant="ghost" onClick={() => deleteMutation.mutate(r.id)} disabled={deleteMutation.isPending}>
                      <Trash2 className="h-4 w-4 text-destructive" />
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <Dialog open={open} onOpenChange={(o) => { setOpen(o); if (!o) setEditingId(null); }}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader><DialogTitle>{editingId ? 'Edit' : 'Record'} {title}</DialogTitle></DialogHeader>
          <div className="space-y-4 py-2">
            {recurring && !editingId && (
              <div className="space-y-1">
                <FieldCaption>Frequency</FieldCaption>
                <div>
                  <Segmented<Freq>
                    options={[{ label: 'One time', value: 'ONCE' }, { label: 'Every month (auto)', value: 'MONTHLY' }]}
                    value={freq}
                    onValueChange={setFreq}
                  />
                </div>
              </div>
            )}
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-field`}>{monthly ? 'First pay date' : 'Date'}</Label>
              <Input id={`${fieldId}-field`} type="date" value={form.date} onChange={(e) => setForm((f) => ({ ...f, date: e.target.value }))} />
              {monthly && (
                <p className="text-xs text-muted-foreground">
                  Posts automatically every month from this date. A past date back-fills every month up to today.
                </p>
              )}
            </div>
            {monthly && (
              <div className="space-y-1">
                <Label htmlFor={`${fieldId}-pay-day-of-month`}>Pay day of month</Label>
                <Input id={`${fieldId}-pay-day-of-month`} type="number" min={1} max={31} value={payDay} onChange={(e) => setPayDay(e.target.value)} />
              </div>
            )}
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-field-2`}>{labelField}</Label>
              <Input id={`${fieldId}-field-2`} type={labelType} placeholder={labelPlaceholder} value={form.label} onChange={(e) => setForm((f) => ({ ...f, label: e.target.value }))} />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-amount`}>Amount (₹)</Label>
              <Input id={`${fieldId}-amount`} type="number" step="0.01" value={form.amount} onChange={(e) => setForm((f) => ({ ...f, amount: e.target.value }))} placeholder="e.g. 12000" />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-note-optional`}>Note (optional)</Label>
              <Input id={`${fieldId}-note-optional`} value={form.note} onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
            <Button onClick={submit} disabled={createMutation.isPending || updateMutation.isPending || createRecurrence.isPending}>
              {(createMutation.isPending || updateMutation.isPending || createRecurrence.isPending) ? <Loader2 className="h-4 w-4 animate-spin" /> : monthly ? 'Start monthly' : 'Save'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** The auto-salaries: who is paid every month, how much, and pause / edit / stop. */
function MonthlySalaries({ onChanged }: { onChanged: () => void }) {
  const [editing, setEditing] = useState<SalaryRecurrence | null>(null);
  const [edit, setEdit] = useState({ employee: '', amount: '', payDay: '1' });

  const { data: recs = [] } = useQuery({
    queryKey: ['salary-recurrences'],
    queryFn: () => api<SalaryRecurrence[]>('/storage-maintenance/salary-recurrences'),
  });

  const patch = useMutation({
    mutationFn: ({ id, body }: { id: string; body: any }) =>
      api(`/storage-maintenance/salary-recurrences/${id}`, { method: 'PATCH', body }),
    onSuccess: () => { toast.success('Monthly salary updated'); onChanged(); setEditing(null); },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const stop = useMutation({
    mutationFn: (id: string) => api(`/storage-maintenance/salary-recurrences/${id}`, { method: 'DELETE' }),
    onSuccess: () => { toast.success('Monthly salary stopped'); onChanged(); },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  if (recs.length === 0) return null;

  function openEdit(r: SalaryRecurrence) {
    setEditing(r);
    setEdit({ employee: r.employee, amount: String(Number(r.amount)), payDay: String(r.payDay) });
  }

  function saveEdit() {
    if (!editing) return;
    const amount = parseFloat(edit.amount);
    const payDay = parseInt(edit.payDay, 10);
    if (!edit.employee.trim() || !Number.isFinite(amount) || amount <= 0 || !(payDay >= 1 && payDay <= 31)) {
      toast.error('Enter a name, a valid amount and a pay day of 1-31');
      return;
    }
    patch.mutate({ id: editing.id, body: { employee: edit.employee.trim(), amount, payDay } });
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 text-sm font-semibold">
        <Repeat className="h-4 w-4 text-primary" /> Monthly salaries (auto)
      </div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {recs.map((r) => (
          <div key={r.id} className="rounded-lg border bg-card p-4 space-y-2">
            <div className="flex items-start justify-between gap-2">
              <div>
                <div className="font-medium">{r.employee}</div>
                <div className="text-xs text-muted-foreground">{ordinal(r.payDay)} of every month</div>
              </div>
              <Badge variant={r.enabled ? 'success' : 'warning'}>{r.enabled ? 'Active' : 'Paused'}</Badge>
            </div>
            <div className="font-mono tabular-nums text-lg">{rupees(r.amount)}</div>
            <div className="text-xs text-muted-foreground">
              {r.enabled ? <>Next: {shortDate(nextPayDate(r).toISOString())}</> : 'No new months will post until resumed'}
            </div>
            <div className="flex items-center gap-1 pt-1">
              <Button size="sm" variant="ghost" onClick={() => openEdit(r)}><Pencil className="h-3.5 w-3.5 mr-1" /> Edit</Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={patch.isPending}
                onClick={() => patch.mutate({ id: r.id, body: { enabled: !r.enabled } })}
              >
                {r.enabled ? <><Pause className="h-3.5 w-3.5 mr-1" /> Pause</> : <><Play className="h-3.5 w-3.5 mr-1" /> Resume</>}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="text-destructive"
                disabled={stop.isPending}
                onClick={async () => {
                  if (await confirmDialog(`Stop the monthly salary for ${r.employee}? Salaries already posted are kept.`)) stop.mutate(r.id);
                }}
              >
                <Trash2 className="h-3.5 w-3.5 mr-1" /> Stop
              </Button>
            </div>
          </div>
        ))}
      </div>

      <Dialog open={!!editing} onOpenChange={(o) => { if (!o) setEditing(null); }}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader><DialogTitle>Edit monthly salary</DialogTitle></DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-1">
              <Label htmlFor="storage-maintenance-employee">Employee</Label>
              <Input id="storage-maintenance-employee" value={edit.employee} onChange={(e) => setEdit((f) => ({ ...f, employee: e.target.value }))} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="storage-maintenance-amount-2">Amount (₹)</Label>
              <Input id="storage-maintenance-amount-2" type="number" step="0.01" value={edit.amount} onChange={(e) => setEdit((f) => ({ ...f, amount: e.target.value }))} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="storage-maintenance-pay-day-of-month-2">Pay day of month</Label>
              <Input id="storage-maintenance-pay-day-of-month-2" type="number" min={1} max={31} value={edit.payDay} onChange={(e) => setEdit((f) => ({ ...f, payDay: e.target.value }))} />
            </div>
            <p className="text-xs text-muted-foreground">Applies to months posted from now on. Edit past months in the table below.</p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditing(null)}>Cancel</Button>
            <Button onClick={saveEdit} disabled={patch.isPending}>
              {patch.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Save'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

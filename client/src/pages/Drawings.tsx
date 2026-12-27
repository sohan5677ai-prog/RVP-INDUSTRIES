import { useId, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { HandCoins, Plus, Loader2, Trash2, Pencil } from 'lucide-react';
import { api } from '@/lib/api';
import { rupees, shortDate } from '@/lib/format';
import { PageHeader } from '@/components/PageHeader';
import { StatCard } from '@/components/StatCard';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ExportButtons } from '@/components/ExportButtons';
import type { ExportColumn } from '@/lib/export';

type Owner = 'SHABRI' | 'REDDY';

interface Drawing {
  id: string;
  date: string;
  owner: Owner;
  amount: string;
  note: string | null;
}

const today = () => new Date().toISOString().slice(0, 10);

const DRAWING_COLUMNS: ExportColumn<Drawing>[] = [
  { header: 'Date', value: (r) => shortDate(r.date) },
  { header: 'Amount', value: (r) => rupees(r.amount), excel: (r) => Number(r.amount), numFmt: '#,##0.00', align: 'right' },
  { header: 'Note', value: (r) => r.note ?? '' },
];

export default function Drawings({ embedded = false }: { embedded?: boolean } = {}) {
  return (
    <div className="space-y-7">
      {!embedded && (
        <PageHeader
          icon={HandCoins}
          title="Drawings"
          description="Owner drawings. Each drawing is deducted from the husk recovery pool."
        />
      )}
      <Tabs defaultValue="SHABRI">
        <TabsList>
          <TabsTrigger value="SHABRI">Shabri</TabsTrigger>
          <TabsTrigger value="REDDY">Reddy</TabsTrigger>
        </TabsList>
        <TabsContent value="SHABRI" className="mt-5">
          <OwnerPanel owner="SHABRI" />
        </TabsContent>
        <TabsContent value="REDDY" className="mt-5">
          <OwnerPanel owner="REDDY" />
        </TabsContent>
      </Tabs>
    </div>
  );
}

function OwnerPanel({ owner }: { owner: Owner }) {
  const fieldId = useId();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState({ date: today(), amount: '', note: '' });
  const label = owner === 'SHABRI' ? 'Shabri' : 'Reddy';

  const { data: rows = [], isLoading } = useQuery({
    queryKey: ['drawings', owner],
    queryFn: () => api<Drawing[]>(`/drawings?owner=${owner}`),
  });

  const createMutation = useMutation({
    mutationFn: (body: any) => api('/drawings', { method: 'POST', body }),
    onSuccess: () => {
      toast.success(`Drawing recorded for ${label}`);
      qc.invalidateQueries({ queryKey: ['drawings', owner] });
      qc.invalidateQueries({ queryKey: ['husk-pnl'] });
      qc.invalidateQueries({ queryKey: ['payments'] });
      qc.invalidateQueries({ queryKey: ['accounts'] });
      qc.invalidateQueries({ queryKey: ['journal-entries'] });
      setOpen(false);
      setForm({ date: today(), amount: '', note: '' });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, body }: { id: string; body: any }) => api(`/drawings/${id}`, { method: 'PUT', body }),
    onSuccess: () => {
      toast.success(`Drawing updated for ${label}`);
      qc.invalidateQueries({ queryKey: ['drawings', owner] });
      qc.invalidateQueries({ queryKey: ['husk-pnl'] });
      qc.invalidateQueries({ queryKey: ['payments'] });
      qc.invalidateQueries({ queryKey: ['accounts'] });
      qc.invalidateQueries({ queryKey: ['journal-entries'] });
      setOpen(false);
      setEditingId(null);
      setForm({ date: today(), amount: '', note: '' });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/drawings/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      toast.success('Drawing deleted');
      qc.invalidateQueries({ queryKey: ['drawings', owner] });
      qc.invalidateQueries({ queryKey: ['husk-pnl'] });
      qc.invalidateQueries({ queryKey: ['payments'] });
      qc.invalidateQueries({ queryKey: ['accounts'] });
      qc.invalidateQueries({ queryKey: ['journal-entries'] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  function submit() {
    const amount = parseFloat(form.amount);
    if (!form.date || !Number.isFinite(amount) || amount <= 0) {
      toast.error('Enter a valid date and amount');
      return;
    }
    const body = { date: form.date, owner, amount, note: form.note || null };
    if (editingId) updateMutation.mutate({ id: editingId, body });
    else createMutation.mutate(body);
  }

  function openEdit(r: Drawing) {
    setEditingId(r.id);
    setForm({ date: r.date.slice(0, 10), amount: String(Number(r.amount)), note: r.note ?? '' });
    setOpen(true);
  }

  function openCreate() {
    setEditingId(null);
    setForm({ date: today(), amount: '', note: '' });
    setOpen(true);
  }

  const total = rows.reduce((s, r) => s + Number(r.amount), 0);

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between gap-4">
        <StatCard label={`${label} - total drawings`} value={rupees(total)} icon={HandCoins} tone="amber" hint="to husk pool" className="flex-1 max-w-xs" />
        <div className="flex items-center gap-2">
          <ExportButtons filename={`Drawings_${label}`} title={`Drawings - ${label}`} columns={DRAWING_COLUMNS} rows={rows} />
          <Button onClick={openCreate}><Plus className="h-4 w-4 mr-1.5" /> Record</Button>
        </div>
      </div>

      <div className="rounded-lg border bg-card overflow-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Date</TableHead>
              <TableHead className="text-right">Amount</TableHead>
              <TableHead>Note</TableHead>
              <TableHead className="text-center">Action</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              <TableRow><TableCell colSpan={4} className="text-center py-8"><Loader2 className="h-6 w-6 animate-spin text-primary inline" /></TableCell></TableRow>
            ) : rows.length === 0 ? (
              <TableRow><TableCell colSpan={4} className="text-center text-muted-foreground py-8">No drawings recorded for {label}.</TableCell></TableRow>
            ) : rows.map((r) => (
              <TableRow key={r.id}>
                <TableCell>{shortDate(r.date)}</TableCell>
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
          <DialogHeader><DialogTitle>{editingId ? 'Edit' : 'Record'} Drawing - {label}</DialogTitle></DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-date`}>Date</Label>
              <Input id={`${fieldId}-date`} type="date" value={form.date} onChange={(e) => setForm((f) => ({ ...f, date: e.target.value }))} />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-amount`}>Amount (₹)</Label>
              <Input id={`${fieldId}-amount`} type="number" step="0.01" placeholder="e.g. 50000" value={form.amount} onChange={(e) => setForm((f) => ({ ...f, amount: e.target.value }))} />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-note-optional`}>Note (optional)</Label>
              <Input id={`${fieldId}-note-optional`} value={form.note} onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
            <Button onClick={submit} disabled={createMutation.isPending || updateMutation.isPending}>
              {(createMutation.isPending || updateMutation.isPending) ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Save'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

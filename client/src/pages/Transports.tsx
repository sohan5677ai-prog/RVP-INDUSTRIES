import { useRowKeys } from '@/lib/useRowKeys';
import { useState, useMemo } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Plus, Pencil, Trash2, Truck, Phone, MapPin, Building2, Wallet, X } from 'lucide-react';
import { api, getErrorMessage } from '@/lib/api';
import type { Transport } from '@/lib/types';
import { Button } from '@/components/ui/button';
import { PageHeader } from '@/components/PageHeader';
import { StatCard } from '@/components/StatCard';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useDebounce } from '@/lib/useDebounce';
import { usePagedRows } from '@/lib/usePagedRows';
import { PaginationBar } from '@/components/ui/pagination-bar';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog';
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { ExportButtons } from '@/components/ExportButtons';
import type { ExportColumn } from '@/lib/export';
import { rupees } from '@/lib/format';
import { WISH_CATEGORY_LABELS } from '@/lib/types';
import type { WishCategory } from '@/lib/types';
import { confirmDialog } from '@/lib/confirm';

const TRANSPORT_COLUMNS: ExportColumn<Transport>[] = [
  { header: 'Transport Name', value: (t) => t.name },
  { header: 'Code', value: (t) => t.code ?? '' },
  { header: 'Contact Person', value: (t) => t.contactPerson ?? '' },
  { header: 'Phone', value: (t) => t.phone ?? '' },
  {
    header: 'Community',
    value: (t) => (t.religion ? WISH_CATEGORY_LABELS[t.religion] : 'Not tagged'),
  },
  { header: 'City', value: (t) => t.city ?? '' },
  { header: 'State', value: (t) => t.state ?? '' },
  { header: 'GSTIN', value: (t) => t.gstin ?? '' },
  {
    header: 'Default Retention',
    value: (t) => rupees(t.defaultRetention),
    excel: (t) => Number(t.defaultRetention || 0),
    numFmt: '#,##0.00',
    align: 'right',
  },
  { header: 'Dispatches', value: (t) => t._count?.saleDispatches ?? 0 },
  { header: 'Status', value: (t) => (t.active ? 'Active' : 'Inactive') },
];

const transportSchema = z.object({
  name: z.string().min(1, 'Transport name is required').trim(),
  code: z.string().trim().optional(),
  phone: z.string().trim().optional(),
  phone2: z.string().trim().optional(),
  email: z.string().trim().optional(),
  contactPerson: z.string().trim().optional(),
  contactPerson2: z.string().trim().optional(),
  address: z.string().trim().optional(),
  city: z.string().trim().optional(),
  state: z.string().trim().optional(),
  pincode: z.string().trim().optional(),
  gstin: z.string().trim().optional(),
  defaultRetention: z.string().min(0).default('0'),
  /**
   * Mandatory lorry association fee per trip. Non-zero makes it compulsory:
   * every dispatch on this agency carries the deduction, and the freight-cost
   * form cannot save without it.
   */
  associationFeePerTrip: z.string().min(0).default('0'),
  payToOwner: z.boolean().default(false),
  notes: z.string().trim().optional(),
  religion: z.enum(['HINDU', 'MUSLIM', 'CHRISTIAN', 'OTHER', 'NONE']).default('NONE'),
  active: z.boolean().default(true),
});

type TransportForm = z.infer<typeof transportSchema>;

export default function Transports() {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Transport | null>(null);
  const [search, setSearch] = useState('');
  /**
   * The agreed trip rates, held outside the zod form.
   *
   * They are a table the user adds and removes rows from, which react-hook-form
   * would want a field array for; the form has no other repeating field, and the
   * rates are sent as their own key on the payload rather than validated field by
   * field. Kept as strings so a half-typed amount is not coerced to 0 mid-keystroke.
   */
  const [rateRows, setRateRows] = useState<
    {
      destination: string;
      flatAmount: string;
      amount30: string;
      perTonneBelow30: string;
      forTonnageKg: string;
    }[]
  >([]);
  const rateKeys = useRowKeys(rateRows.length);

  const { data: transports, isLoading } = useQuery({
    queryKey: ['transports'],
    queryFn: () => api<Transport[]>('/transports'),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const form = useForm<TransportForm>({
    resolver: zodResolver(transportSchema) as any,
    defaultValues: {
      name: '',
      code: '',
      phone: '',
      phone2: '',
      email: '',
      contactPerson: '',
      contactPerson2: '',
      address: '',
      city: '',
      state: '',
      pincode: '',
      gstin: '',
      defaultRetention: '0',
      associationFeePerTrip: '0',
      payToOwner: false,
      notes: '',
      religion: 'NONE',
      active: true,
    },
  });

  function openCreate() {
    setEditing(null);
    setRateRows([]);
    form.reset({
      name: '',
      code: '',
      phone: '',
      phone2: '',
      email: '',
      contactPerson: '',
      contactPerson2: '',
      address: '',
      city: '',
      state: '',
      pincode: '',
      gstin: '',
      defaultRetention: '0',
      associationFeePerTrip: '0',
      payToOwner: false,
      notes: '',
      religion: 'NONE',
      active: true,
    });
    setOpen(true);
  }

  function openEdit(t: Transport) {
    setEditing(t);
    setRateRows(
      (t.freightRates ?? []).map((r) => ({
        destination: r.destination,
        flatAmount: String(Number(r.flatAmount) || 0),
        amount30: r.amount30 == null ? '' : String(Number(r.amount30) || ''),
        perTonneBelow30:
          r.perTonneBelow30 == null ? '' : String(Number(r.perTonneBelow30) || ''),
        forTonnageKg: r.forTonnageKg == null ? '' : String(r.forTonnageKg),
      })),
    );
    form.reset({
      name: t.name,
      code: t.code ?? '',
      phone: t.phone ?? '',
      phone2: t.phone2 ?? '',
      email: t.email ?? '',
      contactPerson: t.contactPerson ?? '',
      contactPerson2: t.contactPerson2 ?? '',
      address: t.address ?? '',
      city: t.city ?? '',
      state: t.state ?? '',
      pincode: t.pincode ?? '',
      gstin: t.gstin ?? '',
      defaultRetention: String(Number(t.defaultRetention || 0)),
      associationFeePerTrip: String(Number(t.associationFeePerTrip || 0)),
      payToOwner: t.payToOwner ?? false,
      notes: t.notes ?? '',
      religion: t.religion ?? 'NONE',
      active: t.active,
    });
    setOpen(true);
  }

  const saveMutation = useMutation({
    mutationFn: (values: TransportForm) => {
      const payload = {
        ...values,
        defaultRetention: Number(values.defaultRetention) || 0,
        associationFeePerTrip: Number(values.associationFeePerTrip) || 0,
        religion: values.religion === 'NONE' ? null : values.religion,
        // The whole set, every save - a lane the user deleted has to disappear,
        // so the server replaces rather than merges. Blank and zero rows are
        // dropped here so a half-typed line never lands as a free trip.
        freightRates: rateRows
          .filter((r) => r.destination.trim() !== '' && Number(r.flatAmount) > 0)
          .map((r) => ({
            destination: r.destination.trim(),
            flatAmount: Number(r.flatAmount) || 0,
            amount30: r.amount30.trim() === '' ? null : Number(r.amount30) || null,
            perTonneBelow30:
              r.perTonneBelow30.trim() === '' ? null : Number(r.perTonneBelow30) || null,
            forTonnageKg: r.forTonnageKg.trim() === '' ? null : Number(r.forTonnageKg) || null,
          })),
      };
      return editing
        ? api<Transport>(`/transports/${editing.id}`, { method: 'PUT', body: payload })
        : api<Transport>('/transports', { method: 'POST', body: payload });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['transports'] });
      qc.invalidateQueries({ queryKey: ['wishes-recipients'] });
      toast.success(editing ? 'Transport updated successfully' : 'Transport created successfully');
      setOpen(false);
      form.reset();
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/transports/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['transports'] });
      toast.success('Transport deleted');
    },
    onError: (e: Error) => toast.error(getErrorMessage(e)),
  });

  const debouncedSearch = useDebounce(search, 200);

  const filteredTransports = useMemo(() => {
    if (!transports) return [];
    if (!debouncedSearch.trim()) return transports;
    const q = debouncedSearch.toLowerCase().trim();
    return transports.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        (t.code && t.code.toLowerCase().includes(q)) ||
        (t.phone && t.phone.toLowerCase().includes(q)) ||
        (t.city && t.city.toLowerCase().includes(q)) ||
        (t.gstin && t.gstin.toLowerCase().includes(q)) ||
        (t.contactPerson && t.contactPerson.toLowerCase().includes(q))
    );
  }, [transports, debouncedSearch]);

  const { page, setPage, pageSize, setPageSize, totalPages, total, pageRows: visibleTransports } = usePagedRows(filteredTransports, 25);

  const totalTransports = transports?.length ?? 0;
  const activeTransports = transports?.filter((t) => t.active).length ?? 0;
  const totalDispatches =
    transports?.reduce((sum, t) => sum + (t._count?.saleDispatches ?? 0), 0) ?? 0;

  return (
    <div className="space-y-6">
      <PageHeader
        icon={Truck}
        title="Transports"
        description="Manage transport agencies, default trip retention rates, and contact details."
        actions={
          <div className="flex items-center gap-2">
            <ExportButtons
              filename="Transports_Master"
              title="Transports Master Data"
              subtitle={`${filteredTransports.length} transport(s)`}
              columns={TRANSPORT_COLUMNS}
              rows={filteredTransports}
            />
            <Button onClick={openCreate} className="gap-2">
              <Plus className="h-4 w-4" /> Add Transport
            </Button>
          </div>
        }
      />

      {/* Stat Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <StatCard label="Total Transports" value={totalTransports} icon={Building2} tone="amber" />
        <StatCard label="Active Transports" value={activeTransports} icon={Truck} tone="forest" />
        <StatCard label="Total Dispatches" value={totalDispatches} icon={Wallet} tone="gold" />
      </div>

      {/* Search Bar */}
      <div className="flex items-center justify-between gap-4">
        <div className="max-w-sm flex-1">
          <Input
            placeholder="Search by name, code, phone, city, GSTIN..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
      </div>

      {/* Transports Table */}
      <div className="rounded-lg border bg-card overflow-x-auto shadow-sm">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Transport Name</TableHead>
              <TableHead>Contact & Phone</TableHead>
              <TableHead>Community</TableHead>
              <TableHead>City / State</TableHead>
              <TableHead>GSTIN / Transporter ID</TableHead>
              <TableHead className="text-right">Default Retention</TableHead>
              <TableHead className="text-center">Dispatches</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              <TableRow>
                <TableCell colSpan={9} className="text-center py-8 text-muted-foreground">
                  Loading transports...
                </TableCell>
              </TableRow>
            ) : visibleTransports.length === 0 ? (
              <TableRow>
                <TableCell colSpan={9} className="text-center py-8 text-muted-foreground">
                  No transports found. Click &quot;Add Transport&quot; to create one.
                </TableCell>
              </TableRow>
            ) : (
              visibleTransports.map((t) => (
                <TableRow key={t.id} className="hover:bg-muted/50">
                  <TableCell>
                    <div className="font-semibold text-foreground flex items-center gap-2">
                      {t.name}
                      {t.code && (
                        <Badge variant="outline" className="text-xs font-mono px-1.5 py-0">
                          {t.code}
                        </Badge>
                      )}
                    </div>
                    {t.notes && <p className="text-xs text-muted-foreground truncate max-w-xs">{t.notes}</p>}
                  </TableCell>
                  <TableCell>
                    {t.contactPerson && <div className="text-xs font-medium">{t.contactPerson}</div>}
                    {t.phone ? (
                      <div className="text-xs text-muted-foreground flex items-center gap-1 font-mono">
                        <Phone className="h-3 w-3" /> {t.phone}
                        {t.phone2 && <span>, {t.phone2}</span>}
                      </div>
                    ) : (
                      <span className="text-xs text-muted-foreground">-</span>
                    )}
                  </TableCell>
                  <TableCell>
                    {t.religion ? (
                      <Badge variant="soft">{WISH_CATEGORY_LABELS[t.religion]}</Badge>
                    ) : (
                      <Badge variant="outline">Not tagged</Badge>
                    )}
                  </TableCell>
                  <TableCell>
                    {t.city || t.state ? (
                      <div className="text-xs text-muted-foreground flex items-center gap-1">
                        <MapPin className="h-3 w-3 shrink-0" />
                        {[t.city, t.state].filter(Boolean).join(', ')}
                      </div>
                    ) : (
                      <span className="text-xs text-muted-foreground">-</span>
                    )}
                  </TableCell>
                  <TableCell>
                    {t.gstin ? (
                      <span className="text-xs font-mono">{t.gstin}</span>
                    ) : (
                      <span className="text-xs text-muted-foreground">-</span>
                    )}
                  </TableCell>
                  <TableCell className="text-right">
                    {t.defaultRetention != null ? (
                      <span className="text-xs font-semibold">{rupees(t.defaultRetention)}</span>
                    ) : (
                      <span className="text-xs text-muted-foreground">-</span>
                    )}
                  </TableCell>
                  <TableCell className="text-center">
                    <Badge variant="secondary" className="text-xs">
                      {t._count?.saleDispatches ?? 0}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    <Badge variant={t.active ? 'default' : 'outline'}>
                      {t.active ? 'Active' : 'Inactive'}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-right">
                    <div className="flex items-center justify-end gap-1">
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => openEdit(t)}
                        title="Edit transport"
                      >
                        <Pencil className="h-4 w-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="text-destructive hover:text-destructive"
                        onClick={async () => {
                          if (
                            await confirmDialog(
                              `Are you sure you want to delete ${t.name}?`
                            )
                          ) {
                            deleteMutation.mutate(t.id);
                          }
                        }}
                        title="Delete transport"
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
        <PaginationBar page={page} setPage={setPage} pageSize={pageSize} setPageSize={setPageSize} totalPages={totalPages} total={total} />
      </div>

      {/* Add / Edit Dialog */}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="w-[95vw] max-w-5xl sm:max-w-5xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{editing ? 'Edit Transport' : 'Add Transport'}</DialogTitle>
          </DialogHeader>
          <Form {...form}>
            <form onSubmit={form.handleSubmit((v) => saveMutation.mutate(v))} className="space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <FormField
                  control={form.control}
                  name="name"
                  render={({ field }) => (
                    <FormItem className="col-span-2">
                      <FormLabel>Transport Agency Name *</FormLabel>
                      <FormControl>
                        <Input {...field} placeholder="e.g. Surya Road Lines, VRL Logistics" />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <FormField
                  control={form.control}
                  name="code"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Short Code / Alias</FormLabel>
                      <FormControl>
                        <Input {...field} placeholder="e.g. SURYA, KNM, VRL" />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <FormField
                  control={form.control}
                  name="defaultRetention"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Default Retention (₹)</FormLabel>
                      <FormControl>
                        <Input {...field} type="number" step="1" placeholder="e.g. 3000" />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <FormField
                  control={form.control}
                  name="associationFeePerTrip"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Lorry association fee per trip (₹)</FormLabel>
                      <FormControl>
                        <Input {...field} type="number" step="1" placeholder="e.g. 300" />
                      </FormControl>
                      <FormDescription>
                        Anything above zero is compulsory. It is deducted on every dispatch of
                        this agency (₹200 below 30 tons, ₹300 for 30 tons and above) and cannot be taken off on the freight-cost form.
                      </FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </div>

              {/* ------------------------------------------- agreed trip rates */}
              <div className="rounded-xl border border-border/60 p-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-sm font-semibold">Agreed trip rates</div>
                    <p className="text-xs text-muted-foreground">
                      What one lorry to this destination is paid: a lump sum for a full
                      lorry, a lump sum for a 30 t one, and a rupees-per-tonne figure for a
                      part load under 30 t. The lump sums are never divided into, whatever
                      the kata weighs. Leave a lane out to keep settling it per tonne from
                      Settings, Freight Rates.
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      setRateRows((rows) => [
                        ...rows,
                        {
                          destination: '',
                          flatAmount: '',
                          amount30: '',
                          perTonneBelow30: '',
                          forTonnageKg: '35000',
                        },
                      ])
                    }
                  >
                    <Plus className="mr-1 h-3.5 w-3.5" /> Add lane
                  </Button>
                </div>

                {rateRows.length === 0 ? (
                  <p className="mt-3 text-xs text-muted-foreground">
                    No flat rates agreed with this agency.
                  </p>
                ) : (
                  <div className="mt-3 space-y-2 overflow-x-auto">
                    <div className="grid min-w-[680px] grid-cols-[minmax(200px,1fr)_130px_130px_120px_110px_36px] gap-2 px-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      <span>Destination</span>
                      <span>Full lorry ₹</span>
                      <span>30 t lorry ₹</span>
                      <span>₹/t under 30</span>
                      <span>Lorry size kg</span>
                      <span />
                    </div>
                    {rateRows.map((row, i) => (
                      <div
                        key={rateKeys.keys[i]}
                        className="grid min-w-[680px] grid-cols-[minmax(200px,1fr)_130px_130px_120px_110px_36px] items-center gap-2"
                      >
                        <Input
                          value={row.destination}
                          onChange={(e) =>
                            setRateRows((rows) =>
                              rows.map((r, j) => (j === i ? { ...r, destination: e.target.value } : r)),
                            )
                          }
                          placeholder="Destination, e.g. Ausa"
                        />
                        <Input
                          value={row.flatAmount}
                          onChange={(e) =>
                            setRateRows((rows) =>
                              rows.map((r, j) => (j === i ? { ...r, flatAmount: e.target.value } : r)),
                            )
                          }
                          type="number"
                          step="1"
                          placeholder="35 t, e.g. 63000"
                        />
                        <Input
                          value={row.amount30}
                          onChange={(e) =>
                            setRateRows((rows) =>
                              rows.map((r, j) => (j === i ? { ...r, amount30: e.target.value } : r)),
                            )
                          }
                          type="number"
                          step="1"
                          placeholder="30 t, e.g. 54000"
                        />
                        <Input
                          value={row.perTonneBelow30}
                          onChange={(e) =>
                            setRateRows((rows) =>
                              rows.map((r, j) =>
                                j === i ? { ...r, perTonneBelow30: e.target.value } : r,
                              ),
                            )
                          }
                          type="number"
                          step="1"
                          placeholder="₹/t under 30"
                        />
                        <Input
                          value={row.forTonnageKg}
                          onChange={(e) =>
                            setRateRows((rows) =>
                              rows.map((r, j) => (j === i ? { ...r, forTonnageKg: e.target.value } : r)),
                            )
                          }
                          type="number"
                          step="500"
                          placeholder="kg"
                        />
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          onClick={() => {
                            rateKeys.remove(i);
                            setRateRows((rows) => rows.filter((_, j) => j !== i));
                          }}
                          aria-label="Remove this lane"
                        >
                          <X className="h-4 w-4" />
                        </Button>
                      </div>
                    ))}
                    <p className="text-xs text-muted-foreground">
                      A lorry of 34 t or more is paid the full-lorry figure, 30 t to 34 t the
                      30 t figure, and anything under 30 t its weight times the per-tonne
                      figure. The tonnage box is the lorry size the top rate was agreed for -
                      recorded, never divided into.
                    </p>
                  </div>
                )}
              </div>

              <div className="grid grid-cols-2 gap-3">
                <FormField
                  control={form.control}
                  name="contactPerson"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Contact Person (Phone 1)</FormLabel>
                      <FormControl>
                        <Input {...field} placeholder="e.g. Jagan" />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <FormField
                  control={form.control}
                  name="contactPerson2"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Second Contact (Phone 2)</FormLabel>
                      <FormControl>
                        <Input {...field} placeholder="e.g. Manish Shah (Owner)" />
                      </FormControl>
                      <p className="text-xs text-muted-foreground">
                        Both numbers get every WhatsApp message about this agency.
                      </p>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <FormField
                  control={form.control}
                  name="religion"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Community (for Wishes)</FormLabel>
                      <Select
                        value={field.value || 'NONE'}
                        onValueChange={(v) => field.onChange(v as WishCategory | 'NONE')}
                      >
                        <FormControl>
                          <SelectTrigger>
                            <SelectValue placeholder="Select community" />
                          </SelectTrigger>
                        </FormControl>
                        <SelectContent>
                          <SelectItem value="NONE">Not tagged (Everyone only)</SelectItem>
                          <SelectItem value="HINDU">Hindu</SelectItem>
                          <SelectItem value="MUSLIM">Muslim</SelectItem>
                          <SelectItem value="CHRISTIAN">Christian</SelectItem>
                          <SelectItem value="OTHER">Other</SelectItem>
                        </SelectContent>
                      </Select>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <FormField
                  control={form.control}
                  name="phone"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Phone Number</FormLabel>
                      <FormControl>
                        <Input {...field} placeholder="e.g. 9440216173" />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <FormField
                  control={form.control}
                  name="phone2"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Secondary Phone</FormLabel>
                      <FormControl>
                        <Input {...field} placeholder="Optional" />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </div>

                <FormField
                  control={form.control}
                  name="email"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Email Address</FormLabel>
                      <FormControl>
                        <Input {...field} type="email" placeholder="Optional" />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

              <FormField
                control={form.control}
                name="gstin"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>GSTIN / Transporter ID</FormLabel>
                    <FormControl>
                      <Input {...field} placeholder="e.g. 37AACBS0915N1ZP" />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />

              <div className="grid grid-cols-3 gap-3">
                <FormField
                  control={form.control}
                  name="city"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>City</FormLabel>
                      <FormControl>
                        <Input {...field} placeholder="e.g. Punganur" />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <FormField
                  control={form.control}
                  name="state"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>State</FormLabel>
                      <FormControl>
                        <Input {...field} placeholder="e.g. Andhra Pradesh" />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <FormField
                  control={form.control}
                  name="pincode"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Pincode</FormLabel>
                      <FormControl>
                        <Input {...field} placeholder="e.g. 517247" />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </div>

              <FormField
                control={form.control}
                name="address"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Full Address</FormLabel>
                    <FormControl>
                      <Input {...field} placeholder="Premises / Street address" />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />

              <FormField
                control={form.control}
                name="notes"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Notes / Remarks</FormLabel>
                    <FormControl>
                      <Input {...field} placeholder="Optional notes" />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />

              <div className="flex items-start gap-2 pt-2">
                <input
                  type="checkbox"
                  id="pay-owner-toggle"
                  checked={form.watch('payToOwner')}
                  onChange={(e) => form.setValue('payToOwner', e.target.checked)}
                  className="rounded border-border text-primary focus:ring-primary h-4 w-4 mt-0.5"
                />
                <Label htmlFor="pay-owner-toggle" className="text-sm font-medium cursor-pointer leading-snug">
                  Single owner - pay &amp; message the owner
                  <span className="block text-xs font-normal text-muted-foreground">
                    Every lorry belongs to one owner: freight receipts go to the phone above instead of the
                    driver, and the agency gets its own ledger in the Transport Report.
                  </span>
                </Label>
              </div>

              <div className="flex items-center gap-2 pt-2">
                <input
                  type="checkbox"
                  id="active-toggle"
                  checked={form.watch('active')}
                  onChange={(e) => form.setValue('active', e.target.checked)}
                  className="rounded border-border text-primary focus:ring-primary h-4 w-4"
                />
                <Label htmlFor="active-toggle" className="text-sm font-medium cursor-pointer">
                  Active (available in dispatch dropdowns and reports)
                </Label>
              </div>

              <DialogFooter className="pt-4">
                <Button type="button" variant="outline" onClick={() => setOpen(false)}>
                  Cancel
                </Button>
                <Button type="submit" disabled={saveMutation.isPending}>
                  {saveMutation.isPending ? 'Saving...' : editing ? 'Save Changes' : 'Create Transport'}
                </Button>
              </DialogFooter>
            </form>
          </Form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

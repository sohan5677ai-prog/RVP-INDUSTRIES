import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api, getErrorMessage } from '@/lib/api';
import { NativeSelect } from '@/components/ui/native-select';

/**
 * What a 2B invoice with no ERP purchase is. The 3B already claims it from
 * 2B; the tag just says why it isn't a Stock In. BLOCKED (Sec 17(5)) is taken
 * out of the 3B claim and listed for table 4(B)(1).
 */
export type Gstr2bTagCategory = 'CAPITAL_GOODS' | 'EXPENSE' | 'BLOCKED' | 'TRADE';
export type Gstr2bTag = { category: Gstr2bTagCategory | string; note: string | null; taggedBy: string | null; updatedAt: string };

export const TAG_OPTIONS: { value: Gstr2bTagCategory; label: string; hint: string }[] = [
  { value: 'CAPITAL_GOODS', label: 'Machinery / capital goods', hint: 'Claimed in full. Book as a fixed asset in Tally, at cost without GST.' },
  { value: 'EXPENSE', label: 'Expense / services', hint: 'Flights, CA fees, phone, repairs, stationery... Claimed through 3B.' },
  { value: 'BLOCKED', label: 'Blocked 17(5): don’t claim', hint: 'Food, cabs, cars, gifts, personal, building works. Taken out of the 3B claim; reverse in table 4(B)(1).' },
  { value: 'TRADE', label: 'Seed bill: enter Stock In', hint: 'A real purchase missing from the ERP. Stays on the to-do list.' },
];

export const TAG_TONE: Record<string, string> = {
  CAPITAL_GOODS: 'border-sky-300 bg-sky-50 text-sky-800 dark:bg-sky-950/40 dark:text-sky-300',
  EXPENSE: 'border-violet-300 bg-violet-50 text-violet-800 dark:bg-violet-950/40 dark:text-violet-300',
  BLOCKED: 'border-rose-300 bg-rose-50 text-rose-800 dark:bg-rose-950/40 dark:text-rose-300',
  TRADE: 'border-amber-300 bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300',
};

export function Gstr2bTagPicker({
  supplierGstin,
  invoiceNumber,
  tag,
  className = '',
}: {
  supplierGstin: string;
  invoiceNumber: string;
  tag: Gstr2bTag | null | undefined;
  className?: string;
}) {
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: (category: string | null) => api('/gst-hub/tag', { method: 'PUT', body: { supplierGstin, invoiceNumber, category } }),
    onSuccess: (_r, category) => {
      toast.success(category ? `Tagged ${invoiceNumber}: ${TAG_OPTIONS.find((o) => o.value === category)?.label}` : `Tag removed from ${invoiceNumber}`);
      void qc.invalidateQueries({ queryKey: ['gst-hub'] });
      void qc.invalidateQueries({ queryKey: ['gstr2b-reconciliation'] });
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  const current = tag?.category ?? '';
  const hint = TAG_OPTIONS.find((o) => o.value === current)?.hint;
  return (
    <NativeSelect
      aria-label={`What is invoice ${invoiceNumber}?`}
      title={hint ?? 'Say what this bill is: it then stops showing as missing from the books'}
      value={current}
      disabled={save.isPending}
      onChange={(e) => save.mutate(e.target.value || null)}
      className={`h-7 max-w-[13rem] rounded-md border px-1.5 text-xs ${current ? TAG_TONE[current] ?? '' : 'bg-background text-muted-foreground'} ${className}`}
    >
      <option value="">Tag: what is this bill?</option>
      {TAG_OPTIONS.map((o) => (
        <option key={o.value} value={o.value}>{o.label}</option>
      ))}
    </NativeSelect>
  );
}

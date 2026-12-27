import { useRowKeys } from '@/lib/useRowKeys';
import { useRef } from 'react';
import { ArrowDown, ArrowUp, Plus, RotateCcw, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';
import { Textarea } from '@/components/ui/textarea';

export interface ContractClause {
  title: string;
  body: string;
}

export interface ContractSchedule {
  commodity: string;
  weighment: string;
  gst: string;
  brokerage: string;
  jurisdiction: string;
}

export interface TermsTemplate {
  terms: ContractClause[];
  schedule: ContractSchedule;
  isHouseTemplate: boolean;
  standard: { terms: ContractClause[]; schedule: ContractSchedule };
  placeholders: { key: string; meaning: string }[];
}

const SCHEDULE_FIELDS: { key: keyof ContractSchedule; label: string }[] = [
  { key: 'commodity', label: 'Commodity' },
  { key: 'weighment', label: 'Weighment' },
  { key: 'gst', label: 'GST' },
  { key: 'brokerage', label: 'Brokerage' },
  { key: 'jurisdiction', label: 'Courts (jurisdiction)' },
];

const textareaCls =
  'w-full rounded-xl border border-input bg-transparent px-3 py-2 text-sm leading-relaxed shadow-xs outline-none '
  + 'focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 resize-y';

/** Schedule wording: the one-line entries printed in the contract's commercial table. */
export function ScheduleEditor({
  schedule, onChange,
}: { schedule: ContractSchedule; onChange: (s: ContractSchedule) => void }) {
  return (
    <div className="space-y-3">
      {SCHEDULE_FIELDS.map((f) => (
        <div key={f.key} className="space-y-1.5">
          <Label htmlFor={`sch-${f.key}`}>{f.label}</Label>
          <Input id={`sch-${f.key}`} value={schedule[f.key]} onChange={(e) => onChange({ ...schedule, [f.key]: e.target.value })} />
        </div>
      ))}
      <p className="text-xs text-muted-foreground">
        Quantity, rate, price basis, value, advance, held-back amount and deadline come from the Deal tab and are printed automatically.
      </p>
    </div>
  );
}

/**
 * Numbered clause list: edit, add, delete, reorder. Placeholder chips insert at
 * the cursor of the clause last focused, so wording can follow the figures.
 */
export function TermsEditor({
  terms, onChange, placeholders, onResetStandard, onUseHouse, hasHouse,
}: {
  terms: ContractClause[];
  onChange: (t: ContractClause[]) => void;
  placeholders: { key: string; meaning: string }[];
  onResetStandard: () => void;
  onUseHouse?: () => void;
  hasHouse?: boolean;
}) {
  const refs = useRef<Record<number, HTMLTextAreaElement | null>>({});
  const lastFocused = useRef<number>(-1);
  const rowKeys = useRowKeys(terms.length);

  const set = (i: number, patch: Partial<ContractClause>) =>
    onChange(terms.map((t, j) => (j === i ? { ...t, ...patch } : t)));
  const move = (i: number, d: -1 | 1) => {
    const j = i + d;
    if (j < 0 || j >= terms.length) return;
    const next = [...terms];
    [next[i], next[j]] = [next[j], next[i]];
    rowKeys.move(i, j);
    onChange(next);
  };
  const remove = (i: number) => {
    rowKeys.remove(i);
    onChange(terms.filter((_, j) => j !== i));
  };
  const add = () => {
    onChange([...terms, { title: 'New clause', body: '' }]);
    setTimeout(() => refs.current[terms.length]?.focus(), 0);
  };
  const insert = (key: string) => {
    const i = lastFocused.current;
    const el = i >= 0 ? refs.current[i] : null;
    if (!el || !terms[i]) return;
    const token = `{${key}}`;
    const start = el.selectionStart ?? terms[i].body.length;
    const end = el.selectionEnd ?? start;
    const body = terms[i].body.slice(0, start) + token + terms[i].body.slice(end);
    set(i, { body });
    setTimeout(() => {
      el.focus();
      el.setSelectionRange(start + token.length, start + token.length);
    }, 0);
  };

  return (
    <div className="space-y-4">
      <div className="rounded-xl bg-muted/40 p-3">
        <div className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          Insert a figure (click inside a clause first)
        </div>
        <div className="flex flex-wrap gap-1.5">
          {placeholders.map((p) => (
            <button
              key={p.key}
              type="button"
              title={p.meaning}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => insert(p.key)}
              className="rounded-md border border-border bg-card px-2 py-0.5 font-mono text-xs text-primary hover:bg-primary/10"
            >
              {`{${p.key}}`}
            </button>
          ))}
        </div>
      </div>

      <ol className="space-y-3">
        {terms.map((t, i) => (
          <li key={rowKeys.keys[i]} className="glass rounded-xl p-3">
            <div className="flex items-center gap-2">
              <span className="w-6 shrink-0 font-mono text-sm font-bold text-primary">{i + 1}.</span>
              <Input aria-label={`Clause ${i + 1} title`} value={t.title} onChange={(e) => set(i, { title: e.target.value })} className="h-8 font-semibold" />
              <div className="flex shrink-0 items-center">
                <Button type="button" size="icon" variant="ghost" className="h-8 w-8" aria-label="Move up" disabled={i === 0} onClick={() => move(i, -1)}>
                  <ArrowUp className="h-4 w-4" />
                </Button>
                <Button type="button" size="icon" variant="ghost" className="h-8 w-8" aria-label="Move down" disabled={i === terms.length - 1} onClick={() => move(i, 1)}>
                  <ArrowDown className="h-4 w-4" />
                </Button>
                <Button type="button" size="icon" variant="ghost" className="h-8 w-8 text-destructive" aria-label="Delete clause" disabled={terms.length <= 1} onClick={() => remove(i)}>
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
            </div>
            <Textarea
              ref={(el) => { refs.current[i] = el; }}
              aria-label={`Clause ${i + 1} text`}
              rows={Math.min(8, Math.max(3, Math.ceil(t.body.length / 95)))}
              value={t.body}
              onFocus={() => { lastFocused.current = i; }}
              onChange={(e) => set(i, { body: e.target.value })}
              className={cn(textareaCls, 'mt-2')}
            />
          </li>
        ))}
      </ol>

      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" onClick={add}><Plus className="h-4 w-4" /> Add clause</Button>
        {hasHouse && onUseHouse && (
          <Button type="button" variant="ghost" size="sm" onClick={onUseHouse}><RotateCcw className="h-4 w-4" /> Use my saved template</Button>
        )}
        <Button type="button" variant="ghost" size="sm" onClick={onResetStandard}><RotateCcw className="h-4 w-4" /> Reset to standard terms</Button>
      </div>
    </div>
  );
}

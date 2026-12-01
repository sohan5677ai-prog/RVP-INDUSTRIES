import { useQuery } from '@tanstack/react-query';
import { ClipboardCheck } from 'lucide-react';
import { api } from '@/lib/api';

/**
 * One line under the supplier box on the PO form: that party's quality record
 * from inspected lorries (Quality Inspections). Only a hint - never blocks the
 * save. Silent until the party has at least one scored lorry.
 */

interface Summary {
  lorries: number; avgScore: number; grade: string; damagedPct: number | null; wetPct: number | null;
  recentGrades: string[]; trend: number | null;
}

const TONE: Record<string, string> = {
  A: 'text-emerald-700 dark:text-emerald-400',
  B: 'text-lime-700 dark:text-lime-400',
  C: 'text-amber-700 dark:text-amber-400',
  D: 'text-red-700 dark:text-red-400',
};

export function QualityHint({ partyId }: { partyId: string | null | undefined }) {
  const { data } = useQuery({
    queryKey: ['quality-suppliers', partyId],
    queryFn: () => api<Summary | null>(`/quality-inspections/suppliers/${partyId}`),
    enabled: !!partyId,
    staleTime: 5 * 60_000,
  });
  if (!partyId || !data) return null;

  const bits = [
    `avg grade ${data.grade} (${data.avgScore}/100) over ${data.lorries} ${data.lorries === 1 ? 'lorry' : 'lorries'}`,
    data.damagedPct !== null ? `${data.damagedPct}% damaged, ${data.wetPct ?? 0}% wet bags` : null,
    data.recentGrades.length > 1 ? `last: ${data.recentGrades.join(' ')}` : null,
    data.trend !== null && data.trend !== 0 ? (data.trend > 0 ? `improving +${data.trend}` : `slipping ${data.trend}`) : null,
  ].filter(Boolean);

  return (
    <p className={`mt-1 flex items-start gap-1.5 text-xs ${TONE[data.grade] ?? 'text-muted-foreground'}`}>
      <ClipboardCheck className="mt-px h-3.5 w-3.5 shrink-0" />
      <span>Quality: {bits.join(' · ')}</span>
    </p>
  );
}

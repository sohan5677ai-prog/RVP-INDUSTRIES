import { AlertTriangle, CheckCircle2, Loader2, RefreshCw, Sparkles } from 'lucide-react';
import { Button } from '@/components/ui/button';

/**
 * Gemini pre-check panel inside the review dialog. Shows the model's own
 * rating per parameter next to the current one, the plate it read, visible
 * damaged/wet bags, and flags (gap of 2+, plate mismatch, unusable photos).
 * Advisory only: "Use" copies a suggestion into the owner's ratings on screen;
 * nothing is saved until the owner saves or approves.
 */

export interface AiRating { key: string; rating: number | null; reason: string }
export type AiFlag =
  | { type: 'RATING_GAP'; key: string; inspector: number; ai: number; reason: string }
  | { type: 'PLATE_MISMATCH'; photo: string; expected: string }
  | { type: 'PHOTO_PROBLEM'; detail: string };
export interface AiAssessment {
  ratings: AiRating[]; plateText: string | null; damagedBagsVisible: number | null; wetBagsVisible: number | null;
  issues: string[]; photoProblems: string | null; summary: string; confidence: 'LOW' | 'MEDIUM' | 'HIGH';
  photosUsed: number; model: string; flags: AiFlag[];
}

const CONF_CLS = { HIGH: 'bg-emerald-100 text-emerald-800', MEDIUM: 'bg-amber-100 text-amber-800', LOW: 'bg-slate-200 text-slate-700' } as const;

export function QualityAiPanel({
  assessment, assessedAt, error, parameters, ratings, locked, rerunning, canRun, onUse, onRerun,
}: {
  assessment: AiAssessment | null;
  assessedAt: string | null;
  error: string | null;
  parameters: Array<{ key: string; label: string; active: boolean }>;
  ratings: Record<string, number>;
  locked: boolean;
  rerunning: boolean;
  canRun: boolean;
  onUse: (key: string, value: number) => void;
  onRerun: () => void;
}) {
  const label = (k: string) => parameters.find((p) => p.key === k)?.label ?? k;
  const when = assessedAt ? new Date(assessedAt).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : null;
  const gaps = new Set((assessment?.flags ?? []).filter((f) => f.type === 'RATING_GAP').map((f) => (f as { key: string }).key));
  const plateFlag = assessment?.flags.find((f) => f.type === 'PLATE_MISMATCH') as Extract<AiFlag, { type: 'PLATE_MISMATCH' }> | undefined;
  const photoFlag = assessment?.flags.find((f) => f.type === 'PHOTO_PROBLEM') as Extract<AiFlag, { type: 'PHOTO_PROBLEM' }> | undefined;

  return (
    <section className="space-y-3 rounded-lg border border-violet-200 bg-violet-50/40 p-3 dark:border-violet-900 dark:bg-violet-950/20">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold">
          <Sparkles className="h-4 w-4 text-violet-600" /> AI check
          {assessment && <span className={`rounded px-1.5 py-0.5 text-xs font-semibold ${CONF_CLS[assessment.confidence]}`}>{assessment.confidence} confidence</span>}
          {when && <span className="text-xs font-normal text-muted-foreground">· {when} · {assessment?.photosUsed ?? 0} photos</span>}
        </h3>
        <Button size="sm" variant="outline" disabled={rerunning || !canRun} onClick={onRerun}>
          {rerunning ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-1.5 h-4 w-4" />}
          {assessment ? 'Run again' : 'Run check'}
        </Button>
      </div>

      {error && <p className="text-sm text-red-700 dark:text-red-400">{error}</p>}
      {!assessment && !error && (
        <p className="text-sm text-muted-foreground">{canRun ? 'Not checked yet - it runs by itself a few seconds after the inspector submits.' : 'Runs after the inspector submits.'}</p>
      )}

      {assessment && (
        <>
          {plateFlag && (
            <p className="flex items-start gap-1.5 rounded-md bg-red-100 px-2 py-1.5 text-sm text-red-900 dark:bg-red-950/40 dark:text-red-200">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>Number plate in the photo reads <b>{plateFlag.photo}</b> but this lorry is <b>{plateFlag.expected}</b>.</span>
            </p>
          )}
          {!plateFlag && assessment.plateText && (
            <p className="flex items-center gap-1.5 text-sm text-emerald-700 dark:text-emerald-400">
              <CheckCircle2 className="h-4 w-4" /> <span>Plate matches ({assessment.plateText})</span>
            </p>
          )}
          {photoFlag && (
            <p className="flex items-start gap-1.5 rounded-md bg-amber-100 px-2 py-1.5 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> <span>{photoFlag.detail}</span>
            </p>
          )}
          {assessment.summary && <p className="text-sm">{assessment.summary}</p>}

          <div className="space-y-1">
            {assessment.ratings.map((r) => {
              const current = ratings[r.key];
              const gap = gaps.has(r.key);
              return (
                <div key={r.key} className={`flex flex-wrap items-start gap-x-3 gap-y-0.5 rounded px-1.5 py-1 text-sm ${gap ? 'bg-amber-100/70 dark:bg-amber-950/30' : ''}`}>
                  <span className="w-40 shrink-0 font-medium">{label(r.key)}</span>
                  <span className="w-32 shrink-0 tabular-nums">
                    AI {r.rating === null ? '–' : `${r.rating}%`} · now {current === undefined ? '–' : `${current}%`}{gap && <AlertTriangle className="ml-1 inline h-3.5 w-3.5 text-amber-600" />}
                  </span>
                  <span className="min-w-0 flex-1 text-xs text-muted-foreground">{r.reason}</span>
                  {r.rating !== null && r.rating !== current && !locked && (
                    <Button type="button" variant="link" size="inline" className="text-xs font-medium text-violet-700 dark:text-violet-400" onClick={() => onUse(r.key, r.rating!)}>Use {r.rating}%</Button>
                  )}
                </div>
              );
            })}
          </div>

          {(assessment.damagedBagsVisible !== null || assessment.wetBagsVisible !== null) && (
            <p className="text-xs text-muted-foreground">
              Visible in photos (a minimum, not the whole lorry): {assessment.damagedBagsVisible ?? '–'} bags with damage or holes.
            </p>
          )}
          {assessment.issues.length > 0 && (
            <ul className="list-disc pl-5 text-xs text-muted-foreground">
              {assessment.issues.map((i, k) => <li key={k}>{i}</li>)}
            </ul>
          )}
          <p className="text-xs text-muted-foreground">Suggestions only - ratings change only when you save or approve.</p>
        </>
      )}
    </section>
  );
}

import { usePageTitle } from '@/lib/usePageTitle';
import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { CircleAlert, Download, Loader2, Play, X } from 'lucide-react';
import { API_BASE } from '@/lib/apiBase';

/**
 * The party's read-only quality report (/qr/:token), opened from the WhatsApp
 * "View photos & videos" button. No login: the 30-day link is the access.
 * Shows only what the owner approved for the party.
 */

interface Media { id: string; kind: 'PHOTO' | 'VIDEO'; slot: string; thumbUrl: string | null; url: string | null; durationSec: number | null }
interface Report {
  companyName: string; partyName: string; lorryNumber: string; poNumber: string | null; inspectedAt: string;
  grade: string | null; score: number | null; ratings: Array<{ label: string; value: number; higherIsBetter?: boolean }>;
  totalBags: number | null; damagedBags: number | null; wetBags: number | null;
  deductionKg: number | null; deductionAmount: number | null; remarks: string | null;
  cardUrl: string | null; slots: Array<{ key: string; label: string }>; media: Media[]; expiresAt: string;
}

const GRADE_BG: Record<string, string> = { A: 'bg-emerald-600', B: 'bg-lime-600', C: 'bg-amber-500', D: 'bg-red-600' };
/** Ratings are 0-100 %, higher is better; colour banded like the grade. */
const barColor = (v: number) => (v >= 85 ? '#059669' : v >= 70 ? '#65a30d' : v >= 50 ? '#d97706' : v >= 30 ? '#ea580c' : '#dc2626');

function deduction(r: Report): string {
  const kg = r.deductionKg ? `${r.deductionKg.toLocaleString('en-IN')} kg` : '';
  const rs = r.deductionAmount ? `₹${Math.round(r.deductionAmount).toLocaleString('en-IN')}` : '';
  if (kg && rs) return `${kg} (${rs})`;
  return kg || rs || 'None';
}

export default function QualityReport() {
  usePageTitle('Quality report');
  const { token = '' } = useParams();
  const [data, setData] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [viewer, setViewer] = useState<Media | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`${API_BASE}/public/quality-report/${encodeURIComponent(token)}`);
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body?.error || body?.message || 'This link is not valid.');
        if (!cancelled) setData(body as Report);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : 'Could not open the report.');
      }
    })();
    return () => { cancelled = true; };
  }, [token]);

  const shell = (children: React.ReactNode) => (
    <div className="min-h-screen bg-slate-100 text-slate-900">
      <div className="mx-auto max-w-3xl px-4 py-6">{children}</div>
    </div>
  );

  if (error) {
    return shell(
      <div className="mt-16 rounded-2xl bg-white p-8 text-center shadow-sm">
        <CircleAlert className="mx-auto mb-3 h-10 w-10 text-red-500" />
        <p className="text-lg font-semibold">{error}</p>
      </div>,
    );
  }
  if (!data) {
    return shell(
      <div className="mt-24 flex flex-col items-center gap-3 text-slate-600">
        <Loader2 className="h-8 w-8 animate-spin" />
        <p>Opening the quality report… (can take up to a minute)</p>
      </div>,
    );
  }

  const slotLabel = (k: string) => data.slots.find((s) => s.key === k)?.label ?? k;
  const when = new Date(data.inspectedAt).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
  const photos = data.media.filter((m) => m.kind === 'PHOTO');
  const videos = data.media.filter((m) => m.kind === 'VIDEO');

  return shell(
    <>
      <header className="overflow-hidden rounded-2xl bg-slate-900 p-5 text-white shadow-sm">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <p className="text-sm font-semibold uppercase tracking-widest text-amber-400">Black seed quality report</p>
            <h1 className="mt-1 text-2xl font-bold">{data.companyName}</h1>
            <p className="mt-2 text-sm text-slate-300">
              {data.partyName} · Lorry <b className="text-white">{data.lorryNumber}</b>{data.poNumber ? ` · PO ${data.poNumber}` : ''}
            </p>
            <p className="text-sm text-slate-400">Unloaded {when} IST</p>
          </div>
          <div className="flex shrink-0 flex-col items-center">
            <div className={`flex h-20 w-20 items-center justify-center rounded-full text-4xl font-black ${GRADE_BG[data.grade ?? ''] ?? 'bg-slate-600'}`}>
              {data.grade ?? '-'}
            </div>
            {data.score !== null && <p className="mt-1 text-sm font-semibold text-slate-300">{data.score}/100</p>}
          </div>
        </div>
      </header>

      <section className="mt-4 grid grid-cols-2 gap-3">
        {[
          ['Bags with damage / holes', data.damagedBags ?? 0, (data.damagedBags ?? 0) > 0 ? 'text-red-600' : ''],
          ['Deduction', deduction(data), ''],
        ].map(([label, value, cls]) => (
          <div key={String(label)} className="rounded-2xl bg-white p-4 shadow-sm">
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">{label}</p>
            <p className={`mt-1 text-xl font-bold ${cls}`}>{value}</p>
          </div>
        ))}
      </section>

      {data.ratings.length > 0 && (
        <section className="mt-4 rounded-2xl bg-white p-4 shadow-sm">
          <h2 className="mb-3 font-semibold">Ratings</h2>
          <div className="space-y-2.5">
            {data.ratings.map((r) => (
              <div key={r.label} className="flex items-center gap-3">
                <span className="w-40 shrink-0 text-sm">
                  {r.label}
                  <span className="block text-xs text-slate-500">{r.higherIsBetter === false ? 'lower is better' : 'higher is better'}</span>
                </span>
                <span className="h-3 flex-1 overflow-hidden rounded-full bg-slate-200">
                  <span className="block h-full rounded-full" style={{ width: `${r.value}%`, backgroundColor: barColor(r.higherIsBetter === false ? 100 - r.value : r.value) }} />
                </span>
                <span className="w-12 text-right text-sm font-bold tabular-nums">{r.value}%</span>
              </div>
            ))}
          </div>
        </section>
      )}

      {data.remarks && (
        <section className="mt-4 rounded-2xl bg-white p-4 shadow-sm">
          <h2 className="mb-1 font-semibold">Remarks</h2>
          <p className="whitespace-pre-line text-sm text-slate-700">{data.remarks}</p>
        </section>
      )}

      {videos.length > 0 && (
        <section className="mt-4">
          <h2 className="mb-2 font-semibold">Videos</h2>
          <div className="grid gap-3 sm:grid-cols-2">
            {videos.map((v) => (
              <div key={v.id} className="overflow-hidden rounded-2xl bg-white shadow-sm">
                <video src={v.url ?? undefined} poster={v.thumbUrl ?? undefined} controls playsInline preload="none" className="aspect-video w-full bg-black" />
                <p className="px-3 py-2 text-sm text-slate-600">{slotLabel(v.slot)}{v.durationSec ? ` · ${Math.round(v.durationSec)}s` : ''}</p>
              </div>
            ))}
          </div>
        </section>
      )}

      {photos.length > 0 && (
        <section className="mt-4">
          <h2 className="mb-2 font-semibold">Photos ({photos.length})</h2>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {photos.map((p) => (
              <button key={p.id} type="button" onClick={() => setViewer(p)} className="overflow-hidden rounded-xl bg-white text-left shadow-sm">
                <img src={p.thumbUrl ?? p.url ?? undefined} alt={slotLabel(p.slot)} loading="lazy" className="aspect-[4/3] w-full object-cover" />
                <p className="truncate px-2 py-1.5 text-xs text-slate-600">{slotLabel(p.slot)}</p>
              </button>
            ))}
          </div>
        </section>
      )}

      {data.cardUrl && (
        <a href={data.cardUrl} target="_blank" rel="noreferrer"
          className="mt-5 flex h-12 items-center justify-center gap-2 rounded-xl bg-slate-900 font-semibold text-white">
          <Download className="h-4 w-4" /> Report card (image)
        </a>
      )}

      <p className="mt-6 text-center text-xs text-slate-500">
        Each photo is stamped with the lorry number and time at unloading. This link works until{' '}
        {new Date(data.expiresAt).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}.
      </p>

      {viewer && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/90 p-3" onClick={() => setViewer(null)}>
          <button type="button" aria-label="Close" className="absolute right-3 top-3 rounded-full bg-white/15 p-2 text-white"><X className="h-5 w-5" /></button>
          {viewer.kind === 'VIDEO'
            ? <Play className="h-8 w-8 text-white" />
            : <img src={viewer.url ?? viewer.thumbUrl ?? undefined} alt="" className="max-h-full max-w-full object-contain" />}
        </div>
      )}
    </>,
  );
}

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, CircleAlert, Loader2, Pencil } from 'lucide-react';
import { API_BASE } from '@/lib/apiBase';

/**
 * Work tab on the unloading-bay QR page: the hamali crew's day sheet. Pick a
 * date and every work shows the bags already sent for it; change any number and
 * send again. Each line waits for the owner; once approved it is booked on the
 * Hamali Report. Counts only - the owner sets the rate.
 */

export type Lang = 'en' | 'hi' | 'bho';

type WorkType =
  | 'BAG_CUTTING_NORMAL' | 'BAG_CUTTING_DISTANCE' | 'PAPPU_NET'
  | 'TPS_BROKENS_PACKING' | 'TAMARIND_PRECLEANER' | 'PRECLEANER_DUST' | 'PAPPU_TRANSFER';

interface WorkEntry {
  id: string; date: string; type: WorkType; bags: number | null; weightKg: number | null;
  toLocation: string | null; lorryNumber: string | null; note: string | null; enteredBy: string | null;
  status: 'PENDING' | 'APPROVED' | 'REJECTED'; rejectReason: string | null; createdAt: string;
}

const TYPES: { value: WorkType; en: string; hi: string; bho: string }[] = [
  { value: 'BAG_CUTTING_NORMAL', en: 'Bag Cutting (Place A)', hi: 'बोरी कटाई (जगह A)', bho: 'बोरा कटाई (जगह A)' },
  { value: 'BAG_CUTTING_DISTANCE', en: 'Bag Cutting (Place B)', hi: 'बोरी कटाई (जगह B)', bho: 'बोरा कटाई (जगह B)' },
  { value: 'PAPPU_NET', en: 'Pappu Net', hi: 'पप्पू नेट', bho: 'पप्पू नेट' },
  { value: 'TPS_BROKENS_PACKING', en: 'TPS Brokens Packing', hi: 'TPS टूटा पैकिंग', bho: 'TPS टूटा पैकिंग' },
  { value: 'TAMARIND_PRECLEANER', en: 'Tamarind Pre-cleaner', hi: 'इमली प्री-क्लीनर', bho: 'इमली प्री-क्लीनर' },
  { value: 'PRECLEANER_DUST', en: 'Pre-cleaner Dust', hi: 'प्री-क्लीनर धूल', bho: 'प्री-क्लीनर धूर' },
  { value: 'PAPPU_TRANSFER', en: 'Pappu Transfer (RVP → Storage)', hi: 'पप्पू शिफ्टिंग (गोदाम)', bho: 'पप्पू शिफ्टिंग (गोदाम)' },
];

const T: Record<string, Record<Lang, string>> = {
  date: { en: 'Date', hi: 'तारीख', bho: 'तारीख' },
  work: { en: 'How many bags?', hi: 'कितनी बोरी?', bho: 'केतना बोरा?' },
  lorry: { en: 'Lorry number (if any)', hi: 'गाड़ी नंबर (अगर है)', bho: 'गाड़ी नंबर (अगर बा)' },
  note: { en: 'Note (optional)', hi: 'नोट (ज़रूरी नहीं)', bho: 'नोट (जरूरी नइखे)' },
  save: { en: 'Save - send to owner', hi: 'सेव करें - मालिक को भेजें', bho: 'सेव करीं - मालिक के भेजीं' },
  resend: { en: 'Send again to owner', hi: 'मालिक को फिर भेजें', bho: 'मालिक के फेर भेजीं' },
  already: { en: 'Already sent for this day. Change a number to send it again.', hi: 'इस दिन का भेजा जा चुका है। बदलना हो तो नंबर बदलकर फिर भेजें।', bho: 'एह दिन के भेजल जा चुकल बा। बदले के होखे त नंबर बदल के फेर भेजीं।' },
  saved: { en: 'Saved. Waiting for owner approval.', hi: 'सेव हो गया। मालिक की मंज़ूरी का इंतज़ार।', bho: 'सेव हो गइल। मालिक के मंजूरी के इंतजार।' },
  changed: { en: 'Changed - not sent yet', hi: 'बदला है - अभी भेजा नहीं', bho: 'बदलल बा - अबहीं भेजल नइखे' },
  pending: { en: 'Waiting', hi: 'इंतज़ार', bho: 'इंतजार' },
  approved: { en: 'Approved', hi: 'मंज़ूर', bho: 'मंजूर' },
  rejected: { en: 'Rejected', hi: 'नामंज़ूर', bho: 'नामंजूर' },
  tooLow: { en: 'Owner approved this many - ask the office to reduce', hi: 'मालिक इतनी मंज़ूर कर चुके हैं - कम करने को ऑफिस से कहें', bho: 'मालिक एतना मंजूर कर चुकल बाड़ें - कम करे खातिर ऑफिस से कहीं' },
  offline: { en: 'No internet. Try again.', hi: 'इंटरनेट नहीं है। फिर कोशिश करें।', bho: 'इंटरनेट नइखे। फेर कोशिश करीं।' },
  recent: { en: 'Last 7 days', hi: 'पिछले 7 दिन', bho: 'पिछला 7 दिन' },
  none: { en: 'Nothing sent', hi: 'कुछ नहीं भेजा', bho: 'कुछु ना भेजल' },
  edit: { en: 'Edit', hi: 'बदलें', bho: 'बदलीं' },
  fill: { en: 'Fill', hi: 'भरें', bho: 'भरीं' },
  bagsUnit: { en: 'bags', hi: 'बोरी', bho: 'बोरा' },
  today: { en: 'Today', hi: 'आज', bho: 'आज' },
  yesterday: { en: 'Yesterday', hi: 'कल', bho: 'कल्ह' },
  workOn: { en: 'Work done on', hi: 'काम किस दिन हुआ', bho: 'काम कवना दिन भइल' },
};

/** fetch() rejects with a TypeError when the phone cannot reach the server. */
const errorText = (e: unknown, lang: Lang) =>
  e instanceof TypeError ? T.offline[lang] : e instanceof Error ? e.message : 'Something went wrong';

/** YYYY-MM-DD minus n days (UTC arithmetic on a plain calendar date). */
const minusDays = (ymd: string, n: number) => {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
};

const fmtDate = (ymd: string) =>
  new Date(`${ymd}T00:00:00Z`).toLocaleDateString('en-IN', { timeZone: 'UTC', weekday: 'short', day: '2-digit', month: 'short' });

const bagsOf = (e: WorkEntry) => e.bags ?? Math.round((e.weightKg ?? 0) / 50);

/** One work on one day: what is approved, what is waiting, and what to show in the box. */
interface Line { approved: number; total: number; shown: number; status: WorkEntry['status']; reason: string | null }

function lineOf(dayEntries: WorkEntry[], type: WorkType): Line | null {
  const mine = dayEntries.filter((e) => e.type === type); // newest first
  if (!mine.length) return null;
  const sum = (st: WorkEntry['status']) => mine.filter((e) => e.status === st).reduce((n, e) => n + bagsOf(e), 0);
  const approved = sum('APPROVED');
  const total = approved + sum('PENDING');
  // A rejection matters only until the crew sends the work again.
  const rejected = mine[0].status === 'REJECTED' ? mine[0] : null;
  return {
    approved, total,
    shown: total || (rejected ? bagsOf(rejected) : 0),
    status: total > approved ? 'PENDING' : rejected ? 'REJECTED' : 'APPROVED',
    reason: rejected?.rejectReason ?? null,
  };
}

const STATUS_STYLE: Record<WorkEntry['status'], string> = {
  PENDING: 'bg-orange-100 text-orange-800',
  APPROVED: 'bg-emerald-100 text-emerald-800',
  REJECTED: 'bg-red-100 text-red-800',
};
const STATUS_KEY: Record<WorkEntry['status'], string> = { PENDING: 'pending', APPROVED: 'approved', REJECTED: 'rejected' };

/** Typed but not sent, kept per date so switching days loses nothing. */
interface Draft { bags: Partial<Record<WorkType, string>>; lorry?: string; note?: string }

export default function QualityBayWork({ bayKey, lang }: { bayKey: string; lang: Lang }) {
  const t = (k: keyof typeof T) => T[k][lang];
  const base = `${API_BASE}/public/quality-bay/${encodeURIComponent(bayKey)}/work`;

  const [entries, setEntries] = useState<WorkEntry[] | null>(null);
  const [today, setToday] = useState('');
  const [oldest, setOldest] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [date, setDate] = useState('');
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const formRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(base);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.error || 'Could not load');
      setEntries(body.entries);
      setToday(body.today);
      setOldest(body.oldest ?? '');
      setDate((d) => d || body.today);
      setError(null);
    } catch (e) {
      setError(errorText(e, lang));
    }
  }, [base, lang]);

  useEffect(() => { void load(); }, [load]);

  // First load failed (no signal): keep trying, there is nothing to press yet.
  const loaded = entries !== null;
  useEffect(() => {
    if (loaded) return;
    const id = window.setInterval(() => void load(), 8_000);
    return () => window.clearInterval(id);
  }, [loaded, load]);

  const openDay = (d: string) => {
    if (!d || d > today || (oldest && d < oldest)) return; // half-typed year in the date box
    setDate(d);
    setError(null);
    setFlash(null);
    void load(); // the owner may have approved something since
  };

  const byDate = useMemo(() => {
    const m = new Map<string, WorkEntry[]>();
    for (const e of entries ?? []) {
      if (!m.has(e.date)) m.set(e.date, []);
      m.get(e.date)!.push(e);
    }
    return m;
  }, [entries]);

  const day = byDate.get(date) ?? [];
  const waiting = day.filter((e) => e.status === 'PENDING');
  const draft: Draft = drafts[date] ?? { bags: {} };
  const patch = (p: Partial<Draft>) => setDrafts((all) => ({ ...all, [date]: { ...draft, ...p } }));

  const savedNote = (waiting.find((e) => e.note) ?? day.find((e) => e.note && e.status !== 'REJECTED'))?.note ?? '';
  const savedLorry = (waiting.find((e) => e.lorryNumber) ?? day.find((e) => e.lorryNumber))?.lorryNumber ?? '';
  const note = draft.note ?? savedNote;
  const lorry = draft.lorry ?? savedLorry;

  const rows = TYPES.map((w) => {
    const line = lineOf(day, w.value);
    const value = draft.bags[w.value] ?? (line?.shown ? String(line.shown) : '');
    const num = Number(value) || 0;
    return { ...w, type: w.value, line, value, num, changed: num !== (line?.shown ?? 0), tooLow: num < (line?.approved ?? 0) };
  });
  const changedRows = rows.filter((r) => r.changed);
  const noteChanged = note !== savedNote;
  const lorryChanged = lorry.trim().toUpperCase() !== savedLorry;
  const canSave = !rows.some((r) => r.tooLow)
    && (changedRows.length > 0 || (waiting.length > 0 && (noteChanged || lorryChanged)));

  const submit = async () => {
    setError(null);
    setFlash(null);
    setSaving(true);
    try {
      const res = await fetch(`${base}/day`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          date,
          items: changedRows.map((r) => ({ type: r.type, bags: r.num, was: r.line?.total ?? 0 })),
          ...(noteChanged ? { note: note.trim() } : {}),
          ...(lorryChanged ? { lorryNumber: lorry.trim() } : {}),
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        await load();
        throw new Error(body?.error || 'Could not save');
      }
      await load();
      setDrafts(({ [date]: _sent, ...rest }) => rest);
      setFlash(t('saved'));
      window.setTimeout(() => setFlash(null), 4000);
    } catch (e) {
      setError(errorText(e, lang));
    } finally {
      setSaving(false);
    }
  };

  const input = 'w-full rounded-xl border border-slate-300 bg-white px-3 py-3 text-lg focus:border-slate-900 focus:outline-none';
  const quickDate = !!today && (date === today || date === minusDays(today, 1));

  return (
    <div>
      <div ref={formRef} className="scroll-mt-4 rounded-2xl bg-white p-4 shadow-sm">
        <fieldset disabled={saving} className="space-y-4">
          <div>
            <span className="mb-1 block text-sm font-semibold text-slate-700">{t('workOn')}</span>
            <div className="grid grid-cols-[1fr_1fr_1.45fr] gap-2">
              {today && [today, minusDays(today, 1)].map((d, i) => (
                <button key={d} type="button" onClick={() => openDay(d)}
                  className={`rounded-xl px-2 py-3 text-sm font-bold leading-tight ${date === d ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-800'}`}>
                  {i === 0 ? t('today') : t('yesterday')}
                  <span className={`block text-[11px] font-normal ${date === d ? 'text-slate-300' : 'text-slate-500'}`}>{fmtDate(d)}</span>
                </button>
              ))}
              <input aria-label={t('date')} type="date" value={date} min={oldest || undefined} max={today || undefined} onChange={(e) => openDay(e.target.value)}
                className={`w-full min-w-0 rounded-xl border px-2 py-3 text-sm ${date && !quickDate ? 'border-slate-900 bg-slate-900 text-white [color-scheme:dark]' : 'border-slate-300 bg-white'}`} />
            </div>
          </div>

          {rows.some((r) => r.line) && (
            <p className="rounded-xl bg-sky-50 px-3 py-2 text-sm text-sky-900">{t('already')}</p>
          )}

          <div>
            <span className="mb-1 block text-sm font-semibold text-slate-700">{t('work')}</span>
            {entries === null ? (
              <div className="flex justify-center py-10">{!error && <Loader2 className="h-6 w-6 animate-spin text-slate-500" />}</div>
            ) : (
              <div className="divide-y divide-slate-100">
                {rows.map((r) => (
                  <label key={r.type} className="flex items-center gap-3 py-2">
                    <span className="min-w-0 flex-1">
                      <span className="block text-base font-semibold leading-tight">{r[lang]}</span>
                      {lang !== 'en' && <span className="block text-[11px] text-slate-500">{r.en}</span>}
                      {r.type === 'PAPPU_TRANSFER' && r.num > 0 && (
                        <span className="block text-xs text-slate-500">= {((r.num * 50) / 1000).toFixed(2)} t → KNM Multi</span>
                      )}
                      {r.tooLow ? (
                        <span className="mt-0.5 block text-xs font-semibold text-red-700">{t('tooLow')} ({r.line!.approved})</span>
                      ) : r.changed ? (
                        <span className="mt-0.5 block text-xs font-semibold text-sky-700">{t('changed')}</span>
                      ) : r.line && (
                        <span className="mt-1 block">
                          <span className={`rounded-full px-2 py-0.5 text-xs font-bold ${STATUS_STYLE[r.line.status]}`}>{t(STATUS_KEY[r.line.status])}</span>
                          {r.line.reason && <span className="ml-2 text-xs text-red-700">{r.line.reason}</span>}
                        </span>
                      )}
                    </span>
                    <span className="relative w-32 shrink-0">
                      <input inputMode="numeric" value={r.value} maxLength={5} placeholder="0" aria-label={r.en}
                        onChange={(e) => patch({ bags: { ...draft.bags, [r.type]: e.target.value.replace(/[^\d]/g, '') } })}
                        onFocus={(e) => e.target.select()}
                        className={`w-full rounded-xl border bg-white py-3 pl-3 pr-12 text-right text-xl font-bold tabular-nums focus:border-slate-900 focus:outline-none ${
                          r.tooLow ? 'border-red-500' : r.changed ? 'border-sky-500' : 'border-slate-300'}`} />
                      <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-slate-500">{t('bagsUnit')}</span>
                    </span>
                  </label>
                ))}
              </div>
            )}
          </div>

          {rows.some((r) => r.type === 'PAPPU_TRANSFER' && r.num > 0) && (
            <label className="block">
              <span className="mb-1 block text-sm font-semibold text-slate-700">{t('lorry')}</span>
              <input className={`${input} uppercase`} value={lorry} maxLength={20} onChange={(e) => patch({ lorry: e.target.value })} />
            </label>
          )}

          <label className="block">
            <span className="mb-1 block text-sm font-semibold text-slate-700">{t('note')}</span>
            <input className={input} value={note} maxLength={200} onChange={(e) => patch({ note: e.target.value })} />
          </label>

          {error && (
            <div role="alert" className="flex items-start gap-2 rounded-xl bg-red-50 px-3 py-2 text-sm text-red-800">
              <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" /> <span>{error}</span>
            </div>
          )}
          {flash && (
            <div role="status" className="flex items-start gap-2 rounded-xl bg-emerald-50 px-3 py-2 text-sm font-medium text-emerald-800">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" /> <span>{flash}</span>
            </div>
          )}

          <button type="button" disabled={saving || entries === null || !canSave} onClick={() => void submit()}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 py-4 text-lg font-bold text-white active:bg-emerald-700 disabled:bg-slate-200 disabled:text-slate-500">
            {saving && <Loader2 className="h-5 w-5 animate-spin" />} {rows.some((r) => r.line) ? t('resend') : t('save')}
          </button>
        </fieldset>
      </div>

      {entries !== null && today && (
        <>
          <h2 className="mb-2 mt-6 text-sm font-semibold text-slate-500">{t('recent')}</h2>
          <div className="space-y-3">
            {Array.from({ length: 7 }, (_, i) => minusDays(today, i)).map((d) => {
              const lines = TYPES.map((w) => ({ w, line: lineOf(byDate.get(d) ?? [], w.value) }))
                .filter((x): x is { w: (typeof TYPES)[number]; line: Line } => x.line !== null);
              return (
                <div key={d} className={`rounded-2xl bg-white p-3 shadow-sm ${d === date ? 'ring-2 ring-slate-900' : ''}`}>
                  <div className="flex items-center justify-between gap-3 px-1">
                    <div>
                      <span className="text-sm font-bold">{fmtDate(d)}</span>
                      {lines.length === 0 && <span className="ml-2 text-sm text-slate-500">{t('none')}</span>}
                    </div>
                    <button type="button" disabled={saving}
                      onClick={() => { openDay(d); formRef.current?.scrollIntoView({ behavior: 'smooth' }); }}
                      className="flex min-h-11 items-center gap-1.5 rounded-xl bg-slate-100 px-4 text-sm font-bold text-slate-800 active:bg-slate-200">
                      <Pencil className="h-4 w-4" /> {lines.length ? t('edit') : t('fill')}
                    </button>
                  </div>
                  {lines.length > 0 && (
                    <div className="mt-1 divide-y divide-slate-100">
                      {lines.map(({ w, line }) => (
                        <div key={w.value} className="flex items-center gap-3 px-1 py-2 text-sm">
                          <span className="min-w-0 flex-1 truncate font-medium">{w[lang]}</span>
                          <span className="font-bold tabular-nums">{line.shown} {t('bagsUnit')}</span>
                          <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-bold ${STATUS_STYLE[line.status]}`}>{t(STATUS_KEY[line.status])}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}

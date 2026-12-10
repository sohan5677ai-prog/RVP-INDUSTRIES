import { useCallback, useEffect, useMemo, useState } from 'react';
import { CheckCircle2, CircleAlert, Clock, Loader2, Trash2, XCircle } from 'lucide-react';
import { API_BASE } from '@/lib/apiBase';

/**
 * Work tab on the unloading-bay QR page: the hamali crew records the day's
 * piece-work (bag cutting, pappu net, packing, pappu transfer). Each entry waits
 * for the owner; once approved it is booked on the Hamali Report. Counts only -
 * the owner sets the rate.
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
const typeMeta = (t: WorkType) => TYPES.find((x) => x.value === t)!;

const T: Record<string, Record<Lang, string>> = {
  name: { en: 'Your name', hi: 'आपका नाम', bho: 'राउर नाम' },
  date: { en: 'Date', hi: 'तारीख', bho: 'तारीख' },
  work: { en: 'Which work?', hi: 'कौन सा काम?', bho: 'कवन काम?' },
  bags: { en: 'Number of bags', hi: 'कितनी बोरी', bho: 'केतना बोरा' },
  weight: { en: 'Weight (kg)', hi: 'वज़न (किलो)', bho: 'वजन (किलो)' },
  storage: { en: 'Which storage?', hi: 'कौन सा गोदाम?', bho: 'कवन गोदाम?' },
  lorry: { en: 'Lorry number (if any)', hi: 'गाड़ी नंबर (अगर है)', bho: 'गाड़ी नंबर (अगर बा)' },
  note: { en: 'Note (optional)', hi: 'नोट (ज़रूरी नहीं)', bho: 'नोट (जरूरी नइखे)' },
  save: { en: 'Save - send to owner', hi: 'सेव करें - मालिक को भेजें', bho: 'सेव करीं - मालिक के भेजीं' },
  saved: { en: 'Saved. Waiting for owner approval.', hi: 'सेव हो गया। मालिक की मंज़ूरी का इंतज़ार।', bho: 'सेव हो गइल। मालिक के मंजूरी के इंतजार।' },
  pending: { en: 'Waiting', hi: 'इंतज़ार', bho: 'इंतजार' },
  approved: { en: 'Approved', hi: 'मंज़ूर', bho: 'मंजूर' },
  rejected: { en: 'Rejected', hi: 'नामंज़ूर', bho: 'नामंजूर' },
  recent: { en: 'Your entries (last 3 weeks)', hi: 'आपकी एंट्री (पिछले 3 हफ़्ते)', bho: 'राउर एंट्री (पिछला 3 हफ्ता)' },
  none: { en: 'No entries yet.', hi: 'अभी कोई एंट्री नहीं।', bho: 'अबहीं कवनो एंट्री नइखे।' },
  waitingTotal: { en: 'waiting for owner', hi: 'मालिक के पास बाकी', bho: 'मालिक के पास बाकी' },
  remove: { en: 'Remove this entry?', hi: 'यह एंट्री हटाएं?', bho: 'ई एंट्री हटाईं?' },
  bagsUnit: { en: 'bags', hi: 'बोरी', bho: 'बोरा' },
  today: { en: 'Today', hi: 'आज', bho: 'आज' },
  yesterday: { en: 'Yesterday', hi: 'कल', bho: 'कल्ह' },
  workOn: { en: 'Work done on', hi: 'काम किस दिन हुआ', bho: 'काम कवना दिन भइल' },
};

/** YYYY-MM-DD minus n days (UTC arithmetic on a plain calendar date). */
const minusDays = (ymd: string, n: number) => {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
};

const fmtDate = (ymd: string) =>
  new Date(`${ymd}T00:00:00Z`).toLocaleDateString('en-IN', { timeZone: 'UTC', weekday: 'short', day: '2-digit', month: 'short' });

export default function QualityBayWork({ bayKey, lang }: { bayKey: string; lang: Lang }) {
  const t = (k: keyof typeof T) => T[k][lang];
  const base = `${API_BASE}/public/quality-bay/${encodeURIComponent(bayKey)}/work`;

  const [entries, setEntries] = useState<WorkEntry[] | null>(null);
  const [storages, setStorages] = useState<string[]>([]);
  const [today, setToday] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [name, setName] = useState(() => { try { return localStorage.getItem('hamali-work-name') ?? ''; } catch { return ''; } });
  const [date, setDate] = useState('');
  const [type, setType] = useState<WorkType>('BAG_CUTTING_NORMAL');
  const [bags, setBags] = useState('');
  const [weight, setWeight] = useState('');
  const [storage, setStorage] = useState('');
  const [lorry, setLorry] = useState('');
  const [note, setNote] = useState('');
  const transfer = type === 'PAPPU_TRANSFER';

  const load = useCallback(async () => {
    try {
      const res = await fetch(base);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.error || 'Could not load');
      setEntries(body.entries);
      setStorages(body.storages);
      setToday(body.today);
      setDate((d) => d || body.today);
      setStorage((s) => s || body.storages[0] || '');
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load');
    }
  }, [base]);

  useEffect(() => { void load(); }, [load]);

  const submit = async () => {
    setError(null);
    if (transfer ? !(Number(weight) > 0) : !(Number(bags) > 0)) { setError(transfer ? t('weight') : t('bags')); return; }
    setSaving(true);
    try {
      try { localStorage.setItem('hamali-work-name', name.trim()); } catch { /* private mode */ }
      const res = await fetch(base, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(transfer
          ? { date, type, weightKg: Math.round(Number(weight)), toLocation: storage, lorryNumber: lorry || null, note: note || null, enteredBy: name || null }
          : { date, type, bags: Math.round(Number(bags)), note: note || null, enteredBy: name || null }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.error || 'Could not save');
      setBags(''); setWeight(''); setLorry(''); setNote('');
      setFlash(t('saved'));
      window.setTimeout(() => setFlash(null), 4000);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setSaving(false);
    }
  };

  const remove = async (id: string) => {
    if (!window.confirm(t('remove'))) return;
    const res = await fetch(`${base}/${id}`, { method: 'DELETE' });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) setError(body?.error || 'Could not remove');
    await load();
  };

  const byDate = useMemo(() => {
    const m = new Map<string, WorkEntry[]>();
    for (const e of entries ?? []) {
      if (!m.has(e.date)) m.set(e.date, []);
      m.get(e.date)!.push(e);
    }
    return [...m.entries()];
  }, [entries]);
  const pendingCount = (entries ?? []).filter((e) => e.status === 'PENDING').length;

  const qty = (e: WorkEntry) =>
    e.type === 'PAPPU_TRANSFER'
      ? `${((e.weightKg ?? 0) / 1000).toFixed(2)} t → ${e.toLocation ?? ''}${e.lorryNumber ? ` · ${e.lorryNumber}` : ''}`
      : `${e.bags} ${t('bagsUnit')}`;

  const input = 'w-full rounded-xl border border-slate-300 bg-white px-3 py-3 text-lg focus:border-slate-900 focus:outline-none';

  return (
    <div>
      {error && (
        <div className="mb-3 flex items-start gap-2 rounded-xl bg-red-50 px-3 py-2 text-sm text-red-800">
          <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" /> <span>{error}</span>
        </div>
      )}
      {flash && (
        <div className="mb-3 flex items-start gap-2 rounded-xl bg-emerald-50 px-3 py-2 text-sm font-medium text-emerald-800">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" /> <span>{flash}</span>
        </div>
      )}

      <div className="space-y-4 rounded-2xl bg-white p-4 shadow-sm">
        <label className="block">
          <span className="mb-1 block text-sm font-semibold text-slate-700">{t('name')}</span>
          <input className={input} value={name} maxLength={40} onChange={(e) => setName(e.target.value)} placeholder="Bikash" />
        </label>

        <div>
          <span className="mb-1 block text-sm font-semibold text-slate-700">{t('workOn')}</span>
          <div className="grid grid-cols-3 gap-2">
            {today && [today, minusDays(today, 1)].map((d, i) => (
              <button key={d} type="button" onClick={() => setDate(d)}
                className={`rounded-xl px-2 py-3 text-sm font-bold leading-tight ${date === d ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-800'}`}>
                {i === 0 ? t('today') : t('yesterday')}
                <span className={`block text-[11px] font-normal ${date === d ? 'text-slate-300' : 'text-slate-500'}`}>{fmtDate(d)}</span>
              </button>
            ))}
            <input aria-label={t('date')} type="date" value={date} max={today || undefined} onChange={(e) => e.target.value && setDate(e.target.value)}
              className={`w-full rounded-xl border px-2 py-3 text-sm ${today && date !== today && date !== minusDays(today, 1) ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-300 bg-white'}`} />
          </div>
        </div>

        <div>
          <span className="mb-1 block text-sm font-semibold text-slate-700">{t('work')}</span>
          <div className="grid grid-cols-2 gap-2">
            {TYPES.map((w) => (
              <button key={w.value} type="button" onClick={() => setType(w.value)}
                className={`rounded-xl px-3 py-3 text-left text-sm font-semibold leading-tight ${type === w.value ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-800 active:bg-slate-200'}`}>
                {w[lang]}
                {lang !== 'en' && <span className={`mt-0.5 block text-[11px] font-normal ${type === w.value ? 'text-slate-300' : 'text-slate-500'}`}>{w.en}</span>}
              </button>
            ))}
          </div>
        </div>

        {transfer ? (
          <>
            <label className="block">
              <span className="mb-1 block text-sm font-semibold text-slate-700">{t('weight')}</span>
              <input className={input} inputMode="numeric" value={weight} onChange={(e) => setWeight(e.target.value.replace(/[^\d]/g, ''))} placeholder="0" />
              {Number(weight) > 0 && <span className="mt-1 block text-sm text-slate-500">{(Number(weight) / 1000).toFixed(3)} t</span>}
            </label>
            <div>
              <span className="mb-1 block text-sm font-semibold text-slate-700">{t('storage')}</span>
              <div className="grid grid-cols-3 gap-2">
                {storages.map((s) => (
                  <button key={s} type="button" onClick={() => setStorage(s)}
                    className={`rounded-xl px-2 py-3 text-sm font-semibold ${storage === s ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-800'}`}>
                    {s}
                  </button>
                ))}
              </div>
            </div>
            <label className="block">
              <span className="mb-1 block text-sm font-semibold text-slate-700">{t('lorry')}</span>
              <input className={`${input} uppercase`} value={lorry} maxLength={20} onChange={(e) => setLorry(e.target.value)} />
            </label>
          </>
        ) : (
          <label className="block">
            <span className="mb-1 block text-sm font-semibold text-slate-700">{t('bags')}</span>
            <input className={`${input} text-2xl font-bold`} inputMode="numeric" value={bags} onChange={(e) => setBags(e.target.value.replace(/[^\d]/g, ''))} placeholder="0" />
          </label>
        )}

        <label className="block">
          <span className="mb-1 block text-sm font-semibold text-slate-700">{t('note')}</span>
          <input className={input} value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} />
        </label>

        <button type="button" disabled={saving || entries === null} onClick={() => void submit()}
          className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 py-4 text-lg font-bold text-white active:bg-emerald-700 disabled:opacity-60">
          {saving && <Loader2 className="h-5 w-5 animate-spin" />} {t('save')}
        </button>
      </div>

      <div className="mb-2 mt-6 flex items-center justify-between">
        <h2 className="text-sm font-semibold text-slate-500">{t('recent')}</h2>
        {pendingCount > 0 && (
          <span className="rounded-full bg-orange-100 px-2.5 py-1 text-xs font-bold text-orange-800">{pendingCount} {t('waitingTotal')}</span>
        )}
      </div>

      {entries === null && !error && <div className="flex justify-center py-6"><Loader2 className="h-6 w-6 animate-spin text-slate-500" /></div>}
      {entries?.length === 0 && <p className="rounded-xl bg-white/70 p-4 text-center text-sm text-slate-500">{t('none')}</p>}

      <div className="space-y-3">
        {byDate.map(([d, rows]) => (
          <div key={d} className="rounded-2xl bg-white p-3 shadow-sm">
            <div className="mb-1 px-1 text-xs font-bold uppercase tracking-wide text-slate-500">{fmtDate(d)}</div>
            <div className="divide-y divide-slate-100">
              {rows.map((e) => (
                <div key={e.id} className="flex items-center gap-3 px-1 py-2">
                  {e.status === 'APPROVED' ? <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-600" />
                    : e.status === 'REJECTED' ? <XCircle className="h-5 w-5 shrink-0 text-red-600" />
                    : <Clock className="h-5 w-5 shrink-0 text-orange-500" />}
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-semibold">{typeMeta(e.type)[lang]}</div>
                    <div className="truncate text-sm text-slate-600">{qty(e)}{e.note ? ` · ${e.note}` : ''}</div>
                    {e.status === 'REJECTED' && e.rejectReason && <div className="text-xs text-red-700">{e.rejectReason}</div>}
                  </div>
                  <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-bold ${
                    e.status === 'APPROVED' ? 'bg-emerald-100 text-emerald-800' : e.status === 'REJECTED' ? 'bg-red-100 text-red-800' : 'bg-orange-100 text-orange-800'}`}>
                    {e.status === 'APPROVED' ? t('approved') : e.status === 'REJECTED' ? t('rejected') : t('pending')}
                  </span>
                  {e.status === 'PENDING' && (
                    <button type="button" onClick={() => void remove(e.id)} className="shrink-0 p-1 text-slate-400 active:text-red-600" aria-label="Remove">
                      <Trash2 className="h-4 w-4" />
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

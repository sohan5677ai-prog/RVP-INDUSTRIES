import { usePageTitle } from '@/lib/usePageTitle';
import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { CheckCircle2, ChevronRight, CircleAlert, ClipboardList, Loader2, RefreshCw, Truck } from 'lucide-react';
import QualityBayWork from './QualityBayWork';
import { API_BASE } from '@/lib/apiBase';

/**
 * The unloading-bay page (/qc/bay/:key), opened by the ONE QR code printed at
 * the unloading bay. Lists the lorries waiting for a quality check (started
 * automatically at their first weight, or by the office); tapping one opens
 * its checklist with a 12 h link. No login, no WhatsApp needed.
 */

/** Hindi, Bhojpuri (the hamali team is from Bihar) and English. */
type Lang = 'en' | 'hi' | 'bho';
const LANGS: Lang[] = ['hi', 'bho', 'en'];

interface BayLorry {
  id: string; lorryNumber: string; partyName: string; status: string; open: boolean;
  reshootReason: string | null; media: number; createdAt: string; submittedAt: string | null;
}

const T: Record<string, Record<Lang, string>> = {
  title: { en: 'Unloading bay - quality check', hi: 'उतराई - गुणवत्ता जांच', bho: 'उतराई - गुणवत्ता जाँच' },
  pick: { en: 'Tap the lorry you are unloading', hi: 'जो गाड़ी उतार रहे हैं उस पर दबाएं', bho: 'जवन गाड़ी उतार रहल बानी ओकरा पर दबाईं' },
  none: { en: 'No lorry waiting for a check right now.', hi: 'अभी कोई गाड़ी जांच के लिए नहीं है।', bho: 'अबहीं कवनो गाड़ी जाँच खातिर नइखे।' },
  noneSub: { en: 'A lorry appears here as soon as it is weighed in.', hi: 'गाड़ी का पहला वज़न होते ही यहाँ दिखेगी।', bho: 'पहिला वजन होते गाड़ी इहाँ लउकी।' },
  done: { en: 'Done today', hi: 'आज पूरा हुआ', bho: 'आज पूरा भइल' },
  reshoot: { en: 'Re-shoot asked', hi: 'दोबारा फ़ोटो', bho: 'फेर से फोटो' },
  since: { en: 'Weighed in', hi: 'वज़न हुआ', bho: 'वजन भइल' },
  refresh: { en: 'Refresh', hi: 'ताज़ा करें', bho: 'ताजा करीं' },
  waking: { en: 'Opening… (can take up to a minute)', hi: 'खुल रहा है… (एक मिनट लग सकता है)', bho: 'खुल रहल बा… (एक मिनट लाग सकेला)' },
  lot: { en: 'Lot', hi: 'लॉट', bho: 'लॉट' },
  lotsOnLorry: { en: 'lots on this lorry', hi: 'लॉट इसी गाड़ी में', bho: 'लॉट इहे गाड़ी में' },
  tabLorries: { en: 'Lorry check', hi: 'गाड़ी जांच', bho: 'गाड़ी जाँच' },
  tabWork: { en: 'Daily work', hi: 'रोज़ का काम', bho: 'रोज के काम' },
  workTitle: { en: 'Hamali daily work', hi: 'हमाली - रोज़ का काम', bho: 'हमाली - रोज के काम' },
  workSub: { en: 'Enter bag cutting, packing, pappu shifting. Owner approves.', hi: 'बोरी कटाई, पैकिंग, पप्पू शिफ्टिंग लिखें। मालिक मंज़ूर करेंगे।', bho: 'बोरा कटाई, पैकिंग, पप्पू शिफ्टिंग लिखीं। मालिक मंजूर करिहें।' },
};

type Tab = 'lorries' | 'work';

function readLang(): Lang {
  try {
    const saved = localStorage.getItem('qc-lang') as Lang;
    return LANGS.includes(saved) ? saved : 'hi'; // an old "bn" choice falls back to Hindi
  } catch { return 'hi'; }
}

export default function QualityBay() {
  usePageTitle('Quality bay');
  const { key = '' } = useParams();
  const navigate = useNavigate();
  const [lang, setLang] = useState<Lang>(readLang);
  const t = (k: keyof typeof T) => T[k][lang];
  const [rows, setRows] = useState<BayLorry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>(() => {
    try { return localStorage.getItem('qc-bay-tab') === 'work' ? 'work' : 'lorries'; } catch { return 'lorries'; }
  });
  useEffect(() => { try { localStorage.setItem('qc-bay-tab', tab); } catch { /* private mode */ } }, [tab]);

  useEffect(() => {
    try {
      localStorage.setItem('qc-lang', lang);
      // Lets the checklist offer "back to the lorry list" after submitting.
      localStorage.setItem('qc-bay-key', key);
    } catch { /* private mode */ }
  }, [lang, key]);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE}/public/quality-bay/${encodeURIComponent(key)}`);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.error || 'This QR code is not valid.');
      setRows(body as BayLorry[]);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load');
    }
  }, [key]);

  useEffect(() => {
    void load();
    const id = window.setInterval(() => { if (document.visibilityState === 'visible') void load(); }, 20_000);
    return () => window.clearInterval(id);
  }, [load]);

  const open = async (r: BayLorry) => {
    setOpening(r.id);
    try {
      const res = await fetch(`${API_BASE}/public/quality-bay/${encodeURIComponent(key)}/open/${r.id}`, { method: 'POST' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.error || 'Could not open');
      navigate(`/qc/${body.token}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not open');
      void load();
    } finally {
      setOpening(null);
    }
  };

  const time = (s: string) => new Date(s).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  const waiting = (rows ?? []).filter((r) => r.open);
  const done = (rows ?? []).filter((r) => !r.open);

  // One lorry can carry several parties' lots (a separate PO each). Group rows
  // by lorry number so three identical numbers read as "3 lots on one truck"
  // instead of three duplicate trucks. Oldest lot first, so the numbering stays
  // stable across refreshes.
  const normLorry = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const groupByLorry = (items: BayLorry[]): { lorry: string; items: BayLorry[] }[] => {
    const groups: { lorry: string; items: BayLorry[] }[] = [];
    const idx = new Map<string, number>();
    for (const r of items) {
      const k = normLorry(r.lorryNumber);
      let i = idx.get(k);
      if (i === undefined) { i = groups.length; idx.set(k, i); groups.push({ lorry: r.lorryNumber, items: [] }); }
      groups[i].items.push(r);
    }
    for (const g of groups) g.items.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
    return groups;
  };
  const lorryGroups = groupByLorry(waiting);
  const doneGroups = groupByLorry(done);

  return (
    <div className="min-h-screen bg-slate-100 text-slate-900">
      <div className="mx-auto max-w-xl px-4 pb-10 pt-4">
        <header className="mb-4 flex items-start justify-between gap-3">
          <div>
            <h1 className="text-xl font-bold leading-tight">{tab === 'work' ? t('workTitle') : t('title')}</h1>
            <p className="mt-1 text-sm text-slate-600">{tab === 'work' ? t('workSub') : t('pick')}</p>
          </div>
          <div className="flex gap-1 rounded-full bg-white p-1 shadow-sm">
            {LANGS.map((l) => (
              <button key={l} type="button" onClick={() => setLang(l)}
                className={`rounded-full px-3 py-1 text-sm font-medium ${lang === l ? 'bg-slate-900 text-white' : 'text-slate-600'}`}>
                {l === 'hi' ? 'हिंदी' : l === 'bho' ? 'भोजपुरी' : 'English'}
              </button>
            ))}
          </div>
        </header>

        <div className="mb-4 grid grid-cols-2 gap-1 rounded-2xl bg-white p-1 shadow-sm">
          {(['lorries', 'work'] as Tab[]).map((k) => (
            <button key={k} type="button" onClick={() => setTab(k)}
              className={`flex items-center justify-center gap-2 rounded-xl py-3 text-base font-bold ${tab === k ? 'bg-slate-900 text-white' : 'text-slate-600'}`}>
              {k === 'lorries' ? <Truck className="h-5 w-5" /> : <ClipboardList className="h-5 w-5" />}
              {k === 'lorries' ? t('tabLorries') : t('tabWork')}
            </button>
          ))}
        </div>

        {tab === 'work' ? <QualityBayWork bayKey={key} lang={lang} /> : (<>
        {error && (
          <div className="mb-3 flex items-start gap-2 rounded-xl bg-red-50 px-3 py-2 text-sm text-red-800">
            <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" /> <span>{error}</span>
          </div>
        )}

        {rows === null && !error && (
          <div className="mt-20 flex flex-col items-center gap-3 text-slate-600">
            <Loader2 className="h-8 w-8 animate-spin" /> <p>{t('waking')}</p>
          </div>
        )}

        {rows !== null && waiting.length === 0 && (
          <div className="mt-6 rounded-2xl bg-white p-8 text-center shadow-sm">
            <Truck className="mx-auto mb-3 h-10 w-10 text-slate-400" />
            <p className="text-lg font-semibold">{t('none')}</p>
            <p className="mt-1 text-sm text-slate-500">{t('noneSub')}</p>
          </div>
        )}

        <div className="space-y-3">
          {lorryGroups.map((g) => g.items.length === 1 ? (
            <button key={g.items[0].id} type="button" disabled={opening !== null} onClick={() => void open(g.items[0])}
              className="flex w-full items-center gap-3 rounded-2xl bg-white p-4 text-left shadow-sm ring-2 ring-orange-300 active:bg-slate-50 disabled:opacity-60">
              <Truck className="h-9 w-9 shrink-0 text-slate-700" />
              <span className="min-w-0 flex-1">
                <span className="block text-2xl font-black tracking-wide">{g.items[0].lorryNumber}</span>
                <span className="block truncate text-sm text-slate-600">{g.items[0].partyName}</span>
                <span className="block text-xs text-slate-500">
                  {t('since')} {time(g.items[0].createdAt)}
                  {g.items[0].status === 'RESHOOT' && <b className="ml-2 text-orange-700">{t('reshoot')}</b>}
                </span>
              </span>
              {opening === g.items[0].id ? <Loader2 className="h-6 w-6 animate-spin" /> : <ChevronRight className="h-7 w-7 text-slate-400" />}
            </button>
          ) : (
            <div key={g.lorry} className="rounded-2xl bg-white p-3 shadow-sm ring-2 ring-orange-300">
              <div className="mb-2 flex items-center gap-2 px-1">
                <Truck className="h-8 w-8 shrink-0 text-slate-700" />
                <span className="text-2xl font-black tracking-wide">{g.lorry}</span>
                <span className="ml-auto shrink-0 rounded-full bg-orange-100 px-2.5 py-1 text-xs font-bold text-orange-800">
                  {g.items.length} {t('lotsOnLorry')}
                </span>
              </div>
              <div className="space-y-2">
                {g.items.map((r, i) => (
                  <button key={r.id} type="button" disabled={opening !== null} onClick={() => void open(r)}
                    className="flex w-full items-center gap-3 rounded-xl bg-slate-50 p-3 text-left active:bg-slate-100 disabled:opacity-60">
                    <span className="shrink-0 rounded-lg bg-slate-900 px-2 py-1.5 text-xs font-bold tabular-nums text-white">
                      {t('lot')} {i + 1}/{g.items.length}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-base font-bold text-slate-800">{r.partyName}</span>
                      <span className="block text-xs text-slate-500">
                        {t('since')} {time(r.createdAt)}
                        {r.status === 'RESHOOT' && <b className="ml-2 text-orange-700">{t('reshoot')}</b>}
                      </span>
                    </span>
                    {opening === r.id ? <Loader2 className="h-6 w-6 animate-spin" /> : <ChevronRight className="h-7 w-7 text-slate-400" />}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>

        {done.length > 0 && (
          <>
            <h2 className="mb-2 mt-6 text-sm font-semibold text-slate-500">{t('done')}</h2>
            <div className="space-y-2">
              {doneGroups.map((g) => g.items.length === 1 ? (
                <div key={g.items[0].id} className="flex items-center gap-3 rounded-xl bg-white/70 px-4 py-2.5 text-slate-500">
                  <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-600" />
                  <span className="font-semibold">{g.items[0].lorryNumber}</span>
                  <span className="truncate text-sm">{g.items[0].partyName}</span>
                </div>
              ) : (
                <div key={g.lorry} className="rounded-xl bg-white/70 px-4 py-2.5 text-slate-500">
                  <div className="flex items-center gap-2">
                    <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-600" />
                    <span className="font-semibold">{g.lorry}</span>
                    <span className="ml-auto shrink-0 text-xs font-medium text-slate-400">
                      {g.items.length} {t('lotsOnLorry')}
                    </span>
                  </div>
                  <div className="mt-1 space-y-0.5 pl-7 text-sm">
                    {g.items.map((r, i) => (
                      <div key={r.id} className="truncate">
                        <span className="tabular-nums text-slate-400">{t('lot')} {i + 1}/{g.items.length} · </span>
                        {r.partyName}
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </>
        )}

        <button type="button" onClick={() => void load()}
          className="mx-auto mt-6 flex items-center gap-2 rounded-full bg-white px-4 py-2 text-sm font-medium text-slate-700 shadow-sm">
          <RefreshCw className="h-4 w-4" /> {t('refresh')}
        </button>
        </>)}
      </div>
    </div>
  );
}

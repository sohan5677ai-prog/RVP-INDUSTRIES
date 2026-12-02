import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { CheckCircle2, ChevronRight, CircleAlert, Loader2, RefreshCw, Truck } from 'lucide-react';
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
};

function readLang(): Lang {
  try {
    const saved = localStorage.getItem('qc-lang') as Lang;
    return LANGS.includes(saved) ? saved : 'hi'; // an old "bn" choice falls back to Hindi
  } catch { return 'hi'; }
}

export default function QualityBay() {
  const { key = '' } = useParams();
  const navigate = useNavigate();
  const [lang, setLang] = useState<Lang>(readLang);
  const t = (k: keyof typeof T) => T[k][lang];
  const [rows, setRows] = useState<BayLorry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState<string | null>(null);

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

  return (
    <div className="min-h-screen bg-slate-100 text-slate-900">
      <div className="mx-auto max-w-xl px-4 pb-10 pt-4">
        <header className="mb-4 flex items-start justify-between gap-3">
          <div>
            <h1 className="text-xl font-bold leading-tight">{t('title')}</h1>
            <p className="mt-1 text-sm text-slate-600">{t('pick')}</p>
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
          {waiting.map((r) => (
            <button key={r.id} type="button" disabled={opening !== null} onClick={() => void open(r)}
              className="flex w-full items-center gap-3 rounded-2xl bg-white p-4 text-left shadow-sm ring-2 ring-orange-300 active:bg-slate-50 disabled:opacity-60">
              <Truck className="h-9 w-9 shrink-0 text-slate-700" />
              <span className="min-w-0 flex-1">
                <span className="block text-2xl font-black tracking-wide">{r.lorryNumber}</span>
                <span className="block truncate text-sm text-slate-600">{r.partyName}</span>
                <span className="block text-xs text-slate-500">
                  {t('since')} {time(r.createdAt)}
                  {r.status === 'RESHOOT' && <b className="ml-2 text-orange-700">{t('reshoot')}</b>}
                </span>
              </span>
              {opening === r.id ? <Loader2 className="h-6 w-6 animate-spin" /> : <ChevronRight className="h-7 w-7 text-slate-400" />}
            </button>
          ))}
        </div>

        {done.length > 0 && (
          <>
            <h2 className="mb-2 mt-6 text-sm font-semibold text-slate-500">{t('done')}</h2>
            <div className="space-y-2">
              {done.map((r) => (
                <div key={r.id} className="flex items-center gap-3 rounded-xl bg-white/70 px-4 py-2.5 text-slate-500">
                  <CheckCircle2 className="h-5 w-5 text-emerald-600" />
                  <span className="font-semibold">{r.lorryNumber}</span>
                  <span className="truncate text-sm">{r.partyName}</span>
                </div>
              ))}
            </div>
          </>
        )}

        <button type="button" onClick={() => void load()}
          className="mx-auto mt-6 flex items-center gap-2 rounded-full bg-white px-4 py-2 text-sm font-medium text-slate-700 shadow-sm">
          <RefreshCw className="h-4 w-4" /> {t('refresh')}
        </button>
      </div>
    </div>
  );
}

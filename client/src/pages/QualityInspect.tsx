import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import {
  Camera, CheckCircle2, CircleAlert, Loader2, RefreshCw, Square, Trash2, Upload, Video, X,
} from 'lucide-react';
import { API_BASE } from '@/lib/apiBase';
import {
  RECORD_BITRATE, baseMime, pickRecorderMime, processPhoto, stampLines, videoThumb,
} from '@/lib/qualityMedia';

/**
 * Hamali team's quality-inspection page (/qc/:token). No login: the link is
 * the authorization. Built for a cheap phone on a weak network at the unloading
 * bay: big tap targets, three languages, photos compressed on the phone, video
 * recorded in-page at a low bitrate, and uploads that retry by themselves.
 */

type Lang = 'en' | 'hi' | 'bn';
type Kind = 'PHOTO' | 'VIDEO';

interface Slot { key: string; kind: Kind; label: string; labelHi: string; labelBn: string; required: boolean; min: number; max: number }
interface Param { key: string; label: string; labelHi: string | null; labelBn: string | null; hint: string | null }
interface ServerMedia { id: string; kind: Kind; slot: string; thumbUrl: string | null }
interface View {
  lorryNumber: string; poNumber: string | null; partyName: string; status: string; editable: boolean;
  reshootReason: string | null; ratings: Record<string, number>;
  totalBags: number | null; damagedBags: number | null; wetBags: number | null;
  inspectorName: string | null; inspectorRemarks: string | null;
  parameters: Param[]; slots: Slot[]; media: ServerMedia[];
  limits: { photoBytes: number; videoBytes: number; videoSeconds: number };
}

interface QueueItem {
  localId: string;
  slot: string;
  kind: Kind;
  blob: Blob;
  thumb: Blob | null;
  mime: string;
  durationSec?: number;
  capturedAt: string;
  previewUrl: string | null;
  status: 'queued' | 'uploading' | 'error';
  progress: number;
  attempts: number;
  error?: string;
}

const RECORD_SECONDS = 30;

const T: Record<string, Record<Lang, string>> = {
  title: { en: 'Unloading quality check', hi: 'उतराई गुणवत्ता जांच', bn: 'আনলোডিং গুণমান পরীক্ষা' },
  lorry: { en: 'Lorry', hi: 'गाड़ी', bn: 'লরি' },
  party: { en: 'Party', hi: 'पार्टी', bn: 'পার্টি' },
  photos: { en: '1. Photos & videos', hi: '1. फ़ोटो और वीडियो', bn: '১. ছবি ও ভিডিও' },
  ratings: { en: '2. Rate the load', hi: '2. माल की रेटिंग दें', bn: '২. মালের রেটিং দিন' },
  sliderHint: {
    en: 'Slide or tap a number. 100% = perfect, 0% = very bad.',
    hi: 'खिसकाएं या नंबर दबाएं। 100% = बिल्कुल सही, 0% = बहुत खराब।',
    bn: 'স্লাইড করুন বা সংখ্যা চাপুন। 100% = একদম ঠিক, 0% = খুব খারাপ।',
  },
  slideToRate: { en: 'Slide to rate', hi: 'रेटिंग के लिए खिसकाएं', bn: 'রেটিং দিতে স্লাইড করুন' },
  bags: { en: '3. Damaged bags', hi: '3. फटी बोरियाँ', bn: '৩. ছেঁড়া বস্তা' },
  damagedQ: {
    en: 'How many bags had damage or holes?',
    hi: 'कितनी बोरियों में छेद या नुकसान था?',
    bn: 'কতগুলো বস্তায় ফুটো বা ক্ষতি ছিল?',
  },
  damagedNote: { en: 'Leave 0 if none.', hi: 'कोई नहीं तो 0 छोड़ दें।', bn: 'না থাকলে 0 রাখুন।' },
  required: { en: 'Required', hi: 'ज़रूरी', bn: 'আবশ্যক' },
  atLeast: { en: 'At least {n}', hi: 'कम से कम {n}', bn: 'কমপক্ষে {n}' },
  optional: { en: 'Optional', hi: 'ज़रूरी नहीं', bn: 'ঐচ্ছিক' },
  backToBay: { en: 'Back to lorry list', hi: 'गाड़ियों की सूची पर वापस', bn: 'লরির তালিকায় ফিরুন' },
  takePhoto: { en: 'Take photo', hi: 'फ़ोटो लें', bn: 'ছবি তুলুন' },
  record: { en: 'Record video', hi: 'वीडियो बनाएं', bn: 'ভিডিও করুন' },
  pickVideo: { en: 'Choose from phone', hi: 'फ़ोन से चुनें', bn: 'ফোন থেকে বাছুন' },
  stop: { en: 'Stop', hi: 'रोकें', bn: 'থামান' },
  cancel: { en: 'Cancel', hi: 'रद्द करें', bn: 'বাতিল' },
  total: { en: 'Total bags', hi: 'कुल बोरी', bn: 'মোট বস্তা' },
  damaged: { en: 'Damaged / holed', hi: 'फटी / छेद वाली', bn: 'ছেঁড়া / ফুটো' },
  wet: { en: 'Wet', hi: 'गीली', bn: 'ভেজা' },
  name: { en: 'Your name', hi: 'आपका नाम', bn: 'আপনার নাম' },
  remarks: { en: 'Remarks (optional)', hi: 'टिप्पणी (वैकल्पिक)', bn: 'মন্তব্য (ঐচ্ছিক)' },
  submit: { en: 'Submit inspection', hi: 'जांच जमा करें', bn: 'পরীক্ষা জমা দিন' },
  waitUploads: { en: 'Wait - files still uploading', hi: 'रुकिए - फ़ाइलें अपलोड हो रही हैं', bn: 'অপেক্ষা করুন - ফাইল আপলোড হচ্ছে' },
  missing: { en: 'Still needed', hi: 'अभी बाकी', bn: 'এখনও বাকি' },
  thanks: { en: 'Submitted. Thank you!', hi: 'जमा हो गया। धन्यवाद!', bn: 'জমা হয়েছে। ধন্যবাদ!' },
  thanksSub: { en: 'The office will review it.', hi: 'ऑफिस इसे देखेगा।', bn: 'অফিস এটি দেখবে।' },
  done: { en: 'Already submitted', hi: 'पहले ही जमा हो चुका है', bn: 'ইতিমধ্যে জমা হয়েছে' },
  reshoot: { en: 'Office asked for a re-shoot', hi: 'ऑफिस ने दोबारा फ़ोटो मांगी है', bn: 'অফিস আবার ছবি চেয়েছে' },
  offline: { en: 'No internet - uploads will resume automatically', hi: 'इंटरनेट नहीं - अपलोड अपने आप शुरू होगा', bn: 'ইন্টারনেট নেই - আপলোড নিজে থেকে চালু হবে' },
  waking: { en: 'Opening… (can take up to a minute)', hi: 'खुल रहा है… (एक मिनट लग सकता है)', bn: 'খুলছে… (এক মিনিট লাগতে পারে)' },
  retry: { en: 'Retry', hi: 'फिर कोशिश', bn: 'আবার চেষ্টা' },
};

/** Word + colour for a 0-100 % rating (higher is better), banded like the grade. */
const BANDS: Array<{ min: number; en: string; hi: string; bn: string; color: string }> = [
  { min: 85, en: 'Very good', hi: 'बहुत अच्छा', bn: 'খুব ভালো', color: '#059669' },
  { min: 70, en: 'Good', hi: 'अच्छा', bn: 'ভালো', color: '#65a30d' },
  { min: 50, en: 'OK', hi: 'ठीक', bn: 'ঠিক আছে', color: '#d97706' },
  { min: 30, en: 'Bad', hi: 'खराब', bn: 'খারাপ', color: '#ea580c' },
  { min: 0, en: 'Very bad', hi: 'बहुत खराब', bn: 'খুব খারাপ', color: '#dc2626' },
];
const bandFor = (v: number) => BANDS.find((b) => v >= b.min) ?? BANDS[BANDS.length - 1];
const QUICK_STOPS = [0, 25, 50, 75, 100];

function readLS(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function writeLS(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* private mode */ }
}

class HttpFail extends Error {
  constructor(public status: number, message: string) { super(message); }
}

async function call<R>(path: string, init?: RequestInit): Promise<R> {
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new HttpFail(res.status, body?.error || body?.message || `Error ${res.status}`);
  return body as R;
}

/** PUT a blob to a Supabase signed upload URL, with progress. */
function putToStorage(url: string, blob: Blob, mime: string, onProgress?: (p: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    form.append('cacheControl', '3600');
    form.append('', new Blob([blob], { type: mime }));
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.setRequestHeader('x-upsert', 'false');
    xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total); };
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`Upload failed (${xhr.status})`)));
    xhr.onerror = () => reject(new Error('Network error'));
    xhr.ontimeout = () => reject(new Error('Upload timed out'));
    xhr.timeout = 5 * 60 * 1000;
    xhr.send(form);
  });
}

export default function QualityInspect() {
  const { token = '' } = useParams();
  const base = `/public/quality/${encodeURIComponent(token)}`;
  const [lang, setLang] = useState<Lang>(() => (readLS('qc-lang') as Lang) || 'hi');
  const t = (k: keyof typeof T) => T[k][lang];
  const slotLabel = (s: Slot) => (lang === 'hi' ? s.labelHi : lang === 'bn' ? s.labelBn : s.label);
  const paramLabel = (p: Param) => (lang === 'hi' ? p.labelHi : lang === 'bn' ? p.labelBn : null) || p.label;

  const [view, setView] = useState<View | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [media, setMedia] = useState<ServerMedia[]>([]);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [online, setOnline] = useState(typeof navigator === 'undefined' ? true : navigator.onLine);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [recordingSlot, setRecordingSlot] = useState<Slot | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const draftKey = `qc-draft-${token}`;
  // Opened from the unloading-bay QR (bay links start "b."): offer the way back to the list.
  const bayKey = token.startsWith('b.') ? readLS('qc-bay-key') : null;
  const [form, setForm] = useState<{
    ratings: Record<string, number>; totalBags: string; damagedBags: string; wetBags: string; name: string; remarks: string;
  }>(() => {
    const saved = readLS(draftKey);
    if (saved) { try { return JSON.parse(saved); } catch { /* ignore */ } }
    return { ratings: {}, totalBags: '', damagedBags: '', wetBags: '', name: readLS('qc-name') || '', remarks: '' };
  });

  useEffect(() => { writeLS('qc-lang', lang); }, [lang]);
  useEffect(() => { writeLS(draftKey, JSON.stringify(form)); }, [draftKey, form]);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const v = await call<View>(base);
      setView(v);
      setMedia(v.media);
      setForm((f) => ({
        ...f,
        ratings: Object.keys(f.ratings).length ? f.ratings : (v.ratings ?? {}),
        totalBags: f.totalBags || (v.totalBags?.toString() ?? ''),
        damagedBags: f.damagedBags || (v.damagedBags?.toString() ?? ''),
        wetBags: f.wetBags || (v.wetBags?.toString() ?? ''),
        name: f.name || v.inspectorName || '',
      }));
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : 'Could not open');
    }
  }, [base]);
  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
  }, []);

  // ── upload queue: one at a time (weak network), auto-retry with backoff ──
  const busy = useRef(false);
  const queueRef = useRef(queue);
  queueRef.current = queue;

  const patchItem = (localId: string, patch: Partial<QueueItem>) =>
    setQueue((q) => q.map((i) => (i.localId === localId ? { ...i, ...patch } : i)));

  const pump = useCallback(async () => {
    if (busy.current || !navigator.onLine) return;
    const next = queueRef.current.find((i) => i.status === 'queued');
    if (!next) return;
    busy.current = true;
    patchItem(next.localId, { status: 'uploading', progress: 0, error: undefined });
    try {
      const r = await call<{ mediaId: string; uploadUrl: string; thumbUploadUrl: string | null }>(`${base}/uploads`, {
        method: 'POST',
        body: JSON.stringify({ slot: next.slot, mime: next.mime, bytes: next.blob.size, thumb: !!next.thumb }),
      });
      if (next.thumb && r.thumbUploadUrl) await putToStorage(r.thumbUploadUrl, next.thumb, 'image/jpeg');
      await putToStorage(r.uploadUrl, next.blob, next.mime, (p) => patchItem(next.localId, { progress: p }));
      const done = await call<ServerMedia>(`${base}/uploads/${r.mediaId}/complete`, {
        method: 'POST',
        body: JSON.stringify({ durationSec: next.durationSec, capturedAt: next.capturedAt }),
      });
      setMedia((m) => [...m, done]);
      if (next.previewUrl) URL.revokeObjectURL(next.previewUrl);
      setQueue((q) => q.filter((i) => i.localId !== next.localId));
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Upload failed';
      // 4xx other than 409 "not arrived" / 429 is a real refusal: do not loop on it.
      const permanent = e instanceof HttpFail && e.status >= 400 && e.status < 500 && e.status !== 409 && e.status !== 429;
      const attempts = next.attempts + 1;
      patchItem(next.localId, { status: 'error', error: msg, attempts });
      if (!permanent && attempts < 4) {
        window.setTimeout(() => patchItem(next.localId, { status: 'queued' }), 2000 * 2 ** attempts);
      }
    } finally {
      busy.current = false;
    }
  }, [base]);

  useEffect(() => { void pump(); }, [queue, online, pump]);

  const enqueue = (item: Omit<QueueItem, 'localId' | 'status' | 'progress' | 'attempts' | 'capturedAt'>) => {
    setQueue((q) => [...q, {
      ...item, localId: Math.random().toString(36).slice(2), status: 'queued', progress: 0, attempts: 0, capturedAt: new Date().toISOString(),
    }]);
  };

  const countIn = (slot: string) => media.filter((m) => m.slot === slot).length + queue.filter((q) => q.slot === slot).length;

  const onPhotos = async (slot: Slot, files: FileList | null) => {
    if (!files || !view) return;
    const room = slot.max - countIn(slot.key);
    const list = Array.from(files).slice(0, Math.max(0, room));
    if (files.length > list.length) setNotice(`${slotLabel(slot)}: max ${slot.max}`);
    for (const f of list) {
      try {
        const p = await processPhoto(f, stampLines(view.lorryNumber, slot.label));
        enqueue({ slot: slot.key, kind: 'PHOTO', blob: p.blob, thumb: p.thumb, mime: p.mime, previewUrl: URL.createObjectURL(p.thumb ?? p.blob) });
      } catch (e) {
        setNotice(e instanceof Error ? e.message : 'Could not read photo');
      }
    }
  };

  const addVideo = async (slot: Slot, blob: Blob, mime: string, durationSec?: number) => {
    if (!view) return;
    if (blob.size > view.limits.videoBytes) {
      setNotice(`Video too large (${(blob.size / 1048576).toFixed(0)} MB). Use "${t('record')}" - max ${RECORD_SECONDS}s.`);
      return;
    }
    const { thumb, durationSec: d } = await videoThumb(blob);
    const dur = durationSec ?? d ?? undefined;
    if (dur && dur > view.limits.videoSeconds + 5) {
      setNotice(`Video longer than ${view.limits.videoSeconds}s. Record a shorter clip.`);
      return;
    }
    enqueue({ slot: slot.key, kind: 'VIDEO', blob, thumb, mime, durationSec: dur, previewUrl: thumb ? URL.createObjectURL(thumb) : null });
  };

  const onPickVideo = async (slot: Slot, files: FileList | null) => {
    const f = files?.[0];
    if (!f) return;
    const mime = baseMime(f.type || 'video/mp4');
    if (!['video/mp4', 'video/webm', 'video/quicktime'].includes(mime)) {
      setNotice('This video type is not supported. Use the record button.');
      return;
    }
    await addVideo(slot, f, mime);
  };

  const removeServer = async (m: ServerMedia) => {
    setMedia((list) => list.filter((x) => x.id !== m.id));
    try { await call(`${base}/uploads/${m.id}`, { method: 'DELETE' }); } catch { void load(); }
  };
  const removeQueued = (item: QueueItem) => {
    if (item.status === 'uploading') return;
    if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    setQueue((q) => q.filter((i) => i.localId !== item.localId));
  };

  const missingSlots = useMemo(
    () => (view?.slots ?? []).filter((s) => media.filter((m) => m.slot === s.key).length < (s.min ?? (s.required ? 1 : 0))),
    [view, media],
  );
  // 0 % is a real rating, so "unrated" means never touched, not falsy.
  const unrated = (view?.parameters ?? []).filter((p) => form.ratings[p.key] === undefined || form.ratings[p.key] === null);
  const pending = queue.length > 0;
  const num = (v: string) => (v.trim() === '' ? null : Math.max(0, Math.floor(Number(v))));

  const submit = async () => {
    setSubmitError(null);
    setSubmitting(true);
    try {
      await call(`${base}/submit`, {
        method: 'POST',
        body: JSON.stringify({
          ratings: form.ratings,
          // Buying is by tonnage, so only the damaged/holed bags are counted.
          damagedBags: num(form.damagedBags) ?? 0,
        }),
      });
      try { localStorage.removeItem(draftKey); } catch { /* ignore */ }
      setSubmitted(true);
    } catch (e) {
      setSubmitError(e instanceof Error ? e.message : 'Could not submit');
    } finally {
      setSubmitting(false);
    }
  };

  // ── render ────────────────────────────────────────────────────────────────

  const shell = (children: React.ReactNode) => (
    <div className="min-h-screen bg-slate-100 text-slate-900">
      <div className="mx-auto max-w-xl px-4 pb-28 pt-4">{children}</div>
    </div>
  );

  const langBar = (
    <div className="flex gap-1 rounded-full bg-white p-1 shadow-sm">
      {(['hi', 'bn', 'en'] as Lang[]).map((l) => (
        <button key={l} type="button" onClick={() => setLang(l)}
          className={`rounded-full px-3 py-1 text-sm font-medium ${lang === l ? 'bg-slate-900 text-white' : 'text-slate-600'}`}>
          {l === 'hi' ? 'हिंदी' : l === 'bn' ? 'বাংলা' : 'English'}
        </button>
      ))}
    </div>
  );

  if (loadError) {
    return shell(
      <div className="mt-20 rounded-2xl bg-white p-6 text-center shadow-sm">
        <CircleAlert className="mx-auto mb-3 h-10 w-10 text-red-500" />
        <p className="text-lg font-semibold">{loadError}</p>
        <button type="button" onClick={() => void load()} className="mt-4 inline-flex items-center gap-2 rounded-xl bg-slate-900 px-4 py-2 text-white">
          <RefreshCw className="h-4 w-4" /> {t('retry')}
        </button>
      </div>,
    );
  }
  if (!view) {
    return shell(
      <div className="mt-24 flex flex-col items-center gap-3 text-slate-600">
        <Loader2 className="h-8 w-8 animate-spin" />
        <p>{t('waking')}</p>
      </div>,
    );
  }
  if (submitted || !view.editable) {
    return shell(
      <div className="mt-20 rounded-2xl bg-white p-8 text-center shadow-sm">
        <CheckCircle2 className="mx-auto mb-3 h-14 w-14 text-emerald-600" />
        <p className="text-xl font-bold">{submitted ? t('thanks') : t('done')}</p>
        <p className="mt-1 text-slate-600">{t('thanksSub')}</p>
        <p className="mt-4 text-sm text-slate-500">{view.lorryNumber}</p>
        {bayKey && (
          <a href={`/qc/bay/${bayKey}`} className="mt-5 inline-flex h-12 items-center justify-center rounded-xl bg-slate-900 px-5 font-semibold text-white">
            {t('backToBay')}
          </a>
        )}
      </div>,
    );
  }

  return shell(
    <>
      <header className="mb-4 flex items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold leading-tight">{t('title')}</h1>
          <p className="mt-1 text-sm text-slate-600">
            {t('lorry')}: <b className="text-slate-900">{view.lorryNumber}</b>
            {view.poNumber ? <> · PO {view.poNumber}</> : null}
          </p>
          <p className="text-sm text-slate-600">{t('party')}: {view.partyName}</p>
        </div>
        {langBar}
      </header>

      {!online && (
        <div className="mb-3 rounded-xl bg-amber-100 px-3 py-2 text-sm text-amber-900">{t('offline')}</div>
      )}
      {view.status === 'RESHOOT' && view.reshootReason && (
        <div className="mb-3 rounded-xl bg-orange-100 px-3 py-2 text-sm text-orange-900">
          <b>{t('reshoot')}:</b> {view.reshootReason}
        </div>
      )}
      {notice && (
        <div className="mb-3 flex items-start justify-between gap-2 rounded-xl bg-red-50 px-3 py-2 text-sm text-red-800">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)} aria-label="Dismiss"><X className="h-4 w-4" /></button>
        </div>
      )}

      <h2 className="mb-2 mt-4 text-base font-semibold">{t('photos')}</h2>
      <div className="space-y-3">
        {view.slots.map((slot) => {
          const done = media.filter((m) => m.slot === slot.key);
          const queued = queue.filter((q) => q.slot === slot.key);
          const full = done.length + queued.length >= slot.max;
          const ok = done.length >= Math.max(1, slot.min);
          return (
            <section key={slot.key} className={`rounded-2xl bg-white p-3 shadow-sm ring-1 ${slot.min > 0 && !ok ? 'ring-orange-300' : 'ring-transparent'}`}>
              <div className="mb-2 flex items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  {ok ? <CheckCircle2 className="h-5 w-5 text-emerald-600" /> : slot.kind === 'VIDEO' ? <Video className="h-5 w-5 text-slate-400" /> : <Camera className="h-5 w-5 text-slate-400" />}
                  <span className="font-medium">{slotLabel(slot)}</span>
                  {slot.min > 0
                    ? <span className="rounded bg-orange-100 px-1.5 py-0.5 text-[11px] font-semibold text-orange-800">{t('atLeast').replace('{n}', String(slot.min))}</span>
                    : <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-semibold text-slate-600">{t('optional')}</span>}
                </div>
                <span className="text-xs text-slate-500">{done.length + queued.length}/{slot.max}</span>
              </div>

              {(done.length > 0 || queued.length > 0) && (
                <div className="mb-2 grid grid-cols-4 gap-2">
                  {done.map((m) => (
                    <div key={m.id} className="relative aspect-square overflow-hidden rounded-lg bg-slate-200">
                      {m.thumbUrl ? <img src={m.thumbUrl} alt="" className="h-full w-full object-cover" /> : <Video className="m-auto mt-5 h-6 w-6 text-slate-500" />}
                      {m.kind === 'VIDEO' && <Video className="absolute left-1 top-1 h-4 w-4 text-white drop-shadow" />}
                      <button type="button" onClick={() => void removeServer(m)} aria-label="Delete"
                        className="absolute right-1 top-1 rounded-full bg-black/60 p-1 text-white"><Trash2 className="h-3.5 w-3.5" /></button>
                    </div>
                  ))}
                  {queued.map((q) => (
                    <div key={q.localId} className="relative aspect-square overflow-hidden rounded-lg bg-slate-200">
                      {q.previewUrl && <img src={q.previewUrl} alt="" className="h-full w-full object-cover opacity-60" />}
                      <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 text-xs font-semibold text-slate-800">
                        {q.status === 'error' ? (
                          <>
                            <CircleAlert className="h-5 w-5 text-red-600" />
                            <button type="button" onClick={() => patchItem(q.localId, { status: 'queued' })} className="rounded bg-white/90 px-1.5">{t('retry')}</button>
                          </>
                        ) : q.status === 'uploading' ? (
                          <><Loader2 className="h-5 w-5 animate-spin" />{Math.round(q.progress * 100)}%</>
                        ) : (
                          <Upload className="h-5 w-5" />
                        )}
                      </div>
                      {q.status !== 'uploading' && (
                        <button type="button" onClick={() => removeQueued(q)} aria-label="Remove"
                          className="absolute right-1 top-1 rounded-full bg-black/60 p-1 text-white"><X className="h-3.5 w-3.5" /></button>
                      )}
                      {q.status === 'error' && q.error && <p className="absolute inset-x-0 bottom-0 truncate bg-red-600/90 px-1 text-[10px] text-white">{q.error}</p>}
                    </div>
                  ))}
                </div>
              )}

              {!full && (slot.kind === 'PHOTO' ? (
                <label className="flex h-12 cursor-pointer items-center justify-center gap-2 rounded-xl bg-slate-900 font-medium text-white active:bg-slate-700">
                  <Camera className="h-5 w-5" /> {t('takePhoto')}
                  <input type="file" accept="image/*" capture="environment" multiple className="hidden"
                    onChange={(e) => { void onPhotos(slot, e.target.files); e.target.value = ''; }} />
                </label>
              ) : (
                <div className="grid grid-cols-2 gap-2">
                  <button type="button" onClick={() => setRecordingSlot(slot)}
                    className="flex h-12 items-center justify-center gap-2 rounded-xl bg-slate-900 font-medium text-white active:bg-slate-700">
                    <Video className="h-5 w-5" /> {t('record')}
                  </button>
                  <label className="flex h-12 cursor-pointer items-center justify-center gap-2 rounded-xl bg-slate-200 text-sm font-medium text-slate-800">
                    {t('pickVideo')}
                    <input type="file" accept="video/*" className="hidden"
                      onChange={(e) => { void onPickVideo(slot, e.target.files); e.target.value = ''; }} />
                  </label>
                </div>
              ))}
            </section>
          );
        })}
      </div>

      <h2 className="mb-1 mt-6 text-base font-semibold">{t('ratings')}</h2>
      <p className="mb-2 text-xs text-slate-500">{t('sliderHint')}</p>
      <div className="space-y-3">
        {view.parameters.map((p) => (
          <RatingSlider
            key={p.key}
            label={paramLabel(p)}
            hint={lang === 'en' ? p.hint : null}
            value={form.ratings[p.key]}
            lang={lang}
            onChange={(v) => setForm((f) => ({ ...f, ratings: { ...f.ratings, [p.key]: v } }))}
          />
        ))}
      </div>

      <h2 className="mb-2 mt-6 text-base font-semibold">{t('bags')}</h2>
      <section className="rounded-2xl bg-white p-3 shadow-sm">
        <p className="mb-2 font-medium">{t('damagedQ')}</p>
        <div className="flex items-center gap-2">
          <button type="button" aria-label="-1"
            onClick={() => setForm((f) => ({ ...f, damagedBags: String(Math.max(0, (Number(f.damagedBags) || 0) - 1)) }))}
            className="flex h-14 w-16 items-center justify-center rounded-xl bg-slate-200 text-3xl font-bold text-slate-800 active:bg-slate-300">−</button>
          <input inputMode="numeric" pattern="[0-9]*" value={form.damagedBags}
            placeholder="0"
            onChange={(e) => setForm((f) => ({ ...f, damagedBags: e.target.value.replace(/\D/g, '').slice(0, 5) }))}
            className="h-14 min-w-0 flex-1 rounded-xl border border-slate-300 text-center text-2xl font-bold text-slate-900" />
          <button type="button" aria-label="+1"
            onClick={() => setForm((f) => ({ ...f, damagedBags: String((Number(f.damagedBags) || 0) + 1) }))}
            className="flex h-14 w-16 items-center justify-center rounded-xl bg-slate-900 text-3xl font-bold text-white active:bg-slate-700">+</button>
        </div>
        <p className="mt-1 text-xs text-slate-500">{t('damagedNote')}</p>
      </section>

      <div className="fixed inset-x-0 bottom-0 border-t border-slate-200 bg-white/95 px-4 py-3">
        <div className="mx-auto max-w-xl">
          {(missingSlots.length > 0 || unrated.length > 0) && (
            <p className="mb-1 text-xs text-orange-700">
              {t('missing')}: {[...missingSlots.map(slotLabel), ...unrated.map(paramLabel)].join(', ')}
            </p>
          )}
          {submitError && <p className="mb-1 text-xs text-red-700">{submitError}</p>}
          <button type="button" onClick={() => void submit()}
            disabled={submitting || pending || missingSlots.length > 0 || unrated.length > 0}
            className="flex h-13 w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 py-3 text-lg font-bold text-white disabled:bg-slate-300">
            {submitting ? <Loader2 className="h-5 w-5 animate-spin" /> : <CheckCircle2 className="h-5 w-5" />}
            {pending ? t('waitUploads') : t('submit')}
          </button>
        </div>
      </div>

      {recordingSlot && (
        <VideoRecorder
          title={slotLabel(recordingSlot)}
          seconds={RECORD_SECONDS}
          labels={{ stop: t('stop'), cancel: t('cancel'), record: t('record') }}
          onCancel={() => setRecordingSlot(null)}
          onError={(msg) => { setRecordingSlot(null); setNotice(msg); }}
          onDone={(blob, mime, dur) => { const s = recordingSlot; setRecordingSlot(null); void addVideo(s, blob, mime, dur); }}
        />
      )}
    </>,
  );
}

/**
 * Full-screen in-page recorder: rear camera, 720p, ~1.5 Mbps, hard stop at
 * `seconds`. Keeps a 30 s clip around 6 MB - small enough for the free bucket
 * and under WhatsApp's 16 MB video limit.
 */
function VideoRecorder({
  title, seconds, labels, onCancel, onDone, onError,
}: {
  title: string;
  seconds: number;
  labels: { stop: string; cancel: string; record: string };
  onCancel: () => void;
  onDone: (blob: Blob, mime: string, durationSec: number) => void;
  onError: (msg: string) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const recRef = useRef<MediaRecorder | null>(null);
  const startedAt = useRef(0);
  const [recording, setRecording] = useState(false);
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!navigator.mediaDevices?.getUserMedia || !pickRecorderMime()) {
        onError('This phone cannot record here. Use "Choose from phone" instead.');
        return;
      }
      const video = { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 24, max: 30 } };
      try {
        let stream: MediaStream;
        try {
          stream = await navigator.mediaDevices.getUserMedia({ video, audio: true });
        } catch {
          stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
        }
        if (cancelled) { stream.getTracks().forEach((tr) => tr.stop()); return; }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play().catch(() => undefined);
        }
      } catch {
        onError('Camera permission was refused. Allow the camera and try again.');
      }
    })();
    return () => {
      cancelled = true;
      streamRef.current?.getTracks().forEach((tr) => tr.stop());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!recording) return;
    const id = window.setInterval(() => {
      const s = (Date.now() - startedAt.current) / 1000;
      setElapsed(s);
      if (s >= seconds) stop();
    }, 250);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recording]);

  const start = () => {
    const stream = streamRef.current;
    const mimeType = pickRecorderMime();
    if (!stream || !mimeType) return;
    const chunks: Blob[] = [];
    const rec = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: RECORD_BITRATE, audioBitsPerSecond: 64_000 });
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    rec.onstop = () => {
      const mime = baseMime(rec.mimeType || mimeType);
      const dur = (Date.now() - startedAt.current) / 1000;
      onDone(new Blob(chunks, { type: mime }), mime, Math.round(dur * 10) / 10);
    };
    recRef.current = rec;
    startedAt.current = Date.now();
    rec.start(1000);
    setRecording(true);
  };

  const stop = () => {
    const rec = recRef.current;
    if (rec && rec.state !== 'inactive') rec.stop();
    setRecording(false);
  };

  const left = Math.max(0, Math.ceil(seconds - elapsed));

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-black text-white">
      <div className="flex items-center justify-between px-4 py-3">
        <span className="font-medium">{title}</span>
        {recording && <span className="rounded-full bg-red-600 px-2 py-0.5 text-sm font-bold tabular-nums">● {left}s</span>}
      </div>
      <video ref={videoRef} muted playsInline className="min-h-0 flex-1 object-contain" />
      <div className="grid grid-cols-2 gap-3 p-4">
        <button type="button" onClick={() => { stop(); onCancel(); }} disabled={recording}
          className="h-14 rounded-xl bg-white/15 font-semibold disabled:opacity-40">{labels.cancel}</button>
        {recording ? (
          <button type="button" onClick={stop} className="flex h-14 items-center justify-center gap-2 rounded-xl bg-red-600 font-bold">
            <Square className="h-5 w-5 fill-white" /> {labels.stop}
          </button>
        ) : (
          <button type="button" onClick={start} className="flex h-14 items-center justify-center gap-2 rounded-xl bg-red-600 font-bold">
            <Video className="h-5 w-5" /> {labels.record}
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * One rating as a 0-100 % slider (higher is better), built for a phone at the
 * unloading bay: a thick track coloured by the value, a 36 px thumb, the value
 * in big type with a word ("Good"), and one-tap stops at 0/25/50/75/100 for
 * gloved fingers. Untouched = unrated (grey, thumb parked in the middle);
 * tapping the track or a stop sets it - a value is never assumed.
 */
function RatingSlider({ label, hint, value, lang, onChange }: {
  label: string;
  hint: string | null;
  value: number | undefined;
  lang: Lang;
  onChange: (v: number) => void;
}) {
  const rated = value !== undefined && value !== null;
  const v = rated ? value : 50;
  const band = bandFor(v);
  const color = rated ? band.color : '#94a3b8';
  const style = { '--c': color, '--p': `${rated ? v : 0}%` } as React.CSSProperties;

  return (
    <section className="rounded-2xl bg-white p-3 shadow-sm">
      <style>{`
        .qc-range { -webkit-appearance: none; appearance: none; width: 100%; height: 14px; border-radius: 9999px;
          background: linear-gradient(to right, var(--c) var(--p), #e2e8f0 var(--p)); outline: none; touch-action: pan-y; }
        .qc-range::-webkit-slider-thumb { -webkit-appearance: none; width: 36px; height: 36px; border-radius: 9999px;
          background: #fff; border: 5px solid var(--c); box-shadow: 0 1px 6px rgba(0,0,0,.25); cursor: pointer; }
        .qc-range::-moz-range-thumb { width: 28px; height: 28px; border-radius: 9999px; background: #fff;
          border: 5px solid var(--c); box-shadow: 0 1px 6px rgba(0,0,0,.25); cursor: pointer; }
      `}</style>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium">{label}</p>
          {hint && <p className="text-xs text-slate-500">{hint}</p>}
        </div>
        <div className="shrink-0 text-right" style={{ color }}>
          {rated
            ? <><p className="text-2xl font-black leading-none tabular-nums">{v}%</p><p className="text-xs font-semibold">{band[lang]}</p></>
            : <p className="text-xs font-semibold">{T.slideToRate[lang]}</p>}
        </div>
      </div>
      <input
        type="range" min={0} max={100} step={5} value={v} aria-label={label}
        className="qc-range mt-4" style={style}
        onChange={(e) => onChange(Number(e.target.value))}
        // A tap that lands exactly on the parked middle fires no change event:
        // record it anyway, so "50 %" can be chosen with one tap.
        onPointerUp={(e) => { if (!rated) onChange(Number((e.target as HTMLInputElement).value)); }}
      />
      <div className="mt-3 grid grid-cols-5 gap-1.5">
        {QUICK_STOPS.map((s) => {
          const on = rated && v === s;
          return (
            <button key={s} type="button" onClick={() => onChange(s)}
              className={`h-10 rounded-lg text-sm font-bold tabular-nums transition ${on ? 'text-white' : 'bg-slate-100 text-slate-700'}`}
              style={on ? { backgroundColor: bandFor(s).color } : undefined}>
              {s}%
            </button>
          );
        })}
      </div>
    </section>
  );
}

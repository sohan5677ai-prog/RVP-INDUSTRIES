/**
 * On-phone media processing for the quality-inspection page.
 *
 * Everything heavy happens here, on the inspector's phone, because the server
 * is a 512 MB free Render instance and the storage is a 1 GB free Supabase
 * bucket: a 5 MB camera photo becomes ~250 KB, a phone-camera video (~100 MB a
 * minute) is replaced by an in-page recording at 720p / 1.5 Mbps (~6 MB for
 * 30 s). Each photo is stamped with the lorry number and time, so an old photo
 * cannot quietly be reused for a new lorry.
 */

const PHOTO_MAX_EDGE = 1600;
const THUMB_MAX_EDGE = 320;
const PHOTO_TARGET_BYTES = 2.5 * 1024 * 1024;

export interface ProcessedMedia {
  blob: Blob;
  thumb: Blob | null;
  mime: string;
  durationSec?: number;
}

function loadImage(file: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    // Modern browsers apply EXIF orientation to <img>, so portrait shots stay upright.
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read that photo.')); };
    img.src = url;
  });
}

function toBlob(canvas: HTMLCanvasElement, quality: number, type = 'image/jpeg'): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not compress the photo.'))), type, quality);
  });
}

function scaled(w: number, h: number, maxEdge: number) {
  const k = Math.min(1, maxEdge / Math.max(w, h));
  return { w: Math.round(w * k), h: Math.round(h * k) };
}

function drawStamp(ctx: CanvasRenderingContext2D, w: number, h: number, lines: string[]) {
  const size = Math.max(14, Math.round(w / 45));
  const pad = Math.round(size * 0.5);
  const barH = lines.length * (size + pad) + pad;
  ctx.fillStyle = 'rgba(0,0,0,0.55)';
  ctx.fillRect(0, h - barH, w, barH);
  ctx.fillStyle = '#fff';
  ctx.font = `600 ${size}px system-ui, sans-serif`;
  ctx.textBaseline = 'top';
  lines.forEach((line, i) => ctx.fillText(line, pad, h - barH + pad + i * (size + pad)));
}

export function stampLines(lorryNumber: string, slotLabel: string, when = new Date()): string[] {
  const time = when.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
  return [`${lorryNumber} · ${slotLabel}`, `${time} IST · RVP Quality`];
}

async function thumbFrom(source: CanvasImageSource, w: number, h: number): Promise<Blob> {
  const t = scaled(w, h, THUMB_MAX_EDGE);
  const c = document.createElement('canvas');
  c.width = t.w;
  c.height = t.h;
  c.getContext('2d')!.drawImage(source, 0, 0, t.w, t.h);
  return toBlob(c, 0.7);
}

/** Resize, stamp and JPEG-encode a camera photo; also returns a small thumbnail. */
export async function processPhoto(file: Blob, stamp: string[]): Promise<ProcessedMedia> {
  const img = await loadImage(file);
  const { w, h } = scaled(img.naturalWidth, img.naturalHeight, PHOTO_MAX_EDGE);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(img, 0, 0, w, h);
  drawStamp(ctx, w, h, stamp);
  let blob = await toBlob(canvas, 0.78);
  if (blob.size > PHOTO_TARGET_BYTES) blob = await toBlob(canvas, 0.6);
  const thumb = await thumbFrom(canvas, w, h);
  return { blob, thumb, mime: 'image/jpeg' };
}

// ── video ───────────────────────────────────────────────────────────────────

/**
 * Best recording format this browser offers. MP4/H.264 first: it is the only
 * format WhatsApp accepts in a video message (phase 2). Recent Android Chrome
 * and iPhone Safari both record MP4; older Android falls back to WebM, which
 * the owner page plays fine and phase 2 will send as a link instead.
 */
export function pickRecorderMime(): string | null {
  if (typeof MediaRecorder === 'undefined') return null;
  const candidates = [
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4;codecs=avc1',
    'video/mp4',
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp9,opus',
    'video/webm',
  ];
  return candidates.find((m) => MediaRecorder.isTypeSupported(m)) ?? null;
}

export function baseMime(mime: string): string {
  return mime.split(';')[0].trim().toLowerCase();
}

export const RECORD_BITRATE = 1_500_000;

/** Grab the first frame of a video as a JPEG thumbnail; null if the browser will not decode it. */
export function videoThumb(blob: Blob): Promise<{ thumb: Blob | null; durationSec: number | null }> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    let done = false;
    const finish = (thumb: Blob | null) => {
      if (done) return;
      done = true;
      const d = Number.isFinite(v.duration) ? v.duration : null;
      URL.revokeObjectURL(url);
      resolve({ thumb, durationSec: d });
    };
    const timer = window.setTimeout(() => finish(null), 6000);
    v.onloadeddata = async () => {
      try {
        const thumb = await thumbFrom(v, v.videoWidth || 640, v.videoHeight || 360);
        window.clearTimeout(timer);
        finish(thumb);
      } catch {
        finish(null);
      }
    };
    v.onerror = () => { window.clearTimeout(timer); finish(null); };
    v.src = url;
  });
}
